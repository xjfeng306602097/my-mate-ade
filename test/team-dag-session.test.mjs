import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { createCore } from "../dist/core.js";
import { monitorTasks } from "../web/mobile-continuity.js";

const agents = [
  { provider: "codex", model: "gpt-5.4", effort: "high" },
  { provider: "claude", model: "sonnet" },
  { provider: "antigravity", model: "writer-v1" },
];
const team = { orchestration: "dag", agents, writer: agents[2], reviewer: agents[1], auto: false, isolate: false, reviewPolicy:"auto", independentReview:true };
const criteria = [{ id: "release", title: "桌面和手机均能打开项目预览" }];
const passed = { checks: [{ id: "release", status: "passed", evidence: "已核对两个预览入口及项目路径" }] };
const task = (id, agent, kind = "inspect", depends_on = []) => ({
  id, name: id, kind, agent, instruction: "处理 " + id, depends_on,
});
const step = (session, name) => session.team.steps.find(s => s.title === name);

// The real session store, dispatcher, permission controls and recovery paths are
// exercised here. Only the native CLIs and their discovery/catalog are mocked.
async function setup(t, nodes, options = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-team-dag-")));
  const project = join(root, "project");
  mkdirSync(project);
  const calls = [], updates = [];
  let core;
  const run = turn => {
    const { promise, resolve, reject } = Promise.withResolvers();
    // An aborted provider can still deliver a final frame before its process exits.
    calls.push({
      ...turn,
      async finish(value) {
        resolve({
          text: typeof value === "string" ? value : JSON.stringify(value),
          threadId: turn.threadId ?? randomUUID(), inputTokens: 10, outputTokens: 5,
        });
        await settle();
      },
      async fail() {
        reject(new Error("private-provider-diagnostic"));
        await settle();
      },
    });
    return promise;
  };
  async function boot() {
    core?.stop();
    core = createCore(join(root, "store"), run,
      async () => agents.map(({ provider: id }) => ({ id, available: true })),
      async () => ({ source: "none", models: [] }));
    core.subscribe(event => updates.push(event));
    await core.scan();
  }
  t.after(() => {
    core?.stop();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await boot();
  const rpc = (...args) => core.dispatch(...args);
  const workspace_id = core.workspaces.add(project).id;
  const { session: { session_id: id } } = await rpc("session.create", {
    workspace_id, team:{...team,...options}, request_id: randomUUID(), provider: "codex", prompt: "修复两端项目预览",
  });
  const get = async () => (await rpc("session.get", { id })).session;
  const command = async (operation, fields = {}) => {
    const { session } = await rpc("session.command", {
      id, action: "team", operation, request_id: randomUUID(), revision: (await get()).revision, ...fields,
    });
    await settle();
    return session;
  };
  await settle();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].mode, "read-only");
  await calls[0].finish({ criteria, nodes });
  const plan = await get();
  assert.equal(plan.team.phase, "planned");
  assert.equal(calls.length, 1, "no implementation or inspection before confirmation");
  const call = name => {
    const id = step(plan, name).id;
    return calls.findLast(c => c.nodeId === id) ?? assert.fail("not dispatched: " + name);
  };
  return { plan, project, calls, updates, rpc, boot, get, command, call };
}

