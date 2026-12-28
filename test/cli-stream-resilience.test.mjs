import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { Sessions } from "../dist/agents/index.js";
import { AgentFailure, cliStreamFailure, execute, MAX_REPLY_CHARS, replyLimitFailure } from "../dist/agents/native.js";
import { CliStreamError, DEFAULT_MAX_EVENT_CHARS, DEFAULT_MAX_STREAM_BYTES, frames } from "../dist/agents/process.js";
import { runAcpAdapter } from "../dist/adapters.js";
import { classifyError } from "../dist/diagnostics.js";

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "ade-stream-resilience-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}

test("frames() streams > 10 MiB total output and > 2 MiB single-line events split across chunks with defaults", async () => {
  assert.ok(DEFAULT_MAX_STREAM_BYTES >= 256 * 1024 * 1024);
  assert.ok(DEFAULT_MAX_EVENT_CHARS >= 16 * 1024 * 1024);

  const bigLine = JSON.stringify({ kind: "snapshot", payload: "a".repeat(2 * 1024 * 1024 + 123) }) + "\n";
  const smallLine = JSON.stringify({ kind: "delta", text: "x".repeat(4000) }) + "\n";

  // Emit > 10 MiB total (far beyond old 8 MiB cap) + a > 2 MiB line split into 64 KiB chunks (beyond old 1 MiB cap)
  async function* source() {
    for (let i = 0; i < 2400; i++) yield smallLine;
    for (let offset = 0; offset < bigLine.length; offset += 65_536) {
      yield bigLine.slice(offset, offset + 65_536);
    }
    yield JSON.stringify({ kind: "done" });
  }

  let count = 0;
  let bigSeen = 0;
  let doneSeen = false;
  for await (const frame of frames(Readable.from(source()))) {
    count++;
    if (frame.kind === "snapshot") bigSeen = String(frame.payload).length;
    if (frame.kind === "done") doneSeen = true;
  }
  assert.equal(count, 2402);
  assert.equal(bigSeen, 2 * 1024 * 1024 + 123);
  assert.equal(doneSeen, true);
});

test("frames() throws typed CliStreamError for stream_too_large, event_too_large, and invalid_event", async () => {
  await assert.rejects(async () => {
    const stream = Readable.from([JSON.stringify({ a: "x".repeat(600) }) + "\n", JSON.stringify({ b: "y".repeat(600) }) + "\n"]);
    for await (const _ of frames(stream, { maxStreamBytes: 1024 })) { /* drain */ }
  }, (err) => err instanceof CliStreamError && err.code === "stream_too_large" && err.limitBytes === 1024);

  await assert.rejects(async () => {
    // Split across multiple chunks without a newline so pending exceeds maxEventChars
    const stream = Readable.from(['{"a":"', "z".repeat(400), "z".repeat(400), '"}\n']);
    for await (const _ of frames(stream, { maxEventChars: 512 })) { /* drain */ }
  }, (err) => err instanceof CliStreamError && err.code === "event_too_large" && err.limitBytes === 512);

  await assert.rejects(async () => {
    const stream = Readable.from(["not valid json\n"]);
    for await (const _ of frames(stream)) { /* drain */ }
  }, (err) => err instanceof CliStreamError && err.code === "invalid_event");

  await assert.rejects(async () => {
    const stream = Readable.from(["[1, 2, 3]\n"]);
    for await (const _ of frames(stream)) { /* drain */ }
  }, (err) => err instanceof CliStreamError && err.code === "invalid_event");

  // With tolerateNonJson: true, banner lines are skipped cleanly
  const received = [];
  for await (const frame of frames(Readable.from(["Loading CLI...\n", '{"ok":true}\n', "[1,2]\n"]), { tolerateNonJson: true })) {
    received.push(frame);
  }
  assert.deepEqual(received, [{ ok: true }]);
});

