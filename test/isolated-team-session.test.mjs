import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as settle, setTimeout as delay } from "node:timers/promises";
import { createCore } from "../dist/core.js";
import { projectRequest } from "../dist/project.js";
import { saveResolution, conflictSpan } from "../web/conflicts.js";

const agents = [{ provider: "codex" }, { provider: "antigravity" }, { provider: "claude" }];
const team = { orchestration: "dag", agents, writer: agents[1], reviewer: agents[2], auto: false, isolate: true, reviewPolicy:"auto", independentReview:true };
const task = (id, agent) => ({ id, name: id, agent, kind: "write", instruction: "更新 " + id, depends_on: [] });
const proposal = {
  criteria: [{ id: "both", title: "两个平台均完成更新" }],
  nodes: [task("desktop", "codex"), task("android", "antigravity")],
};
const checked = { checks: [{ id: "both", status: "passed", evidence: "已在项目中核对两个平台的成果。" }] };
const write = (folder, name, body) => writeFileSync(join(folder, name), body);
const read = (folder, name) => readFileSync(join(folder, name), "utf8");
const writers = session => session.team.steps.filter(s => s.kind === "write");

async function waitFor(check, reason) {
  const limit = Date.now() + 20_000;
  while (!await check()) {
    if (Date.now() >= limit) assert.fail(reason);
    await delay(20);
  }
}

// Only the model boundary is simulated. Exercise the real RPC, disk store,
// scheduler, project grants, native resume bookkeeping and Git merge.
async function start(t) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade team git ")));
  const root = join(base, "项目");
  mkdirSync(root);
  const calls = [];
  let core;
  t.after(async () => {
    core?.stop();
    for (const call of calls) call.finish("late");
    await waitFor(() => calls.every(c => !c.isolated || !existsSync(c.workspacePath)), "worker cleanup");
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  });
  const git = (...args) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "core.autocrlf=false",
    "-c", "core.hooksPath=" + join(base, "no-hooks"), "-c", "commit.gpgsign=false", ...args,
  ], { cwd: root, windowsHide: true, encoding: "utf8",
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(base, "empty-config"), GIT_TERMINAL_PROMPT: "0" } });
  git("init", "-q", "--template=");
  write(root,"README.md","base text\n");
  for (const name of ["desktop", "android"]) write(root, name, "base");
  git("add", "--all");
  git("commit", "-qm", "base");
  const head = git("rev-parse", "HEAD");

  const run = turn => {
    const { promise, resolve } = Promise.withResolvers();
    const native = turn.threadId || randomUUID();
    turn.onEvent({ kind: "thread", text: native });
    calls.push({ ...turn, native, finish(value) {
      resolve({ threadId: native, text: typeof value === "string" ? value : JSON.stringify(value),
        inputTokens: 2, outputTokens: 3 });
    } });
    return promise;
  };
  core = createCore(join(base, "data"), run, async () => agents.map(a => ({ id: a.provider, available: true })),
    async () => ({ models: [], source: "none" }));
  await core.scan();
  const workspace_id = core.workspaces.add(root).id;
  const { session: { session_id: id } } = await core.dispatch("session.create", {
    request_id: randomUUID(), provider: "codex", workspace_id, team, prompt: "同步更新两端",
  });
  const get = async () => (await core.dispatch("session.get", { id })).session;
  const command = async (operation, fields = {}) => (await core.dispatch("session.command", {
    request_id: randomUUID(), id, action: "team", operation, revision: (await get()).revision, ...fields,
  })).session;
  const phase = async name => {
    await waitFor(async () => (await get()).team.phase === name, "expected " + name);
    return get();
  };
  const count = async n => {
    await waitFor(() => calls.length >= n, "missing call " + n);
    assert.equal(calls.length, n);
    return calls[n - 1];
  };

  (await count(1)).finish(proposal);
  const planned = await phase("planned");
  assert.equal(calls.length, 1);
  const nodes = writers(planned).map(s => ({
    id: s.id, provider: s.provider, name: s.title, instruction: s.instruction, kind: s.kind, depends_on: [],
  }));
  await assert.rejects(command("dispatch", { nodes: [{ ...nodes[0], isolated: true, workspacePath: root }, nodes[1]] }),
    { status: 403 });
  assert.deepEqual(await get(), planned);
  await command("dispatch", { nodes });
  await count(3); // both must have launched before either is allowed to finish
  const [desktop, android] = nodes.map(n => calls.find(call => call.nodeId === n.id));
  for (const turn of [desktop, android]) {
    assert.equal(turn.isolated, true);
    assert.equal(turn.threadId, null);
    assert.equal(turn.workspaceId, workspace_id);
    assert.equal(turn.ownerId, id);
    assert.equal(turn.mode, "default");
    assert.ok(!turn.allowElevated);
    assert.notEqual(turn.workspacePath, root);
    assert.equal(read(turn.workspacePath, "desktop"), "base");
    assert.equal(read(turn.workspacePath, "android"), "base");
  }
  assert.notEqual(desktop.workspacePath, android.workspacePath);
  assert.notEqual(desktop.directory, android.directory);
  return { root, git, head, desktop, android, command, get, phase, count, calls, core, workspace_id };
}

