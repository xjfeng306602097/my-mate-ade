import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { harnessOptions, Sessions } from "../dist/agents/index.js";
import { readCatalog } from "../dist/agents/catalog.js";
import { execute } from "../dist/agents/native.js";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "ade-harness-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const request = { provider: "codex", model: "gpt-5.5", prompt: "inspect", workspace_id: "a", request_id: "create" };
const send = (session, patch = {}) => ({
  request_id: randomUUID(), action: "send", prompt: "continue", revision: session.revision, ...patch,
});
function chat(t) {
  const dir = fixture(t);
  const turns = [];
  const open = () => new Sessions(dir, async input => {
    turns.push(input);
    const threadId = input.threadId ?? randomUUID();
    input.onEvent({ kind: "thread", text: threadId });
    return { threadId, text: "answer", inputTokens: 8, outputTokens: 3 };
  }, undefined, key => "workspace " + key);
  return { open, dir, turns };
}

test("Antigravity and Claude have distinct IDs for all five project modes", () => {
  for (const provider of ["antigravity","claude"]) {
    const {modes} = harnessOptions(provider, undefined, true);
    assert.deepEqual(modes.map(o=>o.name),["Default","Accept edits","Auto","Plan","Full access"]);
    assert.deepEqual(modes.map(o=>o.id),provider==="antigravity"
      ? ["default","accept-edits","auto","plan","full"]
      : ["manual","default","auto","plan","full"]);
    assert.deepEqual(modes.filter(o=>o.elevated).map(o=>o.id),["full"]);
  }
});

test("harness choices reflect project scope, CLI model metadata and supported effort levels", async () => {
  const ids = list => list.map(item => item.id);
  for (const provider of ["codex", "claude", "gemini", "antigravity"]) {
    assert.deepEqual(ids(harnessOptions(provider, undefined, false).modes), ["default"]);
    const modes = harnessOptions(provider, undefined, true).modes;
    assert.deepEqual(ids(modes.filter(m => m.elevated)), provider === "gemini" ? [] : ["full"]);
  }
  assert.deepEqual(ids(harnessOptions("claude", "claude-haiku-4-5", true).efforts), ["default"]);
  assert.ok(ids(harnessOptions("claude", "claude-opus-4-8[1m]", true).efforts).includes("xhigh"));
  assert.ok(ids(harnessOptions("codex", "gpt-6.3-astra", false).efforts).includes("ultra"));
  assert.deepEqual(ids(harnessOptions("gemini", undefined, true).efforts), ["default"]);
  const models = [{ slug: "test-alpha", visibility: "list",
    supported_reasoning_levels: [{ effort: "minimal" }, { effort: "high" }, { effort: "bogus" }] }];
  const result = await readCatalog("codex", { file: process.execPath, args: ["-e", "console.log(JSON.stringify(" + JSON.stringify({ models }) + "))"] });
  assert.deepEqual(result.models[0].efforts, ["minimal", "high"]);
  assert.deepEqual(ids(harnessOptions("codex", "test-alpha", true, result.models[0].efforts).efforts), ["default", "minimal", "high"]);
  assert.deepEqual(ids(harnessOptions("codex", "test-alpha", true).efforts), ["default"]);
});

test("sessions remember compatible choices, isolate reviews and expand trusted templates only for the current turn", async t => {
  const { open, dir, turns } = chat(t);
  const first = open();
  const options = { ...request, mode: "read-only", effort: "xhigh" };
  const extra = { key: "skill-alpha", instructions: "PRIVATE TEMPLATE" };
  const id = first.create(options, false, extra).session.session_id;
  await tick();
  const sessions = open();
  const current = () => sessions.get(id).session;
  const advance = async (patch, content) => {
    const next = send(current(), patch);
    sessions.command(id, next, false, content);
    await tick();
    return next;
  };
  assert.equal(current().mode, "read-only");
  assert.equal(sessions.list().items[0].effort, "xhigh");
  assert.match(turns[0].prompt, /PRIVATE TEMPLATE[\s\S]+inspect/);
  assert.equal(current().events[0].text, "inspect");
  assert.doesNotMatch(readFileSync(join(dir, "sessions", id + ".json"), "utf8"), /PRIVATE|skill-alpha/);
  sessions.create(options, false, { ...extra, instructions: "changed" });
  assert.throws(() => sessions.create(options, false, { ...extra, key: "other" }), { status: 409 });
  assert.throws(() => sessions.create({ ...options, effort: "high" }, false, extra), { status: 409 });
  assert.equal(turns.length, 1);
  await advance({ action: "review", mode: "full" }, extra);
  assert.equal(turns[1].mode, "default");
  assert.equal(turns[1].effort, "default");
  assert.equal(turns[1].workspaceId, undefined);
  assert.doesNotMatch(turns[1].prompt, /PRIVATE/);
  const next = await advance({ effort: "medium" }, extra);
  assert.equal(turns[2].mode, "read-only");
  assert.equal(turns[2].effort, "medium");
  assert.ok(turns[2].threadId);
  assert.throws(() => sessions.command(id, { ...next, mode: "default" }, false, extra), { status: 409 });
  await advance({ model: "custom" });
  assert.equal(turns[3].effort, "default");
  assert.doesNotMatch(turns[3].prompt, /PRIVATE/);
  await advance({ provider: "claude", model: "opus" });
  assert.equal(turns[4].mode, "default");
  assert.doesNotMatch(turns[4].prompt, /PRIVATE/);
  await advance({ mode: "plan" });
  await advance({ action: "workspace", workspace_id: "b" });
  assert.equal(current().mode, "default");
  assert.equal(current().native_bound, false);
});

