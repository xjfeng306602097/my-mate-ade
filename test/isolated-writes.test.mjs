import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runIsolatedWrites } from "../dist/dag/isolated-writes.js";

const write = (folder, name, value) => writeFileSync(join(folder, name), value);
const read = (folder, name) => readFileSync(join(folder, name), "utf8");
const unchanged = async () => {};

test("parallel copies of plain folders reject conflicts and decline private inputs before launching", async t => {
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),"ade-plain-")));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}));
  write(root,"page.html","original");
  const copies=[];
  const job=async dir=>{copies.push(dir); write(dir,"page.html","edit "+copies.length);};
  const start=()=>runIsolatedWrites(root,[job,job],new AbortController().signal,undefined,true);
  await assert.rejects(start(),/冲突/);
  assert.equal(new Set(copies).size,2);
  assert.equal(read(root,"page.html"),"original");
  assert.ok(copies.every(dir=>!existsSync(dir)));
  write(root,".env","private");
  assert.equal(await start(),false);
  assert.equal(copies.length,2);
});

function fixture(t) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade jobs ")));
  const root = join(base, "项目");
  mkdirSync(root);
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }));
  const git = (...args) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "core.autocrlf=false",
    "-c", "core.hooksPath=" + join(base, "no-hooks"), "-c", "commit.gpgsign=false", ...args,
  ], { cwd: root, windowsHide: true, encoding: "utf8",
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(base, "empty-config"), GIT_TERMINAL_PROMPT: "0" } });
  git("init", "-q", "--template=");
  write(root, "a.txt", "A\n");
  write(root, "b.txt", "B\n");
  write(root, ".gitignore", "local/\n");
  git("add", "--all");
  git("commit", "-qm", "initial");
  const controller = new AbortController();
  const folders = [];
  const run = (...jobs) => runIsolatedWrites(root, jobs.map(job => async folder => {
    folders.push(folder);
    await job(folder);
  }), controller.signal);
  t.after(() => { for (const folder of folders) assert.equal(existsSync(folder), false); });
  return { root, base, git, run, controller, folders };
}

test("separate concurrent snapshots merge tracked, new binary and deleted paths without staging", async t => {
  const { root, run, folders, git } = fixture(t);
  const initial = git("rev-parse", "HEAD");
  mkdirSync(join(root, "local"));
  write(root, "local/secret", "NOT IN WORKERS");
  const gate = Promise.withResolvers();
  const success = await run(async folder => {
    assert.equal(existsSync(join(folder, "local")), false);
    assert.equal(existsSync(join(folder, ".git")), false);
    write(folder, "a.txt", "from one\n");
    await Promise.race([gate.promise, delay(2500, null, { ref: false }).then(() => assert.fail("serialized"))]);
    assert.equal(read(folder, "b.txt"), "B\n");
  }, async folder => {
    assert.equal(read(folder, "a.txt"), "A\n");
    assert.equal(read(root, "a.txt"), "A\n");
    unlinkSync(join(folder, "b.txt"));
    gate.resolve();
  }, async folder => {
    mkdirSync(join(folder, "资源"));
    write(folder, "资源/new pic.png", Buffer.from([0, 123, 255]));
  });
  assert.equal(success, true);
  assert.equal(new Set(folders).size, 3);
  assert.equal(read(root, "a.txt"), "from one\n");
  assert.equal(existsSync(join(root, "b.txt")), false);
  assert.deepEqual(readFileSync(join(root, "资源/new pic.png")), Buffer.from([0, 123, 255]));
  assert.equal(read(root, "local/secret"), "NOT IN WORKERS");
  assert.equal(git("diff", "--cached", "--name-only"), "");
  assert.equal(git("rev-parse", "HEAD"), initial);
  assert.equal(readdirSync(root).some(name => name.startsWith(".ade-")), false);
});

test("dirty, staged, untracked and non-Git workspaces decline before launching jobs", async t => {
  const { root, run, git, folders } = fixture(t);
  write(root, "a.txt", "local");
  assert.equal(await run(unchanged, unchanged), false);
  git("add", "a.txt");
  assert.equal(await run(unchanged, unchanged), false);
  git("commit", "-qm", "commit");
  write(root, "untracked", "preserve");
  assert.equal(await run(unchanged, unchanged), false);
  rmSync(join(root, ".git"), { recursive: true });
  assert.equal(await run(unchanged, unchanged), false);
  assert.deepEqual(folders, []);
  assert.equal(read(root, "untracked"), "preserve");
});

