import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AdapterStore,
  commandInPath,
  extractTarGzSafely,
  extractTarXzSafely,
  parseTarVerboseLine,
  probeTarXzSupport,
} from "../dist/adapters.js";

function chunkedResponse(chunks, opts = {}) {
  let idx = 0;
  let cancelled = false;
  let pulls = 0;
  return {
    get cancelled() { return cancelled; },
    get pulls() { return pulls; },
    ok: opts.ok ?? true,
    status: opts.status ?? 200,
    url: opts.url ?? "https://cdn.example.invalid/agent.exe",
    headers: {
      get: (k) => (k.toLowerCase() === "content-length" && opts.contentLength != null ? String(opts.contentLength) : null),
    },
    body: new ReadableStream({
      pull(controller) {
        pulls++;
        if (opts.failAtPull === pulls) {
          controller.error(new Error("simulated stream reset"));
          return;
        }
        if (idx < chunks.length) controller.enqueue(chunks[idx++]);
        else controller.close();
      },
      cancel() {
        cancelled = true;
      },
    }, { highWaterMark: 0 }),
  };
}

async function seedRawPreset(store, version = "1.0.0") {
  await store.syncOfficialRegistry(async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      agents: [
        {
          id: "stream-agent",
          name: "Stream Agent",
          version,
          distribution: {
            binary: {
              "windows-x86_64": { archive: "https://example.invalid/stream-agent.exe", cmd: "stream-agent.exe" },
              "darwin-aarch64": { archive: "https://example.invalid/stream-agent.bin", cmd: "stream-agent.bin" },
              "linux-x86_64": { archive: "https://example.invalid/stream-agent.bin", cmd: "stream-agent.bin" },
            },
          },
        },
      ],
    }),
  }));
}

test("OPT-04: parseTarVerboseLine parses GNU, BusyBox, and bsdtar listings and fails closed on forbidden/unparseable lines", () => {
  // GNU tar (ISO & seconds & timezone)
  assert.deepEqual(parseTarVerboseLine("-rwxr-xr-x root/root   1048576 2026-12-18 07:43 bin/agent"), { type: "-", kind: "file", size: 1048576 });
  assert.deepEqual(parseTarVerboseLine("-rw-r--r-- 0/0 42 2026-12-18 07:43:05.123 +0000 README.md"), { type: "-", kind: "file", size: 42 });
  assert.deepEqual(parseTarVerboseLine("drwxr-xr-x root/root         0 2026-12-18 07:43 bin/"), { type: "d", kind: "dir", size: 0 });
  // bsdtar (English, CJK Windows locale, year instead of time, day-first)
  assert.deepEqual(parseTarVerboseLine("-rw-rw-rw-  0 0      0          12 12月 18 07:43 sub/a b.txt"), { type: "-", kind: "file", size: 12 });
  assert.deepEqual(parseTarVerboseLine("-rwxr-xr-x  0 root   wheel   81920 Dec 18  2025 bin/tool"), { type: "-", kind: "file", size: 81920 });
  assert.deepEqual(parseTarVerboseLine("-rw-r--r--  1 1000   1000        0 18 Dec 07:43 empty.txt"), { type: "-", kind: "file", size: 0 });
  // Forbidden types
  for (const line of [
    "lrwxrwxrwx 0 root root 0 Dec 18 07:43 link -> /etc/passwd",
    "hrw-r--r-- root/root 0 2026-12-18 07:43 hard link to real",
    "brw-rw---- 0 root disk 8, 0 Dec 18 07:43 dev",
    "crw-rw-rw- root/root 1, 3 2026-12-18 07:43 null",
    "prw-r--r-- 0 root root 0 Dec 18 07:43 fifo",
    "srwxrwxrwx 0 root root 0 Dec 18 07:43 sock",
  ]) {
    assert.equal(parseTarVerboseLine(line)?.kind, "forbidden", `expected forbidden: ${line}`);
  }
  // Unparseable or overflow size fails closed (null)
  assert.equal(parseTarVerboseLine("-rw-r--r-- totally-malformed-line"), null);
  assert.equal(parseTarVerboseLine("garbage output"), null);
  assert.equal(parseTarVerboseLine("-rw-r--r-- root/root 99999999999999999999 2026-12-18 07:43 bomb"), null);
});

