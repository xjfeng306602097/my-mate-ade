import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

globalThis.window = { mate: {} };
const { Sessions } = await import("../dist/agents/index.js");
const { runTeamTest } = await import("../dist/dag/team-test.js");
const { teamCard, teamHandoffs, teamPreviews, nodeThread } = await import("../web/team.js");
const { message } = await import("../web/views.js");
const { sessionQuery } = await import("../web/history.js");

function makeDir(prefix, t) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

async function waitFor(fn, label, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await wait(20);
  }
  assert.fail("Timed out waiting for: " + label);
}

test("Sessions caches running DAG previews across reconnects, updates stream_cursor, redacts secrets, and never persists preview to disk", async (t) => {
  const dir = makeDir("ade-dag-stream-cache-", t);
  const packets = [];
  const gates = new Map();
  const plan = {
    criteria: [{ id: "c1", title: "完成后端接口" }],
    nodes: [
      { id: "be", name: "后端开发", kind: "write", agent: "codex", instruction: "写接口", depends_on: [] },
    ],
  };
  const sessions = new Sessions(
    dir,
    async (turn) => {
      if (turn.nodeId.endsWith("-plan")) {
        return { text: JSON.stringify(plan), threadId: "t-plan", inputTokens: 5, outputTokens: 5 };
      }
      const gate = Promise.withResolvers();
      gates.set(turn.nodeId, { turn, gate });
      turn.signal.addEventListener("abort", () => gate.reject(new Error("aborted")), { once: true });
      return gate.promise;
    },
    (event) => packets.push(event),
    () => "demo"
  );
  t.after(() => sessions.stop());

  const created = sessions.create({
    request_id: "dag-cache-1",
    workspace_id: "ws_1",
    project: "demo",
    provider: "codex",
    prompt: "实现接口",
    team: {
      orchestration: "dag",
      auto: false,
      isolate: false,
      independentReview: false,
      writer: { provider: "codex" },
      agents: [{ provider: "codex" }],
    },
  }).session;
  const id = created.session_id;

  const planned = await waitFor(() => {
    const s = sessions.get(id).session;
    return s.team?.phase === "planned" ? s : null;
  }, "planned phase");

  sessions.teamCommand(id, {
    request_id: "dag-cache-dispatch",
    revision: planned.revision,
    operation: "dispatch",
    nodes: planned.team.steps
      .filter((s) => s.kind === "write" || s.kind === "inspect")
      .map((s) => ({
        id: s.id,
        name: s.title,
        kind: s.kind,
        provider: s.provider,
        instruction: s.instruction,
        depends_on: [],
      })),
  });

  const worker = await waitFor(() => gates.get("r1-task-be"), "worker be running");
  const initialPage = sessions.get(id, sessionQuery(id, sessions.get(id).session)).session;
  assert.match(initialPage.stream_cursor, /^[a-f0-9]{64}$/);
  assert.deepEqual(sessions.get(id, sessionQuery(id, initialPage)), { unchanged: true });

  // Emit first chunk with a secret token
  worker.turn.onEvent({ kind: "text", text: "### 进度更新\n已连接 token sk-secret1234567890" });
  const liveSnap = await waitFor(() => {
    const res = sessions.get(id, sessionQuery(id, initialPage));
    return "session" in res && res.session.team.steps.find((s) => s.id === "r1-task-be")?.preview ? res.session : null;
  }, "cached preview on session.get");

  const beStep = liveSnap.team.steps.find((s) => s.id === "r1-task-be");
  assert.match(beStep.preview, /### 进度更新/);
  assert.match(beStep.preview, /\[已隐藏\]/);
  assert.doesNotMatch(beStep.preview, /sk-secret1234567890/);
  assert.notEqual(liveSnap.stream_cursor, initialPage.stream_cursor);
  assert.deepEqual(sessions.get(id, sessionQuery(id, liveSnap)), { unchanged: true });

  // Emit trailing chunk rapidly (within throttle window) and confirm trailing flush fires!
  worker.turn.onEvent({ kind: "text", text: "\n- 新增路由 `/api/v1/items`" });
  const liveSnap2 = await waitFor(() => {
    const s = sessions.get(id).session;
    const p = s.team.steps.find((x) => x.id === "r1-task-be")?.preview || "";
    return p.includes("/api/v1/items") ? s : null;
  }, "trailing chunk flushed");
  assert.match(liveSnap2.team.steps.find((x) => x.id === "r1-task-be").preview, /\/api\/v1\/items/);

  // Disk record must never persist transient preview
  const disk = readFileSync(join(dir, "sessions", id + ".json"), "utf8");
  assert.equal(disk.includes("新增路由"), false);

  // Complete worker -> preview is cleared
  worker.gate.resolve({ text: "### 最终完成\n接口已就绪", threadId: "t-be", inputTokens: 8, outputTokens: 12 });
  const done = await waitFor(() => {
    const s = sessions.get(id).session;
    return s.team.phase === "accepted" ? s : null;
  }, "accepted phase");
  assert.equal(done.team.steps.find((x) => x.id === "r1-task-be").preview, undefined);
  assert.ok(packets.some((p) => p.step_id === "r1-task-be" && p.preview.includes("### 进度更新")));
});

test("Independent review and project test stages stream human-readable progress without leaking raw JSON", async (t) => {
  const dir = makeDir("ade-dag-review-test-stream-", t);
  const packets = [];
  const gates = new Map();
  const plan = {
    criteria: [
      { id: "auth", title: "鉴权逻辑正确" },
      { id: "ui", title: "界面渲染正常" },
    ],
    nodes: [
      { id: "impl", name: "实现功能", kind: "write", agent: "codex", instruction: "写代码", depends_on: [] },
    ],
  };

  let testOnOutput;
  const testGate = Promise.withResolvers();
  const sessions = new Sessions(
    dir,
    async (turn) => {
      if (turn.nodeId.endsWith("-plan")) {
        return { text: JSON.stringify(plan), threadId: "t-plan", inputTokens: 3, outputTokens: 3 };
      }
      if (turn.nodeId === "r1-task-impl") {
        return { text: "实现完成", threadId: "t-impl", inputTokens: 3, outputTokens: 3 };
      }
      const gate = Promise.withResolvers();
      gates.set(turn.nodeId, { turn, gate });
      turn.signal.addEventListener("abort", () => gate.reject(new Error("aborted")), { once: true });
      return gate.promise;
    },
    (event) => packets.push(event),
    () => "demo"
  );
  t.after(() => sessions.stop());

  const created = sessions.create(
    {
      request_id: "dag-rt-1",
      workspace_id: "ws_1",
      project: "demo",
      provider: "codex",
      prompt: "实现并验收",
      team: {
        orchestration: "dag",
        auto: false,
        isolate: false,
        test: true,
        independentReview: true,
        writer: { provider: "codex" },
        reviewer: { provider: "claude" },
        agents: [{ provider: "codex" }, { provider: "claude" }],
      },
    },
    false,
    undefined,
    async (signal, _cand, _idx, _before, onOutput) => {
      testOnOutput = onOutput;
      onOutput?.("正在运行 npm test …");
      signal.addEventListener("abort", () => testGate.reject(new Error("aborted")), { once: true });
      return testGate.promise;
    }
  ).session;
  const id = created.session_id;

  const planned = await waitFor(() => {
    const s = sessions.get(id).session;
    return s.team?.phase === "planned" ? s : null;
  }, "planned");

  sessions.teamCommand(
    id,
    {
      request_id: "dag-rt-dispatch",
      revision: planned.revision,
      operation: "dispatch",
      nodes: planned.team.steps
        .filter((s) => s.kind === "write")
        .map((s) => ({
          id: s.id,
          name: s.title,
          kind: s.kind,
          provider: s.provider,
          instruction: s.instruction,
          depends_on: [],
        })),
    },
    async (signal, _cand, _idx, _before, onOutput) => {
      testOnOutput = onOutput;
      onOutput?.("正在运行 npm test …");
      signal.addEventListener("abort", () => testGate.reject(new Error("aborted")), { once: true });
      return testGate.promise;
    }
  );

  // Test stage streams live output
  await waitFor(() => testOnOutput, "test stage started");
  testOnOutput("ok 1 - auth works\nok 2 - ui renders");
  const testingSnap = await waitFor(() => {
    const s = sessions.get(id).session;
    const ts = s.team.steps.find((x) => x.kind === "test");
    return ts?.preview?.includes("ok 2 - ui renders") ? s : null;
  }, "live test output cached");
  assert.equal(testingSnap.team.phase, "testing");
  assert.match(testingSnap.team.steps.find((x) => x.kind === "test").preview, /ok 1 - auth works/);

  testGate.resolve({ passed: true, output: "2 tests passed", runner: "npm" });

  // Review stage streams live readable check progress
  const rev = await waitFor(() => gates.get("r1-review"), "review stage started");
  rev.turn.onEvent({ kind: "activity", text: "", toolCall: 1, tool: { kind: "read", status: "running" } });
  const revToolSnap = await waitFor(() => {
    const s = sessions.get(id).session;
    const p = s.team.steps.find((x) => x.id === "r1-review")?.preview || "";
    return p.includes("已调用 1 次工具") ? s : null;
  }, "review tool preview");
  assert.equal(revToolSnap.team.phase, "reviewing");

  rev.turn.onEvent({
    kind: "text",
    text: '{"checks":[{"id":"auth","status":"passed","evidence":"鉴权通过 token sk-leak1234567890"},{"id":"ui","status":"failed","evidence":"按钮对齐有偏差"}]',
  });
  const revChecksSnap = await waitFor(() => {
    const s = sessions.get(id).session;
    const p = s.team.steps.find((x) => x.id === "r1-review")?.preview || "";
    return p.includes("鉴权逻辑正确") && p.includes("界面渲染正常") ? s : null;
  }, "review structured progress");
  const revPreview = revChecksSnap.team.steps.find((x) => x.id === "r1-review").preview;
  assert.match(revPreview, /已核对 2\/2 项/);
  assert.match(revPreview, /✓ 通过 鉴权逻辑正确/);
  assert.match(revPreview, /✕ 未通过 界面渲染正常/);
  assert.doesNotMatch(revPreview, /"checks"|\{"id"|sk-leak1234567890/);

  rev.gate.resolve({
    text: JSON.stringify({
      summary: "1 项通过，1 项需修正",
      checks: [
        { id: "auth", status: "passed", evidence: "鉴权通过" },
        { id: "ui", status: "failed", evidence: "按钮对齐有偏差" },
      ],
    }),
    threadId: "t-rev",
    inputTokens: 5,
    outputTokens: 5,
  });
  await waitFor(() => {
    const s = sessions.get(id).session;
    return s.team.phase === "needs_fix" ? s : null;
  }, "needs_fix after review");
  assert.ok(packets.some((p) => p.step_id === "r1-review" && p.preview.includes("✓ 通过 鉴权逻辑正确")));
});

test("runTeamTest streams redacted and relativized stdout/stderr live via onOutput", async (t) => {
  const proj = makeDir("ade-live-test-runner-", t);
  writeFileSync(
    join(proj, "package.json"),
    JSON.stringify({
      name: "live-test-demo",
      scripts: {
        test: "node run-test.mjs",
      },
    })
  );
  writeFileSync(
    join(proj, "run-test.mjs"),
    [
      'console.log("STEP 1 dir=" + process.cwd());',
      'console.log("API_KEY=supersecretvalue123");',
      'setTimeout(() => { console.log("STEP 2 ok 1"); }, 260);',
    ].join("\n")
  );
  const chunks = [];
  const res = await runTeamTest(proj, new AbortController().signal, "npm", (txt) => chunks.push(txt));
  assert.equal(res.passed, true);
  assert.ok(chunks.length >= 1, "expected live test output chunks");
  const joined = chunks.join("\n");
  assert.match(joined, /STEP 1/);
  assert.doesNotMatch(joined, /supersecretvalue123/);
  assert.equal(joined.includes(proj), false, "absolute project directory must be relativized in live preview");
});

test("Frontend DAG UI renders multi-line Markdown streams, live tools, test/review streams, inline outcomes and open final report", () => {
  const runningTeam = {
    orchestration: "dag",
    phase: "implementing",
    round: 1,
    goal: "并行改造",
    lead: { provider: "codex" },
    writer: { provider: "codex" },
    reviewer: { provider: "claude" },
    criteria: [{ id: "c1", title: "验收条件", status: "pending", evidence: "" }],
    steps: [
      { id: "r1-plan", kind: "plan", title: "规划", provider: "codex", round: 1, status: "completed", summary: "ok", depends_on: [], attempts: [] },
      {
        id: "r1-task-a",
        kind: "write",
        title: "流式改造",
        provider: "codex",
        round: 1,
        status: "running",
        summary: "",
        preview: "## 实时输出\n- **第一步** 完成 <script>bad()</script>",
        depends_on: [],
        attempts: [
          {
            attempt: 1,
            provider: "codex",
            status: "running",
            started_at: new Date().toISOString(),
            tools: [
              { sequence: 1, kind: "activity", text: "读取文件", tool: { kind: "read", status: "completed" } },
              { sequence: 2, kind: "activity", text: "编辑文件", tool: { kind: "edit", status: "running" } },
            ],
          },
        ],
      },
      {
        id: "r1-task-b",
        kind: "inspect",
        title: "前置调研",
        provider: "claude",
        round: 1,
        status: "completed",
        summary: "### 调研结论\n已完成链路分析",
        depends_on: [],
        attempts: [{ attempt: 1, provider: "claude", status: "completed", started_at: new Date().toISOString(), tools: [] }],
      },
    ],
  };

  // teamPreviews hydrates from server-cached preview and accepts test/review stages too
  const previews = teamPreviews();
  previews.sync({ id: "ade_s1", revision: 5, team: runningTeam });
  assert.match(previews.get("r1-task-a"), /## 实时输出/);

  const card = teamCard(runningTeam, "", true, false, false, true);
  assert.match(card, /class="tm-task-live"/);
  assert.match(card, /class="tm-live-tools" data-active="true"/);
  assert.match(card, /编辑文件 · 共 2 次工具/);
  assert.match(card, /data-live-step="r1-task-a" data-stream-kind="write"/);
  assert.match(card, /<h2>实时输出<\/h2>/);
  assert.match(card, /<strong>第一步<\/strong>/);
  assert.doesNotMatch(card, /<script>bad/);
  assert.doesNotMatch(card, /tm-short/);
  // Completed sibling task has inline expandable result preview
  assert.match(card, /class="tm-step-result" data-card-section="step-r1-task-b"/);
  assert.match(card, /已完成链路分析/);

  // Testing phase shows live log stream slot in card and nodeThread
  const testingTeam = {
    ...runningTeam,
    phase: "testing",
    steps: [
      ...runningTeam.steps.map((s) => ({ ...s, status: "completed", summary: s.summary || "done" })),
      { id: "r1-test", kind: "test", title: "运行项目测试", provider: "host", round: 1, status: "running", summary: "", preview: "ok 1 - pass\n<script>", depends_on: ["r1-task-a"], attempts: [{ attempt: 1, provider: "host", status: "running", tools: [] }] },
    ],
  };
  previews.sync({ id: "ade_s1", revision: 6, team: testingTeam });
  assert.match(previews.get("r1-test"), /ok 1 - pass/);
  const testCard = teamCard(testingTeam);
  assert.match(testCard, /data-live-step="r1-test" data-stream-kind="test"/);
  assert.match(testCard, /tm-stream-log/);
  assert.match(testCard, /ok 1 - pass/);
  assert.doesNotMatch(testCard, /<script>/);
  assert.match(nodeThread(testingTeam, testingTeam.steps.at(-1)), /data-live-step="r1-test"/);

  // Reviewing phase shows live review progress in card, nodeThread and handoffs
  const reviewingTeam = {
    ...runningTeam,
    phase: "reviewing",
    steps: [
      ...runningTeam.steps.map((s) => ({ ...s, status: "completed", summary: s.summary || "done" })),
      {
        id: "r1-review",
        kind: "review",
        title: "独立验收",
        provider: "claude",
        round: 1,
        status: "running",
        summary: "",
        preview: "正在独立验收（已核对 1/1 项）\n✓ 通过 验收条件",
        depends_on: ["r1-task-a"],
        attempts: [{ attempt: 1, provider: "claude", status: "running", tools: [{ sequence: 1, kind: "activity", text: "读取文件", tool: { kind: "read", status: "running" } }] }],
      },
    ],
  };
  previews.sync({ id: "ade_s1", revision: 7, team: reviewingTeam });
  assert.match(previews.get("r1-review"), /✓ 通过 验收条件/);
  const revCard = teamCard(reviewingTeam);
  assert.match(revCard, /data-live-step="r1-review" data-stream-kind="review"/);
  assert.match(revCard, /✓ 通过 验收条件/);
  assert.match(revCard, /读取文件/);
  assert.match(nodeThread(reviewingTeam, reviewingTeam.steps.at(-1)), /data-live-step="r1-review"/);
  assert.match(teamHandoffs(reviewingTeam), /data-live-step="r1-review"/);

  // Ready phase renders readable Markdown deliverable cards inline
  const readyTeam = {
    ...runningTeam,
    phase: "ready",
    steps: runningTeam.steps.map((s) => ({
      ...s,
      status: "completed",
      summary: s.id === "r1-task-a" ? "### 交付摘要\n- 支持 **Markdown** 实时流" : s.summary || "ok",
    })),
  };
  const readyCard = teamCard(readyTeam);
  assert.match(readyCard, /class="tm-outcome-card"/);
  assert.match(readyCard, /<h3>交付摘要<\/h3>/);
  assert.match(readyCard, /<strong>Markdown<\/strong>/);

  // Final team_report assistant message defaults to open
  const reportHtml = message(
    { session_id: "ade_s1", provider: "codex", events: [], actions: [] },
    { kind: "assistant", team_report: true, sequence: 2, text: "协作 · 已完成 2/2 项\n\n### 交付", created_at: new Date().toISOString() }
  );
  assert.match(reportHtml, /<details class="tm-full-report" open data-seq="2">/);
});
