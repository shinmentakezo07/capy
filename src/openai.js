// Runs the thread on a paired device instead of a cloud machine.
// A linked workspace needs a root; without one the target is a worktree on that device.
export function deviceTarget({ deviceId, root, kind } = {}) {
  if (!deviceId) return null;

  const workspace = kind === "worktree" || (!kind && !root)
    ? { kind: "worktree", ...(root ? { root } : {}) }
    : { kind: "linked", root: root || undefined };

  return { deviceId, workspace };
}

const REASONING_MODES = new Set([
  "none", "instant", "minimal", "low", "medium", "high", "xhigh", "max",
]);

export function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part?.type === "text" || part?.type === "input_text") return part.text ?? "";
        if (part?.type === "image_url" || part?.type === "input_image") return "[image omitted]";
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

export function parseConversation(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const system = [];
  const turns = [];
  const userTexts = [];

  for (const message of messages) {
    const text = textOf(message?.content).trim();
    if (!text) continue;

    switch (message.role) {
      case "system":
      case "developer":
        system.push(text);
        break;
      case "user":
        turns.push(`User: ${text}`);
        userTexts.push(text);
        break;
      case "assistant":
        turns.push(`Assistant: ${text}`);
        break;
      case "tool":
        turns.push(`Tool result: ${text}`);
        break;
      default:
        turns.push(`${message.role}: ${text}`);
    }
  }

  if (userTexts.length === 0) {
    throw Object.assign(new Error("messages must contain at least one user message"), {
      statusCode: 400,
      type: "invalid_request_error",
    });
  }

  return { system: system.join("\n\n").trim(), turns, userTexts };
}

export const JSON_INSTRUCTION = "Reply with a single JSON object and nothing else.";

export function threadPrompt(conversation, { json = false } = {}) {
  const parts = [];
  if (conversation.system) parts.push(conversation.system);
  parts.push(conversation.turns.join("\n\n"));
  parts.push(
    "Reply to the last user message as the assistant. Keep the reply to the answer itself and do not repeat this transcript.",
  );
  if (json) parts.push(JSON_INSTRUCTION);
  return parts.join("\n\n---\n\n");
}

export function resolveModel(requested) {
  if (!requested || requested === "default" || requested === "auto") return null;

  const aliases = parseAliases();
  if (aliases[requested]) return aliases[requested];

  const unqualified = requested.startsWith("capy/") ? requested.slice("capy/".length) : requested;
  return unqualified;
}

function parseAliases() {
  if (!process.env.CAPY_MODEL_ALIASES) return {};
  try {
    const parsed = JSON.parse(process.env.CAPY_MODEL_ALIASES);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function modelSelection(body) {
  const modelId = resolveModel(body.model);
  const reasoningMode = body.reasoning_effort ?? body.reasoningMode;

  if (modelId && REASONING_MODES.has(reasoningMode)) {
    return { modelId, reasoningMode };
  }
  if (modelId) return { modelId };
  return null;
}

const estimateTokens = (text) => Math.max(1, Math.round(text.length / 4));

export function completionPayload({ id, model, content, promptText, completionText, threadId, finishReason = "stop" }) {
  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: finishReason,
        logprobs: null,
      },
    ],
    usage: {
      prompt_tokens: estimateTokens(promptText),
      completion_tokens: estimateTokens(completionText),
      total_tokens: estimateTokens(promptText) + estimateTokens(completionText),
    },
    capy_thread_id: threadId,
  };
}

export function chunkPayload({ id, model, delta, finishReason = null, threadId }) {
  return {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta, finish_reason: finishReason, logprobs: null }],
    ...(threadId ? { capy_thread_id: threadId } : {}),
  };
}

export function modelPayload(models) {
  return {
    object: "list",
    data: models.map((model) => ({
      id: model.id,
      object: "model",
      created: 0,
      owned_by: model.route === "capy" ? "capy" : (model.billing ?? "capy"),
      name: model.name,
    })),
  };
}

export function errorPayload(message, { type = "api_error", param = null, code = null, ...extra } = {}) {
  return { error: { message, type, param, code, ...extra } };
}

// A Capy thread that cannot start on the requested model answers ModelSelection.Rejected with
// candidate connections (entryId, name, billingLabel) and the health of the failing one.
export function modelRejectionPayload(error) {
  const data = error.data ?? {};
  const candidates = Array.isArray(data.candidates) ? data.candidates : [];
  const health = data.health ?? null;
  const state = health?.state ?? data.rejection ?? "not_connected";
  const labels = candidates.map((candidate) => `${candidate.name} (${candidate.billingLabel})`);

  const details = [
    data.message ?? error.message,
    health?.provider ? `${health.kind === "subscription" ? "subscription" : "key"} ${health.provider} is ${state}` : state,
    health?.action ? `action: ${health.action}` : null,
    health?.resetsAt ? `resets at ${health.resetsAt}` : null,
    labels.length > 0 ? `candidates: ${labels.join(", ")}` : null,
  ].filter(Boolean);

  return errorPayload(details.join("; "), {
    type: "invalid_request_error",
    param: "model",
    code: "model_not_found",
    capy_code: error.tag,
    model_id: data.modelId ?? null,
    candidates,
    health,
  });
}
