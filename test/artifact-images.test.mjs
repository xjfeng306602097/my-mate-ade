import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createCore } from "../dist/core.js";
import { generatedRoot, previewFile, previewGenerated } from "../dist/preview.js";

const picture = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
const link = path => "![生成的图片](<" + path + ">)";
function fixture(t) {
  const home = realpathSync.native(mkdtempSync(join(os.tmpdir(), "ade-image-")));
  t.mock.method(os, "homedir", () => home);
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  const project = join(home, "工作 目录");
  const rel = "outputs/最终 插图.png";
  mkdirSync(join(project, "outputs"), { recursive: true });
  const image = join(project, rel);
  writeFileSync(image, picture, "base64");
  return { home, project, image, rel };
}

test("absolute, file URI, native windows and plain paths open the exact cited project image", async t => {
  const { project, image, rel } = fixture(t);
  const absolute = image.replaceAll("\\", "/");
  const paths = [
    [link(image), image], [link(absolute), absolute],
    ["[下载](" + pathToFileURL(image).href + ")", absolute],
    ["![预览](" + rel + ")", rel],
    ["结果：" + absolute + "。", absolute],
    [link("./" + rel), "./" + rel],
  ];
  if (process.platform === "win32") {
    const lower = absolute[0].toLowerCase() + absolute.slice(1);
    const upper = absolute[0].toUpperCase() + absolute.slice(1);
    const wsl = "/mnt/" + lower[0] + absolute.slice(2);
    for (const path of [lower, upper, wsl, absolute.replace("/outputs/", "/OUTPUTS/")])
      paths.push([link(path), path]);
  }
  for (const [source, path] of paths) {
    const file = await previewFile(project, source, path);
    assert.equal(file.name, "最终 插图.png", source);
    assert.equal(file.content, picture, source);
  }
});

test("attachment aliases resolve only the exact relative copy within the selected project", async t => {
  const { project, rel } = fixture(t);
  for (const prefix of ["attachment:", "sandbox:/mnt/data/"]) {
    const path = prefix + rel;
    const source = link(prefix + encodeURI(rel));
    assert.equal((await previewFile(project, source, path)).content, picture);
    await assert.rejects(previewFile(project, source, rel), { status: 403 });
    const absent = prefix + "最终 插图.png";
    await assert.rejects(previewFile(project, link(absent), absent), { status: 404 });
    for (const suffix of ["../x.png", "C:/x.png", "/outside.png", "dir/../../x.png", ".env/x.png", "//server/a.png"]) {
      const invalid = prefix + suffix;
      await assert.rejects(previewFile(project, link(invalid), invalid), { status: 403 });
    }
  }
});

test("only explicitly cited raster images in known provider output folders qualify for desktop confirmation", async t => {
  const { home, project } = fixture(t);
  for (const folder of [".codex/generated_images", ".gemini/antigravity/brain"]) {
    const root = join(home, folder);
    const file = join(root, "job-123", "render.png");
    const path = file.replaceAll("\\", "/");
    const source = link(path);
    assert.equal(generatedRoot(source, path), root); // Eligibility must not probe disk.
    assert.equal(generatedRoot("未引用", path), undefined);
    mkdirSync(join(root, "job-123"), { recursive: true });
    writeFileSync(file, picture, "base64");
    await assert.rejects(previewFile(project, source, path), { status: 403 });
    await assert.rejects(previewGenerated(source, path, project), { status: 403 });
    await assert.rejects(previewGenerated("未引用", path, root), { status: 403 });
    assert.equal((await previewGenerated(source, path, root)).content, picture);
    assert.equal((await previewGenerated(link(file), file, root)).content, picture);
    assert.equal((await previewGenerated(link(pathToFileURL(file).href), path, root)).content, picture);
    const short = "~/" + folder + "/job-123/render.png";
    assert.equal((await previewGenerated(link(short), short, root)).content, picture);
    const misleading = join(root, "job-123", "fake.png").replaceAll("\\", "/");
    writeFileSync(misleading, "ordinary text");
    await assert.rejects(previewGenerated(link(misleading), misleading, root), { status: 415 });
    for (const relative of ["../other/image.png", ".private/image.png", "key.png", "image.svg", "report.pdf", "notes.txt"]) {
      const value = root.replaceAll("\\", "/") + "/" + relative;
      assert.equal(generatedRoot(link(value), value), undefined);
    }
    const near = root.replaceAll("\\", "/") + "-other/image.png";
    assert.equal(generatedRoot(link(near), near), undefined);
  }
});

test("approved generated images still reject linked folders, hardlinks and alternate roots", async t => {
  const { home, project, image } = fixture(t);
  const root = join(home, ".codex", "generated_images");
  mkdirSync(root, { recursive: true });
  const hard = join(root, "hard.png").replaceAll("\\", "/");
  linkSync(image, hard);
  assert.equal(generatedRoot(link(hard), hard), root);
  await assert.rejects(previewGenerated(link(hard), hard, root), { status: 403 });
  symlinkSync(project, join(root, "redirect"), "junction");
  const nested = join(root, "redirect", "outputs", "最终 插图.png").replaceAll("\\", "/");
  assert.equal(generatedRoot(link(nested), nested), root);
  await assert.rejects(previewGenerated(link(nested), nested, root), { status: 403 });
  // Even a provider's own output directory may have been replaced after confirmation.
  const base = join(home, ".gemini", "antigravity");
  mkdirSync(base, { recursive: true });
  const linked = join(base, "brain");
  const path = join(linked, "render.png").replaceAll("\\", "/");
  assert.equal(generatedRoot(link(path), path), linked);
  writeFileSync(join(project, "render.png"), picture, "base64");
  symlinkSync(project, linked, "junction");
  await assert.rejects(previewGenerated(link(path), path, linked), { status: 403 });
});

