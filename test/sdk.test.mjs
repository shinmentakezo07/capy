import test from "node:test";
import assert from "node:assert/strict";
import OpenAI from "openai";

import { startFakeCapy } from "./fake-capy.mjs";

let fake;
let app;
let client;

test.before(async () => {
  fake = await startFakeCapy({ runDelayMs: 60, frameGapMs: 8 });

  process.env.CAPY_BASE_URL = fake.baseUrl;
  process.env.CAPY_API_KEY = "capy_test";
  process.env.CAPY_PROJECT_ID = "project_test";
  process.env.PROXY_API_KEY = "proxy_secret";
  process.env.CAPY_TIMEOUT_MS = "10000";
  process.env.LOG_LEVEL = "silent";

  const { buildServer } = await import("../src/server.js");
  app = buildServer();
  await app.listen({ port: 0, host: "127.0.0.1" });

  client = new OpenAI({
    apiKey: "proxy_secret",
    baseURL: `http://127.0.0.1:${app.server.address().port}/v1`,
    maxRetries: 0,
  });
});

test.after(async () => {
  await app?.close();
  await fake?.close();
});

test("the OpenAI SDK reads a completion from the proxy", async () => {
  const completion = await client.chat.completions.create({
    model: "fake/model-a",
    messages: [{ role: "user", content: "sdk hello" }],
  });

  assert.equal(completion.choices[0].message.content, "Fake answer for: sdk hello");
  assert.equal(completion.choices[0].finish_reason, "stop");
});

test("the OpenAI SDK streams from the proxy", async () => {
  const stream = await client.chat.completions.create({
    model: "fake/model-a",
    messages: [{ role: "user", content: "sdk stream" }],
    stream: true,
  });

  let text = "";
  let sawStop = false;

  for await (const chunk of stream) {
    text += chunk.choices[0]?.delta?.content ?? "";
    if (chunk.choices[0]?.finish_reason === "stop") sawStop = true;
  }

  assert.equal(text, "Fake answer for: sdk stream");
  assert.ok(sawStop);
});

test("the OpenAI SDK lists models", async () => {
  const models = await client.models.list();
  assert.equal(models.data[0].id, "fake/model-a");
});
