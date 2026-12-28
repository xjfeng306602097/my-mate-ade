import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  AdapterStore,
  commandInPath,
  extractTarXzSafely,
  installRawBinarySafely,
  probeTarXzSupport,
  supportsTarXz,
} from "../dist/adapters.js";
import { downloadAndVerifyRelease, resolveUpdateFileInStore } from "../dist/version.js";
import { writeReleaseManifest } from "../scripts/build-release.mjs";
import { syncIosWebAssets, validateIosScaffold } from "../scripts/prepare-ios-web.mjs";
import { collectReleasePreflight } from "../scripts/release-preflight.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

function streamResponse(chunks, opts = {}) {
  let idx = 0;
  return {
    ok: opts.ok ?? true,
    status: opts.status ?? 200,
    url: opts.url ?? "",
    headers: { get: (k) => (k.toLowerCase() === "content-length" && opts.contentLength != null ? String(opts.contentLength) : null) },
    body: new ReadableStream({
      pull(controller) {
        if (idx < chunks.length) controller.enqueue(chunks[idx++]);
        else controller.close();
      },
    }),
    async arrayBuffer() {
      const merged = Buffer.concat(chunks);
      return merged.buffer.slice(merged.byteOffset, merged.byteOffset + merged.byteLength);
    },
    async text() {
      return Buffer.concat(chunks).toString("utf8");
    },
  };
}

test("P0: downloadAndVerifyRelease streams, verifies SHA-256, reuses cache, and rejects tamper/downgrade/traversal", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ade-p0-update-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));

  const filename = "My-Mate-ADE-0.9.0-Windows-x64.zip";
  const payload = Buffer.from("PK\x03\x04verified-release-archive-bytes");
  const digest = sha256(payload);
  let archiveFetches = 0;

  const fetchOk = async (url) => {
    if (url.endsWith("/SHA256SUMS.txt")) return streamResponse([Buffer.from(`${digest}  ${filename}\n`)], { url });
    archiveFetches++;
    return streamResponse([payload.subarray(0, 10), payload.subarray(10)], { url });
  };

  const first = await downloadAndVerifyRelease({ storeDir: dir, version: "0.9.0", filename, fetchFn: fetchOk });
  assert.equal(first.verified, true);
  assert.equal(first.sha256, digest);
  assert.equal(first.size, payload.length);
  assert.equal(first.reused, undefined);
  assert.equal(archiveFetches, 1);
  assert.equal(existsSync(first.path + ".sha256"), true);
  assert.equal(resolveUpdateFileInStore(dir, first.path), first.path);

  // Escape outside updates/ must be rejected
  const outside = join(dir, "outside.zip");
  writeFileSync(outside, "nope");
  assert.throws(() => resolveUpdateFileInStore(dir, outside), { status: 403 });

  // Second call reuses verified cached artifact
  const second = await downloadAndVerifyRelease({ storeDir: dir, version: "0.9.0", filename, fetchFn: fetchOk });
  assert.equal(second.reused, true);
  assert.equal(archiveFetches, 1);

  // Tampered payload rejected and no temp file left behind
  const badStore = join(dir, "bad");
  await assert.rejects(
    () =>
      downloadAndVerifyRelease({
        storeDir: badStore,
        version: "0.9.0",
        filename,
        fetchFn: async (url) =>
          url.endsWith("/SHA256SUMS.txt")
            ? streamResponse([Buffer.from(`${digest}  ${filename}\n`)], { url })
            : streamResponse([Buffer.from("tampered-bytes")], { url }),
      }),
    { status: 422 }
  );
  assert.deepEqual(readdirSync(join(badStore, "updates", "v0.9.0")), []);

  // All-zero hash rejected
  await assert.rejects(
    () =>
      downloadAndVerifyRelease({
        storeDir: badStore,
        version: "0.9.0",
        filename,
        fetchFn: async (url) => streamResponse([Buffer.from(`${"0".repeat(64)}  ${filename}\n`)], { url }),
      }),
    { status: 422 }
  );

  // Plain HTTP base URL and HTTP redirect downgrade rejected
  await assert.rejects(
    () => downloadAndVerifyRelease({ storeDir: badStore, version: "0.9.0", filename, baseUrlOverride: "http://example.com/r", fetchFn: fetchOk }),
    { status: 400 }
  );
  await assert.rejects(
    () =>
      downloadAndVerifyRelease({
        storeDir: badStore,
        version: "0.9.0",
        filename,
        fetchFn: async (url) =>
          url.endsWith("/SHA256SUMS.txt")
            ? streamResponse([Buffer.from(`${digest}  ${filename}\n`)], { url })
            : streamResponse([payload], { url: "http://evil.example.com/" + filename }),
      }),
    { status: 400 }
  );
  await assert.rejects(
    () =>
      downloadAndVerifyRelease({
        storeDir: badStore,
        version: "0.9.0",
        filename,
        fetchFn: async () => streamResponse([Buffer.from(`${digest}  ${filename}\n`)], { url: "http://evil.example.com/SHA256SUMS.txt" }),
      }),
    { status: 400 }
  );
});

