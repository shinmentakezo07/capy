import Fastify from "fastify";
import { readFileSync } from "node:fs";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";

import { config } from "./config.js";
import { CapyClient, CapyError } from "./capy.js";
import {
  chunkPayload,
  completionPayload,
  errorPayload,
  modelPayload,
  modelRejectionPayload,
  JSON_INSTRUCTION,
  deviceTarget,
  modelSelection,
  parseConversation,
  threadPrompt,
} from "./openai.js";
import { AccountError, AccountStore } from "./accounts.js";
import { SessionStore, hash } from "./sessions.js";
import { assistantSnapshot, followTurn, latestAnswer } from "./turn.js";

const ADMIN_HTML = readFileSync(new URL("./admin.html", import.meta.url), "utf8");

const unauthorized = (message) =>
  Object.assign(new Error(message), { statusCode: 401, type: "invalid_api_key", code: "invalid_api_key" });

const badRequest = (message) =>
  Object.assign(new Error(message), { statusCode: 400, type: "invalid_request_error" });

function bearerOf(request) {
  const header = request.headers.authorization ?? request.headers["x-api-key"] ?? "";
  return String(header).replace(/^Bearer\s+/i, "").trim();
}

const safeEqual = (left, right) => {
  const a = Buffer.from(String(left ?? ""));
  const b = Buffer.from(String(right ?? ""));
  return a.length === b.length && timingSafeEqual(a, b);
};

// Resolves who a request acts as: an explicit account reference, a stored key, or the process default.
function resolveIdentity({ request, body = {}, accounts }) {
  const bearer = bearerOf(request);
  const accountRef = body.capy_account ?? request.headers["x-capy-account"] ?? null;

  // A configured gate key is mandatory: omitting the header must not be a way around it.
  if (config.proxyApiKey && bearer !== config.proxyApiKey) {
    throw unauthorized(bearer ? "Incorrect API key provided" : "Missing API key");
  }

  if (accounts) {
    const account = accounts.match({ accountRef, bearer: config.proxyApiKey ? null : bearer });
    if (account) return accountIdentity(accounts, account, body);
    if (accountRef) throw new AccountError(`no account labelled "${accountRef}"`, 404);

    // Keyless callers (no header, or a placeholder like "sk-no-key") ride the default account.
    const placeholder = !bearer || !bearer.startsWith("capy_");
    if (placeholder && (config.proxyApiKey || !config.capyApiKey)) {
      const fallback = accounts.get(accounts.state.defaultAccountId);
      if (fallback) return accountIdentity(accounts, fallback, body);
    }
  }

  const gateKey = config.capyApiKey || (config.proxyApiKey ? null : bearer) || null;

  if (!gateKey) {
    throw unauthorized(
      "No Capy API key: connect an account in /admin, set CAPY_API_KEY, or send a key as the bearer token",
    );
  }

  return {
    apiKey: gateKey,
    projectId: body.capy_project_id ?? config.projectId,
    model: config.defaultModel,
    account: null,
  };
}

function accountIdentity(accounts, account, body = {}) {
  return {
    apiKey: accounts.apiKeyOf(account.id),
    projectId: body.capy_project_id ?? account.projectId ?? config.projectId,
    model: account.defaultModel ?? config.defaultModel,
    account,
  };
}

function touchAccount(accounts, account) {
  if (!accounts || !account) return;
  const last = account.lastUsedAt ? Date.parse(account.lastUsedAt) : 0;
  if (Date.now() - last < 60_000) return;
  void accounts.markUsed(account.id).catch(() => {});
}

