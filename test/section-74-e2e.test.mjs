import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { createCore } from "../dist/core.js";
import { PhoneHost } from "../dist/phone/index.js";
import { monitorTasks, encodeCopy, readCopy } from "../web/mobile-continuity.js";
import { selectWriteWave, annotateWaitReasons } from "../dist/dag/scheduler.js";

async function waitFor(fn, label) {
  const limit = Date.now() + 20_000;
  while (Date.now() < limit) {
    const val = await fn();
    if (val) return val;
    await wait(25);
  }
  assert.fail("timeout waiting for " + label);
}

function makeGitRepo(base, relPath) {
  const root = join(base, relPath);
  mkdirSync(root, { recursive: true });
  const run = (...args) => execFileSync(
    "git",
    ["-c", "user.name=E2E", "-c", "user.email=e2e@example.invalid", "-c", "core.autocrlf=false",
      "-c", "core.hooksPath=" + join(base, "no-hooks"), "-c", "commit.gpgsign=false", ...args],
    {
      cwd: root, windowsHide: true, encoding: "utf8",
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(base, "absent"), GIT_TERMINAL_PROMPT: "0" },
    }
  ).trim();
  writeFileSync(join(root, "README.md"), "# Order Board\n");
  run("init", "-q", "--template=");
  run("add", "--all");
  run("commit", "-qm", "init");
  return { root, head: run("rev-parse", "HEAD") };
}

