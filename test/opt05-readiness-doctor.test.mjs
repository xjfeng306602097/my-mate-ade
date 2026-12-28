import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AdapterStore,
  computeAdapterConfigVersion,
  computeReadinessState,
  probeTarXzSupport,
} from "../dist/adapters.js";
import { collectDoctorReport } from "../scripts/ade-cli.mjs";

test("OPT-05: probeTarXzSupport separates supported, unsupported, and probe_restricted", () => {
  assert.deepEqual(
    probeTarXzSupport({ hasCommand: () => false }),
    { supported: false, status: "unsupported", reason: "tar_not_found" }
  );
  assert.deepEqual(
    probeTarXzSupport({
      hasCommand: (c) => c === "tar",
      execFn: () => "bsdtar 3.8.9 - libarchive 3.8.9 liblzma/5.8.3",
    }),
    { supported: true, status: "supported" }
  );
  assert.deepEqual(
    probeTarXzSupport({
      hasCommand: (c) => c === "tar",
      execFn: () => "tar (GNU tar) 1.35",
    }),
    { supported: false, status: "unsupported", reason: "xz_not_found" }
  );
  assert.deepEqual(
    probeTarXzSupport({
      hasCommand: (c) => c === "tar" || c === "xz",
      execFn: () => "tar (GNU tar) 1.35",
    }),
    { supported: true, status: "supported" }
  );
  assert.deepEqual(
    probeTarXzSupport({
      hasCommand: (c) => c === "tar",
      execFn: () => {
        const err = new Error("spawnSync tar EPERM");
        err.code = "EPERM";
        throw err;
      },
    }),
    { supported: null, status: "probe_restricted", reason: "EPERM" }
  );
});

test("OPT-05: computeReadinessState separates discovered, authorized, handshaked, task_verified, and probe_restricted", () => {
  assert.equal(computeReadinessState({}).state, "cataloged");
  assert.equal(computeReadinessState({ command_found: true }).state, "discovered");
  assert.equal(computeReadinessState({ auth_configured: true }).state, "authorized");
  assert.equal(computeReadinessState({ auth_configured: true, protocol_verified: true }).state, "handshaked");
  assert.equal(computeReadinessState({ command_found: true, protocol_verified: true, task_verified: true }).state, "task_verified");
  assert.equal(computeReadinessState({ command_found: true, probe_restricted: true }).state, "probe_restricted");
});

test("OPT-05: verification invalidates on config change, stale/unversioned cache, remove, and missing runtime env/binary", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ade-opt05-ver-"));
  t.after(() => {
    delete process.env.ADE_OPT05_KEY;
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  });
  process.env.ADE_OPT05_KEY = "secret-test";

  let fetchMode = "ok";
  const store = new AdapterStore(dir, async () => {
    if (fetchMode === "restricted") {
      const err = Object.assign(new Error("Access denied"), { code: "ERR_ACCESS_DENIED" });
      throw err;
    }
    return { ok: true, status: 200, json: async () => ({ data: [{ id: "m1" }] }) };
  });

  const saved = store.saveAdapter({
    id: "cfg-http",
    name: "Config HTTP",
    kind: "openai_compat",
    enabled: true,
    capabilities: ["plan", "inspect"],
    base_url: "https://llm.example.invalid/v1",
    model: "m1",
    api_key_env: "ADE_OPT05_KEY",
  });
  // Before probe: authorized (API key present), NOT handshaked
  let item = store.list().items.find((a) => a.id === saved.id);
  assert.equal(item.readiness_state, "authorized");
  assert.equal(item.readiness_stage, "launchable");

  // Probe -> handshaked with config_version
  const probe = await store.probeAdapter(saved.id);
  assert.equal(probe.readiness_stage, "handshaked");
  assert.equal(probe.config_version, computeAdapterConfigVersion(saved));

  // Renaming or toggling enabled preserves verification
  store.saveAdapter({ ...saved, name: "Config HTTP Renamed" });
  store.toggle(saved.id, false);
  store.toggle(saved.id, true);
  item = store.list().items.find((a) => a.id === saved.id);
  assert.equal(item.readiness_stage, "handshaked");

  // Changing model invalidates verification immediately
  store.saveAdapter({ ...saved, model: "m2" });
  item = store.list().items.find((a) => a.id === saved.id);
  assert.equal(item.readiness_stage, "launchable");
  assert.equal(item.readiness_state, "authorized");
  assert.equal(item.verification, undefined);

  // Unsetting API key prevents stale handshaked verification from showing active
  await store.probeAdapter(saved.id);
  assert.equal(store.list().items.find((a) => a.id === saved.id).readiness_stage, "handshaked");
  delete process.env.ADE_OPT05_KEY;
  item = store.list().items.find((a) => a.id === saved.id);
  assert.equal(item.readiness_stage, "cataloged");
  assert.equal(item.verification_stale, true);

  // Restricted HTTP probe records probe_restricted instead of plain unavailable
  process.env.ADE_OPT05_KEY = "secret-test";
  fetchMode = "restricted";
  const restrictedProbe = await store.probeAdapter(saved.id);
  assert.equal(restrictedProbe.probe_restricted, true);
  assert.equal(restrictedProbe.readiness_state, "probe_restricted");
  item = store.list().items.find((a) => a.id === saved.id);
  assert.equal(item.probe_restricted, true);
  assert.equal(item.readiness_state, "probe_restricted");

  // Legacy unversioned verification loaded from disk is treated as stale
  const verFile = join(dir, "adapter-verifications.json");
  const verList = JSON.parse(readFileSync(verFile, "utf8"));
  delete verList[0].config_version;
  verList[0].matrix.protocol_verified = true;
  verList[0].matrix.task_verified = true;
  delete verList[0].probe_restricted;
  writeFileSync(verFile, JSON.stringify(verList));
  const reloaded = new AdapterStore(dir);
  const reloadedItem = reloaded.list().items.find((a) => a.id === saved.id);
  assert.equal(reloadedItem.readiness_stage, "launchable");
  assert.equal(reloadedItem.verification_stale, true);

  // Removing adapter deletes persisted verification
  reloaded.remove(saved.id);
  assert.deepEqual(JSON.parse(readFileSync(verFile, "utf8")), []);

  // Ollama keyless HTTP adapter does NOT report ready/install_detected until service is verified
  const ollamaSaved = reloaded.saveAdapter({
    id: "ollama-local",
    name: "Ollama",
    kind: "openai_compat",
    enabled: true,
    capabilities: ["plan", "inspect"],
    base_url: "http://127.0.0.1:11434/v1",
    model: "qwen2.5-coder:7b",
  });
  const ollamaItem = reloaded.list().items.find((a) => a.id === ollamaSaved.id);
  assert.equal(ollamaItem.matrix.install_detected, false);
  assert.equal(ollamaItem.service_reachable, null);
  const ollamaPreset = reloaded.listPresets().find((p) => p.id === "ollama-local");
  assert.equal(ollamaPreset.ready, false);
});

