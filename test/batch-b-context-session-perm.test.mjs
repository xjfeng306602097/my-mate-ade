import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createCore } from "../dist/core.js";
import { ProjectAccess } from "../dist/project-access.js";

globalThis.window ??= {};
const { inputSummary, permissionReportCard } = await import("../web/dag-tools.js");

const agents = [
  { id: "codex", available: true },
  { id: "claude", available: true },
  { id: "gemini", available: true },
  { id: "antigravity", available: true },
];

async function waitFor(check, reason) {
  const limit = Date.now() + 15_000;
  while (!await check()) {
    if (Date.now() >= limit) assert.fail(reason);
    await delay(15);
  }
}

function setup(t) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-batch-b-")));
  const root = join(base, "proj");
  const data = join(base, "data");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "app.ts"), "export const v = 1;\n");
  const calls = [];
  let core;
  let workspaceId;
  const boot = async () => {
    core?.stop();
    core = createCore(
      data,
      async (turn) => {
        const native = turn.threadId || "thread-" + randomUUID();
        turn.onEvent({ kind: "thread", text: native });
        const rec = { ...turn, native };
        calls.push(rec);
        if (turn.responseFormat === "json") {
          if (turn.prompt.includes("你是独立验收者")) {
            return {
              threadId: native,
              text: JSON.stringify({ summary: "ok", checks: [{ id: "c1", status: "passed", evidence: "verified src/app.ts" }] }),
              inputTokens: 10, outputTokens: 10,
            };
          }
          return {
            threadId: native,
            text: JSON.stringify({
              criteria: [{ id: "c1", title: "完成 app.ts 实现" }],
              nodes: [
                { id: "spec", name: "设计接口", kind: "inspect", agent: "codex", depends_on: [], review_after: true, instruction: "制定约束" },
                { id: "impl", name: "实现模块", kind: "write", agent: "claude", depends_on: ["spec"], instruction: "实现 src/app.ts" },
              ],
            }),
            inputTokens: 10, outputTokens: 10,
          };
        }
        return {
          threadId: native,
          text: "已决定：采用纯 TypeScript 实现，修改 src/app.ts。\n待确认：是否需要缓存失效策略。",
          inputTokens: 15, outputTokens: 25,
        };
      },
      async () => agents,
      async () => ({ models: [], source: "none" })
    );
    await core.scan();
    if (!workspaceId) workspaceId = core.workspaces.add(root).id;
    return core;
  };
  t.after(() => {
    core?.stop();
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  });
  return { base, root, data, calls, boot, getCore: () => core, getWorkspace: () => workspaceId };
}

test("P0-03 Context handoff: preserves decisions/questions/artifacts across provider switch and strips secrets & thread IDs", async (t) => {
  const s = setup(t);
  await s.boot();
  const core = s.getCore();
  const ws = s.getWorkspace();

  // Turn 1 on codex with a decision, artifact path, open question, and accidental secret
  const created = await core.dispatch("session.create", {
    request_id: randomUUID(),
    provider: "codex",
    workspace_id: ws,
    prompt: "约束：不能修改公开 API。参考 src/app.ts。密钥 api_key=sk-secretvalue1234567890",
  });
  const id = created.session.session_id;
  await waitFor(async () => (await core.dispatch("session.get", { id })).session.status === "idle", "turn 1 idle");
  const afterTurn1 = (await core.dispatch("session.get", { id })).session;
  const t1Thread = s.calls[0].native;
  assert.equal(afterTurn1.events.find(e => e.lifecycle)?.lifecycle.native, "new");

  // Turn 2 on SAME provider -> native resume!
  await core.dispatch("session.command", {
    id, action: "send", revision: afterTurn1.revision, request_id: randomUUID(),
    prompt: "继续在原线程优化 src/app.ts",
  });
  await waitFor(async () => (await core.dispatch("session.get", { id })).session.status === "idle", "turn 2 idle");
  assert.equal(s.calls[1].threadId, t1Thread, "same provider resumes native thread");
  const afterTurn2 = (await core.dispatch("session.get", { id })).session;
  const turn2Life = afterTurn2.events.filter(e => e.lifecycle).at(-1).lifecycle;
  assert.equal(turn2Life.native, "resume");
  assert.match(turn2Life.native_reason, /沿用原生线程/);

  // Turn 3 switches Harness codex -> claude -> structured handoff with manifest!
  await core.dispatch("session.command", {
    id, action: "send", revision: afterTurn2.revision, request_id: randomUUID(),
    provider: "claude",
    prompt: "请接手并补充测试",
  });
  await waitFor(async () => (await core.dispatch("session.get", { id })).session.status === "idle", "turn 3 idle");
  const handoffCall = s.calls[2];
  assert.equal(handoffCall.threadId, null, "cross-provider switch starts new native thread");
  assert.match(handoffCall.prompt, /Handoff summary/);
  assert.match(handoffCall.prompt, /不能修改公开 API/);
  assert.match(handoffCall.prompt, /src\/app\.ts/);
  assert.doesNotMatch(handoffCall.prompt, /sk-secretvalue1234567890/, "secrets never leak into handoff");
  assert.ok(!handoffCall.prompt.includes(t1Thread), "native thread ID never leaks into handoff");

  const afterTurn3 = (await core.dispatch("session.get", { id })).session;
  const turn3Life = afterTurn3.events.filter(e => e.lifecycle).at(-1).lifecycle;
  assert.equal(turn3Life.native, "handoff");
  assert.match(turn3Life.native_reason, /codex → claude/);
  assert.ok(turn3Life.handoff_manifest.decisions_count >= 1);
  assert.ok(turn3Life.handoff_manifest.artifacts.includes("src/app.ts"));
  assert.ok(turn3Life.handoff_manifest.budget.used_bytes > 0);
  // Privacy invariant: lifecycle metadata never duplicates raw prompt prose
  assert.ok(!JSON.stringify(turn3Life).includes("不能修改公开 API"));
});

