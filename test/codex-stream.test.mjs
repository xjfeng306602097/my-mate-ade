import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { codexStream } from "../dist/agents/codex-stream.js";

const threadId = randomUUID(),
  turnId = randomUUID();
const message = (text, id = "answer") => ({ type: "agentMessage", id, text });
const notice = (method, data) => ({ method, params: { threadId, turnId, ...data } });
const delta = (text, data) => notice("item/agentMessage/delta", { itemId: "answer", delta: text, ...data });
const done = (data) => notice("turn/completed", { turn: { id: turnId, status: "completed", ...data } });

function mock(turn, input = {}, opened = {}) {
  const events = [],
    sent = [],
    queue = [];
  const cli = {
    output: {
      async next() {
        if (!queue.length) return { done: true };
        const entry = queue.shift();
        return { done: false, value: typeof entry === "function" ? entry(events) : entry };
      },
    },
    input: {
      write(line) {
        const { method, id, params } = JSON.parse(line);
        sent.push(JSON.parse(line));
        const reply = (result) => queue.push({ id, result });
        switch (method) {
          case undefined:
          case "turn/steer":
          case "initialized":
            break;
          case "initialize":
            reply({});
            break;
          case "config/read":
            reply({
              config: { mcp_servers: { "example-server": { command: "PRIVATE", env: { KEY: "PRIVATE" } } } },
            });
            break;
          case "model/list":
            reply({ data: [{ model: "other" }, { model: "gpt-default", isDefault: true }] });
            break;
          case "thread/resume":
          case "thread/start":
            queue.push(delta("PRIVATE replay"));
            reply({
              thread: { id: threadId },
              model: params.model,
              sandbox: { type: input.workspacePath ? "workspaceWrite" : "readOnly", networkAccess: false },
              ...opened,
            });
            break;
          case "turn/start":
            queue.push(...turn({ id, result: { turn: { id: turnId, status: "inProgress" } } }));
            break;
          default:
            assert.fail(method);
        }
      },
    },
  };
  const run = (onError = () => undefined) =>
    codexStream(
      cli,
      {
        directory: process.cwd(),
        model: "gpt-explicit",
        provider: "codex",
        threadId: null,
        signal: new AbortController().signal,
        prompt: "given prompt",
        onEvent: (event) => events.push(event),
        ...input,
      },
      onError
    );
  return { sent, events, run };
}

test("steering stays on the active Codex turn; missing or stale acknowledgements fall back", async () => {
  for (const outcome of ["ok","stale","missing"]) {
    const acks=[];
    const {run,sent} = mock(reply=>[reply,delta("before"),()=>{
      const req = sent.find(m=>m.method==="turn/steer");
      assert.deepEqual(req.params,{threadId,expectedTurnId:turnId,input:[{type:"text",text:"adjust",text_elements:[]}]});
      if (outcome==="missing") return delta("…");
      return {id:req.id,result:{turnId:outcome==="ok"?turnId:randomUUID()}};
    },delta("after"),done()], {onSteerReady:send=>send("adjust",ok=>acks.push(ok))});
    const result = await run();
    assert.match(result.text,/before.*after/);
    assert.deepEqual(acks,[outcome==="ok"]);
    assert.equal(sent.filter(m=>m.method==="turn/start").length,1);
  }
});

test("structured callers get the final answer, while progress and chat still stream all messages", async () => {
  const progress = {...message("我先核对项目结构。","progress"),phase:"commentary"};
  const json = JSON.stringify({criteria:[{id:"ok",title:"Works"}],nodes:[]});
  const answer = {...message(json),phase:"final_answer"};
  for (const structured of [true,false]) {
    const {run,events}=mock(reply=>[
      reply,notice("item/completed",{item:progress}),
      delta(json.slice(0,10)),notice("item/completed",{item:message(json)}),
      done({items:[progress,answer]}),
    ],structured?{responseFormat:"json"}:{});
    const all=progress.text+"\n\n"+json;
    assert.equal((await run()).text,structured ? json : all);
    assert.equal(events.filter(e=>e.kind==="text").map(e=>e.text).join(""),all);
  }
});

