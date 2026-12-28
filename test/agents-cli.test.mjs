import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execute } from "../dist/agents/native.js";
import { environment, findCommand, inspectCommand, providers } from "../dist/agents/discovery.js";

const uuid = "019b2500-d9c3-789a-a2ce-23022a2916c2";
const fixture = String.raw`
const assert = require("node:assert/strict");
const fs = require("node:fs");
const [provider, id, scenario, ...args] = process.argv.slice(2);
for (const key of ["OPENAI_API_KEY", "MY_MATE_JOB_REQUEST", "ADE_EXECUTABLE", "ADE_ARGUMENTS", "NODE_OPTIONS"])
  assert.equal(process.env[key], undefined);
assert.ok(!args.join(" ").includes("sensitive input"));
assert.ok(!args.includes("--last") && !args.includes("--continue"));
const out = data => process.stdout.write(JSON.stringify(data) + "\n");
console.error("private");
if (provider === "antigravity") {
  assert.ok(args.includes("acp") && args.includes("--sandbox") &&
    args.includes("--include-default-customizations=false") === !(scenario.startsWith("permission") && scenario !== "permission-no-project"));
  let request, denied = false, picked = false;
  const config = (currentValue) => ({configOptions: [
    {id:"engine", category:"model", type:"select", currentValue, options:[{group:"A", options:[{value:"model-1"}, {value:"model-2"}]}]}
  ]});
  const update = (kind, text, sessionId = id) => out({ method: "session/update", params: {
    sessionId, update: { sessionUpdate: kind, content: { type: "text", text } },
  } });
  require("node:readline").createInterface({input: process.stdin}).on("line", line => {
    const m = JSON.parse(line);
    if (m.method === "initialize") out({ id: m.id, result: { agentCapabilities: { loadSession: true } } });
    if (m.method === "session/new") out({ id: m.id, result: { sessionId: id, ...config("model-1") } });
    if (m.method === "session/load") {
      assert.equal(m.params.sessionId, id);
      update("agent_message_chunk", "private");
      out({ id: m.id, result: {
        configOptions:[{category:"model",id:"model",options:[{value:"family-only"}]}],
        models:{currentModelId:"model-1", availableModels:[{modelId:"model-2"}]}
      } });
    }
    if (m.method === "session/set_model") {
      assert.deepEqual(m.params, {sessionId:id, modelId:"model-2"});
      picked = true;
      out({ id: m.id, result: {} });
    }
    if (m.method === "session/set_config_option") {
      assert.deepEqual(m.params, {sessionId:id, configId:"engine", value:"model-2"});
      picked = true;
      out({id:m.id, result: config(scenario === "refused" ? "model-1" : "model-2")});
    }
    if (m.method === "session/prompt") {
      if (scenario.startsWith("select")) assert.ok(picked);
      request = m.id;
      assert.equal(m.params.sessionId, id);
      assert.ok(m.params.prompt[0].text.includes("sensitive input @file"));
      if (scenario.startsWith("permission")) {
        if(scenario==="permission-allow")
          out({method:"session/update",params:{sessionId:id,update:{
            sessionUpdate:"tool_call",toolCallId:"private-call",kind:"execute",title:"private",status:"pending"
          }}});
        out({id:100,method:"session/request_permission",params:{
          sessionId:scenario==="permission-foreign"?"stranger":id,
          toolCall:{kind:"execute",title:"Get-ChildItem -Force",toolCallId:"private-call"},
          options:[{kind:"allow_always",optionId:"all"},{kind:"allow_once",optionId:"once"},{kind:"reject_once",optionId:"reject"}]
        }});
        return;
      }
      out({ id: 100, method: "session/request_permission", params: {} });
      out({ id: 101, method: "fs/read_text_file", params: {} });
    }
    if (m.id === 100) {
      if (scenario.startsWith("permission")){
        assert.equal(m.result.outcome.outcome,"selected");
        assert.equal(m.result.outcome.optionId,scenario==="permission-allow"?"once":"reject");
        if(scenario==="permission-allow") {
          out({method:"session/update",params:{sessionId:id,update:{
            sessionUpdate:"tool_call_update",toolCallId:"private-call",rawOutput:"private",status:"completed"
          }}});
          update("agent_message_chunk","file.txt");
        }
        out({id:request,result:{stopReason:"end_turn"}});
        return;
      }
      assert.equal(m.result.outcome.outcome, "cancelled");
      denied = true;
    }
    if (m.id === 101) {
      assert.ok(denied);
      assert.equal(m.error.code, -32601);
      update("agent_thought_chunk", "private");
      update("agent_thought_chunk", "");
      if (scenario === "public-plan") {
        for (const sessionId of ["foreign",id,id]) out({method:"session/update",params:{sessionId,update:{
          sessionUpdate:"plan",entries:[{content:sessionId === id ? "Read docs" : "private",status:"in_progress", note:"private"},
            {content:"Check changes",status:"pending"},{content:"private",status:"unknown"}]
        }}});
      }
      update("agent_message_chunk", "private", "foreign");
      update("tool_call", "private");
      update("agent_message_chunk", "你好");
      out({method:"session/update",params:{sessionId:id, update:{sessionUpdate:"usage_update",used:48000,size:200000}}});
      const usage = scenario === "receipt" ? {inputTokens:32,outputTokens:9,totalTokens:41,cachedReadTokens:10} : undefined;
      if (scenario !== "hang") out({ id: request, result: { stopReason: "end_turn", usage } });
    }
  });
} else {
  const message = fs.readFileSync(0, "utf8");
  assert.ok(message.includes("sensitive input"));
  const resume = scenario === "resume" || scenario === "mismatch" || scenario === "select-resume";
  if (scenario.startsWith("select")) {
    assert.equal(args.filter(arg => arg === "--model").length, 1);
    assert.equal(args[args.indexOf("--model") + 1], "model-2");
  } else assert.ok(!args.includes("--model"));
  assert.equal(args.includes(id), resume);
  assert.equal(args.includes(provider === "codex" ? "resume" : "--resume"), resume);
  const usage = {input_tokens: 10, output_tokens: 4};
  if (scenario === "receipt") Object.assign(usage, {cache_read_input_tokens: 8, cache_creation_input_tokens: 3, cached:8, total_tokens:18});
  if (scenario === "missing") Object.assign(usage, {input_tokens: -1, output_tokens: "3"});
  if (provider === "codex") {
    assert.ok(args.includes(scenario==="workspace" ? "workspace-write" : "read-only") && args.includes("mcp_servers={}") && !args.includes("--ephemeral"));
    if(scenario==="workspace") {
      assert.ok(!args.includes("shell_tool"));
      assert.ok(args.includes('approval_policy="never"'));
      if(process.platform==='win32') assert.ok(args.includes('windows.sandbox="unelevated"'));
    }
    assert.equal(args.at(-1), "-");
    out({ type: "thread.started", thread_id: scenario === "mismatch" ? id.slice(0,-1) + "9" : id });
    if(scenario === "reconnect"){
      out({type:"item.completed",item:{type:"error",message:"Codex is ignoring an unrecognized configuration setting"}});
      out({type:"error", message:"Reconnecting... 2/5 (request timed out)"});
      usage.input_tokens = 61377;
    }
    if(scenario === "unsupported"){
      out({type:"turn.failed", error:{message:"The private model is not supported when using Codex with a ChatGPT account."}});
      return;
    }
    out({ type: "turn.started" });
    if (scenario === "tool") out({ type: "item.started", item: { type: "command_execution" } });
    if (scenario === "workspace") out({type:"item.completed",item:{type:"file_change",status:"completed"}});
    out({ type: "item.completed", item: { type: "reasoning", text: "private" } });
    if (scenario === "planning") out({type:"item.completed",item:{type:"agent_message",id:"progress",text:"checking"}});
    out({ type: "item.completed", item: { type: "agent_message", id: "1", text: "你好" } });
    if (scenario !== "truncated") out({ type: "turn.completed", usage });
  }
  if (provider === "claude") {
    assert.equal(args[args.indexOf("--setting-sources") + 1],"user");
    assert.ok(args.includes("--strict-mcp-config"));
    assert.equal(args[args.indexOf("--tools") + 1], ["workspace", "denial"].includes(scenario) ? "Read,Write,Edit,Glob,Grep" : "");
    if(scenario === "forbidden") {
      out({ type: "result", is_error: true, result: "private API Error: HTTP 403 unsupported region" });
      return;
    }
    out({ type: "system", subtype: "init", session_id: id, apiKeySource: "private" });
    if(scenario === "capped" || scenario === "continued") {
      assert.equal(process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS,undefined);
      assert.ok(!args.includes("--model"));
      assert.ok(!args.includes("--effort"));
      out({type:"assistant",message:{model:"deepseek-flash",content:[]}});
      const stopped = stop_reason => out({type:"stream_event",event:{type:"message_delta",delta:{stop_reason}}});
      stopped("max_tokens");
      if(scenario === "continued") stopped("end_turn");
    }
    if(scenario === "denial") {
      const denied = {tool_name:"Write",tool_use_id:"private-call",tool_input:{file_path:"private"}};
      out({type:"system",subtype:"api_retry",error:"private"});
      out({type:"system",subtype:"compact_boundary",metadata:"private"});
      out({type:"assistant",message:{content:[{type:"tool_use",name:"Write",id:"private-call",input:denied.tool_input}]}});
      out({type:"tool_progress",...denied,elapsed_time_seconds:1.5});
      out({type:"user",message:{content:[{type:"tool_result",tool_use_id:"private-call",is_error:true,content:"private"}]}});
      out({type:"result",is_error:true,result:"private",permission_denials:[denied,denied]});
      return;
    }
    if(scenario === "workspace" || scenario === "tool") {
      const call = {type:"tool_use",name:"Read",id:"private-call",input:{}};
      out({type:"stream_event",event:{type:"content_block_start",content_block:call}});
      out({type:"assistant",message:{content:[{...call,input:{file_path:"private"}}]}});
      out({type:"user",message:{content:[{type:"tool_result",tool_use_id:"private-call",content:"private"}]}});
    }
    out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "private" } } });
    out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: "" } } });
    out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "你" } } });
    out({ type: "result", session_id: id, result: "你好", usage, is_error: false });
    if(scenario === "claude-limit"){
      out({type:"rate_limit_event",rate_limit_info:{rateLimitType:"seven_day",status:"allowed"}});
      out({type:"rate_limit_event",rate_limit_info:{rateLimitType:"five_hour",utilization:0.38,resetsAt:2000000000,private:"secret"}});
    }
  }
  if (provider === "gemini") {
    assert.ok(!message.includes("@"));
    assert.match(fs.readFileSync(args[args.indexOf("--policy") + 1], "utf8"), /decision = "deny"/);
    assert.equal(args[args.indexOf("--approval-mode") + 1], scenario === "workspace" ? "auto_edit" : "plan");
    out({ type: "init", session_id: id });
    if(scenario === "workspace" || scenario === "tool") {
      out({type:"tool_use",tool_name:"read_file",tool_id:"private-call",parameters:{file_path:"private"}});
      out({type:"tool_result",tool_id:"private-call",output:"private",status:"error"});
    }
    if (scenario === "invalid-key") {
      out({type:"result",status:"error",error:{message:"API key not valid. Please pass a valid API key. private"}});
      return;
    }
    out({ type: "message", role: "user", content: "private" });
    out({ type: "message", role: "assistant", content: "你好" });
    out({ type: "result", status: "success", stats: { ...usage, tool_calls: 0 } });
  }
}
`;

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "ade test "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function runner(t, provider) {
  const root = setup(t),
    directory = join(root, "session");
  mkdirSync(directory);
  const script = join(root, "mock.cjs");
  writeFileSync(script, fixture);
  const events = [];
  const run = async (scenario, overrides = {}) => {
    events.length = 0;
    return execute(
      {
        provider,
        directory,
        threadId: scenario === "resume" ? uuid : null,
        prompt: "sensitive input @file",
        // Hang guard only: a cold Windows runner under full-suite load has taken over 20 s per mock run.
        signal: AbortSignal.timeout(90_000),
        onEvent: (e) => events.push(e),
        ...overrides,
      },
      { file: process.execPath, args: [script, provider, uuid, scenario] }
    );
  };
  return { events, run, directory };
}

