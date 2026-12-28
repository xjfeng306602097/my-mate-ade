import assert from "node:assert/strict";
import { test } from "node:test";
import { createFileDrafts } from "../web/code-editor.js";

globalThis.window = { mate: {} };
const { createPreviewRate, previewPollDelay } = await import("../web/live-preview.js");
const source = (version, content, path = "src/main.ts") => ({ version, content, path, encoding: "utf8", editable: true });

test("A draft survives losing its last pane and remains scoped by host, workspace and path", () => {
  const drafts = createFileDrafts();
  const file = source("v1", "a\r\nb\r\n");
  const dock = drafts.open("local", "ws-a", file);
  const dispose = dock.subscribe(() => {});
  dock.edit("a\nb\n");
  assert.equal(drafts.hasChanges(), false, "textarea line-ending normalization is not an edit");
  dock.edit("");
  dispose();
  assert.equal(drafts.hasChanges(), true);
  assert.deepEqual(drafts.paths("local", "ws-a"), [file.path]);
  assert.deepEqual(drafts.paths("local", "ws-b"), []);
  assert.deepEqual(drafts.paths("remote", "ws-a"), []);
  assert.equal(drafts.open("local", "ws-b", file).value, "a\nb\n");
  assert.equal(drafts.open("local", "ws-a", { ...file, path: "test/main.ts" }).value, "a\nb\n");
  const dialog = drafts.open("local", "ws-a", file);
  assert.equal(dialog.value, "", "an intentionally empty draft must survive");
  dialog.resolve(false);
  assert.equal(dialog.value, "a\nb\n");
  assert.equal(drafts.hasChanges(), false);
});

test("Restoring against a changed file requires a decision before saving at the new version", async () => {
  const drafts = createFileDrafts();
  const dock = drafts.open("local", "ws", source("1", "base"));
  dock.edit("mine");
  const restored = drafts.open("local", "ws", source("2", "theirs"));
  assert.equal(restored.conflict, true);
  assert.equal(restored.disk, "theirs");
  assert.equal(restored.value, "mine");
  await restored.save(assert.fail);
  restored.resolve(true);
  restored.edit("merged");
  const writes = [];
  await restored.save(async body => {
    writes.push(body);
    return source("3", body.content);
  });
  assert.deepEqual(writes, [{ path: "src/main.ts", version: "2", content: "merged" }]);
  assert.equal(restored.version, "3");
  assert.equal(drafts.hasChanges(), false);
});

test("Recovery after deletion is limited to an existing scoped draft and excludes permission errors", () => {
  const drafts = createFileDrafts();
  const file = source("1", "version on disk");
  const model = drafts.open("host", "ws", file);
  const detach = model.subscribe(() => {});
  model.edit("copy this before discarding");
  detach();
  for (const status of [404, 413, 415]) {
    assert.equal(drafts.recover("host", "ws", file.path, status).value, model.value);
  }
  for (const status of [401, 403, 409, 500, undefined]) {
    assert.equal(drafts.recover("host", "ws", file.path, status), undefined);
  }
  assert.equal(drafts.recover("host", "other", file.path, 404), undefined);
  model.resolve(false);
  assert.equal(drafts.recover("host", "ws", file.path, 404), undefined);
});

test("Conflict, network loss and repeated saves cannot silently clear local edits", async () => {
  const drafts = createFileDrafts();
  const model = drafts.open("host", "ws", source("base", "original"));
  model.edit("unsaved");
  const failConflict = async () => { throw Object.assign(new Error("conflict"), { status: 409 }); };
  await assert.rejects(model.save(failConflict, async () => source("outside", "changed")), { status: 409 });
  assert.equal(model.value, "unsaved");
  assert.equal(model.conflict, true);
  model.resolve(true);
  await assert.rejects(model.save(failConflict, async () => { throw Error("disconnected"); }), { status: 409 });
  assert.equal(model.version, "outside");
  assert.equal(model.value, "unsaved");
  assert.equal(model.saving, false);
  const pending = Promise.withResolvers();
  const saved = model.save(() => pending.promise);
  await model.save(assert.fail);
  model.resolve(false);
  assert.equal(model.value, "unsaved");
  assert.equal(drafts.hasChanges(), true);
  pending.reject(new Error("offline"));
  await assert.rejects(saved, /offline/);
  assert.equal(model.dirty, true);
});

test("A late save updates the reopened pane but cannot wipe a new connection's draft", async () => {
  const drafts = createFileDrafts();
  const file = source("1", "base");
  const old = drafts.open("host", "ws", file);
  let updates = 0;
  const detach = old.subscribe(() => { updates++; });
  old.edit("first");
  const pending = Promise.withResolvers();
  const saved = old.save(() => pending.promise);
  detach();
  const other = drafts.open("host", "ws", file);
  assert.equal(other.saving, true);
  drafts.clear();
  const fresh = drafts.open("host", "ws", file);
  fresh.edit("second");
  pending.resolve(source("2", "first"));
  await saved;
  assert.equal(updates, 2);
  assert.equal(other.saving, false);
  assert.equal(other.dirty, false);
  assert.equal(fresh.value, "second");
  assert.deepEqual(drafts.paths("host", "ws"), [file.path]);
});

test("Screenshot refresh accounts for transfer time, leaves input headroom and reports decoded cadence", () => {
  assert.equal(previewPollDelay(true, false, 100), 400);
  assert.equal(previewPollDelay(true, true, 23), 61);
  assert.equal(previewPollDelay(true, true, 500), 24);
  assert.equal(previewPollDelay(false, false), 2000);
  assert.equal(previewPollDelay(false, true, 20), 314);
  assert.equal(previewPollDelay(false, true, 900), 120);
  const rate = createPreviewRate();
  assert.equal(rate.record(0), null);
  assert.equal(rate.record(500), null);
  assert.equal(rate.record(1000), 2);
  assert.equal(rate.record(3000), 0.5);
  rate.reset();
  assert.equal(rate.record(15000), null);
});
