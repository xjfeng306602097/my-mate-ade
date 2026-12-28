import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCore } from "../dist/core.js";
import { AgentFailure, execute } from "../dist/agents/native.js";
import { codexStream } from "../dist/agents/codex-stream.js";

const desktopAccess = { kind: "desktop" };

async function waitFor(predicate, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function initGitRepo(root) {
  const git = (...args) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return execFileSync("git", [
          "-c", "user.name=ADE Test", "-c", "user.email=ade@example.com",
          "-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", ...args,
        ], { cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
      } catch (err) {
        if (attempt >= 4 || !/Permission denied|index\.lock/i.test(String(err?.stderr || err?.message || ""))) throw err;
        rmSync(join(root, ".git", "index.lock"), { force: true });
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60 * (attempt + 1));
      }
    }
  };
  git("init", "-q", "--template=");
  git("config", "user.name", "ADE Test");
  git("config", "user.email", "ade@example.com");
  writeFileSync(join(root, "README.md"), "# Seed\n");
  git("add", "README.md");
  git("commit", "-qm", "init");
}

test("Bottleneck #1: Non-conflict isolated batch failure preserves parallelWrites/isolate and includes worker prompt hint", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-bn1-")));
  const root = join(base, "proj");
  const data = join(base, "data");
  mkdirSync(root, { recursive: true });
  initGitRepo(root);

  const workerPrompts = [];
  const core = createCore(
    data,
    async (turn) => {
      const native = turn.threadId || randomUUID();
      turn.onEvent({ kind: "thread", text: native });
      if (turn.responseFormat === "json") {
        return {
          threadId: native,
          text: JSON.stringify({
            criteria: [{ id: "c1", title: "生成两个文件" }],
            nodes: [
              { id: "n1", name: "写文件 A", kind: "write", agent: "antigravity", depends_on: [], write_scope: ["a.txt"], instruction: "写 a.txt" },
              { id: "n2", name: "写文件 B", kind: "write", agent: "antigravity", depends_on: [], write_scope: ["b.txt"], instruction: "写 b.txt" },
            ],
          }),
          inputTokens: 5,
          outputTokens: 5,
        };
      }
      workerPrompts.push(turn.prompt);
      if (turn.prompt.includes("写 b.txt")) {
        throw new AgentFailure("Antigravity 的项目操作未获授权或授权已过期。请重新发送并确认具体操作。", "permission");
      }
      writeFileSync(join(turn.workspacePath, "a.txt"), "ok");
      return { threadId: native, text: "已写入 [a.txt](a.txt)", inputTokens: 5, outputTokens: 5 };
    },
    async () => [{ id: "codex", available: true }, { id: "antigravity", available: true }],
    async () => ({ models: [], source: "none" })
  );
  t.after(() => {
    core.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });
  await core.scan();
  const ws = core.workspaces.add(root).id;
  const created = await core.dispatch(
    "session.create",
    {
      request_id: randomUUID(),
      provider: "codex",
      workspace_id: ws,
      prompt: "并行写两个文件",
      team: {
        orchestration: "dag",
        agents: [{ provider: "codex" }, { provider: "antigravity" }],
        writer: { provider: "antigravity" },
        reviewer: { provider: "codex" },
        parallelWrites: true,
        auto: false,
        reviewPolicy: "auto",
      },
    },
    desktopAccess
  );
  const id = created.session.session_id;
  await waitFor(async () => (await core.dispatch("session.get", { id }, desktopAccess)).session.team.phase === "planned", "planned");
  const planned = (await core.dispatch("session.get", { id }, desktopAccess)).session;
  await core.dispatch(
    "session.command",
    { id, action: "team", operation: "dispatch", revision: planned.revision, request_id: randomUUID() },
    desktopAccess
  );
  const blocked = await waitFor(async () => {
    const s = (await core.dispatch("session.get", { id }, desktopAccess)).session;
    return s.team.phase === "blocked" ? s : null;
  }, "blocked");

  assert.equal(blocked.team.parallelWrites, true, "permission failure must preserve parallelWrites");
  assert.match(blocked.team.error || "", /授权|权限/, "block error surfaces permission root cause");
  assert.ok(
    workerPrompts.some((p) => p.includes("独立临时副本") && p.includes("禁止输出临时目录绝对路径")),
    "isolated workers receive built-in tool / relative-path guidance"
  );
});

