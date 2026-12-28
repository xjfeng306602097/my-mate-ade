#!/usr/bin/env node
/**
 * Explicit real-model desktop full-pipeline E2E runner (P0-01).
 * NEVER runs during `npm test` or `npm run check`.
 * Requires explicit opt-in:
 *   $env:ADE_ALLOW_LIVE_MODELS="1"; node scripts/live-multi-agent-e2e.mjs --live
 *
 * Add --compact for a seven-call static board with three isolated writes.
 * Set ADE_E2E_AGY_MODEL to choose an installed Antigravity variant for that run.
 * Uses an isolated temporary Git project and isolated temporary ADE data dir
 * so it never touches the user's running ADE or real projects.
 */
import { spawnSync, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createCore } from "../dist/core.js";

const live = process.argv.includes("--live") && process.env.ADE_ALLOW_LIVE_MODELS === "1";
if (!live) {
  console.log("Live multi-agent E2E is gated. Pass --live with ADE_ALLOW_LIVE_MODELS=1 after confirming quota budget.");
  process.exit(0);
}

// On Node 22.12 SQLite requires a startup flag. Check before creating the
// project or consuming any model budget, not at the second review gate.
if (!process.getBuiltinModule("node:sqlite") && !process.execArgv.includes("--experimental-sqlite")) {
  const child = spawnSync(process.execPath, ["--experimental-sqlite", ...process.argv.slice(1)], {
    stdio: "inherit", windowsHide: true,
  });
  if (child.error) throw child.error;
  process.exit(child.status ?? 1);
}
const { DatabaseSync } = await import("node:sqlite");
const probe = new DatabaseSync(":memory:");
try { probe.exec("CREATE TABLE preflight(id INTEGER PRIMARY KEY)"); }
finally { probe.close(); }
if (process.argv.includes("--preflight-only")) {
  console.log("SQLite preflight passed; no project or model started.");
  process.exit(0);
}

const compact = process.argv.includes("--compact");
const fullAuto = process.argv.includes("--full-auto");
const tStart = Date.now();
const log = (tag, msg, extra) => {
  const elapsed = ((Date.now() - tStart) / 1000).toFixed(1) + "s";
  console.log(`[${elapsed}] [${tag}] ${msg}` + (extra !== undefined ? " " + JSON.stringify(extra) : ""));
};

const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-live-e2e-")));
const projectRoot = join(base, "kanban-demo");
const dataDir = join(base, "data");
mkdirSync(projectRoot, { recursive: true });

const gitEnv = {
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};
execFileSync("git", ["init", "-q"], { cwd: projectRoot, windowsHide: true, env: gitEnv });
writeFileSync(join(projectRoot, "README.md"), "# Live Multi-Agent Kanban Demo\n");
execFileSync("git", ["add", "--all"], { cwd: projectRoot, windowsHide: true, env: gitEnv });
execFileSync("git", ["-c", "user.name=ADE", "-c", "user.email=ade@local", "-c", "commit.gpgsign=false", "commit", "-qm", "init"], {
  cwd: projectRoot, windowsHide: true, env: gitEnv,
});

const core = createCore(dataDir);
const desktopAccess = {
  clientId: "desktop",
  canElevate: () => true,
  projectLevel: () => ({ level: "shell", remembered: true }),
};

const bottlenecks = [];

