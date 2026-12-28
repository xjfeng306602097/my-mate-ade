import assert from "node:assert/strict";
import { test } from "node:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, parse, sep } from "node:path";
import { Workspaces } from "../dist/workspaces.js";

function setup(t) {
  const parent = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-workspaces-")));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, "store");
  const registry = new Workspaces(root);
  const projects = join(parent, "项目 目录");
  mkdirSync(projects);
  return { parent, root, projects, registry };
}

test("register, create and reopen real project folders while revocation preserves files", (t) => {
  const { root, projects, registry } = setup(t);
  const existing = registry.add(projects);
  assert.deepEqual(existing, { id: existing.id, name: "项目 目录", path: projects });
  assert.match(existing.id, /^[a-f0-9-]{36}$/);
  const child = registry.add(projects, "中文 New Project");
  const path = join(projects, child.name);
  assert.equal(child.path, path);
  assert.equal(child.name, "中文 New Project");
  writeFileSync(join(path, "README.md"), "local work");
  assert.throws(() => registry.add(projects, child.name), { status: 409 });
  assert.deepEqual(registry.add(path), child);
  const reopened = new Workspaces(root);
  assert.deepEqual(reopened.list(), [existing, child]);
  assert.equal(reopened.resolve(child.id), path);
  assert.equal(reopened.resolve(existing.id), projects);
  reopened.remove(child.id);
  assert.throws(() => registry.resolve(child.id), { status: 404 });
  assert.throws(() => registry.remove(child.id), { status: 404 });
  assert.equal(readFileSync(join(path, "README.md"), "utf8"), "local work");
  assert.deepEqual(registry.list(), [existing]);
  assert.deepEqual(readdirSync(root), ["workspaces.json"]);
  assert.notEqual(registry.add(path).id, child.id);
});

test("untrusted IDs, path traversal, invalid names and Windows device names never create folders", (t) => {
  const { projects, registry } = setup(t);
  for (const id of [null, undefined, projects, {}, "../store"]) {
    assert.throws(() => registry.resolve(id), { status: 404 });
  }
  for (const name of [
    "",
    " ",
    ".",
    "..",
    "a/../x",
    "..\\x",
    "a/b",
    "a\\b",
    "a.",
    "a ",
    "a\n",
    "*",
    "a:b",
    "x\0",
    "a?".repeat(200),
    "NUL",
    "PRN.md",
    "CONIN$",
    "con.out",
    "Com9.txt",
    "LPT¹",
    "AUX.hello",
    null,
    1,
  ]) {
    assert.throws(() => registry.add(projects, name), { status: 400 });
  }
  for (const path of ["relative", projects + sep + ".." + sep + "store", "\0"]) {
    assert.throws(() => registry.add(path), { status: 400 });
  }
  assert.deepEqual(readdirSync(projects), []);
  assert.deepEqual(registry.list(), []);
});

test("reject the filesystem root, home, ADE store and overlapping directories", (t) => {
  const { root, parent, projects, registry } = setup(t);
  const inner = join(root, "credentials");
  mkdirSync(inner);
  for (const path of [parse(root).root, homedir(), parent, root, inner])
    assert.throws(() => registry.add(path), { status: 403 });
  assert.throws(() => registry.add(root, "inside"), { status: 403 });
  assert.equal(existsSync(join(root, "inside")), false);
  const file = join(projects, "note.md");
  writeFileSync(file, "note");
  assert.throws(() => registry.add(file), { status: 409 });
  assert.throws(() => registry.add(projects, "note.md"), { status: 409 });
  assert.equal(readFileSync(file, "utf8"), "note");
  assert.deepEqual(registry.list(), []);
});

test("a replacement at the same path cannot inherit an earlier workspace grant", (t) => {
  const { projects, registry, root } = setup(t);
  const item = registry.add(projects, "old");
  renameSync(item.path, join(projects, "moved"));
  assert.throws(() => registry.resolve(item.id), { status: 409 });
  mkdirSync(item.path);
  assert.throws(() => new Workspaces(root).resolve(item.id), { status: 409 });
  const fresh = registry.add(item.path);
  assert.notEqual(fresh.id, item.id);
  assert.deepEqual(registry.list(), [fresh]);
  assert.throws(() => registry.resolve(item.id), { status: 404 });
});