test("Codex exec also separates the final agent message for structured callers", async t => {
  const {run}=runner(t,"codex");
  assert.equal((await run("planning",{responseFormat:"json"})).text,"你好");
  assert.equal((await run("planning")).text,"checking\n\n你好");
});

test("native CLI honors the caller's deadline without imposing a second five-minute cutoff", async (t) => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms) => ms === 300_000 ? AbortSignal.abort() : timeout(ms));
  const result = await runner(t, "codex").run("initial");
  assert.equal(result.text, "你好");
});

test("all CLI processes use a fixed directory, limited environment and exact resume ID", async (t) => {
  await Promise.all(
    providers.map(async (provider) => {
      const { events, run, directory } = runner(t, provider);
      for (const scenario of ["initial", "resume"]) {
        const progress = [];
        const result = await run(scenario, { onProgress: (...args) => progress.push(args) });
        assert.deepEqual(progress, provider === "gemini" ? [] : [[]]);
        assert.deepEqual(result, {
          threadId: uuid,
          text: "你好",
          inputTokens: provider === "antigravity" ? null : 10,
          outputTokens: provider === "antigravity" ? null : 4,
        });
        assert.deepEqual(events.filter((e) => e.kind === "thread"), [{ kind: "thread", text: uuid }]);
        assert.equal(
          events
            .filter((e) => e.kind === "text")
            .map((e) => e.text)
            .join(""),
          "你好"
        );
        assert.doesNotMatch(JSON.stringify(events), /private/);
      }
      if (provider === "gemini") {
        writeFileSync(join(directory, "text-only.toml"), "");
        await assert.rejects(run("resume"), /本机 Agent/);
      }
    })
  );
});

