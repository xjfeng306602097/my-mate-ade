import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createCore } from "../dist/core.js";

test("deleting an archived session erases its content without affecting other sessions, projects or workflows", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ade-delete-")));
  const store = join(root, "store");
  const plan = JSON.stringify({
    nodes: [{ id: "read", name: "Read", agent: "codex", instruction: "Check text", depends_on: [] }],
  });
  const calls = [];
  const run = async ({ model }) => {
    const threadId = randomUUID();
    calls.push(threadId);
    return {
      threadId,
      text: model === "planner" ? plan : "sensitive reply",
      inputTokens: 1,
      outputTokens: 2,
    };
  };
  const start = () => createCore(store, run, async () => [{ id: "codex", available: true }]);
  let core = start();
  t.after(() => {
    core.stop();
    rmSync(root, { recursive: true, force: true });
  });
  await core.scan();
  const ws = core.workspaces.add(root, "keep-project");
  const keep = join(ws.path, "keep.txt");
  writeFileSync(keep, "unchanged");
  const project = { provider: "codex", workspace_id: ws.id };
  const create = { ...project, prompt: "private question", model: "sample-model", request_id: randomUUID() };
  const { session: first } = await core.dispatch("session.create", create);
  const { session: second } = await core.dispatch("session.create", {
    ...project,
    prompt: "other",
    request_id: randomUUID(),
  });
  const { workflow } = await core.dispatch("workflow.create", {
    ...project,
    goal: "Independent plan",
    model: "planner",
    request_id: randomUUID(),
  });
  await tick();
  const id = first.session_id;
  const get = () => core.dispatch("session.get", { id });
  const other = () => core.dispatch("session.get", { id: second.session_id });
  const dag = () => core.dispatch("workflow.get", { id: workflow.id });
  const before = await other();
  const original = await dag();
  assert.equal(original.workflow.status, "review_ready");
  const { session: current } = await get();
  const command = (body) => core.dispatch("session.command", { id, ...body });
  const archive = { action: "archive", revision: current.revision, request_id: randomUUID() };
  const { session: archived } = await command(archive);
  assert.ok(archived.actions.includes("delete"));

  const remove = { action: "delete", request_id: randomUUID(), revision: archived.revision };
  await assert.rejects(command({ ...remove, revision: current.revision }), { status: 409 });
  await assert.rejects(command({ ...remove, request_id: archive.request_id }), { status: 409 });
  assert.deepEqual((await get()).session, archived);
  const updates = [];
  core.subscribe((message) => updates.push(message));
  const result = { deleted: true, id };
  assert.deepEqual(await command(remove), result);
  assert.deepEqual(await command(remove), result);
  assert.deepEqual(updates, [{ id, revision: archived.revision + 1, done: true, deleted: true }]);
  await assert.rejects(get(), { status: 404 });
  const marker = JSON.parse(readFileSync(join(store, "sessions", id + ".json"), "utf8"));
  assert.deepEqual(Object.keys(marker).sort(), ["deleted", "version"]);
  assert.match(marker.deleted, /^[0-9a-f]{64}$/);

  core.stop();
  core = start();
  await core.scan();
  assert.deepEqual(await command(remove), result);
  await assert.rejects(command({ ...remove, request_id: randomUUID() }), { status: 404 });
  await assert.rejects(core.dispatch("session.create", create), { status: 409 });
  await assert.rejects(get(), { status: 404 });
  assert.deepEqual(
    (await core.dispatch("overview")).sessions.map((s) => s.session_id),
    [second.session_id]
  );
  assert.deepEqual(await other(), before);
  assert.deepEqual(await dag(), original);
  assert.equal(core.workspaces.resolve(ws.id), ws.path);
  assert.equal(readFileSync(keep, "utf8"), "unchanged");
  assert.equal(calls.length, 3);
});
