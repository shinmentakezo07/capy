import test from "node:test";
import assert from "node:assert/strict";

import { readSSE, startFakeCapy } from "./fake-capy.mjs";

let fake;
let app;
let baseUrl;

const auth = { authorization: "Bearer proxy_secret", "content-type": "application/json" };

async function post(path, body, headers = auth) {
  return fetch(baseUrl + path, { method: "POST", headers, body: JSON.stringify(body) });
}

test.before(async () => {
  fake = await startFakeCapy({ runDelayMs: 80, frameGapMs: 10 });

  process.env.CAPY_BASE_URL = fake.baseUrl;
  process.env.CAPY_API_KEY = "capy_test";
  process.env.CAPY_PROJECT_ID = "project_test";
  process.env.PROXY_API_KEY = "proxy_secret";
  process.env.CAPY_TIMEOUT_MS = "10000";
  process.env.LOG_LEVEL = "silent";

  const { buildServer } = await import("../src/server.js");
  app = buildServer();
  await app.listen({ port: 0, host: "127.0.0.1" });
  baseUrl = `http://127.0.0.1:${app.server.address().port}`;
});

test.after(async () => {
  await app?.close();
  await fake?.close();
});

test("rejects a wrong proxy key", async () => {
  const response = await post(
    "/v1/chat/completions",
    { model: "fake/model-a", messages: [{ role: "user", content: "hi" }] },
    { authorization: "Bearer nope", "content-type": "application/json" },
  );

  assert.equal(response.status, 401);
  const body = await response.json();
  assert.equal(body.error.code, "invalid_api_key");
});

test("a gate key configured means the header is mandatory", async () => {
  const response = await fetch(baseUrl + "/v1/models");
  assert.equal(response.status, 401);
  const body = await response.json();
  assert.equal(body.error.code, "invalid_api_key");
  assert.match(body.error.message, /Missing API key/);
});
test("answers a first turn as an OpenAI completion", async () => {
  const response = await post("/v1/chat/completions", {
    model: "capy/fake/model-a",
    messages: [
      { role: "system", content: "be terse" },
      { role: "user", content: "hello one" },
    ],
  });

  assert.equal(response.status, 200);
  const threadId = response.headers.get("x-capy-thread-id");
  assert.match(threadId, /^jam_/);

  const body = await response.json();
  assert.equal(body.object, "chat.completion");
  assert.equal(body.choices[0].message.role, "assistant");
  assert.equal(body.choices[0].message.content, "Fake answer for: hello one");
  assert.equal(body.choices[0].finish_reason, "stop");
  assert.equal(body.capy_thread_id, threadId);
  assert.ok(body.usage.total_tokens > 0);

  const created = fake.state.received.find((entry) => entry.threadId === threadId);
  assert.ok(created.text.includes("hello one"));
  globalThis.firstThreadId = threadId;
});

test("continues the same thread and sends only the new message", async () => {
  const response = await post("/v1/chat/completions", {
    model: "capy/fake/model-a",
    messages: [
      { role: "system", content: "be terse" },
      { role: "user", content: "hello one" },
      { role: "assistant", content: "Fake answer for: hello one" },
      { role: "user", content: "second question" },
    ],
  });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.capy_thread_id, globalThis.firstThreadId);
  assert.equal(body.choices[0].message.content, "Fake answer for: second question");

  const threadMessages = fake.state.received.filter((entry) => entry.threadId === body.capy_thread_id);
  assert.equal(threadMessages.length, 2);
  assert.equal(threadMessages[1].text, "second question");
});

test("returns the stored answer when a request is retried verbatim", async () => {
  const payload = {
    model: "capy/fake/model-a",
    messages: [
      { role: "system", content: "be terse" },
      { role: "user", content: "hello one" },
      { role: "assistant", content: "Fake answer for: hello one" },
      { role: "user", content: "second question" },
    ],
  };

  const before = fake.state.received.length;
  const response = await post("/v1/chat/completions", payload);

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.choices[0].message.content, "Fake answer for: second question");
  assert.equal(fake.state.received.length, before);
});