test("OPT-04: extractTarGzSafely / extractTarXzSafely extract valid archives and reject corrupt/empty archives with explicit skip on restricted host", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ade-opt04-tar-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));

  await t.test("tar.gz extraction", (st) => {
    if (!commandInPath("tar")) {
      st.skip("tar command unavailable");
      return;
    }
    const src = join(dir, "src");
    mkdirSync(join(src, "bin"), { recursive: true });
    writeFileSync(join(src, "bin", "hello.txt"), "ok-gz");
    const tgz = join(dir, "ok.tar.gz");
    execFileSync("tar", ["-czf", tgz, "-C", src, "."]);
    const out = join(dir, "out-gz");
    mkdirSync(out, { recursive: true });
    extractTarGzSafely(readFileSync(tgz), out);
    assert.equal(readFileSync(join(out, "bin", "hello.txt"), "utf8"), "ok-gz");

    assert.throws(() => extractTarGzSafely(Buffer.from("not-a-gzip"), join(dir, "bad-gz-missing")), /ENOENT|无法读取/);
    const badOut = join(dir, "bad-gz");
    mkdirSync(badOut, { recursive: true });
    assert.throws(() => extractTarGzSafely(Buffer.from("not-a-gzip"), badOut), /无法读取/);
  });

  await t.test("tar.xz extraction", (st) => {
    const probe = probeTarXzSupport();
    if (probe.status !== "supported") {
      st.skip(`tar.xz ${probe.status}${probe.reason ? ": " + probe.reason : ""}`);
      return;
    }
    const src = join(dir, "src-xz");
    mkdirSync(join(src, "bin"), { recursive: true });
    writeFileSync(join(src, "bin", "hello.txt"), "ok-xz");
    const txz = join(dir, "ok.tar.xz");
    execFileSync("tar", ["-cJf", txz, "-C", src, "."]);
    const out = join(dir, "out-xz");
    mkdirSync(out, { recursive: true });
    extractTarXzSafely(readFileSync(txz), out);
    assert.equal(readFileSync(join(out, "bin", "hello.txt"), "utf8"), "ok-xz");
  });
});

