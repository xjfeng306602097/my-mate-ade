import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AdapterStore,
  computeReadinessStage,
  diagnoseNetworkOrTlsError,
  inspectArchiveFormat,
  isAutoInstallFormatSupported,
  resolveAdapterPresetId,
  supportsTarXz,
} from "../dist/adapters.js";

test("P1 onboarding: 4 readiness stages (已收录 -> 可启动 -> 已握手 -> 已完成任务) stay distinct", () => {
  assert.deepEqual(computeReadinessStage({}), { stage: "cataloged", label: "已收录" });
  assert.deepEqual(computeReadinessStage({ install_detected: true }), { stage: "launchable", label: "可启动" });
  assert.deepEqual(computeReadinessStage({ runner_available: true }), { stage: "launchable", label: "可启动" });
  assert.deepEqual(computeReadinessStage({ install_detected: true, protocol_verified: true }), { stage: "handshaked", label: "已握手" });
  assert.deepEqual(
    computeReadinessStage({ install_detected: true, protocol_verified: true, task_verified: true }),
    { stage: "task_verified", label: "已完成任务" }
  );
});

test("P1 onboarding: exact ID takes priority over legacy aliases (cline/aider)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ade-p1-exact-id-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));

  // Without exact match, alias maps cline -> cline-acp
  assert.equal(resolveAdapterPresetId("cline", ["cline-acp", "aider-acp"]), "cline-acp");
  // With exact match present, exact ID wins!
  assert.equal(resolveAdapterPresetId("cline", ["cline", "cline-acp"]), "cline");

  const store = new AdapterStore(dir);
  // Sync registry entry whose exact ID is "cline" (while builtin has "cline-acp")
  await store.syncOfficialRegistry(async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      agents: [
        {
          id: "cline",
          name: "Official Registry Cline",
          version: "2.0.0",
          distribution: {
            npx: { package: "cline@2.0.0", args: ["--acp"] },
          },
        },
      ],
    }),
  }));

  let probedCmd = "";
  const probeExact = await store.probeAdapter("cline", {
    handshakeFn: async (cmd) => {
      probedCmd = cmd;
      return { ok: true, agentName: "OfficialCline", version: "2.0.0", loadSession: true, switchModel: true, latencyMs: 12 };
    },
  });
  assert.equal(probeExact.adapter_id, "cline", "exact registry ID 'cline' must not be hijacked to 'cline-acp'");
  assert.equal(probedCmd, "npx");
  assert.equal(probeExact.readiness_stage, "handshaked");

  // Builtin exact ID 'cline-acp' still resolves to 'cline-acp'
  const probeBuiltin = await store.probeAdapter("cline-acp", {
    handshakeFn: async () => ({ ok: true, agentName: "BuiltinCline", version: "1.0.0", loadSession: false, switchModel: false, latencyMs: 5 }),
  });
  assert.equal(probeBuiltin.adapter_id, "cline-acp");
});

test("P1 onboarding: every catalog entry explains installability accurately by platform and real archive format", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ade-p1-format-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));

  assert.equal(inspectArchiveFormat("https://example.com/tool.zip"), "zip");
  assert.equal(inspectArchiveFormat("https://example.com/tool.tar.gz"), "tar.gz");
  assert.equal(inspectArchiveFormat("https://example.com/tool.tgz"), "tar.gz");
  assert.equal(inspectArchiveFormat("https://example.com/tool.tar.xz"), "tar.xz");
  assert.equal(inspectArchiveFormat("https://example.com/tool.tar.bz2"), "tar.bz2");
  assert.equal(inspectArchiveFormat("https://example.com/tool.dmg"), "dmg");
  assert.equal(inspectArchiveFormat("https://example.com/tool.exe"), "raw");
  assert.equal(inspectArchiveFormat("https://example.com/tool.bin"), "raw");
  assert.equal(isAutoInstallFormatSupported("tar.xz", { hasTar: true, hasTarXz: false }), false);
  assert.equal(isAutoInstallFormatSupported("tar.xz", { hasTar: true, hasTarXz: true }), true);
  assert.equal(isAutoInstallFormatSupported("raw", { hasTar: false, hasTarXz: false }), true);

  const store = new AdapterStore(dir);
  await store.syncOfficialRegistry(async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      agents: [
        {
          id: "zip-agent",
          name: "Zip Binary Agent",
          distribution: {
            binary: {
              "windows-x86_64": { archive: "https://example.invalid/a.zip", cmd: "./a.exe" },
              "darwin-aarch64": { archive: "https://example.invalid/a.zip", cmd: "./a" },
              "linux-x86_64": { archive: "https://example.invalid/a.zip", cmd: "./a" },
            },
          },
        },
        {
          id: "xz-agent",
          name: "TarXZ Binary Agent",
          distribution: {
            binary: {
              "windows-x86_64": { archive: "https://example.invalid/b.tar.xz", cmd: "./b.exe" },
              "darwin-aarch64": { archive: "https://example.invalid/b.tar.xz", cmd: "./b" },
              "linux-x86_64": { archive: "https://example.invalid/b.tar.xz", cmd: "./b" },
            },
          },
        },
        {
          id: "bz2-agent",
          name: "TarBZ2 Binary Agent",
          distribution: {
            binary: {
              "windows-x86_64": { archive: "https://example.invalid/c.tar.bz2", cmd: "./c.exe" },
              "darwin-aarch64": { archive: "https://example.invalid/c.tar.bz2", cmd: "./c" },
              "linux-x86_64": { archive: "https://example.invalid/c.tar.bz2", cmd: "./c" },
            },
          },
        },
        {
          id: "mac-only-agent",
          name: "Mac Only Agent",
          distribution: {
            binary: {
              "darwin-aarch64": { archive: "https://example.invalid/m.tar.gz", cmd: "./m" },
            },
          },
        },
      ],
    }),
  }), undefined, { platform: "win32", arch: "x64" });

  const presets = store.listPresets();
  assert.ok(presets.length > 20);
  for (const p of presets) {
    assert.ok(typeof p.install_explanation === "string" && p.install_explanation.length > 8, `Preset ${p.id} missing install_explanation`);
    assert.ok(typeof p.install_platform === "string" && p.install_platform.length > 0);
    assert.ok(typeof p.install_mode === "string" && p.install_mode.length > 0);
    assert.ok(["cataloged", "launchable", "handshaked", "task_verified"].includes(p.readiness_stage));
  }

  const zipPreset = presets.find((p) => p.id === "zip-agent");
  assert.equal(zipPreset.can_auto_install, true);
  assert.equal(zipPreset.archive_format, "zip");
  assert.match(zipPreset.install_explanation, /\.zip/);

  const hasTarXz = supportsTarXz();
  const xzPreset = presets.find((p) => p.id === "xz-agent");
  assert.equal(xzPreset.archive_format, "tar.xz");
  assert.equal(xzPreset.can_auto_install, hasTarXz);
  assert.equal(xzPreset.install_mode, hasTarXz ? "managed_binary" : "manual_archive");
  if (!hasTarXz) {
    assert.match(xzPreset.install_explanation, /\.tar\.xz|手动下载/);
    await assert.rejects(() => store.installPreset("xz-agent"), /\.tar\.xz/);
  }

  const bz2Preset = presets.find((p) => p.id === "bz2-agent");
  assert.equal(bz2Preset.can_auto_install, false, ".tar.bz2 must NOT falsely claim one-click auto-install");
  assert.equal(bz2Preset.archive_format, "tar.bz2");
  assert.equal(bz2Preset.install_mode, "manual_archive");
  assert.match(bz2Preset.install_explanation, /\.tar\.bz2|手动下载/);

  // Attempting installPreset on unsupported .tar.bz2 fails early with explicit platform & format explanation
  await assert.rejects(() => store.installPreset("bz2-agent"), /\.tar\.bz2/);
});

