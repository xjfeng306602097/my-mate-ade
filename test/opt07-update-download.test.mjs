import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  checkLatestRelease,
  downloadAndVerifyRelease,
  hashFileChunked,
  resolvePlatformArtifactName,
  resolvePublicDownloadUrls,
} from "../dist/version.js";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

function streamRes(chunks, opts = {}) {
  let idx = 0;
  let cancelled = false;
  let pulls = 0;
  return {
    get cancelled() { return cancelled; },
    get pulls() { return pulls; },
    ok: opts.ok ?? true,
    status: opts.status ?? 200,
    url: opts.url ?? "",
    headers: {
      get: (k) => (k.toLowerCase() === "content-length" && opts.contentLength != null ? String(opts.contentLength) : null),
    },
    body: new ReadableStream({
      pull(controller) {
        pulls++;
        if (idx < chunks.length) controller.enqueue(chunks[idx++]);
        else controller.close();
      },
      cancel() {
        cancelled = true;
      },
    }),
    async text() {
      return Buffer.concat(chunks).toString("utf8");
    },
  };
}

test("OPT-07: platform recommendation matches official matrix and actual published assets", async () => {
  assert.equal(resolvePlatformArtifactName("0.9.0", "win32", "x64"), "My-Mate-ADE-0.9.0-Windows-x64.zip");
  assert.equal(resolvePlatformArtifactName("0.9.0", "darwin", "arm64"), "My-Mate-ADE-0.9.0-macOS-arm64.zip");
  assert.equal(resolvePlatformArtifactName("0.9.0", "linux", "x64"), "My-Mate-ADE-0.9.0-Linux-x64.tar.gz");
  // Unbuilt targets MUST NOT be fabricated when publishedAssets is omitted
  assert.equal(resolvePlatformArtifactName("0.9.0", "darwin", "x64"), "");
  assert.equal(resolvePlatformArtifactName("0.9.0", "linux", "arm64"), "");
  assert.equal(resolvePlatformArtifactName("0.9.0", "freebsd", "x64"), "");

  // When publishedAssets explicitly contains Linux-arm64, recommend it
  assert.equal(
    resolvePlatformArtifactName("0.9.0", "linux", "arm64", ["My-Mate-ADE-0.9.0-Linux-arm64.tar.gz"]),
    "My-Mate-ADE-0.9.0-Linux-arm64.tar.gz"
  );
  // When publishedAssets omits Linux-x64, do not recommend it
  const urls = resolvePublicDownloadUrls("acme/ade", "0.9.0", "linux", "x64", ["My-Mate-ADE-0.9.0-Windows-x64.zip"]);
  assert.equal(urls.recommended_available, false);
  assert.equal(urls.recommended_filename, "");
  assert.equal(urls.recommended_url, "");

  // checkLatestRelease uses picked.assets when provided
  const ghFetch = async () =>
    new Response(
      JSON.stringify({
        tag_name: "v99.2.0",
        html_url: "https://github.com/acme/ade/releases/tag/v99.2.0",
        assets: [{ name: "My-Mate-ADE-99.2.0-Windows-x64.zip" }],
      }),
      { status: 200 }
    );
  const winCheck = await checkLatestRelease(ghFetch, "acme/ade", "stable", { platform: "win32", arch: "x64" });
  assert.equal(winCheck.downloads.recommended_available, true);
  assert.equal(winCheck.downloads.recommended_filename, "My-Mate-ADE-99.2.0-Windows-x64.zip");
  const linuxCheck = await checkLatestRelease(ghFetch, "acme/ade", "stable", { platform: "linux", arch: "x64" });
  assert.equal(linuxCheck.downloads.recommended_available, false);
  assert.equal(linuxCheck.downloads.recommended_filename, "");
});

