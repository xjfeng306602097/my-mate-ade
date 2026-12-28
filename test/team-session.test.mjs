import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as settle, setTimeout as delay } from "node:timers/promises";
import { createCore } from "../dist/core.js";

const team = { writer: { provider: "antigravity", model: "writer-v1" }, reviewer: { provider: "claude" }, auto: false };
const plan = { criteria: [{ id: "item", title: "项目有使用说明" }] };
const check = (status = "passed", id = "item") => ({ id, status, evidence: "README.md 使用说明段落" });
const passed = { checks: [check()] };

async function setup(t) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-team-session-")));
  const project = join(dir, "project");
  mkdirSync(project);
  const calls = [], events = [];
  const inspect = async () => ["codex", "antigravity", "claude"].map(id => ({ id, available: true }));
  const run = turn => {
    // Deliberately allow late completions after abort, matching an adapter waiting for child exit.
    const { promise, resolve } = Promise.withResolvers();
    calls.push({
      ...turn,
      finish(value) {
        resolve({ text: typeof value === "string" ? value : JSON.stringify(value),
          inputTokens: 3, outputTokens: 5, threadId: turn.threadId || randomUUID() });
      },
    });
    return promise;
  };
  let core, id;
  async function boot() {
    core?.stop();
    core = createCore(join(dir, "data"), run, inspect, async () => ({ source: "none", models: [] }));
    core.subscribe(event => events.push(event));
    await core.scan();
  }
  t.after(() => {
    core?.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  await boot();
  const workspace_id = core.workspaces.add(project).id;
  const body = { workspace_id, request_id: randomUUID(), provider: "codex", prompt: "补齐使用说明", team };
  const dispatch = (...args) => core.dispatch(...args);
  const get = async () => (await dispatch("session.get", { id })).session;
  async function create(changes, access) {
    const { session } = await dispatch("session.create", { ...body, ...changes }, access);
    id = session.session_id;
    return session;
  }
  const command = async (fields, access) => {
    const request = { id, request_id: randomUUID(), revision: (await get()).revision, action: "team", ...fields };
    return (await dispatch("session.command", request, access)).session;
  };
  const finish = async (...answers) => {
    for (const value of answers) {
      const current = calls.at(-1);
      assert.ok(current && !current.signal.aborted);
      current.finish(value);
      await settle();
    }
    return get();
  };
  return { boot, calls, events, project, workspace_id, get, dispatch, create, command, finish };
}

test("home team uses the existing session, routes workspace permission requests and counts usage once", async t => {
  const app = await setup(t);
  const { session_id: id } = await app.create();
  assert.equal((await app.create()).session_id, id);
  assert.equal(app.calls.length, 1);
  await assert.rejects(app.create({ prompt: "不同请求" }), { status: 409 });
  const { sessions, workflows } = await app.dispatch("overview");
  assert.equal(sessions.length, 1);
  assert.equal(workflows.length, 0);
  assert.equal(sessions[0].team_phase, "analyzing");
  assert.equal(sessions[0].team, undefined);
  await app.finish(plan);
  const writer = app.calls[1];
  assert.equal(writer.workspacePath, app.project);
  assert.equal(writer.ownerId, id);
  const decision = writer.askPermission({ kind: "edit", title: "编辑 README.md" }, writer.signal);
  const [permission] = (await app.dispatch("overview")).permissions;
  assert.equal(permission.node_id, writer.nodeId);
  assert.equal(permission.owner_id, id);
  await app.dispatch("permission.respond", { id: permission.id, allow: true });
  assert.equal(await decision, true);
  const ready = await app.finish("已更新 README.md", passed);
  assert.equal(ready.team.phase, "ready");
  assert.deepEqual(app.calls.map(c => [c.provider, c.mode]), [
    ["codex", "read-only"], ["antigravity", "default"], ["claude", "plan"],
  ]);
  assert.ok(app.calls.every(c => c.threadId === null && c.workspacePath === app.project && !c.allowElevated));
  for (const action of ["send", "archive", "workspace"]) {
    await assert.rejects(app.command({ action, prompt: "新消息", workspace_id: null }), { status: 409 });
  }
  const accept = { request_id: randomUUID(), revision: ready.revision, operation: "accept" };
  const accepted = await app.command(accept);
  assert.equal(accepted.team.phase, "accepted");
  assert.equal(accepted.turns, 1);
  assert.match(accepted.events.at(-1).text, /已更新 README.md/);
  assert.match(accepted.events.at(-1).text, /使用说明段落/);
  assert.deepEqual(await app.command(accept), accepted);
  await assert.rejects(app.command({ ...accept, operation: "cancel" }), { status: 409 });
  assert.equal((await app.dispatch("usage.summary")).total.calls, 3);
  await app.command({ action: "send", prompt: "继续讨论" });
  assert.match(app.calls[3].prompt, /已更新 README.md/);
  const chat = await app.finish("继续");
  assert.equal(chat.team, undefined);
  assert.equal(chat.turns, 2);
  await app.boot();
  const { total, agents } = await app.dispatch("usage.summary");
  assert.deepEqual(total, { calls: 4, reported: 4, input: 12, output: 20, plan: 1, chat: 1, review: 1, node: 1 });
  assert.equal(agents.find(a => a.provider === "antigravity").models[0].model, "writer-v1");
});

test("workflow reuse keeps the timeline but excludes old instructions from planning and dispatch", async t => {
  const app = await setup(t);
  await app.create({ prompt: "旧需求：订单筛选" });
  await app.finish(plan, "旧报告：改动 orders.ts", passed);
  await app.command({ operation: "accept" });
  const agents = [team.writer, team.reviewer, { provider: "codex" }];
  await app.command({ operation: "start", prompt: "头像上传",
    team: { ...team, orchestration: "dag", agents, blueprintMode: "replan", reuseWorkflow: true, confirmPlan: true } });
  const planner = app.calls.at(-1);
  assert.match(planner.prompt, /头像上传/);
  assert.doesNotMatch(planner.prompt, /旧需求|旧报告|orders\.ts/);
  const planned = await app.finish({ criteria: [{ id: "avatar", title: "可上传头像" }], nodes: [
    { id: "avatar", name: "上传头像", kind: "inspect", agent: "codex", instruction: "检查上传逻辑", depends_on: [] },
  ] });
  assert.equal(planned.team.phase, "planned");
  assert.ok(planned.events.some(e => e.text.includes("旧需求")));
  await app.command({ operation: "dispatch" });
  await settle();
  assert.match(app.calls.at(-1).prompt, /检查上传逻辑/);
  assert.doesNotMatch(app.calls.at(-1).prompt, /旧需求|旧报告|orders\.ts/);
  await app.command({ operation: "cancel" });
});

test("existing chat context, scoped amendment, reassignment and manual verification stay in one timeline", async t => {
  const app = await setup(t);
  await app.create({ prompt: "原始聊天", team: undefined });
  const previous = await app.finish("需要中文使用说明");
  const start = { operation: "start", request_id: randomUUID(), revision: previous.revision, prompt: "请实现", team };
  await app.command(start);
  await app.command(start);
  assert.equal(app.calls.length, 2);
  assert.equal(app.calls[1].threadId, null);
  assert.match(app.calls[1].prompt, /需要中文使用说明/);
  const ready = await app.finish(plan, "第一版", passed);
  const amend = {
    operation: "amend", revision: ready.revision, request_id: randomUUID(), scope: "check", prompt: "验证安装示例",
  };
  await app.command(amend);
  await app.command(amend);
  const rejected = await app.finish({ criteria: [{ id: "example", title: "含安装示例" }] },
    { checks: [check(), check("failed", "example")] });
  assert.equal(rejected.team.phase, "needs_fix");
  assert.deepEqual(app.calls.slice(4).map(c => c.provider), ["codex", "claude"]);
  assert.equal(rejected.events.filter(e => e.text === amend.prompt).length, 1);
  await assert.rejects(app.command({ operation: "verify", criterion_id: "example" }), { status: 409 });
  await app.command({ operation: "repair", writer: { provider: "claude" }, reviewer: { provider: "codex" } });
  const manual = await app.finish("已补充示例", { checks: [check(), check("unverified", "example")] });
  assert.equal(manual.team.phase, "needs_fix");
  assert.deepEqual(app.calls.slice(-2).map(c => c.provider), ["claude", "codex"]);
  const verified = await app.command({ operation: "verify", criterion_id: "example" });
  assert.equal(verified.team.phase, "ready");
  const accepted = await app.command({ operation: "accept" });
  assert.equal(accepted.session_id, previous.session_id);
  assert.equal(accepted.turns, 3);
  assert.equal(accepted.team.criteria.at(-1).status, "manual");
  assert.equal((await app.dispatch("usage.summary")).total.calls, 8);
});

test("pause tolerates tool progress, drains stale writers and rejects commands older than a resume", async t => {
  const app = await setup(t);
  await app.create();
  const writing = await app.finish(plan);
  const stale = app.calls[1];
  stale.onEvent({ kind: "activity", toolCall: 1, tool: { kind: "write", status: "running" }, text: "" });
  assert.ok((await app.get()).revision > writing.revision);
  const paused = await app.command({ operation: "pause", revision: writing.revision });
  assert.equal(paused.team.phase, "paused");
  assert.ok(stale.signal.aborted);
  const resume = { operation: "resume", revision: paused.revision, request_id: randomUUID() };
  await app.command(resume);
  await app.command(resume);
  assert.equal(app.calls.length, 2);
  await assert.rejects(app.command({ operation: "cancel", revision: writing.revision }), { status: 409 });
  stale.onEvent({ kind: "text", text: "过期回复" });
  stale.finish("过期结果");
  await settle();
  assert.equal(app.calls.length, 3);
  assert.equal(app.calls[2].provider, "antigravity");
  const active = await app.finish("恢复后的回复");
  assert.equal(active.team.phase, "reviewing");
  const reviewer = app.calls.at(-1);
  const cancelled = await app.command({ operation: "cancel" });
  assert.ok(reviewer.signal.aborted);
  reviewer.onEvent({ kind: "text", text: "过期结果" });
  reviewer.finish(passed);
  await settle();
  assert.equal(cancelled.team.phase, "cancelled");
  assert.equal(JSON.stringify(await app.get()), JSON.stringify(cancelled));
  assert.doesNotMatch(JSON.stringify([cancelled, app.events]), /过期/);
  assert.equal((await app.dispatch("usage.summary")).total.calls, 2);
});

test("reopening interrupted review waits for explicit resume without repeating the writer", async t => {
  const app = await setup(t);
  await app.create();
  await app.finish(plan, "本轮交付");
  const old = app.calls.at(-1);
  await app.boot();
  const paused = await app.get();
  assert.equal(paused.team.phase, "paused");
  assert.equal(paused.team.steps.at(-1).status, "interrupted");
  assert.equal(app.calls.length, 3);
  old.finish(passed);
  await app.command({ operation: "resume" });
  assert.deepEqual(app.calls.map(c => c.provider), ["codex", "antigravity", "claude", "claude"]);
  const ready = await app.finish(passed);
  assert.equal(ready.team.phase, "ready");
  assert.equal((await app.dispatch("usage.summary")).total.calls, 3);
});

test("live patch revokes the previous writer's pending permission before handing off a scoped replacement", async t => {
  const app = await setup(t);
  await app.create();
  await app.finish(plan);
  const old = app.calls[1];
  const decision = old.askPermission({ kind: "edit", title: "旧请求" }, old.signal);
  const [approval] = (await app.dispatch("overview")).permissions;
  await app.command({ operation: "amend", scope: "patch", prompt: "补充安装示例" });
  assert.equal(old.signal.aborted, true);
  assert.equal(await decision, false);
  await assert.rejects(app.dispatch("permission.respond", { id: approval.id, allow: true }), { status: 409 });
  assert.equal(app.calls.length, 2);
  old.finish("已失效的旧请求");
  await settle();
  const ready = await app.finish({ criteria: [{ id: "extra", title: "有安装示例" }] },
    "已添加示例", { checks: [check(), check("passed", "extra")] });
  assert.equal(ready.team.phase, "ready");
  assert.equal(ready.turns, 2);
  assert.deepEqual(app.calls.slice(2).map(c => c.provider), ["codex", "antigravity", "claude"]);
  assert.match(app.calls[3].prompt, /补充安装示例/);
  assert.doesNotMatch(JSON.stringify(ready), /已失效的旧请求/);
});

test("project tests need desktop consent, reject remote amendments atomically and run once after retry", async t => {
  const app = await setup(t);
  const file = name => join(app.project, name);
  writeFileSync(file("package.json"), JSON.stringify({ name: "fixture", scripts: { test: "node check.cjs" } }));
  writeFileSync(file("check.cjs"), [
    'require("node:assert/strict").equal(process.env.npm_lifecycle_event, "test");',
    'require("node:fs").appendFileSync("runs", "x");',
    'console.log("verified fixture");',
  ].join("\n"));
  const options = { team: { ...team, test: true } };
  await assert.rejects(app.create({ ...options, confirmTeamTest: true }), { status: 403 });
  assert.equal(app.calls.length, 0);
  const requests = [];
  const access = { confirmTeamTest: async key => { requests.push(key); return requests.length > 1; } };
  await app.create(options, access);
  const writing = await app.finish(plan);
  await assert.rejects(app.command({ operation: "amend", scope: "patch", prompt: "remote change" }), { status: 403 });
  const afterRejectedAmendment = await app.get();
  const blocked = await app.finish("实施完成");
  assert.equal(blocked.team.phase, "blocked");
  assert.equal(existsSync(file("runs")), false);
  assert.deepEqual(requests, [app.workspace_id]);
  await assert.rejects(app.command({ operation: "retry" }), { status: 403 });
  const retry = { operation: "retry", revision: blocked.revision, request_id: randomUUID() };
  await app.command(retry, access);
  await app.command(retry, access);
  const until = Date.now() + 20_000;
  while (app.calls.length < 3 && Date.now() < until) await delay(20);
  assert.equal(app.calls[2]?.provider, "claude");
  assert.match(app.calls[2].prompt, /verified fixture/);
  assert.equal(readFileSync(file("runs"), "utf8"), "x");
  assert.deepEqual(requests, [app.workspace_id, app.workspace_id]);
  const ready = await app.finish(passed);
  assert.equal(ready.team.phase, "ready");
  assert.equal(ready.team.criteria.find(c => c.id === "host-test").status, "passed");
  assert.deepEqual(afterRejectedAmendment, writing);
  assert.equal(ready.turns, 1);
});

test("mobile tests require current project-level terminal access as well as desktop consent",async t=>{
  const app=await setup(t);
  writeFileSync(join(app.project,"package.json"),JSON.stringify({scripts:{test:"node check.cjs"}}));
  writeFileSync(join(app.project,"check.cjs"),'require("node:fs").appendFileSync("runs","x");console.log("verified mobile");');
  let elevated=false, attempts=0;
  const access={clientId:"mobile:fixture",canElevate:key=>elevated && key===app.workspace_id,
    confirmTeamTest:async (key,command)=>{
      assert.equal(key,app.workspace_id);
      assert.equal(command,"npm test");
      if (++attempts===1) elevated=false;
      return true;
    }};
  const options={team:{...team,test:true,testRunner:"auto"}};
  await assert.rejects(app.create(options,access),{status:403});
  assert.equal(app.calls.length,0);
  elevated=true;
  assert.deepEqual((await app.dispatch("overview",{},access)).team_test_workspaces,[app.workspace_id]);
  await app.create(options,access);
  const blocked=await app.finish(plan,"done");
  assert.equal(blocked.team.phase,"blocked");
  assert.equal(existsSync(join(app.project,"runs")),false);
  await assert.rejects(app.command({operation:"retry"},access),{status:403});
  elevated=true;
  await app.command({operation:"retry"},access);
  const deadline=Date.now()+20_000;
  while (app.calls.length<3 && Date.now()<deadline) await delay(20);
  assert.equal(attempts,2);
  assert.match(app.calls[2]?.prompt,/verified mobile/);
  assert.equal(readFileSync(join(app.project,"runs"),"utf8"),"x");
  assert.equal((await app.finish(passed)).team.phase,"ready");
});

test("full access and unavailable roles are rejected before any chat or workspace writes", async t => {
  const app = await setup(t);
  await assert.rejects(app.create({ mode: "full" }), { status: 403 });
  await assert.rejects(app.create({ team: { ...team, writer: { provider: "gemini" } } }), { status: 400 });
  assert.equal(app.calls.length, 0);
  assert.deepEqual((await app.dispatch("overview")).sessions, []);
});