test("full access requires an explicit trusted grant, is never resumed, and invalid choices do not dispatch", async t => {
  const { open, turns } = chat(t);
  const sessions = open();
  for (const bad of [
    { mode: "full", allowElevated: true }, { mode: "auto" }, { mode: null }, { effort: "ultra" },
    { effort: ["high"] }, { mode: "full", workspace_id: undefined }, { provider: "gemini", mode: "full" },
  ]) assert.throws(() => sessions.create({ ...request, ...bad }, !bad.allowElevated));
  assert.equal(turns.length, 0);
  const id = sessions.create(request).session.session_id;
  await tick();
  const elevated = send(sessions.get(id).session, { mode: "full" });
  assert.throws(() => sessions.command(id, elevated), { status: 403 });
  assert.equal(sessions.command(id, elevated, true).session.mode, "full");
  assert.equal(turns[1].threadId, null);
  assert.equal(turns[1].allowElevated, true);
  await tick();
  const next = open().get(id).session;
  assert.equal(next.mode, "default");
  assert.equal(next.native_bound, false);
  assert.equal(next.events.filter(e => e.kind === "user").at(-1).mode, "full");
  sessions.command(id, send(next));
  await tick();
  assert.equal(turns[2].threadId, null);
  assert.equal(turns[2].mode, "default");
  assert.equal(turns[2].allowElevated, false);
});

test("an interrupted or restarted elevated attempt cannot retain its grant or thread", async t => {
  for (const restart of [false, true]) {
    const root = fixture(t);
    const suspended = Promise.withResolvers();
    const original = new Sessions(root, async input => {
      input.onEvent({ kind: "thread", text: "privileged-thread" });
      return suspended.promise;
    });
    const first = original.create({ ...request, mode: "full" }, true).session;
    const id = first.session_id;
    const file = join(root, "sessions", id + ".json");
    const snapshot = readFileSync(file, "utf8");
    assert.doesNotMatch(snapshot, /privileged-thread|allowElevated/);
    const next = [];
    const reopened = new Sessions(root, async input => {
      next.push(input);
      return { threadId: randomUUID(), text: "ok", inputTokens: 1, outputTokens: 2 };
    });
    if (restart) original.stop();
    else original.command(id, send(first, { action: "interrupt" }));
    suspended.reject(Error("cancelled"));
    await tick();
    if (restart) writeFileSync(file, snapshot);
    const recovered = reopened.get(id).session;
    assert.equal(recovered.status, "interrupted");
    assert.equal(recovered.mode, "default");
    assert.equal(recovered.native_bound, false);
    reopened.command(id, send(recovered));
    await tick();
    assert.equal(next[0].threadId, null);
    assert.equal(next[0].allowElevated, false);
  }
});

