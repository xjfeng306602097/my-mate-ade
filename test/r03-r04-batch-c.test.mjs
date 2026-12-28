import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { createCore } from "../dist/core.js";

globalThis.window ??= {};
const { mailboxView, replanProposalsView } = await import("../web/dag-tools.js");

async function waitFor(fn, label) {
  const limit = Date.now() + 15_000;
  while (Date.now() < limit) {
    const val = await fn();
    if (val) return val;
    await wait(25);
  }
  assert.fail("timeout waiting for " + label);
}

test("R03 real spawned ACP processes perform live A -> B -> A mid-turn request/reply via ade/collab with host-bound identity, dedup & timeout", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-r03-aba-")));
  const data = join(base, "data");
  const root = join(base, "proj");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "index.html"), "<div>ok</div>\n");

  // Real spawned ACP child process for Node A (generates a runtime nonce unknown to B,
  // sends A -> B request with SPOOFED from_node, and waits for B's real live reply!)
  const scriptA = join(base, "acp-a.mjs");
  writeFileSync(scriptA, `
import readline from "node:readline";
import crypto from "node:crypto";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
let sid = "acp-a-1";
let pendingPromptId = null;
const runtimeNonce = "NONCE-" + crypto.randomUUID().slice(0, 8);
let receivedReply = "";
let timeoutStatus = "";
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (msg.method === "session/new") return send({ id: msg.id, result: { sessionId: sid } });
  if (msg.method === "session/prompt") {
    pendingPromptId = msg.id;
    // Call ade/collab mid-turn with intentionally spoofed from_node to prove host binds sender!
    return send({
      id: "collab-1",
      method: "ade/collab",
      params: {
        action: "agent_message",
        message_id: "m-aba-1",
        from_node: "SPOOFED-NODE",
        to_node: "r1-task-b",
        kind: "request",
        body: "Need exact order schema :: " + runtimeNonce,
        wait_for_reply: true,
        timeout_ms: 8000,
      },
    });
  }
  if (msg.id === "collab-1") {
    receivedReply = msg.result?.reply?.body || "NO-REPLY";
    // Send duplicate message_id to prove idempotent dedup
    return send({
      id: "collab-dup",
      method: "ade/collab",
      params: {
        action: "agent_message",
        message_id: "m-aba-1",
        to_node: "r1-task-b",
        kind: "request",
        body: "Need exact order schema :: " + runtimeNonce,
      },
    });
  }
  if (msg.id === "collab-dup") {
    // Also send a message that gets NO reply with short timeout to prove timed_out state
    return send({
      id: "collab-timeout",
      method: "ade/collab",
      params: {
        action: "agent_message",
        message_id: "m-timeout-1",
        to_node: "r1-task-b",
        kind: "request",
        body: "Unanswered ping",
        wait_for_reply: true,
        timeout_ms: 120,
      },
    });
  }
  if (msg.id === "collab-timeout") {
    timeoutStatus = msg.result?.status || "unknown";
    const finalText = "NODE_A_SENT:" + runtimeNonce + "|NODE_A_GOT:" + receivedReply + "|TIMEOUT:" + timeoutStatus;
    send({
      method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: finalText } } },
    });
    return send({ id: pendingPromptId, result: { stopReason: "end_turn" } });
  }
});
`);

  // Real spawned ACP child process for Node B:
  // NO hardcoded answer and NO blind timer! Must genuinely receive live ade/collab_message
  // pushed by host over stdio, parse A's runtime nonce from the body, and reply with it.
  const scriptB = join(base, "acp-b.mjs");
  writeFileSync(scriptB, `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
let sid = "acp-b-1";
let pendingPromptId = null;
let replied = false;
let receivedNonce = "";
let failTimer = null;

function handleLivePush(params) {
  if (replied || !params || params.id !== "m-aba-1") return;
  const body = String(params.body || "");
  const m = body.match(/NONCE-[a-f0-9-]+/i);
  if (!m) return;
  replied = true;
  receivedNonce = m[0];
  if (failTimer) clearTimeout(failTimer);
  send({
    id: "reply-1",
    method: "ade/collab",
    params: {
      action: "agent_message",
      message_id: "m-aba-reply-1",
      to_node: params.from_node || "r1-task-a",
      kind: "reply",
      in_reply_to: params.id,
      body: "B_ECHO_SCHEMA:" + receivedNonce,
    },
  });
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (msg.method === "session/new") return send({ id: msg.id, result: { sessionId: sid } });
  if (msg.method === "ade/collab_message") {
    return handleLivePush(msg.params);
  }
  if (msg.method === "session/prompt") {
    pendingPromptId = msg.id;
    // Wait strictly for real incoming ade/collab_message; fail loudly if never received!
    failTimer = setTimeout(() => {
      if (replied) return;
      replied = true;
      send({
        id: "reply-1",
        method: "ade/collab",
        params: {
          action: "agent_message",
          message_id: "m-aba-reply-1",
          to_node: "r1-task-a",
          kind: "reply",
          in_reply_to: "m-aba-1",
          body: "B_NEVER_RECEIVED_REQUEST",
        },
      });
    }, 4000);
    return;
  }
  if (msg.id === "reply-1") {
    send({
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: receivedNonce ? "B_RECEIVED_LIVE:" + receivedNonce : "B_NEVER_RECEIVED_REQUEST" },
        },
      },
    });
    return send({ id: pendingPromptId, result: { stopReason: "end_turn" } });
  }
});
`);

  const core = createCore(
    data,
    async (turn) => {
      const tid = turn.threadId || randomUUID();
      turn.onEvent({ kind: "thread", text: tid });
      if (turn.responseFormat === "json") {
        if (turn.nodeId && !turn.nodeId.endsWith("-plan")) {
          return { threadId: tid, text: JSON.stringify({ summary: "ok", checks: [{ id: "c1", status: "passed", evidence: "ok" }] }), inputTokens: 1, outputTokens: 1 };
        }
        return {
          threadId: tid,
          text: JSON.stringify({
            criteria: [{ id: "c1", title: "A 与 B 完成双向通信" }],
            nodes: [
              { id: "a", name: "节点 A", kind: "inspect", agent: "ext:acp-a", depends_on: [], instruction: "询问 B" },
              { id: "b", name: "节点 B", kind: "inspect", agent: "ext:acp-b", depends_on: [], instruction: "答复 A" },
            ],
            reviewer: { provider: "codex", reason: "验收" },
          }),
          inputTokens: 1, outputTokens: 1,
        };
      }
      return { threadId: tid, text: "codex-done", inputTokens: 1, outputTokens: 1 };
    },
    async () => [{ id: "codex", available: true, status: "signed_in" }],
    async () => ({ models: [], source: "none" }),
    undefined,
    undefined,
    { triggerScheduler: false }
  );
  t.after(() => {
    core.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  await core.scan();
  const ws = core.workspaces.add(root).id;
  const rpc = (m, b = {}) => core.dispatch(m, b, { clientId: "desktop" });

  await rpc("adapter.save", { id: "acp-a", name: "ACP-A", kind: "acp", command: process.execPath, args: [scriptA], enabled: true });
  await rpc("adapter.save", { id: "acp-b", name: "ACP-B", kind: "acp", command: process.execPath, args: [scriptB], enabled: true });

  const created = await rpc("session.create", {
    request_id: randomUUID(), provider: "codex", workspace_id: ws, prompt: "双节点通信实测",
    team: { orchestration: "dag", routing: "auto", confirmPlan: true, auto: false, reviewPolicy: "auto", independentReview: true, parallelism: 2 },
  });
  const sid = created.session.session_id;
  const planned = await waitFor(async () => {
    const s = (await rpc("session.get", { id: sid })).session;
    return s.team?.phase === "planned" ? s : null;
  }, "planned");

  await rpc("session.command", { id: sid, action: "team", operation: "dispatch", revision: planned.revision, request_id: randomUUID() });
  const ready = await waitFor(async () => {
    const s = (await rpc("session.get", { id: sid })).session;
    return s.team?.phase === "ready" ? s : null;
  }, "ready");

  const stepA = ready.team.steps.find(s => s.id === "r1-task-a");
  const stepB = ready.team.steps.find(s => s.id === "r1-task-b");
  const sentMatch = stepA.summary.match(/NODE_A_SENT:(NONCE-[a-f0-9-]+)/i);
  assert.ok(sentMatch, "A must record the dynamic runtime nonce it generated: " + stepA.summary);
  const nonce = sentMatch[1];
  assert.doesNotMatch(stepA.summary, /B_NEVER_RECEIVED_REQUEST/, "B must actually receive A's live question");
  assert.match(stepA.summary, new RegExp("NODE_A_GOT:B_ECHO_SCHEMA:" + nonce), "A received B's real live reply echoing A's runtime nonce");
  assert.match(stepB.summary, new RegExp("B_RECEIVED_LIVE:" + nonce), "B genuinely received A's runtime nonce via live ade/collab_message push");
  assert.match(stepA.summary, /TIMEOUT:timed_out/, "unanswered request timed out cleanly");

  // Verify host-bound identity (SPOOFED-NODE was overwritten to r1-task-a!) and duplicate dedup
  const reqMsg = ready.team.mailbox.find(m => m.id === "m-aba-1");
  assert.equal(reqMsg.from_node, "r1-task-a", "host must bind sender identity");
  assert.equal(reqMsg.sender_bound_by_host, true);
  assert.equal(reqMsg.status, "replied");
  assert.equal(reqMsg.reply_body, "B_ECHO_SCHEMA:" + nonce);
  assert.ok(reqMsg.receipt?.delivered_at, "host stamped live delivery receipt on receiver");
  assert.equal(ready.team.mailbox.filter(m => m.id === "m-aba-1").length, 1, "duplicate message_id deduped");

  const timedOutMsg = ready.team.mailbox.find(m => m.id === "m-timeout-1");
  assert.equal(timedOutMsg.status, "timed_out");

  // Verify UI renders lifecycle badges & reply body
  const html = mailboxView(ready.team, "r1-task-a");
  assert.match(html, /已答复/);
  assert.match(html, /已超时/);
  assert.match(html, new RegExp("B_ECHO_SCHEMA:" + nonce));
});