test("OPT-05: collectDoctorReport distinguishes tar_xz probe_restricted and Ollama command vs service reachability", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ade-opt05-doc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));

  const makeReport = (fetchFn, tarXzProbe) =>
    collectDoctorReport({
      store: join(dir, "nonexistent-store"),
      env: { DEEPSEEK_API_KEY: "ds-key" },
      checkBin: (name) => name === "ollama" || name === "opencode" || name === "tar" || name === "git",
      tarXzProbe,
      fetchFn,
      serviceTimeoutMs: 500,
    });

  // 1. Ollama CLI present, service unreachable -> discovered, ready=false, command_found=true, service_reachable=false
  const down = await makeReport(
    async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
    },
    { supported: null, status: "probe_restricted", reason: "EPERM" }
  );
  assert.equal(down.tools.tar_xz, false);
  assert.equal(down.tools.tar_xz_status, "probe_restricted");
  assert.equal(down.tools.tar_xz_reason, "EPERM");
  const ollamaDown = down.top_adapters.find((a) => a.id === "ollama-local");
  assert.equal(ollamaDown.command_found, true);
  assert.equal(ollamaDown.service_reachable, false);
  assert.equal(ollamaDown.service_status, "unreachable");
  assert.equal(ollamaDown.ready, false);
  assert.equal(ollamaDown.status, "discovered");
  assert.equal(down.top_adapters.find((a) => a.id === "opencode").status, "discovered");
  assert.equal(down.top_adapters.find((a) => a.id === "deepseek-chat").status, "authorized");
  assert.equal(down.top_adapters.find((a) => a.id === "aider-acp").status, "missing");

  // 2. Ollama service reachable -> handshaked, ready=true
  const up = await makeReport(
    async () => ({ ok: true, status: 200 }),
    { supported: true, status: "supported" }
  );
  const ollamaUp = up.top_adapters.find((a) => a.id === "ollama-local");
  assert.equal(ollamaUp.ready, true);
  assert.equal(ollamaUp.service_reachable, true);
  assert.equal(ollamaUp.status, "handshaked");

  // 3. Ollama service probe restricted -> probe_restricted, service_reachable=null
  const restricted = await makeReport(
    async () => {
      throw Object.assign(new Error("Access denied"), { code: "ERR_ACCESS_DENIED" });
    },
    { supported: false, status: "unsupported", reason: "xz_not_found" }
  );
  const ollamaRes = restricted.top_adapters.find((a) => a.id === "ollama-local");
  assert.equal(ollamaRes.probe_restricted, true);
  assert.equal(ollamaRes.service_reachable, null);
  assert.equal(ollamaRes.status, "probe_restricted");
});

