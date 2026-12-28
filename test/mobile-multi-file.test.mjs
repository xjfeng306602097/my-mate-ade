import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
globalThis.window ??= { mate: {} };

const { attachmentChipsMarkup, planAttachmentQueue } = await import("../web/views.js");
const {
  MAX_FILE_REFERENCES,
  formatFileMention,
  formatFileReferences,
  insertFileReferences,
} = await import("../web/composer.js");

test("Android file chooser forwards MODE_OPEN_MULTIPLE, sets EXTRA_ALLOW_MULTIPLE, and reads ClipData URIs", () => {
  const workspaceJava = readFileSync(
    join(root, "android", "src", "main", "java", "com", "mymate", "ade", "Workspace.java"),
    "utf8"
  );
  const mainActivityJava = readFileSync(
    join(root, "android", "src", "main", "java", "com", "mymate", "ade", "MainActivity.java"),
    "utf8"
  );
  assert.match(workspaceJava, /FileChooserParams\.MODE_OPEN_MULTIPLE/);
  assert.match(workspaceJava, /owner\.pickFile\(callback,\s*allowMultiple\)/);
  assert.match(mainActivityJava, /Intent\.EXTRA_ALLOW_MULTIPLE/);
  assert.match(mainActivityJava, /Intent\.FLAG_GRANT_READ_URI_PERMISSION/);
  assert.match(mainActivityJava, /data\.getClipData\(\)/);
  assert.match(mainActivityJava, /Address\.pickedContentUris\(candidates,\s*allowMultiple\)/);
});

test("planAttachmentQueue accepts multi-file batches up to cap and reports empty, oversized, and overflow files", () => {
  const maxBytes = 1024;
  const files = [
    { name: "a.png", size: 200 },
    { name: "empty.txt", size: 0 },
    { name: "huge.bin", size: 2048 },
    { name: "b.png", size: 300 },
    { name: "c.png", size: 400 },
    { name: "d.png", size: 500 },
    { name: "e.png", size: 600 },
  ];
  // 5 already attached -> only 3 slots left out of 8
  const plan = planAttachmentQueue(5, files, maxBytes, 8);
  assert.deepEqual(
    plan.accepted.map((f) => f.name),
    ["a.png", "b.png", "c.png"]
  );
  assert.deepEqual(plan.emptyNames, ["empty.txt"]);
  assert.deepEqual(plan.oversizeNames, ["huge.bin"]);
  assert.equal(plan.skippedLimit, 2);

  // Already at cap -> accepts 0 and reports skipped
  const full = planAttachmentQueue(8, [{ name: "x.png", size: 100 }], maxBytes, 8);
  assert.equal(full.accepted.length, 0);
  assert.equal(full.skippedLimit, 1);
});

test("attachmentChipsMarkup distinguishes queued, uploading, and ready attachment states", () => {
  const html = attachmentChipsMarkup([
    { uid: "u1", id: "att_1", name: "done.jpg", size: 2048, uploading: false },
    { uid: "u2", id: "", name: "active.jpg", size: 4096, uploading: true, queued: false, progress: 45 },
    { uid: "u3", id: "", name: "next.jpg", size: 8192, uploading: true, queued: true, progress: 0 },
  ]);
  assert.match(html, /done\.jpg[\s\S]*2 KB/);
  assert.match(html, /active\.jpg[\s\S]*45%/);
  assert.match(html, /next\.jpg[\s\S]*等待中/);
});

test("formatFileReferences and insertFileReferences quote spaces, deduplicate, cap at 16, and preserve cursor", () => {
  assert.equal(formatFileMention("src/main.ts"), "@src/main.ts");
  assert.equal(formatFileMention("docs/my spec.md"), '@"docs/my spec.md"');
  assert.equal(formatFileMention("src\\win\\file.ts"), "@src/win/file.ts");
  assert.equal(formatFileMention("@scope/pkg/index.ts"), '@"@scope/pkg/index.ts"');

  const tokens = formatFileReferences([
    { name: "src/a.ts", insert: "@src/a.ts" },
    { name: "docs/my spec.md" },
    "src/a.ts",
    "web/app.js",
  ]);
  assert.deepEqual(tokens, ["@src/a.ts", '@"docs/my spec.md"', "@web/app.js"]);

  const many = Array.from({ length: 24 }, (_, i) => `src/file_${i}.ts`);
  assert.equal(formatFileReferences(many).length, MAX_FILE_REFERENCES);

  const inserted = insertFileReferences("请检查后文", 3, 3, tokens);
  assert.equal(inserted.ok, true);
  assert.equal(inserted.value, '请检查 @src/a.ts @"docs/my spec.md" @web/app.js 后文');
  assert.equal(inserted.value.slice(0, inserted.cursor), '请检查 @src/a.ts @"docs/my spec.md" @web/app.js ');
  assert.equal(inserted.inserted, 3);

  const atStart = insertFileReferences("", 0, 0, ["@src/a.ts", "@src/b.ts"]);
  assert.equal(atStart.ok, true);
  assert.equal(atStart.value, "@src/a.ts @src/b.ts ");
  assert.equal(atStart.cursor, atStart.value.length);

  const overflow = insertFileReferences("x".repeat(7995), 7995, 7995, ["@src/long-file-name.ts"], 8000);
  assert.equal(overflow.ok, false);
  assert.equal(overflow.reason, "overflow");
});

test("web composer, desk, and mobile client wire multi-file selection and upload timeout", () => {
  const appJs = readFileSync(join(root, "web", "app.js"), "utf8");
  const composerJs = readFileSync(join(root, "web", "composer.js"), "utf8");
  const deskJs = readFileSync(join(root, "web", "desk.js"), "utf8");
  const remoteJs = readFileSync(join(root, "web", "remote.js"), "utf8");

  assert.match(appJs, /附加文件（可多选）/);
  assert.match(appJs, /@ 引用项目文件（可多选）/);
  assert.match(appJs, /controls\.pickFiles\(\)/);
  assert.match(appJs, /planAttachmentQueue\(/);
  assert.match(composerJs, /function pickFiles\(/);
  assert.match(composerJs, /aria-multiselectable="true"/);
  assert.match(deskJs, /toggle-select/);
  assert.match(deskJs, /pick-file/);
  assert.match(deskJs, /quote-picks/);
  assert.match(remoteJs, /const upload = method === "attachment\.upload"/);
  assert.match(remoteJs, /preview \|\| upload \|\| method==="artifact\.list" \? 60000/);
});