test("structured turns never recover a verdict from commentary, ambiguous replies or stale data", async () => {
  const verdict = '{"checks":[{"status":"passed"}]}';
  const progress = {...message(verdict,"progress"),phase:"commentary"};
  const final = {...message("invalid"),phase:"final_answer"};
  for(const [items,expected] of [
    [[progress],""],
    [[progress,final],"invalid"],
    [[{...progress,phase:"final_answer"},final],""],
    [[message("checking","first"),message(verdict)],verdict],
  ]){
    const {run}=mock(reply=>[reply,done({items})],{responseFormat:"json"});
    assert.equal((await run()).text,expected);
  }
  const {run}=mock(reply=>[reply,notice("item/started",{item:{...progress,text:""}}),
    delta(verdict,{itemId:"progress"}),done()],{responseFormat:"json"});
  assert.equal((await run()).text,"");
});

test("Codex emits deltas as received, even before turn/start resolves, then only the missing suffix", async () => {
  const full = message("哈哈！"),
    final = message("下一段", "last");
  const { run, sent, events } = mock((reply) => [
    delta("哈"),
    reply,
    (seen) => {
      assert.deepEqual(seen.at(-1), { kind: "text", text: "哈" });
      return delta("哈");
    },
    delta("PRIVATE", { threadId: randomUUID() }),
    delta("PRIVATE", { turnId: randomUUID() }),
    notice("item/reasoning/textDelta", { delta: "PRIVATE" }),
    notice("item/completed", { item: full }),
    notice("item/completed", { item: full }),
    notice("thread/tokenUsage/updated", {
      tokenUsage: {
        last: { inputTokens: 81234, outputTokens: 4000 },
        total: { inputTokens: 120000, outputTokens: 7000 },
      },
    }),
    done({ items: [full, final] }),
  ]);
  assert.deepEqual(await run(), {
    threadId,
    text: "哈哈！\n\n下一段",
    inputTokens: 81234,
    outputTokens: 4000,
  });
  assert.deepEqual(
    events.filter((e) => e.kind === "text").map((e) => e.text),
    ["哈", "哈", "！", "\n\n下一段"]
  );
  assert.deepEqual(
    sent.map((r) => r.method),
    ["initialize", "initialized", "config/read", "thread/start", "turn/start"]
  );
  const open = sent[3].params;
  assert.equal(open.approvalPolicy, "never");
  assert.equal(open.sandbox, "read-only");
  assert.equal(open.config.features.shell_tool, false);
  assert.equal(open.config.features.hooks, false);
  assert.deepEqual(open.config.sandbox_workspace_write, { network_access: false, writable_roots: [] });
  assert.deepEqual(open.config.mcp_servers, { "example-server": { enabled: false } });
  assert.equal(open.model, "gpt-explicit");
  assert.equal(sent[4].params.model, "gpt-explicit");
  assert.equal(sent[4].params.input[0].text, "given prompt");
  assert.doesNotMatch(JSON.stringify({ sent, events }), /PRIVATE/);
});

test("Codex only emits complete public summaries once and keeps raw reasoning out of text and tool activity", async () => {
  const item = { type: "reasoning", id: "PRIVATE-ID", text: "PRIVATE", content: ["PRIVATE"], summary: ["a", "b"] };
  const { run, events } = mock(reply => [
    reply,
    notice("item/started", { item: { ...item, summary: ["PRIVATE"] } }),
    notice("item/reasoning/summaryTextDelta", { itemId: item.id, delta: "PRIVATE" }),
    notice("item/reasoning/textDelta", { itemId: item.id, delta: "PRIVATE" }),
    notice("item/completed", { item: { ...item, summary: ["PRIVATE", null] } }),
    notice("item/completed", { item: { ...item, summary: "PRIVATE" } }),
    notice("item/completed", { item: { ...item, summary: ["   "] } }),
    notice("item/completed", { item }),
    notice("item/completed", { item: { ...item, summary: ["PRIVATE"] } }),
    delta("answer"),
    done({ items: [item, { ...item, id: "final", summary: ["x".repeat(1499) + "😄"] }] }),
  ]);
  assert.equal((await run()).text, "answer");
  assert.deepEqual(events.filter(event => event.publicSummary), [
    { kind: "activity", publicSummary: true, text: "a\nb" },
    { kind: "activity", publicSummary: true, text: "x".repeat(1499) },
  ]);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE/);
});

