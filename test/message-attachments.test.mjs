import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
globalThis.window ??= { mate: {} };

const {
  attachmentChipsMarkup,
  message,
  messageAttachmentsMarkup,
  splitUserAttachmentDisplay,
  workflow,
} = await import("../web/views.js");
const {
  attachmentThumbKey,
  attachmentThumbSource,
  cachedAttachmentThumb,
  rememberAttachmentThumb,
} = await import("../web/preview.js");
const {
  describeAttachments,
  readAttachmentForPreview,
  uploadAttachment,
} = await import("../dist/composer.js");
const { createCore } = await import("../dist/core.js");
const { phoneMethods } = await import("../dist/phone/index.js");

// Minimal valid 1x1 PNG bytes
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);
const PDF_MIN = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n", "latin1");

function uploadSimple(storeDir, name, mime, buf, clientId = "desktop") {
  return uploadAttachment(
    storeDir,
    {
      name,
      mime,
      total_size: buf.length,
      offset: 0,
      chunk: buf.toString("base64"),
      done: true,
    },
    clientId
  ).attachment;
}

test("composer attachment upload, describe, preview, client isolation, and remote secret guard", () => {
  const dir = mkdtempSync(join(tmpdir(), "ade-msg-att-"));
  try {
    const png = uploadSimple(dir, "screenshot.png", "application/octet-stream", PNG_1X1, "mobile:dev-1");
    assert.equal(png.is_image, true);
    assert.equal(png.mime, "image/png");
    assert.equal(png.is_text, false);

    const svgBuf = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>', "utf8");
    const svg = uploadSimple(dir, "icon.svg", "application/octet-stream", svgBuf, "mobile:dev-1");
    assert.equal(svg.is_image, true);
    assert.equal(svg.is_text, true);
    assert.equal(svg.mime, "image/svg+xml");

    const pdf = uploadSimple(dir, "spec.pdf", "application/octet-stream", PDF_MIN, "mobile:dev-1");
    assert.equal(pdf.is_image, false);
    assert.equal(pdf.mime, "application/pdf");

    const txtBuf = Buffer.from("line 1\nline 2\nline 3", "utf8");
    const txt = uploadSimple(dir, "notes.ts", "application/octet-stream", txtBuf, "mobile:dev-1");
    assert.equal(txt.is_text, true);
    assert.equal(txt.lines, 3);

    const zipBuf = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0x00, 0x00]);
    const zip = uploadSimple(dir, "archive.zip", "application/zip", zipBuf, "mobile:dev-1");
    assert.equal(zip.is_image, false);
    assert.equal(zip.is_text, false);

    // Uncommitted draft preview enforces uploader ownership when requireClient=true
    const draftPreview = readAttachmentForPreview(dir, png.id, { clientId: "mobile:dev-1", requireClient: true });
    assert.equal(draftPreview.mime, "image/png");
    assert.equal(draftPreview.encoding, "base64");
    assert.equal(Buffer.from(draftPreview.content, "base64").equals(PNG_1X1), true);

    assert.throws(
      () => readAttachmentForPreview(dir, png.id, { clientId: "mobile:dev-2", requireClient: true }),
      /无权访问此附件/
    );

    // describeAttachments returns EntryAttachment metadata and persists committed=true
    const described = describeAttachments([png.id, txt.id, pdf.id, svg.id], dir, "mobile:dev-1");
    assert.equal(described.length, 4);
    assert.deepEqual(
      described.map((a) => ({ id: a.id, name: a.name, is_image: !!a.is_image, is_text: !!a.is_text })),
      [
        { id: png.id, name: "screenshot.png", is_image: true, is_text: false },
        { id: txt.id, name: "notes.ts", is_image: false, is_text: true },
        { id: pdf.id, name: "spec.pdf", is_image: false, is_text: false },
        { id: svg.id, name: "icon.svg", is_image: true, is_text: true },
      ]
    );
    const meta = JSON.parse(readFileSync(join(dir, "attachments", png.id, "meta.json"), "utf8"));
    assert.equal(meta.committed, true);

    // PDF, SVG, text preview; unsupported binary returns 415
    assert.equal(readAttachmentForPreview(dir, pdf.id, { requireClient: false }).mime, "application/pdf");
    assert.equal(readAttachmentForPreview(dir, svg.id, { requireClient: false }).mime, "image/svg+xml");
    assert.equal(readAttachmentForPreview(dir, txt.id, { requireClient: false }).content, "line 1\nline 2\nline 3");
    assert.throws(() => readAttachmentForPreview(dir, zip.id, { requireClient: false }), /暂不支持在线预览/);

    // Remote secret protection on text preview
    const secretBuf = Buffer.from("api_key = 'sk-1234567890abcdefghijklmnop'\n", "utf8");
    const secretFile = uploadSimple(dir, "config.txt", "text/plain", secretBuf, "desktop");
    assert.doesNotThrow(() => readAttachmentForPreview(dir, secretFile.id, { clientId: "desktop", remote: false }));
    assert.throws(
      () => readAttachmentForPreview(dir, secretFile.id, { clientId: "mobile:dev-1", requireClient: false, remote: true }),
      /访问密钥/
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("core session and workflow persist attachments and enforce attachment.preview boundaries", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ade-core-att-"));
  const fakeAgents = [{ id: "codex", name: "Codex", available: true, status: "ready" }];
  const fakeRun = async (_turn, emit) => {
    emit?.({ type: "delta", text: "收到附件。" });
    return { text: "收到附件。", thread: "t1" };
  };
  const core = createCore(dir, fakeRun, async () => fakeAgents, undefined, { triggerScheduler: false });
  t.after(() => {
    core.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  await core.scan();

  // Upload two files from phone-1
  const upImg = await core.dispatch(
    "attachment.upload",
    { name: "ui.png", mime: "image/png", total_size: PNG_1X1.length, offset: 0, chunk: PNG_1X1.toString("base64"), done: true },
    { clientId: "mobile:phone-1" }
  );
  const txtBuf = Buffer.from("export const ok = true;\n", "utf8");
  const upTxt = await core.dispatch(
    "attachment.upload",
    { name: "check.ts", mime: "text/plain", total_size: txtBuf.length, offset: 0, chunk: txtBuf.toString("base64"), done: true },
    { clientId: "mobile:phone-1" }
  );
  const upOther = await core.dispatch(
    "attachment.upload",
    { name: "other.png", mime: "image/png", total_size: PNG_1X1.length, offset: 0, chunk: PNG_1X1.toString("base64"), done: true },
    { clientId: "mobile:phone-2" }
  );

  // Unbound draft preview works for uploader, rejected for other client
  const draftOk = await core.dispatch(
    "attachment.preview",
    { attachment_id: upImg.attachment.id },
    { clientId: "mobile:phone-1" }
  );
  assert.equal(draftOk.mime, "image/png");
  await assert.rejects(
    () => core.dispatch("attachment.preview", { attachment_id: upImg.attachment.id }, { clientId: "mobile:phone-2" }),
    /无权访问此附件/
  );

  // Create session with attachments
  const created = await core.dispatch(
    "session.create",
    {
      request_id: "req-att-session-1",
      provider: "codex",
      prompt: "请看这张图和代码\n\n📎 ui.png (68 B) · check.ts (24 B)",
      attachments: [upImg.attachment.id, upTxt.attachment.id],
    },
    { clientId: "mobile:phone-1" }
  );
  const sid = created.session.session_id;
  const userEntry = created.session.events.find((e) => e.kind === "user");
  assert.ok(userEntry);
  assert.equal(userEntry.attachments?.length, 2);
  assert.equal(userEntry.attachments[0].id, upImg.attachment.id);
  assert.equal(userEntry.attachments[0].is_image, true);
  assert.equal(userEntry.attachments[1].id, upTxt.attachment.id);
  assert.equal(userEntry.attachments[1].is_text, true);

  // Re-fetch via session.get preserves attachments
  const fetched = await core.dispatch("session.get", { id: sid }, { clientId: "desktop" });
  assert.equal(fetched.session.events[0].attachments?.length, 2);

  // Cross-device attachment.preview bound to session + sequence succeeds (desktop & thumbnail callback)
  let thumbCalled = false;
  const thumbRes = await core.dispatch(
    "attachment.preview",
    { id: sid, sequence: userEntry.sequence, attachment_id: upImg.attachment.id, thumbnail: true },
    {
      clientId: "desktop",
      thumbnail: (f) => {
        thumbCalled = true;
        return { ...f, mime: "image/jpeg" };
      },
    }
  );
  assert.equal(thumbCalled, true);
  assert.equal(thumbRes.mime, "image/jpeg");

  // Without access.thumbnail (headless), small raster falls back to bounded original bytes
  const fallbackThumb = await core.dispatch(
    "attachment.preview",
    { id: sid, sequence: userEntry.sequence, attachment_id: upImg.attachment.id, thumbnail: true },
    { clientId: "mobile:phone-2" }
  );
  assert.equal(fallbackThumb.mime, "image/png");

  // Unbound attachment ID on this session/sequence is rejected with 403
  await assert.rejects(
    () =>
      core.dispatch(
        "attachment.preview",
        { id: sid, sequence: userEntry.sequence, attachment_id: upOther.attachment.id },
        { clientId: "mobile:phone-2" }
      ),
    /只能预览该会话消息中实际附加的文件/
  );

  // Workflow creation persists attachments and allows workflow-bound preview
  const wfRes = await core.dispatch(
    "workflow.create",
    {
      request_id: "req-att-wf-1",
      provider: "codex",
      goal: "按图实现页面\n\n📎 ui.png (68 B)",
      attachments: [upImg.attachment.id],
    },
    { clientId: "mobile:phone-1" }
  );
  assert.equal(wfRes.workflow.attachments?.length, 1);
  assert.equal(wfRes.workflow.attachments[0].id, upImg.attachment.id);
  const wfPreview = await core.dispatch(
    "attachment.preview",
    { id: wfRes.workflow.id, attachment_id: upImg.attachment.id },
    { clientId: "desktop" }
  );
  assert.equal(wfPreview.mime, "image/png");
  await assert.rejects(
    () =>
      core.dispatch(
        "attachment.preview",
        { id: wfRes.workflow.id, attachment_id: upOther.attachment.id },
        { clientId: "desktop" }
      ),
    /只能预览该工作流中实际附加的文件/
  );
});

test("views render user message images, files, attachment-only bubbles, legacy markers, and draft thumbnails", () => {
  const dataUrl = "data:image/png;base64," + PNG_1X1.toString("base64");
  const attImg = { id: "att_0123456789abcdef0123456789abcdef", name: "paseo.png", mime: "image/png", size: 2048, is_image: true };
  const attPdf = { id: "att_fedcba9876543210fedcba9876543210", name: "spec.pdf", mime: "application/pdf", size: 512000 };
  const attCode = { id: "att_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", name: "app.ts", mime: "text/plain", size: 1200, is_text: true, lines: 42 };

  // Strip exact suffix when structured attachments exist
  const splitWithProse = splitUserAttachmentDisplay({
    text: "帮我参考这个界面\n\n📎 paseo.png (2 KB) · spec.pdf (500 KB)",
    attachments: [attImg, attPdf],
  });
  assert.equal(splitWithProse.text, "帮我参考这个界面");
  assert.equal(splitWithProse.attachments.length, 2);

  // Attachment-only message strips suffix to empty prose
  const splitOnly = splitUserAttachmentDisplay({
    text: "📎 paseo.png (2 KB)",
    attachments: [attImg],
  });
  assert.equal(splitOnly.text, "");
  assert.equal(splitOnly.attachments.length, 1);

  // Legacy message without structured attachments still parses cleanly
  const splitLegacy = splitUserAttachmentDisplay({
    text: "看看日志\n\n📎 error.log (12.5 KB) · screen.jpg (200 KB)",
  });
  assert.equal(splitLegacy.text, "看看日志");
  assert.equal(splitLegacy.attachments.length, 2);
  assert.equal(splitLegacy.attachments[0].legacy, true);
  assert.equal(splitLegacy.attachments[1].is_image, true);

  // Cached thumbnail renders inline immediately in message bubble
  rememberAttachmentThumb(attImg.id, dataUrl, attachmentThumbKey(attImg.name, "2 KB"));
  assert.equal(cachedAttachmentThumb(attImg.id), dataUrl);

  const msgHtml = message(
    { session_id: "ade_1", provider: "codex", events: [] },
    {
      sequence: 1,
      created_at: new Date().toISOString(),
      kind: "user",
      text: "参考这两份资料\n\n📎 paseo.png (2 KB) · spec.pdf (500 KB) · app.ts (1.2 KB)",
      attachments: [attImg, attPdf, attCode],
    }
  );
  assert.match(msgHtml, /<div class="prose">参考这两份资料<\/div>/);
  assert.doesNotMatch(msgHtml, /📎 paseo\.png/);
  assert.match(msgHtml, /class="msg-att-images single"/);
  assert.match(msgHtml, /data-do="preview-attachment"/);
  assert.match(msgHtml, /data-seq="1"/);
  assert.match(msgHtml, new RegExp(attImg.id));
  assert.match(msgHtml, /<img src="data:image\/png;base64,/);
  assert.match(msgHtml, /tone-pdf"[^>]*>PDF</);
  assert.match(msgHtml, /tone-code"[^>]*>TS</);
  assert.match(msgHtml, /42 行/);

  // Attachment-only message omits empty .prose element
  const onlyHtml = message(
    { session_id: "ade_1", provider: "codex", events: [] },
    {
      sequence: 2,
      created_at: new Date().toISOString(),
      kind: "user",
      text: "📎 paseo.png (2 KB)",
      attachments: [attImg],
    }
  );
  assert.doesNotMatch(onlyHtml, /<div class="prose">/);
  assert.match(onlyHtml, /class="msg-attachments"/);

  // Workflow view renders workflow-bound attachments
  const wfHtml = workflow({
    detail: {
      id: "wf_1",
      objective: "按图开发\n\n📎 paseo.png (2 KB)",
      attachments: [attImg],
      provider: "codex",
      status: "generating",
      actions: [],
      nodes: [],
      completed_steps: 0,
    },
    plan: { nodes: [], selected: "", dirty: false },
    permissions: [],
    responding: new Set(),
  });
  assert.match(wfHtml, /data-workflow-id="wf_1"/);
  assert.doesNotMatch(wfHtml, /📎 paseo\.png/);

  // Draft chip shows image thumbnail with fallback dimensions, clear remove tooltip, and multi-file clear button
  const chipHtml = attachmentChipsMarkup([
    { uid: "u1", id: attImg.id, name: "paseo.png", size: 2048, thumb: dataUrl, uploading: false },
  ]);
  assert.match(chipHtml, /class="att-chip att-image"/);
  assert.match(chipHtml, /data-do="preview-draft-attachment"/);
  assert.match(chipHtml, /<img class="att-thumb" src="data:image\/png;base64,[^"]+" width="24" height="24"/);
  assert.match(chipHtml, /class="att-remove"[^>]*title="移除附件"/);
  assert.doesNotMatch(chipHtml, /data-do="clear-attachments"/);

  const multiChipHtml = attachmentChipsMarkup([
    { uid: "u1", id: attImg.id, name: "paseo.png", size: 2048, thumb: dataUrl, uploading: false },
    { uid: "u2", id: attPdf.id, name: "spec.pdf", size: 512000, thumb: "", uploading: false },
  ]);
  assert.match(multiChipHtml, /data-do="clear-attachments"/);
  assert.match(multiChipHtml, /清空 \(2\)/);

  // Thumbnail URL sanitizer rejects unsafe schemes and accepts SVG/raster
  assert.equal(attachmentThumbSource({ mime: "image/png", encoding: "base64", content: PNG_1X1.toString("base64") })?.startsWith("data:image/png;base64,"), true);
  assert.equal(attachmentThumbSource({ mime: "image/svg+xml", encoding: "utf8", content: "<svg></svg>" })?.startsWith("data:image/svg+xml;charset=utf-8,"), true);
  assert.equal(attachmentThumbSource({ mime: "text/html", encoding: "utf8", content: "<script>alert(1)</script>" }), undefined);
  assert.equal(messageAttachmentsMarkup([attImg, { ...attImg, id: "att_22222222222222222222222222222222", name: "b.png" }], 3).includes("msg-att-images multi"), true);
});

test("openPreview exposes draft attachment remove button on both loaded and unpreviewable files", async (t) => {
  const prevDoc = globalThis.document;
  function makeNode(tag) {
    const node = {
      tagName: tag.toUpperCase(),
      className: "",
      textContent: "",
      innerHTML: "",
      title: "",
      open: false,
      attrs: {},
      children: [],
      style: {},
      classList: {
        add(...cls) {
          node.className = [node.className, ...cls].filter(Boolean).join(" ");
        },
      },
      setAttribute(k, v) { node.attrs[k] = String(v); },
      append(...items) {
        for (const item of items) {
          const idx = node.children.indexOf(item);
          if (idx >= 0) node.children.splice(idx, 1);
          node.children.push(item);
        }
      },
      insertBefore(item, ref) {
        const idx = node.children.indexOf(item);
        if (idx >= 0) node.children.splice(idx, 1);
        const at = node.children.indexOf(ref);
        if (at >= 0) node.children.splice(at, 0, item);
        else node.children.push(item);
      },
      replaceChildren(...items) { node.children = [...items]; },
      showModal() { node.open = true; },
      close() { node.open = false; },
      remove() { node.removed = true; },
      scrollTo() {},
      get lastElementChild() { return node.children[node.children.length - 1]; },
    };
    return node;
  }
  const appended = [];
  globalThis.document = {
    createElement: makeNode,
    body: { append(el) { appended.push(el); } },
  };
  t.after(() => {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  });
  const { openPreview } = await import("../web/preview.js");

  // Even when a draft binary (.apk) fails preview, header still exposes viewer-remove and invokes onRemove
  let removed = 0;
  await openPreview(
    "My-Mate-ADE-0.8.15-debug.apk",
    async () => { throw new Error("暂不支持此文件格式，请在电脑上查看。"); },
    { onRemove: () => { removed++; }, removeLabel: "移除附件" }
  );
  const dialog = appended.at(-1);
  const header = dialog.children[0];
  const removeBtn = header.children.find((c) => c.className === "viewer-remove");
  assert.ok(removeBtn, "expected viewer-remove button in preview header");
  assert.equal(removeBtn.title, "移除附件");
  removeBtn.onclick();
  assert.equal(removed, 1);
  assert.equal(dialog.open, false);
});

test("mobile transport, main guardTransfer, and stylesheets wire attachment previews", () => {
  assert.equal(phoneMethods.has("attachment.preview"), true);
  const mobileTs = readFileSync(join(root, "src", "phone", "mobile.ts"), "utf8");
  const mainTs = readFileSync(join(root, "src", "main.ts"), "utf8");
  const remoteJs = readFileSync(join(root, "web", "remote.js"), "utf8");
  const appJs = readFileSync(join(root, "web", "app.js"), "utf8");
  const chatCss = readFileSync(join(root, "web", "chat.css"), "utf8");
  const composerCss = readFileSync(join(root, "web", "composer.css"), "utf8");
  const previewCss = readFileSync(join(root, "web", "preview.css"), "utf8");
  const themeCss = readFileSync(join(root, "web", "theme.css"), "utf8");

  assert.match(mobileTs, /"attachment\.preview"/);
  assert.match(mainTs, /method === "attachment\.preview".*attachmentGuard/);
  assert.match(remoteJs, /method === "attachment\.preview"/);
  assert.match(appJs, /case "clear-attachments":/);
  assert.match(appJs, /onRemove:\s*\(\)\s*=>\s*removeDraftAttachment\(uid\)/);
  assert.match(appJs, /await controls\.ensureReady\(\)/);
  assert.match(chatCss, /\.msg-attachments\b/);
  assert.match(chatCss, /\.msg-att-img\b/);
  assert.match(chatCss, /\.msg-att-file\b/);
  assert.match(composerCss, /\.att-thumb\b/);
  assert.match(composerCss, /\.att-chip-open\b/);
  assert.match(composerCss, /\.att-clear\b/);
  assert.match(previewCss, /\.viewer-remove\b/);
  assert.match(themeCss, /\.msg-att-img, \.msg-att-file/);
  assert.match(themeCss, /\.viewer-remove\b/);
});