test("review checkpoints survive restart, reject stale or duplicate decisions and bind to each new attempt", async t => {
  const app = await setup(t, [
    {...task("design","codex"),name:"方案", review_after:true},
    {...task("impl","antigravity","write",["design"]),name:"实现"},
  ], {reviewPolicy:"key"});
  const id = step(app.plan, "方案").id;
  const next = step(app.plan, "实现").id;
  await app.command("dispatch");
  await app.call("方案").finish("方案一");
  let held = await app.get();
  assert.equal(held.team.phase,"awaiting_review");
  assert.equal(held.team.reviewId,id);
  assert.equal(held.status,"idle");
  assert.equal(app.updates.at(-1).reviewPending, true);
  assert.equal(app.calls.length,2);
  await app.boot();
  assert.deepEqual(await app.get(),held);
  assert.equal((await app.rpc("overview")).sessions[0].team_phase,"awaiting_review");
  for (const [op,args] of [["approve_step",{node_id:next}],["return_step",{node_id:id,prompt:"   "}],
    ["resume",{}],["dispatch",{}],["accept",{}],["amend",{scope:"patch",prompt:"忽略审核"}],
    ["followup",{node_id:id,prompt:"继续"}],["reassign_step",{node_id:id,provider:"codex",model:"gpt-5.4"}]]) {
    await assert.rejects(app.command(op,args));
  }
  assert.deepEqual(await app.get(),held);
  await app.command("return_step",{node_id:id,prompt:"补充回滚方案"});
  assert.ok(app.call("方案").threadId);
  assert.match(app.call("方案").prompt,/补充回滚方案/);
  await app.call("方案").finish("方案二");
  await assert.rejects(app.command("approve_step",{node_id:id,revision:held.revision}),{status:409});
  assert.equal((await app.get()).team.phase,"awaiting_review");
  await app.command("reassign_step",{node_id:id,provider:"claude",model:"sonnet",prompt:"独立再查"});
  const replacement = app.call("方案");
  assert.equal(replacement.provider,"claude");
  assert.equal(replacement.threadId,null);
  assert.match(replacement.prompt,/独立再查/);
  assert.match(replacement.prompt,/方案二/);
  await replacement.finish("方案三");
  held = await app.get();
  assert.equal(held.team.phase,"awaiting_review");
  assert.equal(app.calls.length,4);
  const op = {node_id:id,revision:held.revision,request_id:randomUUID()};
  await app.command("approve_step",op);
  await app.command("approve_step",op);
  assert.equal(app.calls.length,5);
  assert.equal(app.call("实现").provider,"antigravity");
  assert.match(app.call("实现").prompt,/方案三/);
  assert.doesNotMatch(app.call("实现").prompt,/方案一|方案二/);
  assert.deepEqual(step(await app.get(),"方案").attempts.map(a=>a.decision.action),["return_step","reassign_step","approve_step"]);
  await app.call("实现").finish("完成实施");
  assert.equal(app.calls.at(-1).provider,"claude");
  assert.deepEqual(JSON.parse(app.calls.at(-1).prompt.split("\n").at(-1)).approved_steps,[id]);
  await app.calls.at(-1).finish(passed);
  assert.equal((await app.get()).team.phase,"ready");
  await app.command("followup",{node_id:id,prompt:"补充一项检查"});
  await app.call("方案").finish("重跑后须重新批准");
  assert.equal((await app.get()).team.reviewId,id);
});