test("Codex counts all model calls once without billing earlier turns or repeated snapshots", async () => {
  const usage = (inputTokens, outputTokens, extra = {}) =>
    notice("thread/tokenUsage/updated", {
      tokenUsage: {
        last: { inputTokens: 40, outputTokens: 6 },
        total: { inputTokens, outputTokens },
      },
      ...extra,
    });
  const { run } = mock(
    (reply) => [
      usage(50000, 6000, { turnId: randomUUID() }),
      usage(50040, 6006),
      reply,
      delta("ok"),
      usage(50040, 6006),
      usage(50080, 6012),
      usage(50080, 6012),
      usage(300000, 70000, { threadId: randomUUID() }),
      usage(50160, 6024),
      done(),
    ],
    { threadId }
  );
  assert.deepEqual(await run(), { text: "ok", threadId, inputTokens: 160, outputTokens: 24 });
});

test("unavailable or inconsistent usage leaves valid Codex text intact and counts unknown", async () => {
  const usage = (last, total) => notice("thread/tokenUsage/updated", { tokenUsage: { last, total } });
  const valid = { inputTokens: 100, outputTokens: 60 };
  for (const frames of [
    [],
    [usage(undefined, valid)],
    [usage({ inputTokens: -5, outputTokens: "8" }, valid)],
    [usage(valid, valid), usage(valid, { inputTokens: 80, outputTokens: 20 })],
    [usage(valid), usage(valid)],
  ]) {
    const { run } = mock((reply) => [reply, delta("ok"), ...frames, done()]);
    assert.deepEqual(await run(), { text: "ok", threadId, inputTokens: null, outputTokens: null });
  }
  const { run } = mock((reply) => [reply, delta("ok"), usage({ inputTokens: 0 }), done()]);
  assert.deepEqual(await run(), { text: "ok", threadId, inputTokens: 0, outputTokens: null });
});

test("Codex resumes the exact project and default model, declines server requests and hides tool output", async () => {
  const workspacePath = process.cwd() + "/workspace";
  const { run, sent, events } = mock(
    (reply) => [
      { method: "item/commandExecution/requestApproval", id: reply.id, params: { command: "PRIVATE" } },
      { method: "item/permissions/requestApproval", id: "permissions", params: {} },
      { method: "item/tool/call", id: "tool", params: {} },
      reply,
      notice("item/started", { item: { id: "PRIVATE", type: "commandExecution", command: "git diff PRIVATE" } }),
      notice("item/commandExecution/outputDelta", { delta: "PRIVATE" }),
      notice("item/completed", { item: {
        id: "PRIVATE", type: "commandExecution", status: "failed", exitCode: 1, durationMs: 34, aggregatedOutput: "PRIVATE",
      } }),
      notice("item/completed", { item: { type: "fileChange", status: "completed", changes: ["PRIVATE"] } }),
      notice("item/completed", { item: message("ok") }),
      done(),
    ],
    { threadId, workspacePath, model: undefined }
  );
  assert.equal((await run()).text, "ok");
  const resume = sent.find((r) => r.method === "thread/resume").params;
  assert.equal(resume.threadId, threadId);
  assert.equal(resume.sandbox, "workspace-write");
  assert.equal(resume.model, "gpt-default");
  assert.deepEqual(resume.config.mcp_servers, { "example-server": { enabled: false } });
  assert.deepEqual(sent.find((r) => r.method === "config/read").params, {
    cwd: workspacePath,
    includeLayers: false,
  });
  assert.equal(resume.cwd, workspacePath);
  assert.equal(sent.find((r) => r.method === "turn/start").params.cwd, workspacePath);
  assert.deepEqual(sent.at(-3).result, { decision: "decline" });
  assert.deepEqual(sent.at(-2).result, { permissions: {}, scope: "turn" });
  assert.equal(sent.at(-1).error.code, -32601);
  assert.ok(events.some((e) => e.kind === "activity" && /文件变更/.test(e.text)));
  const calls = events.filter((e) => e.tool);
  assert.deepEqual(calls.map((e) => e.toolCall), [1, 1, 2]);
  assert.deepEqual(calls[1].tool, {
    kind: "execute", status: "failed", program: "git", operation: "git diff", exitCode: 1, durationMs: 34, outputBytes: 7,
  });
  assert.equal(calls[2].tool.files, 1);
  assert.doesNotMatch(JSON.stringify({ sent, events }), /PRIVATE/);
});