const codexStub = String.raw`
const [scenario, threadId] = process.argv.slice(2);
const foreignThread = "11111111-1111-4111-8111-111111111111";
const turnId = "turn-001";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");

require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") return send({ id: m.id, result: {} });
  if (m.method === "initialized") return;
  if (m.method === "config/read") return send({ id: m.id, result: { config: { mcp_servers: {} } } });
  if (m.method === "model/list") {
    return send({
      id: m.id,
      result: {
        data: [
          { model: "gpt-6.3-astra", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "persistent" }] },
        ],
      },
    });
  }
  if (m.method === "thread/start") {
    const sandboxType =
      m.params.sandbox === "danger-full-access"
        ? "dangerFullAccess"
        : m.params.sandbox === "workspace-write"
          ? "workspaceWrite"
          : "readOnly";
    return send({
      id: m.id,
      result: {
        thread: { id: threadId },
        model: m.params.model,
        sandbox: { type: sandboxType, networkAccess: false },
      },
    });
  }
  if (m.method === "turn/start") {
    send({ id: m.id, result: { turn: { id: turnId, status: "inProgress" } } });
    if (scenario === "heavy-ok") {
      send({ method: "item/started", params: { threadId, turnId, item: { id: "cmd-1", type: "commandExecution", command: "npm test" } } });
      const pad = "L".repeat(4000);
      // Emit > 10 MiB total across active-thread outputDelta + foreign sub-agent thread deltas
      for (let i = 0; i < 1400; i++) {
        send({ method: "item/commandExecution/outputDelta", params: { threadId, turnId, itemId: "cmd-1", delta: pad } });
        send({ method: "item/commandExecution/outputDelta", params: { threadId: foreignThread, turnId: "sub-1", itemId: "sub-cmd", delta: pad } });
      }
      // Emit a single > 1.5 MiB item/completed + turn/completed snapshot
      const bigOut = "O".repeat(1600 * 1024);
      const completedCmd = { id: "cmd-1", type: "commandExecution", status: "completed", exitCode: 0, aggregatedOutput: bigOut };
      send({ method: "item/completed", params: { threadId, turnId, item: completedCmd } });
      send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "ans-1", delta: "全部 178 条命令执行完成。" } });
      send({
        method: "turn/completed",
        params: {
          threadId,
          turn: {
            id: turnId,
            status: "completed",
            items: [completedCmd, { id: "ans-1", type: "agentMessage", text: "全部 178 条命令执行完成。" }],
          },
        },
      });
      return;
    }
    if (scenario === "stream-overflow") {
      const pad = "P".repeat(8192);
      for (let i = 0; i < 20; i++) {
        send({ method: "item/commandExecution/outputDelta", params: { threadId, turnId, itemId: "cmd-1", delta: "PRIVATE-" + pad } });
      }
      return;
    }
    if (scenario === "event-overflow") {
      send({ method: "item/commandExecution/outputDelta", params: { threadId, turnId, itemId: "cmd-1", delta: "PRIVATE-" + "E".repeat(10_000) } });
      return;
    }
    if (scenario === "bad-json") {
      process.stdout.write("PRIVATE non-json stdout panic\n");
      return;
    }
    if (scenario === "eof") {
      send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "ans-1", delta: "partial" } });
      process.exit(0);
    }
    if (scenario === "interrupted") {
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "interrupted" } } });
      return;
    }
    if (scenario === "context-length") {
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "failed", error: { message: "PRIVATE context_length_exceeded" } } } });
      return;
    }
    if (scenario === "server-502") {
      send({ method: "error", params: { threadId, turnId, willRetry: false, error: { message: "PRIVATE HTTP 502 Bad Gateway" } } });
      return;
    }
    if (scenario === "reply-too-long") {
      const chunk = "文".repeat(25_000);
      for (let i = 0; i < 5; i++) {
        send({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "ans-1", delta: chunk } });
      }
      send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
      return;
    }
  }
});
`;