function requireAdmin(request, reply, done) {
  const password = config.adminPassword || config.proxyApiKey;

  if (!password) {
    const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.ip);
    if (!local) {
      return reply
        .code(403)
        .send(errorPayload("admin is localhost-only until ADMIN_PASSWORD is set", { type: "invalid_request_error" }));
    }
    return done();
  }

  const [scheme, encoded] = String(request.headers.authorization ?? "").split(" ");
  if (scheme?.toLowerCase() === "basic" && encoded) {
    const decoded = Buffer.from(encoded, "base64").toString("utf8");
    const passwordPart = decoded.slice(decoded.indexOf(":") + 1);
    if (safeEqual(passwordPart, password)) return done();
  }

  reply.header("www-authenticate", 'Basic realm="capybara admin"');
  return reply
    .code(401)
    .send(errorPayload("admin credentials required", { type: "invalid_api_key", code: "invalid_api_key" }));
}

// What the Capy API can say about a key: its projects, the models it may run, and the org balance.
async function discover(client) {
  const [projects, models, balance] = await Promise.all([
    client.request("GET", "/projects"),
    client.listModels(),
    client.request("GET", "/usage/balance").catch(() => null),
  ]);

  return {
    projects: (projects.items ?? []).map((project) => ({
      id: project.id,
      code: project.code ?? null,
      name: project.name ?? null,
    })),
    modelsCount: (models.items ?? []).length,
    defaultModel: models.default?.modelId ?? null,
    balance: balance
      ? {
          remainingDollars: balance.remainingDollars ?? null,
          unlimited: Boolean(balance.unlimited),
          currency: balance.currency ?? "USD",
          periodEnd: balance.periodEnd ?? null,
        }
      : null,
    syncedAt: new Date().toISOString(),
  };
}

function countSentUserTexts(items, userTexts) {
  const fromTranscript = (items ?? []).filter((item) => item.source === "user").map((item) => item.text?.trim());
  let matched = 0;
  for (const text of userTexts) {
    if (fromTranscript[matched] === text) matched += 1;
    else break;
  }
  return matched;
}

const FORWARDED_HEADERS = new Set([
  "x-request-id",
  "request-id",
  "retry-after",
  "ratelimit-limit",
  "ratelimit-remaining",
  "ratelimit-reset",
]);

// Same whitelist as an object, for a hand-written SSE response head.
function upstreamHeaderObject(client) {
  const out = {};
  const headers = client?.lastHeaders;

  if (headers) {
    for (const [name, value] of headers) {
      if (name.startsWith("x-capy-") || FORWARDED_HEADERS.has(name)) out[name] = value;
    }
  }

  return out;
}

// Carries Capy's own response headers (x-capy-*, request ids, rate-limit hints) back to the caller.
function forwardUpstreamHeaders(reply, client, request) {
  const headers = client?.lastHeaders;

  if (headers) {
    for (const [name, value] of headers) {
      if (name.startsWith("x-capy-") || FORWARDED_HEADERS.has(name)) reply.header(name, value);
    }
  }

  if (!reply.getHeader("x-request-id")) reply.header("x-request-id", request.id);
}

function openStream(reply, threadId, extra = {}) {
  reply.raw.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-capy-thread-id": threadId,
    "x-capy-account": extra.account ?? "",
    "access-control-allow-origin": "*",
    ...extra.headers,
  });
  reply.hijack();

  return {
    send: (payload) => reply.raw.write(`data: ${JSON.stringify(payload)}\n\n`),
    end: () => {
      reply.raw.write("data: [DONE]\n\n");
      reply.raw.end();
    },
  };
}

function streamAnswer(reply, { completionId, modelLabel, threadId, text, client, account }) {
  const stream = openStream(reply, threadId, { account, headers: upstreamHeaderObject(client) });
  stream.send(
    chunkPayload({ id: completionId, model: modelLabel, delta: { role: "assistant", content: "" }, threadId }),
  );
  if (text) stream.send(chunkPayload({ id: completionId, model: modelLabel, delta: { content: text } }));
  stream.send(chunkPayload({ id: completionId, model: modelLabel, delta: {}, finishReason: "stop" }));
  stream.end();
  return reply;
}