test("Bottleneck #2: Isolated worker separates work_duration_ms from merge wait and timeline renders wait time", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-bn2-")));
  const root = join(base, "proj");
  const data = join(base, "data");
  mkdirSync(root, { recursive: true });
  initGitRepo(root);

  const core = createCore(
    data,
    async (turn) => {
      const native = turn.threadId || randomUUID();
      turn.onEvent({ kind: "thread", text: native });
      if (turn.responseFormat === "json") {
        if (turn.prompt.includes("你是独立验收者")) {
          return {
            threadId: native,
            text: JSON.stringify({ summary: "ok", checks: [{ id: "c1", status: "passed", evidence: "ok" }] }),
            inputTokens: 5,
            outputTokens: 5,
          };
        }
        return {
          threadId: native,
          text: JSON.stringify({
            criteria: [{ id: "c1", title: "并行完成" }],
            nodes: [
              { id: "fast", name: "快节点", kind: "write", agent: "antigravity", depends_on: [], write_scope: ["fast.txt"], instruction: "写 fast.txt" },
              { id: "slow", name: "慢节点", kind: "write", agent: "antigravity", depends_on: [], write_scope: ["slow.txt"], instruction: "写 slow.txt" },
            ],
          }),
          inputTokens: 5,
          outputTokens: 5,
        };
      }
      if (turn.prompt.includes("写 fast.txt")) {
        await new Promise((r) => setTimeout(r, 30));
        writeFileSync(join(turn.workspacePath, "fast.txt"), "fast");
        return { threadId: native, text: "已写 [fast.txt](fast.txt)", inputTokens: 5, outputTokens: 5 };
      }
      if (turn.prompt.includes("写 slow.txt")) {
        await new Promise((r) => setTimeout(r, 260));
        writeFileSync(join(turn.workspacePath, "slow.txt"), "slow");
        return { threadId: native, text: "已写 [slow.txt](slow.txt)", inputTokens: 5, outputTokens: 5 };
      }
      return {
        threadId: native,
        text: JSON.stringify({ summary: "ok", criteria: [{ id: "c1", status: "passed", detail: "ok" }] }),
        inputTokens: 5,
        outputTokens: 5,
      };
    },
    async () => [{ id: "codex", available: true }, { id: "antigravity", available: true }],
    async () => ({ models: [], source: "none" })
  );
  t.after(() => {
    core.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });
  await core.scan();
  const ws = core.workspaces.add(root).id;
  const created = await core.dispatch(
    "session.create",
    {
      request_id: randomUUID(),
      provider: "codex",
      workspace_id: ws,
      prompt: "并行计时",
      team: {
        orchestration: "dag",
        agents: [{ provider: "codex" }, { provider: "antigravity" }],
        writer: { provider: "antigravity" },
        reviewer: { provider: "codex" },
        parallelWrites: true,
        auto: false,
        reviewPolicy: "auto",
        independentReview: true,
      },
    },
    desktopAccess
  );
  const id = created.session.session_id;
  await waitFor(async () => (await core.dispatch("session.get", { id }, desktopAccess)).session.team.phase === "planned", "planned");
  const planned = (await core.dispatch("session.get", { id }, desktopAccess)).session;
  await core.dispatch(
    "session.command",
    { id, action: "team", operation: "dispatch", revision: planned.revision, request_id: randomUUID() },
    desktopAccess
  );
  const done = await waitFor(async () => {
    const s = (await core.dispatch("session.get", { id }, desktopAccess)).session;
    return ["ready", "accepted", "needs_fix"].includes(s.team.phase) ? s : null;
  }, "done");

  const fastStep = done.team.steps.find((s) => s.title === "快节点");
  const fastAttempt = fastStep.attempts[0];
  assert.ok(typeof fastAttempt.work_finished_at === "string" && fastAttempt.work_finished_at.length > 0);
  assert.ok(typeof fastAttempt.work_duration_ms === "number");
  assert.ok(
    fastAttempt.work_duration_ms < fastAttempt.duration_ms,
    `expected work_duration_ms (${fastAttempt.work_duration_ms}) < total duration_ms (${fastAttempt.duration_ms})`
  );

  // Verify web timeline rendering displays work duration + merge wait separately
  globalThis.window ??= { location: { href: "http://127.0.0.1/" } };
  const { timeline } = await import("../web/dag-tools.js");
  const html = timeline({
    round: 1,
    steps: [
      {
        id: "r1-fast",
        round: 1,
        title: "快节点",
        kind: "write",
        provider: "antigravity",
        status: "completed",
        isolated: true,
        attempts: [{
          attempt: 1,
          status: "completed",
          started_at: "2026-12-14T08:00:00.000Z",
          finished_at: "2026-12-14T08:03:42.000Z",
          work_duration_ms: 43_000,
          duration_ms: 222_000,
          usage: { input: 100, output: 20 },
        }],
      },
    ],
    phase: "ready",
  });
  assert.match(html, /43s \+ 等合并 2m 59s/);
});

