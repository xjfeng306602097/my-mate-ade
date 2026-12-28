import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { projectRequest } from "../dist/project.js";
import { ProjectAccess } from "../dist/project-access.js";

globalThis.window = { mate: {} };
const { clearReview, diffRows, diffMarkup, reviewTree, syncReview, treeMarkup } = await import("../web/review.js");

function repo(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ade-review-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, text) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  const git = (args, input) => execFileSync("git", args, {
    cwd: root, input, encoding: "utf8", windowsHide: true,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_GLOBAL: join(root, ".none"),
      GIT_CONFIG_NOSYSTEM: "1", GIT_ATTR_NOSYSTEM: "1" },
  }).trim();
  git(["init", "-q", "--initial-branch=fixture"]);
  const base = () => {
    git(["add", "."]);
    const tree = git(["write-tree"]);
    const person = "Test <test@example.invalid> 1600000000 +0000";
    const hash = git(["hash-object", "-w", "-t", "commit", "--stdin"],
      "tree " + tree + "\nauthor " + person + "\ncommitter " + person + "\n\nfixture\n");
    write(".git/refs/heads/fixture", hash + "\n");
  };
  const changes = scope => projectRequest("project.changes", { scope }, () => root);
  const diff = async (scope, path) => (await projectRequest("project.diff", { scope, path }, () => root)).diff;
  return { root, git, write, changes, diff, base };
}

test("scoped review only exposes Git diffs of ordinary skill documents, not hidden settings or file access", async t => {
  const { root, git, write, changes, diff, base } = repo(t);
  const path = ".agents/skills/demo/SKILL.md";
  write(path, "old\n");
  base();
  write(path, "new\n");
  git(["add",path]);
  write(".claude/skills/hello/SKILL.md", "one\ntwo\n");
  write(".claude/settings.local.json", "{}");
  write(".agents/skills/demo/notes.md", "hidden");
  write(".agents/skills/token/SKILL.md", "hidden");
  const { entries } = await changes("all");
  assert.deepEqual(entries.map(e=>e.path).sort(), [path,".claude/skills/hello/SKILL.md"]);
  assert.equal(entries.find(e=>e.path!==path).additions,2);
  assert.match(await diff("staged",path), /-old\n\+new/);
  assert.match(await diff("untracked",".claude/skills/hello/SKILL.md"), /\+one\n\+two/);
  for (const method of ["project.read","project.save","project.list"])
    await assert.rejects(projectRequest(method,{path,scope:"all"},()=>root),{status:403});
  for (const name of [".claude/settings.local.json",".agents/skills/token/SKILL.md",".agents/skills/../SKILL.md"])
    await assert.rejects(diff("all",name),{status:403});
});

test("review scopes distinguish index from worktree changes without double counting", async t => {
  const { root, git, write, base, changes, diff } = repo(t);
  const file = "src/测试 file.ts";
  write(file, "original\n");
  write("gone.md", "one\ntwo\n");
  base();
  write(file, "stage\n");
  git(["add", file]);
  write(file, "stage\nlater\n");
  unlinkSync(join(root, "gone.md"));
  write("-added.md", "a\nb");
  write("secrets.json", "hidden");
  write("hidden/.env", "hidden");
  write(".gitattributes", "*.ts diff=review\n");
  git(["config", "--local", "diff.review.textconv", "echo bad > unsafe.txt"]);
  const index = readFileSync(join(root, ".git/index"));
  const all = await changes("all");
  assert.equal(all.branch, "fixture");
  assert.equal(all.entries.length, 3);
  const total = reviewTree(all.entries);
  assert.equal(total.additions, 4);
  assert.equal(total.deletions, 3);
  assert.equal(total.folders.get("src").additions, 2);
  const staged = await changes("staged");
  assert.deepEqual(staged.entries.map(e => [e.path, e.additions, e.deletions]), [[file, 1, 1]]);
  assert.match(await diff("staged", file), /-original\n\+stage/);
  assert.doesNotMatch(await diff("staged", file), /later/);
  const unstaged = await changes("unstaged");
  assert.equal(unstaged.entries.length, 2);
  assert.equal(unstaged.entries.find(e => e.path === file).deletions, 0);
  assert.match(await diff("unstaged", file), / stage\n\+later/);
  assert.match(await diff("all", file), /-original\n\+stage\n\+later/);
  assert.equal(await diff("untracked", file), "");
  assert.equal(await diff("staged", "-added.md"), "");
  assert.deepEqual((await changes("untracked")).entries.map(e => [e.path, e.additions]), [["-added.md", 2]]);
  assert.match(await diff("untracked", "-added.md"), /\+a\n\+b/);
  await assert.rejects(changes("--cached"), { status: 400 });
  await assert.rejects(diff("all", "../outside.ts"), { status: 403 });
  assert.deepEqual(readFileSync(join(root, ".git/index")), index);
  assert.equal(existsSync(join(root, "unsafe.txt")), false);
});

