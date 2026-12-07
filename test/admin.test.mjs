import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { startFakeCapy } from "./fake-capy.mjs";
import { AccountStore } from "../src/accounts.js";

const KEY_ONE = "capy_account_one_0123456789abcdef";
const KEY_TWO = "capy_account_two_fedcba9876543210";

let fake;
let app;
let store;
let baseUrl;
let accountsFile;

const admin = { authorization: `Basic ${Buffer.from("admin:s3cret").toString("base64")}` };
const post = (path, body, headers = admin) =>
  fetch(baseUrl + path, {
    method: "POST",
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });

test.before(async () => {
  fake = await startFakeCapy({ runDelayMs: 60, frameGapMs: 8 });

  const workdir = await mkdtemp(path.join(tmpdir(), "capybara-admin-"));
  accountsFile = path.join(workdir, "account.json");

  process.env.CAPY_BASE_URL = fake.baseUrl;
  process.env.CAPY_API_KEY = "";
  process.env.CAPY_PROJECT_ID = "";
  process.env.PROXY_API_KEY = "";
  process.env.ADMIN_PASSWORD = "s3cret";
  process.env.CAPY_TIMEOUT_MS = "10000";
  process.env.LOG_LEVEL = "silent";

  store = await new AccountStore({ file: accountsFile, secret: "admin-test-secret" }).init();

  const { buildServer } = await import("../src/server.js");
  app = buildServer({ accounts: store });
  await app.listen({ port: 0, host: "127.0.0.1" });
  baseUrl = `http://127.0.0.1:${app.server.address().port}`;
});

test.after(async () => {
  await app?.close();
  await fake?.close();
});

test("admin requires the password", async () => {
  const open = await fetch(`${baseUrl}/admin`);
  assert.equal(open.status, 401);
  assert.match(open.headers.get("www-authenticate") ?? "", /Basic/);

  const wrong = await fetch(`${baseUrl}/admin`, {
    headers: { authorization: `Basic ${Buffer.from("admin:nope").toString("base64")}` },
  });
  assert.equal(wrong.status, 401);

  const ok = await fetch(`${baseUrl}/admin`, { headers: admin });
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /capybara accounts/);
});

test("discovery fetches projects and models with the pasted key", async () => {
  const response = await post("/admin/api/discover", { apiKey: KEY_ONE });
  assert.equal(response.status, 200);

  const data = await response.json();
  assert.equal(data.projects.length, 2);
  assert.equal(data.projects[0].id, "project_alpha");
  assert.equal(data.modelsCount, 1);
  assert.equal(data.defaultModel, "fake/model-a");
  assert.equal(data.suggestedLabel, "Alpha");
  assert.equal(data.balance.remainingDollars, 42.5);
  assert.equal(data.balance.unlimited, false);
  assert.equal(data.keyHint, "capy_…cdef");

  const seen = fake.state.authSeen.find((entry) => entry.path === "/projects");
  assert.equal(seen.authorization, `Bearer ${KEY_ONE}`);
});

test("saving the account stores the discovered project and model", async () => {
  const response = await post("/admin/api/accounts", { apiKey: KEY_ONE, label: "one" });
  assert.equal(response.status, 201);

  const account = await response.json();
  assert.equal(account.label, "one");
  assert.equal(account.projectId, "project_alpha");
  assert.equal(account.defaultModel, "fake/model-a");
  assert.equal(account.modelsCount, 1);
  assert.equal(account.projects.length, 2);
  assert.equal(account.balance.remainingDollars, 42.5);

  const raw = await readFile(accountsFile, "utf8");
  assert.ok(!raw.includes(KEY_ONE), "account.json must not hold the plaintext key");
});

test("a request can pick an account by label and runs as its key", async () => {
  const response = await post(
    "/v1/chat/completions",
    { model: "fake/model-a", messages: [{ role: "user", content: "route me" }] },
    { "content-type": "application/json", "x-capy-account": "one" },
  );

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.choices[0].message.content, "Fake answer for: route me");

  const created = [...fake.state.authSeen].reverse().find((entry) => entry.method === "POST" && entry.path === "/threads");
  assert.equal(created.authorization, `Bearer ${KEY_ONE}`);
});

test("a request can pick an account by its key alone", async () => {
  const saved = await post("/admin/api/accounts", { apiKey: KEY_TWO, label: "two" });
  assert.equal(saved.status, 201);

  const response = await post(
    "/v1/chat/completions",
    { model: "fake/model-a", messages: [{ role: "user", content: "by key" }] },
    { "content-type": "application/json", authorization: `Bearer ${KEY_TWO}` },
  );

  assert.equal(response.status, 200);
  const created = [...fake.state.authSeen].reverse().find((entry) => entry.method === "POST" && entry.path === "/threads");
  assert.equal(created.authorization, `Bearer ${KEY_TWO}`);
});

test("a request with no key at all uses the default account", async () => {
  const response = await fetch(baseUrl + "/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "fake/model-a", messages: [{ role: "user", content: "no key here" }] }),
  });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.choices[0].message.content, "Fake answer for: no key here");

  const created = [...fake.state.authSeen].reverse().find((entry) => entry.method === "POST" && entry.path === "/threads");
  assert.equal(created.authorization, "Bearer " + KEY_ONE);
});

test("a placeholder key also rides the default account", async () => {
  const response = await fetch(baseUrl + "/v1/models", { headers: { authorization: "Bearer sk-no-key" } });

  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.object, "list");

  const seen = [...fake.state.authSeen].reverse().find((entry) => entry.path === "/models");
  assert.equal(seen.authorization, "Bearer " + KEY_ONE);
});

test("listing accounts never returns secrets", async () => {
  const response = await fetch(`${baseUrl}/admin/api/accounts`, { headers: admin });
  const data = await response.json();

  assert.equal(data.accounts.length, 2);
  assert.equal(data.accounts[0].label, "one");
  assert.ok(data.accounts.every((account) => account.keyHint && !("secret" in account)));
  assert.equal(data.defaultAccountId, data.accounts[0].id);
});

test("refresh re-runs discovery and keeps the project valid", async () => {
  const [account] = store.list();

  const response = await post(`/admin/api/accounts/${account.id}/refresh`);
  assert.equal(response.status, 200);

  const refreshed = await response.json();
  assert.equal(refreshed.modelsCount, 1);
  assert.equal(refreshed.projectId, "project_alpha");
  assert.ok(refreshed.syncedAt > "2026-01-01");
});

test("the public account list needs no key and never leaks secrets", async () => {
  const anonymous = await fetch(baseUrl + "/v1/accounts");
  assert.equal(anonymous.status, 200);

  const data = await anonymous.json();
  assert.equal(data.object, "list");
  assert.ok(data.data.length >= 1);
  assert.ok(data.data.every((account) => !("secret" in account)));
});

test("deleting an account removes it from the store", async () => {
  const [account] = store.list();
  const response = await fetch(`${baseUrl}/admin/api/accounts/${account.id}`, { method: "DELETE", headers: admin });

  assert.equal(response.status, 200);
  assert.equal(store.size, 1);
});
