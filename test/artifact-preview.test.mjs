import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as tick, setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createCore } from "../dist/core.js";
import {
  DOWNLOAD_CHUNK_BYTES,
  downloadArtifactChunk,
  locateArtifact,
  locateWorkspaceFile,
  previewFile,
} from "../dist/preview.js";

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ade-artifact-")));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  return root;
}

const reply = "[报告](report.md)";
test("a cited attachment is still checked for credentials in ordinary text files", async (t) => {
  const root = fixture(t);
  writeFileSync(join(root, "report.md"), 'password = "example-placeholder"');
  await assert.rejects(previewFile(root, reply, "report.md"), { status: 403 });
});

async function setup(t, run = async (turn) => {
  turn.onEvent({ kind: "activity", text: reply });
  return { threadId: turn.threadId || randomUUID(), text: reply };
}) {
  let core;
  t.after(() => core?.stop());
  const root = fixture(t);
  core = createCore(join(root, "store"), run, async () => [{ id: "codex", available: true }]);
  await core.scan();
  const project = core.workspaces.add(root, "工作 目录");
  const other = core.workspaces.add(root, "项目 B");
  writeFileSync(join(project.path, "report.md"), "project A");
  writeFileSync(join(other.path, "report.md"), "project B");
  const read = (body) => core.dispatch("artifact.preview", { path: "report.md", ...body });
  const create = async (workspace_id = project.id) => {
    const { session } = await core.dispatch("session.create", {
      request_id: randomUUID(), provider: "codex", prompt: reply, workspace_id,
    });
    const id = session.session_id;
    const get = async () => (await core.dispatch("session.get", { id })).session;
    const act = async (action, payload) => {
      const { revision } = await get();
      await core.dispatch("session.command", { id, action, revision, request_id: randomUUID(), ...payload });
      await tick();
    };
    await tick();
    return { id, get, act };
  };
  return { project, other, core, read, create, root };
}

test("file previews require an exact saved reference and decode links only once", async (t) => {
  const root = fixture(t);
  for (const name of ["report A.pdf", "report%20A.pdf", "未引用.pdf"]) {
    writeFileSync(join(root, name), name);
  }
  const name = "report A.pdf";
  const uri = pathToFileURL(join(root, name)).href;
  const absolute = join(root, name).replaceAll("\\", "/");
  for (const [source, path] of [
    ["[文档](report%20A.pdf)", name],
    ["[文档](<report A.pdf> \"报告\")", name],
    ["[完整链接](" + uri + "#page=1)", absolute],
    ["[本机路径](<" + absolute + ">)", absolute],
    ["`report A.pdf`", name],
  ]) {
    assert.deepEqual(await previewFile(root, source, path), {
      mime: "application/pdf", name, size: Buffer.byteLength(name), encoding: "base64",
      content: Buffer.from(name).toString("base64"),
    });
  }
  const literal = "report%20A.pdf";
  const citation = "[PDF](report%2520A.pdf)";
  assert.equal((await previewFile(root, citation, literal)).name, literal);
  await assert.rejects(previewFile(root, citation, name), { status: 403 });
  await assert.rejects(previewFile(root, citation, "未引用.pdf"), { status: 403 });
  await assert.rejects(previewFile(root, citation, null), { status: 403 });
});

test("paths cannot leave the grant via traversal, hidden files, links or an absolute path", async (t) => {
  const root = fixture(t);
  const project = join(root, "project");
  mkdirSync(project);
  const outside = join(root, "outside.md");
  writeFileSync(outside, "not in project");
  symlinkSync(root, join(project, "nested"), "junction");
  linkSync(outside, join(project, "hardlink.md"));
  for (const path of [
    outside.replaceAll("\\", "/"), "../outside.md", "nested/outside.md", "hardlink.md", ".env.txt",
    ".git/config.json", "credentials.json", "auth.json", "node_modules/pkg/config.js", "report.md:other.txt",
    "//server/foo.md", "file://server/foo.md", "https://example.org/doc.md",
  ]) {
    await assert.rejects(previewFile(project, "[x](<" + path + ">)", path), { status: 403 }, path);
  }
  await assert.rejects(previewFile(project, "[doc](%2e%2e/outside.md)", "../outside.md"), { status: 403 });
  await assert.rejects(previewFile(project, "[x](a.exe)", "a.exe"), { status: 415 });
  await assert.rejects(previewFile(project, "[x](absent.md)", "absent.md"), { status: 404 });
});