test("Claude may report quota after its result without implying zero for missing fields", async (t) => {
  const limits = [];
  const result = await runner(t, "claude").run("claude-limit", {
    onQuota: (windows) => limits.push(...windows),
  });
  assert.equal(result.text, "你好");
  assert.deepEqual(limits, [
    { label: "5 小时", usedPercent: 38, windowMinutes: 300, resetsAt: new Date(2000000000000).toISOString() },
  ]);
});

test("Claude leaves model and token defaults to the CLI, reports the reply model and distinguishes truncation from continuation", async t => {
  const {run} = runner(t,"claude");
  const models = [];
  await assert.rejects(run("capped",{nodeId:"r1-review",onModel:m=>models.push(m)}), /输出上限/);
  assert.deepEqual(models,["deepseek-flash"]);
  assert.equal((await run("continued",{nodeId:"r1-review"})).text,"你好");
});

test("Claude progress and final permission denials update a single call even on failed turns", async (t) => {
  const { run, events, directory } = runner(t, "claude");
  await assert.rejects(run("denial", { workspacePath: directory }), /Claude Code/);
  assert.ok(events.some((e) => e.text.includes("重试")));
  assert.ok(events.some((e) => e.text.includes("压缩会话")));
  const calls = events.filter((e) => e.tool);
  assert.deepEqual(calls.map((e) => e.tool.status), ["running", "running", "failed", "denied"]);
  assert.ok(calls.every((e) => e.toolCall === 1));
  assert.deepEqual(calls.at(-1).tool, {
    kind: "write", status: "denied", permission: "denied", fields: 1, durationMs: 1500, outputBytes: 7,
  });
  assert.doesNotMatch(JSON.stringify(events), /private/);
});