test("P0-03 Team DAG context inspector records decisions, open questions, artifacts and budget bytes", async (t) => {
  const s = setup(t);
  await s.boot();
  const core = s.getCore();
  const created = await core.dispatch("session.create", {
    request_id: randomUUID(),
    provider: "codex",
    workspace_id: s.getWorkspace(),
    prompt: "完成 app.ts 模块",
    team: {
      orchestration: "dag",
      agents: [{ provider: "codex" }, { provider: "claude" }],
      writer: { provider: "claude" },
      reviewer: { provider: "codex" },
      auto: false,
      reviewPolicy: "key",
      independentReview: true,
    },
  });
  const id = created.session.session_id;
  await waitFor(async () => (await core.dispatch("session.get", { id })).session.team.phase === "planned", "planned");
  const planned = (await core.dispatch("session.get", { id })).session;
  await core.dispatch("session.command", { id, action: "team", operation: "dispatch", revision: planned.revision, request_id: randomUUID() });
  await waitFor(async () => (await core.dispatch("session.get", { id })).session.team.phase === "awaiting_review", "awaiting_review");
  const atGate = (await core.dispatch("session.get", { id })).session;
  const spec = atGate.team.steps.find(x => x.id.endsWith("-spec"));
  await core.dispatch("session.command", {
    id, action: "team", operation: "approve_step", node_id: spec.id,
    prompt: "约束：必须保持向后兼容", revision: atGate.revision, request_id: randomUUID(),
  });
  await waitFor(async () => (await core.dispatch("session.get", { id })).session.team.phase === "ready", "ready");
  const ready = (await core.dispatch("session.get", { id })).session;
  const impl = ready.team.steps.find(x => x.id.endsWith("-impl"));
  const inputs = impl.attempts.at(-1).inputs;
  assert.ok(inputs.decisions.some(d => d.includes("必须保持向后兼容")));
  assert.ok(inputs.artifacts.includes("src/app.ts"));
  assert.ok(inputs.budget_bytes === 120_000 && inputs.used_bytes > 0);

  const html = inputSummary(ready.team, impl);
  assert.match(html, /已定决策/);
  assert.match(html, /上游产物/);
  assert.match(html, /交接预算/);
});

