import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createCore } from "../dist/core.js";

// Exercise the host dispatch boundary with injected transport identities. No
// native dialogs, installed agents, real projects or network calls are needed.
async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "ade-consent-"));
  const turns = [];
  let core;
  async function restart() {
    core?.stop();
    core = createCore(join(root, "store"), async turn => {
      const { provider, workspaceId, allowElevated, mode, threadId } = turn;
      turns.push({ provider, workspaceId, allowElevated, mode, threadId });
      return { text:"ok", threadId:randomUUID(), inputTokens:1, outputTokens:1 };
    }, async () => ["codex", "claude", "gemini"].map(id => ({id, available:true, status:"signed_in"})),
    async () => ({ source:"none", models:[] }));
    await core.scan();
  }
  t.after(() => {
    core?.stop();
    rmSync(root, { recursive:true, force:true });
  });
  await restart();
  const [project, other] = ["one","two"].map(name => {
    const path = join(root,name);
    mkdirSync(path);
    return core.workspaces.add(path).id;
  });
  const dispatch = (...args) => core.dispatch(...args);
  const scope = {provider:"codex", workspace_id:project};
  const menu = (access, patch) => dispatch("harness.options", {...scope, ...patch}, access);
  const create = (access, patch) => dispatch("session.create", {
    ...scope, mode:"full", prompt:"Check this", request_id:randomUUID(), ...patch,
  }, access);
  const send = (access, session, patch) => dispatch("session.command", {
    id:session.session_id, action:"send", revision:session.revision, mode:"full",
    prompt:"Continue", request_id:randomUUID(), ...patch,
  }, access);
  const read = async session => {
    await tick();
    return (await dispatch("session.get", {id:session.session_id})).session;
  };
  return { dispatch, create, send, read, menu, restart, turns, project, other, scope, get trust() { return core.trust; } };
}

function client(clientId, answer = false) {
  const confirmations = [];
  return {
    clientId, confirmations, canElevate: () => true,
    confirmFull: async (workspace, provider) => {
      confirmations.push({workspace, provider});
      return answer;
    }
  };
}

test("remembered consent survives a host restart without reusing a privileged session thread", async t => {
  const f = await fixture(t);
  const desktop = client("desktop","remember");
  const before = await f.menu(desktop);
  assert.equal(before.can_remember_full,true);
  assert.equal(before.remembered_full,false);
  const { session } = await f.create(desktop);
  const first = await f.read(session);
  assert.equal(first.mode,"default");
  assert.deepEqual(desktop.confirmations,[{workspace:f.project,provider:"codex"}]);
  assert.equal((await f.menu(desktop)).remembered_full,true);
  await f.restart();
  const resumed = client("desktop");
  assert.equal((await f.menu(resumed)).remembered_full,true);
  await f.send(resumed,first);
  const second = await f.read(session);
  await f.send(resumed,second,{ mode:"read-only" });
  await f.read(session);
  const fresh = await f.create(resumed);
  await f.read(fresh.session);
  assert.deepEqual(resumed.confirmations,[]);
  assert.deepEqual(f.turns.map(turn => [turn.mode,turn.allowElevated,turn.threadId]), [
    ["full",true,null], ["full",true,null], ["read-only",false,null], ["full",true,null],
  ]);
  assert.doesNotMatch(JSON.stringify([first,second,await f.dispatch("overview")]), /remembered_full|remember_full|clientId/);
});

test("request fields cannot spoof another device, project, provider or the actual session scope", async t => {
  const f = await fixture(t);
  const desktop = client("desktop","remember");
  const { session } = await f.create(desktop);
  await f.read(session);
  const forged = { clientId:"desktop", confirm_full:true, remember_full:true, remembered_full:true, allowElevated:true };
  const phone = client("mobile:one");
  const again = client("desktop");
  for (const [access,patch] of [
    [phone,{}], [again,{workspace_id:f.other}], [again,{provider:"claude"}],
    [{...again,canElevate:()=>false},{}], [{...again,confirmFull:undefined},{}], [undefined,{}],
  ]) {
    const body = {...forged,...patch};
    assert.ok(!(await f.menu(access,body)).remembered_full);
    await assert.rejects(f.create(access,body),{status:403});
  }
  const other = await f.create(again,{workspace_id:f.other,mode:"default"});
  const current = await f.read(other.session);
  await assert.rejects(f.send(again,current,{...forged,workspace_id:f.project}),{status:403});
  assert.deepEqual(again.confirmations.at(-1),{workspace:f.other,provider:"codex"});
  assert.equal(f.turns.length,2);
  await assert.rejects(f.dispatch("harness.forgetFull",{...f.scope,...forged}),{status:403});
  await f.dispatch("harness.forgetFull",{...f.scope,...forged},phone);
  assert.equal((await f.menu(again)).remembered_full,true);
  await f.dispatch("harness.forgetFull",f.scope,again);
  await f.restart();
  assert.equal((await f.menu(again)).remembered_full,false);
  await assert.rejects(f.create(again),{status:403});
});