test("P0: release.yml linux job is clean and writeReleaseManifest reads sidecar-only CI checksums", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ade-p0-manifest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));

  const fakeWin = "1".repeat(64);
  const fakeLinux = "2".repeat(64);
  const fakeApk = "3".repeat(64);
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "my-mate-ade", version: "0.8.16", private: true, repository: "https://github.com/acme/ade.git" })
  );
  writeFileSync(join(dir, "dist", "My-Mate-ADE-0.8.16-Windows-x64.zip.sha256"), `${fakeWin}  My-Mate-ADE-0.8.16-Windows-x64.zip\n`);
  writeFileSync(join(dir, "dist", "My-Mate-ADE-0.8.16-Linux-x64.tar.gz.sha256"), `${fakeLinux}  My-Mate-ADE-0.8.16-Linux-x64.tar.gz\n`);
  writeFileSync(join(dir, "dist", "My-Mate-ADE-0.8.16-release.apk.sha256"), `${fakeApk}  My-Mate-ADE-0.8.16-release.apk\n`);

  const { manifest } = writeReleaseManifest(dir, { fingerprint: { sha256: "f".repeat(64), file_count: 1, commit: "abc", dirty: false } });
  assert.equal(manifest.repo, "acme/ade");
  assert.equal(manifest.artifacts.length, 3);
  assert.equal(manifest.signing.android_release_keystore, false, "a checksum alone cannot attest to a release signer");
  assert.equal(manifest.signature_checks.ok,false);
  assert.equal(manifest.signing.windows_authenticode,false);
  assert.equal(manifest.artifacts.find((a) => a.platform === "linux-x64")?.sha256, fakeLinux);

  const workflow = readFileSync(join(root, ".github", "workflows", "release.yml"), "utf8");
  const linuxSection = workflow.slice(workflow.indexOf("\n  linux:"), workflow.indexOf("\n  android:"));
  assert.doesNotMatch(linuxSection, /APPLE_CERT|create-keychain|Package macOS/);
  assert.match(linuxSection, /Package Linux/);
  assert.match(workflow, /MY_MATE_ADE_GITHUB_REPO:\s*\$\{\{\s*github\.repository\s*\}\}/);
  assert.match(workflow, /trap 'rm -f ~\/\.android\/release\.keystore/);

  // The preflight checks the real project, independently of the fixture above.
  const preflight = collectReleasePreflight(root, {});
  const current = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(preflight.version, current.version);
  assert.equal(preflight.private, current.private === true, "report the actual checkout or public staging flag");
  assert.equal(preflight.pack.ok, true);
});

