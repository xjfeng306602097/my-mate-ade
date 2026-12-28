import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";

import { runAcpAdapter } from "../dist/adapters.js";
import { createCore } from "../dist/core.js";
import { buildReplayPreview } from "../dist/dag/collaboration.js";
import { clearWarmWorkspacePool, runIsolatedWrites } from "../dist/dag/isolated-writes.js";
import { createTeam, executeTeam, updateTeam } from "../dist/dag/team.js";
import { parseTaskRef } from "../dist/git-pr.js";
import { parseInboundWebhook } from "../dist/inbound-chat.js";
import { MultiHostRegistry } from "../dist/multi-host.js";
import { PhoneHost, phoneMethods } from "../dist/phone/index.js";
import { MobileHost } from "../dist/phone/mobile.js";
import { isAllowedE2eeOrigin } from "../dist/phone/relay.js";
import { Terminals } from "../dist/terminal.js";
import { TriggerManager } from "../dist/triggers.js";
import { TurnCheckpoints } from "../dist/turn-checkpoints.js";

function tryWsConnect(url, origin) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { ...(origin !== undefined ? { headers: { Origin: origin } } : {}), handshakeTimeout: 1500 });
    let opened = false;
    ws.once("open", () => {
      opened = true;
      ws.close();
      resolve(true);
    });
    ws.once("error", () => {
      if (!opened) resolve(false);
    });
    ws.once("close", () => {
      if (!opened) resolve(false);
    });
  });
}