test("Codex applies the selected sandbox and effort on resumed and elevated native turns", async () => {
  const workspacePath = process.cwd();
  const project = { workspacePath, ownerId: "owner", workspaceId: "workspace", model: "gpt-5.5", effort: "high" };
  const content = reply => [reply, delta("ok"), done()];
  const read = mock(content, { ...project, mode: "read-only", threadId }, {
    sandbox: { type: "readOnly", networkAccess: false },
  });
  await read.run();
  const resumed = read.sent.find(r => r.method === "thread/resume").params;
  assert.equal(resumed.sandbox, "read-only");
  assert.equal(resumed.config.model_reasoning_effort, "high");
  assert.equal(read.sent.find(r => r.method === "turn/start").params.effort, "high");
  const elevated = { ...project, mode: "full", allowElevated: true };
  const full = mock(content, elevated, { sandbox: { type: "dangerFullAccess" } });
  await full.run();
  assert.equal(full.sent.find(r => r.method === "thread/start").params.sandbox, "danger-full-access");
  for (const patch of [{ allowElevated: false }, { nodeId: "task" }, { threadId }, { workspacePath: undefined }]) {
    const refused = mock(content, { ...elevated, ...patch });
    await assert.rejects(refused.run());
    assert.deepEqual(refused.sent, []);
  }
  const wrong = mock(content, { ...project, mode: "read-only" });
  await assert.rejects(wrong.run());
  assert.equal(wrong.sent.some(r => r.method === "turn/start"), false);
});

test("Codex rejects invalid or unexpected thread IDs and sandbox changes before sending the prompt", async () => {
  for (const opened of [
    { thread: { id: randomUUID() } },
    { thread: { id: "x" } },
    { sandbox: { type: "dangerFullAccess" } },
    { model: "other" },
  ]) {
    const { run, sent } = mock(() => [], { threadId }, opened);
    await assert.rejects(run(), /无效|有效/);
    assert.ok(!sent.some((r) => r.method === "turn/start"));
  }
  for (const invalid of ["bad id", [threadId]]) {
    const { run, sent } = mock(() => [], { threadId: invalid });
    await assert.rejects(run());
    assert.equal(sent.length, 0);
  }
});

test("image generation extends chat idle time without exposing a private tool or changing visible IDs", async () => {
  const updates = [];
  const image = { type: "imageGeneration", id: "PRIVATE", result: "PRIVATE" };
  const item = { type: "commandExecution", id: "cmd" };
  const { run, events } = mock((reply) => [
    reply,
    notice("item/started", { item: image }),
    notice("item/completed", { item: image, turnId: randomUUID() }),
    notice("item/started", { item }),
    notice("item/completed", { item: { ...item, exitCode: 0 } }),
    notice("item/completed", { item: image }),
    delta("ok"),
    done(),
  ], { workspacePath: process.cwd(), onProgress: event => updates.push(event) });
  await run();
  assert.deepEqual(updates.map(e => e.tool.status), ["running", "returned"]);
  assert.equal(updates[0].toolCall, updates[1].toolCall);
  const visible = events.filter(e => e.tool).map(e => e.toolCall);
  assert.deepEqual(visible, [1, 1]);
  assert.notEqual(visible[0], updates[0].toolCall);
  assert.doesNotMatch(JSON.stringify([events, updates]), /PRIVATE/);
});

test("only live Codex deltas renew private progress without emitting content", async () => {
  const progress = [];
  const item = { id: "cmd", type: "commandExecution", command: "PRIVATE" };
  const { run, events } = mock((reply) => [
    reply,
    notice("item/reasoning/summaryTextDelta", { delta: "PRIVATE", threadId: randomUUID() }),
    notice("item/reasoning/textDelta", { delta: "PRIVATE" }),
    notice("item/started", { item }),
    notice("item/commandExecution/outputDelta", { itemId: item.id, delta: "PRIVATE", turnId: randomUUID() }),
    notice("item/commandExecution/outputDelta", { itemId: item.id, delta: "" }),
    notice("item/commandExecution/outputDelta", { itemId: item.id, delta: "PRIVATE" }),
    notice("item/completed", { item: { ...item, exitCode: 0 } }),
    delta("ok"),
    done(),
  ], { workspacePath: process.cwd(), onProgress: (...args) => progress.push(args) });
  assert.equal((await run()).text, "ok");
  assert.deepEqual(progress, [[], []]);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE/);
});