test("OPT-05: HTTP 401/403 is not reported as authorized in list, listPresets, reloaded store, or doctor; stale probe_restricted clears when key removed", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ade-opt05-401-"));
  const prevDeepseek = process.env.DEEPSEEK_API_KEY;
  t.after(() => {
    if (prevDeepseek === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = prevDeepseek;
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  });
  process.env.DEEPSEEK_API_KEY = "invalid-key";

  let statusCode = 401;
  let throwRestricted = false;
  const store = new AdapterStore(dir, async () => {
    if (throwRestricted) {
      throw Object.assign(new Error("Access denied"), { code: "ERR_ACCESS_DENIED" });
    }
    return { ok: statusCode >= 200 && statusCode < 300, status: statusCode, json: async () => ({}) };
  });
  store.saveAdapter({
    id: "deepseek-chat",
    name: "DeepSeek",
    kind: "openai_compat",
    enabled: true,
    capabilities: ["plan", "inspect"],
    base_url: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
    api_key_env: "DEEPSEEK_API_KEY",
  });

  // HTTP 401 -> NOT authorized anywhere
  for (const code of [401, 403]) {
    statusCode = code;
    const probed = await store.probeAdapter("deepseek-chat");
    assert.equal(probed.readiness_state, "cataloged");
    assert.equal(probed.readiness_stage, "cataloged");
    assert.equal(probed.auth_rejected, true);
    assert.equal(probed.http_status, code);

    const listed = store.list().items.find((a) => a.id === "deepseek-chat");
    assert.equal(listed.api_key_present, true);
    assert.equal(listed.readiness_state, "cataloged");
    assert.equal(listed.readiness_stage, "cataloged");
    assert.equal(listed.auth_rejected, true);

    const preset = store.listPresets().find((p) => p.id === "deepseek-chat");
    assert.equal(preset.readiness_state, "cataloged");
    assert.equal(preset.auth_configured, false);
    assert.equal(preset.auth_rejected, true);
    assert.equal(preset.ready, false);
    assert.doesNotMatch(preset.status_label, /已授权/);

    const reloaded = new AdapterStore(dir).list().items.find((a) => a.id === "deepseek-chat");
    assert.equal(reloaded.readiness_state, "cataloged");
    assert.equal(reloaded.auth_rejected, true);

    const doc = await collectDoctorReport({
      store: dir,
      env: { DEEPSEEK_API_KEY: "invalid-key" },
      checkBin: () => false,
      probeServices: false,
    });
    const docDs = doc.top_adapters.find((a) => a.id === "deepseek-chat");
    assert.equal(docDs.status, "missing");
    assert.equal(docDs.ready, false);
    assert.equal(docDs.auth_rejected, true);
  }

  // Transient HTTP 500 keeps authorized state (key was not rejected)
  statusCode = 500;
  await store.probeAdapter("deepseek-chat");
  const after500 = store.list().items.find((a) => a.id === "deepseek-chat");
  assert.equal(after500.readiness_state, "authorized");
  assert.equal(after500.auth_rejected, undefined);

  // Successful HTTP 200 clears prior 401 and promotes to handshaked
  statusCode = 401;
  await store.probeAdapter("deepseek-chat");
  statusCode = 200;
  await store.probeAdapter("deepseek-chat");
  const after200 = store.list().items.find((a) => a.id === "deepseek-chat");
  assert.equal(after200.readiness_state, "handshaked");
  assert.equal(after200.auth_rejected, undefined);

  // Stale probe_restricted clears once API key is removed
  throwRestricted = true;
  await store.probeAdapter("deepseek-chat");
  assert.equal(store.list().items.find((a) => a.id === "deepseek-chat").probe_restricted, true);
  delete process.env.DEEPSEEK_API_KEY;
  const afterDelete = store.list().items.find((a) => a.id === "deepseek-chat");
  assert.equal(afterDelete.probe_restricted, undefined);
  assert.equal(afterDelete.readiness_state, "cataloged");
  assert.equal(afterDelete.verification_stale, true);
  const presetAfterDelete = store.listPresets().find((p) => p.id === "deepseek-chat");
  assert.equal(presetAfterDelete.probe_restricted, undefined);
  assert.equal(presetAfterDelete.readiness_state, "cataloged");
  const docAfterDelete = await collectDoctorReport({
    store: dir,
    env: {},
    checkBin: () => false,
    probeServices: false,
  });
  const docDsDeleted = docAfterDelete.top_adapters.find((a) => a.id === "deepseek-chat");
  assert.equal(docDsDeleted.probe_restricted, undefined);
  assert.equal(docDsDeleted.status, "missing");

  // Legacy persisted 401 record (without auth_rejected / http_status fields) is still recognized as rejected
  process.env.DEEPSEEK_API_KEY = "invalid-key";
  const verFile = join(dir, "adapter-verifications.json");
  const cfgVer = computeAdapterConfigVersion(store.get("deepseek-chat"));
  writeFileSync(verFile, JSON.stringify([{
    adapter_id: "deepseek-chat",
    config_version: cfgVer,
    checked_at: new Date().toISOString(),
    status: "error",
    readiness_stage: "launchable",
    readiness_label: "可启动",
    readiness_state: "cataloged",
    readiness_state_label: "未就绪",
    kind: "openai_compat",
    matrix: { install_detected: true, protocol_verified: false, task_verified: false },
    summary: "API 探测失败（HTTP 401）。",
  }]));
  const legacyItem = new AdapterStore(dir).list().items.find((a) => a.id === "deepseek-chat");
  assert.equal(legacyItem.readiness_state, "cataloged");
  assert.equal(legacyItem.auth_rejected, true);
});
