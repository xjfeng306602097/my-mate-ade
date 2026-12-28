import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { createCore } from "../dist/core.js";
import { elevatedWrite } from "../dist/dag/team-policy.js";

async function waitFor(fn, label) {
  const limit = Date.now() + 15_000;
  while (Date.now() < limit) {
    const val = await fn();
    if (val) return val;
    await wait(25);
  }
  assert.fail("timeout waiting for " + label);
}

test("R02 formal HTTP extension adapter: discovery, models, ordinary chat, read-only DAG node, usage, capability guard & disable", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-r02-http-")));
  const data = join(base, "data");
  const root = join(base, "proj");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "readme.md"), "# Demo\n");

  const apiRequests = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", c => { raw += c; });
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      apiRequests.push({ url: req.url, body });
      const userPrompt = String(body.messages?.[0]?.content || "");
      const tokenMatch = /TOKEN-[A-Z0-9-]+/.exec(userPrompt);
      const reply = tokenMatch ? `ACK:${tokenMatch[0]}:via-${body.model}` : "ACK:OK";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        model: body.model,
        choices: [{ message: { content: reply } }],
        usage: { prompt_tokens: 17, completion_tokens: 9 },
      }));
    });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}/v1`;

  const nativeCalls = [];
  const core = createCore(
    data,
    async (turn) => {
      nativeCalls.push(turn);
      const tid = turn.threadId || randomUUID();
      turn.onEvent({ kind: "thread", text: tid });
      if (turn.responseFormat === "json") {
        if (turn.nodeId && !turn.nodeId.endsWith("-plan")) {
          return {
            threadId: tid,
            text: JSON.stringify({ summary: "验收通过", checks: [{ id: "c1", status: "passed", evidence: "ok" }] }),
            inputTokens: 5, outputTokens: 5,
          };
        }
        return {
          threadId: tid,
          text: JSON.stringify({
            criteria: [{ id: "c1", title: "完成只读核查与实现" }],
            nodes: [
              { id: "audit", name: "扩展只读审查", kind: "inspect", agent: "ext:demo-api", model: "demo-model", depends_on: [], instruction: "审查 TOKEN-DAG-8842" },
              { id: "impl", name: "本机写入实现", kind: "write", agent: "codex", depends_on: ["audit"], instruction: "落实修改" },
            ],
            reviewer: { provider: "codex", reason: "独立验收" },
          }),
          inputTokens: 8, outputTokens: 8,
        };
      }
      return { threadId: tid, text: "native-codex-done", inputTokens: 4, outputTokens: 4 };
    },
    async () => [{ id: "codex", available: true, status: "signed_in" }],
    async () => ({ models: [{ id: "gpt-6.2-sol", name: "gpt-6.2-sol" }], source: "cli" }),
    undefined,
    undefined,
    { triggerScheduler: false }
  );

  t.after(async () => {
    core.stop();
    await new Promise(resolve => server.close(resolve));
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  await core.scan();
  const ws = core.workspaces.add(root).id;
  const rpc = (m, b = {}) => core.dispatch(m, b, { clientId: "desktop" });

  // Register enabled HTTP compat adapter
  await rpc("adapter.save", {
    id: "demo-api",
    name: "Demo Compat API",
    kind: "openai_compat",
    base_url: baseUrl,
    model: "demo-model",
    enabled: true,
  });

  // 1. Discovery, models.list, harness.options
  const ov = await rpc("overview");
  const extAgent = ov.agents.find(a => a.id === "ext:demo-api");
  assert.ok(extAgent, "overview.agents must expose ext:demo-api");
  assert.equal(extAgent.available, true);
  assert.equal(extAgent.readonly, true);

  const ml = await rpc("models.list", { provider: "ext:demo-api" });
  assert.equal(ml.source, "adapter");
  assert.equal(ml.models[0].id, "demo-model");

  const ho = await rpc("harness.options", { provider: "ext:demo-api", workspace_id: ws });
  assert.equal(ho.modes.some(m => m.elevated), false, "HTTP extension must never expose elevated mode");

  // 2. Ordinary chat session dispatches to REAL loopback HTTP server (never native mock!)
  const nativeBefore = nativeCalls.length;
  const chat = await rpc("session.create", {
    request_id: randomUUID(),
    provider: "ext:demo-api",
    model: "demo-model",
    prompt: "请回执 TOKEN-CHAT-7711",
  });
  const chatId = chat.session.session_id;
  const doneChat = await waitFor(async () => {
    const s = (await rpc("session.get", { id: chatId })).session;
    return s.status === "idle" && s.events.some(e => e.kind === "assistant") ? s : null;
  }, "ext chat complete");
  assert.equal(nativeCalls.length, nativeBefore, "ordinary ext chat must NOT silently fall back to native Codex");
  assert.equal(apiRequests.length, 1);
  assert.equal(apiRequests[0].body.model, "demo-model");
  assert.match(doneChat.events.find(e => e.kind === "assistant").text, /ACK:TOKEN-CHAT-7711:via-demo-model/);

  // 3. Unauthorized write / full mode rejected at host boundary
  await assert.rejects(
    rpc("session.create", {
      request_id: randomUUID(),
      provider: "ext:demo-api",
      workspace_id: ws,
      mode: "full",
      prompt: "尝试提权",
    }),
    { status: 403 }
  );

  // 4. DAG read-only node dispatches to REAL loopback HTTP server + rejects write assignment
  const dagSess = await rpc("session.create", {
    request_id: randomUUID(),
    provider: "codex",
    workspace_id: ws,
    prompt: "规划并让扩展模型做只读审查",
    team: { orchestration: "dag", routing: "auto", confirmPlan: true, auto: false, reviewPolicy: "auto", independentReview: true },
  });
  const dagId = dagSess.session.session_id;
  const planned = await waitFor(async () => {
    const s = (await rpc("session.get", { id: dagId })).session;
    return s.team?.phase === "planned" ? s : null;
  }, "dag planned");
  const auditStep = planned.team.steps.find(s => s.id.endsWith("-audit"));
  assert.equal(auditStep.provider, "ext:demo-api");
  assert.equal(auditStep.model, "demo-model");

  // Attempting to mutate audit node into a write node on HTTP ext:demo-api MUST be rejected with 403!
  await assert.rejects(
    rpc("session.command", {
      id: dagId,
      action: "team",
      operation: "save_plan",
      revision: planned.revision,
      request_id: randomUUID(),
      nodes: [
        { id: "audit", name: "越权写入", kind: "write", provider: "ext:demo-api", model: "demo-model", depends_on: [], instruction: "写文件" },
      ],
    }),
    { status: 403 }
  );

  // Dispatch valid plan -> loopback server receives DAG inspect request!
  await rpc("session.command", {
    id: dagId, action: "team", operation: "dispatch", revision: planned.revision, request_id: randomUUID(),
  });
  const ready = await waitFor(async () => {
    const s = (await rpc("session.get", { id: dagId })).session;
    return s.team?.phase === "ready" ? s : null;
  }, "dag ready");
  assert.equal(apiRequests.length, 2, "loopback API must receive both chat AND DAG inspect requests");
  assert.match(ready.team.steps.find(s => s.id.endsWith("-audit")).summary, /ACK:TOKEN-DAG-8842:via-demo-model/);

  // 5. Usage summary tracks ext:demo-api tokens cleanly
  const usage = await rpc("usage.summary", { days: 7 });
  const extUsage = usage.agents.find(a => a.provider === "ext:demo-api");
  assert.ok(extUsage, "usage.summary must include ext:demo-api");
  assert.equal(extUsage.calls, 2);
  assert.equal(extUsage.input, 34);
  assert.equal(extUsage.output, 18);

  // 6. Disable adapter -> new dispatches blocked (409), historical session remains readable!
  await rpc("adapter.toggle", { id: "demo-api", enabled: false });
  const ovDisabled = await rpc("overview");
  assert.ok(!ovDisabled.agents.some(a => a.id === "ext:demo-api"));
  await assert.rejects(
    rpc("session.create", { request_id: randomUUID(), provider: "ext:demo-api", prompt: "disabled" }),
    { status: 409 }
  );
  const hist = await rpc("session.get", { id: chatId });
  assert.equal(hist.session.session_id, chatId);
  assert.match(hist.session.events.find(e => e.kind === "assistant").text, /ACK:TOKEN-CHAT-7711/);
});

test("R02 real ACP external adapter: real JSON-RPC handshake, session creation, reply & honest failure on invalid command", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-r02-acp-")));
  const data = join(base, "data");
  const acpScript = join(base, "mock-acp-server.mjs");
  writeFileSync(acpScript, `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