for (const legacy of [false, true]) test("review receipts follow attempts through edits, restarts and rework (" +
  (legacy ? "pre-0.8.9 save" : "new save") + ")", async t => {
  const app = await setup(t, [
    {...task("design","codex"), review_after:true},
    task("impl","antigravity","write",["design"]),
  ], {reviewPolicy:"key"});
  await app.command("dispatch");
  await app.call("design").finish("Review me");
  const held = await app.get();
  const id = held.session_id, node_id = held.team.reviewId, opened = held.revision;
  assert.equal(held.team_review_revision, opened);
  assert.equal(app.updates.at(-1).reviewRevision, opened);
  const file = join(app.project, "..", "store", "sessions", id + ".json");
  const stored = JSON.parse(readFileSync(file, "utf8"));
  const attempt = step(stored, "design").attempts.at(-1);
  assert.equal(attempt.reviewRevision, opened);
  if (legacy) {
    delete attempt.reviewRevision;
    writeFileSync(file, JSON.stringify(stored));
  }
  await app.boot();
  const keys = [], alerts = [];
  const client = {connection:{}, rpc:method=>app.rpc(method)};
  const watch = () => monitorTasks(client, {
    pendingReviewEvents:json=>keys.push(JSON.parse(json)), taskAlert:(...args)=>alerts.push(args)
  }, ()=>({reviewAlerts:true,attention:true}), true);
  const first = watch();
  await first.refresh();
  for (const change of [{title:"Rename"}, {pinned:true}, {unread:true}, {tags:["review"]}]) {
    const {session} = await app.rpc("session.command", {
      id, action:"organize", revision:(await app.get()).revision, request_id:randomUUID(), ...change
    });
    assert.ok(session.revision > opened);
    assert.equal(session.team_review_revision, opened);
    await first.refresh();
  }
  const reviewer = held.team.steps.find(s=>s.kind === "review");
  await app.command("assign_reviewer", {node_id:reviewer.id,reviewer:agents[0]});
  assert.equal(app.updates.at(-1).reviewRevision, opened);
  await first.refresh(true);
  assert.deepEqual(keys, [[[id,opened]]]);
  await app.boot();
  client.connection = {};
  const second = watch();
  await second.refresh(true);
  assert.deepEqual(keys, [[[id,opened]],[[id,opened]]]);
  await assert.rejects(app.command("approve_step", {node_id,revision:opened}), {status:409});
  await app.command("return_step", {node_id,prompt:"Please revise"});
  assert.equal((await app.rpc("overview")).sessions[0].team_review_revision, undefined);
  // Offline for all of rework, the phone sees the same node waiting again.
  await app.call("design").finish("New attempt");
  const next = await app.get();
  assert.equal(next.team.reviewId, node_id);
  assert.equal(next.team_review_revision, next.revision);
  assert.ok(next.team_review_revision > opened);
  assert.equal(app.updates.at(-1).reviewRevision, next.revision);
  await second.refresh(true);
  await second.refresh(true);
  assert.deepEqual(keys.slice(2), [[[id,next.revision]]]);
  assert.deepEqual(alerts, []);
  await app.command("cancel");
  await second.refresh();
  assert.deepEqual(keys.at(-1), []);
});

test("all mode serializes siblings and checks each result, including isolated writes and automatic fixes", async t => {
  const app = await setup(t, [
    task("a","codex"), task("b","claude"),
    task("c","antigravity","write",["a"]), task("d","codex","write",["b"])
  ], {reviewPolicy:"all",auto:true,isolate:true});
  await app.command("dispatch");
  for (let i=0;i<4;i++) {
    const call = app.calls.at(-1);
    assert.equal(app.calls.length,i+2);
    await call.finish("完成任务"+i);
    const current = await app.get();
    assert.equal(current.team.phase,"awaiting_review");
    assert.equal(current.team.reviewId,call.nodeId);
    assert.equal(app.calls.length,i+2);
    await app.command("approve_step",{node_id:call.nodeId});
  }
  await app.calls.at(-1).finish({checks:[{id:"release",status:"failed",evidence:"缺失",node_id:step(app.plan,"c").id}]});
  assert.equal((await app.get()).team.round,2);
  await app.calls.at(-1).finish("修复完成");
  const repair = await app.get();
  assert.equal(repair.team.phase,"awaiting_review");
  assert.equal(repair.team.reviewId,app.calls.at(-1).nodeId);
  await app.command("cancel");
  await app.boot();
  assert.equal((await app.get()).team.phase,"cancelled");
});

test("manual plan edits persist approval checkpoints and a skipped gate cannot block progress", async t => {
  const app = await setup(t, [task("read","codex"),task("write","antigravity","write",["read"])], {reviewPolicy:"key"});
  const id = step(app.plan,"read").id;
  const write = step(app.plan,"write").id;
  const nodes = [
    {id, name:"read", kind:"inspect",instruction:"读取",provider:"codex",review_after:false,depends_on:[]},
    {id:write,name:"write",kind:"write",instruction:"实施",provider:"antigravity",review_after:true,depends_on:[id]},
    {id:"skip",name:"skip",kind:"inspect",instruction:"失败处理",provider:"codex",review_after:true,depends_on:[id],
      when:{node_id:id,outcome:"failed"}},
  ];
  await app.command("save_plan",{nodes});
  await app.command("dispatch",{nodes:nodes.map(({review_after,...n})=>n)});
  await app.call("read").finish("读完了");
  await app.call("write").finish("改完了");
  assert.equal((await app.get()).team.reviewId,write);
  await app.command("approve_step",{node_id:write});
  assert.equal(step(await app.get(),"skip").status,"skipped");
  assert.equal((await app.get()).team.phase,"reviewing");
});