test("text, scripts, data and SVG stay textual while PDF and image bytes have a separate limit", async (t) => {
  const root = fixture(t);
  for (const [name, mime] of [
    ["app.ts", "text/plain"], ["preview.svg", "image/svg+xml"], ["demo.html", "text/html"],
    ["report.md", "text/markdown"], ["data.tsv", "text/tab-separated-values"], ["file.json", "application/json"],
  ]) {
    writeFileSync(join(root, name), "内容");
    assert.deepEqual(await previewFile(root, "[doc](" + name + ")", name), {
      name, mime, encoding: "utf8", size: 6, content: "内容",
    });
  }
  writeFileSync(join(root, "a.png"), Buffer.from([0, 1, 255]));
  assert.equal((await previewFile(root, "![图片](a.png)", "a.png")).content, "AAH/");
  for (const [name, size, status] of [
    ["binary.txt", 20, 415], ["too-large.txt", 1024 * 1024 + 1, 413],
    ["too-large.pdf", 8 * 1024 * 1024 + 1, 413],
  ]) {
    writeFileSync(join(root, name), Buffer.alloc(size));
    await assert.rejects(previewFile(root, "[x](" + name + ")", name), { status });
  }
});

test("only finished agent replies and independent reviews in the same scope can grant a preview", async (t) => {
  const { project, other, core, create, read } = await setup(t);
  const { id, get, act } = await create();
  const { events } = await get();
  const sequence = events.find((entry) => entry.kind === "assistant").sequence;
  for (const event of events.filter((entry) => entry.kind !== "assistant")) {
    await assert.rejects(read({ id, sequence: event.sequence, text: reply }), { status: 403 });
  }
  await assert.rejects(read({ id, sequence, node_id: "x" }), { status: 400 });
  await assert.rejects(read({ id, sequence: String(sequence) }), { status: 400 });
  await assert.rejects(read({ id, sequence: 555 }), { status: 403 });
  await assert.rejects(read({ id, sequence, path: "other.md", text: "[x](other.md)" }), { status: 403 });
  assert.equal((await read({ id, sequence, workspace_id: other.id })).content, "project A");
  await act("review");
  const review = (await get()).events.find((entry) => entry.review);
  assert.equal((await read({ id, sequence: review.sequence })).content, "project A");
  await act("workspace", { workspace_id: other.id });
  await assert.rejects(read({ id, sequence }), { status: 403 });
  await assert.rejects(read({ id, sequence: review.sequence }), { status: 403 });
  await act("send", { prompt: "continue" });
  const recent = (await get()).events.findLast((entry) => entry.kind === "assistant").sequence;
  assert.equal((await read({ id, sequence: recent })).content, "project B");
  await act("workspace", { workspace_id: project.id });
  await assert.rejects(read({ id, sequence }), { status: 403 });
  await act("delete");
  await assert.rejects(read({ id, sequence }), { status: 404 });
  const textOnly = await create(null);
  await assert.rejects(read({ id: textOnly.id, sequence, workspace_id: project.id }), { status: 403 });
  await textOnly.act("workspace", { workspace_id: project.id });
  await assert.rejects(read({ id: textOnly.id, sequence }), { status: 403 });
  assert.ok(core.workspaces.resolve(project.id));
});

test("an accepted HTML handoff works in a later reply with only cited same-folder companions",async t=>{
  let response="[short](index.html) [page](demo/index.html) [style](demo/styles.css) [logic](demo/app.js)";
  const {project,other,read,create}=await setup(t,async turn=>({threadId:turn.threadId||randomUUID(),text:response}));
  for (const dir of [project.path,other.path]) {
    const folder=join(dir,"demo");
    mkdirSync(folder);
    writeFileSync(join(folder,"index.html"),'<link href="styles.css"><script src="app.js"></script><script src="uncited.js"></script>');
    for (const name of ["styles.css","app.js","uncited.js"]) writeFileSync(join(folder,name),name);
  }
  const {id,get,act}=await create();
  const open=async path=>read({id,path,sequence:(await get()).events.findLast(e=>e.kind==="assistant").sequence});
  const files=async path=>(await open(path)).assets.map(a=>a.name).sort();
  assert.deepEqual(await files("index.html"),["app.js","styles.css"]);
  response="[page](demo/index.html)";
  await act("send",{prompt:"show me"});
  assert.deepEqual(await files("demo/index.html"),["app.js","styles.css"]);
  await assert.rejects(open("index.html"),{status:403});
  await act("workspace",{workspace_id:other.id});
  await act("send",{prompt:"different project"});
  assert.deepEqual(await files("demo/index.html"),[]);
});