test("Bottleneck #3: Artifacts deduplicate ./ paths and filter shell/temp-worktree noise without weakening 403 boundary", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-bn3-")));
  const root = join(base, "proj");
  const data = join(base, "data");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "index.html"), "<html><body>Hi</body></html>");
  writeFileSync(join(root, "data.json"), "{\"ok\":true}");
  writeFileSync(join(root, "credentials.txt"), "API_KEY=secret");
  writeFileSync(join(base, "outside.txt"), "SECRET");

  const core = createCore(
    data,
    async (turn) => {
      const native = turn.threadId || randomUUID();
      turn.onEvent({ kind: "thread", text: native });
      if (turn.responseFormat === "json") {
        return {
          threadId: native,
          text: JSON.stringify({
            criteria: [{ id: "c1", title: "交付" }],
            nodes: [{ id: "b1", name: "生成", kind: "write", agent: "codex", depends_on: [], review_after: true, instruction: "生成" }],
          }),
          inputTokens: 5,
          outputTokens: 5,
        };
      }
      return {
        threadId: native,
        text: [
          "产物：[./index.html](./index.html) 和 [index.html](index.html)，数据 [./data.json](./data.json) 与 [data.json](data.json)。",
          "命令示例：`Get-Content README.md`。",
          "临时路径：`C:/Users/tester/AppData/Local/Temp/ade-isolated-xyz123/index.html`。",
          "未保存：[missing.md](missing.md)，受限：[credentials.txt](credentials.txt)，越界：[../outside.txt](../outside.txt)。",
        ].join("\n"),
        inputTokens: 5,
        outputTokens: 5,
      };
    },
    async () => [{ id: "codex", available: true }, { id: "claude", available: true }],
    async () => ({ models: [], source: "none" })
  );
  t.after(() => {
    core.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });
  await core.scan();
  const ws = core.workspaces.add(root).id;
  const created = await core.dispatch(
    "session.create",
    {
      request_id: randomUUID(),
      provider: "codex",
      workspace_id: ws,
      prompt: "测试产物去重",
      team: {
        orchestration: "dag",
        agents: [{ provider: "codex" }, { provider: "claude" }],
        writer: { provider: "codex" },
        reviewer: { provider: "claude" },
        auto: false,
        reviewPolicy: "key",
      },
    },
    desktopAccess
  );
  const id = created.session.session_id;
  await waitFor(async () => (await core.dispatch("session.get", { id }, desktopAccess)).session.team.phase === "planned", "planned");
  const planned = (await core.dispatch("session.get", { id }, desktopAccess)).session;
  await core.dispatch("session.command", { id, action: "team", operation: "dispatch", revision: planned.revision, request_id: randomUUID() }, desktopAccess);
  const atReview = await waitFor(async () => {
    const s = (await core.dispatch("session.get", { id }, desktopAccess)).session;
    return s.team.phase === "awaiting_review" ? s : null;
  }, "awaiting_review");

  const listed = await core.dispatch("artifact.list", { id }, desktopAccess);
  const indexItems = listed.items.filter((i) => i.name === "index.html");
  const dataItems = listed.items.filter((i) => i.name === "data.json");
  assert.equal(indexItems.length, 1, "index.html and ./index.html deduplicate into 1 entry");
  assert.equal(indexItems[0].path, "index.html");
  assert.equal(dataItems.length, 1, "data.json and ./data.json deduplicate into 1 entry");
  assert.equal(dataItems[0].path, "data.json");

  const unresolvedPaths = (listed.unresolved ?? []).map((u) => u.path);
  assert.ok(unresolvedPaths.includes("missing.md"), "genuine unsaved citation is kept");
  assert.ok(unresolvedPaths.includes("credentials.txt"), "genuine unauthorized citation is kept");
  assert.equal(listed.unresolved.find((u) => u.path === "credentials.txt")?.status, "unauthorized");
  assert.equal(unresolvedPaths.some((p) => p.includes("Get-Content")), false, "shell command noise is filtered");
  assert.equal(unresolvedPaths.some((p) => p.includes("ade-isolated-")), false, "temp isolated worktree path noise is filtered");

  await assert.rejects(
    core.dispatch("artifact.preview", { id, team_step: atReview.team.reviewId, path: "credentials.txt" }, desktopAccess),
    { status: 403 }
  );
  await assert.rejects(
    core.dispatch("artifact.preview", { id, team_step: atReview.team.reviewId, path: "../outside.txt" }, desktopAccess),
    { status: 403 }
  );
});