test("turn usage includes Claude cache buckets once and ignores unrelated context counters", async (t) => {
  await Promise.all(
    providers.map(async (provider) => {
      const { run } = runner(t, provider);
      const result = await run("receipt");
      assert.deepEqual(
        [result.inputTokens, result.outputTokens],
        {
          antigravity: [32, 9],
          claude: [21, 4],
          codex: [10, 4],
          gemini: [10, 4],
        }[provider]
      );
    })
  );
  const reply = await runner(t, "gemini").run("missing");
  assert.deepEqual(reply, { threadId: uuid, text: "你好", inputTokens: null, outputTokens: null });
});

test("selected model reaches each native CLI at launch and resume and ACP never silently substitutes", async (t) => {
  await Promise.all(
    providers.map(async (provider) => {
      const { run } = runner(t, provider);
      for (const scenario of ["select", "select-resume"]) {
        const turn = await run(scenario, { model: "model-2", threadId: scenario === "select" ? null : uuid });
        assert.equal(turn.text, "你好");
      }
      await assert.rejects(run("initial", { model: "--ignore" }), /本机 Agent/);
      if (provider === "antigravity") {
        await assert.rejects(run("unknown", { model: "model-3" }), /本机 Agent/);
        await assert.rejects(run("refused", { model: "model-2" }), /本机 Agent/);
      }
    })
  );
});