test("directory symlinks and Windows junctions cannot redirect a grant", (t) => {
  const { projects, registry } = setup(t);
  const item = registry.add(projects, "project");
  const moved = join(projects, "moved");
  renameSync(item.path, moved);
  symlinkSync(moved, item.path, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => registry.resolve(item.id), { status: 409 });
  assert.throws(() => registry.add(item.path), { status: 409 });
  assert.throws(() => registry.add(item.path + sep), { status: 409 });
  registry.remove(item.id);
  assert.equal(existsSync(moved), true);
});

test("never silently overwrite a malformed registry", (t) => {
  const { projects, root, registry } = setup(t);
  const file = join(root, "workspaces.json");
  writeFileSync(file, "{");
  assert.throws(() => registry.add(projects, "new"), { status: 500 });
  assert.equal(existsSync(join(projects, "new")), false);
  assert.equal(readFileSync(file, "utf8"), "{");
});

test("workspaces stay in join order by default and persist pin, move and custom reorder", (t) => {
  const { projects, root, registry } = setup(t);
  const w1 = registry.add(projects, "alpha");
  const w2 = registry.add(projects, "beta");
  const w3 = registry.add(projects, "gamma");
  assert.deepEqual(registry.list().map((w) => w.id), [w1.id, w2.id, w3.id]);

  // Re-adding an existing workspace must not change its position
  assert.deepEqual(registry.add(w2.path), w2);
  assert.deepEqual(registry.list().map((w) => w.id), [w1.id, w2.id, w3.id]);

  // Pinning w3 moves it to top while preserving w1 -> w2 join order
  const afterPin3 = registry.setPinned(w3.id, true);
  assert.deepEqual(afterPin3.map((w) => [w.id, Boolean(w.pinned)]), [
    [w3.id, true],
    [w1.id, false],
    [w2.id, false],
  ]);

  // Pinning w2 appends it after existing pinned w3 so pinned folders stay stable
  const afterPin2 = registry.setPinned(w2.id, true);
  assert.deepEqual(afterPin2.map((w) => [w.id, Boolean(w.pinned)]), [
    [w3.id, true],
    [w2.id, true],
    [w1.id, false],
  ]);

  // Moving w2 up swaps it with w3 within the pinned group
  const afterMoveUp = registry.move(w2.id, "up");
  assert.deepEqual(afterMoveUp.map((w) => w.id), [w2.id, w3.id, w1.id]);

  // Adding a 4th workspace appends to end of unpinned list without disturbing pinned/existing order
  const w4 = registry.add(projects, "delta");
  assert.deepEqual(registry.list().map((w) => w.id), [w2.id, w3.id, w1.id, w4.id]);

  // Custom reorder keeps pinned above unpinned while respecting relative order inside each group
  const afterReorder = registry.reorder([w4.id, w3.id, w1.id, w2.id]);
  assert.deepEqual(afterReorder.map((w) => [w.id, Boolean(w.pinned)]), [
    [w3.id, true],
    [w2.id, true],
    [w4.id, false],
    [w1.id, false],
  ]);

  // Persists across restart
  const reopened = new Workspaces(root);
  assert.deepEqual(reopened.list(), afterReorder);

  // Unpinning w3 moves it cleanly to the top of unpinned
  const afterUnpin = reopened.setPinned(w3.id, false);
  assert.deepEqual(afterUnpin.map((w) => [w.id, Boolean(w.pinned)]), [
    [w2.id, true],
    [w3.id, false],
    [w4.id, false],
    [w1.id, false],
  ]);

  // Rejects invalid pin/reorder/move inputs cleanly
  assert.throws(() => reopened.setPinned("missing", true), { status: 404 });
  assert.throws(() => reopened.setPinned(w1.id, "yes"), { status: 400 });
  assert.throws(() => reopened.reorder([w1.id, w1.id]), { status: 400 });
  assert.throws(() => reopened.reorder(["unknown-id"]), { status: 400 });
  assert.throws(() => reopened.move(w1.id, "sideways"), { status: 400 });
});