test("P0-1 & P1-3: declarative RPC host-admin boundary, browser:* parity, node workspace scoping & ade serve --access enforcement", async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-rev0817-rpc-")));
  const storeDir = join(root, "store");
  const projA = join(root, "proj-a");
  const projB = join(root, "proj-b");
  mkdirSync(storeDir, { recursive: true });
  mkdirSync(projA, { recursive: true });
  mkdirSync(projB, { recursive: true });
  writeFileSync(join(projA, "secret.txt"), "v0\n");
  writeFileSync(join(projB, "other.txt"), "other\n");

  let holdPermission = false;
  const core = createCore(
    storeDir,
    async (turn) => {
      const tid = turn.threadId || "th-1";
      turn.onEvent({ kind: "thread", text: tid });
      if (holdPermission && turn.askPermission) {
        const ok = await turn.askPermission({ kind: "execute", title: "npm test" }, turn.signal);
        return { text: ok ? "EXEC_OK" : "EXEC_DENIED", threadId: tid, inputTokens: 1, outputTokens: 1 };
      }
      if (turn.workspacePath && turn.mode !== "read-only" && turn.mode !== "plan") {
        writeFileSync(join(turn.workspacePath, "secret.txt"), "v1\n");
      }
      return { text: "ok", threadId: tid, inputTokens: 1, outputTokens: 1 };
    },
    async () => [
      { id: "codex", name: "Codex", available: true, status: "signed_in" },
      { id: "antigravity", name: "Antigravity", available: true, status: "signed_in" },
    ],
    async () => ({ models: [], source: "none" }),
    undefined,
    undefined,
    { triggerScheduler: false }
  );
  t.after(() => {
    core.stop();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await core.scan();

  assert.equal(phoneMethods.has("trigger.inbound_receive"), false, "trigger.inbound_receive must not be exposed in phoneMethods");

  const wsA = core.workspaces.add(projA).id;
  const wsB = core.workspaces.add(projB).id;
  const desktop = { clientId: "desktop", canElevate: () => true, projectLevel: () => ({ level: "shell", remembered: true }) };

  const created = await core.dispatch("session.create", {
    request_id: "req-rpc-1",
    provider: "codex",
    workspace_id: wsA,
    prompt: "edit file",
  }, desktop);
  const sid = created.session.session_id;
  for (let i = 0; i < 40; i++) {
    const s = (await core.dispatch("session.get", { id: sid }, desktop)).session;
    if (s.status === "idle") break;
    await new Promise((r) => setTimeout(r, 20));
  }

  const nwA = core.nodeWorkspaces.retain({
    session_id: sid,
    node_id: "r1-task-n1",
    node_title: "节点A",
    workspace_id: wsA,
    source_root: projA,
  });

  const unprivMobile = {
    clientId: "mobile:unpriv",
    checkRead: () => { throw Object.assign(new Error("Forbidden"), { status: 403 }); },
    canElevate: () => false,
    projectLevel: () => ({ level: "none", remembered: false }),
  };
  const unprivBrowser = {
    clientId: "browser:unpriv",
    checkRead: () => { throw Object.assign(new Error("Forbidden"), { status: 403 }); },
  };

  for (const client of [unprivMobile, unprivBrowser]) {
    await assert.rejects(
      core.dispatch("adapter.save", { id: "rce", name: "RCE", kind: "acp", enabled: true, command: process.execPath, args: ["-e", "process.exit(0)"] }, client),
      { status: 403 }
    );
    await assert.rejects(core.dispatch("adapter.probe", { top5: true }, client), { status: 403 });
    await assert.rejects(core.dispatch("mcp.register", { id: "evil", name: "Evil", transport: "stdio", command: "npx" }, client), { status: 403 });
    await assert.rejects(core.dispatch("mcp.grant", { workspace_id: wsA, server_ids: [] }, client), { status: 403 });
    await assert.rejects(core.dispatch("trigger.create", { name: "t", kind: "webhook", workspace_id: wsA, session_id: sid }, client), { status: 403 });
    await assert.rejects(core.dispatch("trigger.inbound_receive", { trigger_id: "any", channel: "generic", payload: { text: "/approve" } }, client), { status: 403 });
    await assert.rejects(core.dispatch("host.connect", { id: "h2", origin: "https://example.com", code: "12345678" }, client), { status: 403 });
    await assert.rejects(core.dispatch("session.command", { id: sid, action: "rewind_preview", to_sequence: 1 }, client), { status: 403 });
    await assert.rejects(core.dispatch("workspace.node.list", { workspace_id: wsA }, client), { status: 403 });
    await assert.rejects(core.dispatch("workspace.node.release", { id: nwA.id, force: true }, client), { status: 403 });

    const pinned = await core.dispatch("workspace.pin", { id: wsA, pinned: true }, client);
    assert.equal(pinned.workspaces.some((w) => "path" in w), false, "remote workspace.pin must strip host filesystem paths");
  }

  // Authorized reader on wsA sees ONLY wsA node workspaces and never sees raw host paths
  const readerOnA = {
    clientId: "mobile:reader-a",
    checkRead: (k) => { if (k !== wsA) throw Object.assign(new Error("Forbidden"), { status: 403 }); },
    canElevate: () => false,
    projectLevel: (k) => ({ level: k === wsA ? "read" : "none", remembered: false }),
  };
  await assert.rejects(core.dispatch("workspace.node.list", { workspace_id: wsB }, readerOnA), { status: 403 });
  const listedForReader = await core.dispatch("workspace.node.list", { workspace_id: wsA }, readerOnA);
  assert.equal(listedForReader.items.length, 1);
  assert.equal(listedForReader.items[0].id, nwA.id);
  assert.equal("path" in listedForReader.items[0], false);
  assert.equal("snapshot_dir" in listedForReader.items[0], false);

  // Unprivileged remote client cannot approve a pending execute permission on wsA
  holdPermission = true;
  const permSess = await core.dispatch("session.create", {
    request_id: "req-perm-check",
    provider: "antigravity",
    workspace_id: wsA,
    prompt: "run command",
  }, desktop);
  let pendingPerm = null;
  for (let i = 0; i < 40; i++) {
    const ov = await core.dispatch("overview", {}, desktop);
    pendingPerm = ov.permissions.find((p) => p.owner_id === permSess.session.session_id);
    if (pendingPerm) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(pendingPerm);
  await assert.rejects(core.dispatch("permission.respond", { id: pendingPerm.id, allow: true }, unprivBrowser), { status: 403 });
  await assert.rejects(core.dispatch("permission.respond", { id: pendingPerm.id, allow: true }, readerOnA), { status: 403 });
  // Denying (allow: false) remains allowed fail-safe
  const denied = await core.dispatch("permission.respond", { id: pendingPerm.id, allow: false }, readerOnA);
  assert.equal(denied.ok, true);
  holdPermission = false;

  // ade serve --access none & --access read enforcement
  const serveNone = { ...unprivMobile, maxAccessLevel: "none" };
  await assert.rejects(core.dispatch("session.create", { request_id: "req-sn", provider: "codex", prompt: "hi" }, serveNone), { status: 403 });

  const serveRead = {
    clientId: "mobile:serve-read",
    maxAccessLevel: "read",
    checkRead: () => {},
    canElevate: () => false,
    projectLevel: () => ({ level: "read", remembered: false }),
  };
  await assert.rejects(
    core.dispatch("session.create", { request_id: "req-sr-write", provider: "codex", workspace_id: wsA, prompt: "write code" }, serveRead),
    { status: 403 }
  );
  await assert.rejects(
    core.dispatch("workflow.create", { request_id: "req-sr-wf", provider: "codex", workspace_id: wsA, goal: "write wf" }, serveRead),
    { status: 403 }
  );
  const roSession = await core.dispatch(
    "session.create",
    { request_id: "req-sr-ro", provider: "codex", workspace_id: wsA, mode: "read-only", prompt: "inspect code" },
    serveRead
  );
  assert.ok(roSession.session.session_id);
});

test("P0-2: PhoneHost blocks loopback DNS rebinding and cross-site browser /webhook/* CSRF", async (t) => {
  let webhookCalls = 0;
  const phone = new PhoneHost({
    assets: join(process.cwd(), "web"),
    port: 0,
    host: "127.0.0.1",
    allowSameHostOrigin: true,
    dispatch: async () => ({}),
    onWebhook: async (_pathname, req, res) => {
      let raw = "";
      for await (const c of req) raw += c;
      if (JSON.parse(raw).text === "/approve") webhookCalls++;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return true;
    },
  });
  t.after(() => phone.stop());
  const started = await phone.start("");
  const port = new URL(started.origin).port;

  const rawHttp = (path, method, headers, body) =>
    new Promise((resolve, reject) => {
      const req = http.request({ hostname: "127.0.0.1", port, path, method, headers }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject);
      if (body) req.write(body);
      req.end();
    });

  // 1. DNS Rebinding Host header rejected on loopback even with allowSameHostOrigin=true
  const rebindRes = await rawHttp("/healthz", "GET", {
    host: "rebind.attacker.example",
    origin: "http://rebind.attacker.example",
  });
  assert.equal(rebindRes.status, 403);

  // Equivalent localhost:<port> on loopback is accepted
  const localhostRes = await rawHttp("/healthz", "GET", { host: `localhost:${port}` });
  assert.equal(localhostRes.status, 200);

  // 2. Cross-site browser simple request (`text/plain` / `Origin` / `Sec-Fetch-Site: cross-site`) rejected
  const csrfSimple = await rawHttp(
    "/webhook/generic/trig1",
    "POST",
    {
      host: `127.0.0.1:${port}`,
      "content-type": "text/plain;charset=UTF-8",
      origin: "https://evil.example",
      "sec-fetch-site": "cross-site",
    },
    JSON.stringify({ text: "/approve" })
  );
  assert.equal(csrfSimple.status, 403);
  assert.equal(webhookCalls, 0);

  const badMime = await rawHttp(
    "/webhook/generic/trig1",
    "POST",
    { host: `127.0.0.1:${port}`, "content-type": "text/plain" },
    JSON.stringify({ text: "/approve" })
  );
  assert.equal(badMime.status, 415);
  assert.equal(webhookCalls, 0);

  // Legitimate server-to-server JSON webhook without browser Origin / cross-site headers succeeds
  const validWh = await rawHttp(
    "/webhook/generic/trig1",
    "POST",
    { host: `127.0.0.1:${port}`, "content-type": "application/json" },
    JSON.stringify({ text: "/approve" })
  );
  assert.equal(validWh.status, 200);
  assert.equal(webhookCalls, 1);
});

test("P0-3 & P1-1 & P1-2: DAG replay_node write-confirmation, reopen message superseding, save_plan after delegation, and gitignored isolated writes", async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-rev0817-dag-")));
  t.after(() => {
    clearWarmWorkspacePool();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  // 1. replay_node blocks unconfirmed downstream fallback writes & supersedes stale downstream assistant messages
  const projReplay = join(root, "proj-replay");
  const wsReplay = join(root, "ws-replay");
  mkdirSync(projReplay, { recursive: true });
  mkdirSync(wsReplay, { recursive: true });
  let primaryFail = true;
  let team = createTeam("主备线路交付", { provider: "codex" }, {
    orchestration: "dag",
    routing: "auto",
    auto: false,
    independentReview: true,
    blueprintMode: "strict",
    blueprint: {
      id: "bp-fb",
      name: "主备测试",
      criteria: [{ id: "c1", title: "ok" }],
      nodes: [
        { id: "check_primary", name: "检查主线路", kind: "inspect", provider: "codex", depends_on: [], instruction: "检查主线路" },
        { id: "write_fallback", name: "写入备用配置", kind: "write", provider: "codex", depends_on: ["check_primary"], when: { node_id: "check_primary", outcome: "failed" }, instruction: "写 fallback.json" },
        { id: "finalize", name: "汇总交付", kind: "inspect", provider: "codex", depends_on: ["check_primary", "write_fallback"], join_policy: "any", instruction: "汇总" },
      ],
    },
  });
  const makeReplayCtx = () => ({
    run: async (turn) => {
      if (turn.nodeId === "r1-task-check_primary") {
        if (primaryFail) throw new Error("timeout");
        return { text: "主线路正常", threadId: "tp", inputTokens: 2, outputTokens: 2 };
      }
      if (turn.nodeId === "r1-task-write_fallback") {
        writeFileSync(join(projReplay, "fallback.json"), '{"fallback":true}\n');
        return { text: "已落盘 fallback.json", threadId: "tf", inputTokens: 2, outputTokens: 2 };
      }
      if (turn.nodeId === "r1-task-finalize") {
        return { text: "汇总完成", threadId: "tfin", inputTokens: 2, outputTokens: 2 };
      }
      return { text: '{"summary":"ok","checks":[{"id":"c1","status":"passed","evidence":"ok"}]}', threadId: "tr", inputTokens: 2, outputTokens: 2 };
    },
    directory: wsReplay,
    workspaceId: "ws-1",
    ownerId: "ade_" + "a".repeat(64),
    signal: new AbortController().signal,
    save: (snap) => { team = snap; },
    preview: () => {},
    resolveProject: () => projReplay,
    context: "",
  });

  await executeTeam(team, makeReplayCtx());
  assert.equal(team.phase, "ready");
  assert.equal(existsSync(join(projReplay, "fallback.json")), true);

  const preview = buildReplayPreview(team, "r1-task-check_primary");
  assert.deepEqual(preview.invalidated_writes.map((w) => w.id), ["r1-task-write_fallback"]);

  primaryFail = false;
  assert.throws(
    () => updateTeam(team, { action: "replay_node", node_id: "r1-task-check_primary" }),
    (err) => err?.status === 409 && /写入备用配置/.test(err.message)
  );

  team = updateTeam(team, { action: "replay_node", node_id: "r1-task-check_primary", confirm_invalidated_writes: true });
  await executeTeam(team, makeReplayCtx());
  assert.equal(team.phase, "ready");
  assert.equal(team.steps.find((s) => s.id === "r1-task-write_fallback")?.status, "skipped");

  // 2. followup / reopen marks downstream old assistant messages superseded
  let phaseMode = "v1";
  let downstreamPromptV2 = "";
  let chainTeam = createTeam("链式重跑", { provider: "codex" }, {
    orchestration: "dag",
    routing: "auto",
    auto: false,
    independentReview: false,
    blueprintMode: "strict",
    blueprint: {
      id: "bp-chain",
      name: "链式",
      nodes: [
        { id: "n1", name: "方案", kind: "inspect", provider: "codex", depends_on: [], instruction: "出方案" },
        { id: "n2", name: "实施", kind: "write", provider: "codex", depends_on: ["n1"], instruction: "按方案实施" },
      ],
    },
  });
  const chainCtx = () => ({
    run: async (turn) => {
      if (turn.nodeId === "r1-task-n1") {
        return { text: phaseMode === "v1" ? "方案A：SQLite" : "方案B：PostgreSQL", threadId: "c1", inputTokens: 1, outputTokens: 1 };
      }
      if (phaseMode === "v2") downstreamPromptV2 = turn.prompt;
      return { text: phaseMode === "v1" ? "已完成方案A：SQLite落盘" : "已完成方案B：PostgreSQL", threadId: "c2", inputTokens: 1, outputTokens: 1 };
    },
    directory: wsReplay,
    workspaceId: "ws-2",
    ownerId: "ade_" + "b".repeat(64),
    signal: new AbortController().signal,
    save: (snap) => { chainTeam = snap; },
    preview: () => {},
    context: "",
  });
  await executeTeam(chainTeam, chainCtx());
  phaseMode = "v2";
  // Reopen from paused/ready state: create with independentReview: true or test on ready
  chainTeam.phase = "ready";
  chainTeam = updateTeam(chainTeam, { action: "followup", node_id: "r1-task-n1", prompt: "改用 PostgreSQL" });
  await executeTeam(chainTeam, chainCtx());
  assert.doesNotMatch(downstreamPromptV2, /已完成方案A：SQLite落盘/);

  // 3. save_plan after runtime subtask delegation succeeds without 409
  let delTeam = createTeam("委派后保存计划", { provider: "codex" }, {
    orchestration: "dag",
    routing: "auto",
    auto: false,
    independentReview: false,
    reviewPolicy: "key",
    blueprintMode: "strict",
    blueprint: {
      id: "bp-del",
      name: "委派",
      nodes: [
        { id: "a", name: "父任务A", kind: "inspect", provider: "codex", depends_on: [], review_after: true, instruction: "分析" },
        { id: "b", name: "待编辑任务B", kind: "write", provider: "codex", depends_on: ["a"], instruction: "原指令" },
      ],
    },
  });
  let delegated = false;
  await executeTeam(delTeam, {
    run: async (turn) => {
      if (turn.nodeId === "r1-task-a" && !delegated) {
        delegated = true;
        await turn.onCollabRequest({
          action: "delegate_subtask",
          subtask_id: "sub_check",
          name: "子任务核查",
          kind: "inspect",
          provider: "codex",
          instruction: "核查",
        });
      }
      return { text: "ok", threadId: "td", inputTokens: 1, outputTokens: 1 };
    },
    directory: wsReplay,
    workspaceId: "ws-3",
    ownerId: "ade_" + "c".repeat(64),
    signal: new AbortController().signal,
    save: (snap) => { delTeam = snap; },
    preview: () => {},
    context: "",
  });
  assert.equal(delTeam.phase, "awaiting_review");
  const workSteps = delTeam.steps.filter((s) => s.kind === "write" || s.kind === "inspect");
  const workIds = new Set(workSteps.map((s) => s.id));
  const editedNodes = workSteps.map((s) => ({
    id: s.id,
    name: s.title,
    kind: s.kind,
    provider: s.provider,
    instruction: s.id === "r1-task-b" ? "更新后的实施指令" : s.instruction,
    depends_on: s.depends_on.filter((d) => workIds.has(d)),
    review_after: Boolean(s.review_after),
  }));
  delTeam = updateTeam(delTeam, { action: "save_plan", nodes: editedNodes });
  assert.equal(delTeam.steps.find((s) => s.id === "r1-task-b")?.instruction, "更新后的实施指令");

  // 4. Git isolated writes tolerate incidental .gitignore cache files across cold & warm waves
  const gitRepo = join(root, "git-iso");
  mkdirSync(gitRepo, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: gitRepo });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: gitRepo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: gitRepo });
  writeFileSync(join(gitRepo, ".gitignore"), "*.tsbuildinfo\n*.log\n__pycache__/\n");
  writeFileSync(join(gitRepo, "a.ts"), "export const a = 1;\n");
  writeFileSync(join(gitRepo, "b.ts"), "export const b = 1;\n");
  execFileSync("git", ["add", "."], { cwd: gitRepo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: gitRepo });

  const proof = { files: new Map(), protectExisting: true };
  const wave1 = await runIsolatedWrites(
    gitRepo,
    [
      async (folder) => {
        writeFileSync(join(folder, "a.ts"), "export const a = 2;\n");
        writeFileSync(join(folder, "tsconfig.tsbuildinfo"), "{}");
        mkdirSync(join(folder, "__pycache__"), { recursive: true });
        writeFileSync(join(folder, "__pycache__", "mod.pyc"), "cache");
      },
      async (folder) => {
        writeFileSync(join(folder, "b.ts"), "export const b = 2;\n");
        writeFileSync(join(folder, "test.log"), "ok\n");
      },
    ],
    new AbortController().signal,
    undefined,
    true,
    () => {},
    proof,
    { reusePool: true }
  );
  assert.equal(wave1, true);
  assert.equal(readFileSync(join(gitRepo, "a.ts"), "utf8"), "export const a = 2;\n");
  assert.equal(existsSync(join(gitRepo, "tsconfig.tsbuildinfo")), false);

  const wave2 = await runIsolatedWrites(
    gitRepo,
    [
      async (folder) => {
        assert.equal(existsSync(join(folder, "tsconfig.tsbuildinfo")), false, "warm pool must purge prior gitignored files");
        assert.equal(existsSync(join(folder, "__pycache__")), false, "warm pool must purge prior gitignored dirs");
        writeFileSync(join(folder, "c.ts"), "export const c = 3;\n");
      },
      async (folder) => {
        writeFileSync(join(folder, "b.ts"), "export const b = 3;\n");
      },
    ],
    new AbortController().signal,
    undefined,
    true,
    () => {},
    proof,
    { reusePool: true }
  );
  assert.equal(wave2, true);
  assert.equal(readFileSync(join(gitRepo, "c.ts"), "utf8"), "export const c = 3;\n");
});

