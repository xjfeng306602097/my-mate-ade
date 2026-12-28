#!/usr/bin/env node
/**
 * Reproducible Public-Link Install, Real Previous-Version Upgrade & Rollback Verification Harness.
 *
 * Runs strictly in an isolated temp workspace with empty config/env (NEVER touches user's real AppData
 * or running desktop Electron processes):
 *
 * Stage 1 — Zero-config public-link install & checksum verification:
 *   - Serves dist/ & packaging/ over a local HTTP public-release mirror using exact public release paths.
 *   - Downloads Windows public ZIP, Android APK, SHA256SUMS.txt, Scoop & Winget manifests, and release-manifest.json.
 *   - Independently verifies SHA-256 checksums against every manifest & SHA256SUMS.txt.
 *   - Extracts the downloaded Windows public ZIP into a clean directory (no hosted-relay.local.json)
 *     and runs `ade doctor --json` from the freshly installed directory in a zero-config environment.
 *
 * Stage 2 — Real previous release (releases/0.8.14) -> upgraded public build:
 *   - Loads REAL `releases/0.8.14/resources/app/dist/core.js` (when present) to create a real awaiting_review
 *     DAG write task (genuinely missing team-proofs/<sid>.json), preferences, triggers, and personal relay config.
 *   - Applies a manual human edit on disk during shutdown/upgrade.
 *   - Boots the newly installed public build (`cleanInstall/resources/app/dist/core.js`) against the SAME store.
 *   - Verifies preferences, workspaces, triggers, personal relay isolation, and that approving the legacy
 *     awaiting_review task pauses writing with pending file list, preserves the human edit, and completes cleanly
 *     after `confirm_proof` (`rebuild_baseline`).
 *
 * Stage 3 — Real rollback readability verification (upgraded -> releases/0.8.14):
 *   - Boots REAL `releases/0.8.14/resources/app/dist/core.js` + `settings-database.js` BACK against the SAME store.
 *   - Verifies SQLite `PRAGMA user_version === 1`, `PRAGMA integrity_check === "ok"`, preferences readable,
 *     `overview` & `session.get` succeed on the upgraded session, and human edits remain intact on disk.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const version = pkg.version;

const { parseSha256Sums, verifyArtifactChecksum } = await import(new URL("../dist/version.js", import.meta.url));
const { resolveHostedOrigins } = await import(new URL("../dist/phone/hosted.js", import.meta.url));
const { extractZipSafely } = await import(new URL("../dist/adapters.js", import.meta.url));

function git(dir, ...args) {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
}

async function waitFor(fn, label, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

const temp = mkdtempSync(join(tmpdir(), "ade-upgrade-rollback-"));
const cleanHome = join(temp, "clean-home");
const cleanStore = join(temp, "clean-store");
const installDir = join(temp, "installed-public");
const upgradeStore = join(temp, "upgrade-store");
const repoDir = join(temp, "sample-repo");
mkdirSync(cleanHome, { recursive: true });
mkdirSync(cleanStore, { recursive: true });
mkdirSync(installDir, { recursive: true });
mkdirSync(upgradeStore, { recursive: true });
mkdirSync(join(repoDir, "src"), { recursive: true });

// Initialize clean git repo for real DAG awaiting_review task
writeFileSync(join(repoDir, "src", "feature.txt"), "initial-v0\n", "utf8");
writeFileSync(join(repoDir, "README.md"), "# Sample\n", "utf8");
git(repoDir, "init", "-q");
git(repoDir, "config", "core.autocrlf", "false");
git(repoDir, "config", "user.name", "ReleaseVerify");
git(repoDir, "config", "user.email", "verify@example.com");
git(repoDir, "add", ".");
git(repoDir, "commit", "-qm", "init");

const winZipName = `My-Mate-ADE-${version}-Windows-x64.zip`;
const signedApk = `My-Mate-ADE-${version}-release.apk`;
const apkName = existsSync(join(root, "dist", signedApk)) ? signedApk : `My-Mate-ADE-${version}-debug.apk`;
const distWinZip = join(root, "dist", winZipName);
const distApk = join(root, "dist", apkName);
const distSums = join(root, "dist", "SHA256SUMS.txt");
const distManifest = join(root, "dist", "release-manifest.json");
const scoopFile = join(root, "packaging", "scoop", "my-mate-ade.json");
const wingetFile = join(root, "packaging", "winget", "MyMate.ADE.yaml");

let server, verificationError;
const openCores = new Set();
const openDbs = new Set();
const trackCore = (c) => { openCores.add(c); return c; };
const trackDb = (d) => { openDbs.add(d); return d; };
const closeCore = (c) => { if (openCores.delete(c)) c.stop(); };
const closeDb = (d) => { if (openDbs.delete(d)) d.close(); };
try {
  // -------------------------------------------------------------------------
  // Stage 1: Zero-config public-link download, SHA-256 check, clean install
  // -------------------------------------------------------------------------
  let installedAppDir = root;
  let stage1Summary = "skipped (no built public ZIP in dist/)";

  if (existsSync(distWinZip) && existsSync(distSums)) {
    const publicFiles = new Map([
      [`/releases/download/v${version}/${winZipName}`, distWinZip],
      [`/releases/download/v${version}/SHA256SUMS.txt`, distSums],
      [`/packaging/scoop/my-mate-ade.json`, scoopFile],
      [`/packaging/winget/MyMate.ADE.yaml`, wingetFile],
    ]);
    if (existsSync(distApk)) publicFiles.set(`/releases/download/v${version}/${apkName}`, distApk);
    if (existsSync(distManifest)) publicFiles.set(`/releases/download/v${version}/release-manifest.json`, distManifest);

    server = createServer((req, res) => {
      const target = publicFiles.get(req.url || "");
      if (!target || !existsSync(target)) {
        res.writeHead(404).end("not found");
        return;
      }
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(readFileSync(target));
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // Fetch manifests & SHA256SUMS.txt via HTTP public links
    const sumsText = await (await fetch(`${baseUrl}/releases/download/v${version}/SHA256SUMS.txt`)).text();
    const sumsMap = parseSha256Sums(sumsText);
    const scoopJson = JSON.parse(await (await fetch(`${baseUrl}/packaging/scoop/my-mate-ade.json`)).text());
    const wingetText = await (await fetch(`${baseUrl}/packaging/winget/MyMate.ADE.yaml`)).text();
    const wingetSha = /InstallerSha256:\s*([A-Fa-f0-9]{64})/.exec(wingetText)?.[1]?.toLowerCase();
    assert.ok(sumsMap.has(winZipName), "SHA256SUMS.txt must contain Windows ZIP");
    assert.equal(scoopJson.version, version);
    assert.equal(scoopJson.architecture["64bit"].hash.toLowerCase(), sumsMap.get(winZipName));
    assert.equal(wingetSha, sumsMap.get(winZipName));

    // Download Windows public ZIP from public URL and verify SHA-256
    const winBytes = Buffer.from(await (await fetch(`${baseUrl}/releases/download/v${version}/${winZipName}`)).arrayBuffer());
    const winCheck = verifyArtifactChecksum(winBytes, sumsMap.get(winZipName));
    assert.equal(winCheck.ok, true, `Windows ZIP checksum mismatch: ${winCheck.actual} !== ${winCheck.expected}`);

    // Download Android APK from public URL (if built) and verify SHA-256
    let apkVerified = false;
    if (existsSync(distApk) || sumsMap.has(signedApk) || sumsMap.has(apkName)) {
      assert.ok(existsSync(distApk) && sumsMap.has(apkName), "Android APK and its release checksum must be present together");
      assert.ok(!sumsMap.has(signedApk) || apkName === signedApk, "The signed Android release is missing");
      const apkBytes = Buffer.from(await (await fetch(`${baseUrl}/releases/download/v${version}/${apkName}`)).arrayBuffer());
      const apkCheck = verifyArtifactChecksum(apkBytes, sumsMap.get(apkName));
      assert.equal(apkCheck.ok, true, `Android APK checksum mismatch: ${apkCheck.actual} !== ${apkCheck.expected}`);
      apkVerified = true;
    }

    if (existsSync(distManifest)) {
      const rmJson = JSON.parse(await (await fetch(`${baseUrl}/releases/download/v${version}/release-manifest.json`)).text());
      assert.equal(rmJson.version, version);
      const rmWin = rmJson.artifacts.find((a) => a.filename === winZipName);
      assert.equal(rmWin?.sha256, winCheck.actual);
      if (apkVerified) {
        const rmApk = rmJson.artifacts.find((a) => a.filename === apkName);
        assert.equal(rmApk?.sha256, sumsMap.get(apkName));
      }
    }

    // Extract downloaded public ZIP into clean zero-config install directory
    const downloadedZip = join(temp, winZipName);
    writeFileSync(downloadedZip, winBytes);
    if (process.platform === "win32") {
      execFileSync(
        "powershell",
        ["-NoProfile", "-NonInteractive", "-Command",
          "Expand-Archive -LiteralPath $env:ADE_CHECK_ZIP -DestinationPath $env:ADE_CHECK_DIR -Force -ErrorAction Stop"],
        { env: { ...process.env, ADE_CHECK_ZIP: downloadedZip, ADE_CHECK_DIR: installDir },
          stdio: "pipe", windowsHide: true, timeout: 120000 }
      );
    } else {
      extractZipSafely(winBytes, installDir);
    }
    installedAppDir = join(installDir, "resources", "app");
    assert.equal(existsSync(join(installDir, "My Mate ADE.exe")), true);
    assert.equal(existsSync(join(installDir, "ade.cmd")), true);
    assert.equal(existsSync(join(installDir, "ade.exe")), true);
    assert.equal(existsSync(join(installedAppDir, "dist", "core.js")), true);
    assert.equal(existsSync(join(installedAppDir, "hosted-relay.local.json")), false, "Public install must NOT contain hosted-relay.local.json");

    // Run `ade doctor --json` inside zero-config environment (clean env, clean home, empty store)
    const cleanEnv = {
      PATH: process.env.PATH || "",
      SystemRoot: process.env.SystemRoot || "C:\\Windows",
      COMSPEC: process.env.COMSPEC || "C:\\Windows\\System32\\cmd.exe",
      TEMP: temp,
      TMP: temp,
      USERPROFILE: cleanHome,
      HOME: cleanHome,
      APPDATA: join(cleanHome, "AppData", "Roaming"),
      LOCALAPPDATA: join(cleanHome, "AppData", "Local"),
      MATE_ADE_HOME: cleanHome,
    };
    const native = process.platform === "win32";
    const doctorRaw = execFileSync(
      native ? join(installDir, "ade.exe") : process.execPath,
      [...(native ? [] : ["--experimental-sqlite", join(installedAppDir, "scripts", "ade-cli.mjs")]), "doctor", "--store", cleanStore, "--json"],
      { cwd: cleanHome, env: cleanEnv, windowsHide: true, timeout: 60000, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }
    );
    const doctor = JSON.parse(doctorRaw);
    assert.equal(doctor.sqlite?.ok, true, "Fresh clean install doctor must confirm SQLite OK");
    assert.equal(doctor.version, version);
    assert.equal(doctor.build?.status, "current", "Extracted runtime must match its recorded bytes");
    if (existsSync(distManifest)) {
      const release = JSON.parse(readFileSync(distManifest,"utf8"));
      assert.equal(doctor.build.source_fingerprint, release.source_fingerprint, "Extracted host and source manifest must agree");
    }
    stage1Summary = `PASS (HTTP download + SHA256 verified ZIP=${winCheck.actual.slice(0, 12)}…${apkVerified ? ` APK=${sumsMap.get(apkName).slice(0, 12)}…` : ""}, clean extract 0 leaks, doctor OK)`;
  }

  // -------------------------------------------------------------------------
  // Stage 2: Real Previous Version (releases/0.8.14) -> Upgrade to Public Build
  // -------------------------------------------------------------------------
  const prevReleaseApp = join(root, "releases", "0.8.14", "resources", "app");
  const hasRealPrev = existsSync(join(prevReleaseApp, "dist", "core.js")) && existsSync(join(prevReleaseApp, "dist", "settings-database.js"));
  const prevCoreUrl = hasRealPrev
    ? pathToFileURL(join(prevReleaseApp, "dist", "core.js")).href
    : pathToFileURL(join(root, "dist", "core.js")).href;
  const prevDbUrl = hasRealPrev
    ? pathToFileURL(join(prevReleaseApp, "dist", "settings-database.js")).href
    : pathToFileURL(join(root, "dist", "settings-database.js")).href;
  const newCoreUrl = pathToFileURL(join(installedAppDir, "dist", "core.js")).href;
  const newDbUrl = pathToFileURL(join(installedAppDir, "dist", "settings-database.js")).href;

  const { createCore: createPrevCore } = await import(prevCoreUrl);
  const { SettingsDatabase: PrevSettingsDatabase } = await import(prevDbUrl);
  const { createCore: createNewCore } = await import(newCoreUrl);
  const { SettingsDatabase: NewSettingsDatabase } = await import(newDbUrl);

  const makeRunner = (phaseTag) => async (turn) => {
    const workDir = turn.workspacePath || repoDir;
    const nodeId = turn.nodeId || "";
    if (nodeId === "r1-task-w1") {
      writeFileSync(join(workDir, "src", "feature.txt"), "v0814-wave1-output\n", "utf8");
      return { threadId: randomUUID(), text: `${phaseTag}: w1 done`, inputTokens: 10, outputTokens: 8 };
    }
    if (nodeId === "r1-task-w2") {
      const existing = readFileSync(join(workDir, "src", "feature.txt"), "utf8");
      writeFileSync(join(workDir, "src", "feature.txt"), existing + "v0815-wave2-append\n", "utf8");
      return { threadId: randomUUID(), text: `${phaseTag}: w2 done`, inputTokens: 10, outputTokens: 8 };
    }
    if (turn.responseFormat === "json") {
      return {
        threadId: randomUUID(),
        text: JSON.stringify({ summary: "verified", checks: [{ id: "c1", status: "passed", evidence: "ok" }] }),
        inputTokens: 6,
        outputTokens: 6,
      };
    }
    return { threadId: randomUUID(), text: `${phaseTag}: reply`, inputTokens: 5, outputTokens: 5 };
  };

  // Boot REAL v0.8.14 against upgradeStore
  const dbPrev = trackDb(new PrevSettingsDatabase(upgradeStore));
  const prefsPrev = dbPrev.preferences({ theme: "dark", compact: true, attention: true });
  assert.equal(prefsPrev.theme, "dark");

  // Seed user's isolated personal relay in store/hosted-relay.json
  writeFileSync(
    join(upgradeStore, "hosted-relay.json"),
    JSON.stringify({ origin: "https://personal-relay.example.com", backup: "https://backup-relay.example.com" }, null, 2) + "\n",
    { mode: 0o600 }
  );

  const corePrev = trackCore(createPrevCore(
    upgradeStore,
    makeRunner("v0.8.14"),
    async () => [{ id: "codex", available: true }, { id: "claude", available: true }],
    async () => ({ models: [], source: "none" }),
    undefined,
    dbPrev,
    { triggerScheduler: false }
  ));
  await corePrev.scan();
  const desktop = { clientId: "desktop", confirmTeamTest: async () => true };
  const ws = corePrev.workspaces.add(repoDir);

  await corePrev.dispatch(
    "trigger.create",
    { kind: "webhook", name: "升级前触发器", workspace_id: ws.id, prompt: "巡检" },
    desktop
  );

  const createdTeam = await corePrev.dispatch(
    "session.create",
    {
      request_id: randomUUID(),
      provider: "codex",
      workspace_id: ws.id,
      prompt: "真实上一版待审升级任务",
      team: {
        orchestration: "dag",
        agents: [{ provider: "codex" }, { provider: "claude" }],
        writer: { provider: "codex" },
        reviewer: { provider: "claude" },
        auto: false,
        test: false,
        reviewPolicy: "key",
        parallelWrites: true,
        blueprintMode: "strict",
        blueprint: {
          id: "upgrade-task",
          name: "Upgrade Task",
          nodes: [
            { id: "w1", title: "Step 1", kind: "write", provider: "codex", depends_on: [], review_after: true, instruction: "edit feature" },
            { id: "w2", title: "Step 2", kind: "write", provider: "codex", depends_on: ["w1"], instruction: "append feature" },
          ],
          criteria: [{ id: "c1", title: "feature updated" }],
        },
      },
    },
    desktop
  );
  const teamSid = createdTeam.session.session_id;
  await waitFor(
    async () => {
      const s = (await corePrev.dispatch("session.get", { id: teamSid }, desktop)).session;
      return s.team?.phase === "awaiting_review" && s.team?.reviewId === "r1-task-w1" ? s : null;
    },
    "v0.8.14 awaiting_review gate"
  );
  closeCore(corePrev);
  closeDb(dbPrev);

  // If fallback ran against new version, simulate missing proof; real v0.8.14 naturally has NO team-proofs/<sid>.json!
  const proofPath = join(upgradeStore, "team-proofs", `${teamSid}.json`);
  if (hasRealPrev) {
    assert.equal(existsSync(proofPath), false, "Real v0.8.14 genuinely creates no team-proofs file");
  } else {
    rmSync(proofPath, { force: true });
  }

  // Simulate user editing src/feature.txt manually before/during upgrade
  writeFileSync(join(repoDir, "src", "feature.txt"), "v0814-wave1-output\nUSER-MANUAL-EDIT-BEFORE-UPGRADE\n", "utf8");

  // Boot newly installed public build against the SAME upgradeStore
  const resolvedRelay = resolveHostedOrigins({ env: {}, localFile: "", storeDir: upgradeStore });
  assert.equal(resolvedRelay.origin, "https://personal-relay.example.com");
  assert.equal(resolvedRelay.backup, "https://backup-relay.example.com");

  const dbNew = trackDb(new NewSettingsDatabase(upgradeStore));
  assert.equal(dbNew.preferences({}).theme, "dark");
  assert.equal(dbNew.preferences({}).compact, true);

  const coreNew = trackCore(createNewCore(
    upgradeStore,
    makeRunner(`v${version}`),
    async () => [{ id: "codex", available: true }, { id: "claude", available: true }],
    async () => ({ models: [], source: "none" }),
    undefined,
    dbNew,
    { triggerScheduler: false }
  ));
  await coreNew.scan();
  const ovNew = await coreNew.dispatch("overview", {}, desktop);
  assert.equal(ovNew.workspaces.length, 1);
  assert.ok(ovNew.sessions.some((s) => s.session_id === teamSid));
  assert.equal((await coreNew.dispatch("trigger.list", {}, desktop)).items.length, 1);

  const getNew = async () => (await coreNew.dispatch("session.get", { id: teamSid }, desktop)).session;
  const curBeforeApprove = await getNew();
  await coreNew.dispatch(
    "session.command",
    {
      request_id: randomUUID(),
      id: teamSid,
      action: "team",
      operation: "approve_step",
      revision: curBeforeApprove.revision,
      node_id: "r1-task-w1",
    },
    desktop
  );

  // Must pause writing first & list src/feature.txt while preserving USER-MANUAL-EDIT-BEFORE-UPGRADE
  const paused = await waitFor(
    async () => {
      const s = await getNew();
      return s.team?.phase === "paused" && s.team?.proofConfirmation ? s : null;
    },
    `upgraded v${version} paused for missing proof confirmation`
  );
  assert.ok(paused.team.proofConfirmation.files.some((f) => f.path === "src/feature.txt"));
  assert.ok(readFileSync(join(repoDir, "src", "feature.txt"), "utf8").includes("USER-MANUAL-EDIT-BEFORE-UPGRADE"));

  // User confirms rebuild_baseline -> continues cleanly and preserves manual edit!
  await coreNew.dispatch(
    "session.command",
    {
      request_id: randomUUID(),
      id: teamSid,
      action: "team",
      operation: "confirm_proof",
      revision: paused.revision,
      choice: "rebuild_baseline",
    },
    desktop
  );
  const ready = await waitFor(
    async () => {
      const s = await getNew();
      if (s.team?.phase === "blocked") assert.fail(`Unexpected block after confirm_proof: ${s.team.error}`);
      return s.team?.phase === "ready" ? s : null;
    },
    "upgraded task reaches ready after confirm_proof"
  );
  assert.equal(ready.team.phase, "ready");
  assert.equal(existsSync(proofPath), true, "upgraded runtime persists new team-proofs file");
  const finalFeature = readFileSync(join(repoDir, "src", "feature.txt"), "utf8");
  assert.ok(finalFeature.includes("USER-MANUAL-EDIT-BEFORE-UPGRADE"), "human edit preserved through upgrade");
  assert.ok(finalFeature.includes("v0815-wave2-append"), "wave 2 continued cleanly after confirmation");
  closeCore(coreNew);
  closeDb(dbNew);

  // -------------------------------------------------------------------------
  // Stage 3: Real Rollback Readability Verification (back to releases/0.8.14)
  // -------------------------------------------------------------------------
  const rawDb = new DatabaseSync(join(upgradeStore, "settings.sqlite"));
  try {
    assert.equal(rawDb.prepare("PRAGMA user_version").get()?.user_version, 1, "SQLite user_version must stay 1 for rollback");
    assert.equal(rawDb.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
  } finally {
    rawDb.close();
  }

  const dbRollback = trackDb(new PrevSettingsDatabase(upgradeStore));
  assert.equal(dbRollback.preferences({}).theme, "dark");
  assert.equal(dbRollback.preferences({}).compact, true);
  const coreRollback = trackCore(createPrevCore(
    upgradeStore,
    makeRunner("rollback-v0.8.14"),
    async () => [{ id: "codex", available: true }, { id: "claude", available: true }],
    async () => ({ models: [], source: "none" }),
    undefined,
    dbRollback,
    { triggerScheduler: false }
  ));
  await coreRollback.scan();
  const ovRollback = await coreRollback.dispatch("overview", {}, desktop);
  assert.equal(ovRollback.workspaces.length, 1);
  assert.ok(ovRollback.sessions.some((s) => s.session_id === teamSid));
  const sessRollback = (await coreRollback.dispatch("session.get", { id: teamSid }, desktop)).session;
  assert.equal(sessRollback.session_id, teamSid);
  assert.equal(sessRollback.team?.phase, "ready");
  assert.ok(readFileSync(join(repoDir, "src", "feature.txt"), "utf8").includes("USER-MANUAL-EDIT-BEFORE-UPGRADE"));
  closeCore(coreRollback);
  closeDb(dbRollback);

  console.log(`Upgrade & Rollback verification PASSED (v${version}):`);
  console.log(`  Stage 1 (Public-link zero-config install): ${stage1Summary}`);
  console.log(`  Stage 2 (${hasRealPrev ? "Real releases/0.8.14" : "Simulated prev"} -> v${version} awaiting_review upgrade): PASS (paused on missing proof, preserved manual edit, completed cleanly)`);
  console.log(`  Stage 3 (Rollback readability -> ${hasRealPrev ? "Real releases/0.8.14" : "Schema v1"}): PASS (SQLite v1 ok, overview & session.get readable)`);
} catch (error) {
  verificationError = error;
  throw error;
} finally {
  for (const c of [...openCores]) { try { closeCore(c); } catch { /* ignore */ } }
  for (const d of [...openDbs]) { try { closeDb(d); } catch { /* ignore */ } }
  if (server) await new Promise((r) => server.close(r));
  try {
    rmSync(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  } catch (error) {
    // Keep the original launcher / migration error visible if a locked file
    // also prevents removing the temporary installation.
    if (verificationError) throw new AggregateError([verificationError, error], "Upgrade check and temporary install cleanup failed");
    throw error;
  }
}