test("confirmed isolated writers merge before review and never reuse a copy's native thread in the project", async t => {
  const app = await start(t);
  const { desktop, android, root, core } = app;
  const decision = android.askPermission({ kind: "edit", title: "更新 Android" }, android.signal);
  const [approval] = (await core.dispatch("overview")).permissions;
  assert.equal(approval.node_id, android.nodeId);
  await core.dispatch("permission.respond", { id: approval.id, allow: true });
  assert.equal(await decision, true);
  write(desktop.workspacePath, "desktop", "desktop-v2");
  assert.equal(read(android.workspacePath, "desktop"), "base");
  desktop.finish("桌面已更新");
  await settle();
  assert.equal(read(root, "desktop"), "base");
  assert.equal(app.calls.length, 3);
  write(android.workspacePath, "android", "android-v2");
  android.finish("手机已更新");
  const review = await app.count(4);
  assert.equal(review.provider, "claude");
  assert.equal(review.workspacePath, root);
  assert.equal(review.mode, "plan");
  assert.match(review.prompt, /桌面已更新/);
  assert.match(review.prompt, /手机已更新/);
  assert.equal(read(root, "desktop"), "desktop-v2");
  assert.equal(read(root, "android"), "android-v2");
  assert.equal(app.git("diff", "--cached", "--name-only"), "");
  assert.equal(app.git("rev-parse", "HEAD"), app.head);
  assert.ok(!existsSync(desktop.workspacePath) && !existsSync(android.workspacePath));
  review.finish(checked);
  const ready = await app.phase("ready");
  assert.ok(writers(ready).every(s => s.status === "completed" && s.isolated && s.messages.length === 1));
  for (const call of app.calls) assert.ok(!JSON.stringify(ready).includes(call.native));

  await app.command("followup", { node_id: desktop.nodeId, prompt: "再检查桌面" });
  const first = await app.count(5);
  assert.equal(first.nodeId, desktop.nodeId);
  assert.equal(first.workspacePath, root);
  assert.equal(first.threadId, null);
  assert.match(first.prompt, /再检查桌面/);
  first.finish("已确认桌面");
  (await app.count(6)).finish(checked);
  await app.phase("ready");
  await app.command("followup", { node_id: desktop.nodeId, prompt: "补充说明" });
  const second = await app.count(7);
  assert.equal(second.threadId, first.native, "only the matching real-project thread can resume");
  second.finish("补充完毕");
  (await app.count(8)).finish(checked);
  await app.phase("ready");
  assert.equal((await app.command("accept")).team.phase, "accepted");
});

