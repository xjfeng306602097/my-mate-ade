import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  AdapterStore,
  DEFAULT_ACP_REGISTRY_URL,
  probeAcpHandshake,
  runAcpAdapter,
} from "../dist/adapters.js";
import { createCore } from "../dist/core.js";
import { PlaybookStore } from "../dist/playbooks.js";
import { SettingsDatabase } from "../dist/settings-database.js";

async function waitFor(check, reason, timeoutMs = 20_000) {
  const limit = Date.now() + timeoutMs;
  while (true) {
    const val = await check();
    if (val) return val;
    if (Date.now() >= limit) assert.fail(`Timed out waiting for: ${reason}`);
    await delay(20);
  }
}

function makeGitProject(baseDir) {
  const root = join(baseDir, "repo");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "test"), { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "rework-fixture", version: "1.0.0", type: "module", scripts: { test: "node --test test/math.test.mjs" } }, null, 2) + "\n"
  );
  writeFileSync(join(root, "src", "math.mjs"), "export function add(a, b) { return a + b; }\n");
  writeFileSync(
    join(root, "test", "math.test.mjs"),
    'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/math.mjs";\ntest("add", () => { assert.equal(add(1, 2), 3); });\n'
  );
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c", "user.name=Test",
        "-c", "user.email=test@example.invalid",
        "-c", "core.autocrlf=false",
        "-c", "core.hooksPath=" + join(baseDir, "no-hooks"),
        "-c", "commit.gpgsign=false",
        ...args,
      ],
      {
        cwd: root,
        windowsHide: true,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: join(baseDir, "empty-config"),
          GIT_TERMINAL_PROMPT: "0",
        },
      }
    );
  git("init", "-q", "--template=");
  git("add", "--all");
  git("commit", "-qm", "initial");
  return { root, git };
}