test("P1: raw binary and .tar.xz managed install, redirect guard, and ecosystem CLI command helpers", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ade-p1-acp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));

  // installRawBinarySafely guards
  assert.throws(() => installRawBinarySafely(Buffer.from("<!doctype html><html>404</html>"), dir, "tool.exe"), /HTML/);
  assert.throws(() => installRawBinarySafely(Buffer.from("MZ\x90\x00"), dir, "../bad name$.exe"), /无效/);
  const rawSaved = installRawBinarySafely(Buffer.from("MZ\x90\x00stub"), join(dir, "raw"), "tool.exe");
  assert.equal(existsSync(rawSaved), true);

  const store = new AdapterStore(join(dir, "store"));
  await store.syncOfficialRegistry(async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      agents: [
        {
          id: "raw-exe-agent",
          name: "Raw Exe Agent",
          distribution: {
            binary: {
              "windows-x86_64": { archive: "https://example.invalid/raw-agent.exe", cmd: "raw-agent.exe", args: ["acp"] },
              "darwin-aarch64": { archive: "https://example.invalid/raw-agent.bin", cmd: "raw-agent.bin", args: ["acp"] },
              "linux-x86_64": { archive: "https://example.invalid/raw-agent.bin", cmd: "raw-agent.bin", args: ["acp"] },
            },
          },
        },
        {
          id: "elf-noext-agent",
          name: "Extensionless Binary",
          distribution: {
            binary: {
              "windows-x86_64": { archive: "https://example.invalid/releases/mybin", cmd: "mybin" },
              "darwin-aarch64": { archive: "https://example.invalid/releases/mybin", cmd: "mybin" },
              "linux-x86_64": { archive: "https://example.invalid/releases/mybin", cmd: "mybin" },
            },
          },
        },
        {
          id: "xz-real-agent",
          name: "Real TarXZ Agent",
          distribution: {
            binary: {
              "windows-x86_64": { archive: "https://example.invalid/xz-agent.tar.xz", cmd: "./bin/xz-agent.exe" },
              "darwin-aarch64": { archive: "https://example.invalid/xz-agent.tar.xz", cmd: "./bin/xz-agent" },
              "linux-x86_64": { archive: "https://example.invalid/xz-agent.tar.xz", cmd: "./bin/xz-agent" },
            },
          },
        },
      ],
    }),
  }));

  const rawRes = await store.installPreset("raw-exe-agent", {
    fetchBinary: async () => {
      const buf = Buffer.from("MZ\x90\x00hello");
      return { ok: true, status: 200, url: "https://cdn.example.invalid/raw-agent.exe", arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
    },
  });
  assert.equal(rawRes.ok, true);
  assert.equal(existsSync(rawRes.binary_path), true);

  // HTTPS -> HTTP redirect downgrade rejected
  await assert.rejects(
    () =>
      store.installPreset("raw-exe-agent", {
        fetchBinary: async () => {
          const buf = Buffer.from("MZ\x90\x00hello");
          return { ok: true, status: 200, url: "http://insecure.example.invalid/raw-agent.exe", arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
        },
      }),
    /HTTPS/
  );

  // Extensionless binary detected via ELF magic bytes
  const elfRes = await store.installPreset("elf-noext-agent", {
    fetchBinary: async () => {
      const buf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
      return { ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
    },
  });
  assert.equal(elfRes.ok, true);
  assert.equal(existsSync(elfRes.binary_path), true);

  await t.test("real .tar.xz managed install", async (st) => {
    const tarXzProbe = probeTarXzSupport();
    if (tarXzProbe.status !== "supported") {
      st.skip(`tar.xz ${tarXzProbe.status}${tarXzProbe.reason ? ": " + tarXzProbe.reason : ""}`);
      return;
    }
    const srcTree = join(dir, "xz-src");
    mkdirSync(join(srcTree, "bin"), { recursive: true });
    writeFileSync(join(srcTree, "bin", "xz-agent.exe"), "MZ\x90\x00xz");
    writeFileSync(join(srcTree, "bin", "xz-agent"), "#!/bin/sh\necho ok\n");
    const archivePath = join(dir, "xz-agent.tar.xz");
    execFileSync("tar", ["-cJf", archivePath, "-C", srcTree, "."]);
    const xzBytes = readFileSync(archivePath);

    const directOut = join(dir, "xz-out");
    mkdirSync(directOut, { recursive: true });
    extractTarXzSafely(xzBytes, directOut);
    assert.equal(existsSync(join(directOut, "bin", "xz-agent.exe")), true);

    const xzRes = await store.installPreset("xz-real-agent", {
      fetchBinary: async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => xzBytes.buffer.slice(xzBytes.byteOffset, xzBytes.byteOffset + xzBytes.byteLength),
      }),
    });
    assert.equal(xzRes.ok, true);
    assert.equal(existsSync(xzRes.binary_path), true);
  });

  // Ecosystem terminal command helpers
  const prevWin = globalThis.window;
  const hadNav = Object.prototype.hasOwnProperty.call(globalThis, "navigator");
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  Object.defineProperty(globalThis, "navigator", { value: { userAgent: "" }, configurable: true });
  t.after(() => {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (hadNav && prevNav) Object.defineProperty(globalThis, "navigator", prevNav);
    else delete globalThis.navigator;
  });
  const { isRunnableCliCommand, resolveAdapterTerminalCommand } = await import("../web/ecosystem.js");
  assert.equal(isRunnableCliCommand("npm install -g opencode-ai"), true);
  assert.equal(isRunnableCliCommand("opencode auth login"), true);
  assert.equal(isRunnableCliCommand("设置系统环境变量 DEEPSEEK_API_KEY 后重启 ADE"), false);
  assert.equal(isRunnableCliCommand("说明：https://github.com/example/repo"), false);
  assert.equal(isRunnableCliCommand("https://example.com"), false);
  assert.equal(isRunnableCliCommand("echo a\necho b"), false);
  assert.equal(
    resolveAdapterTerminalCommand({ managed_binary_path: "C:\\My Mate ADE\\opencode.exe" }, "opencode auth login", true),
    '& "C:\\My Mate ADE\\opencode.exe" auth login'
  );
  assert.equal(
    resolveAdapterTerminalCommand({ managed_binary_path: "/opt/My Mate ADE/opencode" }, "opencode auth login", false),
    '"/opt/My Mate ADE/opencode" auth login'
  );
});