test("Bottleneck #4: Codex app-server and Antigravity ACP invoke onModel with confirmed model IDs", async (t) => {
  // Part A: codexStream default model resolved from model/list
  const threadId = randomUUID();
  const turnId = randomUUID();
  const queue = [];
  const reportedCodex = [];
  const cli = {
    output: {
      async next() {
        if (!queue.length) return { done: true };
        return { done: false, value: queue.shift() };
      },
    },
    input: {
      write(line) {
        const { method, id, params } = JSON.parse(line);
        const reply = (result) => queue.push({ id, result });
        if (method === "initialize") reply({});
        else if (method === "config/read") reply({ config: { mcp_servers: {} } });
        else if (method === "model/list") reply({ data: [{ model: "gpt-6.3-codex", isDefault: true }] });
        else if (method === "thread/start")
          reply({ thread: { id: threadId }, model: params.model, sandbox: { type: "readOnly", networkAccess: false } });
        else if (method === "turn/start") {
          queue.push({ id, result: { turn: { id: turnId, status: "inProgress" } } });
          queue.push({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: "m1", delta: "OK" } });
          queue.push({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: "m1", text: "OK" } } });
          queue.push({ method: "turn/completed", params: { threadId, turnId, turn: { id: turnId, status: "completed" } } });
        }
      },
    },
  };
  await codexStream(
    cli,
    {
      directory: process.cwd(),
      provider: "codex",
      threadId: null,
      signal: new AbortController().signal,
      prompt: "hi",
      onModel: (m) => reportedCodex.push(m),
      onEvent: () => {},
    },
    () => undefined
  );
  assert.deepEqual(reportedCodex, ["gpt-6.3-codex"]);

  // Part B: Antigravity ACP reports confirmed currentModelId / set_model ID
  const dir = mkdtempSync(join(tmpdir(), "ade-bn4-acp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const stubPath = join(dir, "mock-acp.cjs");
  writeFileSync(
    stubPath,
    String.raw`
const send = f => console.log(JSON.stringify(f));
const sessionId = "acp-model-thread";
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const m = JSON.parse(line), reply = result => send({ id: m.id, result });
  if (m.method === "initialize") return reply({ agentCapabilities: { loadSession: true } });
  if (m.method === "session/new") return reply({
    sessionId,
    configOptions: [
      { id: "model", category: "model", currentValue: "gemini-3-flash", options: [{ value: "gemini-3-flash" }] },
      { id: "mode", category: "mode", currentValue: "default", options: [{ value: "default" }] },
    ],
    models: { currentModelId: "gemini-3-flash-high", availableModels: [{ modelId: "gemini-3-flash-high" }, { modelId: "gemini-3-pro-high" }] },
  });
  if (m.method === "session/set_model") return reply({});
  if (m.method === "session/set_config_option") return reply({
    configOptions: [{ id: m.params.configId, category: m.params.configId, currentValue: m.params.value, options: [{ value: m.params.value }] }],
  });
  if (m.method === "session/prompt") {
    send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } } } });
    return reply({ stopReason: "end_turn" });
  }
});
`
  );
  const reportedDefault = [];
  await execute(
    {
      provider: "antigravity",
      mode: "default",
      directory: dir,
      workspacePath: dir,
      workspaceId: "w",
      threadId: null,
      prompt: "hi",
      signal: new AbortController().signal,
      onModel: (m) => reportedDefault.push(m),
      onEvent: () => {},
    },
    { file: process.execPath, args: [stubPath] },
    "app-server"
  );
  assert.deepEqual(reportedDefault, ["gemini-3-flash-high"]);

  const reportedSwitched = [];
  await execute(
    {
      provider: "antigravity",
      mode: "default",
      model: "gemini-3-pro-high",
      directory: dir,
      workspacePath: dir,
      workspaceId: "w",
      threadId: null,
      prompt: "hi",
      signal: new AbortController().signal,
      onModel: (m) => reportedSwitched.push(m),
      onEvent: () => {},
    },
    { file: process.execPath, args: [stubPath] },
    "app-server"
  );
  assert.deepEqual(reportedSwitched, ["gemini-3-pro-high"]);
});