test("R04 real Agent-initiated dynamic replanning via ACP ade/collab + structured fallback: reject, approve, baseline version, budget & preserved unrelated branch", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-r04-replan-")));
  const data = join(base, "data");
  const root = join(base, "proj");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "styles.css"), "body{}\n");

  // Real spawned ACP child process for frontend node: on attempt 1 (when no api summary yet), proposes adding backend API node via ade/collab!
  const feScript = join(base, "acp-fe.mjs");
  writeFileSync(feScript, `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
let sid = "acp-fe-1";
let pendingPromptId = null;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (msg.method === "session/new") return send({ id: msg.id, result: { sessionId: sid } });
  if (msg.method === "session/prompt") {
    pendingPromptId = msg.id;
    const text = msg.params?.prompt?.[0]?.text || "";
    if (!text.includes("API_READY_V1")) {
      return send({
        id: "replan-1",
        method: "ade/collab",
        params: {
          action: "propose_replan",
          proposal_id: "prop-add-api",
          reason: "前端发现缺少 /api/orders 接口，需要补充后端节点",
          add_nodes: [
            { id: "api", name: "后端订单接口", kind: "write", provider: "codex", depends_on: [], instruction: "实现 /api/orders" },
          ],
          rewire: [{ node_id: "r1-task-fe", add_depends_on: ["api"] }],
        },
      });
    }
    send({
      method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "FE_INTEGRATED_WITH_API_READY_V1" } } },
    });
    return send({ id: pendingPromptId, result: { stopReason: "end_turn" } });
  }
  if (msg.id === "replan-1") {
    send({
      method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "FE_PAUSED_WAITING_API:" + (msg.result?.proposal_id || "") } } },
    });
    return send({ id: pendingPromptId, result: { stopReason: "end_turn" } });
  }
});
`);

  let codexApiRuns = 0;
  let styleRuns = 0;
  const core = createCore(
    data,
    async (turn) => {
      const tid = turn.threadId || randomUUID();
      turn.onEvent({ kind: "thread", text: tid });
      if (turn.responseFormat === "json") {
        if (turn.nodeId && !turn.nodeId.endsWith("-plan")) {
          return { threadId: tid, text: JSON.stringify({ summary: "验收通过", checks: [{ id: "c1", status: "passed", evidence: "ok" }] }), inputTokens: 1, outputTokens: 1 };
        }
        return {
          threadId: tid,
          text: JSON.stringify({
            criteria: [{ id: "c1", title: "订单看板完成" }],
            nodes: [
              { id: "style", name: "静态样式", kind: "inspect", agent: "codex", depends_on: [], instruction: "整理样式规范" },
              { id: "fe", name: "前端交互", kind: "inspect", agent: "ext:acp-fe", depends_on: ["style"], instruction: "实现交互" },
            ],
            reviewer: { provider: "codex", reason: "独立验收" },
          }),
          inputTokens: 1, outputTokens: 1,
        };
      }
      if (turn.nodeId === "r1-task-style") {
        styleRuns++;
        return { threadId: tid, text: "STYLE_DONE_ONCE", inputTokens: 1, outputTokens: 1 };
      }
      if (turn.nodeId === "r1-task-api") {
        codexApiRuns++;
        return { threadId: tid, text: "API_READY_V1", inputTokens: 1, outputTokens: 1 };
      }
      return { threadId: tid, text: "done", inputTokens: 1, outputTokens: 1 };
    },
    async () => [{ id: "codex", available: true, status: "signed_in" }],
    async () => ({ models: [], source: "none" }),
    undefined,
    undefined,
    { triggerScheduler: false }
  );
  t.after(() => {
    core.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  await core.scan();
  const ws = core.workspaces.add(root).id;
  const rpc = (m, b = {}) => core.dispatch(m, b, { clientId: "desktop" });

  await rpc("adapter.save", { id: "acp-fe", name: "ACP-FE", kind: "acp", command: process.execPath, args: [feScript], enabled: true });

  const created = await rpc("session.create", {
    request_id: randomUUID(), provider: "codex", workspace_id: ws, prompt: "制作订单看板",
    team: { orchestration: "dag", routing: "auto", confirmPlan: true, auto: false, reviewPolicy: "auto", independentReview: true, budget: { calls: 10 } },
  });
  const sid = created.session.session_id;
  const get = async () => (await rpc("session.get", { id: sid })).session;

  const planned = await waitFor(async () => {
    const s = await get();
    return s.team?.phase === "planned" ? s : null;
  }, "planned");
  await rpc("session.command", { id: sid, action: "team", operation: "dispatch", revision: planned.revision, request_id: randomUUID() });

  // Agent (fe) runs after style finishes, proposes adding backend API node -> DAG automatically pauses!
  const paused = await waitFor(async () => {
    const s = await get();
    return s.team?.phase === "paused" && s.team?.replans?.some(p => p.id === "prop-add-api" && p.status === "pending") ? s : null;
  }, "paused for agent-initiated replan");

  const prop = paused.team.replans.find(p => p.id === "prop-add-api");
  assert.equal(prop.proposed_by, "r1-task-fe");
  assert.equal(prop.sender_bound_by_host, true);
  assert.equal(prop.baseline_plan_version, 1);
  assert.deepEqual(prop.impact.added_nodes, ["r1-task-api"]);
  assert.ok(prop.impact.preserved_branches.includes("r1-task-style"), "completed unrelated branch must be listed as preserved");
  assert.match(prop.impact.permission_impact, /写入节点/);

  // UI markup shows full R04 pre-approval details
  const cardHtml = replanProposalsView(paused.team);
  assert.match(cardHtml, /基线计划 v1/);
  assert.match(cardHtml, /保留分支：静态样式/);
  assert.match(cardHtml, /权限影响/);

  // Stale baseline_plan_version approval is rejected with 409!
  await assert.rejects(
    rpc("session.command", {
      id: sid, action: "team", operation: "decide_replan", proposal_id: prop.id, approve: true,
      baseline_plan_version: 99, revision: paused.revision, request_id: randomUUID(),
    }),
    { status: 409 }
  );

  // First test REJECTION path: rejecting dispatches nothing & adds NO api node!
  const rejected = await rpc("session.command", {
    id: sid, action: "team", operation: "decide_replan", proposal_id: prop.id, approve: false,
    revision: paused.revision, request_id: randomUUID(),
  });
  assert.equal(rejected.session.team.replans.find(p => p.id === prop.id).status, "rejected");
  assert.ok(!rejected.session.team.steps.some(s => s.id === "r1-task-api"), "rejected proposal must not add nodes");
  assert.equal(codexApiRuns, 0);

  // Now submit a fresh agent proposal via host-bound command (same shape as structured fallback) & test APPROVAL path!
  const prop2 = await rpc("session.command", {
    id: sid, action: "team", operation: "propose_replan", revision: rejected.session.revision, request_id: randomUUID(),
    proposal_id: "prop-add-api-2",
    proposed_by: "r1-task-fe",
    reason: "确认补充后端订单接口后再集成前端",
    add_nodes: [{ id: "api", name: "后端订单接口", kind: "write", provider: "codex", depends_on: [], instruction: "实现 /api/orders" }],
    rewire: [{ node_id: "r1-task-fe", add_depends_on: ["api"] }],
  });
  // Approve proposal -> automatically transitions to implementing and runs ONLY api + fe + review; style stays untouched at 1 run!
  await rpc("session.command", {
    id: sid, action: "team", operation: "decide_replan", proposal_id: "prop-add-api-2", approve: true,
    baseline_plan_version: prop2.session.team.replans.find(p => p.id === "prop-add-api-2").baseline_plan_version,
    revision: prop2.session.revision, request_id: randomUUID(),
  });

  const ready = await waitFor(async () => {
    const s = await get();
    return s.team?.phase === "ready" ? s : null;
  }, "ready after approved replan");

  assert.equal(codexApiRuns, 1, "added backend api node executed once");
  assert.equal(styleRuns, 1, "unrelated completed style branch MUST NOT re-run");
  assert.match(ready.team.steps.find(s => s.id === "r1-task-fe").summary, /FE_INTEGRATED_WITH_API_READY_V1/);
});