test("a draft survives restart and rejects invalid edits atomically, dispatch is idempotent", async t => {
  const app = await setup(t, [task("first", "antigravity", "write")]);
  assert.equal((await app.rpc("overview")).team_dag, true);
  const id = step(app.plan, "first").id;
  const write = { id, name: "first", kind: "write", instruction: "仅修改预览", ...agents[0], depends_on: ["check"] };
  const read = { id: "check", name: "check", kind: "inspect", instruction: "确认旧实现", ...agents[1], depends_on: [] };
  for (const change of [
    { depends_on: [id] }, { provider: "gemini" }, { model: "--full" }, { join_policy: "quorum", join_quorum: 3 },
    { when: { node_id: "missing", outcome: "failed" } },
  ]) {
    await assert.rejects(app.command("dispatch", { nodes: [write, { ...read, ...change }] }));
    assert.deepEqual(await app.get(), app.plan);
  }
  const edit = { revision: app.plan.revision, request_id: randomUUID(), nodes: [write, read] };
  const saved = await app.command("save_plan", edit);
  assert.equal(saved.team.phase, "planned");
  assert.deepEqual(await app.command("save_plan", edit), saved);
  await assert.rejects(app.command("save_plan", { ...edit, nodes: [read] }), { status: 409 });
  await app.boot();
  assert.deepEqual((await app.get()).team, saved.team);
  assert.equal(app.calls.length, 1);
  const confirm = { revision: saved.revision, request_id: randomUUID() };
  await app.command("dispatch", confirm);
  await app.command("dispatch", confirm);
  assert.equal(app.calls.length, 2);
  assert.equal(app.calls[1].provider, "claude");
  assert.equal(app.calls[1].mode, "plan");
  await app.calls[1].finish("已定位旧实现");
  assert.equal(app.calls.length, 3);
  const writer = app.calls[2];
  assert.deepEqual([writer.provider, writer.model, writer.effort, writer.mode], ["codex", "gpt-5.4", "high", "default"]);
  assert.match(writer.prompt, /已定位旧实现/);
  assert.ok(app.calls.every(c => !c.allowElevated));
  await writer.finish("修复预览");
  await app.calls[3].finish(passed);
  assert.equal((await app.get()).team.phase, "ready");
});

test("three parallel inspections have distinct live streams, then shared-project writers run serially", async t => {
  const app = await setup(t, [
    task("desktop", "codex"), task("mobile", "claude"), task("brief", "antigravity"),
    task("files", "codex", "write", ["desktop", "mobile", "brief"]),
    task("docs", "antigravity", "write", ["desktop", "mobile", "brief"]),
  ]);
  await app.command("dispatch");
  assert.equal(app.calls.length, 4);
  const desktop = app.call("desktop"), mobile = app.call("mobile"), brief = app.call("brief");
  assert.deepEqual([desktop.mode, mobile.mode], ["read-only", "plan"]);
  assert.equal(desktop.workspacePath, app.project);
  assert.equal(mobile.workspacePath, app.project);
  assert.equal(brief.workspacePath, undefined);
  for (const [turn, text] of [[desktop, "桌面进度"], [mobile, "手机进度"]]) {
    turn.onEvent({ kind: "text", text });
    assert.ok(app.updates.some(e => e.node_id === "team" && e.step_id === turn.nodeId && e.preview.includes(text)));
  }
  await brief.finish("文字交接");
  await mobile.finish("手机路径");
  assert.equal(app.calls.length, 4);
  await desktop.finish("桌面路径");
  assert.equal(app.calls.length, 5);
  const first = app.calls.at(-1);
  for (const part of ["文字交接", "手机路径", "桌面路径"]) assert.ok(first.prompt.includes(part));
  await first.finish("第一份成果");
  assert.equal(app.calls.length, 6);
  const second = app.calls.at(-1);
  assert.notEqual(first.nodeId, second.nodeId);
  assert.doesNotMatch(second.prompt, /第一份成果/, "sibling output is not an implicit dependency");
  await second.finish("第二份成果");
  const reviewer = app.calls.at(-1);
  assert.equal(reviewer.mode, "plan");
  assert.match(reviewer.prompt, /第一份成果/);
  assert.match(reviewer.prompt, /第二份成果/);
  await reviewer.finish(passed);
  const accepted = await app.command("accept");
  assert.equal(accepted.team.phase, "accepted");
  assert.ok(app.calls.every(c => c.ownerId === accepted.session_id));
  assert.equal((await app.rpc("usage.summary")).total.calls, 7);
});