test("large generated artwork has a 16 MiB bound while text and PDF limits remain unchanged", async t => {
  const { project, image, rel } = fixture(t);
  truncateSync(image, 8 * 1024 * 1024 + 1);
  const larger = await previewFile(project, link(rel), rel);
  assert.equal(larger.size, 8 * 1024 * 1024 + 1);
  assert.equal(larger.encoding, "base64");
  truncateSync(image, 16 * 1024 * 1024 + 1);
  await assert.rejects(previewFile(project, link(rel), rel), { status: 413 });
  for (const [ext, mime] of [["apng", "image/apng"], ["jfif", "image/jpeg"], ["ico", "image/x-icon"]]) {
    const name = "result." + ext;
    writeFileSync(join(project, name), picture, "base64");
    assert.equal((await previewFile(project, link(name), name)).mime, mime);
  }
});

test("automatic previews stay inside the workspace and external image approval is scoped to one saved reply and click", async t => {
  let core;
  t.after(() => core?.stop()); // Close SQLite before the fixture removes its Windows directory.
  const { home, project, rel } = fixture(t);
  const output = join(home, ".codex", "generated_images", "turn-1");
  mkdirSync(output, { recursive: true });
  const path = join(output, "render.png").replaceAll("\\", "/");
  writeFileSync(path, picture, "base64");
  const text = [link(rel), link(path)].join("\n\n");
  core = createCore(join(home, "store"), async () => ({ threadId: "thread", text }),
    async () => [{ id: "codex", available: true }]);
  await core.scan();
  const workspace_id = core.workspaces.add(project).id;
  const { session } = await core.dispatch("session.create", {
    provider: "codex", workspace_id, prompt: "生成图片", request_id: "image",
  });
  await settle();
  const id = session.session_id;
  const { events } = (await core.dispatch("session.get", { id })).session;
  const sequence = events.find(e => e.kind === "assistant").sequence;
  const read = (body, access) => core.dispatch("artifact.preview", { id, sequence, path, ...body }, access);
  const confirmations = [], thumbnails = [];
  const access = {
    confirmGenerated: async file => { confirmations.push(file); return true; },
    thumbnail: file => { thumbnails.push(file.name); return { ...file, content: "AQID", size: 3 }; },
  };
  assert.equal((await read({ path: rel, thumbnail: true }, access)).content, "AQID");
  await assert.rejects(read({ thumbnail: true }, access));
  await assert.rejects(read({ path: path + ".png" }, access));
  await assert.rejects(read({ sequence: 1 }, access));
  await assert.rejects(read({ confirmGenerated: true, approvedRoot: output }), { status: 403 });
  assert.deepEqual(thumbnails, ["最终 插图.png"]);
  assert.deepEqual(confirmations, []);
  assert.equal((await read({}, access)).content, picture);
  assert.deepEqual(confirmations, [path]);
  await assert.rejects(read({}, { confirmGenerated: async () => false }), { status: 403 });
  await assert.rejects(read({}, { confirmGenerated: async () => {
    core.workspaces.remove(workspace_id);
    return true;
  } }));
});

test("team image previews require an exact reference from the completed implementation step", async t => {
  let core;
  t.after(() => core?.stop());
  const { home, project, rel } = fixture(t);
  const writer = Promise.withResolvers();
  const preview = link(rel);
  const run = async turn => {
    const text = turn.provider === "codex" ? JSON.stringify({ criteria: [{ id: "c", title: preview }] })
      : turn.provider === "claude" ? JSON.stringify({ checks: [{ id: "c", status: "passed", evidence: preview }] })
      : await writer.promise;
    return { text, threadId: "job" };
  };
  core = createCore(join(home, "store"), run,
    async () => ["codex", "antigravity", "claude"].map(id => ({ id, available: true })));
  await core.scan();
  const { session } = await core.dispatch("session.create", {
    workspace_id: core.workspaces.add(project).id, provider: "codex", prompt: preview, request_id: "collaboration",
    team: { writer: { provider: "antigravity" }, reviewer: { provider: "claude" }, auto: false },
  });
  await settle();
  const id = session.session_id;
  const [plan, write, review] = (await core.dispatch("session.get", { id })).session.team.steps;
  const read = changes => core.dispatch("artifact.preview", { id, team_step: write.id, path: rel, ...changes });
  await assert.rejects(read(), { status: 403 });
  writer.resolve(preview);
  await settle();
  assert.equal((await read()).content, picture);
  await assert.rejects(read({ team_step: plan.id }), { status: 403 });
  await assert.rejects(read({ team_step: review.id }), { status: 403 });
  await assert.rejects(read({ path: "other.png" }), { status: 403 });
  await assert.rejects(read({ sequence: 1 }), { status: 400 });
});
