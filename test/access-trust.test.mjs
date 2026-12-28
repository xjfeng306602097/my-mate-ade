import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AccessTrust } from "../dist/access-trust.js";
import { harnessOptions } from "../dist/agents/harness.js";

function store(t) {
  const root = mkdtempSync(join(tmpdir(), "ade-access-trust-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("remembered Full access survives restart only for the selected device, project and provider", t => {
  const root = store(t);
  const trust = new AccessTrust(root);
  assert.equal(trust.has("desktop","one","codex"), false);
  trust.set("desktop","one","codex",true);
  const restarted = new AccessTrust(root);
  assert.equal(restarted.has("desktop","one","codex"), true);
  assert.equal(restarted.has("phone","one","codex"), false);
  assert.equal(restarted.has("desktop","two","codex"), false);
  assert.equal(restarted.has("desktop","one","claude"), false);
  restarted.set("phone","one","codex",true);
  restarted.set("phone","two","claude",true);
  restarted.set("other","two","antigravity",true);
  restarted.set("desktop","one","codex",false);
  assert.equal(trust.has("desktop","one","codex"), false);
  assert.equal(trust.has("phone","one","codex"), true);
  trust.revokeWorkspace("one");
  assert.equal(restarted.has("phone","one","codex"), false);
  assert.equal(restarted.has("phone","two","claude"), true);
  trust.revokeClient("phone");
  assert.equal(restarted.has("phone","two","claude"), false);
  assert.equal(restarted.has("other","two","antigravity"), true);
});

test("an unsupported scope or malformed trust file cannot supply a grant", t => {
  const root = store(t);
  const trust = new AccessTrust(root);
  for (const args of [["","one","codex"],["desktop","","codex"],["desktop","one","gemini"]])
    assert.throws(() => trust.set(...args,true));
  const entry = {client:"desktop",workspace:"one",provider:"codex"};
  for (const data of ["{", JSON.stringify({ version: 1, entries: [entry, null] }), JSON.stringify({ version: 2, entries: [entry] })]) {
    writeFileSync(join(root,"access-trust.json"),data);
    assert.equal(trust.has("desktop","one","codex"), false);
  }
});

async function composerFixture(t) {
  const label = {};
  const button = { querySelector: () => label, classList:{toggle(){}}, setAttribute(){} };
  globalThis.document = {
    addEventListener(){}, body:{classList:{contains:()=>true}}, querySelector:()=>button,
    getElementById:()=>({removeAttribute(){}})
  };
  globalThis.window = { mate:{}, addEventListener(){} };
  t.after(() => { delete globalThis.window; delete globalThis.document; });
  const { createComposer } = await import("../web/composer.js");
  const { modeControl } = await import("../web/agent-sheet.js");
  const s = { id:"", models:{}, agent:"codex", workspaceId:"one", workspaces:[{id:"one"},{id:"two"}] };
  const grants = new Set(["one:codex"]);
  const requests = [];
  const notify = () => {};
  const composer = createComposer({
    s, menus:{peek:()=>null}, notify, rpc: async (method, body) => {
      requests.push({method,body});
      const key = body.workspace_id + ":" + body.provider;
      if (method === "harness.forgetFull") return grants.delete(key);
      assert.equal(method,"harness.options");
      return { ...harnessOptions(body.provider,body.model,true), remembered_full:grants.has(key) };
    }
  });
  return { s, composer, grants, requests, modeControl };
}

test("the mode picker explains the grant and revokes it when another mode is chosen", async t => {
  const { composer, requests, modeControl } = await composerFixture(t);
  const state = await composer.sheetOptions();
  assert.equal(state.mode,"full");
  assert.match(modeControl(state,true,"codex"), /已记住.*切换到其他模式即可撤销/);
  assert.equal(state.choose("effort","high"),true);
  assert.equal(composer.values().mode,"full");
  assert.equal(state.choose("mode","read-only"),true);
  assert.equal(composer.rememberedFull(),false);
  assert.equal(composer.values().mode,"read-only");
  await state.revoking;
  assert.deepEqual(requests.at(-1),{method:"harness.forgetFull",body:{provider:"codex",workspace_id:"one"}});
  assert.equal((await composer.sheetOptions()).remembered_full,false);
});

test("effort changes, switching context and a lost grant cannot carry remembered Full access", async t => {
  const { s, composer, grants } = await composerFixture(t);
  const state = await composer.sheetOptions();
  state.choose("effort","high");
  grants.clear();
  assert.equal((await composer.sheetOptions()).mode,"default");
  grants.add("one:codex");
  assert.equal((await composer.sheetOptions()).mode,"full");
  s.workspaceId = "two";
  assert.equal(composer.rememberedFull(),false);
  assert.equal((await composer.sheetOptions()).mode,"default");
  s.workspaceId = "one";
  assert.equal((await composer.sheetOptions()).mode,"full");
  composer.switchModel("claude","opus");
  assert.equal(composer.values().mode,"default");
  assert.equal((await composer.sheetOptions()).mode,"default");
});

test("successful sends refresh same-session consent and remembered access respects a read-only session", async t => {
  const { s, composer, grants } = await composerFixture(t);
  s.id = "chat";
  s.detail = {session_id:s.id, workspace_id:"one", provider:"codex", status:"idle", mode:"read-only"};
  assert.equal((await composer.sheetOptions()).mode,"read-only");
  grants.clear();
  const state = await composer.sheetOptions();
  assert.equal(state.choose("mode","full"),true);
  const afterSend = composer.snapshot();
  grants.add("one:codex");
  s.detail.mode = "default";
  afterSend();
  assert.equal(composer.rememberedFull(),false);
  composer.bind();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(composer.rememberedFull(),true);
  assert.equal(composer.values().mode,"full");
});

test("composer.ensureReady awaits unloaded harness options so sends do not silently drop remembered Full access", async t => {
  const { composer } = await composerFixture(t);
  composer.invalidate();
  assert.equal(composer.rememberedFull(), false);
  assert.equal(composer.values().mode, "default");
  await composer.ensureReady();
  assert.equal(composer.rememberedFull(), true);
  assert.equal(composer.values().mode, "full");
});