test("a bare filename never triggers a disk search or selects between ambiguous references",async t=>{
  const root=fixture(t);
  mkdirSync(join(root,"demo"));
  writeFileSync(join(root,"demo","index.html"),"demo");
  const short="[short](index.html)",one=short+" [demo](demo/index.html)";
  for (const text of [short,one+" [other](other/index.html)"]) {
    await assert.rejects(previewFile(root,text,"index.html"),{status:404});
  }
  assert.equal((await previewFile(root,one,"index.html")).content,"demo");
  writeFileSync(join(root,"index.html"),"root");
  assert.equal((await previewFile(root,one,"index.html")).content,"root");
});

test("saved legacy project changes remain a boundary after upgrading", async (t) => {
  const { other, create, read, root } = await setup(t);
  const { id, get, act } = await create();
  const sequence = (await get()).events.find((entry) => entry.kind === "assistant").sequence;
  await act("workspace", { workspace_id: other.id });
  const file = join(root, "store", "sessions", id + ".json");
  const record = JSON.parse(readFileSync(file, "utf8"));
  const change = record.events.at(-1);
  assert.equal(change.workspace_changed, true);
  delete change.workspace_changed;
  writeFileSync(file, JSON.stringify(record));
  await assert.rejects(read({ id, sequence }), { status: 403 });
});

test("unfinished replies cannot cite files and revocation stops even an in-flight preview", async (t) => {
  const hold = Promise.withResolvers();
  const { project, core, create, read } = await setup(t, async (turn) => {
    turn.onEvent({ kind: "text", text: reply });
    await hold.promise;
    return { text: reply, threadId: randomUUID() };
  });
  const { id, get } = await create();
  const sequence = (await get()).events.find((entry) => entry.kind === "assistant").sequence;
  await assert.rejects(read({ id, sequence }), { status: 403 });
  hold.resolve();
  await tick();
  assert.equal((await read({ id, sequence })).content, "project A");
  const pending = read({ id, sequence });
  core.workspaces.remove(project.id);
  await assert.rejects(pending, { status: 404 });
  await assert.rejects(read({ id, sequence }), { status: 404 });
});

test("workflow previews use the selected completed node summary, never draft instructions or live output", async (t) => {
  const hold = Promise.withResolvers();
  const { project, core, read } = await setup(t, async (turn) => {
    if (!turn.nodeId) return { text: JSON.stringify({ nodes: [{
      id: "owner", name: "文件", instruction: reply, agent: "codex", depends_on: [],
    }] }) };
    turn.onEvent({ kind: "text", text: "[草稿](live.md)" });
    await hold.promise;
    return { text: reply };
  });
  const { workflow: { id } } = await core.dispatch("workflow.create", {
    request_id: randomUUID(), goal: reply, provider: "codex", workspace_id: project.id,
  });
  await tick();
  const body = { id, node_id: "owner" };
  await assert.rejects(read(body), { status: 403 });
  const { workflow } = await core.dispatch("workflow.get", { id });
  await core.dispatch("workflow.command", {
    id, action: "confirm", request_id: randomUUID(), revision: workflow.revision,
  });
  await assert.rejects(read({ ...body, path: "live.md" }), { status: 403 });
  hold.resolve();
  // Completion follows disk-backed change capture, not the next event-loop tick.
  const deadline = Date.now()+10000;
  while ((await core.dispatch("workflow.get",{id})).workflow.status!=="completed") {
    if(Date.now()>deadline) assert.fail("node did not finish");
    await wait(10);
  }
  assert.equal((await read(body)).content, "project A");
  await assert.rejects(read({ ...body, path: "live.md" }), { status: 403 });
  await assert.rejects(read({ ...body, node_id: "wrong" }), { status: 403 });
  core.workspaces.remove(project.id);
  await assert.rejects(read(body), { status: 404 });
});