test("Codex app-server handles > 10 MiB output streams and > 1.5 MiB single events without aborting", async (t) => {
  const dir = setup(t);
  const stubPath = join(dir, "codex-stub.cjs");
  writeFileSync(stubPath, codexStub);
  const tid = randomUUID();
  const events = [];

  const result = await execute(
    {
      provider: "codex",
      model: "gpt-6.3-astra",
      effort: "persistent",
      supportedEfforts: ["low", "medium", "high", "xhigh", "persistent"],
      directory: dir,
      workspacePath: dir,
      workspaceId: "ws-1",
      ownerId: "owner-1",
      threadId: null,
      prompt: "run long persistent task",
      signal: AbortSignal.timeout(30_000),
      onEvent: (e) => events.push(e),
    },
    { file: process.execPath, args: [stubPath, "heavy-ok", tid] },
    "app-server"
  );

  assert.equal(result.threadId, tid);
  assert.equal(result.text, "全部 178 条命令执行完成。");
  const cmdDone = events.find((e) => e.tool && e.tool.status === "completed");
  assert.ok(cmdDone);
  assert.equal(cmdDone.tool.outputBytes, 1600 * 1024);
});

test("Codex stream/event/protocol/reply/EOF/interrupted/context/502 failures surface accurate AgentFailure messages without leaking PRIVATE data", async (t) => {
  const dir = setup(t);
  const stubPath = join(dir, "codex-stub.cjs");
  writeFileSync(stubPath, codexStub);

  const runScenario = (scenario, streamOptions) =>
    execute(
      {
        provider: "codex",
        model: "gpt-6.3-astra",
        directory: dir,
        workspacePath: dir,
        workspaceId: "ws-1",
        ownerId: "owner-1",
        threadId: null,
        prompt: "inspect",
        signal: AbortSignal.timeout(20_000),
        onEvent() {},
      },
      { file: process.execPath, args: [stubPath, scenario, randomUUID()] },
      "app-server",
      streamOptions
    );

  const cases = [
    ["stream-overflow", { maxStreamBytes: 64 * 1024 }, /输出流超过/, "execution"],
    ["event-overflow", { maxEventChars: 4096 }, /单条协议事件超过/, "execution"],
    ["bad-json", undefined, /无法解析的协议事件/, "execution"],
    ["eof", undefined, /提前退出|输出通道关闭/, "execution"],
    ["interrupted", undefined, /被中止/, "execution"],
    ["context-length", undefined, /上下文长度超出模型限制/, "execution"],
    ["server-502", undefined, /服务端错误/, "connection"],
    ["reply-too-long", undefined, /100,000 字符限制/, "execution"],
  ];

  for (const [scenario, streamOptions, pattern, expectedCategory] of cases) {
    let caught;
    let resolved;
    try {
      resolved = await runScenario(scenario, streamOptions);
    } catch (err) {
      caught = err;
    }
    assert.ok(
      caught instanceof AgentFailure,
      `expected AgentFailure for ${scenario}, got caught=${caught} resolved=${JSON.stringify(resolved && { textLen: resolved.text?.length })}`
    );
    assert.match(caught.message, pattern, `unexpected message for ${scenario}: ${caught.message}`);
    assert.doesNotMatch(caught.message, /PRIVATE/, `leaked PRIVATE in ${scenario}`);
    assert.doesNotMatch(caught.message, /检查登录状态及模型/, `misleading login/model message for ${scenario}`);
    const diag = classifyError(caught, {
      provider: "codex",
      stage: "execute",
      requestedModel: "gpt-6.3-astra",
      summary: caught.message,
    });
    assert.equal(diag.category, expectedCategory, `diagnostic category mismatch for ${scenario}`);
  }
});

test("Sessions displays truthful stream and reply-limit failures instead of misleading login/model advice", async (t) => {
  const dir = setup(t);
  const store = join(dir, "store");
  mkdirSync(store, { recursive: true });
  const stubPath = join(dir, "codex-stub.cjs");
  writeFileSync(stubPath, codexStub);

  const sessions = new Sessions(
    store,
    (turn) => execute({ ...turn, workspacePath: dir }, { file: process.execPath, args: [stubPath, "stream-overflow", randomUUID()] }, "app-server", { maxStreamBytes: 64 * 1024 }),
    undefined,
    () => "demo-ws"
  );

  const created = sessions.create({
    provider: "codex",
    model: "gpt-6.3-astra",
    prompt: "do heavy work",
    workspace_id: "ws-1",
    request_id: "req-stream-1",
  }).session;

  for (let i = 0; i < 60; i++) {
    const detail = sessions.get(created.session_id).session;
    if (detail.status !== "running") break;
    await new Promise((r) => setTimeout(r, 50));
  }
  await tick();

  const finished = sessions.get(created.session_id).session;
  assert.equal(finished.status, "failed");
  const errEvent = finished.events.find((e) => e.kind === "error");
  assert.ok(errEvent);
  assert.match(errEvent.text, /输出流超过/);
  assert.doesNotMatch(errEvent.text, /检查登录状态及模型/);
});