test("unborn branch, restricted files, binaries and revocation retain read boundaries", async t => {
  const { root, git, write, changes, diff } = repo(t);
  write("index.txt", "staged\n");
  git(["add", "."]);
  write("index.txt", "working\nextra\n");
  assert.equal((await changes("all")).entries[0].additions, 2);
  assert.equal((await changes("staged")).entries[0].additions, 1);
  assert.match(await diff("staged", "index.txt"), /\+staged/);
  assert.match(await diff("unstaged", "index.txt"), /-staged\n\+working\n\+extra/);
  write("image.png", Buffer.from([0, 0]));
  write("config.json", '{"apiKey":"private-value"}');
  const { entries } = await changes("untracked");
  assert.deepEqual(entries.map(e => e.reason).sort(), ["binary", "limited"]);
  assert.doesNotMatch(JSON.stringify(entries), /private-value/);
  await assert.rejects(diff("all", "config.json"), { status: 403 });
  const access = new ProjectAccess();
  access.set("phone", "project", "read");
  const pending = projectRequest("project.changes", { scope: "all" }, () => {
    access.check("phone", "project", "project.changes");
    return root;
  });
  access.removeDevice("phone");
  await assert.rejects(pending, { status: 403 });
});

test("review tree escapes paths and the patch view preserves both line columns across hunks", () => {
  const tree = reviewTree([
    { path: "__proto__/a&b.ts", status: "M", additions: 2, deletions: 1 },
    { path: "file.md", status: "A", additions: 4, deletions: 0 },
    { path: "<x>.png", status: "?", reason: "binary" },
  ]);
  assert.equal(tree.additions, 6);
  assert.equal(tree.partial, true);
  const markup = treeMarkup(tree, new Set(["__proto__"]));
  assert.match(markup, /data-dir="__proto__" >/);
  assert.match(markup, /a&amp;b\.ts/);
  assert.ok(markup.indexOf("data-dir=") < markup.indexOf("file.md"));
  assert.doesNotMatch(markup, /<x>/);
  const rows = diffRows("--- a/main.ts\n+++ b/main.ts\n@@ -9,2 +10,3 @@\n old\n-removed\n+++code\n+<script>alert()</script>\n@@ -55 +57 @@\n-test\n+two\n");
  assert.deepEqual(rows.map(r => [r.type, r.old, r.next]), [
    ["hunk", undefined, undefined], ["same", 9, 10], ["del", 10, undefined], ["add", undefined, 11],
    ["add", undefined, 12], ["hunk", undefined, undefined], ["del", 55, undefined], ["add", undefined, 57],
  ]);
  assert.doesNotMatch(diffMarkup(rows), /<script>/);
  assert.match(diffMarkup(rows), /\+\+\+code/);
});

test("recreating a staged deletion has two distinct patches and no invented total", async t => {
  const { root, write, base, git, changes, diff } = repo(t);
  write("replaced.md", "old\n");
  base();
  unlinkSync(join(root, "replaced.md"));
  git(["add", "--", "replaced.md"]);
  write("replaced.md", "replacement\n");
  const { entries } = await changes("all");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].reason, "recreated");
  await assert.rejects(diff("all", "replaced.md"), { status: 409 });
  assert.match(await diff("staged", "replaced.md"), /-old/);
  assert.match(await diff("untracked", "replaced.md"), /\+replacement/);
});

test("the badge ignores late project replies, avoids per-delta queries and clears on disconnect", async t => {
  const calls = [];
  const pending = new Map();
  const anchor = { hidden: true, replaceChildren(button) { this.button = button; } };
  globalThis.document = {
    getElementById: id => id === "review-anchor" ? anchor : null,
    createElement: () => ({ setAttribute() {}, remove() { if (anchor.button === this) anchor.button = null; } }),
  };
  window.mate.request = (method, body) => {
    assert.equal(method, "project.changes");
    calls.push(body.workspace_id);
    return new Promise(resolve => pending.set(body.workspace_id, resolve));
  };
  t.after(() => { clearReview(); delete globalThis.document; delete window.mate.request; });
  const state = id => ({ id, page: "session", workspaces: [{ id }], detail: { workspace_id: id, status: "running" } });
  const reply = async (id, additions) => {
    pending.get(id)({ data: { entries: [{ path: "file.ts", additions, deletions: 5 }] } });
    await new Promise(resolve => setImmediate(resolve));
  };
  syncReview(state("first"));
  syncReview(state("first"));
  syncReview(state("second"));
  await reply("second", 12);
  await reply("first", 77);
  assert.match(anchor.button.innerHTML, /\+12/);
  assert.doesNotMatch(anchor.button.innerHTML, /\+77/);
  syncReview(state("second"));
  assert.deepEqual(calls, ["first", "second"]);
  syncReview({ ...state("second"), offline: true });
  assert.equal(anchor.button, null);
  assert.ok(anchor.hidden);
});
