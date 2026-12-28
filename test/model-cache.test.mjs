import assert from "node:assert/strict";
import { linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createCore } from "../dist/core.js";
import { checkTurnOptions } from "../dist/agents/harness.js";

const menu = (id) => ({ source: "cli", models: [{ id, name: id }] });
const empty = { source: "none", models: [] };
const day = 24 * 60 * 60 * 1000;
function fixture(t, query, run) {
  const root = mkdtempSync(join(tmpdir(), "ade-catalog-"));
  const calls = [];
  const roster = ["codex", "claude", "gemini", "antigravity"].map((id) =>
    ({ id, available: true, status: "signed_in", identity: "PRIVATE" }));
  const start = () => createCore(root, run, async () => roster.map((row) => ({ ...row })), async (id) => {
    calls.push(id);
    return query(id, calls.length);
  });
  let core = start();
  t.after(() => {
    core.stop();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root, calls, roster,
    dispatch: (method, body) => core.dispatch(method, body),
    scan: () => core.scan(),
    restart: async () => {
      core.stop();
      core = start();
      await core.scan();
    },
    list: (provider = "codex", refresh = false) =>
      core.dispatch("models.list", { provider, refresh, versioned: true }),
    legacy: (provider = "codex") => core.dispatch("models.list", { provider }),
    versions: async () => (await core.dispatch("overview")).catalog_versions,
    files: () => readdirSync(root).filter((file) => file.startsWith("model-catalog-")).map((file) => join(root, file)),
  };
}

const custom = { provider: "codex", model: "custom-codex" };
const catalogWith = (efforts) => ({
  source: "cli", models: [{ id: custom.model, name: "Custom", efforts, usage: "PRIVATE" }],
});
const levels = async (app, model = custom.model) =>
  (await app.dispatch("harness.options", { ...custom, model })).efforts.map(item => item.id);

test("custom Codex efforts survive restart before opening a menu, including a direct historical send", async t => {
  const turns = [];
  const app = fixture(t, () => catalogWith(["high", "high", "PRIVATE", { effort: "minimal", hint: "PRIVATE" }]),
    async input => {
      checkTurnOptions(input);
      turns.push(input.effort);
      return { threadId: "mock-thread", text: "ok", inputTokens: 1, outputTokens: 1 };
    });
  await app.scan();
  const { session } = await app.dispatch("session.create", {
    ...custom, effort: "high", prompt: "hello", request_id: "start",
  });
  await tick();
  assert.deepEqual(turns, ["high"]);
  const id = session.session_id;
  const [file] = app.files();
  const raw = readFileSync(file, "utf8");
  assert.doesNotMatch(raw, /PRIVATE|hint|usage/);
  const data = JSON.parse(raw);
  assert.deepEqual(data.models[0], { id: custom.model, name: "Custom", efforts: ["minimal", "high"] });
  data.models[0].efforts.push("bogus", "default", "full");
  writeFileSync(file, JSON.stringify(data));
  await app.restart();
  const { session: previous } = await app.dispatch("session.get", { id });
  await app.dispatch("session.command", {
    id, action: "send", revision: previous.revision, prompt: "resume", request_id: "resume",
  });
  await tick();
  assert.deepEqual(turns, ["high", "high"]);
  await app.restart();
  assert.deepEqual(await levels(app), ["default", "minimal", "high"]);
  assert.deepEqual((await app.list()).models, [{ id: custom.model, name: "Custom" }]);
  assert.deepEqual(app.calls, ["codex"]);
});

test("Codex effort metadata is scoped to each core, refresh generation and bounded snapshot lifetime", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let next = catalogWith(["high"]);
  const app = fixture(t, () => next);
  const other = fixture(t, () => catalogWith(["low"]));
  await Promise.all([app.scan(), other.scan()]);
  assert.deepEqual(await levels(app), ["default", "high"]);
  assert.deepEqual(await levels(other), ["default", "low"]);
  assert.deepEqual(await levels(app), ["default", "high"]);
  const gate = Promise.withResolvers();
  next = gate.promise;
  const stale = app.list("codex", true);
  await Promise.resolve();
  await app.scan();
  gate.resolve(catalogWith(["max"]));
  await assert.rejects(stale, { status: 409 });
  next = catalogWith(["medium"]);
  assert.deepEqual(await levels(app), ["default", "medium"]);
  next = empty;
  now += day;
  assert.deepEqual(await levels(app), ["default", "medium"]);
  now += day * 6;
  assert.deepEqual(await levels(app), ["default"]);
  assert.deepEqual(app.calls, Array(5).fill("codex"));
});

