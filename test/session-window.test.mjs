import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync,
  unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { Sessions } from "../dist/agents/index.js";
import { createCore } from "../dist/core.js";

const first = { request_id: "first", prompt: "first", provider: "codex" };
const answer = async () => ({ threadId: "fixture", text: "reply", inputTokens: 4, outputTokens: 3 });
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "ade-window-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("unchanged sessions reuse only summaries, revalidate disk state and recover an interrupted replacement", async t => {
  const dir = setup(t);
  const sessions = new Sessions(dir, answer);
  const id = sessions.create(first).session.session_id;
  await tick();
  const file = join(dir, "sessions", id + ".json");
  const record = JSON.parse(readFileSync(file, "utf8"));
  const { revision } = record;
  sessions.list().items[0].title = "client mutation";
  const parse = t.mock.method(JSON, "parse");
  const clone = t.mock.method(globalThis, "structuredClone");
  const item = sessions.list().items[0];
  assert.equal(item.title, "first");
  assert.equal("events" in item, false);
  assert.deepEqual(sessions.get(id, { if_revision: revision }), { unchanged: true });
  assert.equal(parse.mock.callCount(), 0);
  assert.equal(clone.mock.callCount(), 0);
  const cold = new Sessions(dir, answer);
  assert.deepEqual(cold.get(id, { if_revision: revision }), { unchanged: true });
  assert.equal(parse.mock.callCount(), 1);
  assert.equal(clone.mock.callCount(), 0);
  parse.mock.restore();
  clone.mock.restore();

  // Same number of bytes, same mtime. Atomic replacement must invalidate the summary.
  const old = statSync(file);
  record.title = "other";
  writeFileSync(file + ".new", JSON.stringify(record));
  utimesSync(file + ".new", old.atime, old.mtime);
  renameSync(file + ".new", file);
  assert.equal(sessions.list().items[0].title, "other");
  record.status = "running";
  record.events.find(e => e.lifecycle).lifecycle.status = "running";
  writeFileSync(file, JSON.stringify(record));
  const recovered = sessions.get(id, { if_revision: revision }).session;
  assert.equal(recovered.status, "interrupted");
  assert.equal(recovered.revision, revision + 1);
  assert.equal(recovered.events.at(-1).session_action, "restart");
  assert.equal(sessions.list().items[0].revision, revision + 1);
  assert.deepEqual(sessions.get(id, { if_revision: revision + 1 }), { unchanged: true });
  unlinkSync(file);
  assert.deepEqual(sessions.list(), { items: [] });
  assert.throws(() => sessions.get(id, { if_revision: revision + 1 }), { status: 404 });

  writeFileSync(file, JSON.stringify({ version: 1, deleted: "tombstone" }));
  assert.deepEqual(sessions.list(), { items: [] });
  writeFileSync(file, JSON.stringify({ ...record, status: "idle" }));
  assert.equal(sessions.list().items[0].title, "other");
  unlinkSync(file);
  const target = join(dir, "target");
  mkdirSync(target);
  symlinkSync(target, file, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => sessions.list(), { status: 404 });
  assert.throws(() => sessions.get(id, { if_revision: revision }), { status: 404 });
});

