import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { projectRequest } from "../dist/project.js";

function fixture(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ade project ")));
  const root = join(base, "工作目录");
  mkdirSync(root);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const write = (name, content) => writeFileSync(join(root, name), content);
  const run = (method, path, input = {}) => projectRequest("project." + method, { path, ...input }, () => root);
  return { base, root, write, run };
}

test("list and edit ordinary UTF-8 files, preserving CRLF, BOM and the last version", async (t) => {
  const { root, run, write } = fixture(t);
  mkdirSync(join(root, "docs"));
  const path = "docs/测试 #1.md";
  write(path, "\ufeffone\r\ntwo\r\n");
  write("photo.png", Buffer.from([0, 1]));
  assert.deepEqual((await run("list")).entries.map((e) => e.kind), ["directory", "file"]);
  assert.equal((await run("list", "docs")).entries[0].path, path);
  const file = await run("read", path);
  assert.equal(file.content, "one\r\ntwo\r\n");
  assert.equal(file.mime, "text/markdown");
  assert.ok(file.editable);
  const next = await run("save", path, { version: file.version, content: "三\n四\n" });
  assert.notEqual(next.version, file.version);
  assert.equal(readFileSync(join(root, path), "utf8"), "\ufeff三\r\n四\r\n");
  assert.deepEqual(next, await run("read", path));
  await assert.rejects(run("save", path, { version: file.version, content: "stale" }), { status: 409 });
  const photo = await run("read", "photo.png");
  assert.equal(photo.content, "AAE=");
  assert.equal(photo.editable, false);
  await assert.rejects(run("save", "photo.png", { version: photo.version, content: "x" }), { status: 415 });
  assert.deepEqual(readdirSync(join(root, "docs")), ["测试 #1.md"]);
});

test("only one concurrent save wins and revocation cannot replace the original", async (t) => {
  const { base, root, write, run } = fixture(t);
  const path = "file.ts";
  write(path, "a");
  const { version } = await run("read", path);
  const attempts = await Promise.allSettled(["b", "c"].map((content) => run("save", path, { content, version })));
  assert.equal(attempts.filter((a) => a.status === "fulfilled").length, 1);
  assert.equal(attempts.find((a) => a.status === "rejected").reason.status, 409);
  const current = await run("read", path);
  let valid = true;
  const action = projectRequest("project.save", { ...current, content: "denied" }, () => valid ? root : base);
  valid = false;
  await assert.rejects(action, { status: 403 });
  assert.deepEqual(await run("read", path), current);
  write(path, "x");
  await assert.rejects(run("save", path, { version: current.version, content: "other" }), { status: 409 });
  assert.equal(readFileSync(join(root, path), "utf8"), "x");
  assert.deepEqual(readdirSync(root), [path]);
});

test("paths, links, secrets, malformed encodings and oversize changes are denied", async (t) => {
  const { root, base, write, run } = fixture(t);
  const outside = join(base, "outside.ts");
  writeFileSync(outside, "safe");
  symlinkSync(base, join(root, "alias"), "junction");
  linkSync(outside, join(root, "hard.ts"));
  for (const file of [".env.local", "credentials.json", "company-secrets.json", "id_ed25519.txt", "private_key.json"])
    write(file, "hidden");
  assert.deepEqual((await run("list")).entries, []);
  for (const path of [
    "../outside.ts", "/outside.ts", outside, "a\\b.ts", "C:thing", "foo:bar.ts", "foo./bar.ts", "a//b.ts",
    "CON.ts", "alias/outside.ts", "hard.ts", ".git/config", "node_modules/foo.ts", "company-secrets.json",
  ]) {
    await assert.rejects(run("read", path), { status: 403 }, path);
    await assert.rejects(run("save", path, { version: "a".repeat(64), content: "danger" }), { status: 403 }, path);
  }
  await assert.rejects(run("list", "alias"), { status: 403 });
  write("bad.md", Buffer.from([0xf8, 1]));
  await assert.rejects(run("read", "bad.md"), { status: 415 });
  write("config.json", '{"apiKey":"some-private-value"}');
  await assert.rejects(run("read", "config.json"), { status: 403 });
  write("ok.md", "text");
  const { version } = await run("read", "ok.md");
  await assert.rejects(run("save", "ok.md", { version, content: "a\0b" }), { status: 415 });
  await assert.rejects(run("save", "ok.md", { version, content: "a".repeat(520 * 1024) }), { status: 413 });
  write("medium.ts", "a".repeat(200 * 1024));
  const medium = await run("read", "medium.ts");
  assert.equal(medium.editable, true);
  write("large.ts", "a".repeat(520 * 1024));
  const large = await run("read", "large.ts");
  assert.equal(large.editable, false);
  await assert.rejects(run("save", "large.ts", { version: large.version, content: "smaller" }), { status: 413 });
  write("large.ts", "a".repeat(1024 * 1024 + 1));
  await assert.rejects(run("read", "large.ts"), { status: 413 });
  assert.equal(readFileSync(outside, "utf8"), "safe");
  await assert.rejects(run("changes"), { status: 409 });
});