test("legacy name-only Codex snapshots refresh once on demand; unavailable agents cannot reuse efforts", async t => {
  const app = fixture(t, () => catalogWith(["xhigh"]));
  await app.scan();
  await app.list();
  const [file] = app.files();
  const old = JSON.parse(readFileSync(file, "utf8"));
  old.schema = 1;
  delete old.models[0].efforts;
  writeFileSync(file, JSON.stringify(old));
  await app.restart();
  await app.versions();
  assert.deepEqual(app.calls, ["codex"]);
  const [menu, options] = await Promise.all([app.list(), levels(app)]);
  assert.equal(menu.source, "cli");
  assert.deepEqual(options, ["default", "xhigh"]);
  assert.deepEqual(app.calls, ["codex", "codex"]);
  Object.assign(app.roster[0], { available: false, status: "needs_sign_in" });
  await app.restart();
  await assert.rejects(levels(app), { status: 400 });
  assert.deepEqual(app.files(), []);
});

test("mobile options only probe defaults on explicit selection and keep native effort metadata private across restarts", async t => {
  const seen = [];
  const app = fixture(t, id => ({
    source:"cli",
    defaultEfforts:["high","max","persistent","PRIVATE"],
    models:[{id:"third-party",name:"Other",efforts:[id === "codex" ? "persistent" : "xhigh","PRIVATE"]}],
  }), async input => {
    checkTurnOptions(input);
    seen.push([input.provider,input.model,input.effort]);
    return {threadId:"mock-thread",text:"ok",inputTokens:1,outputTokens:1};
  });
  await app.scan();
  const options = async (provider,model,discover) => (await app.dispatch("harness.options",{
    provider,model,discover
  })).efforts.map(item=>item.id);
  for (const provider of ["codex","claude"]) {
    await options(provider,"",false);
    await options(provider,"third-party",false);
    await options(provider,"",undefined);
  }
  assert.deepEqual(app.calls,[]);
  for (const provider of ["codex","claude"]) {
    const [defaults, menu] = await Promise.all([options(provider,"",true),app.list(provider)]);
    assert.deepEqual(defaults,provider === "codex" ? ["default","high","max","persistent"] : ["default","high","max"]);
    assert.deepEqual(menu.models,[{id:"third-party",name:"Other"}]);
    assert.doesNotMatch(JSON.stringify(menu),/PRIVATE|efforts|defaultEfforts/);
    assert.deepEqual(await app.legacy(provider),{source:"cli",models:menu.models});
  }
  assert.deepEqual(app.calls,["codex","claude"]);
  for (const file of app.files()) assert.doesNotMatch(readFileSync(file,"utf8"),/PRIVATE/);
  await app.restart();
  assert.deepEqual(await options("claude","",false),["default","high","max"]);
  assert.deepEqual(await options("claude","third-party",false),["default","xhigh"]);
  assert.deepEqual(await options("codex","third-party",false),["default","persistent"]);
  for(const [provider,model,effort] of [
    ["claude",undefined,"max"], ["claude","third-party","xhigh"], ["codex",undefined,"persistent"]
  ]) {
    await app.dispatch("session.create",{provider,model,effort,prompt:"test",request_id:provider+effort});
    await tick();
    assert.deepEqual(seen.at(-1),[provider,model,effort]);
  }
  await assert.rejects(app.dispatch("session.create",{provider:"claude",model:"third-party",effort:"persistent",
    supportedEfforts:["persistent"],prompt:"test",request_id:"forged"}),{status:400});
  assert.deepEqual(app.calls,["codex","claude"]);
});

