import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createCore } from "../dist/core.js";
import { buildPortableHandoff } from "../dist/context-handoff.js";

test("handoff separates published changes from references and keeps the latest status", () => {
  const changes = (...items) => ({ changes: { items } });
  const result = buildPortableHandoff({
    events: [{ kind: "user", text: "Do not touch src/keep.ts or src/gone.ts" }],
    team: { steps: [
      changes({ path: "src/gone.ts", status: "A" }, {path:"../outside.ts", status:"A"}),
      { changes: { unmerged: true, items: [{ path: "conflict.ts", status: "A" }] } },
      changes({ path: "src/gone.ts", status: "D", diff: "hidden patch" }),
    ] },
  });
  assert.deepEqual(result.changed_files, ["src/gone.ts"]);
  assert.deepEqual(result.mentioned_files, ["src/keep.ts"]);
  assert.match(result.markdown, /实际变更\n- D .src\/gone.ts.*\n\n## 文本引用\n- .src\/keep.ts/);
  assert.doesNotMatch(JSON.stringify(result), /outside.ts|conflict.ts|hidden patch/);
});

async function fixture(t) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-handoff-089-")));
  const project = join(base, "project"), data = join(base, "data");
  mkdirSync(project);
  const git = (...args) => execFileSync("git", args, {cwd:project, windowsHide:true});
  git("init", "-q", "-b", "main");
  git("-c", "user.name=ADE", "-c", "user.email=local@example.com", "commit", "--allow-empty", "-qm", "initial");
  const calls = [];
  let core, id, allowed = true, fail = true, gate;
  const client = { clientId: "mobile:test", checkRead() {
    if (!allowed) throw Error("revoked");
    if (allowed === "once") allowed = false;
  }};
  const run = async turn => {
    let text = "done";
    if (!turn.nodeId) {
      calls.push(turn.prompt);
      if (gate) await gate.promise;
      if (fail) throw Error("simulated failure");
    } else if (turn.nodeId.endsWith("-plan")) {
      text = JSON.stringify({
        criteria: [{id:"valid",title:"valid"}], reviewer:{provider:"codex"},
        nodes: [{id:"work",name:"work",agent:"codex",kind:"write",instruction:"implement",depends_on:[]}],
      });
    } else if (turn.nodeId.endsWith("-review")) {
      text = JSON.stringify({ checks:[{id:"valid",status:"passed",evidence:"verified"}] });
    } else writeFileSync(join(turn.workspacePath,"actual.ts"), "private patch body");
    return {text,threadId:turn.threadId ?? randomUUID(),inputTokens:1,outputTokens:1};
  };
  const boot = async () => {
    core?.stop();
    core = createCore(data, run,
      async () => ["codex","claude"].map(id => ({id,available:true,status:"signed_in"})),
      async () => ({models:[],source:"none"}), undefined, undefined, {triggerScheduler:false});
    await core.scan();
  };
  t.after(async () => {
    core?.stop();
    // Let outstanding worker handles close and retry read-only Git objects on Windows.
    await rm(base, {recursive:true, force:true, maxRetries:5});
  });
  await boot();
  const workspace_id = core.workspaces.add(project).id;
  id = (await core.dispatch("session.create", {
    workspace_id, provider:"codex", request_id:randomUUID(), prompt:"Keep src/unrelated.ts untouched",
    team:{orchestration:"dag",routing:"auto",confirmPlan:false,reviewPolicy:"auto",independentReview:true},
  })).session.session_id;
  const get = async () => (await core.dispatch("session.get", {id}, client)).session;
  const until = async check => {
    for (let i = 0; i < 300; i++) {
      const s = await get();
      if (s.team?.phase === "blocked") assert.fail(s.team.error);
      if (check(s)) return s;
      await wait(30);
    }
    assert.fail("timed out waiting for local runner");
  };
  const cmd = async body => core.dispatch("session.command", {
    id, revision:(await get()).revision, request_id:randomUUID(), ...body,
  }, client);
  const send = async (success = false, provider = "claude") => {
    fail = !success;
    await cmd({action:"send", provider, prompt:"continue"});
    const s = await until(s => s.status === (success ? "idle" : "failed"));
    if (s.workspace_id) await core.waitForSnapshots(s.workspace_id);
    return calls.at(-1);
  };
  await until(s => s.team?.phase === "ready");
  await cmd({action:"team",operation:"accept"});
  return {
    get, send, boot, cmd, workspace_id, calls, until,
    pause() { gate = Promise.withResolvers(); return gate.resolve; },
    allow(value) { allowed = value; },
    summary: async () => (await core.dispatch("session.handoff_summary",{id},client)).handoff,
    stored: () => JSON.parse(readFileSync(join(data,"sessions",id+".json"),"utf8")),
  };
}

test("failed handoff survives restart, reauthorizes on retry and consumes only on success", async t => {
  const f = await fixture(t);
  const check = prompt => {
    const summary = JSON.parse(prompt.split("Handoff summary:\n")[1].split("\n")[0]);
    assert.deepEqual(summary.changed_files, ["actual.ts"]);
    assert.deepEqual(summary.artifacts, ["src/unrelated.ts"]);
    assert.doesNotMatch(prompt, /private patch body/);
  };
  check(await f.send());
  assert.deepEqual(f.stored().pendingHandoff.items, [{path:"actual.ts",status:"A"}]);
  assert.doesNotMatch(JSON.stringify(await f.get()), /actual\.ts|private patch body|pendingHandoff/);
  await f.boot();
  assert.deepEqual((await f.summary()).changed_files, ["actual.ts"]);
  f.allow(false);
  assert.doesNotMatch(JSON.stringify(await f.summary()), /actual\.ts|private patch body/);
  assert.doesNotMatch(await f.send(), /changed_files|actual\.ts|private patch body/);
  f.allow(true);
  check(await f.send(true));
  assert.equal(f.stored().pendingHandoff, undefined);
  assert.deepEqual((await f.summary()).changed_files, []);
  assert.doesNotMatch(await f.send(true,"codex"), /actual\.ts|private patch body/);
});

test("switching out of a workspace and back invalidates pending changes", async t => {
  const f = await fixture(t);
  await f.send();
  await f.cmd({action:"workspace",workspace_id:null});
  assert.equal(f.stored().pendingHandoff, undefined);
  await f.cmd({action:"workspace",workspace_id:f.workspace_id});
  assert.doesNotMatch(await f.send(true), /changed_files|actual\.ts|private patch body/);
});

test("revocation after composing a handoff stops dispatch and leaves it retryable", async t => {
  const f = await fixture(t);
  f.allow("once");
  await f.send();
  assert.equal(f.calls.length, 0);
  assert.equal(f.stored().pendingHandoff.items[0].path, "actual.ts");
  f.allow(true);
  assert.match(await f.send(true), /actual\.ts/);
});

test("resuming the queue after a failed handoff uses the same project receipt", async t => {
  const f = await fixture(t);
  const release = f.pause();
  const failed = f.send();
  await f.until(s => s.status === "running");
  await f.cmd({action:"queue",operation:"add",prompt:"queued retry"});
  release();
  await failed;
  await f.boot();
  await f.cmd({action:"queue",operation:"resume"});
  await f.until(s => s.status === "failed" && !s.queued);
  assert.equal(f.calls.length, 2);
  assert.match(f.calls[1], /"changed_files":\["actual.ts"\]/);
  assert.match(f.calls[1], /queued retry/);
});