test("backward windows exactly reconstruct modern and legacy events, keeping reviews attached", async t => {
  const dir = setup(t);
  const sessions = new Sessions(dir, answer);
  const id = sessions.create(first).session.session_id;
  await tick();
  const get = query => sessions.get(id, query).session;
  for (const [i, action] of ["send", "review", "send", "send", "review"].entries()) {
    sessions.command(id, { action, request_id: String(i), revision: get().revision, prompt: "number " + i });
    await tick();
  }
  function checkPages(legacy) {
    const full = get();
    const tail = get({ tail_turns: 1 });
    assert.ok(!("event_offset" in full));
    assert.deepEqual(get({ tail_turns: 50 }), full);
    assert.equal(tail.events[0].kind, "user");
    assert.equal(tail.events[0].sequence, tail.event_offset + 1);
    assert.ok(tail.events.some(e => e.review));
    assert.equal(tail.turns, 4);
    const life = tail.events.find(e => e.lifecycle).lifecycle;
    assert.equal(life.turn, 4);
    assert.equal(!!life.legacy, legacy);
    const previous = before_sequence => get({ tail_turns: 2, before_sequence, if_revision: full.revision });
    const middle = previous(tail.events[0].sequence);
    const head = previous(middle.events[0].sequence);
    assert.equal(head.event_offset, 0);
    assert.deepEqual([...head.events, ...middle.events, ...tail.events], full.events);
    assert.deepEqual(previous(1).events, []);
    for (const tail_turns of [0, 51, -1, 1.5, null, "1"])
      assert.throws(() => get({ tail_turns, if_revision: full.revision }), { status: 400 });
    for (const before_sequence of [0, -1, 2, 1.5, 50000, "1", null])
      assert.throws(() => get({ tail_turns: 1, before_sequence }), { status: 400 });
    assert.throws(() => get({ before_sequence: 1 }), { status: 400 });
  }
  checkPages(false);
  const file = join(dir, "sessions", id + ".json");
  const raw = JSON.parse(readFileSync(file, "utf8"));
  for (const e of raw.events) delete e.lifecycle;
  writeFileSync(file, JSON.stringify(raw));
  checkPages(true);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).events.some(e => e.lifecycle), false);
});

test("command windows do not change retries, active streams, review inputs, or per-device access", async t => {
  const dir = setup(t);
  const project = join(dir, "project");
  mkdirSync(project);
  const pending = Promise.withResolvers();
  const calls = [];
  const core = createCore(join(dir, "store"), async input => {
    calls.push(input);
    input.onEvent({ kind: "text", text: "partial" });
    if (input.workspaceId) input.onEvent({ kind: "activity", toolCall: 1, text: "",
      tool: { kind: "read", status: "completed", targets: ["project-only.ts"] } });
    if (calls.length > 1) await pending.promise;
    return answer();
  }, async () => [{ id: "codex", available: true, status: "signed_in" }]);
  t.after(() => { pending.resolve(); core.stop(); });
  await core.scan();
  const workspace_id = core.workspaces.add(project, "project").id;
  const { session } = await core.dispatch("session.create", { ...first, workspace_id });
  const id = session.session_id;
  const get = async (query = {}, access = {}) => (await core.dispatch("session.get", { id, ...query }, access)).session;
  const denied = { checkRead() { throw Error("not granted"); } };
  await tick();
  const send = { id, action: "send", request_id: "second", prompt: "second", revision: (await get()).revision };
  await assert.rejects(core.dispatch("session.command", { ...send, tail_turns: 51 }), { status: 400 });
  const live = (await core.dispatch("session.command", { ...send, tail_turns: 1 }, denied)).session;
  assert.equal(live.status, "running");
  assert.equal((await core.dispatch("overview")).sessions[0].status, "running");
  assert.ok(live.event_offset > 0);
  assert.doesNotMatch(JSON.stringify(live), /project-only|tool_workspace/);
  assert.ok(live.events.some(e => e.incomplete));
  assert.deepEqual(await get({ tail_turns: 1, if_revision: live.revision }, denied), live);
  const allowed = await get({ tail_turns: 1 }, { checkRead: key => assert.equal(key, workspace_id) });
  const tool = allowed.events.find(e => e.tool);
  assert.deepEqual(tool.tool.targets, ["project-only.ts"]);
  assert.equal(tool.reply_sequence, allowed.events.find(e => e.incomplete).sequence);
  assert.ok(!("tool_workspace" in tool));
  const retry = (await core.dispatch("session.command", send)).session;
  assert.equal(retry.events.filter(e => e.kind === "user").length, 2);
  assert.equal(calls.length, 2);
  pending.resolve();
  await tick();
  const full = await get();
  assert.equal(full.status, "idle");
  assert.equal((await core.dispatch("overview")).sessions[0].status, "idle");
  assert.equal(full.events.filter(e => e.kind === "user").length, 2);
  const reviewed = (await core.dispatch("session.command", {
    id, action: "review", revision: full.revision, request_id: "review", tail_turns: 1,
  })).session;
  assert.ok(reviewed.event_offset > 0);
  assert.match(calls.at(-1).prompt, /first.*second/);
  await tick();
  const page = await get({ tail_turns: 1 });
  assert.ok(page.events.some(e => e.review));
  assert.ok(!("event_offset" in await get()));
});
