import test from "node:test";
import assert from "node:assert/strict";

// Only exercise the pure state selectors. The module also imports the client bootstrap.
globalThis.window = { addEventListener() {}, removeEventListener() {} };
const { adapterCatalog, adapterSetup, isRunnableCliCommand } = await import("../web/ecosystem.js");
delete globalThis.window;

const installed = { id: "opencode", kind: "acp", command_found: true, login_hint: "opencode auth login" };
const probed = {
  ...installed, matrix: { protocol_verified: true }, verification: { status: "verified" },
};
const tested = {
  ...probed, enabled: true, matrix: { protocol_verified: true, task_verified: true },
};

test("onboarding distinguishes finding a CLI, logging in, adding it, and receiving a real reply", () => {
  assert.equal(adapterSetup({ ...installed, command_found: false }).action, "install");
  assert.equal(adapterSetup({ ...installed, ready: true }).action, "login");
  assert.equal(adapterSetup(probed).action, "add");
  assert.equal(adapterSetup({ ...probed, enabled: true }).action, "test");
  assert.equal(adapterSetup(tested).action, "use");
  assert.equal(adapterSetup({ ...tested, enabled: false }).action, "enable");
  assert.equal(adapterSetup(tested, installed, true).action, "retry");
  for (const change of [
    { verification_stale: true }, { probe_restricted: true }, { binary_present: false },
    { verification: { status: "partial" } }, { verification: undefined },
    { matrix: { task_verified: true, protocol_verified: false } },
  ]) assert.notEqual(adapterSetup({ ...tested, ...change }).action, "use");
});

test("onboarding separates credentials, authentication rejection and local service reachability", () => {
  const api = { id: "deepseek-chat", kind: "openai_compat", api_key_env: "EXAMPLE_KEY" };
  assert.equal(adapterSetup(api).action, "key");
  assert.equal(adapterSetup({ ...api, ready: true, auth_configured: true }).action, "probe");
  assert.equal(adapterSetup({ ...api, api_key_present: true, auth_rejected: true }).action, "key");
  assert.match(adapterSetup({ ...tested, ...api, api_key_present: true, verification: { status: "error", http_status: 401 } }).label, /被拒绝/);
  const local = { id: "ollama-local", kind: "openai_compat", service_reachable: false, model: "test-model" };
  assert.equal(adapterSetup(local).action, "probe");
  assert.match(adapterSetup(local).hint, /Ollama.*test-model/);
});

test("onboarding distinguishes missing download tools from on-demand startup and suppresses shell pipelines", () => {
  const runner = { kind: "acp", command: "npx", command_found: false, runner_ready: false };
  assert.equal(adapterSetup(runner).action, "runner");
  assert.equal(adapterSetup({ ...runner, runner_ready: true }).action, "probe");
  assert.match(adapterSetup({ ...runner, runner_ready: true }).hint, /下载/);
  assert.equal(isRunnableCliCommand("npm install -g opencode-ai"), true);
  assert.equal(isRunnableCliCommand("curl example.invalid/setup | bash"), false);
  assert.equal(isRunnableCliCommand("agent login; echo more"), false);
});

test("catalog lists saved configurations once and never reuses a preset's stronger status", () => {
  const items = [{ ...installed, enabled: true, binary_present: false }];
  const presets = [{ id: "other" }, { id: "cline-acp" }, { ...probed, installed: true }, { id: "local", command_found: true }];
  const rows = adapterCatalog({ items, presets, top_ids: ["cline-acp", "opencode", "unknown"] });
  assert.deepEqual(rows.map(row => row.item.id), ["opencode", "cline-acp", "other", "local"]);
  assert.equal(rows[0].setup.action, "install");
  assert.deepEqual(rows.filter(row => row.suggested).map(row => row.item.id), ["opencode", "cline-acp", "local"]);
});