test("Bottleneck #5: record_preview_check persists desktop preview evidence and injects it into independent reviewer prompt", async (t) => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-bn5-")));
  const root = join(base, "proj");
  const data = join(base, "data");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "index.html"), "<html><body>Demo</body></html>");

  let reviewerPrompt = "";
  const core = createCore(
    data,
    async (turn) => {
      const native = turn.threadId || randomUUID();
      turn.onEvent({ kind: "thread", text: native });
      if (turn.responseFormat === "json") {
        if (turn.provider === "claude") {
          reviewerPrompt = turn.prompt;
          return {
            threadId: native,
            text: JSON.stringify({
              summary: "已结合桌面预览验收通过",
              checks: [{ id: "c1", status: "passed", evidence: "桌面预览验证无横向溢出" }],
            }),
            inputTokens: 5,
            outputTokens: 5,
          };
        }
        return {
          threadId: native,
          text: JSON.stringify({
            criteria: [{ id: "c1", title: "响应式无横向溢出" }],
            nodes: [{ id: "build", name: "页面开发", kind: "write", agent: "codex", depends_on: [], review_after: true, instruction: "开发页面" }],
          }),
          inputTokens: 5,
          outputTokens: 5,
        };
      }
      return { threadId: native, text: "已完成 [index.html](index.html)", inputTokens: 5, outputTokens: 5 };
    },
    async () => [{ id: "codex", available: true }, { id: "claude", available: true }],
    async () => ({ models: [], source: "none" })
  );
  t.after(() => {
    core.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });
  await core.scan();
  const ws = core.workspaces.add(root).id;
  const created = await core.dispatch(
    "session.create",
    {
      request_id: randomUUID(),
      provider: "codex",
      workspace_id: ws,
      prompt: "页面开发并验收",
      team: {
        orchestration: "dag",
        agents: [{ provider: "codex" }, { provider: "claude" }],
        writer: { provider: "codex" },
        reviewer: { provider: "claude" },
        auto: false,
        reviewPolicy: "key",
        independentReview: true,
      },
    },
    desktopAccess
  );
  const id = created.session.session_id;
  await waitFor(async () => (await core.dispatch("session.get", { id }, desktopAccess)).session.team.phase === "planned", "planned");
  const planned = (await core.dispatch("session.get", { id }, desktopAccess)).session;
  await core.dispatch("session.command", { id, action: "team", operation: "dispatch", revision: planned.revision, request_id: randomUUID() }, desktopAccess);
  const atReview = await waitFor(async () => {
    const s = (await core.dispatch("session.get", { id }, desktopAccess)).session;
    return s.team.phase === "awaiting_review" ? s : null;
  }, "awaiting_review");

  // Record a desktop preview check before approving the gate
  const recorded = await core.dispatch(
    "session.command",
    {
      id,
      action: "team",
      operation: "record_preview_check",
      node_id: atReview.team.reviewId,
      passed: true,
      viewport: "1280x800, 390x844",
      url: "http://127.0.0.1:4173/index.html",
      summary: "桌面与移动端渲染正常，无横向溢出与控制台报错",
      revision: atReview.revision,
      request_id: randomUUID(),
    },
    desktopAccess
  );
  assert.equal(recorded.session.team.preview_checks.length, 1);
  assert.equal(recorded.session.team.preview_checks[0].passed, true);

  // Approve review gate -> independent reviewer runs and receives preview_checks in its prompt!
  await core.dispatch(
    "session.command",
    {
      id,
      action: "team",
      operation: "approve_step",
      node_id: atReview.team.reviewId,
      revision: recorded.session.revision,
      request_id: randomUUID(),
    },
    desktopAccess
  );
  const final = await waitFor(async () => {
    const s = (await core.dispatch("session.get", { id }, desktopAccess)).session;
    return s.team.phase === "ready" ? s : null;
  }, "ready");

  assert.equal(final.team.criteria[0].status, "passed");
  assert.ok(reviewerPrompt.includes("preview_checks"), "reviewer prompt includes preview_checks field");
  assert.ok(reviewerPrompt.includes("桌面与移动端渲染正常，无横向溢出与控制台报错"), "reviewer prompt receives preview check summary");
});