test("OPT-04: installPreset enforces streaming size limits, cleans up aborted streams, preserves old version, and recovers from swap failure/crash", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ade-opt04-inst-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  const store = new AdapterStore(join(dir, "store"));
  await seedRawPreset(store, "1.0.0");

  // 1. Streaming overflow cancels early and leaves zero staging directories
  const hugeChunks = Array.from({ length: 100 }, () => Buffer.alloc(64, 0x41));
  const overflowRes = chunkedResponse(hugeChunks);
  await assert.rejects(
    () => store.installPreset("stream-agent", { fetchBinary: async () => overflowRes, maxDownloadBytes: 128 }),
    /安全上限/
  );
  assert.equal(overflowRes.cancelled, true);
  assert.ok(overflowRes.pulls <= 4, `expected early abort, got ${overflowRes.pulls} pulls`);
  const binRoot = join(dir, "store", "adapters", "bin");
  assert.deepEqual(existsSync(binRoot) ? readdirSync(binRoot) : [], []);

  // 2. Content-Length pre-check rejects & cancels before reading
  const clRes = chunkedResponse([Buffer.from("MZ\x90\x00")], { contentLength: 9999 });
  await assert.rejects(
    () => store.installPreset("stream-agent", { fetchBinary: async () => clRes, maxDownloadBytes: 128 }),
    /安全上限/
  );
  assert.equal(clRes.cancelled, true);
  assert.equal(clRes.pulls, 0);

  // 3. Initial v1 install succeeds
  const v1Bytes = Buffer.from("MZ\x90\x00v1-binary");
  const r1 = await store.installPreset("stream-agent", {
    fetchBinary: async () => chunkedResponse([v1Bytes]),
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.previous_version_preserved, undefined);
  assert.equal(readFileSync(r1.binary_path, "utf8"), "MZ\x90\x00v1-binary");

  // 4. Mid-stream error during v2 upgrade leaves v1 untouched and cleans staging
  await seedRawPreset(store, "2.0.0");
  await assert.rejects(
    () =>
      store.installPreset("stream-agent", {
        fetchBinary: async () => chunkedResponse([Buffer.from("MZ\x90\x00part"), Buffer.from("more")], { failAtPull: 2 }),
      }),
    /simulated stream reset/
  );
  assert.equal(readFileSync(r1.binary_path, "utf8"), "MZ\x90\x00v1-binary");
  assert.deepEqual(readdirSync(binRoot).filter((n) => n.includes(".stage-")), []);

  // 5. Swap failure on second rename rolls back to v1 intact
  let renameCount = 0;
  const v2Bytes = Buffer.from("MZ\x90\x00v2-binary");
  await assert.rejects(
    () =>
      store.installPreset("stream-agent", {
        fetchBinary: async () => chunkedResponse([v2Bytes]),
        fsOps: {
          renameSync(from, to) {
            renameCount++;
            if (renameCount === 2) {
              const err = new Error("EBUSY simulated");
              err.code = "EBUSY";
              throw err;
            }
            return renameSync(from, to);
          },
        },
      }),
    /EBUSY simulated/
  );
  assert.equal(readFileSync(r1.binary_path, "utf8"), "MZ\x90\x00v1-binary");
  assert.deepEqual(readdirSync(binRoot).filter((n) => n.includes(".stage-") || n.includes(".bak-")), []);

  // 6. Successful v2 upgrade preserves v1 in .prev
  const r2 = await store.installPreset("stream-agent", {
    fetchBinary: async () => chunkedResponse([v2Bytes]),
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.previous_version_preserved, true);
  assert.equal(readFileSync(r2.binary_path, "utf8"), "MZ\x90\x00v2-binary");
  const prevDir = join(binRoot, "stream-agent.prev");
  assert.equal(existsSync(prevDir), true);
  const prevMeta = JSON.parse(readFileSync(join(prevDir, ".managed.json"), "utf8"));
  assert.equal(prevMeta.version, "1.0.0");

  // 7. Simulated mid-swap crash (target dir missing while .prev exists) auto-recovers on reload/list
  rmSync(join(binRoot, "stream-agent"), { recursive: true, force: true });
  const reloaded = new AdapterStore(join(dir, "store"));
  const recoveredPreset = reloaded.listPresets().find((p) => p.id === "stream-agent");
  assert.ok(recoveredPreset?.managed_binary_path);
  assert.equal(readFileSync(recoveredPreset.managed_binary_path, "utf8"), "MZ\x90\x00v1-binary");

  // 8. 3-version upgrade interrupted mid-swap (both .prev=v1 and .bak-*=v2 exist, even in same ms) restores v2, not v1
  const dir3 = mkdtempSync(join(tmpdir(), "ade-opt04-3ver-"));
  t.after(() => rmSync(dir3, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  const store3 = new AdapterStore(join(dir3, "store"));
  const binRoot3 = join(dir3, "store", "adapters", "bin");
  await seedRawPreset(store3, "1.0.0");
  await store3.installPreset("stream-agent", { fetchBinary: async () => chunkedResponse([Buffer.from("MZ\x90\x00v1-body")]) });
  await seedRawPreset(store3, "2.0.0");
  await store3.installPreset("stream-agent", { fetchBinary: async () => chunkedResponse([Buffer.from("MZ\x90\x00v2-body")]) });
  assert.equal(existsSync(join(binRoot3, "stream-agent.prev")), true);
  // Simulate crash during v3 after moving v2 to a .bak-* directory (leaving .prev=v1 behind)
  renameSync(join(binRoot3, "stream-agent"), join(binRoot3, "stream-agent.bak-crash-v2"));
  const reloaded3 = new AdapterStore(join(dir3, "store"));
  const rec3 = reloaded3.listPresets().find((p) => p.id === "stream-agent");
  assert.ok(rec3?.managed_binary_path);
  assert.equal(readFileSync(rec3.managed_binary_path, "utf8"), "MZ\x90\x00v2-body");
  assert.equal(existsSync(join(binRoot3, "stream-agent.prev")), true);

  // Also test corrupt .bak-* is skipped in favor of valid .prev=v1
  rmSync(join(binRoot3, "stream-agent"), { recursive: true, force: true });
  const badBak = join(binRoot3, "stream-agent.bak-corrupt");
  mkdirSync(badBak, { recursive: true });
  writeFileSync(join(badBak, ".managed.json"), JSON.stringify({ id: "stream-agent", version: "9.9.9", binary: "missing.exe", install_seq: 99 }));
  const recFallback = new AdapterStore(join(dir3, "store")).listPresets().find((p) => p.id === "stream-agent");
  assert.ok(recFallback?.managed_binary_path);
  assert.equal(readFileSync(recFallback.managed_binary_path, "utf8"), "MZ\x90\x00v1-body");

  // Successful upgrade cleans up stale .bak-* directories and rolls back binary + config on verification save failure
  await seedRawPreset(store3, "2.1.0");
  const r21 = await store3.installPreset("stream-agent", { fetchBinary: async () => chunkedResponse([Buffer.from("MZ\x90\x00v21-body")]) });
  assert.deepEqual(readdirSync(binRoot3).filter((n) => n.includes(".bak-")), []);
  // Seed a verification record so v3 upgrade triggers saveVerifications()
  writeFileSync(
    join(dir3, "store", "adapter-verifications.json"),
    JSON.stringify([{ adapter_id: "stream-agent", kind: "acp", status: "verified", checked_at: new Date().toISOString(), readiness_stage: "handshaked", readiness_label: "已握手", matrix: { install_detected: true, protocol_verified: true, task_verified: false }, summary: "ok" }])
  );
  const store3b = new AdapterStore(join(dir3, "store"));
  await seedRawPreset(store3b, "3.0.0");
  const blockerTmp = join(dir3, "store", "adapter-verifications.json.tmp");
  mkdirSync(blockerTmp, { recursive: true });
  try {
    await assert.rejects(
      () => store3b.installPreset("stream-agent", { fetchBinary: async () => chunkedResponse([Buffer.from("MZ\x90\x00v3-body")]) }),
      /EISDIR|EPERM|EACCES/
    );
  } finally {
    rmSync(blockerTmp, { recursive: true, force: true });
  }
  assert.equal(readFileSync(r21.binary_path, "utf8"), "MZ\x90\x00v21-body");
  assert.equal(store3b.get("stream-agent")?.command, r21.adapter.command);
  const savedOnDisk = JSON.parse(readFileSync(join(dir3, "store", "adapters.json"), "utf8"));
  assert.equal(savedOnDisk.find((a) => a.id === "stream-agent")?.command, r21.adapter.command);
});
