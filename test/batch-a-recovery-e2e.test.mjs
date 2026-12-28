import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as settle, setTimeout as delay } from "node:timers/promises";
import { createCore } from "../dist/core.js";
import { AgentFailure } from "../dist/agents/native.js";
import { classifyError, routeEvidence } from "../dist/diagnostics.js";
import { claudeRoute } from "../dist/agents/claude-route.js";

globalThis.window ??= {};
const { diagnosticCard, routeSummary } = await import("../web/dag-tools.js");
const { teamCard, nodeThread } = await import("../web/team.js");

const agents = [{ provider: "codex" }, { provider: "antigravity" }, { provider: "claude" }];
const sha256 = (path) => existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : null;
const write = (folder, name, body) => writeFileSync(join(folder, name), body);
const read = (folder, name) => readFileSync(join(folder, name), "utf8");

async function waitFor(check, reason, timeoutMs = 20_000) {
  const limit = Date.now() + timeoutMs;
  while (!await check()) {
    if (Date.now() >= limit) assert.fail(reason);
    await delay(15);
  }
}

// Section 6 Kanban DAG:
// 01 规划 -> 审核 A -> { 02 页面, 03 样式, 04 数据 } -> 05 集成 -> 审核 B -> 06 独立验收
const kanbanProposal = {
  criteria: [
    { id: "c1", title: "index.html 展示本地示例看板" },
    { id: "c2", title: "styles.css 适配桌面与移动端布局" },
    { id: "c3", title: "data.json 提供完整本地示例数据" },
  ],
  nodes: [
    {
      id: "spec", name: "输出接口与文件分工方案", kind: "inspect",
      agent: "codex", depends_on: [], review_after: true,
      instruction: "输出看板接口与 index.html、styles.css、data.json 分工方案，等用户审核。",
    },
    {
      id: "page", name: "编写页面 index.html", kind: "write",
      agent: "antigravity", depends_on: ["spec"],
      instruction: "仅写入 index.html，引用 styles.css 和 data.json。",
    },
    {
      id: "style", name: "编写样式 styles.css", kind: "write",
      agent: "antigravity", depends_on: ["spec"],
      instruction: "仅写入 styles.css，提供桌面与移动端响应式布局。",
    },
    {
      id: "data", name: "编写数据 data.json", kind: "write",
      agent: "antigravity", depends_on: ["spec"],
      instruction: "仅写入 data.json，提供本地示例看板数据。",
    },
    {
      id: "integrate", name: "集成核对与预览说明", kind: "write",
      agent: "codex", depends_on: ["page", "style", "data"], review_after: true,
      instruction: "核对三份文件集成并输出预览说明，等用户再次审核。",
    },
  ],
};

const kanbanReviewPass = {
  summary: "三份产物与移动端布局核对通过。",
  checks: [
    { id: "c1", status: "passed", evidence: "已核对 index.html 结构与数据挂载点。" },
    { id: "c2", status: "passed", evidence: "已核对 styles.css 320px/411px 断点规则。" },
    { id: "c3", status: "passed", evidence: "已核对 data.json 看板列与任务字段。" },
  ],
};

function initGit(root, base) {
  const git = (...args) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "core.autocrlf=false",
    "-c", "core.hooksPath=" + join(base, "no-hooks"), "-c", "commit.gpgsign=false", ...args,
  ], {
    cwd: root, windowsHide: true, encoding: "utf8",
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(base, "empty-config"), GIT_TERMINAL_PROMPT: "0",
    },
  });
  git("init", "-q", "--template=");
  write(root, "README.md", "# Kanban Board\n");
  git("add", "--all");
  git("commit", "-qm", "init");
  return git;
}