// Spawn only a local argument recorder. The CLI transport, prompt wrapping,
// policy files and JSON/ACP parsers are the production implementations.
const stub = String.raw`
const [provider, filename, id, ...args] = process.argv.slice(2);
const put = x => console.log(JSON.stringify(x));
const save = prompt => require("node:fs").writeFileSync(filename, JSON.stringify({args, prompt}));
if (provider === "antigravity") {
  require("node:readline").createInterface({input:process.stdin}).on("line", line => {
    const msg=JSON.parse(line), result = value => put({id:msg.id,result:value});
    if (msg.method==="initialize") result({});
    if (msg.method==="session/new") result({sessionId:id});
    if (msg.method==="session/prompt") {
      save(msg.params.prompt[0].text);
      put({method:"session/update",params:{sessionId:id,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"ok"}}}});
      result({stopReason:"end_turn"});
    }
  });
} else {
  save(require("node:fs").readFileSync(0,"utf8"));
  if(provider==="codex"){
    put({type:"thread.started",thread_id:id});
    put({type:"item.completed",item:{type:"agent_message",id:"1",text:"ok"}});
    put({type:"turn.completed",usage:{}});
  } else if(provider==="claude"){
    put({type:"system",subtype:"init",session_id:id,permissionMode:
      args.includes("downgraded") ? "acceptEdits" : args[args.indexOf("--permission-mode")+1]});
    put({type:"result",result:"ok",is_error:false,session_id:id,usage:{}});
  } else {
    put({type:"init",session_id:id});
    put({type:"message",role:"assistant",content:"ok"});
    put({type:"result",status:"success",stats:{tool_calls:0}});
  }
}
`;

test("native CLI routes send the selected effort, permission flags and read-only policies", async t => {
  const directory = fixture(t), cli = join(directory, "mock.cjs"), record = join(directory, "args.json");
  writeFileSync(cli, stub);
  const id = randomUUID(), original = process.env.GEMINI_CLI_HOME;
  process.env.GEMINI_CLI_HOME = directory;
  t.after(() => { if (original === undefined) delete process.env.GEMINI_CLI_HOME; else process.env.GEMINI_CLI_HOME = original; });
  const run = async (provider, mode, extra = {}) => {
    await execute({
      provider, mode, directory, workspacePath: directory, workspaceId: "a", ownerId: "owner", threadId: null,
      signal: AbortSignal.timeout(20000), onEvent() {}, prompt: "inspect", ...extra,
    }, { file: process.execPath, args: [cli, provider, record, id] });
    const { args, prompt } = JSON.parse(readFileSync(record, "utf8"));
    return { args, prompt, value: key => args[args.indexOf(key) + 1] };
  };
  const codex = await run("codex", "read-only", { model: "gpt-5.5", effort: "xhigh" });
  assert.equal(codex.value("--sandbox"), "read-only");
  assert.ok(codex.args.includes('model_reasoning_effort="xhigh"'));
  assert.doesNotMatch(codex.prompt, /File edits are permitted/);
  const plan = await run("claude", "plan", { model: "opus", effort: "high" });
  assert.equal(plan.value("--permission-mode"), "plan");
  assert.equal(plan.value("--effort"), "high");
  assert.equal(plan.value("--tools"), "Read,Glob,Grep");
  const auto = await run("claude", "auto");
  assert.equal(auto.value("--permission-mode"), "auto");
  assert.equal(auto.value("--effort"), "low");
  assert.doesNotMatch(auto.value("--tools"), /Bash/);
  const configured = await run("claude","default",{model:"custom",supportedEfforts:["xhigh"],effort:"xhigh"});
  assert.equal(configured.value("--effort"),"xhigh");
  const implicit = await run("claude","default",{supportedEfforts:["low","medium","max"],effort:"max"});
  assert.equal(implicit.value("--effort"),"max");
  const unsupported = await run("claude","default",{supportedEfforts:[]});
  assert.ok(!unsupported.args.includes("--effort"));
  // The execution boundary intentionally masks raw validation failures.
  await assert.rejects(run("claude","default",{model:"opus",supportedEfforts:["low"],effort:"high"}), /安全完成/);
  await assert.rejects(run("claude","default",{model:"opus",supportedEfforts:["ultra"],effort:"ultra"}), /安全完成/);
  await assert.rejects(run("claude", "auto", { model: "downgraded" }), /未启用所选的工作模式/);
  await assert.rejects(run("claude", "full"));
  const full = await run("claude", "full", { allowElevated: true });
  assert.equal(full.value("--permission-mode"), "bypassPermissions");
  assert.match(full.value("--tools"), /Bash/);
  const acp = await run("antigravity", "full", { allowElevated: true });
  assert.ok(acp.args.includes("--dangerously-skip-permissions") && !acp.args.includes("--sandbox"));
  const normal = await run("gemini", "default");
  const read = await run("gemini", "plan", { threadId: id });
  assert.equal(read.value("--approval-mode"), "plan");
  assert.match(readFileSync(read.value("--policy"), "utf8"), /write_file/);
  const resumed = await run("gemini", "default", { threadId: id });
  assert.equal(resumed.value("--approval-mode"), "auto_edit");
  assert.equal(resumed.value("--policy"), normal.value("--policy"));
});