test("Claude’s pre-effort cache remains available through a failed upgrade and refreshes on demand", async t => {
  let next = menu("old-model");
  const app = fixture(t,()=>next);
  await app.scan();
  await app.list("claude");
  const [file] = app.files();
  const old = JSON.parse(readFileSync(file,"utf8"));
  old.schema = 1;
  writeFileSync(file,JSON.stringify(old));
  await app.restart();
  next = empty;
  const opts = discover => app.dispatch("harness.options",{provider:"claude",model:"",discover});
  await opts(false);
  assert.deepEqual(app.calls,["claude"]);
  assert.deepEqual((await app.list("claude")).models,menu("old-model").models);
  next = {...menu("new-model"),defaultEfforts:["max"]};
  await app.list("claude",true);
  assert.deepEqual((await opts(true)).efforts.map(row=>row.id),["default","max"]);
  assert.deepEqual(app.calls,["claude","claude","claude"]);
});

test("startup and overview are lazy; only allowlisted fields survive a provider-specific restart", async (t) => {
  const app = fixture(t, (id) => ({
    ...menu(id), usage: "PRIVATE", identity: "PRIVATE",
    models: [
      { id: id + "-1", name: "模型 1", permissions: "PRIVATE", account: "PRIVATE", quota: 81273 },
      { id: id + "-1", name: "duplicate" },
      { id: id + "-2", name: "PRIVATE@example.com" },
      { id: "--unsafe", name: "PRIVATE" },
      { id: "sk-123456789abcdef", name: "PRIVATE" },
      { id: "C:/PRIVATE/cli", name: "private path" },
    ],
  }));
  await app.scan();
  const versions = await app.versions();
  assert.deepEqual(await app.versions(), versions);
  assert.deepEqual(app.calls, []);
  assert.deepEqual(app.files(), []);
  const codex = await app.list();
  assert.equal(codex.version, versions.codex);
  assert.deepEqual(codex.models, [{ id: "codex-1", name: "模型 1" }, { id: "codex-2", name: "codex-2" }]);
  assert.deepEqual(await app.legacy(), { source: "cli", models: codex.models });
  assert.deepEqual(app.calls, ["codex"]);
  const [file] = app.files();
  const raw = readFileSync(file, "utf8");
  assert.doesNotMatch(raw, /PRIVATE|permissions|quota|identity|usage|81273|sk-/);
  assert.deepEqual(JSON.parse(raw).models, codex.models);
  await app.restart();
  assert.notEqual((await app.versions()).codex, versions.codex);
  const saved = await app.list();
  assert.equal(saved.source, "cache");
  assert.deepEqual(saved.models, codex.models);
  saved.models[0].name = "invalid local mutation";
  assert.deepEqual((await app.list()).models, codex.models);
  await app.list("claude");
  assert.deepEqual(app.calls, ["codex", "claude"]);
  assert.equal(app.files().length, 2);
});

test("concurrent reads and refreshes share one native query and publish the new provider version once", async (t) => {
  const gate = Promise.withResolvers();
  const app = fixture(t, (id, n) => n === 1 ? gate.promise : menu(id + "-" + n));
  await app.scan();
  const initial = await app.versions();
  const first = app.list();
  const second = app.list("codex", true);
  const third = app.list("codex", true);
  await app.list("gemini");
  assert.deepEqual(app.calls, ["codex", "gemini"]);
  assert.deepEqual(await app.versions(), initial);
  gate.resolve(menu("first"));
  const [a, b, c] = await Promise.all([first, second, third]);
  assert.deepEqual(a, b);
  assert.deepEqual(b, c);
  assert.notEqual(a.version, initial.codex);
  assert.deepEqual(await app.versions(), { ...initial, codex: a.version });
  const refreshed = await app.list("codex", true);
  assert.notEqual(refreshed.version, a.version);
  assert.equal(refreshed.version, (await app.versions()).codex);
  assert.deepEqual(await app.list(), refreshed);
  assert.deepEqual(app.calls, ["codex", "gemini", "codex"]);
});