test("following up with a child reruns just its descendants and independent verification", async t => {
  const app = await setup(t, [
    task("diagnose", "codex"), task("unrelated", "claude"), task("patch", "antigravity", "write", ["diagnose"]),
  ]);
  await app.command("dispatch");
  await app.call("unrelated").finish("无关分支的答复");
  await app.call("diagnose").finish("初次排查");
  await app.call("patch").finish("初次修复");
  await app.calls.at(-1).finish(passed);
  const ready = await app.get();
  assert.equal(ready.team.phase, "ready");
  const prompt = "请再核查空格路径";
  const node_id = step(ready, "diagnose").id;
  const request = { node_id, prompt, revision: ready.revision, request_id: randomUUID() };
  await app.command("followup", request);
  await app.command("followup", request);
  assert.equal(app.calls.length, 6);
  assert.match(app.calls.at(-1).prompt, /请再核查空格路径/);
  assert.ok(app.calls.at(-1).threadId);
  assert.equal(app.calls.at(-1).directory, app.calls[1].directory);
  assert.ok(!JSON.stringify(await app.get()).includes(app.calls.at(-1).threadId));
  await app.calls.at(-1).finish("补充排查结果");
  const patch = app.calls.at(-1);
  assert.equal(patch.provider, "antigravity");
  assert.match(patch.prompt, /补充排查结果/);
  await patch.finish("补充修复");
  await app.calls.at(-1).finish(passed);
  const again = await app.get();
  assert.equal(again.team.phase, "ready");
  assert.equal(app.calls.length, 8);
  assert.equal(app.calls.filter(c => c.nodeId === step(ready, "unrelated").id).length, 1);
  const history = again.team.steps.filter(s => s.title === "diagnose").flatMap(s => s.messages ?? []);
  assert.equal(history.filter(m => m.role === "user" && m.text === prompt).length, 1);
  assert.ok(history.some(m => m.role === "assistant" && m.text.includes("补充排查结果")));
  await app.boot();
  assert.deepEqual((await app.get()).team, again.team);
});

test("parent pause, redirect and restart fence late child results and preserve completed branches", async t => {
  const app = await setup(t, [task("done", "codex"), task("left", "claude"), task("right", "codex")]);
  await app.command("dispatch");
  await app.call("done").finish("已完成，无需重做");
  const left = app.call("left"), right = app.call("right");
  const paused = await app.command("pause");
  assert.equal(paused.team.phase, "paused");
  assert.ok(left.signal.aborted && right.signal.aborted);
  await left.finish("过时分支");
  await right.finish("过时分支");
  assert.deepEqual(await app.get(), paused);
  await app.command("redirect", { node_id: left.nodeId, ...agents[0], prompt: "补查资源路径" });
  assert.equal(app.calls.length, 4);
  await app.command("resume");
  assert.equal(app.calls.length, 6);
  assert.equal(app.call("left").provider, "codex");
  assert.match(app.call("left").prompt, /补查资源路径/);
  const old = app.calls.slice(-2);
  await app.boot();
  assert.equal((await app.get()).team.phase, "paused");
  for (const c of old) await c.finish("进程退出前的旧结果");
  assert.equal(app.calls.length, 6, "restart never replays a prompt without explicit resume");
  await app.command("resume");
  assert.equal(app.calls.length, 8);
  assert.equal(app.calls.filter(c => c.nodeId === step(app.plan, "done").id).length, 1);
  const cancelled = await app.command("cancel");
  assert.equal(cancelled.team.phase, "cancelled");
  for (const c of app.calls.slice(-2)) {
    assert.equal(c.signal.aborted, true);
    await c.finish("已取消的旧结果");
  }
  assert.deepEqual(await app.get(), cancelled);
});