test("overlapping writes or a later user edit abort the whole batch without a partial merge", async t => {
  const { root, run } = fixture(t);
  await assert.rejects(run(async folder => {
    write(folder, "b.txt", "must be discarded");
    write(folder, "a.txt", "first");
  }, async folder => write(folder, "a.txt", "second")), /冲突/);
  assert.equal(read(root, "a.txt"), "A\n");
  assert.equal(read(root, "b.txt"), "B\n");
  await assert.rejects(run(async folder => write(folder, "a.txt", "first"),
    async folder => {
      write(folder, "b.txt", "second");
      write(root, "b.txt", "user edit");
    }), /冲突/);
  assert.equal(read(root, "a.txt"), "A\n");
  assert.equal(read(root, "b.txt"), "user edit");
});

test("an abort or failure drains all jobs, suppresses private errors and never publishes", async t => {
  const { root, run, controller, folders } = fixture(t);
  let drained = false;
  await assert.rejects(run(async () => { throw new Error("PRIVATE"); }, async folder => {
    await delay(50);
    write(folder, "a.txt", "not merged");
    drained = true;
  }), error => !error.message.includes("PRIVATE"));
  assert.equal(drained, true);
  assert.equal(read(root, "a.txt"), "A\n");
  await assert.rejects(run(async folder => {
    write(folder, "a.txt", "discard");
    await delay(20);
    controller.abort("PRIVATE");
  }, async folder => write(folder, "b.txt", "discard")), { name: "AbortError" });
  assert.equal(folders.length, 4);
  assert.equal(read(root, "a.txt"), "A\n");
  assert.equal(read(root, "b.txt"), "B\n");
});

test("links cannot import outside data or redirect writes, and ignored files remain untouched", async t => {
  const { root, base, run } = fixture(t);
  mkdirSync(join(base, "private"));
  write(base, "private/file", "secret");
  await assert.rejects(run(async folder => {
    linkSync(join(base, "private/file"), join(folder, "imported"));
  }, unchanged), /冲突/);
  assert.equal(existsSync(join(root, "imported")), false);
  await assert.rejects(run(async folder => {
    symlinkSync(join(base, "private"), join(folder, "linked"), process.platform === "win32" ? "junction" : "dir");
  }, unchanged), /冲突/);
  assert.equal(existsSync(join(root, "linked")), false);
  assert.equal(read(base, "private/file"), "secret");
  mkdirSync(join(root, "local"));
  write(root, "local/secret", "local");
  await assert.rejects(run(async folder => {
    mkdirSync(join(folder, "local"));
    write(folder, "local/secret", "ignored output");
  }, unchanged), /冲突/);
  assert.equal(read(root, "local/secret"), "local");
});

test("file-vs-directory collisions roll back earlier edits and remove staging data", async t => {
  const { root, run, git } = fixture(t);
  await assert.rejects(run(async folder => {
    write(folder, "a.txt", "discard me");
    unlinkSync(join(folder, "b.txt"));
    mkdirSync(join(folder, "module"));
    write(folder, "module/item", "one");
  }, async folder => write(folder, "module", "two")), /冲突/);
  assert.equal(read(root, "a.txt"), "A\n");
  assert.equal(read(root, "b.txt"), "B\n");
  assert.equal(existsSync(join(root, "module")), false);
  assert.equal(readdirSync(root).some(name => name.startsWith(".ade-")), false);
  assert.equal(git("status", "--porcelain"), "");
});

test("branch changes and case-only path collisions block merging", async t => {
  const { root, run, git } = fixture(t);
  await assert.rejects(run(async folder => write(folder, "Output.md", "a"),
    async folder => write(folder, "output.md", "b")), /冲突/);
  await assert.rejects(run(async folder => write(folder, "b.txt", "wrong branch"),
    async () => git("switch", "-qc", "different")), /冲突/);
  assert.equal(read(root, "b.txt"), "B\n");
  assert.equal(git("status", "--porcelain"), "");
});