test("OPT-07: hashFileChunked, corrupt cache cleanup, streaming limits, Content-Length check, unsupported platform, and concurrency control", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ade-opt07-dl-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));

  // Unsupported platform rejected cleanly
  await assert.rejects(
    () => downloadAndVerifyRelease({ storeDir: dir, version: "0.9.0", platform: "linux", arch: "arm64" }),
    (err) => err.status === 400 && /暂无官方预构建更新包/.test(err.message)
  );

  // Multi-chunk hash verification
  const payload = Buffer.alloc(4096, 0x5a);
  const digest = sha256(payload);
  const sampleFile = join(dir, "sample.bin");
  writeFileSync(sampleFile, payload);
  assert.deepEqual(await hashFileChunked(sampleFile, 256), { sha256: digest, size: 4096 });

  const filename = "My-Mate-ADE-0.9.0-Windows-x64.zip";
  const sumsBody = `${digest}  ${filename}\n`;

  // Content-Length truncation mismatch rejected and temp file removed
  await assert.rejects(
    () =>
      downloadAndVerifyRelease({
        storeDir: join(dir, "trunc"),
        version: "0.9.0",
        filename,
        fetchFn: async (url) =>
          url.endsWith("/SHA256SUMS.txt")
            ? streamRes([Buffer.from(sumsBody)], { url })
            : streamRes([payload.subarray(0, 100)], { url, contentLength: 4096 }),
      }),
    { status: 502 }
  );
  assert.deepEqual(readdirSync(join(dir, "trunc", "updates", "v0.9.0")), []);

  // Streaming size cap cancels stream early and leaves no temp file
  const bigChunks = Array.from({ length: 50 }, () => Buffer.alloc(64, 0x42));
  const bigRes = streamRes(bigChunks);
  await assert.rejects(
    () =>
      downloadAndVerifyRelease({
        storeDir: join(dir, "cap"),
        version: "0.9.0",
        filename,
        maxBytes: 128,
        fetchFn: async (url) =>
          url.endsWith("/SHA256SUMS.txt") ? streamRes([Buffer.from(sumsBody)], { url }) : bigRes,
      }),
    { status: 400 }
  );
  assert.equal(bigRes.cancelled, true);
  assert.ok(bigRes.pulls <= 4);
  assert.deepEqual(readdirSync(join(dir, "cap", "updates", "v0.9.0")), []);

  // Corrupt cached file + stale sidecar are replaced on redownload
  const cacheStore = join(dir, "cache");
  const verDir = join(cacheStore, "updates", "v0.9.0");
  mkdirSync(verDir, { recursive: true });
  writeFileSync(join(verDir, filename), "corrupted");
  writeFileSync(join(verDir, filename + ".sha256"), `${"f".repeat(64)}  ${filename}\n`);
  const repaired = await downloadAndVerifyRelease({
    storeDir: cacheStore,
    version: "0.9.0",
    filename,
    fetchFn: async (url) =>
      url.endsWith("/SHA256SUMS.txt")
        ? streamRes([Buffer.from(sumsBody)], { url })
        : streamRes([payload], { url, contentLength: payload.length }),
  });
  assert.equal(repaired.reused, undefined);
  assert.equal(repaired.sha256, digest);
  assert.equal(existsSync(repaired.path + ".sha256"), true);

  // Concurrent downloads of same target & source deduplicate to 1 fetch
  const concStore = join(dir, "conc");
  let sumsFetches = 0;
  let archiveFetches = 0;
  let releaseArchive;
  const gate = new Promise((r) => { releaseArchive = r; });
  const slowFetch = async (url) => {
    if (url.endsWith("/SHA256SUMS.txt")) {
      sumsFetches++;
      return streamRes([Buffer.from(sumsBody)], { url });
    }
    archiveFetches++;
    await gate;
    return streamRes([payload], { url, contentLength: payload.length });
  };
  const p1 = downloadAndVerifyRelease({ storeDir: concStore, version: "0.9.0", filename, repo: "acme/ade", fetchFn: slowFetch });
  const p2 = downloadAndVerifyRelease({ storeDir: concStore, version: "0.9.0", filename, repo: "acme/ade", fetchFn: slowFetch });
  // Conflicting source for same target rejected with 409 while in-flight
  await assert.rejects(
    () => downloadAndVerifyRelease({ storeDir: concStore, version: "0.9.0", filename, repo: "other/ade", fetchFn: slowFetch }),
    { status: 409 }
  );
  releaseArchive();
  const [res1, res2] = await Promise.all([p1, p2]);
  assert.equal(sumsFetches, 1);
  assert.equal(archiveFetches, 1);
  assert.equal(res1.sha256, digest);
  assert.equal(res2.sha256, digest);

  // Failed download releases in-flight slot so retry succeeds
  const retryStore = join(dir, "retry");
  let attempt = 0;
  await assert.rejects(
    () =>
      downloadAndVerifyRelease({
        storeDir: retryStore,
        version: "0.9.0",
        filename,
        fetchFn: async () => {
          attempt++;
          return streamRes([], { ok: false, status: 503 });
        },
      }),
    { status: 502 }
  );
  const retried = await downloadAndVerifyRelease({
    storeDir: retryStore,
    version: "0.9.0",
    filename,
    fetchFn: async (url) =>
      url.endsWith("/SHA256SUMS.txt")
        ? streamRes([Buffer.from(sumsBody)], { url })
        : streamRes([payload], { url }),
  });
  assert.equal(attempt, 1);
  assert.equal(retried.sha256, digest);

  // Same-name non-empty directory at cache target is rejected with 409 and preserved untouched (no fetch)
  const dirConflictStore = join(dir, "dir-conflict");
  const conflictVerDir = join(dirConflictStore, "updates", "v0.9.0");
  const conflictTarget = join(conflictVerDir, filename);
  const nestedFile = join(conflictTarget, "nested", "keep.txt");
  const conflictSidecar = `${conflictTarget}.sha256`;
  mkdirSync(join(conflictTarget, "nested"), { recursive: true });
  writeFileSync(nestedFile, "do-not-delete");
  writeFileSync(conflictSidecar, "existing-sidecar");
  let conflictFetches = 0;
  await assert.rejects(
    () =>
      downloadAndVerifyRelease({
        storeDir: dirConflictStore,
        version: "0.9.0",
        filename,
        fetchFn: async (url) => {
          conflictFetches++;
          return url.endsWith("/SHA256SUMS.txt")
            ? streamRes([Buffer.from(sumsBody)], { url })
            : streamRes([payload], { url });
        },
      }),
    (err) => err.status === 409 && /同名目录/.test(err.message)
  );
  assert.equal(conflictFetches, 0);
  assert.equal(lstatSync(conflictTarget).isDirectory(), true);
  assert.equal(readFileSync(nestedFile, "utf8"), "do-not-delete");
  assert.equal(readFileSync(conflictSidecar, "utf8"), "existing-sidecar");

  // Removing the conflicting directory lets a subsequent download succeed cleanly
  rmSync(conflictTarget, { recursive: true, force: true });
  const afterRemoval = await downloadAndVerifyRelease({
    storeDir: dirConflictStore,
    version: "0.9.0",
    filename,
    fetchFn: async (url) =>
      url.endsWith("/SHA256SUMS.txt")
        ? streamRes([Buffer.from(sumsBody)], { url })
        : streamRes([payload], { url, contentLength: payload.length }),
  });
  assert.equal(afterRemoval.sha256, digest);

  // Same-name empty directory and directory created mid-download are both rejected and preserved, with temp files cleaned
  const emptyDirStore = join(dir, "empty-dir");
  const emptyTarget = join(emptyDirStore, "updates", "v0.9.0", filename);
  mkdirSync(emptyTarget, { recursive: true });
  await assert.rejects(
    () => downloadAndVerifyRelease({ storeDir: emptyDirStore, version: "0.9.0", filename, fetchFn: async () => { throw new Error("unexpected fetch"); } }),
    { status: 409 }
  );
  assert.equal(lstatSync(emptyTarget).isDirectory(), true);

  const raceDirStore = join(dir, "race-dir");
  const raceVerDir = join(raceDirStore, "updates", "v0.9.0");
  const raceTarget = join(raceVerDir, filename);
  const raceKeep = join(raceTarget, "keep.txt");
  await assert.rejects(
    () =>
      downloadAndVerifyRelease({
        storeDir: raceDirStore,
        version: "0.9.0",
        filename,
        fetchFn: async (url) => {
          if (url.endsWith("/SHA256SUMS.txt")) return streamRes([Buffer.from(sumsBody)], { url });
          mkdirSync(raceTarget, { recursive: true });
          writeFileSync(raceKeep, "created-mid-download");
          return streamRes([payload], { url, contentLength: payload.length });
        },
      }),
    { status: 409 }
  );
  assert.equal(readFileSync(raceKeep, "utf8"), "created-mid-download");
  assert.deepEqual(readdirSync(raceVerDir), [filename]);

  // Directory junction/symlink at cache target is rejected with 409 without touching the link or its target
  const linkStore = join(dir, "link-conflict");
  const linkVerDir = join(linkStore, "updates", "v0.9.0");
  const externalDir = join(dir, "external-important");
  mkdirSync(linkVerDir, { recursive: true });
  mkdirSync(externalDir, { recursive: true });
  writeFileSync(join(externalDir, "safe.txt"), "intact");
  const linkTarget = join(linkVerDir, filename);
  symlinkSync(externalDir, linkTarget, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(
    () => downloadAndVerifyRelease({ storeDir: linkStore, version: "0.9.0", filename, fetchFn: async () => { throw new Error("unexpected fetch"); } }),
    { status: 409 }
  );
  assert.equal(lstatSync(linkTarget).isSymbolicLink(), true);
  assert.equal(readFileSync(join(externalDir, "safe.txt"), "utf8"), "intact");

  // Same-name directory at .sha256 sidecar path is rejected with 409 and preserved
  const sidecarDirStore = join(dir, "sidecar-dir");
  const sidecarVerDir = join(sidecarDirStore, "updates", "v0.9.0");
  const sidecarDir = join(sidecarVerDir, `${filename}.sha256`);
  mkdirSync(sidecarDir, { recursive: true });
  writeFileSync(join(sidecarDir, "keep.txt"), "keep-sidecar-dir");
  writeFileSync(join(sidecarVerDir, filename), "corrupted");
  await assert.rejects(
    () =>
      downloadAndVerifyRelease({
        storeDir: sidecarDirStore,
        version: "0.9.0",
        filename,
        fetchFn: async (url) =>
          url.endsWith("/SHA256SUMS.txt")
            ? streamRes([Buffer.from(sumsBody)], { url })
            : streamRes([payload], { url }),
      }),
    { status: 409 }
  );
  assert.equal(readFileSync(join(sidecarDir, "keep.txt"), "utf8"), "keep-sidecar-dir");
  assert.equal(readFileSync(join(sidecarVerDir, filename), "utf8"), "corrupted");
});

