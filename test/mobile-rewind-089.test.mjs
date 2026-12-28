import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { createCore } from "../dist/core.js";
import { MobileHost } from "../dist/phone/mobile.js";
import { ProjectAccess } from "../dist/project-access.js";
import { MobileClient } from "../web/remote.js";

test("paired phone refuses stale rewind tickets and preserves manual edits on session-only rewind", {timeout: 30000}, async t => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-mobile-rewind-")));
  const data = join(base, "data"), root = join(base, "project"), file = join(root, "report.txt");
  mkdirSync(root);
  execFileSync("git", ["init", "-q"], {cwd: root, windowsHide: true});
  let turns = 0;
  const core = createCore(data, async turn => {
    writeFileSync(file, "version " + ++turns);
    return {text: "reply " + turns, threadId: turn.threadId || randomUUID(), inputTokens: 1, outputTokens: 1};
  }, async () => [{id: "codex", available: true, status: "signed_in"}],
    async () => ({models: [], source: "none"}), undefined, undefined, {triggerScheduler: false});
  const workspace_id = core.workspaces.add(root).id;
  const access = new ProjectAccess();
  let registry = {devices: []}, grant, phone, completion;
  const host = new MobileHost({
    port: 0, addresses: () => [],
    store: {load: () => structuredClone(registry), save: next => { registry = structuredClone(next); }},
    checkRead: (device, key) => access.check(device, key, "project.list"),
    dispatch: (method, body, device) => core.dispatch(method, body, {
      clientId: "mobile:" + device,
      checkRead: key => access.check(device, key, "project.list"),
      canElevate: key => access.level(device, key) === "shell",
      projectLevel: key => ({level: access.level(device, key), remembered: false}),
    }),
  });
  t.after(async () => {
    phone?.stop();
    await host.close();
    await core.waitForSnapshots(workspace_id);
    core.stop();
    rmSync(base, {recursive: true, force: true, maxRetries: 5});
  });
  core.subscribe(event => {
    // Force a change after reply publication but before the Git worker seals
    // turn two. The client still waits for the encrypted completion event.
    if (event.replyCompleted && turns === 2) writeFileSync(file, "changed during capture");
    host.publish(event);
  });
  await core.scan();
  await host.start("lan");
  async function connect() {
    phone?.stop();
    phone = new MobileClient({
      opening: () => JSON.stringify(grant ? {host: grant} : {invite: host.issue().link}),
      save: encoded => { grant = JSON.parse(encoded); return true; },
    }, () => {}, url => new WebSocket(url, {origin: "http://127.0.0.1"}));
    phone.subscribe(event => { if (event.replyCompleted) completion.resolve(event); }, () => {});
    await phone.start();
    assert.equal(new URL(phone.connection.socket.url).hostname, "127.0.0.1");
  }
  await connect();
  access.set(grant.id, workspace_id, "edit");
  let id, revision;
  const command = (action, fields) => phone.rpc("session.command", {id, action, request_id: randomUUID(), ...fields});
  const detail = async () => (await phone.rpc("session.get", {id})).session;
  for (const prompt of ["first", "second", "third"]) {
    completion = Promise.withResolvers();
    if (id) await command("send", {revision, prompt});
    else {
      const created = await phone.rpc("session.create", {workspace_id, provider: "codex", request_id: randomUUID(), prompt});
      id = created.session.session_id;
    }
    const done = await completion.promise;
    assert.equal(done.id, id);
    revision = done.revision;
  }
  const before = await detail();
  const [first, second] = before.events.filter(event => event.kind === "assistant").map(event => event.sequence);
  const preview = to_sequence => command("rewind_preview", {to_sequence});
  const joint = (to_sequence, preview_token) => command("rewind", {
    revision, to_sequence, preview_token, rewind_mode: "session_and_files",
  });
  function checkIncomplete(result) {
    assert.equal(result.checkpoint_complete, false);
    assert.equal(result.safe_mode, "session_only_incomplete");
    assert.deepEqual(result.available_modes, ["fork_only", "session_only"]);
    assert.deepEqual(result.file_diffs, []);
    assert.deepEqual(result.manual_edits, []);
    assert.equal(result.preview_token, null);
    assert.equal(result.pending_recovery, null);
  }
  const incomplete = await preview(second);
  checkIncomplete(incomplete);
  assert.equal(incomplete.matched_turn_checkpoint.complete, false);
  assert.equal(incomplete.removed_turns, 1);

  const valid = await preview(first);
  assert.ok(valid.checkpoint_complete && valid.preview_token);
  assert.ok(valid.available_modes.includes("session_and_files"));
  assert.ok(valid.file_diffs.some(diff => diff.path === "report.txt"));

  // A change in the desktop's grant must also take effect on this already
  // connected phone. Readers may inspect the diff but never get an apply token.
  access.set(grant.id, workspace_id, "read");
  const readOnly = await preview(first);
  assert.equal(readOnly.preview_token, null);
  assert.deepEqual(readOnly.available_modes, ["fork_only","session_only"]);
  assert.deepEqual(readOnly.file_diffs, valid.file_diffs);
  await assert.rejects(joint(first, valid.preview_token), /编辑权限/);
  await assert.rejects(command("rewind_recover",{}), /编辑权限/);
  access.set(grant.id, workspace_id, "none");
  await assert.rejects(preview(first), /浏览权限/);
  await assert.rejects(joint(first, valid.preview_token), /浏览权限/);
  assert.equal(readFileSync(file, "utf8"), "version 3");
  assert.deepEqual(await detail(), before);
  access.set(grant.id, workspace_id, "edit");
  await assert.rejects(joint(second, valid.preview_token), /检查点缺失或不完整/);
  assert.equal(readFileSync(file, "utf8"), "version 3");
  writeFileSync(file, "manual edit");
  await connect();
  await assert.rejects(joint(first, valid.preview_token), /重新预览/);
  const fresh = await preview(first);
  assert.ok(fresh.preview_token && fresh.preview_token !== valid.preview_token);
  assert.deepEqual(fresh.manual_edits, ["report.txt"]);

  // Simulate a legacy checkpoint with no turn binding. The file bytes,
  // checkpoint ID, requested sequence and session revision all still match.
  const path = join(data, "turn-checkpoints", id, fresh.to_sequence + ".json");
  const checkpoint = JSON.parse(readFileSync(path, "utf8"));
  assert.ok(checkpoint.turn_id);
  delete checkpoint.turn_id;
  writeFileSync(path, JSON.stringify(checkpoint));
  const stale = await preview(first);
  checkIncomplete(stale);
  assert.equal(stale.matched_turn_checkpoint, null);
  assert.match(stale.degrade_reason, /轮次/);
  await assert.rejects(joint(first, fresh.preview_token), /检查点缺失或不完整/);
  assert.deepEqual(await detail(), before);
  assert.equal(readFileSync(file, "utf8"), "manual edit");

  const request = {revision, to_sequence: second, rewind_mode: "session_only", request_id: randomUUID()};
  const reset = await command("rewind", request);
  assert.equal(reset.files_restored, undefined);
  assert.equal(reset.session.revision, revision + 1);
  assert.equal(reset.session.turns, 2);
  assert.equal(reset.session.native_bound, false);
  assert.deepEqual(reset.session.events.filter(e => e.kind === "assistant").map(e => e.text), ["reply 1", "reply 2"]);
  await connect();
  assert.deepEqual((await command("rewind", request)).session, reset.session);
  assert.equal(readFileSync(file, "utf8"), "manual edit");
  assert.equal(turns, 3);
});