test("streams chat.completion.chunk frames and [DONE]", async () => {
  const response = await post("/v1/chat/completions", {
    model: "capy/fake/model-a",
    stream: true,
    stream_options: { include_usage: true },
    messages: [{ role: "user", content: "stream please" }],
  });

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);

  const chunks = [];
  let done = false;

  await readSSE(response, (raw) => {
    if (raw === "[DONE]") {
      done = true;
      return;
    }
    chunks.push(JSON.parse(raw));
  });

  assert.ok(done, "stream ends with [DONE]");
  assert.equal(chunks[0].object, "chat.completion.chunk");
  assert.equal(chunks[0].choices[0].delta.role, "assistant");

  const content = chunks
    .map((chunk) => chunk.choices?.[0]?.delta?.content ?? "")
    .join("");
  assert.equal(content, "Fake answer for: stream please");

  const finish = chunks.find((chunk) => chunk.choices?.[0]?.finish_reason);
  assert.equal(finish.choices[0].finish_reason, "stop");

  const usage = chunks.find((chunk) => chunk.usage);
  assert.ok(usage.usage.total_tokens > 0);
});

test("forwards Capy response headers and always answers with a request id", async () => {
  const response = await fetch(baseUrl + "/v1/models", { headers: auth });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-capy-server"), "fake");
  assert.ok(response.headers.get("x-request-id"));
});

test("accepts a coding-agent payload with tools and a json response format", async () => {
  const response = await post("/v1/chat/completions", {
    model: "capy/fake/model-a",
    temperature: 0.2,
    max_tokens: 256,
    tools: [
      {
        type: "function",
        function: { name: "read_file", parameters: { type: "object", properties: { path: { type: "string" } } } },
      },
    ],
    tool_choice: "auto",
    response_format: { type: "json_object" },
    messages: [{ role: "user", content: "list the files" }],
  });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.choices[0].message.content, "Fake answer for: list the files");

  const sent = [...fake.state.received].reverse().find((entry) => entry.text.includes("list the files"));
  assert.match(sent.text, /single JSON object/);
});

test("a streamed response carries the thread and upstream headers", async () => {
  const response = await post("/v1/chat/completions", {
    model: "capy/fake/model-a",
    stream: true,
    messages: [{ role: "user", content: "headers please" }],
  });

  assert.equal(response.status, 200);
  assert.match(response.headers.get("x-capy-thread-id"), /^jam_/);
  assert.equal(response.headers.get("x-capy-server"), "fake");
  await response.text();
});
test("lists models in OpenAI shape", async () => {
  const response = await fetch(baseUrl + "/v1/models", { headers: auth });
  assert.equal(response.status, 200);

  const body = await response.json();
  assert.equal(body.object, "list");
  assert.equal(body.data[0].id, "fake/model-a");
  assert.equal(body.data[0].object, "model");
});

test("maps Capy errors to OpenAI error bodies", async () => {
  const response = await fetch(baseUrl + "/v1/capy/threads/jam_missing", { headers: auth });
  assert.equal(response.status, 404);

  const body = await response.json();
  assert.equal(body.error.code, "capy/ThreadNotFound");
});

test("reports a rejected model with its candidate connections", async () => {
  const response = await post("/v1/chat/completions", {
    model: "rejected/model",
    messages: [{ role: "user", content: "pick a model" }],
  });

  assert.equal(response.status, 400);
  const body = await response.json();

  assert.equal(body.error.param, "model");
  assert.equal(body.error.code, "model_not_found");
  assert.equal(body.error.capy_code, "ModelSelection.Rejected");
  assert.equal(body.error.candidates.length, 2);
  assert.equal(body.error.candidates[0].name, "Claude Sonnet 4.5");
  assert.equal(body.error.health.action, "connect");
  assert.match(body.error.message, /candidates: Claude Sonnet 4.5 \(Capy API\), GPT-5.1 \(OpenAI key\)/);
});

test("surfaces a thread Capy cannot run as insufficient_quota", async () => {
  const response = await post("/v1/chat/completions", {
    model: "capy/fake/model-a",
    messages: [{ role: "user", content: "needs-credits please" }],
  });

  assert.equal(response.status, 402);
  const body = await response.json();

  assert.equal(body.error.type, "insufficient_quota");
  assert.equal(body.error.code, "credits");
  assert.equal(body.error.capy_ask.key, "credits");
  assert.match(body.error.message, /Add credits or pick a plan/);
  assert.match(body.error.capy_thread_id, /^jam_/);
});

test("rejects a request without a user message", async () => {
  const response = await post("/v1/chat/completions", {
    model: "fake/model-a",
    messages: [{ role: "system", content: "only a system prompt" }],
  });

  assert.equal(response.status, 400);
  const body = await response.json();
  assert.match(body.error.message, /user message/);
});