test("conflict receipts show both candidates privately, preserve local edits and reject stale resolutions",async t=>{
  const app=await start(t);
  const id=(await app.get()).session_id;
  const live=[];
  app.core.subscribe(e=>live.push(e));
  for(const call of [app.desktop,app.android]) {
    write(call.workspacePath,"README.md","private candidate "+call.provider+"\n");
    write(call.workspacePath,"config.txt",'password="not-sharable-'+call.provider+'"');
    call.finish("done");
  }
  const blocked=await app.phase("blocked");
  assert.equal(read(app.root,"README.md"),"base text\n");
  assert.ok(writers(blocked).every(n=>n.changes.unmerged && n.changes.conflicts===1));
  assert.doesNotMatch(JSON.stringify([blocked,live]),/private candidate|README\.md|not-sharable/);
  const request={id,node_id:app.desktop.nodeId,revision:blocked.revision};
  await assert.rejects(app.core.dispatch("node.changes",request,{checkRead:()=>{throw Object.assign(Error(),{status:403});}}),{status:403});
  const {changes}=await app.core.dispatch("node.changes",request,{checkRead:()=>{}});
  const [conflict]=changes.conflicts;
  assert.equal(conflict.base,"base text\n");
  assert.equal(conflict.candidate,"private candidate codex\n");
  assert.equal(conflict.peers[0].candidate,"private candidate antigravity\n");
  assert.equal(conflict.peers[0].title,"android");
  assert.doesNotMatch(JSON.stringify(changes),/not-sharable/);
  assert.equal(conflictSpan(conflict.base,conflict.candidate).added,1);
  let allowed=true;
  const rpc=(method,body)=>projectRequest(method,body,()=>{
    assert.equal(body.workspace_id,app.workspace_id);
    if(!allowed) throw Error("revoked");
    if(method==="project.save") app.core.checkConflict(body.conflict,body.workspace_id,body.path);
    return app.root;
  });
  const current=()=>rpc("project.read",{workspace_id:app.workspace_id,path:conflict.path});
  const stale=await current();
  write(app.root,"README.md","manual\n");
  await assert.rejects(saveResolution(rpc,app.workspace_id,conflict.path,stale,conflict.candidate,request),{status:409});
  assert.equal(read(app.root,"README.md"),"manual\n");
  const fresh=await current();
  allowed=false;
  await assert.rejects(saveResolution(rpc,app.workspace_id,conflict.path,fresh,conflict.candidate,request));
  allowed=true;
  await saveResolution(rpc,app.workspace_id,conflict.path,fresh,fresh.content+conflict.candidate,request);
  assert.equal(read(app.root,"README.md"),"manual\nprivate candidate codex\n");
  assert.equal((await app.get()).team.phase,"blocked");
  assert.equal(app.calls.length,3);
});

test("a conflicting batch blocks until explicit retry, which runs its failed writers serially", async t => {
  const app = await start(t);
  for (const call of [app.desktop, app.android]) {
    write(call.workspacePath, "desktop", call.provider);
    call.finish("unmerged-output");
  }
  const blocked = await app.phase("blocked");
  assert.equal(blocked.team.isolate, false);
  assert.ok(writers(blocked).every(s => s.status === "failed" && !s.messages?.length));
  assert.equal(app.git("status", "--porcelain"), "");
  assert.equal(app.calls.length, 3);
  const retry = { request_id: randomUUID(), revision: blocked.revision };
  await app.command("retry", retry);
  await app.command("retry", retry);
  const first = await app.count(4);
  assert.equal(first.workspacePath, app.root);
  assert.equal(first.threadId, null);
  assert.ok(!first.isolated);
  write(first.workspacePath, "desktop", "first");
  first.finish("顺序执行一");
  const second = await app.count(5);
  assert.notEqual(first.nodeId, second.nodeId);
  assert.equal(second.workspacePath, app.root);
  assert.equal(second.threadId, null);
  assert.equal(read(second.workspacePath, "desktop"), "first");
  write(second.workspacePath, "android", "second");
  second.finish("顺序执行二");
  const review = await app.count(6);
  assert.doesNotMatch(review.prompt, /unmerged-output/);
  review.finish(checked);
  const ready = await app.phase("ready");
  for (const step of writers(ready)) {
    assert.deepEqual(step.attempts.map(a => a.status), ["failed", "completed"]);
    assert.equal(step.isolated, false);
  }
});

test("cancelling a live batch aborts both writers and discards late completions and copies", async t => {
  const app = await start(t);
  const workers = [app.desktop, app.android];
  for (const call of workers) write(call.workspacePath, "desktop", "discard");
  const cancelled = await app.command("cancel");
  assert.equal(cancelled.team.phase, "cancelled");
  for (const call of workers) {
    assert.ok(call.signal.aborted);
    call.finish("late reply");
  }
  await waitFor(() => workers.every(call => !existsSync(call.workspacePath)), "cancelled copies");
  assert.equal(JSON.stringify(await app.get()), JSON.stringify(cancelled));
  assert.equal(app.calls.length, 3);
  assert.equal(app.git("status", "--porcelain"), "");
});

test("revoking the original project denies pending permission and prevents a copy merge", async t => {
  const app = await start(t);
  const { android, desktop, core, workspace_id } = app;
  const decision = android.askPermission({ kind: "edit", title: "更新文件" }, android.signal);
  const [approval] = (await core.dispatch("overview")).permissions;
  core.workspaces.remove(workspace_id);
  await assert.rejects(core.dispatch("permission.respond", { id: approval.id, allow: true }), { status: 404 });
  assert.equal(await decision, false);
  write(desktop.workspacePath, "desktop", "revoked");
  desktop.finish("过期内容");
  android.finish("过期内容");
  await app.phase("blocked");
  assert.equal(app.git("status", "--porcelain"), "");
  await assert.rejects(app.command("retry"), { status: 404 });
});