test("desktop file reveal stays inside the workspace, handles unpreviewable files, and blocks traversal or symlinks", async (t) => {
  const root = fixture(t);
  const project = join(root, "project");
  mkdirSync(join(project, "dist"), { recursive: true });
  const apk = join(project, "dist", "app.apk");
  const secret = join(project, ".env");
  const outside = join(root, "outside.apk");
  writeFileSync(apk, "PK\x03\x04");
  writeFileSync(secret, "API_KEY=secret_value_12345");
  writeFileSync(outside, "PK\x03\x04");
  symlinkSync(root, join(project, "escape"), "junction");

  const cited = "[APK](dist/app.apk) [ENV](.env) [bare](app.apk) [out](escape/outside.apk) [missing](dist/none.apk)";
  assert.equal(await locateArtifact(project, cited, "dist/app.apk"), apk);
  assert.equal(await locateArtifact(project, cited, "app.apk"), apk);
  assert.equal(await locateArtifact(project, cited, ".env"), secret);
  assert.equal(await locateWorkspaceFile(project, "dist/app.apk"), apk);

  await assert.rejects(locateArtifact(project, "[only](dist/app.apk)", ".env"), { status: 403 });
  await assert.rejects(locateArtifact(project, cited, "escape/outside.apk"), { status: 403 });
  await assert.rejects(locateWorkspaceFile(project, "../outside.apk"), { status: 403 });
  await assert.rejects(locateWorkspaceFile(project, "escape/outside.apk"), { status: 403 });
  await assert.rejects(locateArtifact(project, cited, "dist/none.apk"), { status: 404 });
});

test("mobile chunked artifact download streams unpreviewable binaries while enforcing secret and path guards", async (t) => {
  const root = fixture(t);
  const project = join(root, "project");
  mkdirSync(join(project, "dist"), { recursive: true });
  const payload = Buffer.alloc(DOWNLOAD_CHUNK_BYTES + 12345);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) & 0xff;
  const apk = join(project, "dist", "app.apk");
  const secretTxt = join(project, "dist", "config.txt");
  const envFile = join(project, ".env");
  const vaultFile = join(project, "dist", "vault.kdbx");
  const outside = join(root, "outside.zip");
  writeFileSync(apk, payload);
  writeFileSync(secretTxt, 'api_key = "sk-secret-value-1234567890"');
  writeFileSync(envFile, "SECRET=1");
  writeFileSync(vaultFile, "kdbx");
  writeFileSync(outside, "outside");
  symlinkSync(root, join(project, "escape"), "junction");
  linkSync(outside, join(project, "dist", "hard.zip"));

  const cited = "[APK](dist/app.apk) [CFG](dist/config.txt) [ENV](.env) [KDBX](dist/vault.kdbx) [ESC](escape/outside.zip) [HARD](dist/hard.zip)";
  const probe = await downloadArtifactChunk(project, cited, "dist/app.apk", 0, 0);
  assert.equal(probe.name, "app.apk");
  assert.equal(probe.mime, "application/vnd.android.package-archive");
  assert.equal(probe.size, payload.length);
  assert.equal(probe.bytes, 0);
  assert.equal(probe.chunk, "");
  assert.equal(probe.eof, false);

  const collected = [];
  let offset = 0;
  while (true) {
    const part = await downloadArtifactChunk(project, cited, "dist/app.apk", offset, DOWNLOAD_CHUNK_BYTES, probe.fingerprint);
    collected.push(Buffer.from(part.chunk, "base64"));
    offset += part.bytes;
    if (part.eof) break;
  }
  assert.deepEqual(Buffer.concat(collected), payload);

  // TOCTOU fingerprint mismatch must reject with 409
  await assert.rejects(
    downloadArtifactChunk(project, cited, "dist/app.apk", 0, 16, "stale:0:0:0"),
    { status: 409 }
  );

  // Secret text, dotfiles, keystores, symlinks, hardlinks and uncited files stay blocked
  await assert.rejects(downloadArtifactChunk(project, cited, "dist/config.txt", 0, 1024), { status: 403 });
  await assert.rejects(downloadArtifactChunk(project, cited, ".env", 0, 64), { status: 403 });
  await assert.rejects(downloadArtifactChunk(project, cited, "dist/vault.kdbx", 0, 64), { status: 403 });
  await assert.rejects(downloadArtifactChunk(project, cited, "escape/outside.zip", 0, 64), { status: 403 });
  await assert.rejects(downloadArtifactChunk(project, cited, "dist/hard.zip", 0, 64), { status: 403 });
  await assert.rejects(downloadArtifactChunk(project, "[only](other.apk)", "dist/app.apk", 0, 64), { status: 403 });
});