async function runStrictBlueprintScenario(t, opts = {}) {
  const {
    parallelWrites = true,
    failFirstReview = true,
    ambiguousFailure = false,
    injectManualEditAtIntegrateReview = false,
  } = opts;

  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-rework-")));
  const { root, git } = makeGitProject(base);
  const dataDir = join(base, "data");
  const pbStore = new PlaybookStore(dataDir);
  const showcase = pbStore.list().find((p) => p.id === "issue-to-pr-strict");
  assert.ok(showcase);

  const db = new SettingsDatabase(dataDir);
  let reviewCalls = 0;
  let reworkWrites = 0;

  const run = async (turn) => {
    const dir = turn.workspacePath || root;
    const nid = turn.nodeId || "";
    if (nid.endsWith("-spec")) {
      return { threadId: randomUUID(), text: "已确认需求：在 src/math.mjs 增加 subtract，在 test/math.test.mjs 补测试。", inputTokens: 10, outputTokens: 10 };
    }
    if (nid.endsWith("-impl_core")) {
      writeFileSync(
        join(dir, "src", "math.mjs"),
        "export function add(a, b) { return a + b; }\nexport function subtract(a, b) { return a - b; }\n"
      );
      return { threadId: randomUUID(), text: "已在 src/math.mjs 实现 subtract。", inputTokens: 10, outputTokens: 10 };
    }
    if (nid.endsWith("-impl_tests")) {
      writeFileSync(
        join(dir, "test", "math.test.mjs"),
        'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add, subtract } from "../src/math.mjs";\ntest("add", () => { assert.equal(add(1, 2), 3); });\ntest("subtract", () => { assert.equal(subtract(5, 2), 3); });\n'
      );
      return { threadId: randomUUID(), text: "已在 test/math.test.mjs 添加 subtract 基础测试。", inputTokens: 10, outputTokens: 10 };
    }
    if (nid.endsWith("-integrate")) {
      // Touch README to simulate integration summary update
      writeFileSync(join(dir, "README.md"), "# Math Module\nAdded subtract()\n");
      return { threadId: randomUUID(), text: "已完成联调核对。", inputTokens: 10, outputTokens: 10 };
    }
    if (nid.endsWith("-write")) {
      reworkWrites++;
      // Rework edits the EXISTING test/math.test.mjs file from Round 1!
      const prev = readFileSync(join(dir, "test", "math.test.mjs"), "utf8");
      writeFileSync(
        join(dir, "test", "math.test.mjs"),
        prev + 'test("subtract negative", () => { assert.equal(subtract(2, 5), -3); });\n'
      );
      return { threadId: randomUUID(), text: "已在 test/math.test.mjs 补充负数边界用例。", inputTokens: 10, outputTokens: 10 };
    }
    if (nid.endsWith("-review")) {
      reviewCalls++;
      if (reviewCalls === 1 && failFirstReview) {
        return {
          threadId: randomUUID(),
          text: JSON.stringify({
            summary: "缺少负数边界测试",
            checks: [
              { id: "c-core", status: "passed", evidence: "src/math.mjs 实现正确。" },
              {
                id: "c-tests",
                status: "failed",
                evidence: "test/math.test.mjs 缺少负数边界测试。",
                ...(ambiguousFailure ? {} : { node_id: "r1-task-impl_tests" }),
              },
              { id: "c-clean", status: "passed", evidence: "联调无越界。" },
            ],
          }),
          inputTokens: 10,
          outputTokens: 10,
        };
      }
      const testBody = readFileSync(join(root, "test", "math.test.mjs"), "utf8");
      const hasEdge = testBody.includes("subtract negative");
      return {
        threadId: randomUUID(),
        text: JSON.stringify({
          summary: "全部验收通过",
          checks: [
            { id: "c-core", status: "passed", evidence: "src/math.mjs 符合要求。" },
            { id: "c-tests", status: !failFirstReview || hasEdge ? "passed" : "failed", evidence: "单元测试完整并通过。" },
            { id: "c-clean", status: "passed", evidence: "交付干净。" },
          ],
        }),
        inputTokens: 10,
        outputTokens: 10,
      };
    }
    return { threadId: randomUUID(), text: "ok", inputTokens: 5, outputTokens: 5 };
  };

  const core = createCore(
    dataDir,
    run,
    async () => [
      { id: "codex", available: true },
      { id: "claude", available: true },
    ],
    async () => ({ models: [], source: "none" }),
    undefined,
    db,
    { triggerScheduler: false }
  );
  t.after(() => {
    core.stop();
    db.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  });
  await core.scan();
  const wsId = core.workspaces.add(root).id;
  const desktopAccess = {
    clientId: "desktop",
    confirmTeamTest: async () => true,
  };

  const created = await core.dispatch(
    "session.create",
    {
      request_id: randomUUID(),
      provider: "codex",
      workspace_id: wsId,
      prompt: "实现 subtract 函数并补齐测试",
      team: {
        orchestration: "dag",
        agents: [{ provider: "codex" }, { provider: "claude" }],
        writer: { provider: "codex" },
        reviewer: { provider: "claude" },
        auto: true,
        test: true,
        testRunner: "npm",
        reviewPolicy: "key",
        parallelWrites,
        blueprintMode: "strict",
        blueprint: {
          id: showcase.id,
          name: showcase.name,
          nodes: showcase.nodes.map((n) => ({ ...n, title: n.name })),
          criteria: showcase.acceptance_criteria,
        },
      },
    },
    desktopAccess
  );
  const sid = created.session.session_id;
  const get = async () => (await core.dispatch("session.get", { id: sid }, desktopAccess)).session;
  const approve = async (nodeId) => {
    const cur = await get();
    return (
      await core.dispatch(
        "session.command",
        {
          request_id: randomUUID(),
          id: sid,
          action: "team",
          operation: "approve_step",
          revision: cur.revision,
          node_id: nodeId,
        },
        desktopAccess
      )
    ).session;
  };

  // Gate 1: spec review
  const atSpec = await waitFor(async () => {
    const s = await get();
    return s.team.phase === "awaiting_review" && s.team.reviewId === "r1-task-spec" ? s : null;
  }, "spec review gate");
  assert.equal(atSpec.team.reviewId, "r1-task-spec");
  await approve("r1-task-spec");

  // Gate 2: integrate review (after parallel/serial writes)
  const atIntegrate = await waitFor(async () => {
    const s = await get();
    return s.team.phase === "awaiting_review" && s.team.reviewId === "r1-task-integrate" ? s : null;
  }, "integrate review gate");
  assert.equal(atIntegrate.team.reviewId, "r1-task-integrate");

  if (injectManualEditAtIntegrateReview) {
    const current = readFileSync(join(root, "test", "math.test.mjs"), "utf8");
    writeFileSync(join(root, "test", "math.test.mjs"), current + "// HUMAN MANUAL EDIT\n");
  }

  await approve("r1-task-integrate");

  if (!failFirstReview) {
    const ready = await waitFor(async () => {
      const s = await get();
      return s.team.phase === "ready" ? s : null;
    }, "round 1 ready");
    return { core, desktopAccess, sid, root, git, finalSession: ready, reworkWrites, get };
  }

  if (ambiguousFailure) {
    const needsFix = await waitFor(async () => {
      const s = await get();
      return s.team.phase === "needs_fix" ? s : null;
    }, "needs_fix on ambiguous responsibility");
    return { core, desktopAccess, sid, root, git, finalSession: needsFix, reworkWrites, get };
  }

  if (injectManualEditAtIntegrateReview) {
    const blocked = await waitFor(async () => {
      const s = await get();
      return s.team.phase === "blocked" ? s : null;
    }, "blocked on manual external edit");
    return { core, desktopAccess, sid, root, git, finalSession: blocked, reworkWrites, get };
  }

  // Round 2 rework runs directly into re-test & re-review without redundant manual review_after gate in key mode.
  const ready = await waitFor(async () => {
    const s = await get();
    if (s.team.phase === "blocked") assert.fail(`Unexpected block after r2-write: ${s.team.error}`);
    return s.team.round === 2 && s.team.phase === "ready" ? s : null;
  }, "round 2 ready");
  assert.equal(ready.team.round, 2);
  return { core, desktopAccess, sid, root, git, finalSession: ready, reworkWrites, get };
}