try {
  const s0 = Date.now();
  await core.scan();
  const ov = await core.dispatch("overview", {}, desktopAccess);
  const available = ov.agents.filter(a => a.available).map(a => a.id);
  log("SCAN", `Completed in ${Date.now() - s0}ms`, { available });

  const ws = core.workspaces.add(projectRoot).id;
  if (compact) {
    await core.dispatch("agent.defaults.set", {
      lock_in_dag: true,
      models: { antigravity: process.env.ADE_E2E_AGY_MODEL || "gemini-4-neon-high", claude: "", codex: "" },
    }, desktopAccess);
  }
  const prompt = fullAuto ?
    "本地隔离测试，只生成四个任务，不要额外子任务，目标为极简看板（我想看下清晰的任务卡片效果，确认样式整洁），三个文件各不超过 10 行。无需运行任何命令，不读其他项目，不使用任何网络。如需执行请使用原生文件编辑工具。" +
    "先由 Codex 输出接口和文件分工方案（只读 inspect）。" +
    "随后让三个 Antigravity 节点分别负责 index.html、styles.css、data.json。三者只依赖方案，各自只写指定文件，write_scope 分别声明对应文件，必须并发。用静态 HTML（含 viewport meta 与 styles.css 引用）和 CSS 展示一条任务，data.json 是同一条任务的数据样本，不需要 JS。不要上传、提交或推送。" :
    compact ?
    "本地隔离测试，只生成五个任务，不要额外子任务，目标为极简看板，三个文件各不超过 10 行。无需运行任何命令，不读其他项目，不使用任何网络。如需执行请使用原生文件编辑工具。" +
    "先由 Codex 输出接口和文件分工方案（只读 inspect），等我审核。" +
    "通过后让三个 Antigravity 节点分别负责 index.html、styles.css、data.json。三者只依赖方案，各自只写指定文件，write_scope 分别声明对应文件，必须并发。用静态 HTML 和 CSS 展示一条任务，data.json 是同一条任务的数据样本，不需要 JS。" +
    "全部完成后由 Codex 集成核对，提供可预览的页面和文件说明，等我再次审核。" +
    "最后由 Claude Code 独立只读验收，检查三个产物、数据一致和 viewport，缺少证据时明确说明。不要上传、提交或推送。" :
    "请制作一个极简的本地示例数据项目看板（代码尽量精简，每个文件不超过 60 行）。" +
    "先由 Codex 输出接口和文件分工方案（只读 inspect），等我审核。" +
    "通过后让三个 Antigravity 节点分别负责 index.html、styles.css、data.json。三者只依赖方案，各自只写指定文件，可以并发。" +
    "全部完成后由 Codex 集成核对，提供可预览的页面和文件说明，等我再次审核。" +
    "最后由 Claude Code 独立只读验收，检查三个产物、数据展示和移动端布局，缺少证据时明确说明。不要上传、提交或推送。";

  const c0 = Date.now();
  const created = await core.dispatch("session.create", {
    request_id: randomUUID(),
    provider: "codex",
    workspace_id: ws,
    prompt,
    team: fullAuto
      ? {
          orchestration: "dag",
          routing: "auto",
          parallelWrites: true,
          parallelism: 3,
          budget: { calls: 7, seconds: 600 },
        }
      : {
          orchestration: "dag",
          routing: "auto",
          confirmPlan: true,
          parallelWrites: true,
          reviewPolicy: "key",
          independentReview: true,
          parallelism: 3,
          budget: { calls: compact ? 7 : 12, seconds: 600 },
        },
  }, desktopAccess);
  const id = created.session.session_id;
  log("CREATE", `Session created (${Date.now() - c0}ms): ${id}`);

  const get = async () => (await core.dispatch("session.get", { id }, desktopAccess)).session;
  const cmd = async (operation, fields = {}) => {
    const cur = await get();
    return (await core.dispatch("session.command", {
      id, action: "team", operation, revision: cur.revision, request_id: randomUUID(), ...fields,
    }, desktopAccess)).session;
  };

  // A blocked, interrupted or timed-out run must never turn CI green.
  process.exitCode = 2;
  let lastPhase = "";
  let lastStepSnapshot = "";
  let approvalsDone = 0;
  let permApprovals = 0;
  const maxSeconds = 600;

  for (let tick = 0; tick < maxSeconds; tick++) {
    // Handle live ACP permission requests inside the isolated temp worktree
    const curOv = await core.dispatch("overview", {}, desktopAccess);
    for (const p of curOv.permissions || []) {
      if (p.owner_id !== id) continue;
      const allow = ["read", "search", "list", "write", "edit"].includes(p.kind);
      permApprovals++;
      log("PERM", `Responding allow=${allow} to ${p.provider}/${p.node_id} kind=${p.kind}`, { title: p.title });
      await core.dispatch("permission.respond", { id: p.id, allow }, desktopAccess);
    }

    const sess = await get();
    const team = sess.team;
    const stepSummary = team.steps.map(s => `${s.id}:${s.status}${s.isolated ? "(iso)" : ""}${s.serialFallback ? "(serial!)" : ""}${s.awaitingMerge ? "(merge)" : ""}`).join(", ");
    if (team.phase !== lastPhase || stepSummary !== lastStepSnapshot) {
      log("STATE", `phase=${team.phase} rev=${sess.revision} spent=${JSON.stringify(team.spent ?? {})}`, { steps: stepSummary });
      lastPhase = team.phase;
      lastStepSnapshot = stepSummary;
    }

    if (team.phase === "planned") {
      const workSteps = team.steps.filter(s => s.kind === "write" || s.kind === "inspect");
      log("PLAN", `Planned ${workSteps.length} tasks, reviewer=${team.reviewer.provider}/${team.reviewer.model || "default"}`, {
        routingNote: team.routingNote || null,
        nodes: workSteps.map(s => ({
          id: s.id, title: s.title, kind: s.kind, provider: s.provider, model: s.model,
          depends_on: s.depends_on, review_after: !!s.review_after,
        })),
      });
      if (team.routingNote) bottlenecks.push("PLAN routingNote: " + team.routingNote);
      if (fullAuto) {
        bottlenecks.push("Unexpected planned gate in full-auto mode");
        log("UNEXPECTED_GATE", "Full-auto mode unexpectedly paused in planned", { routingNote: team.routingNote });
        break;
      }
      await cmd("dispatch");
      log("ACTION", "Dispatched plan");
      continue;
    }

    if (team.phase === "awaiting_review") {
      if (fullAuto) {
        bottlenecks.push("Unexpected awaiting_review gate in full-auto mode");
        log("UNEXPECTED_GATE", "Full-auto mode unexpectedly paused in awaiting_review", { reviewId: team.reviewId });
        break;
      }
      approvalsDone++;
      const gate = team.steps.find(s => s.id === team.reviewId);
      const filesNow = readdirSync(projectRoot);
      log("REVIEW_GATE", `#${approvalsDone} waiting on ${gate?.id} (${gate?.title})`, {
        provider: gate?.provider,
        reportedModel: gate?.attempts?.at(-1)?.reportedModel,
        durationMs: gate?.attempts?.at(-1)?.duration_ms,
        filesInProject: filesNow,
      });
      if (approvalsDone >= 2) {
        const arts = await core.dispatch("artifact.list", { id }, desktopAccess);
        log("ARTIFACTS", `Collected ${arts.items.length} artifacts at Review #${approvalsDone}`, {
          items: arts.items.map(i => ({ path: i.path, category: i.category, status: i.status, version_num: i.version_num })),
          unresolved: arts.unresolved?.map(u => ({ path: u.path, status: u.status })),
        });
      }
      await cmd("approve_step", { node_id: team.reviewId });
      log("ACTION", `Approved gate #${approvalsDone} (${team.reviewId})`);
      continue;
    }

    if (["ready", "needs_fix", "blocked", "paused", "accepted", "cancelled"].includes(team.phase)) {
      log("TERMINAL", `Reached ${team.phase}`, {
        error: team.error || null,
        diagnostic: team.diagnostic || null,
        criteria: team.criteria,
      });

      // Check parallel overlap among write steps
      const writers = team.steps.filter(s => s.kind === "write" && s.attempts.length > 0);
      const parallelGroup = writers.filter(w => w.provider === "antigravity");
      let parallel = false;
      if (parallelGroup.length >= 2) {
        const starts = parallelGroup.map(w => Date.parse(w.attempts[0].started_at));
        const ends = parallelGroup.map(w => Date.parse(w.attempts[0].finished_at || new Date().toISOString()));
        const maxStart = Math.max(...starts);
        const minEnd = Math.min(...ends);
        const overlapMs = minEnd - maxStart;
        const completed = parallelGroup.every(w => w.status === "completed" && w.attempts[0].reportedModel);
        log("CONCURRENCY", `Antigravity writers (${parallelGroup.length}): overlap=${overlapMs}ms (${!completed ? "ATTEMPTS ONLY" : overlapMs > 0 ? "COMPLETED OVERLAP" : "NO OVERLAP"})`, {
          isolated: parallelGroup.map(w => ({ id: w.id, isolated: w.isolated, serialFallback: w.serialFallback, serialReason: w.serialReason, duration_ms: w.attempts[0].duration_ms })),
        });
        parallel = completed && overlapMs > 0 && parallelGroup.length === 3 && parallelGroup.every(w => w.isolated && !w.serialFallback);
        if (overlapMs <= 0) bottlenecks.push("Antigravity writers did not overlap in time");
      }
      for (const s of team.steps) {
        if (s.serialFallback) bottlenecks.push(`Step ${s.id} fell back to serial: ${s.serialReason}`);
        if (s.diagnostic) bottlenecks.push(`Step ${s.id} diagnostic [${s.diagnostic.category}/${s.diagnostic.stage}]: ${s.diagnostic.summary}`);
      }

      // Verify read-only playback, permission.diagnose, and artifact.list
      const pb = await core.dispatch("session.command", { id, action: "team", operation: "playback" }, desktopAccess);
      const perm = await core.dispatch("permission.diagnose", { session_id: id, workspace_id: ws }, desktopAccess);
      const arts = await core.dispatch("artifact.list", { id }, desktopAccess);
      log("CHECKS", "Verified playback, permission.diagnose, artifact.list", {
        playbackReadonly: pb.playback.readonly,
        playbackSteps: pb.playback.timeline.length,
        permDevice: perm.report.device.kind,
        artifactsCount: arts.items.length,
        projectFiles: readdirSync(projectRoot),
      });

      const report = team.steps.map(s => ({
        id: s.id,
        title: s.title,
        kind: s.kind,
        provider: s.provider,
        requestedModel: s.model || "default",
        reportedModel: s.attempts.at(-1)?.reportedModel || null,
        routeBackend: s.attempts.at(-1)?.route?.actual_backend || null,
        status: s.status,
        isolated: Boolean(s.isolated),
        serialFallback: Boolean(s.serialFallback),
        attempts: s.attempts.length,
        work_duration_ms: s.attempts.at(-1)?.work_duration_ms ?? null,
        duration_ms: s.attempts.at(-1)?.duration_ms ?? null,
        usage: s.attempts.at(-1)?.usage ? { input: s.attempts.at(-1).usage.input, output: s.attempts.at(-1).usage.output } : null,
        diagnostic: s.diagnostic ? { category: s.diagnostic.category, stage: s.diagnostic.stage, summary: s.diagnostic.summary } : null,
      }));
      const { handoff } = await core.dispatch("session.handoff_summary", { id }, desktopAccess);
      const files = ["index.html", "styles.css", "data.json"];
      const allSaved = files.every(name => {
        const info = lstatSync(join(projectRoot, name), { throwIfNoEntry: false });
        return info?.isFile() && info.size > 0;
      });
      const allMentioned = files.every(name => handoff.files.includes(name));
      let usable = allSaved;
      if (compact && allSaved) {
        const [html, css, raw] = files.map(name => readFileSync(join(projectRoot, name), "utf8"));
        try {
          const data = JSON.parse(raw);
          usable = /name\s*=\s*["']?viewport\b/i.test(html) && /href\s*=\s*["']?(?:\.\/)?styles\.css\b/i.test(html)
            && /\{[^}]+\}/.test(css) && !!data && typeof data === "object" && Object.keys(data).length > 0;
        } catch { usable = false; }
      }
      const verified = fullAuto
        ? !report.some(s => s.kind === "review")
        : report.some(s => s.kind === "review" && s.provider === "claude" && s.status === "completed");
      let liveDeleteOk = true;
      if (fullAuto && team.phase === "accepted") {
        // Also verify 1-step direct deletion of an actively running real-CLI collaboration session!
        const liveDelCreated = await core.dispatch("session.create", {
          request_id: randomUUID(),
          provider: "codex",
          workspace_id: ws,
          prompt: "拆解一个三步重构任务，验证运行中直接删除真子进程会话",
          team: { orchestration: "dag", routing: "auto" },
        }, desktopAccess);
        const delId = liveDelCreated.session.session_id;
        await delay(800);
        const runningSnap = (await core.dispatch("session.get", { id: delId }, desktopAccess)).session;
        const delRes = await core.dispatch("session.command", {
          id: delId,
          action: "delete",
          revision: runningSnap.revision,
          request_id: randomUUID(),
        }, desktopAccess);
        let gone404 = false;
        try {
          await core.dispatch("session.get", { id: delId }, desktopAccess);
        } catch (err) {
          gone404 = err?.status === 404;
        }
        liveDeleteOk = Boolean(delRes?.deleted && gone404);
        log("LIVE_DELETE", `Deleted active real-CLI team session ${delId} (phase=${runningSnap.team?.phase})`, { liveDeleteOk });
      }
      log("HANDOFF", "Checked project files and review", {
        fullAuto, files: handoff.files, allSaved, allMentioned, approvalsDone, parallel, verified, usable, permApprovals, liveDeleteOk,
      });
      const gatesOk = fullAuto ? (approvalsDone === 0 && team.phase === "accepted" && liveDeleteOk) : (approvalsDone >= 2 && team.phase === "ready");
      if (allSaved && usable && allMentioned && gatesOk && parallel && verified)
        process.exitCode = 0;
      console.log("\n=== LIVE E2E REPORT ===");
      console.log(JSON.stringify({ phase: team.phase, spent: team.spent, bottlenecks, steps: report }, null, 2));
      break;
    }

    await delay(1000);
  }
} finally {
  core.stop();
  rmSync(base, { recursive: true, force: true, maxRetries: 5 });
}
