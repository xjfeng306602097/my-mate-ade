import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AdapterStore, ADAPTER_PRESETS } from "../dist/adapters.js";
import { createCore } from "../dist/core.js";
import { inbox } from "../web/attention.js";
import { toolboxMarkup } from "../web/ops-panels.js";

test("Adapter presets: listPresets returns common ACP & HTTP presets, tracks installed status, and saves cleanly without exposing secrets", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-presets-")));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

  const store = new AdapterStore(base);
  const initial = store.list();
  assert.equal(initial.items.length, 0);
  assert.equal(initial.presets.length, ADAPTER_PRESETS.length);

  const ids = new Set(initial.presets.map(p => p.id));
  for (const expected of ["opencode", "copilot-acp", "deepseek-chat", "deepseek-reasoner", "qwen-coder", "ollama-local", "openrouter"]) {
    assert.ok(ids.has(expected), `preset ${expected} must exist`);
  }

  // Verify no secret values leak in preset metadata
  for (const p of initial.presets) {
    assert.equal(p.installed, false);
    assert.equal(typeof p.ready, "boolean");
    assert.ok(p.status_label && p.status_label.length > 0);
    assert.equal("api_key" in p, false);
  }

  // Save copilot-acp preset via RPC-style core dispatch and verify args ["--acp"] and installed=true
  const core = createCore(
    join(base, "core"),
    async () => ({ text: "ok", threadId: "t", inputTokens: 1, outputTokens: 1 }),
    async () => [{ id: "codex", available: true }],
    async () => ({ models: [], source: "none" }),
    { triggerScheduler: false }
  );
  t.after(() => core.stop());

  const beforeRpc = await core.dispatch("adapter.list", {});
  assert.ok(Array.isArray(beforeRpc.presets) && beforeRpc.presets.length >= 7);
  const copilotPreset = beforeRpc.presets.find(p => p.id === "copilot-acp");
  assert.ok(copilotPreset);
  assert.deepEqual(copilotPreset.args, ["--acp"]);

  await core.dispatch("adapter.save", {
    id: copilotPreset.id,
    name: copilotPreset.name,
    kind: copilotPreset.kind,
    enabled: true,
    capabilities: copilotPreset.capabilities,
    command: copilotPreset.command,
    args: copilotPreset.args,
  });

  const afterRpc = await core.dispatch("adapter.list", {});
  const savedCopilot = afterRpc.items.find(a => a.id === "copilot-acp");
  assert.ok(savedCopilot);
  assert.deepEqual(savedCopilot.args, ["--acp"]);
  assert.equal(afterRpc.presets.find(p => p.id === "copilot-acp")?.installed, true);
  assert.equal(afterRpc.presets.find(p => p.id === "deepseek-chat")?.installed, false);
});

test("Frontend modularization, Workspace Toolbox declutter, and static asset allowlists stay aligned", () => {
  const root = process.cwd();
  const appJs = readFileSync(join(root, "web", "app.js"), "utf8");
  const teamJs = readFileSync(join(root, "web", "team.js"), "utf8");
  const ecosystemJs = readFileSync(join(root, "web", "ecosystem.js"), "utf8");
  const phoneIndex = readFileSync(join(root, "src", "phone", "index.ts"), "utf8");
  const buildAndroid = readFileSync(join(root, "scripts", "build-android.mjs"), "utf8");
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

  // Modular imports in app.js & team.js
  assert.match(appJs, /from "\.\/ops-panels\.js"/);
  assert.match(appJs, /case "toolbox-panel":/);
  assert.match(teamJs, /from "\.\/team-modals\.js"/);

  // 1-click presets UI wiring in web/ecosystem.js
  assert.match(ecosystemJs, /data-ad-preset-add=/);
  assert.match(ecosystemJs, /data-ad-preset-fill=/);
  assert.match(ecosystemJs, /id="ad-args"/);

  // Both PhoneHost and Android APK builder include the new modular JS files
  assert.match(phoneIndex, /\["\/ops-panels\.js",\s*"text\/javascript"\]/);
  assert.match(phoneIndex, /\["\/team-modals\.js",\s*"text\/javascript"\]/);
  assert.match(buildAndroid, /"ops-panels\.js"/);
  assert.match(buildAndroid, /"team-modals\.js"/);

  // TypeScript checkJs is wired into package.json check
  assert.equal(pkg.scripts["typecheck:web"], "tsc -p tsconfig.web.json --noEmit");
  assert.match(pkg.scripts.check, /npm run typecheck:web/);

  // Inbox stays clean & uncluttered while Toolbox modal holds all 6 ops panels
  const esc = (v) => String(v ?? "");
  const inboxHtml = inbox({ rows: [], workspaces: [{ id: "w1", name: "Demo" }], permissions: [] }, () => "", "", esc);
  assert.match(inboxHtml, /data-do="toolbox-panel"/);
  assert.doesNotMatch(inboxHtml, /attention-tool-grid/);
  const tb = toolboxMarkup(esc);
  for (const action of ["global-monitor", "hosts-panel", "triggers-panel", "ecosystem", "diagnose-perm", "attention-settings"]) {
    assert.match(tb, new RegExp(`data-do="${action}"`));
  }
});