function createHarness(t, { kind = "clean-git", parallelWrites = true } = {}) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-batch-a-")));
  const dataDir = join(base, "data");
  const repoRoot = join(base, "kanban");
  mkdirSync(repoRoot, { recursive: true });
  let projectRoot = repoRoot;
  if (kind === "clean-git" || kind === "dirty-git" || kind === "git-subdir") {
    initGit(repoRoot, base);
    if (kind === "dirty-git") write(repoRoot, "README.md", "# Kanban Board (local edit)\n");
    if (kind === "git-subdir") {
      projectRoot = join(repoRoot, "sub");
      mkdirSync(projectRoot, { recursive: true });
      write(projectRoot, "note.txt", "subdir\n");
    }
  } else if (kind === "plain-profile") {
    write(repoRoot, "README.md", "# Plain Kanban\n");
    mkdirSync(join(repoRoot, "preview-browser-temp", "edge", "Default"), { recursive: true });
    write(join(repoRoot, "preview-browser-temp", "edge", "Default"), "Cookies", "synthetic-placeholder");
  }

  const calls = [];
  let core;
  let workspaceId;
  let sessionId;

  const makeRun = (tag) => (turn) => {
    const { promise, resolve, reject } = Promise.withResolvers();
    const native = turn.threadId || randomUUID();
    const entry = {
      ...turn,
      boot: tag,
      native,
      startedAt: Date.now(),
      finishedAt: null,
      finish(value, tokens = { input: 10, output: 20 }) {
        entry.finishedAt = Date.now();
        resolve({
          threadId: native,
          text: typeof value === "string" ? value : JSON.stringify(value),
          inputTokens: tokens.input,
          outputTokens: tokens.output,
        });
      },
      failWith(err) {
        entry.finishedAt = Date.now();
        reject(err);
      },
    };
    turn.onEvent({ kind: "thread", text: native });
    calls.push(entry);
    return promise;
  };

  let bootIndex = 0;
  async function boot() {
    core?.stop();
    const tag = ++bootIndex;
    core = createCore(
      dataDir,
      makeRun(tag),
      async () => agents.map(a => ({ id: a.provider, available: true })),
      async () => ({ models: [], source: "none" })
    );
    await core.scan();
    if (!workspaceId) workspaceId = core.workspaces.add(projectRoot).id;
    return core;
  }

  t.after(async () => {
    core?.stop();
    for (const c of calls) {
      try { c.finish("cleanup"); } catch { /* ignore */ }
    }
    await waitFor(() => calls.every(c => !c.isolated || !existsSync(c.workspacePath)), "temp cleanup", 10_000).catch(() => {});
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  const get = async () => (await core.dispatch("session.get", { id: sessionId })).session;
  const cmd = async (operation, fields = {}, reqId = randomUUID(), rev) => (await core.dispatch("session.command", {
    request_id: reqId,
    id: sessionId,
    action: "team",
    operation,
    revision: rev ?? (await get()).revision,
    ...fields,
  })).session;
  const phase = async (target) => {
    await waitFor(async () => (await get()).team.phase === target, "expected phase " + target);
    return get();
  };
  const callAt = async (n) => {
    await waitFor(() => calls.length >= n, "missing call #" + n);
    return calls[n - 1];
  };
  const startKanban = async (extra = {}) => {
    await boot();
    const created = await core.dispatch("session.create", {
      request_id: randomUUID(),
      provider: "codex",
      workspace_id: workspaceId,
      prompt: "制作本地示例数据项目看板",
      team: {
        orchestration: "dag",
        agents,
        writer: agents[1],
        reviewer: agents[2],
        auto: false,
        parallelWrites,
        isolate: !parallelWrites,
        reviewPolicy: "key",
        independentReview: true,
        parallelism: 3,
        budget: { calls: 20, tokens: 50_000 },
        ...extra,
      },
    });
    sessionId = created.session.session_id;
    return created.session;
  };

  return { base, dataDir, projectRoot, calls, boot, get, cmd, phase, callAt, startKanban, getCore: () => core, getId: () => sessionId };
}

test("P0-01 Section 6 Kanban DAG: Review A -> concurrent 02/03/04 -> Review B selective rework -> blocked review reassign -> accept", async (t) => {
  const h = createHarness(t, { kind: "clean-git" });
  await h.startKanban();

  // Planner emits Section 6 DAG
  (await h.callAt(1)).finish(kanbanProposal);
  await h.phase("planned");
  await h.cmd("dispatch");

  // 01 spec runs first; no write calls before Review A!
  const specCall = await h.callAt(2);
  assert.equal(specCall.provider, "codex");
  specCall.finish("分工方案：index.html、styles.css、data.json。");
  const atReviewA = await h.phase("awaiting_review");
  assert.equal(h.calls.length, 2, "no implementation call may launch before Review A");

  // Approve Review A -> 02, 03, 04 launch concurrently
  const specStep = atReviewA.team.steps.find(s => s.id.endsWith("-spec"));
  await h.cmd("approve_step", { node_id: specStep.id });
  await waitFor(() => h.calls.length === 5, "three concurrent antigravity writers must launch");
  const batch = h.calls.slice(2, 5);
  assert.deepEqual(batch.map(c => c.provider), ["antigravity", "antigravity", "antigravity"]);
  assert.equal(new Set(batch.map(c => c.workspacePath)).size, 3, "each writer gets its own isolated worktree");

  // Hold all 3 open briefly to verify true time overlap: max(start) < min(end)
  await delay(30);
  const pageCall = batch.find(c => c.nodeId.endsWith("-page"));
  const styleCall = batch.find(c => c.nodeId.endsWith("-style"));
  const dataCall = batch.find(c => c.nodeId.endsWith("-data"));
  write(pageCall.workspacePath, "index.html", "<!doctype html><html><link rel='stylesheet' href='styles.css'><body>Kanban</body></html>");
  write(styleCall.workspacePath, "styles.css", "body { font-family: sans-serif; }");
  write(dataCall.workspacePath, "data.json", JSON.stringify({ columns: ["Todo", "Doing", "Done"] }));

  pageCall.finish("已交付 index.html");
  styleCall.finish("已交付 styles.css");
  dataCall.finish("已交付 data.json");

  const maxStart = Math.max(...batch.map(c => c.startedAt));
  const minEnd = Math.min(...batch.map(c => c.finishedAt));
  assert.ok(maxStart < minEnd, `expected true overlap max(start)=${maxStart} < min(end)=${minEnd}`);

  // 05 integrate runs after merge -> Review B
  const integrateCall = await h.callAt(6);
  assert.equal(integrateCall.provider, "codex");
  assert.equal(read(h.projectRoot, "index.html").includes("Kanban"), true);
  assert.equal(read(h.projectRoot, "styles.css").includes("sans-serif"), true);
  assert.equal(read(h.projectRoot, "data.json").includes("Todo"), true);
  integrateCall.finish("集成完成，可预览 index.html。");

  const atReviewB = await h.phase("awaiting_review");
  const integrateStep = atReviewB.team.steps.find(s => s.id.endsWith("-integrate"));
  assert.equal(atReviewB.team.reviewId, integrateStep.id);

  // Approve Review B -> 06 independent read-only review (Claude)
  await h.cmd("approve_step", { node_id: integrateStep.id });
  const reviewCall = await h.callAt(7);
  assert.equal(reviewCall.provider, "claude");
  assert.equal(reviewCall.mode, "plan");
  // Simulate review blocked -> reassign reviewer to Codex -> pass
  reviewCall.finish({
    summary: "移动端断点待补充证据。",
    checks: [
      { id: "c1", status: "passed", evidence: "index.html OK" },
      { id: "c2", status: "blocked", evidence: "需补充 320px 样式" },
      { id: "c3", status: "passed", evidence: "data.json OK" },
    ],
  });
  const needsFix = await h.phase("needs_fix");
  const styleStep = needsFix.team.steps.find(s => s.id.endsWith("-style"));
  const pageStepBefore = needsFix.team.steps.find(s => s.id.endsWith("-page"));
  const dataStepBefore = needsFix.team.steps.find(s => s.id.endsWith("-data"));

  // Selective rework: route c2 to style node only; 02 & 04 receipts preserved!
  await h.cmd("resolve_check", {
    criterion_id: "c2",
    node_id: styleStep.id,
    prompt: "补充 320px/411px 移动端样式",
    reviewer: { provider: "codex" },
  });
  const styleRework = await h.callAt(8);
  assert.equal(styleRework.nodeId, styleStep.id);
  write(styleRework.workspacePath, "styles.css", "body { font-family: sans-serif; } @media (max-width: 411px) { body { padding: 8px; } }");
  styleRework.finish("已调整移动端 styles.css");

  const integrateRework = await h.callAt(9);
  assert.equal(integrateRework.nodeId, integrateStep.id);
  integrateRework.finish("重新集成完成");
  await h.phase("awaiting_review");
  await h.cmd("approve_step", { node_id: integrateStep.id });

  const recheckCall = await h.callAt(10);
  assert.equal(recheckCall.provider, "codex");
  recheckCall.finish(kanbanReviewPass);

  const ready = await h.phase("ready");
  // 02 and 04 were NOT re-run (still 1 attempt each)
  assert.equal(ready.team.steps.find(s => s.id === pageStepBefore.id).attempts.length, 1);
  assert.equal(ready.team.steps.find(s => s.id === dataStepBefore.id).attempts.length, 1);
  assert.equal(ready.team.steps.find(s => s.id === styleStep.id).attempts.length, 2);

  const accepted = await h.cmd("accept");
  assert.equal(accepted.team.phase, "accepted");
  assert.ok(accepted.team.spent.calls === 10);
});

test("P0-02 Crash & Restart #1: interrupt while awaiting Review A + duplicate request_id + stale revision rejection", async (t) => {
  const h = createHarness(t, { kind: "clean-git" });
  await h.startKanban();
  (await h.callAt(1)).finish(kanbanProposal);
  await h.phase("planned");
  await h.cmd("dispatch");
  (await h.callAt(2)).finish("方案文档已完成。");
  const before = await h.phase("awaiting_review");
  const hashBefore = sha256(join(h.projectRoot, "README.md"));
  const specStep = before.team.steps.find(s => s.id.endsWith("-spec"));

  // Restart host with same dataDir
  await h.boot();
  const after = await h.get();
  assert.equal(after.team.phase, "awaiting_review");
  assert.equal(after.team.reviewId, specStep.id);
  assert.equal(h.calls.length, 2, "restart must not trigger any new model call");
  assert.equal(sha256(join(h.projectRoot, "README.md")), hashBefore);
  assert.deepEqual(after.team.spent, before.team.spent);

  // Stale revision click rejected
  await assert.rejects(
    h.cmd("approve_step", { node_id: specStep.id }, randomUUID(), after.revision - 1),
    { status: 409 }
  );

  // Duplicate request_id is idempotent and does not trigger second execution
  const reqId = randomUUID();
  const approved1 = await h.cmd("approve_step", { node_id: specStep.id }, reqId, after.revision);
  await waitFor(() => h.calls.length === 5, "3 concurrent writers after approval");
  const approved2 = await h.cmd("approve_step", { node_id: specStep.id }, reqId, after.revision);
  const fromPhone = await h.getCore().dispatch("session.receipt", {id:h.getId(),request_id:reqId},
    {clientId:"mobile:second",maxAccessLevel:"read"});
  assert.deepEqual(fromPhone,{accepted:true,session_id:h.getId()});
  const state = await h.getCore().dispatch("session.status",{id:h.getId()},{clientId:"mobile:second"});
  assert.equal(state.session.session_id,h.getId());
  assert.equal(state.session.status,"running");
  assert.equal("events" in state.session,false);
  assert.equal(approved2.team.steps.find(s => s.id === specStep.id).attempts.at(-1).decision.action, "approve_step");
  assert.equal(h.calls.length, 5, "duplicate approve_step must not dispatch a second round");
  assert.ok(approved1.revision >= after.revision);
});

test("P0-02 Crash & Restart #2: interrupt mid-concurrent isolated writes (one received, two active, unmerged)", async (t) => {
  const h = createHarness(t, { kind: "clean-git" });
  await h.startKanban();
  (await h.callAt(1)).finish(kanbanProposal);
  await h.phase("planned");
  await h.cmd("dispatch");
  (await h.callAt(2)).finish("方案已通过");
  const atA = await h.phase("awaiting_review");
  const specStep = atA.team.steps.find(s => s.id.endsWith("-spec"));
  await h.cmd("approve_step", { node_id: specStep.id });
  await waitFor(() => h.calls.length === 5, "3 isolated writers active");

  const pageCall = h.calls.slice(2, 5).find(c => c.nodeId.endsWith("-page"));
  write(pageCall.workspacePath, "index.html", "<h1>Page v1</h1>");
  pageCall.finish("page finished before host crash");

  // Wait until page's checkpoint is saved as "received" (awaitingMerge) while style/data still run
  await waitFor(async () => {
    const s = (await h.get()).team.steps.find(x => x.id === pageCall.nodeId);
    return s.awaitingMerge === true && s.attempts.at(-1)?.checkpoint?.stage === "received";
  }, "page checkpoint should be received");

  const readmeBefore = sha256(join(h.projectRoot, "README.md"));
  const spentBeforeCrash = (await h.get()).team.spent.calls;
  assert.equal(existsSync(join(h.projectRoot, "index.html")), false, "unmerged copy must not touch real project");

  // Crash and reboot host with same dataDir
  await h.boot();
  const recovered = await h.get();
  assert.equal(recovered.team.phase, "paused");
  assert.equal(existsSync(join(h.projectRoot, "index.html")), false, "real project still untouched after crash");
  assert.equal(sha256(join(h.projectRoot, "README.md")), readmeBefore);

  const recSpec = recovered.team.steps.find(s => s.id === specStep.id);
  const recPage = recovered.team.steps.find(s => s.id === pageCall.nodeId);
  const recStyle = recovered.team.steps.find(s => s.id.endsWith("-style"));
  assert.equal(recSpec.status, "completed");
  assert.equal(recPage.status, "interrupted");
  assert.equal(recPage.recovery?.state, "received");
  assert.equal(recStyle.status, "interrupted");
  assert.equal(recStyle.recovery?.state, "dispatched");
  assert.equal(recovered.team.spent.calls, spentBeforeCrash, "budget calls preserved across crash");

  // Resume: 01 spec is NOT replayed; only 02/03/04 run
  const countBeforeResume = h.calls.length;
  await h.cmd("resume");
  await waitFor(() => h.calls.length === countBeforeResume + 3, "only the 3 interrupted writers run on resume");
  const resumedCalls = h.calls.slice(countBeforeResume);
  assert.ok(resumedCalls.every(c => c.nodeId !== specStep.id), "completed spec must never replay");
});

test("P0-02 Crash & Restart #3: files already merged to disk before client ack -> restart preserves completed nodes with zero replay", async (t) => {
  const h = createHarness(t, { kind: "clean-git" });
  await h.startKanban();
  (await h.callAt(1)).finish(kanbanProposal);
  await h.phase("planned");
  await h.cmd("dispatch");
  (await h.callAt(2)).finish("方案完成");
  const atA = await h.phase("awaiting_review");
  await h.cmd("approve_step", { node_id: atA.team.steps.find(s => s.id.endsWith("-spec")).id });
  await waitFor(() => h.calls.length === 5, "3 writers launched");

  const [c1, c2, c3] = h.calls.slice(2, 5);
  write(c1.workspacePath, "index.html", "<html>Merged!</html>");
  write(c2.workspacePath, "styles.css", "body{margin:0}");
  write(c3.workspacePath, "data.json", '{"ok":true}');
  c1.finish("index.html done");
  c2.finish("styles.css done");
  c3.finish("data.json done");

  // Wait until atomic onPublished checkpoint commits completed+merged to disk and 05 integrate launches
  await waitFor(async () => {
    const s = await h.get();
    return ["page", "style", "data"].every(k =>
      s.team.steps.find(n => n.id.endsWith("-" + k))?.status === "completed"
    );
  }, "all 3 isolated writers committed to disk right after publish");
  const integrateStarted = await h.callAt(6);
  assert.equal(integrateStarted.nodeId.endsWith("-integrate"), true);

  const hashes = {
    html: sha256(join(h.projectRoot, "index.html")),
    css: sha256(join(h.projectRoot, "styles.css")),
    json: sha256(join(h.projectRoot, "data.json")),
  };
  assert.ok(hashes.html && hashes.css && hashes.json);

  // Simulate sudden host restart right after merge (client never got confirmation, 05 integrate interrupted)
  await h.boot();
  const after = await h.get();
  assert.equal(after.team.phase, "paused");
  for (const key of ["page", "style", "data"]) {
    const step = after.team.steps.find(n => n.id.endsWith("-" + key));
    assert.equal(step.status, "completed", `${key} must stay completed after restart`);
    assert.equal(step.attempts.length, 1, `${key} must not have extra attempt`);
    assert.equal(step.attempts[0].checkpoint.previous_stage, "merged");
  }
  // File hashes match exactly (no double merge or corruption)
  assert.equal(sha256(join(h.projectRoot, "index.html")), hashes.html);
  assert.equal(sha256(join(h.projectRoot, "styles.css")), hashes.css);
  assert.equal(sha256(join(h.projectRoot, "data.json")), hashes.json);

  // 05 integrate ran in an isolated Git worktree and was interrupted before publish -> safely "dispatched"
  const integrateStep = after.team.steps.find(n => n.id.endsWith("-integrate"));
  assert.equal(integrateStep.status, "interrupted");
  assert.equal(integrateStep.isolated, true);
  assert.equal(integrateStep.recovery?.state, "dispatched");

  const callsBefore = h.calls.length;
  await h.cmd("resume");
  const nextCall = await h.callAt(callsBefore + 1);
  assert.equal(nextCall.nodeId, integrateStep.id, "resume goes directly to 05 integrate without replaying 02/03/04");
});

test("P0-02 Uncertain recovery: blocks unconfirmed resume, supports confirm_recovery retry and keep_completed", async (t) => {
  const h = createHarness(t, { kind: "clean-git", parallelWrites: false });
  await h.startKanban({ parallelWrites: false, isolate: false, reviewPolicy: "auto" });
  (await h.callAt(1)).finish({
    criteria: [{ id: "c1", title: "写入 app.txt" }],
    nodes: [{ id: "write1", name: "写入文件", kind: "write", agent: "codex", depends_on: [], instruction: "写 app.txt" }],
  });
  await h.phase("planned");
  await h.cmd("dispatch");
  const writerCall = await h.callAt(2);
  write(h.projectRoot, "app.txt", "already-written-before-crash");
  writerCall.onEvent({ kind: "text", text: "正在写入..." });
  await settle();

  // Crash mid-write
  await h.boot();
  const paused = await h.get();
  const step = paused.team.steps.find(s => s.id.endsWith("-write1"));
  assert.equal(step.recovery?.state, "uncertain");
  assert.equal(step.recovery?.confirmed, false);
  assert.equal(step.attempts.at(-1).checkpoint.uncertain, true);

  // Resume without confirmation must be rejected with 409
  await assert.rejects(h.cmd("resume"), { status: 409 });

  // Confirm keep_completed (idempotent) -> skips re-running writer and moves straight to review on resume!
  const reqId = randomUUID();
  const confirmed = await h.cmd("confirm_recovery", { node_id: step.id, resolution: "keep_completed", summary: "已核对 app.txt 完整" }, reqId, paused.revision);
  const confirmedDup = await h.cmd("confirm_recovery", { node_id: step.id, resolution: "keep_completed", summary: "已核对 app.txt 完整" }, reqId, paused.revision);
  assert.equal(confirmedDup.revision, confirmed.revision);

  const callsBefore = h.calls.length;
  await h.cmd("resume");
  const reviewCall = await h.callAt(callsBefore + 1);
  assert.equal(reviewCall.provider, "claude", "goes straight to independent review without re-running write1");
  assert.equal(read(h.projectRoot, "app.txt"), "already-written-before-crash");
});

test("P0-01 Workspace matrix: dirty-git, git-subdir serial fallback, plain-profile exclusion", async (t) => {
  for (const kind of ["dirty-git", "git-subdir", "plain-profile"]) {
    const h = createHarness(t, { kind });
    await h.startKanban({ reviewPolicy: "auto" });
    (await h.callAt(1)).finish({
      criteria: [{ id: "c1", title: "生成两份文件" }],
      nodes: [
        { id: "a", name: "写 a.txt", kind: "write", agent: "antigravity", depends_on: [], instruction: "写 a.txt" },
        { id: "b", name: "写 b.txt", kind: "write", agent: "antigravity", depends_on: [], instruction: "写 b.txt" },
      ],
    });
    await h.phase("planned");
    await h.cmd("dispatch");
    if (kind === "git-subdir") {
      const first = await h.callAt(2);
      assert.equal(first.workspacePath, h.projectRoot, "git-subdir falls back safely to serial in project dir");
      write(first.workspacePath, "a.txt", "a");
      first.finish("a ok");
      const second = await h.callAt(3);
      write(second.workspacePath, "b.txt", "b");
      second.finish("b ok");
      const after = await h.get();
      const stepA = after.team.steps.find(s => s.id.endsWith("-a"));
      assert.equal(stepA.serialFallback, true);
      assert.match(stepA.serialReason, /子目录/);
    } else {
      await waitFor(() => h.calls.length === 3, `${kind} launches 2 isolated writers in parallel`);
      const [cA, cB] = h.calls.slice(1, 3);
      assert.equal(cA.isolated, true);
      assert.equal(cB.isolated, true);
      write(cA.workspacePath, "a.txt", "a");
      write(cB.workspacePath, "b.txt", "b");
      cA.finish("a ok");
      cB.finish("b ok");
      const reviewCall = await h.callAt(4);
      assert.equal(reviewCall.provider, "claude");
      assert.equal(read(h.projectRoot, "a.txt"), "a");
      assert.equal(read(h.projectRoot, "b.txt"), "b");
      if (kind === "plain-profile") {
        const stepA = (await h.get()).team.steps.find(s => s.id.endsWith("-a"));
        assert.equal(stepA.excludedFolders, 1, "synthetic preview-browser-temp excluded");
      }
      if (kind === "dirty-git") {
        assert.equal(read(h.projectRoot, "README.md"), "# Kanban Board (local edit)\n");
      }
    }
  }
});

test("P0-10 Unified diagnostics: covers fault categories, Claude alias/CLI/proxy distinction, affected nodes, and dual UI rendering", async (t) => {
  const tmpClaude = mkdtempSync(join(tmpdir(), "ade-claude-route-"));
  t.after(() => rmSync(tmpClaude, { recursive: true, force: true }));
  writeFileSync(join(tmpClaude, "settings.json"), JSON.stringify({
    env: {
      ANTHROPIC_BASE_URL: "https://proxy.example.internal/v1",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-4-6",
      ANTHROPIC_MODEL: "sonnet",
    },
  }));
  const proxyRoute = claudeRoute(tmpClaude)();
  assert.equal(proxyRoute.gateway, true);
  assert.equal(proxyRoute.selectedAlias, "sonnet");
  assert.equal(proxyRoute.selected, "claude-sonnet-4-6");

  const evProxy = routeEvidence("claude", "sonnet", "claude-sonnet-4-6", proxyRoute);
  assert.equal(evProxy.alias, "sonnet");
  assert.equal(evProxy.requested, "claude-sonnet-4-6");
  assert.equal(evProxy.cli_reported, "claude-sonnet-4-6");
  assert.equal(evProxy.gateway_configured, true);
  assert.equal(evProxy.actual_backend, "proxy_unknown");
  assert.match(routeSummary(evProxy), /别名 · sonnet/);
  assert.match(routeSummary(evProxy), /代理转发（实际后端未知）/);

  const evUnknown = routeEvidence("claude", undefined, undefined, undefined);
  assert.equal(evUnknown.actual_backend, "unknown");
  const evVerified = routeEvidence("claude", "claude-sonnet-4-6", "claude-sonnet-4-6", { choices: [], version: "v1", gateway: false });
  assert.equal(evVerified.actual_backend, "verified");

  const cases = [
    ["auth", new AgentFailure("Claude Code · 登录已失效", "auth"), {}],
    ["quota", new AgentFailure("Codex · 服务限流或额度不足", "quota"), {}],
    ["model_route", new AgentFailure("Claude Code · 当前登录方式不支持所选模型", "model_route"), {}],
    ["idle_timeout", new Error("timeout"), { isTimeout: true }],
    ["permission", Object.assign(new Error("项目权限已变化"), { status: 403 }), {}],
    ["connection", new AgentFailure("Codex · 无法连接模型服务", "connection"), {}],
    ["isolation", new Error("无法建立隔离副本"), { isIsolation: true }],
    ["merge_conflict", new Error("并行任务的改动冲突"), { isConflict: true }],
    ["budget", undefined, { isBudget: "calls" }],
    ["validation", new SyntaxError("bad json"), { isStructured: true }],
  ];
  for (const [expected, err, opts] of cases) {
    const diag = classifyError(err, {
      provider: "claude",
      stage: "execute",
      requestedModel: "sonnet",
      reportedModel: "claude-sonnet-4-6",
      claudeRoute: proxyRoute,
      affectedNodes: ["r1-task-page", "r1-task-integrate"],
      summary: err?.message || "已达到模型调用次数上限",
      ...opts,
    });
    assert.equal(diag.category, expected, `category mismatch for ${expected}`);
    assert.ok(diag.next_action.length > 0);
    assert.deepEqual(diag.affected_nodes, ["r1-task-page", "r1-task-integrate"]);
  }

  // Real failure injection through createCore -> verify diagnostic persisted & rendered in desktop/mobile shared UI
  const h = createHarness(t, { kind: "clean-git" });
  await h.startKanban();
  (await h.callAt(1)).failWith(new AgentFailure("Codex · 登录已失效或未配置。请先在本机 CLI 登录并重新检测。", "auth"));
  const blocked = await h.phase("blocked");
  assert.equal(blocked.team.diagnostic.category, "auth");
  assert.equal(blocked.team.diagnostic.stage, "plan");
  assert.equal(blocked.team.diagnostic.retryable, false);

  // Desktop & Mobile share web/team.js & web/dag-tools.js
  const cardHtml = teamCard(blocked.team);
  const diagHtml = diagnosticCard(blocked.team, blocked.team.diagnostic);
  const planStep = blocked.team.steps[0];
  const threadHtml = nodeThread(blocked.team, planStep);
  assert.match(cardHtml, /登录认证/);
  assert.match(diagHtml, /建议操作/);
  assert.match(threadHtml, /登录认证/);
});