test("only the matching outcome branch runs and handles a failed dependency", async t => {
  const routed = (id, outcome) => ({
    ...task(id, "antigravity", "write", ["probe"]), when: { node_id: "probe", outcome },
  });
  const app = await setup(t, [
    task("probe", "codex"), routed("normal", "completed"), routed("fallback", "failed"),
  ]);
  await app.command("dispatch");
  await app.call("probe").fail();
  assert.equal(app.calls.length, 3);
  await app.call("fallback").finish("已按故障路径恢复");
  assert.equal(app.calls.at(-1).mode, "plan");
  await app.calls.at(-1).finish(passed);
  const verified = await app.get();
  assert.equal(verified.team.phase, "ready");
  assert.equal(step(verified, "probe").status, "failed");
  assert.equal(step(verified, "normal").status, "skipped");
  assert.equal(step(verified, "fallback").status, "completed");
  assert.doesNotMatch(JSON.stringify([verified, app.updates]), /private-provider-diagnostic/);
});

test("a quorum can absorb one failed inspection but cannot unlock a writer early", async t => {
  const app = await setup(t, [
    task("one", "codex"), task("two", "claude"), task("three", "codex"),
    { ...task("combine", "antigravity", "write", ["one", "two", "three"]), join_policy: "quorum", join_quorum: 2 },
  ]);
  await app.command("dispatch");
  await app.call("two").fail();
  await app.call("one").finish("桌面核对完成");
  assert.equal(app.calls.length, 4);
  await app.call("three").finish("手机核对完成");
  const writer = app.call("combine");
  assert.match(writer.prompt, /桌面核对完成/);
  assert.match(writer.prompt, /手机核对完成/);
  await writer.finish("两端实现已合并");
  await app.calls.at(-1).finish(passed);
  assert.equal((await app.get()).team.phase, "ready");
});

test("an unmet join blocks delivery until explicit retry and keeps successful sibling receipts", async t => {
  const app = await setup(t, [
    task("ok", "codex"), task("missing", "claude"), task("combine", "antigravity", "write", ["ok", "missing"]),
  ]);
  await app.command("dispatch");
  await app.call("ok").finish("已确认桌面侧");
  await app.call("missing").fail();
  const blocked = await app.get();
  assert.equal(blocked.team.phase, "blocked");
  assert.equal(app.calls.length, 3);
  await assert.rejects(app.command("accept"));
  await app.command("retry");
  assert.equal(app.calls.length, 4);
  assert.equal(app.calls.at(-1).nodeId, step(blocked, "missing").id);
  await app.call("missing").finish("已确认手机侧");
  const writer = app.call("combine");
  assert.match(writer.prompt, /已确认桌面侧/);
  await writer.finish("两端交付完成");
  await app.calls.at(-1).finish(passed);
  assert.equal((await app.get()).team.phase, "ready");
  assert.equal(app.calls.length, 6);
});

test("a successful optional join cannot swallow an input required by another task on retry", async t => {
  const app = await setup(t, [
    task("a", "codex"), task("b", "claude"),
    { ...task("optional", "claude", "inspect", ["a","b"]), join_policy:"any" },
    task("required", "codex", "write", ["a"]),
  ]);
  await app.command("dispatch");
  await app.call("b").finish("available");
  await app.call("optional").finish("done early");
  await app.call("a").fail();
  assert.equal((await app.get()).team.phase, "blocked");
  await app.command("retry");
  assert.equal(app.calls.at(-1).nodeId, step(app.plan,"a").id);
  await app.call("a").finish("recovered");
  await app.call("required").finish("delivered");
  await app.calls.at(-1).finish(passed);
  assert.equal((await app.get()).team.phase, "ready");
  assert.equal(app.calls.filter(c => c.nodeId === step(app.plan,"optional").id).length, 1);
});

