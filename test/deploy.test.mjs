import test from "node:test";
import assert from "node:assert/strict";

process.env.LOG_LEVEL = "silent";

const { bindingSafety } = await import("../src/server.js");

test("localhost without a key is allowed", () => {
  assert.equal(bindingSafety({ host: "127.0.0.1", proxyApiKey: "" }).ok, true);
  assert.equal(bindingSafety({ host: "localhost", proxyApiKey: "" }).ok, true);
});

test("a public interface without a key is refused", () => {
  const result = bindingSafety({ host: "0.0.0.0", proxyApiKey: "" });
  assert.equal(result.ok, false);
  assert.match(result.message, /PROXY_API_KEY/);
  assert.match(result.message, /CAPYBARA_ALLOW_PUBLIC_KEYLESS/);
});

test("a public interface with a key, or with the opt-out, is allowed", () => {
  assert.equal(bindingSafety({ host: "0.0.0.0", proxyApiKey: "secret" }).ok, true);
  assert.equal(bindingSafety({ host: "0.0.0.0", proxyApiKey: "", allowPublic: true }).ok, true);
});
