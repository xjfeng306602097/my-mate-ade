import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createCore } from "../dist/core.js";

// No installed agents or real projects. The runner records only the final,
// trusted turn fields that would cross the native execution boundary.
async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "ade-turn-access-"));
  const turns = [];
  const core = createCore(join(dir, "data"), async turn => {
    const { provider, mode, workspaceId, workspacePath, threadId, allowElevated } = turn;
    turns.push({ provider, mode, workspaceId, workspacePath, threadId, allowElevated });
    const native = allowElevated ? "ELEVATED_ONLY" : threadId || randomUUID();
    turn.onEvent({ kind: "thread", text: native });
    return { threadId: native, text: "ok", inputTokens: 1, outputTokens: 1 };
  }, async () => ["codex", "claude", "gemini", "antigravity"].map(id => ({
    id, available: true, status: "signed_in",
  })), async () => ({ source: "none", models: [] }));
  t.after(() => {
    core.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  await core.scan();
  function add(name) {
    const path = join(dir, name);
    mkdirSync(path);
    return core.workspaces.add(path);
  }
  const project = add("project"), other = add("other");
  const create = patch => ({
    provider: "codex", workspace_id: project.id, request_id: randomUUID(), prompt: "Inspect project", ...patch,
  });
  const read = async id => {
    await tick();
    return (await core.dispatch("session.get", { id })).session;
  };
  const stored = id => readFileSync(join(dir, "data", "sessions", id + ".json"), "utf8");
  return { core, project, other, turns, create, read, stored };
}

function send(session, patch = {}) {
  return { id: session.session_id, action: "send", revision: session.revision, prompt: "Continue",
    request_id: randomUUID(), ...patch };
}

test("project mode menus reflect the source, the device grant and the mode actually sent next turn", async t => {
  const { core, project, create, read, turns } = await fixture(t);
  const menu = async (provider, grant) => (await core.dispatch("harness.options",
    {provider,workspace_id:project.id},{canElevate:()=>grant})).modes;
  for (const provider of ["antigravity","claude"]) {
    const modes = await menu(provider,true);
    assert.deepEqual(modes.map(row=>row.name),["Default","Accept edits","Auto","Plan","Full access"]);
    assert.deepEqual(await menu(provider,false),modes.slice(0,-1));
    const id = (await core.dispatch("session.create",create({provider,mode:modes[0].id}))).session.session_id;
    let session = await read(id);
    for (const { id:mode } of [...modes.slice(1,-1),modes[0]]) {
      await core.dispatch("session.command",send(session,{mode}));
      session = await read(id);
      assert.equal(session.mode,mode);
      assert.equal(session.events.findLast(e=>e.kind==="user").mode,mode);
      assert.equal(turns.at(-1).mode,mode);
      assert.equal(turns.at(-1).allowElevated,false);
    }
  }
  await assert.rejects(core.dispatch("session.create",create({provider:"codex",mode:"accept-edits"})),{status:400});
  await assert.rejects(core.dispatch("session.create",create({provider:"antigravity",mode:"auto",workspace_id:undefined})),{status:400});
});

test("only host-side project grants expose a full mode, and forged request fields never authorize a turn", async t => {
  const { core, project, other, create, turns } = await fixture(t);
  let confirmations = 0;
  const grant = {
    canElevate: key => key === project.id,
    confirmFull: async () => { confirmations++; return true; },
  };
  const forged = create({ mode: "full", confirm_full: true, allowElevated: true,
    access: { canElevate: true, confirmFull: true }, workspacePath: other.path });
  const allows = async (body, access) =>
    (await core.dispatch("harness.options", body, access)).modes.some(item => item.id === "full");
  assert.equal(await allows(forged), false);
  assert.equal(await allows(forged, grant), true);
  assert.equal(await allows({ ...forged, workspace_id: other.id }, grant), false);
  assert.equal(await allows({ ...forged, workspace_id: undefined }, grant), false);
  assert.equal(await allows({ ...forged, provider: "gemini" }, grant), false);
  assert.equal(await allows({ ...forged, provider: "antigravity" }, grant), true);
  for (const [body, access] of [
    [forged, undefined],
    [forged, { canElevate: grant.canElevate }],
    [forged, { confirmFull: grant.confirmFull }],
    [{ ...forged, workspace_id: undefined }, grant],
    [{ ...forged, workspace_id: other.id }, grant],
    [forged, { ...grant, confirmFull: async () => false }],
  ]) await assert.rejects(core.dispatch("session.create", body, access), { status: 403 });
  assert.equal(confirmations, 0);
  assert.deepEqual(turns, []);
  assert.deepEqual((await core.dispatch("overview")).sessions, []);
});

test("revoking a shell grant or removing the project while confirmation is pending cancels creation", async t => {
  for (const remove of [false, true]) {
    const { core, project, turns, create } = await fixture(t);
    let granted = true;
    const asked = Promise.withResolvers(), answer = Promise.withResolvers();
    const pending = core.dispatch("session.create", create({ provider: "claude", mode: "full" }), {
      canElevate: key => granted && key === project.id,
      confirmFull: (key, provider) => { asked.resolve({ key, provider }); return answer.promise; },
    });
    assert.deepEqual(await asked.promise, { key: project.id, provider: "claude" });
    if (remove) core.workspaces.remove(project.id);
    else granted = false;
    answer.resolve(true);
    await assert.rejects(pending, { status: remove ? 404 : 403 });
    assert.deepEqual(turns, []);
    assert.deepEqual((await core.dispatch("overview")).sessions, []);
  }
});

test("a send uses the registered session scope, then rechecks permission and revision after approval", async t => {
  const { core, project, other, turns, create, read } = await fixture(t);
  const { session } = await core.dispatch("session.create", create());
  const current = await read(session.session_id);
  const elevated = send(current, { mode: "full", workspace_id: other.id, confirm_full: true });
  await assert.rejects(core.dispatch("session.command", elevated, {
    canElevate: key => key === other.id, confirmFull: async () => true,
  }), { status: 403 });
  for (const switchProject of [false, true]) {
    let allowed = true;
    const asked = Promise.withResolvers(), answer = Promise.withResolvers();
    const pending = core.dispatch("session.command", elevated, {
      canElevate: key => allowed && key === project.id,
      confirmFull: key => { asked.resolve(key); return answer.promise; },
    });
    assert.equal(await asked.promise, project.id);
    if (switchProject) await core.dispatch("session.command", send(current, {
      action: "workspace", workspace_id: other.id,
    }));
    else allowed = false;
    answer.resolve(true);
    await assert.rejects(pending, { status: switchProject ? 409 : 403 });
  }
  assert.equal(turns.length, 1);
  assert.equal((await read(session.session_id)).workspace_id, other.id);
});

test("full access is a single confirmed turn and its private native thread cannot reach reviews or follow-ups", async t => {
  const { core, project, turns, create, read, stored } = await fixture(t);
  const updates = [];
  core.subscribe(msg => updates.push(msg));
  const { session } = await core.dispatch("session.create", create());
  const id = session.session_id;
  const before = await read(id);
  assert.equal(before.native_bound, true);
  const elevated = send(before, { mode: "full", confirm_full: true });
  const approvals = [];
  await core.dispatch("session.command", elevated, {
    canElevate: key => key === project.id,
    confirmFull: async (key, provider) => { approvals.push([key, provider]); return true; },
  });
  const done = await read(id);
  assert.deepEqual(approvals, [[project.id, "codex"]]);
  assert.deepEqual(turns[1], {
    provider: "codex", mode: "full", workspaceId: project.id, workspacePath: project.path,
    allowElevated: true, threadId: null,
  });
  assert.equal(done.mode, "default");
  assert.equal(done.native_bound, false);
  assert.equal(done.events.findLast(entry => entry.kind === "user").mode, "full");
  await assert.rejects(core.dispatch("session.command", send(done, {
    mode: "full", confirm_full: true, allowElevated: true,
  })), { status: 403 });
  await core.dispatch("session.command", send(done, { action: "review", mode: "full" }));
  const reviewed = await read(id);
  await core.dispatch("session.command", send(reviewed));
  const final = await read(id);
  assert.equal(turns.length, 4);
  assert.equal(turns[2].workspacePath, undefined);
  assert.equal(turns[3].workspacePath, project.path);
  for (const next of turns.slice(2)) {
    assert.equal(next.mode, "default");
    assert.equal(next.allowElevated, false);
    assert.equal(next.threadId, null);
  }
  const projections = [stored(id), updates, done, final, await core.dispatch("overview")];
  assert.doesNotMatch(JSON.stringify(projections), /ELEVATED_ONLY|allowElevated|confirm_full|canElevate/);
});
