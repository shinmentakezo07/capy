import { createServer } from "node:http";
import { once } from "node:events";

// A stand-in for api.capy.ai: same routes, same frame vocabulary, scripted runs.
export async function startFakeCapy({ runDelayMs = 60, frameGapMs = 15 } = {}) {
  const state = {
    threads: new Map(),
    received: [],
    authSeen: [],
    created: [],
    seq: 0,
  };

  const subscribers = (threadId) => state.threads.get(threadId)?.clients ?? new Set();

  const frame = (client, event, data, id) => {
    if (id) client.write(`id: ${id}\n`);
    client.write(`event: ${event}\n`);
    client.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  const broadcast = (threadId, event, data, id) => {
    for (const client of subscribers(threadId)) frame(client, event, data, id);
  };

  const rejection = (modelId) =>
    modelId === "rejected/model"
      ? {
          _tag: "ModelSelection.Rejected",
          message: `Model ${modelId} cannot run: GitHub Copilot is not connected`,
          candidates: [
            { entryId: "conn_01", name: "Claude Sonnet 4.5", billingLabel: "Capy API" },
            { entryId: "conn_02", name: "GPT-5.1", billingLabel: "OpenAI key" },
          ],
          rejection: "not_connected",
          modelId,
          service: "copilot",
          health: {
            state: "not_connected",
            kind: "subscription",
            provider: "GitHub Copilot",
            action: "connect",
          },
        }
      : null;

  const nextId = (prefix) => `${prefix}${String(++state.seq).padStart(6, "0")}`;

  const setStatus = (thread, status) => {
    thread.status = status;
    broadcast(thread.id, "status", { threadId: thread.id, status });
  };

  const lastUserLine = (text) => {
    const matches = [...text.matchAll(/^User: (.*)$/gm)];
    return matches.length > 0 ? matches.at(-1)[1] : text;
  };

  async function run(thread, userText) {
    const answer = `Fake answer for: ${lastUserLine(userText)}`;
    await new Promise((resolve) => setTimeout(resolve, runDelayMs));

    broadcast(thread.id, "run", { phase: "start" });
    setStatus(thread, "working");
    broadcast(thread.id, "turn", { phase: "start" });

    const words = answer.split(" ");
    for (let index = 0; index < words.length; index += 1) {
      const fragment = index === 0 ? words[index] : ` ${words[index]}`;
      broadcast(thread.id, "assistant", { callId: nextId("toolu_"), text: fragment });
      await new Promise((resolve) => setTimeout(resolve, frameGapMs));
    }

    broadcast(thread.id, "turn", { phase: "end", outcome: "settled" });

    const message = { id: nextId("msg_"), source: "assistant", text: answer };
    thread.messages.push(message);
    broadcast(thread.id, "transcript", message, message.id);

    broadcast(thread.id, "run", { phase: "end" });
    setStatus(thread, "idle");
  }

  function accept(thread, text) {
    const message = { id: nextId("msg_"), source: "user", text };
    thread.messages.push(message);
    state.received.push({ threadId: thread.id, text });
    setStatus(thread, "working");

    // A thread that cannot run for billing goes straight back to rest carrying an ask.
    if (String(text).includes("needs-credits")) {
      thread.needsYou = true;
      thread.ask = {
        key: "credits",
        kind: "credits",
        text: "Add credits or pick a plan to resume this thread",
        causeKey: "credits:balance",
      };
      setTimeout(() => {
        broadcast(thread.id, "run", { phase: "start" });
        setStatus(thread, "idle");
      }, 60);
      return message;
    }

    void run(thread, text);
    return message;
  }

  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    const path = url.pathname.replace(/^\/api\/v1/, "");

    let body = "";
    for await (const chunk of request) body += chunk;
    const json = body ? JSON.parse(body) : {};

    state.authSeen.push({ path, method: request.method, authorization: request.headers.authorization ?? null });

    const send = (status, payload) => {
      response.writeHead(status, { "content-type": "application/json", "x-capy-server": "fake", "x-request-id": "fakereq_1" });
      response.end(JSON.stringify(payload));
    };

    if (path === "/projects" && request.method === "GET") {
      return send(200, {
        items: [
          { id: "project_alpha", code: "ALPHA", name: "Alpha", visibility: "shared", thread_count: 3 },
          { id: "project_beta", code: "BETA", name: "Beta", visibility: "private", thread_count: 0 },
        ],
        cursor: null,
      });
    }

    if (path === "/usage/balance" && request.method === "GET") {
      return send(200, {
        currency: "USD",
        remainingDollars: 42.5,
        unlimited: false,
        periodStart: "2026-12-01T00:00:00.000Z",
        periodEnd: "2027-01-01T00:00:00.000Z",
      });
    }

    if (path === "/models" && request.method === "GET") {
      return send(200, {
        items: [{ id: "fake/model-a", name: "Fake A", route: "capy", billing: "Capy API" }],
        default: { modelId: "fake/model-a", source: "capy" },
      });
    }

    if (path === "/threads" && request.method === "POST") {
      const rejected = rejection(json.model?.modelId);
      if (rejected) return send(400, rejected);

      const thread = {
        id: nextId("jam_"),
        status: "idle",
        messages: [],
        clients: new Set(),
        clientKeys: new Set(),
        requestId: json.requestId,
        prompt: json.message,
      };
      state.created.push({ id: thread.id, body: json });
      state.threads.set(thread.id, thread);
      accept(thread, json.message);
      return send(200, { id: thread.id, status: thread.status, title: null, archived: false });
    }

    const threadMatch = path.match(/^\/threads\/([^/]+)(\/.*)?$/);
    if (!threadMatch) return send(404, { _tag: "capy/NotFound" });

    const thread = state.threads.get(threadMatch[1]);
    if (!thread) return send(404, { _tag: "capy/ThreadNotFound" });
    const rest = threadMatch[2] ?? "";

    if (rest === "/message" && request.method === "POST") {
      const rejected = rejection(json.model?.modelId);
      if (rejected) return send(400, rejected);

      if (json.clientKey && thread.clientKeys.has(json.clientKey)) {
        return send(200, { id: nextId("msg_"), deduped: true });
      }
      if (json.clientKey) thread.clientKeys.add(json.clientKey);
      const message = accept(thread, json.text);
      return send(200, { id: message.id, deduped: false });
    }

    if (rest === "" && request.method === "GET") {
      return send(200, {
        id: thread.id,
        status: thread.status,
        archived: false,
        title: null,
        needsYou: Boolean(thread.needsYou),
        ask: thread.ask ?? null,
      });
    }

    if (rest === "/messages" && request.method === "GET") {
      return send(200, { items: thread.messages, cursor: null, beforeCursor: null });
    }

    if (rest === "/stream" && request.method === "GET") {
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      response.write("retry: 2000\n\n");
      thread.clients.add(response);
      response.on("close", () => thread.clients.delete(response));
      frame(response, "status", { threadId: thread.id, status: thread.status });
      return;
    }

    return send(404, { _tag: "capy/NotFound" });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();

  return {
    baseUrl: `http://127.0.0.1:${port}/api/v1`,
    state,
    async close() {
      for (const thread of state.threads.values()) {
        for (const client of thread.clients) client.end();
      }
      server.close();
      await once(server, "close");
    },
  };
}

export async function readSSE(response, onFrame) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const frames = [];

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let index;
    while ((index = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);

      if (block.startsWith("data: ")) {
        const raw = block.slice(6).trim();
        frames.push(raw);
        onFrame?.(raw);
      } else if (block.startsWith("event: ")) {
        frames.push(block);
      }
    }
  }

  return frames;
}