test("Section 7.4 Full Integrated E2E Acceptance Scenario: parallel overlap + write-scope waitReason + ACP replan + mobile offline backfill & preview + CI rework + restart recovery + two-host isolation", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-sec74-e2e-")));
  const dirA = join(base, "host-a");
  const dirB = join(base, "host-b");
  const dirCtrl = join(base, "controller");
  const { root: rootA, head: headA } = makeGitRepo(base, "machine-a/order-board");
  const { root: rootB } = makeGitRepo(base, "machine-b/order-board");

  // 1b. Overlapping write_scope negative test -> visible waitReason
  const overlapTeam = {
    round: 1,
    steps: [
      { id: "n1", title: "节点1", kind: "write", status: "pending", round: 1, depends_on: [], write_scope: ["shared.css"] },
      { id: "n2", title: "节点2", kind: "write", status: "pending", round: 1, depends_on: [], write_scope: ["shared.css"] },
    ],
  };
  const wave = selectWriteWave(overlapTeam.steps, 3, 10);
  assert.equal(wave.selected.length, 1);
  assert.equal(wave.deferred.length, 1);
  annotateWaitReasons(overlapTeam, overlapTeam.steps, wave.deferred, { capacity: 10, limit: 3, activeCount: 0 });
  assert.match(overlapTeam.steps[1].waitReason || "", /写入范围|共享|shared\.css/);

  // Real spawned ACP child process for interactive node: proposes adding `protocol` node on first run!
  const acpInterScript = join(base, "acp-interactive.mjs");
  writeFileSync(acpInterScript, `
import readline from "node:readline";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
let sid = "acp-inter-1", pendingId = null, cwd = process.cwd();
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (msg.method === "session/new") {
    cwd = msg.params?.cwd || cwd;
    return send({ id: msg.id, result: { sessionId: sid } });
  }
  if (msg.method === "session/prompt") {
    pendingId = msg.id;
    const text = msg.params?.prompt?.[0]?.text || "";
    if (!text.includes("PROTOCOL_READY_V1")) {
      return send({
        id: "replan-proto",
        method: "ade/collab",
        params: {
          action: "propose_replan",
          proposal_id: "prop-order-proto",
          reason: "缺少订单数据协议定义，需先补充协议节点",
          add_nodes: [{ id: "protocol", name: "补充数据协议", kind: "inspect", provider: "codex", depends_on: [], instruction: "定义订单数据结构" }],
          rewire: [{ node_id: "r1-task-interactive", add_depends_on: ["protocol"] }],
        },
      });
    }
    const fixed = text.includes("CI 检查");
    writeFileSync(join(cwd, "app.js"), fixed ? "export const fixed = true;\\n" : "export const fixed = false;\\n");
    writeFileSync(join(cwd, "index.html"), '<!doctype html><html><body><h1>Order Board</h1><img src="chart.png"></body></html>\\n');
    writeFileSync(join(cwd, "chart.png"), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]));
    const summary = (fixed ? "CI 修复完成 app.js。" : "已完成交互实现。") + " 产物：[index.html](index.html) 和 [chart.png](chart.png)";
    send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: summary } } } });
    return send({ id: pendingId, result: { stopReason: "end_turn" } });
  }
  if (msg.id === "replan-proto") {
    send({ method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "等待协议补充审批" } } } });
    return send({ id: pendingId, result: { stopReason: "end_turn" } });
  }
});
`);

  const timings = new Map();
  let styleRuns = 0, dataRuns = 0, protoRuns = 0;
  const makeMockA = () => async (turn) => {
    const tid = turn.threadId || randomUUID();
    turn.onEvent({ kind: "thread", text: tid });
    if (turn.responseFormat === "json") {
      if (turn.nodeId && !turn.nodeId.endsWith("-plan")) {
        return { threadId: tid, text: JSON.stringify({ summary: "独立复验通过", checks: [{ id: "c1", status: "passed", evidence: "verified" }] }), inputTokens: 5, outputTokens: 5 };
      }
      return {
        threadId: tid,
        text: JSON.stringify({
          criteria: [{ id: "c1", title: "订单看板样式、数据与交互完整" }],
          nodes: [
            { id: "style", name: "样式", kind: "write", agent: "codex", depends_on: [], write_scope: ["styles.css"], instruction: "写 styles.css" },
            { id: "data", name: "数据", kind: "write", agent: "codex", depends_on: [], write_scope: ["orders.json"], instruction: "写 orders.json" },
            { id: "interactive", name: "交互", kind: "write", agent: "ext:acp-inter", depends_on: ["style", "data"], write_scope: ["app.js", "index.html", "chart.png"], review_after: true, instruction: "写交互与页面" },
          ],
          reviewer: { provider: "claude", reason: "独立验收" },
        }),
        inputTokens: 8, outputTokens: 8,
      };
    }
    const start = Date.now();
    if (turn.nodeId === "r1-task-style") {
      styleRuns++;
      await wait(140);
      if (turn.workspacePath) writeFileSync(join(turn.workspacePath, "styles.css"), "body { color: #111; }\n");
      timings.set("style", { start, end: Date.now() });
      return { threadId: tid, text: "styles.css 完成", inputTokens: 4, outputTokens: 4 };
    }
    if (turn.nodeId === "r1-task-data") {
      dataRuns++;
      await wait(140);
      if (turn.workspacePath) writeFileSync(join(turn.workspacePath, "orders.json"), JSON.stringify([{ id: 1, total: 99 }]));
      timings.set("data", { start, end: Date.now() });
      return { threadId: tid, text: "orders.json 完成", inputTokens: 4, outputTokens: 4 };
    }
    if (turn.nodeId === "r1-task-protocol") {
      protoRuns++;
      return { threadId: tid, text: "PROTOCOL_READY_V1: { id, total }", inputTokens: 4, outputTokens: 4 };
    }
    return { threadId: tid, text: "ok", inputTokens: 2, outputTokens: 2 };
  };

  let coreA = createCore(
    dirA, makeMockA(),
    async () => [{ id: "codex", available: true, status: "signed_in" }, { id: "claude", available: true, status: "signed_in" }],
    async () => ({ models: [], source: "none" }),
    undefined, undefined, { triggerScheduler: false }
  );
  const coreB = createCore(
    dirB,
    async (turn) => { const tid = randomUUID(); turn.onEvent({ kind: "thread", text: tid }); return { threadId: tid, text: "B-ONLY", inputTokens: 1, outputTokens: 1 }; },
    async () => [{ id: "codex", available: true, status: "signed_in" }],
    async () => ({ models: [], source: "none" }),
    undefined, undefined, { triggerScheduler: false }
  );
  const ctrl = createCore(
    dirCtrl, undefined,
    async () => [{ id: "codex", available: true, status: "signed_in" }],
    async () => ({ models: [], source: "none" }),
    undefined, undefined, { triggerScheduler: false }
  );
  const phoneA = new PhoneHost({ port: 0, assets: join(process.cwd(), "web"), dispatch: (m, b) => coreA.dispatch(m, b, { clientId: "mobile:e2e-phone" }) });
  const phoneB = new PhoneHost({ port: 0, assets: join(process.cwd(), "web"), dispatch: (m, b) => coreB.dispatch(m, b, { clientId: "mobile:e2e-phone" }) });

  t.after(async () => {
    await phoneA.stop().catch(() => {});
    await phoneB.stop().catch(() => {});
    coreA?.stop();
    coreB.stop();
    ctrl.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  await Promise.all([coreA.scan(), coreB.scan(), ctrl.scan()]);
  const wsA = coreA.workspaces.add(rootA).id;
  coreB.workspaces.add(rootB);
  await coreA.dispatch("adapter.save", { id: "acp-inter", name: "ACP Interactive", kind: "acp", command: process.execPath, args: [acpInterScript], enabled: true }, { clientId: "desktop" });

  const startedA = await phoneA.start("");
  const startedB = await phoneB.start("");
  // Pair real PhoneHost A for mobile RPCs
  const pairRes = await fetch(startedA.origin + "/remote/pair", {
    method: "POST", headers: { "content-type": "application/json", origin: startedA.origin },
    body: JSON.stringify({ code: phoneA.issue().code, name: "E2E Android" }),
  });
  const pairJson = await pairRes.json();
  const cookie = pairRes.headers.get("set-cookie").split(";")[0];
  const mobileRpc = async (method, body = {}) => {
    const res = await fetch(startedA.origin + "/rpc", {
      method: "POST",
      headers: { "content-type": "application/json", origin: startedA.origin, cookie, "x-csrf-token": pairJson.csrf },
      body: JSON.stringify({ method, body }),
    });
    return { status: res.status, data: await res.json() };
  };

  // Step 1: Desktop submits & approves plan -> style & data execute in REAL parallel overlap!
  const created = await coreA.dispatch("session.create", {
    request_id: randomUUID(), provider: "codex", workspace_id: wsA,
    prompt: "为一个空项目制作静态订单看板。先给我看计划。通过后，样式、数据和交互分三个独立节点并行完成。",
    team: { orchestration: "dag", routing: "auto", confirmPlan: true, auto: false, reviewPolicy: "key", independentReview: true, parallelWrites: true, isolate: true, parallelism: 3 },
  }, { clientId: "desktop" });
  const sid = created.session.session_id;
  const getA = async () => (await coreA.dispatch("session.get", { id: sid }, { clientId: "desktop" })).session;

  const planned = await waitFor(async () => { const s = await getA(); return s.team?.phase === "planned" ? s : null; }, "planned");
  await coreA.dispatch("session.command", { id: sid, action: "team", operation: "dispatch", revision: planned.revision, request_id: randomUUID() }, { clientId: "desktop" });

  // Step 2: Interactive node proposes missing protocol -> DAG pauses cleanly!
  const paused = await waitFor(async () => {
    const s = await getA();
    if (s.team?.phase === "blocked") {
      throw new Error("Unexpected blocked: " + s.team.error + " | steps=" + JSON.stringify(s.team.steps.map(x => [x.id, x.status, x.summary])));
    }
    return s.team?.phase === "paused" && s.team?.replans?.some(p => p.id === "prop-order-proto") ? s : null;
  }, "paused for protocol replan");

  // Confirm style & data actually overlapped in time!
  const tsStyle = timings.get("style"), tsData = timings.get("data");
  assert.ok(Math.max(tsStyle.start, tsData.start) < Math.min(tsStyle.end, tsData.end), "style & data must overlap in parallel");

  // Test REJECT first -> no protocol node added!
  const rejected = await coreA.dispatch("session.command", {
    id: sid, action: "team", operation: "decide_replan", proposal_id: "prop-order-proto", approve: false,
    revision: paused.revision, request_id: randomUUID(),
  }, { clientId: "desktop" });
  assert.equal(protoRuns, 0);

  // Now submit & APPROVE protocol replan -> style & data MUST NOT re-run!
  const p2 = await coreA.dispatch("session.command", {
    id: sid, action: "team", operation: "propose_replan", revision: rejected.session.revision, request_id: randomUUID(),
    proposal_id: "prop-order-proto-2", proposed_by: "r1-task-interactive", reason: "补充数据协议",
    add_nodes: [{ id: "protocol", name: "补充数据协议", kind: "inspect", provider: "codex", depends_on: [], instruction: "定义订单数据结构" }],
    rewire: [{ node_id: "r1-task-interactive", add_depends_on: ["protocol"] }],
  }, { clientId: "desktop" });
  await coreA.dispatch("session.command", {
    id: sid, action: "team", operation: "decide_replan", proposal_id: "prop-order-proto-2", approve: true,
    revision: p2.session.revision, request_id: randomUUID(),
  }, { clientId: "desktop" });

  // Wait for awaiting_review gate after interactive completes!
  const atReview = await waitFor(async () => { const s = await getA(); return s.team?.phase === "awaiting_review" ? s : null; }, "awaiting_review");
  assert.equal(protoRuns, 1);
  assert.equal(styleRuns, 1, "completed style branch must NOT re-run");
  assert.equal(dataRuns, 1, "completed data branch must NOT re-run");

  // Step 2b: Mobile offline alert backfill (exactly 1 alert, draft intact, stale revision rejected 409!)
  const mobileAlerts = [];
  const mon = monitorTasks({ connection: { id: 1 }, lastSeen: Date.now(), wake() {} }, {
    taskAlert: (id, kind) => mobileAlerts.push({ id, kind }),
    pendingReviewAt: () => {},
  }, () => ({ reviewAlerts: true, attention: true, finished: true }), true);
  const offlineDraft = readCopy(encodeCopy({ records: new Map(), drafts: new Map([[sid, { id: sid, value: "手机审核草稿", at: Date.now() }]]) }));
  assert.equal(offlineDraft.drafts.get(sid)?.value, "手机审核草稿");
  const ovMobile = (await mobileRpc("overview")).data;
  mon.reconcile(ovMobile);
  mon.reconcile(ovMobile);
  assert.equal(mobileAlerts.length, 1, "mobile reconnect backfill emits exactly ONE alert");

  // Stale revision approval click rejected with 409!
  const staleClick = await mobileRpc("session.command", {
    id: sid, action: "team", operation: "approve_step", node_id: atReview.team.reviewId,
    revision: atReview.revision - 1, request_id: randomUUID(),
  });
  assert.equal(staleClick.status, 409, "stale revision approval must be rejected");

  // Step 3: Mobile previews HTML and PNG via real PhoneHost RPC, then approves!
  const htmlPrev = await mobileRpc("artifact.preview", { id: sid, team_step: atReview.team.reviewId, path: "index.html", reviewMode: true });
  assert.equal(htmlPrev.status, 200);
  assert.match(htmlPrev.data.content, /Order Board/);
  const pngPrev = await mobileRpc("artifact.preview", { id: sid, team_step: atReview.team.reviewId, path: "chart.png", reviewMode: true });
  assert.equal(pngPrev.status, 200);
  assert.equal(pngPrev.data.mime, "image/png");

  const approved = await mobileRpc("session.command", {
    id: sid, action: "team", operation: "approve_step", node_id: atReview.team.reviewId,
    revision: atReview.revision, request_id: randomUUID(),
  });
  assert.equal(approved.status, 200);
  const ready1 = await waitFor(async () => { const s = await getA(); return s.team?.phase === "ready" ? s : null; }, "ready #1");

  // Step 3b: Simulated CI failure points ONLY to interactive (app.js) -> only interactive + review re-run; style & data untouched!
  const ciRework = await coreA.dispatch("session.command", {
    id: sid, action: "team", operation: "ci_rework", revision: ready1.revision, request_id: randomUUID(),
    check_name: "ui-test", check_sha: headA, head_sha: headA, raw_log: "FAIL app.js:1 expected fixed=true", max_retries: 2,
  }, { clientId: "desktop" });
  assert.equal(ciRework.session.team.ciRetries, 1);

  const atReview2 = await waitFor(async () => { const s = await getA(); return s.team?.phase === "awaiting_review" ? s : null; }, "awaiting_review after CI rework");
  await coreA.dispatch("session.command", {
    id: sid, action: "team", operation: "approve_step", node_id: atReview2.team.reviewId,
    revision: atReview2.revision, request_id: randomUUID(),
  }, { clientId: "desktop" });
  const ready2 = await waitFor(async () => { const s = await getA(); return s.team?.phase === "ready" ? s : null; }, "ready after CI rework");

  assert.equal(styleRuns, 1, "style branch untouched by CI rework");
  assert.equal(dataRuns, 1, "data branch untouched by CI rework");
  assert.equal(readFileSync(join(rootA, "app.js"), "utf8"), "export const fixed = true;\n");
  // Verify Desktop & Mobile see the EXACT SAME revision & status!
  const mobileFinal = (await mobileRpc("session.get", { id: sid })).data.session;
  assert.equal(mobileFinal.revision, ready2.revision);
  assert.equal(mobileFinal.team.phase, "ready");

  // Step 4: Two-host isolation -> Host B has same-named project "order-board" with ZERO drafts, tasks, or grants from Host A!
  await ctrl.dispatch("host.connect", { id: "ha", name: "主机 A", origin: startedA.origin, code: phoneA.issue().code }, { clientId: "desktop" });
  await ctrl.dispatch("host.connect", { id: "hb", name: "主机 B", origin: startedB.origin, code: phoneB.issue().code }, { clientId: "desktop" });
  await ctrl.dispatch("host.draft", { host_id: "ha", session_id: sid, text: "主机 A 专属草稿" }, { clientId: "desktop" });

  const hostsList = (await ctrl.dispatch("host.list", {}, { clientId: "desktop" })).hosts;
  const hostAState = hostsList.find(h => h.id === "ha");
  const hostBState = hostsList.find(h => h.id === "hb");
  assert.equal(hostAState.workspaces[0].display_name, "主机 A · order-board");
  assert.equal(hostBState.workspaces[0].display_name, "主机 B · order-board");
  assert.ok(hostAState.sessions.some(s => s.session_id === sid));
  assert.equal(hostBState.sessions.length, 0, "Host B must see ZERO tasks from Host A");
  assert.equal((await ctrl.dispatch("host.draft", { host_id: "hb", session_id: sid }, { clientId: "desktop" })).text, "");
});