test("no tool events, incomplete receipts, mismatched threads or implicit retries", async (t) => {
  const { run } = runner(t, "codex");
  await assert.rejects(run("initial", { threadId: "--last" }), /本机 Agent/);
  await assert.rejects(run("initial", { signal: AbortSignal.abort() }), { name: "AbortError" });
  await Promise.all(
    ["tool", "mismatch", "truncated"].map((scenario) =>
      assert.rejects(run(scenario, { threadId: scenario === "mismatch" ? uuid : null }), /本机 Agent/)
    )
  );
});

test("Codex tolerates startup warnings, transient network errors and large cumulative usage; diagnostics omit private data", async (t) => {
  const { run } = runner(t, "codex");
  const result = await run("reconnect");
  assert.equal(result.inputTokens, 61377);
  assert.equal(result.text, "你好");
  await assert.rejects(run("unsupported"), (e) => /不支持/.test(e.message) && !e.message.includes("private"));
  await assert.rejects(
    runner(t, "claude").run("forbidden"),
    (e) => /403/.test(e.message) && !e.message.includes("private")
  );
});
test("workspace grants use sandboxed edits and invalid Gemini auth has a specific safe error", async (t) => {
  const { run, events, directory } = runner(t, "codex");
  await run("workspace", { workspacePath: directory });
  assert.ok(events.some((e) => e.kind === "activity" && e.text.includes("文件变更")));
  await assert.rejects(
    runner(t, "gemini").run("invalid-key"),
    (e) => /API Key 无效/.test(e.message) && !e.message.includes("private")
  );
});

test("Claude and Gemini only project tool summaries for a bound project", async (t) => {
  for (const provider of ["claude", "gemini"]) {
    const { run, events, directory } = runner(t, provider);
    await run("workspace", { workspacePath: directory });
    const calls = events.filter((event) => event.tool);
    assert.equal(calls[0].tool.status, "running");
    assert.ok(calls.every((event) => event.toolCall === 1));
    assert.deepEqual(calls.at(-1).tool, {
      kind: "read", status: provider === "claude" ? "completed" : "failed", fields: 1, outputBytes: 7,
    });
    assert.doesNotMatch(JSON.stringify(events), /private/);
    await assert.rejects(runner(t, provider).run("tool"), /本机 Agent/);
  }
});