function repo(t, empty = false) {
  const app = fixture(t);
  const { base, root, write } = app;
  function git(...args) {
    return execFileSync("git", args, {
      cwd: root, windowsHide: true, encoding: "utf8",
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_GLOBAL: join(base, "none"), GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
  }
  git("init", "--quiet", "--initial-branch=fixture");
  if (empty) return { ...app, git };
  write("tracked.txt", "before\n");
  write("missing.md", "gone\n");
  git("add", "tracked.txt", "missing.md");
  const tree = git("write-tree");
  // Synthetic fixture object only. No git commit, identity lookup, network or user repository.
  const person = "Test <example@example.invalid> 1600000000 +0000";
  const raw = "tree " + tree + "\nauthor " + person + "\ncommitter " + person + "\n\nfixture\n";
  const object = Buffer.from("commit " + Buffer.byteLength(raw) + "\0" + raw);
  const oid = createHash("sha1").update(object).digest("hex");
  const pack = join(root, ".git", "objects", oid.slice(0, 2));
  mkdirSync(pack, { recursive: true });
  writeFileSync(join(pack, oid.slice(2)), deflateSync(object));
  write(".git/refs/heads/fixture", oid + "\n");
  return { ...app, git };
}

test("Git changes and diffs are read only and ignore project filters, fsmonitor and textconv", async (t) => {
  const { root, write, run, git } = repo(t);
  write("tracked.txt", "after\n");
  unlinkSync(join(root, "missing.md"));
  write("note 中文.md", "new\n");
  write("staged.md", "staged\n");
  write("credentials.json", "hidden");
  git("add", "staged.md");
  write(".gitattributes", "*.txt filter=project diff=project\n");
  for (const name of ["core.fsmonitor", "diff.external", "diff.project.textconv", "filter.project.clean"])
    git("config", "--local", name, "echo bad > unsafe.txt");
  const index = join(root, ".git", "index");
  const before = readFileSync(index);
  const { branch, entries } = await run("changes");
  assert.equal(branch, "fixture");
  assert.deepEqual(entries.map((e) => e.path + ":" + e.status).sort(),
    ["missing.md:D", "note 中文.md:?", "staged.md:A", "tracked.txt:M"]);
  assert.equal(entries.find((e) => e.path === "staged.md").staged, true);
  assert.match((await run("diff", "tracked.txt")).diff, /-before\n\+after/);
  assert.match((await run("diff", "missing.md")).diff, /-gone/);
  assert.match((await run("diff", "note 中文.md")).diff, /\+new/);
  assert.match((await run("diff", "staged.md")).diff, /\+staged/);
  await assert.rejects(run("diff", "credentials.json"), { status: 403 });
  assert.equal(existsSync(join(root, "unsafe.txt")), false);
  assert.deepEqual(readFileSync(index), before);
  write(".git/objects/info/alternates", "../other\n");
  await assert.rejects(run("changes"), { status: 409 });
});

test("unborn branches, literal paths and bounded Unicode diffs do not require a commit", async (t) => {
  const { write, run, git } = repo(t, true);
  assert.deepEqual(await run("changes"), { branch: "fixture", entries: [], truncated: false });
  write("-file.md", "new\n");
  git("add", "--", "-file.md");
  write("long.md", "中文".repeat(40000));
  const { entries } = await run("changes");
  assert.equal(entries.find((e) => e.path === "-file.md").status, "A");
  assert.match((await run("diff", "-file.md")).diff, /\+new/);
  const large = await run("diff", "long.md");
  assert.equal(large.truncated, true);
  assert.ok(Buffer.byteLength(large.diff) <= 128 * 1024);
  assert.doesNotMatch(large.diff, /\ufffd/);
});

test("project.list exposes safe binary artifacts and project.download streams them in chunks", async (t) => {
  const { run, write } = fixture(t);
  const data = Buffer.from("PK\x03\x04hello-apk-payload");
  write("release.apk", data);
  write("secret.kdbx", "private");
  const listed = await run("list");
  assert.deepEqual(listed.entries.map((e) => e.name), ["release.apk"]);
  const head = await run("download", "release.apk", { offset: 0, length: 8 });
  assert.equal(head.size, data.length);
  assert.equal(head.mime, "application/vnd.android.package-archive");
  assert.equal(head.eof, false);
  const tail = await run("download", "release.apk", { offset: 8, length: 64, fingerprint: head.fingerprint });
  assert.equal(tail.eof, true);
  assert.deepEqual(
    Buffer.concat([Buffer.from(head.chunk, "base64"), Buffer.from(tail.chunk, "base64")]),
    data
  );
  await assert.rejects(run("download", "secret.kdbx", { offset: 0, length: 16 }), { status: 403 });
});

test("paged project text is lossless for Unicode, bounds requests and detects stale pages", async t => {
  const { run, write, root } = fixture(t);
  const data = "短\n".repeat(1602) + "x".repeat(81918) + "🤝中".repeat(150000) + "末尾";
  write("big.ts",data);
  const [entry] = (await run("list")).entries;
  assert.equal(entry.pageable,true);
  assert.equal(entry.editable,false);
  await assert.rejects(run("read","big.ts"), {status:413});
  let cursor = {}, text = "", count = 0, continuing = false;
  do {
    const data = await run("page","big.ts",cursor);
    assert.equal(data.editable,false);
    assert.ok(!data.text.includes("\ufffd"));
    assert.ok(data.text.split("\n").length<=801);
    assert.ok(Buffer.byteLength(data.text)<=80*1024);
    assert.equal(data.offset,Buffer.byteLength(text));
    assert.ok(++count<32);
    text += data.text;
    continuing ||= data.continuation;
    cursor = {offset:data.next,fingerprint:data.fingerprint};
    if (!data.truncated) break;
  } while (true);
  assert.equal(text,data);
  assert.ok(count > 12 && continuing);
  await assert.rejects(run("page","big.ts",{offset:99}), {status:400});
  await assert.rejects(run("page","big.ts",{...cursor,offset:1}),{status:400});
  write("big.ts","改"+data.slice(1));
  await assert.rejects(run("page","big.ts",{...cursor,offset:0}), {status:409});
  write("bad.png",Buffer.from("hi"));
  await assert.rejects(run("page","bad.png"),{status:415});
  await assert.rejects(run("page","../escape.ts"),{status:403});
  linkSync(join(root,"big.ts"),join(root,"hard.ts"));
  await assert.rejects(run("page","hard.ts"),{status:403});
});

test("large text pages check for secrets across a boundary and revoke before replying", async t => {
  const { run, write, root } = fixture(t);
  write("boundary.ts", " ".repeat(80*1024-4) + ["Bear","er "].join("") + "a".repeat(25) + "\n");
  await assert.rejects(run("page","boundary.ts"),{status:403});
  write("okay.ts","hello");
  let access = true;
  const pending = projectRequest("project.page",{path:"okay.ts"},()=>{
    if (!access) throw new Error("replaced");
    return root;
  });
  access = false;
  await assert.rejects(pending);
});

test("paged diff row positions, history and revision are stable on a real repository",async t=>{
  const {run,write,git} = repo(t,true);
  const {projectPageHistory} = await import("../web/project-pages.js");
  const previous = globalThis.window;
  globalThis.window = { mate:{} };
  t.after(()=>{ if(previous) globalThis.window=previous; else delete globalThis.window; });
  const {diffRows} = await import("../web/review.js");
  const path = "new #1.js";
  const lines = Array.from({length:2201},(_,i)=>"行"+i+" 窄屏");
  lines.splice(1200,0,"😃".repeat(85000));
  const source = lines.join("\n")+"\n";
  write(path,source);
  const pager = projectPageHistory();
  let result="", index=0;
  const additions=[], seen=[];
  while(true) {
    const page = await run("diff",path,pager.request(index));
    const state=pager.accept(index,page,(item,context)=>{
      const rows=diffRows(item.diff,context,item.continuation);
      additions.push(...rows.filter(r=>r.type==="add").map(r=>r.next));
      seen.push(rows[0]);
    });
    result+=page.diff;
    if(!state.next)break;
    assert.ok(++index<16);
  }
  assert.equal(result.split(" @@\n").at(-1),lines.map(line=>"+"+line+"\n").join(""));
  assert.deepEqual(additions,lines.map((_,i)=>i+1));
  assert.ok(index>=4);
  const older=await run("diff",path,pager.request(1));
  pager.accept(1,older,(item,context)=>assert.deepEqual(diffRows(item.diff,context,item.continuation)[0],seen[1]));
  assert.throws(()=>pager.accept(1,{...older,next:older.next-1},()=>assert.fail()),/不一致/);
  write(path,source+"new\n");
  await assert.rejects(run("diff",path,pager.request(1)),{status:409});
  git("add","--",path);
  const staged=await run("diff",path,{paged:true,scope:"staged"});
  assert.equal(staged.truncated,true);
  await assert.rejects(run("diff",path,{...pager.request(1),scope:"unstaged"}),{status:409});
});