let sid = "acp-session-101";
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    return send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  }
  if (msg.method === "session/new") {
    return send({ id: msg.id, result: { sessionId: sid } });
  }
  if (msg.method === "session/prompt") {
    const promptText = msg.params?.prompt?.[0]?.text || "";
    send({
      method: "session/update",
      params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ACP-ECHO:" + promptText.slice(0, 64) } } },
    });
    return send({ id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 11, outputTokens: 6 } } });
  }
  send({ id: msg.id, error: { code: -32601, message: "unknown" } });
});
`);

  const core = createCore(
    data,
    async () => { throw new Error("native runner must not be called for ext:acp-mock"); },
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
  const rpc = (m, b = {}) => core.dispatch(m, b, { clientId: "desktop" });

  await rpc("adapter.save", {
    id: "acp-mock",
    name: "Local ACP Fixture",
    kind: "acp",
    command: process.execPath,
    args: [acpScript],
    enabled: true,
  });

  // Real ACP test handshake
  const testRes = await rpc("adapter.test", { id: "acp-mock" });
  assert.equal(testRes.result.ok, true);
  assert.equal(testRes.result.session_id, "acp-session-101");
  assert.match(testRes.result.summary, /ACP-ECHO:Reply with OK only/);

  // Real ACP session dispatch
  const created = await rpc("session.create", {
    request_id: randomUUID(),
    provider: "ext:acp-mock",
    prompt: "TOKEN-ACP-9901",
  });
  const done = await waitFor(async () => {
    const s = (await rpc("session.get", { id: created.session.session_id })).session;
    return s.status === "idle" && s.events.some(e => e.kind === "assistant") ? s : null;
  }, "acp session complete");
  assert.match(done.events.find(e => e.kind === "assistant").text, /ACP-ECHO:TOKEN-ACP-9901/);

  // Broken ACP command fails honestly with actionable startup diagnostic
  await rpc("adapter.save", {
    id: "acp-broken",
    name: "Broken ACP",
    kind: "acp",
    command: "nonexistent-acp-binary-xyz-999",
    args: ["acp"],
    enabled: true,
  });
  await assert.rejects(rpc("adapter.test", { id: "acp-broken" }), /未找到可执行程序/);

  if (process.platform === "win32") {
    const shimPath = join(base, "acp-shim.cmd");
    writeFileSync(shimPath, `@ECHO off\r\nSET dp0=%~dp0\r\nSET "_prog=node"\r\n"%_prog%"  "%dp0%\\mock-acp-server.mjs" %*\r\n`);
    await rpc("adapter.save", {
      id: "acp-cmd-shim",
      name: "Windows NPM Shim ACP",
      kind: "acp",
      command: shimPath,
      args: ["acp"],
      enabled: true,
    });
    const shimRes = await rpc("adapter.test", { id: "acp-cmd-shim" });
    assert.equal(shimRes.result.ok, true);
  }
});

test("R06 permission boundary: main session fullAccess + downgraded parent + child omitting mode NEVER re-elevates", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-r06-perm-")));
  const data = join(base, "data");
  const root = join(base, "proj");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "app.ts"), "export const v = 1;\n");

  const captured = [];
  const core = createCore(
    data,
    async (turn) => {
      captured.push({ nodeId: turn.nodeId, mode: turn.mode, allowElevated: turn.allowElevated });
      const tid = turn.threadId || randomUUID();
      turn.onEvent({ kind: "thread", text: tid });
      if (turn.responseFormat === "json") {
        if (turn.nodeId && !turn.nodeId.endsWith("-plan")) {
          return { threadId: tid, text: JSON.stringify({ summary: "ok", checks: [{ id: "c1", status: "passed", evidence: "ok" }] }), inputTokens: 1, outputTokens: 1 };
        }
        return {
          threadId: tid,
          text: JSON.stringify({
            criteria: [{ id: "c1", title: "完成" }],
            nodes: [{ id: "parent", name: "父写节点", kind: "write", agent: "codex", depends_on: [], instruction: "修改" }],
          }),
          inputTokens: 1, outputTokens: 1,
        };
      }
      return { threadId: tid, text: "done", inputTokens: 1, outputTokens: 1 };
    },
    async () => [{ id: "codex", available: true, status: "signed_in" }, { id: "claude", available: true, status: "signed_in" }],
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
  const fullAccess = {
    clientId: "desktop",
    canElevate: () => true,
    confirmFull: async () => true,
  };

  // 1. Main session starts DAG with fullAccess=true (non-isolated)
  const created = await core.dispatch("session.create", {
    request_id: randomUUID(),
    provider: "codex",
    workspace_id: ws,
    mode: "full",
    prompt: "权限边界验证",
    team: {
      orchestration: "dag",
      isolate: false,
      agents: [{ provider: "codex" }, { provider: "claude" }],
      writer: { provider: "codex" },
      reviewer: { provider: "claude" },
      auto: false,
      reviewPolicy: "auto",
      independentReview: true,
    },
  }, fullAccess);
  const sid = created.session.session_id;
  const planned = await waitFor(async () => {
    const s = (await core.dispatch("session.get", { id: sid }, fullAccess)).session;
    return s.team?.phase === "planned" ? s : null;
  }, "planned");
  assert.equal(planned.team.fullAccess, true);

  // 2. Explicitly downgrade parent write node to non-elevated mode="default"
  const saved = await core.dispatch("session.command", {
    id: sid, action: "team", operation: "save_plan", revision: planned.revision, request_id: randomUUID(),
    nodes: [{ id: "parent", name: "降权父节点", kind: "write", provider: "codex", mode: "default", depends_on: [], instruction: "受限写入" }],
  }, fullAccess);
  const parentNode = saved.session.team.steps.find(s => s.id.endsWith("-parent"));
  assert.equal(parentNode.mode, "default");
  assert.equal(elevatedWrite(saved.session.team, parentNode), false);

  // 3. Explicit child mode="full" under downgraded parent -> REJECTED with 403!
  await assert.rejects(
    core.dispatch("session.command", {
      id: sid, action: "team", operation: "delegate_subtask", revision: saved.session.revision, request_id: randomUUID(),
      parent_node_id: parentNode.id, subtask_id: "bad-child", name: "越权子节点", kind: "write", provider: "codex", mode: "full", instruction: "试图提权",
    }, fullAccess),
    { status: 403 }
  );

  // 4. Child OMITTING mode under downgraded parent -> MUST NOT re-elevate!
  const delegated = await core.dispatch("session.command", {
    id: sid, action: "team", operation: "delegate_subtask", revision: saved.session.revision, request_id: randomUUID(),
    parent_node_id: parentNode.id, subtask_id: "omitted-child", name: "省略模式子节点", kind: "write", provider: "codex", instruction: "受限子任务",
  }, fullAccess);
  const childNode = delegated.session.team.steps.find(s => s.id.endsWith("-omitted-child"));
  assert.equal(childNode.mode, "default", "child omitting mode under downgraded parent must inherit non-elevated mode");
  assert.equal(elevatedWrite(delegated.session.team, childNode), false, "elevatedWrite must be false for child of downgraded parent");

  // 5. Execute DAG and verify ACTUAL runtime Turn passed to child NEVER has full/allowElevated!
  await core.dispatch("session.command", {
    id: sid, action: "team", operation: "dispatch", revision: delegated.session.revision, request_id: randomUUID(),
  }, fullAccess);
  await waitFor(async () => {
    const s = (await core.dispatch("session.get", { id: sid }, fullAccess)).session;
    return s.team?.phase === "ready" ? s : null;
  }, "ready");

  const childTurn = captured.find(c => c.nodeId === childNode.id);
  const parentTurn = captured.find(c => c.nodeId === parentNode.id);
  assert.ok(childTurn, "child node actually executed");
  assert.notEqual(childTurn.mode, "full");
  assert.notEqual(childTurn.allowElevated, true);
  assert.notEqual(parentTurn.mode, "full");
  assert.notEqual(parentTurn.allowElevated, true);
});