test("P2-B: commandInPath, ade doctor/service hardening, browser E2EE guards, and iOS scaffold sync", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ade-p2-roam-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));

  assert.equal(commandInPath(process.execPath), true);
  assert.equal(commandInPath("definitely-nonexistent-ade-bin-xyz-999"), false);

  const doctor = JSON.parse(execFileSync(process.execPath, ["scripts/ade-cli.mjs", "doctor", "--json"], { cwd: root, encoding: "utf8" }));
  assert.equal(typeof doctor.tools.tar, "boolean");
  assert.equal(doctor.tools.tar_xz, supportsTarXz());
  assert.ok(["supported", "unsupported", "probe_restricted"].includes(doctor.tools.tar_xz_status));

  const systemd = JSON.parse(
    execFileSync(
      process.execPath,
      [
        "scripts/ade-cli.mjs", "service", "systemd",
        "--e2ee", "--relay-origin", "https://relay.example.com",
        "--relay-token", "SUPER_SECRET_TOKEN_VALUE",
        "--vault-passphrase", "SUPER_SECRET_PASSPHRASE_123",
        "--webhook-secret", "SUPER_SECRET_WEBHOOK_456",
        "--json",
      ],
      { cwd: root, encoding: "utf8" }
    )
  );
  assert.match(systemd.content, /--relay-origin https:\/\/relay\.example\.com/);
  assert.match(systemd.content, /EnvironmentFile=-/);
  assert.doesNotMatch(systemd.content, /SUPER_SECRET_/);
  assert.ok(Array.isArray(systemd.warnings) && systemd.warnings.length === 1);
  assert.ok(systemd.statusHint && systemd.logsHint && systemd.stopHint);

  const launchd = JSON.parse(
    execFileSync(
      process.execPath,
      ["scripts/ade-cli.mjs", "service", "launchd", "--relay-origin", "https://relay.example.com", "--vault-passphrase", "SUPER_SECRET_123456", "--json"],
      { cwd: root, encoding: "utf8" }
    )
  );
  assert.match(launchd.content, /EnvironmentVariables/);
  assert.match(launchd.content, /\/opt\/homebrew\/bin/);
  assert.match(launchd.content, /--relay-origin/);
  assert.doesNotMatch(launchd.content, /SUPER_SECRET_123456/);
  assert.ok(launchd.stopHint && launchd.logsHint);

  // iOS scaffold check & asset sync
  const scaffold = validateIosScaffold(root);
  assert.equal(scaffold.ok, true, scaffold.errors.join("; "));
  const iosOut = join(dir, "ios-www");
  const synced = syncIosWebAssets(root, iosOut, { skipVendor: true });
  assert.ok(synced.count > 20);
  const iosHtml = readFileSync(join(iosOut, "index.html"), "utf8");
  assert.match(iosHtml, /connect-src 'self' ws: wss:/);
  assert.equal(existsSync(join(iosOut, "types.d.ts")), false);

  // Browser E2EE runtime + regression guard: initPreferences & open-web handle missing window.AdePhone without throwing
  const settingsRuntime = execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      [
        "const store = new Map();",
        "globalThis.localStorage = { getItem: (k) => store.has(k) ? store.get(k) : null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };",
        "globalThis.document = { visibilityState: 'visible', addEventListener() {}, getElementById: () => ({ hidden: false }), createElement: () => ({}), documentElement: { dataset: {} }, body: { classList: { add() {}, remove() {} } } };",
        "globalThis.matchMedia = () => ({ matches: false, addEventListener() {} });",
        "Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Mozilla/5.0 (iPhone)' }, configurable: true });",
        "globalThis.window = { addEventListener() {}, removeEventListener() {}, AdePhone: { send() {}, on() {}, state: () => '{}' } };",
        "const { initPreferences, syncReviewAlerts, prefs } = await import('./web/settings.js');",
        "delete globalThis.window.AdePhone;",
        "await initPreferences();",
        "syncReviewAlerts([{ session_id: 's1', revision: 1, team_phase: 'awaiting_review' }]);",
        "console.log(JSON.stringify({ theme: prefs().theme, dataset: document.documentElement.dataset.theme }));",
      ].join("\n"),
    ],
    { cwd: root, encoding: "utf8" }
  );
  const parsedRuntime = JSON.parse(settingsRuntime.trim());
  assert.equal(parsedRuntime.dataset, "light");
  const settingsSrc = readFileSync(join(root, "web", "settings.js"), "utf8");
  assert.match(settingsSrc, /mobile && window\.AdePhone\?\.readPreferences/);
  assert.match(settingsSrc, /mobile && window\.AdePhone\s*\?/);
  const appSrc = readFileSync(join(root, "web", "app.js"), "utf8");
  assert.match(appSrc, /if \(window\.AdePhone\)\s*\{[\s\S]*openWeb/);
});