test("one-time approvals, failed sends and revoked pending requests do not commit remembered consent", async t => {
  const f = await fixture(t);
  const once = client("desktop",true);
  const { session } = await f.create(once,{remember_full:true});
  const current = await f.read(session);
  assert.equal((await f.menu(once)).remembered_full,false);
  const desktop = client("desktop","remember");
  await assert.rejects(f.create(desktop,{prompt:""}),{status:400});
  await assert.rejects(f.send(desktop,current,{revision:current.revision - 1}),{status:409});
  assert.equal((await f.menu(desktop)).remembered_full,false);
  const asked = Promise.withResolvers(), decision = Promise.withResolvers();
  let allowed = true;
  const phone = {
    clientId:"mobile:one", canElevate:()=>allowed,
    confirmFull:() => { asked.resolve(); return decision.promise; }
  };
  const pending = f.send(phone,current);
  await asked.promise;
  allowed = false;
  decision.resolve("remember");
  await assert.rejects(pending,{status:403});
  allowed = true;
  assert.equal((await f.menu(phone)).remembered_full,false);
  assert.equal(f.turns.length,1);
  await f.send(desktop,current);
  await f.read(session);
  assert.equal((await f.menu(desktop)).remembered_full,true);
  assert.equal((await f.menu(phone)).remembered_full,false);
});

test("replaying a request after revocation cannot recreate persistent consent", async t => {
  const f = await fixture(t);
  const host = client("desktop", "remember");
  const request = {request_id:randomUUID()};
  const created = await f.create(host,request);
  await f.read(created.session);
  await f.dispatch("harness.forgetFull",f.scope,host);
  await f.create(host,request);
  assert.equal((await f.menu(host)).remembered_full,false);
  assert.equal(f.turns.length,1);
});

test("a remembered project grant cannot elevate team roles, chat-only turns or unsupported agents", async t => {
  const f = await fixture(t);
  const desktop = client("desktop","remember");
  const { session } = await f.create(desktop);
  const current = await f.read(session);
  const team = { writer:{provider:"codex"}, reviewer:{provider:"claude"} };
  await assert.rejects(f.create(desktop,{team}),{status:403});
  await assert.rejects(f.send(desktop,current,{action:"team",operation:"start",team}),{status:403});
  await assert.rejects(f.create(desktop,{workspace_id:undefined}),{status:403});
  for (const patch of [{workspace_id:undefined}, {provider:"gemini"}]) {
    const options = await f.menu(desktop,patch);
    assert.ok(!options.can_remember_full && !options.remembered_full);
    assert.ok(!options.modes.some(mode => mode.elevated));
  }
  assert.equal(f.turns.length,1);
  assert.equal(desktop.confirmations.length,1);
});

test("mobile terminal downgrades, unpairing and workspace removal revoke only affected grants", async t => {
  const f = await fixture(t);
  const phone = client("mobile:one","remember"), second = client("mobile:two","remember");
  const other = {workspace_id:f.other};
  for (const [access,patch] of [[phone,{}],[phone,other],[second,{}],[second,other]]) {
    const {session} = await f.create(access,patch);
    await f.read(session);
  }
  const offline = await f.menu({...phone,canElevate:()=>false});
  assert.ok(!offline.remembered_full && !offline.modes.some(m => m.elevated));
  f.trust.revokeClient(phone.clientId,f.project);
  assert.equal((await f.menu(phone)).remembered_full,false);
  assert.equal((await f.menu(phone,other)).remembered_full,true);
  assert.equal((await f.menu(second)).remembered_full,true);
  f.trust.revokeClient(phone.clientId);
  f.trust.revokeWorkspace(f.project);
  await f.restart();
  assert.equal((await f.menu(phone,other)).remembered_full,false);
  assert.equal((await f.menu(second)).remembered_full,false);
  assert.equal((await f.menu(second,other)).remembered_full,true);
});