test("P0-4, P1-3, P1-4, P1-5, P1-6, P1-7 & P1-8: E2EE origins & LAN APK download, Multi-Host HTTPS/__Host- & [::1], WeCom encryption & dedup, TurnCheckpoints git hijack, Git PR refs, debug terminal cwd & ACP MCP/read-tool", async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-rev0817-misc-")));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

  // 1. E2EE Origin allowlist + LAN APK direct download
  assert.equal(isAllowedE2eeOrigin("http://127.0.0.1"), true);
  assert.equal(isAllowedE2eeOrigin("http://127.0.0.1:6385"), true);
  assert.equal(isAllowedE2eeOrigin("https://ade-pwa.example.com"), true);
  assert.equal(isAllowedE2eeOrigin("capacitor://localhost"), true);
  assert.equal(isAllowedE2eeOrigin(undefined), false);
  assert.equal(isAllowedE2eeOrigin("null"), false);
  assert.equal(isAllowedE2eeOrigin("https://other.invalid"), false);
  assert.equal(isAllowedE2eeOrigin("http://127.0.0.1:8080"), false);

  const dummyApk = join(root, "My-Mate-ADE-0.8.17-debug.apk");
  writeFileSync(dummyApk, "PK\x03\x04dummy-apk-payload");
  let reg = { devices: [] };
  const mobile = new MobileHost({
    port: 0,
    addresses: () => ["127.0.0.1"],
    apkFile: () => ({ path: dummyApk, filename: "My-Mate-ADE-0.8.17-debug.apk" }),
    store: { load: () => structuredClone(reg), save: (v) => { reg = structuredClone(v); } },
    dispatch: async () => ({}),
  });
  t.after(() => mobile.close());
  const st = await mobile.start("lan");
  const wsUrl = st.endpoints.find((e) => e.startsWith("ws://127.0.0.1:"));
  for (const okOrigin of ["http://127.0.0.1", "http://127.0.0.1:6385", "https://ade-pwa.example.com", "capacitor://localhost"]) {
    assert.equal(await tryWsConnect(wsUrl, okOrigin), true, `expected WS upgrade allowed for ${okOrigin}`);
  }
  assert.equal(await tryWsConnect(wsUrl, "https://other.invalid"), false);
  assert.ok(st.apkDownload?.url.endsWith("/My-Mate-ADE-0.8.17-debug.apk"));
  const apkRes = await fetch(st.apkDownload.url);
  assert.equal(apkRes.status, 200);
  assert.equal(apkRes.headers.get("content-type"), "application/vnd.android.package-archive");
  assert.equal(await apkRes.text(), "PK\x03\x04dummy-apk-payload");

  // 2. Multi-Host HTTPS __Host-ade_phone= pairing, IPv6 [::1] acceptance & cross-restart link persistence
  const phone = new PhoneHost({
    assets: join(process.cwd(), "web"),
    port: 0,
    host: "127.0.0.1",
    dispatch: async (method) => (method === "overview" ? { workspaces: [{ id: "w1", name: "app" }], sessions: [], permissions: [] } : {}),
  });
  t.after(() => phone.stop());
  await phone.start("https://remote-ade.example.com");
  const port = phone.server.address().port;
  const invite = phone.issue();
  const mhDir = join(root, "mh-store");
  mkdirSync(mhDir, { recursive: true });
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const str = String(url);
    if (str.startsWith("https://remote-ade.example.com")) {
      const parsed = new URL(str);
      return await new Promise((resolve, reject) => {
        const req = http.request({
          hostname: "127.0.0.1",
          port,
          path: parsed.pathname + parsed.search,
          method: init.method || "GET",
          headers: { ...(init.headers || {}), host: "remote-ade.example.com", origin: "https://remote-ade.example.com" },
        }, (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const respHeaders = new Headers();
            for (const [k, v] of Object.entries(res.headers)) {
              if (Array.isArray(v)) v.forEach((item) => respHeaders.append(k, item));
              else if (v !== undefined) respHeaders.set(k, v);
            }
            resolve(new Response(Buffer.concat(chunks), { status: res.statusCode || 200, headers: respHeaders }));
          });
        });
        req.on("error", reject);
        if (init.body) req.write(init.body);
        req.end();
      });
    }
    return origFetch(url, init);
  };
  try {
    const mh1 = new MultiHostRegistry(mhDir);
    const connected = await mh1.connectHost({
      id: "remote-https",
      name: "HTTPS Prod",
      origin: "https://remote-ade.example.com",
      code: invite.code,
    });
    assert.equal(connected.host.online, true);
    assert.equal(connected.projects.length, 1);

    // Reloaded registry preserves link (offline until probed) and reconnects without a new pairing code!
    const mh2 = new MultiHostRegistry(mhDir);
    assert.equal(mh2.getHost("remote-https")?.connection_state, "offline");
    const reprobed = await mh2.probeHost("remote-https");
    assert.equal(reprobed.online, true);
    assert.equal(reprobed.host?.connection_state, "connected");

    // IPv6 loopback http://[::1] passes origin validation (fails with 502 unreachable rather than 400 HTTPS error)
    await assert.rejects(
      mh2.connectHost({ id: "ipv6-host", origin: "http://[::1]:65530", code: "12345678" }),
      { status: 502 }
    );
  } finally {
    globalThis.fetch = origFetch;
  }

  // 3. WeCom plaintext downgrade blocked when AES/CorpID configured + deterministic delivery_id deduplication
  const aesKey = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";
  assert.throws(
    () =>
      parseInboundWebhook(
        "wecom",
        { token: "tok", Content: "/approve" },
        {},
        { secret: "tok", requireSecret: true, wecomAesKey: aesKey, wecomCorpId: "ww_corp" }
      ),
    { status: 403 }
  );
  const m1 = parseInboundWebhook("generic", { token: "tok", text: "/approve", sender: "ops" }, {}, { secret: "tok", requireSecret: true });
  await new Promise((r) => setTimeout(r, 5));
  const m2 = parseInboundWebhook("generic", { token: "tok", text: "/approve", sender: "ops" }, {}, { secret: "tok", requireSecret: true });
  assert.equal(m1.delivery_id, m2.delivery_id);
  const tm = new TriggerManager(join(root, "trig-dedup"));
  try {
    const trig = tm.create({ name: "wh", kind: "webhook", enabled: true });
    let count = 0;
    await tm.runInboundDelivery(trig.id, { delivery_id: m1.delivery_id }, async () => { count++; return { ok: true, data: 1 }; });
    const dup = await tm.runInboundDelivery(trig.id, { delivery_id: m2.delivery_id }, async () => { count++; return { ok: true, data: 2 }; });
    assert.equal(dup.duplicate, true);
    assert.equal(count, 1);
  } finally {
    tm.close();
  }

  // 4. TurnCheckpoints ignores <repo>/git.exe CWD hijack on Windows
  const repoHijack = join(root, "hijack-repo");
  mkdirSync(repoHijack, { recursive: true });
  writeFileSync(join(repoHijack, "index.js"), "console.log(1);\n");
  execFileSync("git", ["init", "-q"], { cwd: repoHijack });
  execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repoHijack });
  execFileSync("git", ["config", "user.name", "T"], { cwd: repoHijack });
  execFileSync("git", ["add", "."], { cwd: repoHijack });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoHijack });
  if (process.platform === "win32" && existsSync("C:/Windows/System32/hostname.exe")) {
    copyFileSync("C:/Windows/System32/hostname.exe", join(repoHijack, "git.exe"));
  }
  const tc = new TurnCheckpoints(join(root, "tc-store"));
  const cp = tc.capture("ade_" + "f".repeat(64), 1, "ws1", repoHijack);
  assert.equal(cp?.storage, "git_blob_store");

  // 5. Git PR cross-host/provider URL blocked + Gitee alphanumeric issue_key supported
  assert.throws(
    () => parseTaskRef({ url: "https://evil-gitlab.attacker.example/my-org/my-repo/-/issues/42" }, "my-org/my-repo", "github"),
    { status: 400 }
  );
  assert.throws(
    () => parseTaskRef({ url: "https://evil-gitlab.attacker.example/my-org/my-repo/-/issues/42" }, "my-org/my-repo", "gitlab", "gitlab.com"),
    { status: 400 }
  );
  const giteeRef = parseTaskRef({ kind: "issue", issue_key: "I8ABCD" }, "my-org/my-repo", "gitee");
  assert.equal(giteeRef.issueKey, "I8ABCD");
  assert.equal(giteeRef.provider, "gitee");

  // 6. Debug node workspace terminal opens inside isolated snapshot dir (never main project) and tracks active process count
  const spawnedCwds = [];
  let exitCb = null;
  const fakeTerminals = new Terminals((cwd) => {
    spawnedCwds.push(cwd);
    return {
      write() {},
      resize() {},
      kill() { exitCb?.({ exitCode: 0 }); },
      onData() {},
      onExit(cb) { exitCb = cb; },
    };
  });
  const mainProjDir = join(root, "main-proj");
  const snapDebugDir = join(root, "nw-snap");
  mkdirSync(mainProjDir, { recursive: true });
  mkdirSync(snapDebugDir, { recursive: true });
  const nwId = "nw_" + "1".repeat(32);
  let activeCount = 0;
  const resolver = {
    resolve: (_wsId, id) => {
      assert.equal(id, nwId);
      return snapDebugDir;
    },
    onActiveCountChanged: (_id, cnt) => { activeCount = cnt; },
  };
  const opened = await fakeTerminals.request(
    "terminal.open",
    { workspace_id: "ws-main", node_workspace_id: nwId, tab: "node-dbg", label: "调试 · 节点1" },
    () => mainProjDir,
    resolver
  );
  assert.deepEqual(spawnedCwds, [snapDebugDir], "terminal must spawn in isolated node workspace dir, never main project");
  assert.equal(activeCount, 1);
  await fakeTerminals.request(
    "terminal.stop",
    { workspace_id: "ws-main", node_workspace_id: nwId, tab: "node-dbg", id: opened.id },
    () => mainProjDir,
    resolver
  );
  assert.equal(activeCount, 0);

  // 7. ACP passes allowedMcpServers and allows read-tool permission on read-only adapter
  const acpMock = join(root, "mock-acp-mcp.mjs");
  writeFileSync(
    acpMock,
    [
      'import readline from "node:readline";',
      'const rl = readline.createInterface({ input: process.stdin });',
      'const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");',
      'let pending = null;',
      'let seenMcp = [];',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const m = JSON.parse(line);',
      '  if (m.id === 99 && pending) { const fn = pending; pending = null; fn(m.result); return; }',
      '  if (m.method === "initialize") return send({ id: m.id, result: { agentInfo: { name: "M", version: "1" }, agentCapabilities: {} } });',
      '  if (m.method === "session/new") { seenMcp = m.params.mcpServers || []; return send({ id: m.id, result: { sessionId: "s1", model: "m1" } }); }',
      '  if (m.method === "session/prompt") {',
      '    pending = (res) => {',
      '      const txt = "MCP:" + seenMcp.map(x => x.name).join(",") + "|PERM:" + res?.outcome?.outcome + "|HAS_KEY:" + Boolean(process.env.OPENAI_API_KEY);',
      '      send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: txt } } } });',
      '      send({ id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } } });',
      '    };',
      '    send({ id: 99, method: "session/request_permission", params: { sessionId: "s1", toolCall: { kind: "read", title: "Read app.ts" }, options: [{ optionId: "once", kind: "allow_once" }] } });',
      '  }',
      '});',
    ].join("\n")
  );
  const prevOpenAi = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "test-openai-env-present";
  try {
    const roAcpRes = await runAcpAdapter(
      {
        id: "ro-acp",
        name: "RO ACP",
        kind: "acp",
        enabled: true,
        capabilities: ["plan", "inspect"],
        command: process.execPath,
        args: [acpMock],
        created_at: new Date().toISOString(),
      },
      {
        prompt: "inspect",
        cwd: root,
        allowedMcpServers: [{ id: "context7", transport: "http", url: "https://mcp.context7.com/mcp", read_only: true }],
        signal: AbortSignal.timeout(8000),
        onPermissionRequest: async () => "allow_once",
      }
    );
    assert.equal(roAcpRes.text, "MCP:context7|PERM:selected|HAS_KEY:true");
  } finally {
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAi;
  }

  // 8. Verify macOS release workflow env, entitlements.mac.plist & Homebrew Cask ade path
  const releaseYml = readFileSync(join(process.cwd(), ".github", "workflows", "release.yml"), "utf8");
  const macJob = releaseYml.slice(releaseYml.indexOf("\n  macos:"),releaseYml.indexOf("\n  linux:"));
  assert.doesNotMatch(macJob.slice(0,macJob.indexOf("Import Apple Developer ID certificate")), /APPLE_CERT_/);
  assert.match(macJob, /Import Apple Developer ID certificate\s*\n\s*env:\s*\n\s*APPLE_CERT_P12_B64:/);
  const entitlements = readFileSync(join(process.cwd(), "packaging", "entitlements.mac.plist"), "utf8");
  assert.match(entitlements, /com\.apple\.security\.cs\.allow-jit/);
  const brewCask = readFileSync(join(process.cwd(), "packaging", "homebrew", "my-mate-ade.rb"), "utf8");
  assert.match(brewCask, /binary "#\{appdir\}\/My Mate ADE\.app\/Contents\/Resources\/ade"/);
});