test("P0-04 Session Fork and Rewind: fork preserves original session, rewind protects external edits & previews safe mode", async (t) => {
  const s = setup(t);
  await s.boot();
  const core = s.getCore();
  const ws = s.getWorkspace();

  const created = await core.dispatch("session.create", {
    request_id: randomUUID(), provider: "codex", workspace_id: ws, prompt: "第一轮需求",
  });
  const id = created.session.session_id;
  await waitFor(async () => (await core.dispatch("session.get", { id })).session.status === "idle", "turn 1");
  const after1 = (await core.dispatch("session.get", { id })).session;
  const turn1Seq = after1.events.find(e => e.kind === "user").sequence;

  await core.dispatch("session.command", {
    id, action: "send", revision: after1.revision, request_id: randomUUID(), prompt: "第二轮需求",
  });
  await waitFor(async () => (await core.dispatch("session.get", { id })).session.status === "idle", "turn 2");
  const after2 = (await core.dispatch("session.get", { id })).session;
  assert.equal(after2.turns, 2);

  // Fork from Turn 1 -> original session is completely untouched!
  const forkReq = randomUUID();
  const forked = (await core.dispatch("session.command", {
    id, action: "fork", revision: after2.revision, request_id: forkReq, at_sequence: turn1Seq, title: "分支实验",
  })).session;
  assert.notEqual(forked.session_id, id);
  assert.equal(forked.title, "分支实验");
  assert.equal(forked.turns, 1);
  assert.equal(forked.forked_from.session_id, id);
  assert.equal(forked.native_bound, false);

  // Idempotent duplicate fork returns same forked session
  const forkedDup = (await core.dispatch("session.command", {
    id, action: "fork", revision: after2.revision, request_id: forkReq, at_sequence: turn1Seq, title: "分支实验",
  })).session;
  assert.equal(forkedDup.session_id, forked.session_id);

  // Original session untouched
  const origCheck = (await core.dispatch("session.get", { id })).session;
  assert.equal(origCheck.revision, after2.revision);
  assert.equal(origCheck.turns, 2);

  // Rewind preview matches the turn-bound file checkpoint while default rewind preserves external edits
  const preview = await core.dispatch("session.command", {
    id, action: "rewind_preview", to_sequence: turn1Seq,
  });
  assert.equal(preview.removed_turns, 1);
  assert.equal(preview.checkpoint_available, true);
  assert.equal(preview.safe_mode, "checkpoint_verified");
  assert.ok(preview.available_modes.includes("fork_only"));
  assert.ok(preview.available_modes.includes("session_only"));

  // External manual edit on disk must NEVER be overwritten by session rewind
  writeFileSync(join(s.root, "app.ts"), "export const v = 999; // manual edit\n");
  const rewound = (await core.dispatch("session.command", {
    id, action: "rewind", revision: origCheck.revision, request_id: randomUUID(), to_sequence: turn1Seq,
  })).session;
  assert.equal(rewound.turns, 1);
  assert.equal(rewound.native_bound, false);
  assert.equal(readFileSync(join(s.root, "app.ts"), "utf8"), "export const v = 999; // manual edit\n");

  // Next send after rewind uses handoff (fresh thread) instead of stale native thread
  const callCountBefore = s.calls.length;
  await core.dispatch("session.command", {
    id, action: "send", revision: rewound.revision, request_id: randomUUID(), prompt: "回退后的新方向",
  });
  await waitFor(async () => (await core.dispatch("session.get", { id })).session.status === "idle", "turn after rewind");
  assert.equal(s.calls[callCountBefore].threadId, null);
  const afterRewindSend = (await core.dispatch("session.get", { id })).session;
  assert.match(afterRewindSend.events.filter(e => e.lifecycle).at(-1).lifecycle.native_reason, /回退/);
});

test("P0-08 Unified permission diagnostics: device isolation, persistence, revocation, and read-only recheck exemption", async (t) => {
  const s = setup(t);
  await s.boot();
  const core = s.getCore();
  const ws = s.getWorkspace();
  const projectAccess = new ProjectAccess();
  const phoneA = "11111111-1111-1111-1111-111111111111";
  const phoneB = "22222222-2222-2222-2222-222222222222";
  projectAccess.set(phoneA, ws, "shell");
  core.trust.set("mobile:" + phoneA, ws, "codex", true);

  const accessFor = (device, remembered = false) => ({
    clientId: "mobile:" + device,
    checkRead: (key) => projectAccess.check(device, key, "project.list"),
    canElevate: (key) => projectAccess.level(device, key) === "shell",
    projectLevel: (key) => ({ level: projectAccess.level(device, key), remembered: remembered && projectAccess.level(device, key) !== "none" }),
  });

  // Device A has remembered shell + codex full access; Device B is completely isolated with level=none
  const repA = (await core.dispatch("permission.diagnose", { workspace_id: ws }, accessFor(phoneA, true))).report;
  const repB = (await core.dispatch("permission.diagnose", { workspace_id: ws }, accessFor(phoneB, false))).report;
  assert.equal(repA.project_level, "shell");
  assert.equal(repA.project_persistence, "remembered");
  assert.equal(repA.entries.find(e => e.entry === "terminal").allowed, true);
  assert.equal(repA.full_access.find(p => p.provider === "codex").remembered, true);

  assert.equal(repB.project_level, "none");
  assert.equal(repB.entries.find(e => e.entry === "terminal").allowed, false);
  assert.match(repB.entries.find(e => e.entry === "terminal").denial_reason, /不足以使用终端/);
  assert.equal(repB.full_access.find(p => p.provider === "codex").remembered, false);

  // Revocation takes effect immediately
  projectAccess.set(phoneA, ws, "none");
  core.trust.set("mobile:" + phoneA, ws, "codex", false);
  const repARevoked = (await core.dispatch("permission.diagnose", { workspace_id: ws }, accessFor(phoneA, false))).report;
  assert.equal(repARevoked.entries.find(e => e.entry === "terminal").allowed, false);
  assert.equal(repARevoked.full_access.find(p => p.provider === "codex").effective, false);

  // Dual UI rendering helper
  const html = permissionReportCard(repB);
  assert.match(html, /共享终端与本机命令 · 受限/);
  assert.match(html, /项目工作台 → 手机权限/);
});