test("queued prompts preserve remembered Full access safely, never carry one-time grants, and strip elevation on revoke or untrusted edit", async t => {
  const root = mkdtempSync(join(tmpdir(), "ade-queue-elev-"));
  const active = [];
  const turns = [];
  let core;
  async function startCore() {
    core?.stop();
    core = createCore(
      join(root, "store"),
      (turn) => new Promise((resolve, reject) => {
        turns.push({
          provider: turn.provider,
          workspaceId: turn.workspaceId,
          mode: turn.mode,
          allowElevated: turn.allowElevated,
          threadId: turn.threadId,
          prompt: turn.prompt,
        });
        active.push({ resolve: () => resolve({ text: "ok", threadId: randomUUID(), inputTokens: 1, outputTokens: 1 }), reject });
      }),
      async () => [{ id: "codex", available: true, status: "signed_in" }, { id: "antigravity", available: true, status: "signed_in" }],
      async () => ({ source: "none", models: [] })
    );
    await core.scan();
  }
  t.after(() => {
    core?.stop();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await startCore();
  const projectPath = join(root, "proj");
  mkdirSync(projectPath);
  const project = core.workspaces.add(projectPath).id;
  const desktop = client("desktop", "remember");
  const onceDesktop = client("desktop", true);
  const untrustedPhone = client("mobile:peer", false);

  const qCmd = (access, session, operation, extra = {}) => core.dispatch("session.command", {
    id: session.session_id,
    action: "queue",
    operation,
    revision: session.revision,
    request_id: randomUUID(),
    ...extra,
  }, access);

  // 1) One-time Full access (not remembered) must NEVER elevate queued prompts
  const oneTime = (await core.dispatch("session.create", {
    provider: "antigravity", workspace_id: project, mode: "full", prompt: "turn-once", request_id: randomUUID(),
  }, onceDesktop)).session;
  assert.equal(turns.length, 1);
  assert.equal(turns[0].mode, "full");
  assert.equal(turns[0].allowElevated, true);
  await qCmd(onceDesktop, oneTime, "add", { prompt: "queued-after-once" });
  active.shift().resolve();
  await tick();
  assert.equal(turns.length, 2);
  assert.equal(turns[1].mode, "default");
  assert.equal(turns[1].allowElevated, false);
  active.shift().resolve();
  await tick();

  // 2) Remembered Full access preserves Full access (single-turn isolated) on auto-drain,
  //    but strips elevation if edited by an untrusted peer OR if trust is revoked before drain.
  const remembered = (await core.dispatch("session.create", {
    provider: "antigravity", workspace_id: project, mode: "full", prompt: "turn-rem-1", request_id: randomUUID(),
  }, desktop)).session;
  assert.equal(turns[2].mode, "full");
  assert.equal(turns[2].allowElevated, true);
  const q1 = (await qCmd(desktop, remembered, "add", { prompt: "queued-rem-ok" })).session;
  const q2 = (await qCmd(desktop, q1, "add", { prompt: "queued-edited-by-untrusted" })).session;
  const q3 = (await qCmd(desktop, q2, "add", { prompt: "queued-revoked-later" })).session;
  const q2Id = q2.queue[1].id;
  // Untrusted peer edits q2 -> must drop q2's elevated flag
  await qCmd(untrustedPhone, q3, "edit", { item: q2Id, prompt: "peer-modified" });

  // Finish turn-rem-1 -> q1 auto-drains with remembered Full access (and isolated threadId: null)
  active.shift().resolve();
  await tick();
  assert.equal(turns.length, 4);
  assert.equal(turns[3].mode, "full");
  assert.equal(turns[3].allowElevated, true);
  assert.equal(turns[3].threadId, null);

  // Finish q1 -> q2 (edited by untrusted peer) must downgrade to default
  active.shift().resolve();
  await tick();
  assert.equal(turns.length, 5);
  assert.equal(turns[4].mode, "default");
  assert.equal(turns[4].allowElevated, false);

  // Revoke desktop's remembered trust before q2 finishes -> q3 must also downgrade to default
  await core.dispatch("harness.forgetFull", { provider: "antigravity", workspace_id: project }, desktop);
  active.shift().resolve();
  await tick();
  assert.equal(turns.length, 6);
  assert.equal(turns[5].mode, "default");
  assert.equal(turns[5].allowElevated, false);
  active.shift().resolve();
  await tick();

  // 3) Paused queue after error: resume preserves remembered Full access when same trusted client resumes,
  //    and restart clears in-memory queued elevation cleanly.
  const remembered2 = (await core.dispatch("session.create", {
    provider: "antigravity", workspace_id: project, mode: "full", prompt: "turn-fail", request_id: randomUUID(),
  }, desktop)).session;
  const qPause = (await qCmd(desktop, remembered2, "add", { prompt: "queued-resume-ok" })).session;
  const qRestart = (await qCmd(desktop, qPause, "add", { prompt: "queued-after-restart" })).session;
  active.shift().reject(new Error("boom"));
  await tick();
  const paused = (await core.dispatch("session.get", { id: remembered2.session_id }, desktop)).session;
  assert.equal(paused.queue_paused, true);
  await qCmd(desktop, paused, "resume");
  assert.equal(turns.length, 8);
  assert.equal(turns[7].mode, "full");
  assert.equal(turns[7].allowElevated, true);
  assert.equal(turns[7].threadId, null);

  // Restart host while qRestart is still queued -> queuedElevated is in-memory only, so post-restart resume uses default
  await startCore();
  const afterRestart = (await core.dispatch("session.get", { id: qRestart.session_id }, desktop)).session;
  assert.equal(afterRestart.queue_paused, true);
  assert.doesNotMatch(JSON.stringify(afterRestart), /allowElevated|remembered_full|clientId/);
  await qCmd(desktop, afterRestart, "resume");
  assert.equal(turns.length, 9);
  assert.equal(turns[8].mode, "default");
  assert.equal(turns[8].allowElevated, false);
  active.shift().resolve();
  await tick();
});