test("runAcpAdapter handles > 10 MiB streams and wraps CliStreamError as AgentFailure", async (t) => {
  const dir = setup(t);
  const acpStub = join(dir, "acp-stub.cjs");
  writeFileSync(
    acpStub,
    String.raw`
const [mode] = process.argv.slice(2);
const send = (x) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...x }) + "\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") return send({ id: m.id, result: { protocolVersion: 1 } });
  if (m.method === "session/new") return send({ id: m.id, result: { sessionId: "acp-s1" } });
  if (m.method === "session/prompt") {
    if (mode === "heavy-ok") {
      const pad = "A".repeat(4096);
      for (let i = 0; i < 2500; i++) {
        send({ method: "session/update", params: { sessionId: "acp-s1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: pad } } } });
      }
      send({ method: "session/update", params: { sessionId: "acp-s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ACP 重负载通过" } } } });
      return send({ id: m.id, result: { stopReason: "end_turn" } });
    }
    if (mode === "overflow") {
      const pad = "B".repeat(8192);
      for (let i = 0; i < 16; i++) {
        send({ method: "session/update", params: { sessionId: "acp-s1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: pad } } } });
      }
      return;
    }
  }
});
`
  );

  const okAdapter = {
    id: "acp-heavy",
    name: "ACP Heavy",
    kind: "acp",
    command: process.execPath,
    args: [acpStub, "heavy-ok"],
    capabilities: ["plan", "inspect"],
  };
  const ok = await runAcpAdapter(okAdapter, {
    prompt: "test heavy",
    cwd: dir,
    signal: AbortSignal.timeout(30_000),
  });
  assert.equal(ok.text, "ACP 重负载通过");

  const overflowAdapter = { ...okAdapter, args: [acpStub, "overflow"] };
  await assert.rejects(
    runAcpAdapter(overflowAdapter, {
      prompt: "test overflow",
      cwd: dir,
      signal: AbortSignal.timeout(20_000),
      streamOptions: { maxStreamBytes: 64 * 1024 },
    }),
    (err) => err instanceof AgentFailure && /ACP 适配器「ACP Heavy」/.test(err.message) && /输出流超过/.test(err.message)
  );
});

test("diagnostics classifies output/stream limits as execution rather than budget, while preserving true budget classification", () => {
  const outputCap = new AgentFailure("Claude Code · 达到模型输出上限，回复不完整。请精简要求或更换模型后重试。", "execution");
  assert.equal(classifyError(outputCap, { provider: "claude", stage: "execute", summary: outputCap.message }).category, "execution");

  const replyCap = replyLimitFailure("Codex");
  assert.equal(classifyError(replyCap, { provider: "codex", stage: "execute", summary: replyCap.message }).category, "execution");
  assert.ok(replyCap.message.includes(MAX_REPLY_CHARS.toLocaleString("en-US")));

  const streamCap = cliStreamFailure(new CliStreamError("stream_too_large", "CLI stream too large", 512 * 1024 * 1024), "Codex");
  assert.ok(streamCap instanceof AgentFailure);
  assert.equal(classifyError(streamCap, { provider: "codex", stage: "execute", summary: streamCap.message }).category, "execution");

  const trueBudget = classifyError(new Error("已达到模型调用次数上限"), {
    provider: "codex",
    stage: "execute",
    summary: "已达到模型调用次数上限",
  });
  assert.equal(trueBudget.category, "budget");
});