test("empty, thrown and alias-only refreshes fall back without extending saved age or leaking diagnostics", async (t) => {
  let next = menu("live");
  const app = fixture(t, () => {
    if (!next) throw new Error("PRIVATE");
    return next;
  });
  await app.scan();
  const live = await app.list();
  const [file] = app.files();
  const snapshot = readFileSync(file, "utf8");
  for (next of [undefined, empty, { ...menu("opus"), source: "aliases" }]) {
    const stale = await app.list("codex", true);
    assert.deepEqual(stale, { ...live, source: "cache" });
    assert.equal((await app.versions()).codex, live.version);
    assert.equal(readFileSync(file, "utf8"), snapshot);
  }
  next = undefined;
  await assert.rejects(app.list("gemini"), (e) => e.status === 400 && !e.message.includes("PRIVATE"));
  next = { ...menu("flash"), source: "aliases" };
  assert.equal((await app.list("gemini")).source, "aliases");
  assert.equal((await app.list("gemini")).source, "aliases");
  assert.equal(app.files().length, 1);
  assert.equal(app.calls.filter((id) => id === "gemini").length, 2);
});

test("expiry is visible to clients without probing and stale fallback is time bounded", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const app = fixture(t, (_, n) => n === 1 ? menu("initial") : empty);
  await app.scan();
  const first = await app.list();
  now += day - 1;
  assert.deepEqual(await app.list(), first);
  now++;
  const expired = await app.versions();
  assert.notEqual(expired.codex, first.version);
  assert.deepEqual(await app.versions(), expired);
  assert.equal(app.calls.length, 1);
  assert.equal((await app.list()).source, "cache");
  assert.equal(app.calls.length, 2);
  await app.restart();
  assert.equal((await app.list()).source, "cache");
  assert.equal(app.calls.length, 3);
  now += day * 6;
  assert.deepEqual(await app.legacy(), empty);
  assert.equal(app.calls.length, 4);
});

test("manual rescan retires in-flight results, and an unavailable or changed login cannot reuse the old list", async (t) => {
  const gate = Promise.withResolvers();
  const app = fixture(t, (_, n) => n === 2 ? gate.promise : menu("model-" + n));
  await app.scan();
  const initial = await app.list();
  const refresh = app.list("codex", true);
  await Promise.resolve();
  assert.equal(app.calls.length, 2);
  await app.scan();
  gate.resolve(menu("stale"));
  await assert.rejects(refresh, { status: 409 });
  assert.deepEqual(app.files(), []);
  assert.notEqual((await app.versions()).codex, initial.version);
  assert.deepEqual(await app.legacy(), menu("model-3"));
  app.roster[0].status = "unverified";
  await app.restart();
  assert.deepEqual(await app.legacy(), menu("model-4"));
  Object.assign(app.roster[0], { status: "needs_sign_in", available: false });
  await app.restart();
  await assert.rejects(app.list(), { status: 400 });
  assert.deepEqual(app.files(), []);
  assert.equal(app.calls.length, 4);
});

test("invalid, oversized and linked snapshots cannot become a catalog", async (t) => {
  const app = fixture(t, (_, n) => menu("model-" + n));
  await app.scan();
  await app.list();
  const [file] = app.files();
  for (const value of ["bad JSON", "x".repeat(160 * 1024)]) {
    await app.restart();
    writeFileSync(file, value);
    assert.equal((await app.list()).source, "cli");
  }
  const copy = join(app.root, "other.json");
  linkSync(file, copy);
  const before = readFileSync(copy, "utf8");
  await app.restart();
  assert.equal((await app.list()).source, "cli");
  assert.equal(readFileSync(copy, "utf8"), before);
  assert.equal(app.calls.length, 4);
});
