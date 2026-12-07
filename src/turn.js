import { readSSE, sleep } from "./capy.js";
import { config } from "./config.js";

const POLL_MS = 1500;
const TERMINAL = new Set(["idle", "failed", "archived"]);

export async function assistantSnapshot(client, threadId, { signal } = {}) {
  try {
    const page = await client.listMessages(threadId, { signal });
    return new Set((page.items ?? []).filter((item) => item.source === "assistant").map((item) => item.id));
  } catch {
    return new Set();
  }
}

export async function latestAnswer(client, threadId, baseline, { signal } = {}) {
  const page = await client.listMessages(threadId, { signal });
  const fresh = (page.items ?? []).filter(
    (item) => item.source === "assistant" && !baseline.has(item.id) && item.text?.trim(),
  );
  return fresh.at(-1)?.text?.trim() ?? "";
}

export async function followTurn({
  client,
  threadId,
  baseline,
  onText,
  onTool,
  signal,
  timeoutMs = config.timeoutMs,
}) {
  const deadline = Date.now() + timeoutMs;
  const seen = new Set(baseline);
  let started = false;
  let text = "";
  let status = null;
  let snapshot = null;

  const note = (entry) => {
    if (entry?.id && entry.source === "assistant") {
      seen.add(entry.id);
      if (entry.text) started = true;
    }
  };

  const settleIfDone = async (current) => {
    if (current === "working") {
      started = true;
      return false;
    }
    if (!TERMINAL.has(current)) return false;
    if (started) return true;

    const answer = await latestAnswer(client, threadId, baseline, { signal });
    if (answer) return true;
    return current === "failed" || current === "archived";
  };

  let body = null;
  try {
    body = await client.stream(threadId, { signal });
  } catch (error) {
    body = null;
  }

  if (body) {
    const iterator = readSSE(body)[Symbol.asyncIterator]();
    let pending = iterator.next();

    try {
      while (Date.now() < deadline) {
        const wait = Math.max(1, Math.min(POLL_MS, deadline - Date.now()));
        const raced = await Promise.race([pending, sleep(wait).then(() => "poll")]);

        if (raced === "poll") {
          const thread = await client.getThread(threadId, { signal }).catch(() => null);
          if (thread) snapshot = thread;
          if (thread?.needsYou && thread.ask) {
            status = thread.status ?? status;
            break;
          }
          if (thread && (status = thread.status) && (await settleIfDone(thread.status))) break;
          continue;
        }

        if (raced.done) break;
        pending = iterator.next();

        const { event, data } = raced.value;

        if (event === "assistant" && typeof data?.text === "string") {
          started = true;
          text += data.text;
          onText?.(data.text);
        } else if (event === "tool_call") {
          onTool?.(data);
        } else if (event === "transcript") {
          note(data);
        } else if (event === "status" && typeof data?.status === "string") {
          status = data.status;
          if (await settleIfDone(data.status)) break;
        } else if (event === "run" || event === "turn") {
          started = true;
        }
      }
    } finally {
      try {
        await Promise.race([iterator.return?.(), sleep(250)]);
      } catch {
        /* body already closed */
      }
    }
  }

  while (!TERMINAL.has(status) && Date.now() < deadline) {
    const thread = await client.getThread(threadId, { signal }).catch(() => null);
    if (thread) snapshot = thread;
    if (thread?.needsYou && thread.ask) {
      status = thread.status ?? status;
      break;
    }
    if (!thread) {
      await sleep(POLL_MS);
      continue;
    }
    status = thread.status;
    if (status === "working") started = true;
    if (status === "waiting") {
      await sleep(POLL_MS);
      continue;
    }
    if (TERMINAL.has(status)) break;
    await sleep(POLL_MS);
  }

  const finalThread = snapshot ?? (await client.getThread(threadId, { signal }).catch(() => null));

  return { status: status ?? "unknown", text, timedOut: !TERMINAL.has(status), thread: finalThread };
}