test("Codex handles a native reconnect notice without disclosing its cause or submitting another turn", async () => {
  const { run, events, sent } = mock((reply) => [
    reply,
    notice("error", { willRetry: true, error: { message: "PRIVATE" } }),
    delta("ok"),
    done(),
  ]);
  assert.equal((await run()).text, "ok");
  assert.ok(events.some((e) => e.kind === "activity" && e.retry && /重新连接/.test(e.text)));
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE/);
  assert.equal(sent.filter((r) => r.method === "turn/start").length, 1);
});

test("Codex never submits a turn twice after an error, a truncated stream, or inconsistent output", async () => {
  for (const frames of [
    [done()],
    [delta("part")],
    [delta("part"), done({ status: "failed", error: { message: "PRIVATE" } })],
    [delta("part"), done({ items: [message("different")] })],
    [notice("item/started", { item: { type: "commandExecution" } }), delta("text"), done()],
    [notice("error", { willRetry: false, error: { message: "PRIVATE" } })],
  ]) {
    const { run, sent } = mock((reply) => [reply, ...frames]);
    await assert.rejects(run(), (error) => !error.message.includes("PRIVATE"));
    assert.equal(sent.filter((r) => r.method === "turn/start").length, 1);
  }
});

test("Codex exposes only a classified RPC error and respects cancellation during streaming", async () => {
  const rpc = mock(({ id }) => [{ id, error: { message: "401 PRIVATE" } }]);
  await assert.rejects(
    rpc.run((value) => (value.startsWith("401") ? new Error("logged out") : undefined)),
    { message: "logged out" }
  );
  const controller = new AbortController();
  const { run, events } = mock(
    (reply) => [
      reply,
      delta("ok"),
      () => {
        controller.abort();
        return delta("late");
      },
      done(),
    ],
    { signal: controller.signal }
  );
  await assert.rejects(run(), { name: "AbortError" });
  assert.equal(events.at(-1).text, "ok");
});

test("Codex correlates pre-start denials only to the confirmed turn and omits request details", async () => {
  const denied = (id, params = {}) => ({
    id, ...notice("item/fileChange/requestApproval", { itemId: "PRIVATE-file", reason: "PRIVATE", ...params }),
  });
  const { run, events, sent } = mock((reply) => [
    denied("other", { turnId: randomUUID(), itemId: "other" }),
    denied(reply.id),
    reply,
    notice("item/started", { item: { type: "fileChange", id: "PRIVATE-file" } }),
    delta("ok"),
    done(),
  ], { workspacePath: process.cwd() });
  await run();
  assert.equal(sent.filter((m) => m.result?.decision === "decline").length, 2);
  assert.deepEqual(events.filter((e) => e.tool).map((e) => e.tool), [
    { kind: "edit", status: "denied", permission: "denied" },
  ]);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE/);
});

test("Codex replays final receipts on interruption and counts streamed bytes without duplicate output", async () => {
  const item = { id: "PRIVATE-1", type: "commandExecution", command: "git diff PRIVATE" };
  const { run, events } = mock((reply) => [
    reply,
    notice("item/started", { item }),
    notice("item/commandExecution/outputDelta", { itemId: item.id, delta: "PRIVATE" }),
    notice("item/commandExecution/outputDelta", { itemId: item.id, delta: "字" }),
    notice("item/commandExecution/outputDelta", { itemId: item.id, delta: "PRIVATE", turnId: randomUUID() }),
    notice("item/completed", { item: { ...item, status: "failed", exitCode: 1 } }),
    done({ status: "interrupted", items: [
      { ...item, status: "failed", durationMs: 32 },
      { id: "PRIVATE-2", type: "fileChange", status: "interrupted", changes: [{ path: "PRIVATE" }] },
      message("PRIVATE"),
    ] }),
  ], { workspacePath: process.cwd() });
  await assert.rejects(run());
  assert.deepEqual(events.filter((e) => e.tool).map((e) => e.toolCall), [1, 1, 1, 2]);
  assert.deepEqual(events.at(-2).tool, {
    kind: "execute", status: "failed", program: "git", operation: "git diff", exitCode: 1, outputBytes: 10, durationMs: 32,
  });
  assert.deepEqual(events.at(-1).tool, { kind: "edit", status: "cancelled", files: 1 });
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE/);
});
