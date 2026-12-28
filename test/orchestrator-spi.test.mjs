import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createCore } from "../dist/core.js";
import {
  COMMUNITY_DAG_UNAVAILABLE_MESSAGE,
  ORCHESTRATOR_SPI_PROTOCOL,
  createCommunityOrchestratorEngine,
  validateOrchestratorEngine,
} from "../dist/orchestrator-spi.js";
import {
  communityOrchestratorEngine,
  getOrchestratorEngine,
  loadOrchestratorEngineFromPath,
} from "../dist/orchestrator-loader.js";

const repoRoot = resolve(fileURLToPath(new URL("../", import.meta.url)));

const fakeAgents = async () => [
  { id: "codex", name: "Codex", available: true, status: "signed_in" },
];
const fakeModels = async () => ({ source: "mock", models: [{ id: "gpt-5", name: "GPT-5" }] });
const fakeRun = async ({ prompt, onEvent }) => {
  onEvent({ kind: "text", text: "echo:" + prompt });
  return { text: "echo:" + prompt, threadId: "t-1" };
};

test("OrchestratorEngine SPI validates engine contracts and enforces fail-closed Community Edition", async (t) => {
  assert.throws(() => validateOrchestratorEngine(null), /expected an object/);
  assert.throws(() => validateOrchestratorEngine({ info: { protocol: "wrong" } }), /spi-v1/);
  assert.throws(
    () => validateOrchestratorEngine({ info: { protocol: ORCHESTRATOR_SPI_PROTOCOL, loaded: true, edition: "full" }, capabilities: {} }),
    /missing method/
  );
  assert.equal(validateOrchestratorEngine(createCommunityOrchestratorEngine()).info.edition, "community");

  const dir = mkdtempSync(join(tmpdir(), "ade-community-core-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storeDir = join(dir, "store");
  const project = join(dir, "demo-app");
  mkdirSync(storeDir, { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "demo", scripts: { test: "node -e \"console.log('1 passed')\"" } }));

  const core = createCore(storeDir, fakeRun, fakeAgents, fakeModels, undefined, undefined, {
    triggerScheduler: false,
    orchestrator: communityOrchestratorEngine,
  });
  t.after(() => core.stop());
  await core.scan();
  const ws = core.workspaces.add(project);

  const ov = await core.dispatch("overview", {}, { clientId: "desktop" });
  assert.equal(ov.edition, "community");
  assert.deepEqual(ov.orchestrator_engine, {
    loaded: false,
    edition: "community",
    protocol: "spi-v1",
    transport: "none",
    name: "community-stub",
  });
  assert.equal(ov.team_supported, false);
  assert.equal(ov.team_dag, false);
  assert.equal(ov.team_auto, false);
  assert.equal(ov.ci_rework_supported, false);
  assert.equal(ov.tournament_dedup, false);
  assert.equal(ov.tournament_visual, false);
  assert.deepEqual(ov.workflows, []);

  // Single-agent session continues working seamlessly in Community Edition
  const created = await core.dispatch(
    "session.create",
    { request_id: randomUUID(), provider: "codex", workspace_id: ws.id, prompt: "hello community" },
    { clientId: "desktop" }
  );
  assert.ok(created.session.session_id.startsWith("ade_"));

  // Proprietary DAG / team / workflow / tournament operations cleanly fail with 403
  await assert.rejects(
    core.dispatch("workflow.create", { request_id: randomUUID(), provider: "codex", objective: "dag task" }, { clientId: "desktop" }),
    (err) => err.status === 403 && err.message === COMMUNITY_DAG_UNAVAILABLE_MESSAGE
  );
  await assert.rejects(
    core.dispatch("workflow.get", { id: "wf_1" }, { clientId: "desktop" }),
    (err) => err.status === 403
  );
  await assert.rejects(
    core.dispatch("workflow.command", { id: "wf_1", action: "confirm", revision: 1 }, { clientId: "desktop" }),
    (err) => err.status === 403
  );
  await assert.rejects(
    core.dispatch(
      "session.create",
      {
        request_id: randomUUID(),
        provider: "codex",
        workspace_id: ws.id,
        prompt: "multi agent",
        team: { orchestration: "dag", routing: "auto" },
      },
      { clientId: "desktop" }
    ),
    (err) => err.status === 403 && err.message === COMMUNITY_DAG_UNAVAILABLE_MESSAGE
  );
  await assert.rejects(
    core.dispatch(
      "session.command",
      { id: created.session.session_id, action: "team", operation: "playback", revision: created.session.revision },
      { clientId: "desktop" }
    ),
    (err) => err.status === 403
  );
  await assert.rejects(
    core.dispatch(
      "tournament.visual",
      { id: created.session.session_id, revision: created.session.revision, node_ids: ["a", "b"] },
      { clientId: "desktop", visual: {} }
    ),
    (err) => err.status === 403
  );

  // Workbench project test detection remains open-source and available
  const checkPlan = await core.dispatch(
    "workbench.check",
    { operation: "plan", workspace_id: ws.id },
    { clientId: "desktop", confirmTeamTest: async () => false }
  );
  assert.equal(checkPlan.runners[0].runner, "npm");

  // Web composer hides team-setup button in Community Edition and shows it when teamSupported is true
  globalThis.window ??= { location: { origin: "http://127.0.0.1:6385", href: "http://127.0.0.1:6385/" }, navigator: { userAgent: "" } };
  globalThis.localStorage ??= { getItem: () => null, setItem() {}, removeItem() {} };
  const { start } = await import("../web/views.js");
  const baseState = {
    mode: "single",
    quickMode: false,
    workspaceId: ws.id,
    project: "demo-app",
    workspaces: [{ id: ws.id, name: "demo-app" }],
    agents: [{ id: "codex", name: "Codex", available: true, status: "signed_in" }],
    agent: "codex",
    models: {},
    rows: [],
    draft: "",
    composer: { attachments: [], chips: [] },
    detail: null,
  };
  const communityHtml = start({ ...baseState, teamSupported: false, teamAuto: false });
  assert.doesNotMatch(communityHtml, /data-do="team-setup"/);
  const fullHtml = start({ ...baseState, teamSupported: true, teamAuto: true });
  assert.match(fullHtml, /data-do="team-setup"/);
});

test("external OrchestratorEngine plugin loader validates paths and loads custom spi-v1 modules", async (t) => {
  await assert.rejects(loadOrchestratorEngineFromPath("relative/plugin.mjs"), /absolute path/);
  const dir = mkdtempSync(join(tmpdir(), "ade-ext-engine-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const spiUrl = pathToFileURL(join(repoRoot, "dist", "orchestrator-spi.js")).href;
  const pluginFile = join(dir, "pro-sidecar-bridge.mjs");
  writeFileSync(
    pluginFile,
    `import { createCommunityOrchestratorEngine, FULL_CAPABILITIES } from ${JSON.stringify(spiUrl)};
export function createOrchestratorEngine(transport = "external-module") {
  const base = createCommunityOrchestratorEngine();
  return {
    ...base,
    info: { loaded: true, edition: "full", protocol: "spi-v1", transport, name: "external-blackbox-mock", version: "1.0.0" },
    capabilities: FULL_CAPABILITIES,
  };
}
`,
    "utf8"
  );
  const loaded = await loadOrchestratorEngineFromPath(pluginFile);
  assert.equal(loaded.info.loaded, true);
  assert.equal(loaded.info.edition, "full");
  assert.equal(loaded.info.transport, "external-module");
  assert.equal(loaded.info.name, "external-blackbox-mock");
  assert.equal(loaded.capabilities.team_dag, true);
});

const hasProprietarySource = existsSync(join(repoRoot, "src", "dag", "team.ts"));

test("Community Edition export physically strips proprietary DAG engine, passes clean tsc, boots in community mode, and supports external spi-v1 plugin", { skip: !hasProprietarySource, timeout: 60000 }, async (t) => {
  assert.equal(getOrchestratorEngine().info.edition, "full");
  assert.equal(getOrchestratorEngine().info.loaded, true);

  const { exportPublicRepository } = await import("../scripts/export-public-release.mjs");
  const base = mkdtempSync(join(tmpdir(), "ade-community-export-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const outDir = join(base, "community-repo");

  const exported = exportPublicRepository({
    outDir,
    edition: "community",
    repoSlug: "example/my-mate-ade-community",
  });
  assert.equal(exported.ok, true);
  assert.equal(exported.edition, "community");
  assert.equal(exported.private, false);
  assert.equal(exported.secret_scan_ok, true);
  assert.equal(exported.pack.ok, true);
  assert.ok(exported.excluded_proprietary_files >= 16);

  // 1. Proprietary DAG files are physically absent from both src/ and dist/
  for (const absent of [
    join(outDir, "src", "dag"),
    join(outDir, "dist", "dag"),
    join(outDir, "src", "ci-rework.ts"),
    join(outDir, "dist", "ci-rework.js"),
    join(outDir, "src", "orchestrator-engine.ts"),
    join(outDir, "dist", "orchestrator-engine.js"),
    join(outDir, "scripts", "benchmark-r09.mjs"),
  ]) {
    assert.equal(existsSync(absent), false, `Proprietary path must be absent: ${absent}`);
  }
  // Open-core SPI files are present
  assert.equal(existsSync(join(outDir, "src", "orchestrator-spi.ts")), true);
  assert.equal(existsSync(join(outDir, "dist", "orchestrator-spi.js")), true);
  assert.equal(existsSync(join(outDir, "dist", "orchestrator-loader.js")), true);

  // 2. Syntax check passes inside exported Community repo
  execFileSync(process.execPath, [join(outDir, "scripts", "check-syntax.mjs")], {
    cwd: outDir,
    stdio: "pipe",
  });

  // 3. Real TypeScript compilation (`tsc --noEmit`) succeeds against stripped Community src/
  const nmLink = join(outDir, "node_modules");
  symlinkSync(join(repoRoot, "node_modules"), nmLink, process.platform === "win32" ? "junction" : "dir");
  try {
    const tscBin = join(repoRoot, "node_modules", "typescript", "bin", "tsc");
    execFileSync(process.execPath, [tscBin, "-p", join(outDir, "tsconfig.json"), "--noEmit"], {
      cwd: outDir,
      stdio: "pipe",
    });

    // 4. Community repo boots cleanly with edition="community" and rejects workflow.create
    const storeA = join(base, "store-community");
    const coreUrl = pathToFileURL(join(outDir, "dist", "core.js")).href;
    const probeScript = `
      import assert from "node:assert/strict";
      import { createCore } from ${JSON.stringify(coreUrl)};
      const core = createCore(${JSON.stringify(storeA)}, async () => ({ text: "ok" }), async () => [], async () => ({ source: "m", models: [] }), undefined, undefined, { triggerScheduler: false });
      try {
        const ov = await core.dispatch("overview", {}, { clientId: "desktop" });
        let rejected = 0;
        try { await core.dispatch("workflow.create", { request_id: "r1", provider: "codex", objective: "x" }, { clientId: "desktop" }); }
        catch (e) { rejected = e.status || -1; }
        console.log(JSON.stringify({ edition: ov.edition, engine: ov.orchestrator_engine, team_dag: ov.team_dag, rejected }));
      } finally { core.stop(); }
    `;
    const cleanEnv = { ...process.env };
    delete cleanEnv.MY_MATE_ADE_ORCHESTRATOR_ENGINE;
    const communityOut = JSON.parse(
      execFileSync(process.execPath, ["--experimental-sqlite", "--input-type=module", "-e", probeScript], {
        cwd: outDir,
        env: cleanEnv,
        encoding: "utf8",
      }).trim()
    );
    assert.equal(communityOut.edition, "community");
    assert.equal(communityOut.engine.loaded, false);
    assert.equal(communityOut.engine.transport, "none");
    assert.equal(communityOut.team_dag, false);
    assert.equal(communityOut.rejected, 403);

    // 5. Same unmodified Community binary loads an external closed-source spi-v1 engine via env var
    const spiUrl = pathToFileURL(join(outDir, "dist", "orchestrator-spi.js")).href;
    const extPlugin = join(base, "blackbox-engine.mjs");
    writeFileSync(
      extPlugin,
      `import { createCommunityOrchestratorEngine, FULL_CAPABILITIES } from ${JSON.stringify(spiUrl)};
export function createOrchestratorEngine(transport = "external-module") {
  const base = createCommunityOrchestratorEngine();
  return {
    ...base,
    info: { loaded: true, edition: "full", protocol: "spi-v1", transport, name: "external-blackbox-pro", version: "2.0.0" },
    capabilities: FULL_CAPABILITIES,
  };
}
`,
      "utf8"
    );
    const storeB = join(base, "store-ext");
    const extProbeScript = `
      import { createCore } from ${JSON.stringify(coreUrl)};
      const core = createCore(${JSON.stringify(storeB)}, async () => ({ text: "ok" }), async () => [], async () => ({ source: "m", models: [] }), undefined, undefined, { triggerScheduler: false });
      try {
        const ov = await core.dispatch("overview", {}, { clientId: "desktop" });
        console.log(JSON.stringify({ edition: ov.edition, engine: ov.orchestrator_engine, team_dag: ov.team_dag }));
      } finally { core.stop(); }
    `;
    const extOut = JSON.parse(
      execFileSync(process.execPath, ["--experimental-sqlite", "--input-type=module", "-e", extProbeScript], {
        cwd: outDir,
        env: { ...cleanEnv, MY_MATE_ADE_ORCHESTRATOR_ENGINE: extPlugin },
        encoding: "utf8",
      }).trim()
    );
    assert.equal(extOut.edition, "full");
    assert.equal(extOut.engine.loaded, true);
    assert.equal(extOut.engine.transport, "external-module");
    assert.equal(extOut.engine.name, "external-blackbox-pro");
    assert.equal(extOut.team_dag, true);
  } finally {
    rmSync(nmLink, { recursive: true, force: true });
  }

  const pkg = JSON.parse(readFileSync(join(outDir, "package.json"), "utf8"));
  assert.equal(pkg.adeEdition, "community");
  assert.equal(pkg.private, false);
});
