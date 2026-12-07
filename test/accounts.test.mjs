import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { AccountStore } from "../src/accounts.js";

const workdir = await mkdtemp(path.join(tmpdir(), "capybara-accounts-"));
const file = path.join(workdir, "account.json");

const store = await new AccountStore({ file, secret: "test-secret" }).init();

test("stores a key encrypted, never in cleartext", async () => {
  const account = await store.add({
    label: "delta",
    owner: "delta@example.com",
    projectId: "project_alpha",
    apiKey: "capy_test_key_alpha_0123456789",
  });

  assert.equal(account.label, "delta");
  assert.equal(account.keyHint, "capy_…6789");
  assert.equal(account.isDefault, true);

  const raw = await readFile(file, "utf8");
  assert.ok(!raw.includes("capy_test_key_alpha_0123456789"), "plaintext key must not be on disk");
  assert.ok(raw.includes("aes-256-gcm"));

  assert.equal(store.apiKeyOf(account.id), "capy_test_key_alpha_0123456789");
});

test("survives a restart with the same master key", async () => {
  const reopened = await new AccountStore({ file, secret: "test-secret" }).init();
  const [account] = reopened.list();
  assert.equal(account.label, "delta");
  assert.equal(reopened.apiKeyOf(account.id), "capy_test_key_alpha_0123456789");
});

test("refuses a different master key", async () => {
  const wrong = await new AccountStore({ file, secret: "other-secret" }).init();
  const [account] = wrong.list();
  assert.throws(() => wrong.apiKeyOf(account.id), /unable to authenticate|bad decrypt|Unsupported state/i);
});

test("rejects duplicate labels, bad keys, and unknown accounts", async () => {
  await assert.rejects(
    store.add({ label: "delta", apiKey: "capy_another_key_0000000000" }),
    /already exists/,
  );
  await assert.rejects(store.add({ label: "beta", apiKey: "sk-not-a-capy-key" }), /capy_/);
  await assert.rejects(store.update("acct_missing", { label: "x" }), /not found/);
  await assert.rejects(store.remove("acct_missing"), /not found/);
});

test("matches an account by label, by id, and by bearer key", async () => {
  const second = await store.add({
    label: "beta",
    apiKey: "capy_test_key_beta_9876543210",
    projects: [{ id: "project_beta", code: "BETA", name: "Beta" }],
    modelsCount: 12,
    syncedAt: "2026-12-07T00:00:00.000Z",
  });

  assert.equal(store.match({ accountRef: "beta" }).id, second.id);
  assert.equal(store.match({ accountRef: second.id }).id, second.id);
  assert.equal(store.match({ bearer: "capy_test_key_beta_9876543210" }).id, second.id);
  assert.equal(store.match({ bearer: "capy_unknown_key_000000000000" }), null);
  assert.throws(() => store.match({ accountRef: "nope" }), /no account labelled/);

  const view = store.list().find((account) => account.id === second.id);
  assert.equal(view.modelsCount, 12);
  assert.equal(view.projects[0].code, "BETA");
  assert.equal(view.secret, undefined);
});

test("rotates the default when that account is removed", async () => {
  const before = store.list();
  const defaultId = store.state.defaultAccountId;

  await store.remove(defaultId);
  const after = store.list();

  assert.equal(after.length, before.length - 1);
  assert.ok(after.every((account) => account.id !== defaultId));
  assert.equal(store.state.defaultAccountId, after[0]?.id ?? null);
});