// ---------------------------------------------------------------------------
// Defect 1: Post-review parallel & serial same-file rework + external edit guard
// ---------------------------------------------------------------------------
test("Defect 1: parallel post-review same-file rework succeeds 3/3 times when no external edits occur", async (t) => {
  for (let runIdx = 1; runIdx <= 3; runIdx++) {
    const { root, finalSession, reworkWrites } = await runStrictBlueprintScenario(t, {
      parallelWrites: true,
      failFirstReview: true,
      injectManualEditAtIntegrateReview: false,
    });
    assert.equal(finalSession.team.phase, "ready", `parallel run #${runIdx} should complete Round 2`);
    assert.equal(finalSession.team.round, 2);
    assert.equal(reworkWrites, 1);
    const testStepR2 = finalSession.team.steps.find((s) => s.round === 2 && s.kind === "test");
    assert.equal(testStepR2?.passed, true, `Round 2 real npm test must pass (run #${runIdx})`);
    const finalTestContent = readFileSync(join(root, "test", "math.test.mjs"), "utf8");
    assert.match(finalTestContent, /subtract negative/);
  }
});

test("Defect 1: parallel rework pauses with conflict protection when a human manually edits the file during review", async (t) => {
  const { root, finalSession } = await runStrictBlueprintScenario(t, {
    parallelWrites: true,
    failFirstReview: true,
    injectManualEditAtIntegrateReview: true,
  });
  assert.equal(finalSession.team.phase, "blocked");
  assert.match(finalSession.team.error || "", /原项目已有改动|外部改动|冲突/);
  const r2Write = finalSession.team.steps.find((s) => s.id === "r2-write");
  assert.equal(r2Write?.status, "failed");
  // User's manual edit MUST remain 100% preserved and NOT overwritten!
  const testContent = readFileSync(join(root, "test", "math.test.mjs"), "utf8");
  assert.match(testContent, /HUMAN MANUAL EDIT/);
  assert.doesNotMatch(testContent, /subtract negative/);
});

test("Defect 1: serial post-review same-file rework passes cleanly without external edits and blocks when manual edit is inserted", async (t) => {
  const cleanRes = await runStrictBlueprintScenario(t, {
    parallelWrites: false,
    failFirstReview: true,
    injectManualEditAtIntegrateReview: false,
  });
  assert.equal(cleanRes.finalSession.team.phase, "ready");
  assert.equal(cleanRes.finalSession.team.round, 2);
  assert.match(readFileSync(join(cleanRes.root, "test", "math.test.mjs"), "utf8"), /subtract negative/);

  const editedRes = await runStrictBlueprintScenario(t, {
    parallelWrites: false,
    failFirstReview: true,
    injectManualEditAtIntegrateReview: true,
  });
  assert.equal(editedRes.finalSession.team.phase, "blocked");
  assert.match(editedRes.finalSession.team.error || "", /外部修改|保护人工改动/);
  assert.equal(editedRes.reworkWrites, 0, "serial rework must pause BEFORE letting worker overwrite manual edit");
  const preserved = readFileSync(join(editedRes.root, "test", "math.test.mjs"), "utf8");
  assert.match(preserved, /HUMAN MANUAL EDIT/);
  assert.doesNotMatch(preserved, /subtract negative/);
});