test("P1 onboarding: TLS certificate errors get clear diagnostics across registry sync, binary download, and HTTP probes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ade-p1-tls-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));

  const makeFetchTlsErr = (code, msg) => {
    const err = new TypeError("fetch failed");
    err.cause = Object.assign(new Error(msg), { code });
    return err;
  };

  // Direct diagnostic matrix
  for (const [code, msg, expected] of [
    ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "unable to verify the first certificate", /NODE_EXTRA_CA_CERTS/],
    ["SELF_SIGNED_CERT_IN_CHAIN", "self-signed certificate in certificate chain", /自签名|NODE_EXTRA_CA_CERTS/],
    ["CERT_HAS_EXPIRED", "certificate has expired", /过期|系统日期/],
    ["ERR_TLS_CERT_ALTNAME_INVALID", "Hostname/IP does not match certificate's altnames", /域名不匹配/],
  ]) {
    const d = diagnoseNetworkOrTlsError(makeFetchTlsErr(code, msg), "https://corp-proxy.example.com/v1");
    assert.equal(d.is_tls, true);
    assert.equal(d.category, "tls_cert");
    assert.match(d.summary + " " + d.guidance, expected);
  }

  // 1. Registry sync TLS failure must diagnose certificate instead of falsely saying offline
  const store = new AdapterStore(dir, async () => {
    throw makeFetchTlsErr("SELF_SIGNED_CERT_IN_CHAIN", "self-signed certificate in certificate chain");
  });
  const syncRes = await store.syncOfficialRegistry();
  assert.equal(syncRes.ok, false);
  assert.equal(syncRes.diagnostic?.is_tls, true);
  assert.match(syncRes.message, /TLS 证书链不受信任|SELF_SIGNED_CERT_IN_CHAIN/);
  assert.match(syncRes.message, /NODE_EXTRA_CA_CERTS/);

  // 2. HTTP probe TLS failure records diagnostic and clear error status
  process.env.ADE_TEST_TLS_KEY = "dummy";
  t.after(() => { delete process.env.ADE_TEST_TLS_KEY; });
  store.saveAdapter({
    id: "corp-llm",
    name: "Corp LLM",
    kind: "openai_compat",
    enabled: true,
    capabilities: ["plan", "inspect"],
    base_url: "https://llm.corp.example.com/v1",
    model: "corp-v1",
    api_key_env: "ADE_TEST_TLS_KEY",
  });
  const probe = await store.probeAdapter("corp-llm");
  assert.equal(probe.status, "error");
  assert.equal(probe.diagnostic?.is_tls, true);
  assert.match(probe.summary, /SELF_SIGNED_CERT_IN_CHAIN|TLS 证书链不受信任/);

  // 3. Binary archive download TLS failure throws diagnostic AdeError
  await store.syncOfficialRegistry(async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      agents: [
        {
          id: "tls-bin",
          name: "TLS Bin",
          distribution: {
            binary: {
              "windows-x86_64": { archive: "https://downloads.corp.example.com/a.zip", cmd: "./a.exe" },
              "darwin-aarch64": { archive: "https://downloads.corp.example.com/a.zip", cmd: "./a" },
              "linux-x86_64": { archive: "https://downloads.corp.example.com/a.zip", cmd: "./a" },
            },
          },
        },
      ],
    }),
  }));
  await assert.rejects(
    () =>
      store.installPreset("tls-bin", {
        fetchBinary: async () => {
          throw makeFetchTlsErr("CERT_HAS_EXPIRED", "certificate has expired");
        },
      }),
    /CERT_HAS_EXPIRED|证书已过期/
  );
});