test("unmatched write branches cannot turn review failures into unrequested automatic edits", async t => {
  const app = await setup(t, [
    task("inspect", "codex"),
    { ...task("fallback", "antigravity", "write", ["inspect"]), when:{ node_id:"inspect", outcome:"failed" } },
  ], { auto:true });
  await app.command("dispatch");
  await app.call("inspect").finish("analysis");
  await app.calls.at(-1).finish({checks:[{ id:"release", status:"failed", evidence:"not delivered" }]});
  assert.equal((await app.get()).team.phase, "needs_fix");
  assert.ok(app.calls.every(c => c.mode !== "default"));
});

test("blocked review retries only the reviewer even when automatic repairs are enabled", async t => {
  const app = await setup(t, [task("a","codex","write")], {auto:true});
  await app.command("dispatch");
  await app.call("a").finish("delivered");
  await app.calls.at(-1).finish({checks:[{id:"release",status:"blocked",evidence:"browser unavailable"}]});
  await assert.rejects(app.command("repair"), {status:409});
  const count = app.calls.length;
  assert.equal((await app.get()).review_only_action,"retry");
  await app.command("retry");
  assert.equal((await app.get()).review_only_action,"steer");
  assert.equal(app.calls.at(-1).provider, "claude");
  await app.calls.at(-1).finish({checks:[{id:"release",status:"failed",evidence:"layout overflow"}]});
  assert.equal(app.calls.length,count+1);
  assert.equal((await app.get()).team.phase,"needs_fix");
  assert.equal((await app.get()).team.autoRepairs,0);
});

test("automatic repair stays with the implicated approved writer and still needs a new review", async t => {
  const app = await setup(t, [task("a","codex","write"),task("b","antigravity","write")], {auto:true});
  await app.command("dispatch");
  await app.call("a").finish("first");
  await app.call("b").finish("second");
  const node_id = step(app.plan,"a").id;
  await app.calls.at(-1).finish({checks:[{id:"release",status:"failed",evidence:"first incomplete",node_id}]});
  const fix = app.calls.at(-1);
  assert.equal(fix.provider, "codex");
  assert.match(fix.prompt, /first incomplete/);
  await fix.finish("fixed");
  await app.calls.at(-1).finish(passed);
  const ready = await app.get();
  assert.equal(ready.team.phase, "ready");
  assert.equal(ready.team.autoRepairs, 1);
  await app.command("followup", {node_id:fix.nodeId,prompt:"inspect again"});
  assert.equal(app.calls.at(-1).directory,fix.directory);
  assert.ok(app.calls.at(-1).threadId);
  await app.calls.at(-1).finish("checked");
  await app.calls.at(-1).finish(passed);
  assert.equal((await app.get()).team.phase, "ready");
});

test("amending an unconfirmed plan keeps the full objective and requires a fresh dispatch", async t => {
  const app = await setup(t,[task("old","codex","write")]);
  await assert.rejects(app.command("amend",{scope:"check",prompt:"跳过实施"}),{status:409});
  await app.command("amend",{scope:"patch",prompt:"也要支持 pdf"});
  const planner = app.calls.at(-1);
  assert.match(planner.prompt,/修复两端项目预览/);
  assert.match(planner.prompt,/也要支持 pdf/);
  await planner.finish({criteria,nodes:[task("new","codex","write")]});
  const updated = await app.get();
  assert.equal(updated.team.phase,"planned");
  assert.equal(app.calls.length,2);
  await assert.rejects(app.command("dispatch",{revision:app.plan.revision}),{status:409});
  await app.command("dispatch");
  assert.equal(app.calls.at(-1).nodeId,step(updated,"new").id);
  await app.calls.at(-1).finish("fixed");
  await app.calls.at(-1).finish(passed);
  assert.equal((await app.get()).team.phase,"ready");
});
