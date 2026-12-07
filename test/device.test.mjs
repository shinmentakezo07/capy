import test from "node:test";
import assert from "node:assert/strict";

import { startFakeCapy } from "./fake-capy.mjs";

const DEVICE_ID = "machine_test_device";
const ROOT = "C:\\Users\\tester\\project";

let fake;
let app;
let baseUrl;

const auth = { authorization: "Bearer proxy_secret", "content-type": "application/json" };

async function post(path, body) {
  return fetch(baseUrl + path, { method: "POST", headers: auth, body: JSON.stringify(body) });
}

test.before(async () => {
  fake = await startFakeCapy({ runDelayMs: 60, frameGapMs: 8 });

  process.env.CAPY_BASE_URL = fake.baseUrl;
  process.env.CAPY_API_KEY = "capy_test";
  process.env.CAPY_PROJECT_ID = "project_test";
  process.env.PROXY_API_KEY = "proxy_secret";
  process.env.CAPY_TIMEOUT_MS = "10000";
  process.env.LOG_LEVEL = "silent";
  process.env.CAPY_DEVICE_ID = DEVICE_ID;
  process.env.CAPY_DEVICE_ROOT = ROOT;
  delete process.env.CAPY_DEVICE_KIND;

  const { buildServer } = await import("../src/server.js");
  app = buildServer();
  await app.listen({ port: 0, host: "127.0.0.1" });
  baseUrl = `http://127.0.0.1:${app.server.address().port}`;
});

test.after(async () => {
  await app?.close();
  await fake?.close();
});

test("threads are created on the paired device instead of a cloud machine", async () => {
  const response = await post("/v1/chat/completions", {
    model: "deepseek/deepseek-v4.1-flash-1017",
    messages: [{ role: "user", content: "run this locally" }],
  });

  assert.equal(response.status, 200);

  const create = fake.state.created.at(-1);
  assert.equal(create.body.device.deviceId, DEVICE_ID);
  assert.equal(create.body.device.workspace.kind, "linked");
  assert.equal(create.body.device.workspace.root, ROOT);
  assert.equal(create.body.machineSize, undefined, "no cloud machine size when a device is named");
  assert.equal(create.body.model.modelId, "deepseek/deepseek-v4.1-flash-1017");
});

test("the same prompt on a different model is a different thread", async () => {
  const before = fake.state.created.length;

  await post("/v1/chat/completions", {
    model: "anthropic/other-model",
    messages: [{ role: "user", content: "run this locally" }],
  });

  assert.equal(fake.state.created.length, before + 1);
  assert.notEqual(fake.state.created.at(-1).body.requestId, fake.state.created.at(-2).body.requestId);
});

test("a caller can target another device per request", async () => {
  const response = await post("/v1/chat/completions", {
    capy_device: "machine_other",
    capy_device_root: "/home/tester/code",
    model: "deepseek/deepseek-v4.1-flash-1017",
    messages: [{ role: "user", content: "run over there" }],
  });

  assert.equal(response.status, 200);

  const create = fake.state.created.at(-1);
  assert.equal(create.body.device.deviceId, "machine_other");
  assert.equal(create.body.device.workspace.root, "/home/tester/code");
});

test("without a device the thread keeps a cloud machine size", async () => {
  process.env.CAPY_DEVICE_ID = "";
  const { deviceTarget } = await import("../src/openai.js");
  assert.equal(deviceTarget({ deviceId: "" }), null);

  const worktree = deviceTarget({ deviceId: "machine_x", kind: "worktree" });
  assert.deepEqual(worktree.workspace, { kind: "worktree" });
});