export function buildServer({
  sessions = new SessionStore({ max: config.maxSessions, ttlMs: config.sessionTtlMs }),
  accounts = null,
} = {}) {
  const app = Fastify({ logger: { level: config.logLevel }, bodyLimit: 8 * 1024 * 1024 });

  app.addHook("onSend", async (_request, reply) => {
    reply.header("access-control-allow-origin", "*");
    reply.header(
      "access-control-allow-headers",
      "authorization, content-type, x-api-key, x-capy-thread-id, x-capy-account",
    );
    reply.header("access-control-allow-methods", "GET, POST, PATCH, DELETE, OPTIONS");
    reply.header("access-control-expose-headers", "x-request-id, x-capy-thread-id, x-capy-account, x-capy-server");
    if (!reply.getHeader("x-request-id")) reply.header("x-request-id", _request.id);
  });

  app.options("/*", async (_request, reply) => reply.code(204).send());

  app.get("/health", async () => ({
    ok: true,
    upstream: config.capyBaseUrl,
    projectId: config.projectId || null,
    defaultModel: config.defaultModel || null,
    sessions: sessions.sessions.size,
    accounts: accounts ? accounts.size : 0,
    admin: config.adminPassword || config.proxyApiKey ? "password" : "localhost",
  }));

  app.get("/v1/models", async (request, reply) => {
    const identity = resolveIdentity({ request, accounts });
    touchAccount(accounts, identity.account);

    const client = new CapyClient({ apiKey: identity.apiKey });
    const models = await client.listModels();
    forwardUpstreamHeaders(reply, client, request);
    return modelPayload(models.items ?? []);
  });

  app.get("/v1/accounts", async (request) => {
    resolveIdentity({ request, accounts });
    return { object: "list", data: accounts ? accounts.list() : [], default: accounts?.state.defaultAccountId ?? null };
  });

  app.get("/v1/capy/threads/:threadId", async (request) => {
    const identity = resolveIdentity({ request, accounts });
    touchAccount(accounts, identity.account);

    const client = new CapyClient({ apiKey: identity.apiKey });
    const [thread, messages] = await Promise.all([
      client.getThread(request.params.threadId),
      client.listMessages(request.params.threadId),
    ]);

    return {
      thread,
      messages: (messages.items ?? []).map((item) => ({ source: item.source, tool: item.tool, text: item.text })),
    };
  });

  app.post("/v1/chat/completions", async (request, reply) => {
    const body = request.body ?? {};
    const identity = resolveIdentity({ request, body, accounts });
    touchAccount(accounts, identity.account);

    const projectId = identity.projectId ?? "";
    const client = new CapyClient({ apiKey: identity.apiKey, projectId });

    const conversation = parseConversation(body);
    const requestedModel = body.model && body.model !== "default" ? body.model : identity.model;
    const model = modelSelection({ ...body, model: requestedModel });
    const modelLabel = requestedModel ?? "capy";
    const accountId = identity.account?.id ?? null;
    const streaming = Boolean(body.stream);
    const wantsJson = body.response_format?.type === "json_object";
    const device =
      deviceTarget({
        deviceId: body.capy_device ?? config.deviceId,
        root: body.capy_device_root ?? config.deviceRoot,
        kind: config.deviceKind,
      }) ?? null;

    const completionId = `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 24)}`;
    const controller = new AbortController();
    const socket = request.raw.socket;
    const onClose = () => {
      if (!reply.raw.writableEnded) controller.abort();
    };
    socket?.once("close", onClose);

    const explicitThread = body.capy_thread_id ?? request.headers["x-capy-thread-id"] ?? null;
    const session = explicitThread
      ? null
      : sessions.find({
          accountId,
          projectId,
          system: conversation.system,
          modelId: model?.modelId,
          userTexts: conversation.userTexts,
        });

    const threadId = explicitThread ?? session?.threadId ?? null;
    let activeThread = threadId;
    let alreadySent = session?.userTexts.length ?? 0;
    let baseline = new Set();

    try {
      if (activeThread) {
        baseline = await assistantSnapshot(client, activeThread, { signal: controller.signal });
        if (!session) {
          const page = await client.listMessages(activeThread, { signal: controller.signal });
          alreadySent = countSentUserTexts(page.items, conversation.userTexts);
        }

        const pending = conversation.userTexts.slice(alreadySent);
        const text = pending.length > 0 ? pending.join("\n\n") : conversation.userTexts.at(-1);
        const outbound = wantsJson ? `${text}\n\n${JSON_INSTRUCTION}` : text;

        const receipt = await client.sendMessage(
          activeThread,
          {
            text: outbound,
            delivery: body.capy_delivery ?? config.defaultDelivery,
            clientKey: hash(`${activeThread}:${conversation.userTexts.join("\u0000")}`),
            ...(model ? { model } : {}),
          },
          { signal: controller.signal },
        );

        if (receipt?.deduped) {
          const earlier = await latestAnswer(client, activeThread, new Set(), { signal: controller.signal });
          reply.header("x-capy-thread-id", activeThread);
          reply.header("x-capy-account", accountId ?? "");
          forwardUpstreamHeaders(reply, client, request);

          if (!streaming) {
            return completionPayload({
              id: completionId,
              model: modelLabel,
              content: earlier,
              promptText: conversation.turns.join("\n"),
              completionText: earlier,
              threadId: activeThread,
            });
          }

          return streamAnswer(reply, {
            completionId,
            modelLabel,
            threadId: activeThread,
            text: earlier,
            client,
            account: accountId ?? "",
          });
        }
      } else {
        const thread = await client.createThread(
          {
            requestId: hash(
              `${projectId}:${model?.modelId ?? ""}:${device?.deviceId ?? "cloud"}:${conversation.system}:${conversation.userTexts.join("\u0000")}`,
            ),
            message: threadPrompt(conversation, { json: wantsJson }),
            ...(model ? { model } : {}),
            ...(device ? { device } : {}),
            ...(!device && (body.capy_machine_size ?? config.machineSize)
              ? { machineSize: body.capy_machine_size ?? config.machineSize }
              : {}),
          },
          { signal: controller.signal },
        );

        activeThread = thread.id;
        baseline = new Set();
      }

      sessions.remember({
        threadId: activeThread,
        accountId,
        projectId,
        system: conversation.system,
        modelId: model?.modelId,
        userTexts: conversation.userTexts,
      });

      if (!streaming) {
        const result = await followTurn({
          client,
          threadId: activeThread,
          baseline,
          signal: controller.signal,
          onTool: (call) => request.log.debug({ tool: call?.name, text: call?.text }, "capy tool"),
        });

        const answer =
          result.text.trim() || (await latestAnswer(client, activeThread, baseline, { signal: controller.signal }));

        if (!answer && result.thread?.needsYou) {
          const ask = result.thread.ask ?? {};
          return reply.code(402).send(
            errorPayload(ask.text ?? "Capy needs attention before this thread can run", {
              type: "insufficient_quota",
              code: ask.kind ?? "needs_you",
              capy_ask: ask,
              capy_thread_id: activeThread,
            }),
          );
        }

        if (!answer && result.timedOut) {
          return reply.code(504).send(
            errorPayload(`Capy thread ${activeThread} did not answer within ${config.timeoutMs} ms`, {
              type: "timeout_error",
              code: "timeout",
            }),
          );
        }

        reply.header("x-capy-thread-id", activeThread);
        reply.header("x-capy-account", accountId ?? "");
        forwardUpstreamHeaders(reply, client, request);
        return completionPayload({
          id: completionId,
          model: modelLabel,
          content: answer,
          promptText: conversation.turns.join("\n"),
          completionText: answer,
          threadId: activeThread,
        });
      }

      const stream = openStream(reply, activeThread, {
        account: accountId ?? "",
        headers: upstreamHeaderObject(client),
      });
      stream.send(
        chunkPayload({
          id: completionId,
          model: modelLabel,
          delta: { role: "assistant", content: "" },
          threadId: activeThread,
        }),
      );

      let streamed = "";
      let timedOut = false;
      let blocked = null;

      try {
        const result = await followTurn({
          client,
          threadId: activeThread,
          baseline,
          signal: controller.signal,
          onText: (text) => {
            streamed += text;
            stream.send(chunkPayload({ id: completionId, model: modelLabel, delta: { content: text } }));
          },
        });
        timedOut = result.timedOut;
        if (!streamed.trim() && result.thread?.needsYou) blocked = result.thread.ask ?? {};

        if (!streamed.trim() && !blocked) {
          const answer = await latestAnswer(client, activeThread, baseline, { signal: controller.signal }).catch(
            () => "",
          );
          if (answer) {
            streamed = answer;
            stream.send(chunkPayload({ id: completionId, model: modelLabel, delta: { content: answer } }));
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          request.log.warn({ err: error, threadId: activeThread }, "capy stream failed");
          stream.send(errorPayload(String(error.message ?? error), { type: "api_error" }));
        }
      }

      if (blocked) {
        stream.send(
          errorPayload(blocked.text ?? "Capy needs attention before this thread can run", {
            type: "insufficient_quota",
            code: blocked.kind ?? "needs_you",
            capy_ask: blocked,
            capy_thread_id: activeThread,
          }),
        );
        stream.end();
        return reply;
      }

      stream.send(
        chunkPayload({
          id: completionId,
          model: modelLabel,
          delta: {},
          finishReason: timedOut && !streamed ? "length" : "stop",
        }),
      );

      if (body.stream_options?.include_usage) {
        const promptText = conversation.turns.join("\n");
        const promptTokens = Math.max(1, Math.round(promptText.length / 4));
        const completionTokens = Math.max(1, Math.round(streamed.length / 4));

        stream.send({
          ...chunkPayload({ id: completionId, model: modelLabel, delta: {}, finishReason: null }),
          choices: [],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: promptTokens + completionTokens,
          },
        });
      }

      stream.end();
      return reply;
    } finally {
      socket?.off("close", onClose);
    }
  });

  if (accounts) {
    app.register(
      async (instance) => {
        instance.addHook("preHandler", requireAdmin);

        instance.get("/", async (_request, reply) => reply.type("text/html; charset=utf-8").send(ADMIN_HTML));

        instance.get("/api/accounts", async () => ({
          accounts: accounts.list(),
          defaultAccountId: accounts.state.defaultAccountId,
        }));

        // Step one of connecting: prove the key works and pull everything the key can see.
        instance.post("/api/discover", async (request) => {
          const apiKey = String(request.body?.apiKey ?? "").trim();
          if (!apiKey) throw new AccountError("apiKey is required");

          const discovered = await discover(new CapyClient({ apiKey }));
          const primary = discovered.projects[0] ?? null;

          return {
            ...discovered,
            suggestedLabel: primary?.name ?? primary?.code ?? "capy",
            suggestedProjectId: primary?.id ?? null,
            keyHint: `${apiKey.slice(0, 5)}…${apiKey.slice(-4)}`,
          };
        });

        instance.post("/api/accounts", async (request, reply) => {
          const body = request.body ?? {};
          const apiKey = String(body.apiKey ?? "").trim();
          if (!apiKey) throw new AccountError("apiKey is required");

          const discovered = await discover(new CapyClient({ apiKey }));
          const account = await accounts.add({
            label: body.label || discovered.projects[0]?.name || "capy",
            owner: body.owner,
            organization: body.organization,
            projectId: body.projectId || discovered.projects[0]?.id || null,
            defaultModel: body.defaultModel || discovered.defaultModel || null,
            apiKey,
            projects: discovered.projects,
            modelsCount: discovered.modelsCount,
            balance: discovered.balance,
            syncedAt: discovered.syncedAt,
          });

          return reply.code(201).send(account);
        });

        // Re-run discovery for a stored account, so projects, models, and balance stay current.
        instance.post("/api/accounts/:id/refresh", async (request) => {
          const account = accounts.get(request.params.id);
          if (!account) throw new AccountError("account not found", 404);

          const discovered = await discover(new CapyClient({ apiKey: accounts.apiKeyOf(account.id) }));
          const stillValid = discovered.projects.some((project) => project.id === account.projectId);

          return accounts.update(account.id, {
            projects: discovered.projects,
            modelsCount: discovered.modelsCount,
            balance: discovered.balance,
            syncedAt: discovered.syncedAt,
            projectId: stillValid ? account.projectId : (discovered.projects[0]?.id ?? null),
            defaultModel: account.defaultModel ?? discovered.defaultModel ?? null,
          });
        });

        instance.patch("/api/accounts/:id", async (request) =>
          accounts.update(request.params.id, request.body ?? {}),
        );

        instance.delete("/api/accounts/:id", async (request) => accounts.remove(request.params.id));

        instance.post("/api/accounts/:id/default", async (request) => accounts.setDefault(request.params.id));

        instance.post("/api/accounts/:id/test", async (request) => {
          const account = accounts.get(request.params.id);
          if (!account) throw new AccountError("account not found", 404);

          const client = new CapyClient({ apiKey: accounts.apiKeyOf(account.id) });
          const models = await client.listModels();

          return { ok: true, models: (models.items ?? []).length, default: models.default?.modelId ?? null };
        });
      },
      { prefix: "/admin" },
    );
  }

  app.setErrorHandler((error, request, reply) => {
    const statusCode = error.statusCode ?? 500;

    if (error instanceof AccountError) {
      return reply.code(error.statusCode ?? 400).send(errorPayload(error.message, { type: "invalid_request_error" }));
    }

    if (error instanceof CapyError) {
      if (error.tag === "ModelSelection.Rejected") {
        request.log.warn({ model: error.data?.modelId }, "model selection rejected");
        return reply.code(400).send(modelRejectionPayload(error));
      }

      const type =
        error.status === 401
          ? "invalid_api_key"
          : error.status === 429
            ? "rate_limit_exceeded"
            : error.status === 404
              ? "not_found_error"
              : "api_error";

      request.log.warn({ err: error }, "capy upstream error");
      return reply.code(error.status).send(errorPayload(error.message, { type, code: error.tag }));
    }

    if (statusCode >= 500) request.log.error({ err: error }, "proxy error");

    return reply
      .code(statusCode)
      .send(errorPayload(error.message, { type: error.type ?? "api_error", code: error.code ?? null }));
  });

  return app;
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost", "::ffff:127.0.0.1"]);

// A keyless proxy on a public interface hands anyone who finds it your Capy credits.
export function bindingSafety({
  host = config.host,
  proxyApiKey = config.proxyApiKey,
  allowPublic = config.allowPublicKeyless,
} = {}) {
  if (LOOPBACK.has(host) || proxyApiKey || allowPublic) return { ok: true };

  return {
    ok: false,
    message:
      `refusing to listen on ${host} without PROXY_API_KEY: a keyless proxy on a public interface spends your Capy account. Set PROXY_API_KEY (clients send it as the bearer token, accounts are still chosen with x-capy-account), or set CAPYBARA_ALLOW_PUBLIC_KEYLESS=true if you really mean it.`,
  };
}
const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  if (!config.capyApiKey && !config.proxyApiKey) {
    console.warn("[capybara] CAPY_API_KEY is not set: clients must send a key or use an /admin account.");
  }
  if (!config.projectId) {
    console.warn(
      "[capybara] CAPY_PROJECT_ID is not set: threads run without a project checkout unless an account names one.",
    );
  }

  const binding = bindingSafety();
  if (!binding.ok) {
    console.error(`[capybara] ${binding.message}`);
    process.exit(1);
  }

  const logger = { warn: (_context, message) => console.warn(`[capybara] ${message}`) };
  const accounts = await new AccountStore({ file: config.accountsFile || undefined, logger }).init();

  const app = buildServer({ accounts });
  app
    .listen({ port: config.port, host: config.host })
    .then(() => {
      console.log(
        `[capybara] OpenAI-compatible endpoint: http://${config.host}:${config.port}/v1  (admin: /admin, ${accounts.size} account(s))`,
      );
    })
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