// ---------------------------------------------------------------------------
// Defect 2: Official ACP Registry CDN URL, distribution parsing & honest report
// ---------------------------------------------------------------------------
test("Defect 2: ACP official registry parses distribution (npx/uvx/binary), records per-entry reasons, and never misreports 0 imports", async (t) => {
  assert.equal(DEFAULT_ACP_REGISTRY_URL, "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json");

  const dir = mkdtempSync(join(tmpdir(), "ade-acp-reg-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new AdapterStore(dir);

  const officialSample = {
    version: "1.0.0",
    agents: [
      {
        id: "auggie",
        name: "Auggie CLI",
        version: "0.37.0",
        description: "Augment Code ACP agent",
        distribution: {
          npx: {
            package: "@augmentcode/auggie@0.37.0",
            args: ["--acp"],
            env: { AUGMENT_DISABLE_AUTO_UPDATE: "1" },
          },
        },
      },
      {
        id: "fast-agent",
        name: "fast-agent",
        version: "0.10.66",
        description: "Python ACP agent",
        distribution: {
          uvx: { package: "fast-agent-acp==0.10.66", args: ["-x"] },
        },
      },
      {
        id: "autohand",
        name: "Autohand Code",
        version: "0.9.15",
        description: "Binary ACP agent",
        distribution: {
          binary: {
            "windows-x86_64": {
              archive: "https://example.com/autohand-win.zip",
              cmd: "./bin/autohand.exe",
            },
            "darwin-aarch64": {
              archive: "https://example.com/autohand-mac.tar.gz",
              cmd: "./autohand",
            },
          },
        },
      },
      {
        id: "kiro",
        name: "Kiro CLI",
        version: "3.11.0",
        description: "macOS only binary",
        distribution: {
          binary: {
            "darwin-aarch64": {
              archive: "https://example.com/kiro-mac.tar.gz",
              cmd: "./kiro-cli",
              args: ["acp"],
            },
          },
        },
      },
      {
        id: "opencode",
        name: "OpenCode",
        version: "2.5.1",
        distribution: { npx: { package: "opencode-ai@2.5.1", args: ["acp"] } },
      },
      {
        id: "gemini",
        name: "Gemini CLI",
        version: "0.74.0",
        distribution: { npx: { package: "@google/gemini-cli@0.74.0", args: ["--acp"] } },
      },
      {
        id: "broken-entry",
        name: "Broken Agent",
        description: "No distribution or command",
      },
    ],
  };

  let requestedUrl = "";
  const syncRes = await store.syncOfficialRegistry(
    async (url) => {
      requestedUrl = url;
      return { ok: true, status: 200, json: async () => officialSample };
    },
    undefined,
    { platform: "win32", arch: "x64" }
  );

  assert.equal(requestedUrl, DEFAULT_ACP_REGISTRY_URL);
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.platform, "windows-x86_64");
  assert.equal(syncRes.total_remote, 7);
  assert.equal(syncRes.synced_count, 3);
  assert.equal(syncRes.duplicate_count, 2);
  assert.equal(syncRes.incompatible_count, 1);
  assert.equal(syncRes.skipped_count, 1);
  assert.equal(syncRes.entries.length, 7);

  const byId = new Map(syncRes.entries.map((e) => [e.id, e]));
  assert.equal(byId.get("auggie")?.status, "imported");
  assert.equal(byId.get("auggie")?.distribution, "npx");
  assert.equal(byId.get("fast-agent")?.status, "imported");
  assert.equal(byId.get("fast-agent")?.distribution, "uvx");
  assert.equal(byId.get("autohand")?.status, "imported");
  assert.equal(byId.get("autohand")?.distribution, "binary");
  assert.equal(byId.get("kiro")?.status, "incompatible");
  assert.match(byId.get("kiro")?.reason || "", /windows-x86_64/);
  assert.equal(byId.get("opencode")?.status, "duplicate");
  assert.equal(byId.get("gemini")?.status, "duplicate");
  assert.match(byId.get("gemini")?.reason || "", /原生内置/);
  assert.equal(byId.get("broken-entry")?.status, "skipped");

  const listed = store.list();
  const auggie = listed.presets.find((p) => p.id === "auggie");
  assert.ok(auggie);
  assert.equal(auggie.command, "npx");
  assert.deepEqual(auggie.args, ["-y", "@augmentcode/auggie@0.37.0", "--acp"]);
  assert.deepEqual(auggie.env, { AUGMENT_DISABLE_AUTO_UPDATE: "1" });
  const autohand = listed.presets.find((p) => p.id === "autohand");
  assert.ok(autohand);
  assert.equal(autohand.command, "autohand.exe");
  assert.deepEqual(autohand.args, []);
  assert.equal(listed.last_sync?.synced_count, 3);

  // Never falsely claim "已覆盖全部条目" when entries were skipped or incompatible!
  const zeroRes = await store.syncOfficialRegistry(
    async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        agents: [
          {
            id: "mac-only",
            name: "Mac Only",
            distribution: { binary: { "darwin-aarch64": { cmd: "./mac-only" } } },
          },
        ],
      }),
    }),
    undefined,
    { platform: "win32", arch: "x64" }
  );
  assert.equal(zeroRes.ok, true);
  assert.equal(zeroRes.synced_count, 0);
  assert.equal(zeroRes.incompatible_count, 1);
  assert.doesNotMatch(zeroRes.message, /已全部覆盖|覆盖全部条目/);
  assert.match(zeroRes.message, /平台不兼容 1/);
});