test("OPT-07: settings UI preserves recommended_filename (e.g. EXE-only release) from update.check to update.download", async () => {
  const exeOnlyCheck = await checkLatestRelease(
    async () =>
      new Response(
        JSON.stringify({
          tag_name: "v99.2.0",
          html_url: "https://github.com/acme/ade/releases/tag/v99.2.0",
          assets: [{ name: "My-Mate-ADE-99.2.0-Windows-x64-Setup.exe" }, { name: "SHA256SUMS.txt" }],
        }),
        { status: 200 }
      ),
    "acme/ade",
    "stable",
    { platform: "win32", arch: "x64" }
  );
  assert.equal(exeOnlyCheck.downloads.recommended_available, true);
  assert.equal(exeOnlyCheck.downloads.recommended_filename, "My-Mate-ADE-99.2.0-Windows-x64-Setup.exe");

  const root = fileURLToPath(new URL("../", import.meta.url));
  const out = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      [
        "const store = new Map();",
        "globalThis.localStorage = { getItem: (k) => store.has(k) ? store.get(k) : null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };",
        "globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });",
        "Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }, configurable: true });",
        "const calls = [];",
        "let nextCheck;",
        "globalThis.window = { addEventListener() {}, removeEventListener() {}, mate: { request: async (method, body) => { calls.push({ method, body }); if (method === 'update.check') return { data: nextCheck }; if (method === 'update.download') return { data: { ok: true, version: body.version, filename: body.filename, sha256: 'a'.repeat(64), size: 1024 } }; return { data: {} }; } } };",
        "const box = { innerHTML: '' };",
        "const nav = { innerHTML: '', querySelectorAll: () => [] };",
        "const area = { innerHTML: '', scrollTop: 0, querySelector: () => null };",
        "const rootEl = { classList: { add() {}, remove() {}, contains: () => false }, querySelector: (sel) => sel === 'nav' ? nav : sel === 'section' ? area : null };",
        "globalThis.document = { visibilityState: 'visible', addEventListener() {}, documentElement: { dataset: {} }, body: { dataset: {}, classList: { add() {}, remove() {}, toggle() {} } }, getElementById: (id) => id === 'settings-page' ? rootEl : id === 'setting-update-box' ? box : id === 'setting-update-channel' ? { value: 'stable' } : id === 'modal' ? { open: true, close() {} } : { hidden: false }, createElement: () => ({}) };",
        "const { openSettings } = await import('./web/settings.js');",
        "openSettings({ s: { version: '0.8.16', rows: [], models: {} }, invoke() {}, notify() {}, render() {}, dialog() {}, controls: { reset() {}, insert() {} }, chooseModel: null, section: 'about' });",
        "nextCheck = { current: '0.8.16', latest: '99.2.0', has_update: true, releases_url: 'https://github.com/acme/ade/releases/tag/v99.2.0', downloads: { recommended_available: true, recommended_filename: 'My-Mate-ADE-99.2.0-Windows-x64-Setup.exe' } };",
        "await rootEl.onclick({ target: { closest: () => ({ dataset: { settingAction: 'check-update' }, disabled: false, textContent: '' }) } });",
        "const htmlExe = box.innerHTML;",
        "const m = /data-version=\"([^\"]+)\"[^>]*data-channel=\"([^\"]+)\"[^>]*data-filename=\"([^\"]+)\"/.exec(htmlExe);",
        "if (!m) throw new Error('missing data-filename in: ' + htmlExe);",
        "await rootEl.onclick({ target: { closest: () => ({ dataset: { settingAction: 'download-update', version: m[1], channel: m[2], filename: m[3] }, disabled: false, textContent: '' }) } });",
        "nextCheck = { current: '0.8.16', latest: '99.2.0', has_update: true, releases_url: 'https://github.com/acme/ade/releases/tag/v99.2.0', downloads: { recommended_available: false, recommended_filename: '' } };",
        "await rootEl.onclick({ target: { closest: () => ({ dataset: { settingAction: 'check-update' }, disabled: false, textContent: '' }) } });",
        "const hasBtnWhenUnavailable = box.innerHTML.includes('data-setting-action=\"download-update\"');",
        "console.log(JSON.stringify({ matchedFilename: m[3], calls, hasBtnWhenUnavailable }));",
      ].join("\n"),
    ],
    { cwd: root, encoding: "utf8" }
  );
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.matchedFilename, "My-Mate-ADE-99.2.0-Windows-x64-Setup.exe");
  assert.deepEqual(parsed.calls[1], {
    method: "update.download",
    body: { version: "99.2.0", channel: "stable", filename: "My-Mate-ADE-99.2.0-Windows-x64-Setup.exe" },
  });
  assert.equal(parsed.hasBtnWhenUnavailable, false);
});