test("ACP only grants one operation for the bound native thread with a real workspace", async (t) => {
  const { run, directory, events } = runner(t, "antigravity");
  let received = 0;
  const askPermission = async (info) => {
    assert.deepEqual(info, { kind: "execute", title: "Get-ChildItem -Force" });
    received++;
    return true;
  };
  assert.equal((await run("permission-allow", { workspacePath: directory, askPermission })).text, "file.txt");
  const calls = events.filter((event) => event.tool);
  assert.deepEqual(calls.map((event) => event.tool.status), ["pending", "running", "completed"]);
  assert.ok(calls.every((event) => event.toolCall === 1));
  assert.equal(calls.at(-1).tool.permission, "approved");
  assert.doesNotMatch(JSON.stringify(events), /private|Get-ChildItem/);
  await assert.rejects(
    run("permission-deny", { workspacePath: directory, askPermission: async () => false }),
    /未获授权/
  );
  assert.deepEqual(events.filter((event) => event.tool).map((e) => e.tool.status), ["pending", "denied"]);
  await assert.rejects(run("permission-foreign", { workspacePath: directory, askPermission }), /未获授权/);
  assert.ok(!events.some((event) => event.tool));
  await assert.rejects(run("permission-no-project", { askPermission }), /选择项目目录/);
  assert.equal(received, 1);
});
test("ACP public plans have distinct steps and never reflect private thoughts or other sessions", async t => {
  const { run, events } = runner(t,"antigravity");
  await run("public-plan");
  assert.deepEqual(events.filter(e => e.publicSummary), [
    {kind:"activity", publicSummary:"plan", text:"进行中 · Read docs\n待处理 · Check changes"},
  ]);
  assert.doesNotMatch(JSON.stringify(events), /private/);
});
test("cancelling a live ACP turn stops the child and rejects its partial answer", async (t) => {
  const { run } = runner(t, "antigravity");
  const controller = new AbortController();
  await assert.rejects(
    run("hang", {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]),
      onEvent: (e) => {
        if (e.kind === "text") {
          controller.abort();
          return new Promise(() => {});
        }
      },
    }),
    { name: "AbortError" }
  );
});

test("resolve native installations and Gemini's npm entry point without shims", (t) => {
  const root = setup(t),
    win = process.platform === "win32";
  for (const key of [
    "MY_MATE_CODEX_BIN",
    "MY_MATE_CLAUDE_CODE_EXECUTABLE",
    "MY_MATE_GEMINI_BIN",
    "MY_MATE_ANTIGRAVITY_BIN",
  ]) {
    const original = process.env[key];
    delete process.env[key];
    t.after(() => {
      if (original !== undefined) process.env[key] = original;
    });
  }
  for (const id of providers) {
    const name = id === "antigravity" ? "agy" : id;
    const file = join(root, name + (win ? ".exe" : ""));
    writeFileSync(join(root, name + ".cmd"), "exit 1");
    assert.equal(findCommand(id, [root]), undefined);
    writeFileSync(file, "mock", { mode: 0o700 });
    assert.deepEqual(findCommand(id, [root]), { file: realpathSync(file), args: [] });
    const env = environment(id, { file, args: [] });
    assert.equal(env.NODE_OPTIONS, undefined);
    assert.equal(env.OPENAI_API_KEY, undefined);
  }
  if (win) {
    const pkg = join(root, "npm/node_modules/@google/gemini-cli/bundle");
    mkdirSync(pkg, { recursive: true });
    const entry = join(pkg, "gemini.js");
    writeFileSync(entry, "mock");
    assert.deepEqual(findCommand("gemini", [join(root, "npm")]), {
      file: process.execPath,
      args: [realpathSync(entry)],
    });
  }
});
test("discovery uses only non-interactive status probes, exposing no command paths or diagnostics", async (t) => {
  const dir = setup(t),
    script = join(dir, "probe.cjs");
  writeFileSync(
    script,
    `
    const [name, ...args] = process.argv.slice(2);
    if (process.env.GEMINI_API_KEY || process.env.NODE_OPTIONS || process.env.OPENAI_API_KEY) process.exit(2);
    console.error("private diagnostic");
    if (name === "codex" && args.join(" ") === "login status") console.log("Logged in using ChatGPT");
    if (name === "claude" && args.join(" ") === "auth status") console.log(JSON.stringify({ loggedIn: false }));
    if (args[0] === "--version") console.log("0.1.0");
  `
  );
  const key = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "private";
  t.after(() => {
    if (key === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = key;
  });
  const roster = await Promise.all(
    providers.map((id) => inspectCommand(id, { file: process.execPath, args: [script, id] }))
  );
  assert.deepEqual(roster, [
    { id: "codex", available: true, status: "signed_in" },
    { id: "claude", available: false, status: "needs_sign_in" },
    { id: "gemini", available: true, status: "configured" },
    { id: "antigravity", available: true, status: "unverified" },
  ]);
  assert.deepEqual(await inspectCommand("codex"), { id: "codex", available: false, status: "not_installed" });
});