// ---------------------------------------------------------------------------
// Defect 3: Real local mock ACP server — probeAcpHandshake matches runAcpAdapter
// ---------------------------------------------------------------------------
test("Defect 3: probeAcpHandshake shares protocol decoding with runAcpAdapter against a real local ACP process", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ade-acp-live-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const mockServerPath = join(dir, "mock-acp.mjs");
  writeFileSync(
    mockServerPath,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const sessions = new Map();
function send(obj) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n"); }
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    // Also emit an unsolicited notification before replying to verify notification resilience
    send({ method: "session/log", params: { msg: "booted" } });
    send({
      id: req.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "LocalMockACP", version: "3.4.5" },
        agentCapabilities: { loadSession: true, setModel: true },
      },
    });
    return;
  }
  if (req.method === "session/new") {
    const sid = "sess_mock_1";
    sessions.set(sid, []);
    send({ id: req.id, result: { sessionId: sid, currentModelId: "mock-model-v1" } });
    return;
  }
  if (req.method === "session/load") {
    const sid = req.params.sessionId;
    if (!sessions.has(sid)) sessions.set(sid, ["prior"]);
    send({ id: req.id, result: { sessionId: sid, currentModelId: "mock-model-v1" } });
    return;
  }
  if (req.method === "session/prompt") {
    const sid = req.params.sessionId;
    const promptText = req.params.prompt?.find((p) => p.type === "text")?.text || "";
    const hist = sessions.get(sid) || [];
    hist.push(promptText);
    sessions.set(sid, hist);
    const reply = "ECHO(" + hist.length + "): " + promptText + (process.env.MOCK_ACP_TAG ? " [" + process.env.MOCK_ACP_TAG + "]" : "");
    send({
      method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } },
    });
    send({ id: req.id, result: { stopReason: "end_turn", usage: { inputTokens: 11, outputTokens: 7 } } });
  }
});
`
  );

  // 1. Direct real subprocess handshake (previously timed out 100% due to value.kind !== "json"!)
  const hs = await probeAcpHandshake(process.execPath, [mockServerPath], dir, 5000, { MOCK_ACP_TAG: "env-ok" });
  assert.equal(hs.ok, true, `Real ACP handshake must succeed, got error: ${hs.error}`);
  assert.equal(hs.agentName, "LocalMockACP");
  assert.equal(hs.version, "3.4.5");
  assert.equal(hs.loadSession, true);
  assert.equal(hs.switchModel, true);

  // 2. Through AdapterStore: probe -> task verify -> follow-up conversation
  const store = new AdapterStore(join(dir, "store"));
  const saved = store.saveAdapter({
    id: "local-mock-acp",
    name: "Local Mock ACP",
    kind: "acp",
    enabled: true,
    capabilities: ["plan", "inspect", "write"],
    command: process.execPath,
    args: [mockServerPath],
    env: { MOCK_ACP_TAG: "tag-v1" },
  });

  const probed = await store.probeAdapter(saved.id, { cwd: dir, timeoutMs: 5000 });
  assert.equal(probed.status, "verified");
  assert.equal(probed.matrix.install_detected, true);
  assert.equal(probed.matrix.protocol_verified, true);
  assert.equal(probed.matrix.task_verified, false);
  assert.equal(probed.matrix.can_resume_session, true);

  const tested = await store.testAdapter(saved.id);
  assert.equal(tested.ok, true);
  assert.match(tested.summary, /tag-v1/);
  const afterTest = store.list().items.find((a) => a.id === saved.id);
  assert.equal(afterTest?.matrix.task_verified, true);

  // 3. First turn + follow-up resume turn via runAcpAdapter
  const ac = new AbortController();
  const t1 = await runAcpAdapter(saved, { prompt: "hello first", cwd: dir, signal: ac.signal });
  assert.equal(t1.threadId, "sess_mock_1");
  assert.match(t1.text, /hello first \[tag-v1\]/);
  const t2 = await runAcpAdapter(saved, { prompt: "hello second", cwd: dir, threadId: t1.threadId, signal: ac.signal });
  assert.equal(t2.threadId, "sess_mock_1");
  assert.match(t2.text, /ECHO\(2\): hello second \[tag-v1\]/);
});

// ---------------------------------------------------------------------------
// Defect 4: Feishu / DingTalk / WeCom inbound chat approval & deduplication
// ---------------------------------------------------------------------------
test("Defect 4: Feishu, DingTalk & WeCom inbound chat approval shares in-app flow with status, reject-with-reason, approve & dedup", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-inbound-")));
  const { root } = makeGitProject(base);
  const dataDir = join(base, "data");
  const db = new SettingsDatabase(dataDir);

  let specRuns = 0;
  let implRuns = 0;
  const run = async (turn) => {
    const nid = turn.nodeId || "";
    const tid = turn.threadId || randomUUID();
    if (nid.endsWith("-spec")) {
      specRuns++;
      return { threadId: tid, text: `方案第 ${specRuns} 版`, inputTokens: 8, outputTokens: 8 };
    }
    if (nid.endsWith("-impl")) {
      implRuns++;
      return { threadId: tid, text: `实施完成第 ${implRuns} 版`, inputTokens: 8, outputTokens: 8 };
    }
    if (nid.endsWith("-review")) {
      return {
        threadId: tid,
        text: JSON.stringify({
          summary: "全部通过",
          checks: [{ id: "c1", status: "passed", evidence: "核对通过" }],
        }),
        inputTokens: 8,
        outputTokens: 8,
      };
    }
    return { threadId: tid, text: "ok", inputTokens: 4, outputTokens: 4 };
  };

  const core = createCore(
    dataDir,
    run,
    async () => [
      { id: "codex", available: true },
      { id: "claude", available: true },
    ],
    async () => ({ models: [], source: "none" }),
    undefined,
    db,
    { triggerScheduler: false }
  );
  t.after(() => {
    core.stop();
    db.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  });
  await core.scan();
  const wsId = core.workspaces.add(root).id;
  const access = { clientId: "desktop" };

  const created = await core.dispatch(
    "session.create",
    {
      request_id: randomUUID(),
      provider: "codex",
      workspace_id: wsId,
      prompt: "测试群聊双向审批",
      team: {
        orchestration: "dag",
        agents: [{ provider: "codex" }, { provider: "claude" }],
        writer: { provider: "codex" },
        reviewer: { provider: "claude" },
        auto: false,
        test: false,
        reviewPolicy: "key",
        parallelWrites: false,
        blueprintMode: "strict",
        blueprint: {
          id: "chat-review-bp",
          name: "群聊审核测试",
          nodes: [
            { id: "spec", title: "需求拆解", kind: "inspect", provider: "codex", depends_on: [], review_after: true, instruction: "输出方案" },
            { id: "impl", title: "代码实施", kind: "write", provider: "codex", depends_on: ["spec"], review_after: true, instruction: "实施代码" },
          ],
          criteria: [{ id: "c1", title: "完成需求", node_id: "impl" }],
        },
      },
    },
    access
  );
  const sid = created.session.session_id;
  const get = async () => (await core.dispatch("session.get", { id: sid }, access)).session;

  await waitFor(async () => {
    const s = await get();
    return s.team.phase === "awaiting_review" && s.team.reviewId === "r1-task-spec";
  }, "spec waiting for review");

  const trig = (
    await core.dispatch(
      "trigger.create",
      { kind: "webhook", name: "群聊审核通道", session_id: sid, workspace_id: wsId, prompt: "响应群聊" },
      access
    )
  ).trigger;

  // 1. Feishu status query
  const statusRes = await core.dispatch(
    "trigger.inbound_receive",
    {
      channel: "feishu",
      trigger_id: trig.id,
      secret: "feishu-sec",
      payload: {
        header: { event_id: "fs_status_1", token: "feishu-sec" },
        event: { message: { content: JSON.stringify({ text: "@_user_1 状态" }) } },
      },
    },
    access
  );
  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.action, "status");
  assert.equal(statusRes.review_node_id, "r1-task-spec");
  assert.equal(statusRes.channel_verification.level, "local_simulated");

  // 2. Feishu reject with feedback (previously threw 400 "无效的请求编号"!)
  const rejectRes = await core.dispatch(
    "trigger.inbound_receive",
    {
      channel: "feishu",
      trigger_id: trig.id,
      secret: "feishu-sec",
      payload: {
        header: { event_id: "fs_reject_1", token: "feishu-sec" },
        event: {
          sender: { sender_id: { open_id: "ou_lead" } },
          message: { content: JSON.stringify({ text: "@_user_1 驳回：请补充异常边界处理" }) },
        },
      },
    },
    access
  );
  assert.equal(rejectRes.ok, true);
  assert.equal(rejectRes.duplicate, false);
  assert.equal(rejectRes.action, "return_step");
  assert.equal(rejectRes.node_id, "r1-task-spec");

  // Wait for spec to rerun and pause at awaiting_review a second time
  const afterReject = await waitFor(async () => {
    const s = await get();
    return specRuns === 2 && s.team.phase === "awaiting_review" && s.team.reviewId === "r1-task-spec" ? s : null;
  }, "spec rerun after Feishu reject");
  const specStep = afterReject.team.steps.find((s) => s.id === "r1-task-spec");
  assert.equal(specStep.attempts[0].decision.action, "return_step");
  assert.match(specStep.attempts[0].decision.feedback, /请补充异常边界处理/);

  // 3. Duplicate delivery of fs_reject_1 MUST be deduplicated and NOT trigger a 3rd spec run!
  const dupReject = await core.dispatch(
    "trigger.inbound_receive",
    {
      channel: "feishu",
      trigger_id: trig.id,
      secret: "feishu-sec",
      payload: {
        header: { event_id: "fs_reject_1", token: "feishu-sec" },
        event: { message: { content: JSON.stringify({ text: "@_user_1 驳回：请补充异常边界处理" }) } },
      },
    },
    access
  );
  assert.equal(dupReject.ok, true);
  assert.equal(dupReject.duplicate, true);
  assert.equal(specRuns, 2);

  // 4. DingTalk HMAC-SHA256 signed approve advances past spec to impl!
  const nowMs = Date.now();
  const ts = String(nowMs);
  const dtSecret = "SEC_dingtalk_approve";
  const sign = createHmac("sha256", dtSecret).update(`${ts}\n${dtSecret}`).digest("base64");
  const dtApprove = await core.dispatch(
    "trigger.inbound_receive",
    {
      channel: "dingtalk",
      trigger_id: trig.id,
      secret: dtSecret,
      now_ms: nowMs,
      headers: { timestamp: ts, sign },
      payload: { msgId: "dt_app_1", senderNick: "研发负责人", text: { content: "@ADE 通过 可以开始实现" } },
    },
    access
  );
  assert.equal(dtApprove.ok, true);
  assert.equal(dtApprove.duplicate, false);
  assert.equal(dtApprove.action, "approve_step");
  assert.equal(dtApprove.node_id, "r1-task-spec");

  // Wait for impl to finish and pause at awaiting_review!
  await waitFor(async () => {
    const s = await get();
    return s.team.phase === "awaiting_review" && s.team.reviewId === "r1-task-impl";
  }, "impl waiting for review");

  // 5. Replaying dt_app_1 while impl is awaiting_review MUST NOT accidentally approve impl!
  const dupDt = await core.dispatch(
    "trigger.inbound_receive",
    {
      channel: "dingtalk",
      trigger_id: trig.id,
      secret: dtSecret,
      now_ms: nowMs,
      headers: { timestamp: ts, sign },
      payload: { msgId: "dt_app_1", senderNick: "研发负责人", text: { content: "@ADE 通过 可以开始实现" } },
    },
    access
  );
  assert.equal(dupDt.ok, true);
  assert.equal(dupDt.duplicate, true);
  assert.equal((await get()).team.reviewId, "r1-task-impl", "duplicate delivery must never approve the next review gate");

  // 6. WeCom token-authenticated approve completes impl -> review -> ready!
  const wcApprove = await core.dispatch(
    "trigger.inbound_receive",
    {
      channel: "wecom",
      trigger_id: trig.id,
      secret: "wc-tok",
      headers: { "x-ade-token": "wc-tok" },
      payload: { MsgId: "wc_app_2", FromUserName: "lisi", text: { content: "通过" } },
    },
    access
  );
  assert.equal(wcApprove.ok, true);
  assert.equal(wcApprove.action, "approve_step");
  assert.equal(wcApprove.node_id, "r1-task-impl");

  await waitFor(async () => (await get()).team.phase === "ready", "team ready after WeCom approval");

  // 7. Approving when NO review is waiting returns ok:false and never creates a new task
  const sessionsBefore = (await core.dispatch("overview", {}, access)).sessions.length;
  const noReview = await core.dispatch(
    "trigger.inbound_receive",
    {
      channel: "feishu",
      trigger_id: trig.id,
      secret: "feishu-sec",
      payload: {
        header: { event_id: "fs_late_approve", token: "feishu-sec" },
        event: { message: { content: JSON.stringify({ text: "通过" }) } },
      },
    },
    access
  );
  assert.equal(noReview.ok, false);
  assert.equal((await core.dispatch("overview", {}, access)).sessions.length, sessionsBefore);
});

// ---------------------------------------------------------------------------
// Defect 5: Strict blueprint re-export after Round-1 pass & Round-2 rework
// ---------------------------------------------------------------------------
test("Defect 5: re-export preserves all 4 nodes, 4 edges, 2 review gates & 3 criterion links after both Round-1 pass and Round-2 rework", async (t) => {
  // 5A: Round 1 direct pass (through real review() verdict, not synthetic phase override!)
  const pass1 = await runStrictBlueprintScenario(t, {
    parallelWrites: true,
    failFirstReview: false,
  });
  const exportedPass1 = await pass1.core.dispatch(
    "playbook.from_team",
    { session_id: pass1.sid, name: "Round1 Export" },
    pass1.desktopAccess
  );
  const pb1 = exportedPass1.playbook;
  assert.equal(exportedPass1.export_scope, "workflow");
  assert.equal(exportedPass1.source_round, 1);
  assert.equal(exportedPass1.has_repair_rounds, false);
  assert.equal(pb1.default_mode, "strict");
  assert.equal(pb1.nodes.length, 4);
  assert.deepEqual(
    pb1.nodes.map((n) => n.id),
    ["spec", "impl_core", "impl_tests", "integrate"]
  );
  const edgeCount1 = pb1.nodes.reduce((sum, n) => sum + n.depends_on.length, 0);
  assert.equal(edgeCount1, 4);
  assert.deepEqual(
    pb1.nodes.filter((n) => n.review_after).map((n) => n.id),
    ["spec", "integrate"]
  );
  assert.equal(pb1.acceptance_criteria?.length, 3);
  assert.deepEqual(
    pb1.acceptance_criteria.map((c) => [c.id, c.node_id]),
    [
      ["c-core", "impl_core"],
      ["c-tests", "impl_tests"],
      ["c-clean", "integrate"],
    ]
  );

  // 5B: Round 2 rework pass -> default export STILL preserves the full original 4-node DAG & 3 links!
  const pass2 = await runStrictBlueprintScenario(t, {
    parallelWrites: true,
    failFirstReview: true,
  });
  assert.equal(pass2.finalSession.team.round, 2);
  const exportedWorkflow = await pass2.core.dispatch(
    "playbook.from_team",
    { session_id: pass2.sid, name: "After Rework Full Workflow" },
    pass2.desktopAccess
  );
  const pb2 = exportedWorkflow.playbook;
  assert.equal(exportedWorkflow.export_scope, "workflow");
  assert.equal(exportedWorkflow.source_round, 1);
  assert.equal(exportedWorkflow.has_repair_rounds, true);
  assert.equal(pb2.default_mode, "strict");
  assert.equal(pb2.nodes.length, 4);
  assert.deepEqual(
    pb2.nodes.map((n) => n.id),
    ["spec", "impl_core", "impl_tests", "integrate"]
  );
  const edgeCount2 = pb2.nodes.reduce((sum, n) => sum + n.depends_on.length, 0);
  assert.equal(edgeCount2, 4);
  assert.deepEqual(
    pb2.nodes.filter((n) => n.review_after).map((n) => n.id),
    ["spec", "integrate"]
  );
  assert.deepEqual(
    pb2.nodes.find((n) => n.id === "impl_core")?.write_scope,
    ["src"]
  );
  assert.deepEqual(
    pb2.nodes.find((n) => n.id === "impl_tests")?.write_scope,
    ["test"]
  );
  assert.equal(pb2.acceptance_criteria?.length, 3);
  assert.deepEqual(
    pb2.acceptance_criteria.map((c) => [c.id, c.node_id]),
    [
      ["c-core", "impl_core"],
      ["c-tests", "impl_tests"],
      ["c-clean", "integrate"],
    ]
  );

  // Optional scope="latest_repair" exports the Round-2 repair step explicitly
  const exportedRepair = await pass2.core.dispatch(
    "playbook.from_team",
    { session_id: pass2.sid, scope: "latest_repair", name: "Round2 Repair Step" },
    pass2.desktopAccess
  );
  assert.equal(exportedRepair.export_scope, "latest_repair");
  assert.equal(exportedRepair.source_round, 2);
  assert.equal(exportedRepair.playbook.nodes.length, 1);
  assert.equal(exportedRepair.playbook.nodes[0].name, "定向修复");

  // 5C: Ambiguous failure responsibility STILL pauses in needs_fix (never guesses auto-repair!) while keeping blueprint_node_id
  const ambiguous = await runStrictBlueprintScenario(t, {
    parallelWrites: true,
    failFirstReview: true,
    ambiguousFailure: true,
  });
  assert.equal(ambiguous.finalSession.team.phase, "needs_fix");
  assert.equal(ambiguous.finalSession.team.round, 1);
  const failedCheck = ambiguous.finalSession.team.criteria.find((c) => c.id === "c-tests");
  assert.equal(failedCheck?.node_id, undefined, "ambiguous failure must not auto-populate reviewer node_id");
  assert.equal(failedCheck?.blueprint_node_id, "impl_tests", "structural blueprint_node_id must stay intact");
});
