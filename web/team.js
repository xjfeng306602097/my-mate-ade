// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { taskLimit } from "./limits.js";
import { icon, mark, agents, isReadonlyAgent } from "./icons.js";
import { recommendTeam } from "./team-recommend.js";
import { isTeamTask as isTask, teamTasks as tasks, teamTaskName, teamProgress, teamStepToken, strictBlueprint, canReuseTeam } from "./team-state.js";
import { nodeDelivery } from "./delivery.js";
import { esc, nodeHistory, patchMarkdown, text } from "./views.js";
import { descendants, levels, maxSteps } from "./plan.js";
import { canRevise, editable, budgetFields, readBudget, consumption, versions, timeline, mountDiagram, chartState, exitChart, inputSummary, templateOutline, playbookOutline, queueReason, diagnosticCard, routeSummary, mailboxView, replanProposalsView, tournamentAdvice, candidateEvidence } from "./dag-tools.js";
import { adoptWithRetest, reviewChecks } from "./tournament-visual.js";
import { openCompareModal, openPlaybackModal, openReplayPreviewModal, openNodeWorkspacesModal } from "./team-modals.js";

const stages = {
  awaiting_review: "等待你审核",
  analyzing: "正在分析需求", implementing: "正在实现", testing: "正在运行测试", reviewing: "正在独立验收",
  planned: "计划待确认", paused: "已暂停", blocked: "执行受阻", ready: "等待验收", accepted: "已完成", cancelled: "已取消",
};
const checks = { pending: "待检查", passed: "复核通过", failed: "未通过", blocked: "检查受阻", unverified: "待人工核对", manual: "人工确认" };
const steps = { pending: "待执行", running: "执行中", completed: "已完成", failed: "失败", interrupted: "已中断", skipped: "已跳过" };
const tabs = { flow:"流程与分工", checks: "验收", diff: "变更" };
const name = id => id === "host" ? "本机" : Object.hasOwn(agents, id) ? agents[id] : "Agent";
const avatar = id => `<span class="tm-avatar">${id === "host" ? icon("terminal", 16) : mark(id, 17)}</span>`;
const button = (op, label, glyph = "", cls = "soft", extra = "") =>
  `<button type="button" data-team-op="${op}" class="${cls}" ${extra}>${glyph ? icon(glyph, 16) : ""}${esc(label)}</button>`;
const closeButton = op => button(op, "", "close", "square", 'aria-label="关闭"');
const primary = (op, text, glyph) => button(op, text, glyph, "primary");
const link = (op, text, glyph) => button(op, text, glyph, "tm-link");
const taskAction = (op, label, id, glyph = "", cls = "soft") =>
  button(op, label, glyph, cls, `data-task="${esc(id)}"`);
const note = text => `<div class="tm-note">${esc(text)}</div>`;
const quote = text => `<div class="tm-quote" dir="auto">${esc(text)}</div>`;
const deliverable = step => isTask(step) && step.status === "completed"
  ? `<div class="tm-delivery" data-team-step="${esc(step.id)}">
      <button type="button" class="tm-link" data-do="preview-handoff">${icon("file",15)}${step.kind==="inspect" ? "预览审核稿" : "预览交付说明"}</button>
      <div class="prose">${text(step.summary)}</div></div>` : quote(step.summary);
const live = t => ["analyzing", "implementing", "testing", "reviewing"].includes(t.phase);
const dag = t => t.orchestration === "dag";
const hasReview = t => t.independentReview !== false;
const showChecks = t => Boolean(t && (hasReview(t) || t.test || (t.criteria || []).some(c => c.status !== "pending")));
const automatic = t => t.routing === "auto";
const assigning = t => automatic(t) && !t.amendments?.some(a => a.round === t.round && a.scope === "check") &&
  t.steps.some(s => s.kind === "plan" && s.round === t.round && s.status !== "completed");
const reported = s => {
  const attempt = s.attempts?.at(-1);
  return attempt && attempt.provider===s.provider && attempt.model===s.model ? attempt.reportedModel : undefined;
};
const targetLabel = s => [name(s.provider), reported(s) || s.model].filter(Boolean).join(" · ");
const reason = value => value ? `<small class="tm-reason" dir="auto">${esc(value)}</small>` : "";
const recoveryLabels = {
  dispatched: "已派发未完成",
  received: "已收到隔离结果（未合并）",
  merged: "重启前已完成合并",
  awaiting_review: "待审核状态已保留",
  uncertain: "结果不明（需人工核对）",
};
function recoveryBox(t, s) {
  if (!s?.recovery) return "";
  const r = s.recovery;
  const label = recoveryLabels[r.state] || r.state;
  const actions = r.state === "uncertain" && !r.confirmed && t.phase === "paused"
    ? `<div class="tm-actions">${taskAction("confirm-recovery-retry", "已核对 · 重试此节点", s.id, "retry")}
        ${taskAction("confirm-recovery-keep", "文件完整 · 标记已完成", s.id, "check", "primary")}</div>`
    : "";
  return `<div class="tm-caution" role="status"><div><strong>恢复状态 · ${esc(label)}</strong><p>${esc(r.reason || "")}</p>${actions}</div></div>`;
}
function uncertainNodes(t) {
  return (t?.steps || []).filter(s => s.round === t.round && s.recovery?.state === "uncertain" && !s.recovery.confirmed);
}
function uncertainBanner(t) {
  const list = uncertainNodes(t);
  if (!list.length || t.phase !== "paused") return "";
  return `<div class="tm-caution" role="status"><div><strong>重启前有 ${list.length} 个写入任务状态不明</strong>
    <p>请先核对项目文件与变更，再逐项确认重试或标记已完成：${esc(list.map(s => s.title).join("、"))}</p>
    <div class="tm-actions">${list.map(s =>
      taskAction("node-chat", "核对「" + s.title + "」", s.id, "review")).join("")}</div></div></div>`;
}
function hasPendingProofConfirm(t) {
  return Boolean(t && t.phase === "paused" && t.proofConfirmation && !t.proofConfirmation.resolved);
}
function proofConfirmationBanner(t) {
  if (!hasPendingProofConfirm(t)) return "";
  const gate = t.proofConfirmation;
  const files = Array.isArray(gate.files) ? gate.files : [];
  const sourceLabels = { prior_node: "前序任务记录", working_tree: "工作区未提交", both: "前序任务 + 工作区" };
  const statusLabels = { modified: "已修改", added: "新增", deleted: "已删除", untracked: "未跟踪", clean: "已提交" };
  const listHtml = files.length
    ? `<ul class="tm-proof-files">${files.slice(0, 24).map(f =>
        `<li><code>${esc(f.path)}</code> <small>${esc(statusLabels[f.status] || f.status || "待确认")} · ${esc(sourceLabels[f.source] || f.source || "")}</small></li>`
      ).join("")}${files.length > 24 ? `<li><small>…等共 ${files.length} 个文件</small></li>` : ""}</ul>`
    : `<p>当前工作区未检测到额外脏文件，但仍需确认是否以现状重建基线。</p>`;
  return `<div class="tm-caution" role="status" data-proof-confirm><div><strong>旧待审任务缺少文件版本记录 · 已暂停写入</strong>
    <p>${esc(gate.reason || "请先核对以下待确认文件，再选择保留当前内容、重新建立基线或取消协作。")}</p>
    ${listHtml}
    <div class="tm-actions">
      ${button("confirm-proof-keep", "保留当前内容并继续", "shield", "soft")}
      ${button("confirm-proof-rebuild", "重新建立基线并继续", "check", "primary")}
      ${button("cancel", "取消协作", "trash", "danger")}
    </div></div></div>`;
}
const routingNote = t => t.routingNote ? `<div class="tm-caution" role="status">${icon("info", 16)}<span>${esc(t.routingNote)}</span></div>` : "";
const policies = { auto:"全自动", key:"关键节点审核", all:"逐步审核" };
const policyHints = {
  auto:"任务完成后自动交接。若启用项目测试，仍需在电脑上确认。",
  key:"仅在你明确指定审核点时暂停（如「Codex 出方案后先给我 review」）。",
  all:"一次执行一个任务。每项完成后都等你通过，再继续下一项。",
};
const reviewStep = t => t.phase === "awaiting_review" && tasks(t).find(s => s.id === t.reviewId);
const reviewLabel = s => s.review_after ? s.status === "completed" &&
  s.attempts?.at(-1)?.decision?.action === "approve_step" ? "你已通过" : "完成后等你审核" : "";
function reviewButtons(s) {
  return taskAction("approve_step", "通过并继续", s.id, "check", "primary") +
    taskAction("return_step", "提出修改意见", s.id) + taskAction("reassign_step", "改派", s.id, "model");
}
function checkpoint(t, compact = false) {
  const s = reviewStep(t);
  if (!s) return "";
  const children = tasks(t).filter(n => n.status === "pending" && n.depends_on.includes(s.id));
  const next = children.length ? "下游任务 · " + children.map(n => n.title + "（" + name(n.provider) + "）").join("、") :
    tasks(t).some(n => n.status === "pending") ? "通过后继续执行剩余任务" : t.test ? "通过后进入项目测试" : hasReview(t) ? "通过后交给 " + name(t.reviewer.provider) + " 验收" : "通过后直接完成交付";
  const previewBadge = t.preview_checks?.length
    ? note("已记录 " + t.preview_checks.length + " 条桌面预览证据 · 最近一次：" +
        (t.preview_checks.at(-1).passed ? "通过" : "未通过") + " · " + t.preview_checks.at(-1).summary.slice(0, 120))
    : "";
  return `<section class="tm-gate" aria-label="任务审核">
    <div class="tm-heading">${avatar(s.provider)}<div><strong>${esc(s.title)}</strong><small>${esc(taskLabel(s))}</small></div></div>
    ${compact ? taskAction("focus-step", "查看交付内容", s.id, "right", "tm-link") : deliverable(s)}
    ${previewBadge}${note(next)}<div class="tm-actions">${reviewButtons(s)}<button type="button" class="tm-link" data-do="desk" data-tab="live">${icon("monitor", 15)}运行预览并记录证据</button><button type="button" class="tm-link" data-do="artifacts" data-team-step="${esc(s.id)}">${icon("file", 15)}产物与版本</button></div></section>`;
}
function reviewHistory(s) {
  return (s.attempts || []).filter(a => a.decision).map(a => {
    const {action, to, at, feedback} = a.decision;
    const decision = action === "approve_step" ? "审核通过" : to ? "改派给 " + targetLabel(to) : "退回修改";
    return `<div class="tm-decision">${icon("shield", 14)}<div>${esc("第 " + a.attempt + " 次 · " + targetLabel(a) + " · " + decision)}
      <small>${esc(new Date(at).toLocaleString())}</small>${feedback ? quote(feedback) : ""}</div></div>`;
  }).join("");
}
const canAddChecks = t => !dag(t) || ["ready", "needs_fix"].includes(t.phase);
const needsRetry = s => s.status === "failed" && !s.resolvedBy;
const serialRetry = t => t.phase === "blocked" && tasks(t).some(s => s.isolated && needsRetry(s));
const kindName = s => s.kind === "inspect" ? (canRead(s.provider) ? "只读" : "仅文本") : "实施";
const joinName = s => s.join_policy === "any" ? "任一通过" : s.join_policy === "quorum" ?
  `至少 ${s.join_quorum} 项通过` : "全部通过";
const closed = t => ["accepted", "cancelled"].includes(t.phase);
const issue = x => ["failed", "blocked"].includes(x.status);
const passed = x => ["passed", "manual"].includes(x.status);
const canRead = provider =>
  ["codex", "claude"].includes(provider) ||
  (typeof provider === "string" && provider.startsWith("ext:") && !isReadonlyAgent(provider));
const reviewScope = provider => canRead(provider) ? "独立验收可只读检查项目。" : "独立验收仅依据交接记录，无法读取项目文件。";
const tone = x => passed(x) || x.status === "completed" || x.resolvedBy ? "good" : issue(x) || x.status === "unverified" ? "warn" : x.status === "running" ? "live" : "";
const count = t => `${t.criteria.filter(passed).length} / ${t.criteria.length} 通过`;
const canRepair = t => t.phase === "needs_fix" && t.criteria.some(c => c.status === "failed");
const recheck = t => t.criteria.some(c => c.status === "blocked") ? primary("retry", "原验收者重试", "retry") : "";
const fix = t => primary("repair", "交回 " + name(t.writer.provider) + " 修复", "back") + button("assign", "改派", "model");
const current = t => t.steps.find(s => s.status === "running") ||
  (live(t) && t.steps.find(s => s.round === t.round && s.status === "pending")) ||
  t.steps.findLast(s => s.status !== "pending");
const result = s => s.resolvedBy ? "已恢复" : s.awaitingSubtasks ? "等待子任务" : s.awaitingMerge ? "待合并" : s.kind === "test" && typeof s.passed === "boolean" ?
  (s.passed ? "测试通过" : "测试失败") : s.status === "skipped" ? (s.userSkipped ? "手动跳过" : "分支未触发") : steps[s.status];
function verificationTitle(t) {
  const receipt = t.winnerTest;
  if (receipt?.status === "stale") return "已采纳 · 验证已过期";
  if (receipt?.status === "passed" && receipt.current && receipt.original)
    return receipt.deliveredAt ? "竞速 · 已确认交付" : "两套测试通过 · 待确认交付";
  return receipt?.status === "failed" ? "已采纳 · 验收未通过" : "已采纳 · 待验证";
}
function verificationDetails(t) {
  const r = t.winnerTest;
  if (!r) return note("文件已写入，尚未验证。");
  const status = { passed:"通过", failed:"未通过", unverified:"未验证", stale:"已过期" };
  const result = (label,entry) => entry ? '<details class="tm-outcomes"><summary>' + esc(label) +
    ' · ' + esc(status[entry.status] || "未验证") + ' · ' + esc(entry.runner) + '</summary>' + quote(entry.output) + '</details>' : "";
  const historical = r.status === "stale" || !r.original;
  return (historical ? '<p class="tm-warn">验证已过期或缺少原始记录。以下仅为历史结果，请重新核对。</p>' : "") +
    note("复测时间 " + new Date(r.at).toLocaleString() + (r.identical ? " · 原始测试和配置未变，复用本次执行结果" : "")) +
    result("当前项目测试",r.current || r) + result("竞速前原始验收",r.original) +
    (!historical && !r.deliveredAt && r.status === "passed" ?
      taskAction("confirm-delivery","确认交付",t.tournamentWinner,"check","primary") : "");
}
function headline(t) {
  if (t.tournament) {
    if (t.phase === "implementing") {
      const running = tasks(t).filter(s => s.status === "running");
      return running.length ? `${running.length} 个模型同题竞速中` : "正在准备竞速工作区";
    }
    if (t.phase === "ready") return "竞速完成 · 请对比择优采纳";
    if (t.phase === "accepted") return verificationTitle(t);
  }
  if (assigning(t) && t.phase === "analyzing") return name(t.lead.provider) + " 正在自动分工";
  if (dag(t) && t.phase === "implementing") {
    const running = tasks(t).filter(s => s.status === "running");
    return running.length > 1 ? `${running.length} 个任务并行中` : "正在协作";
  }
  if (t.phase === "needs_fix") {
    const failures = t.criteria.filter(c => c.status === "failed").length;
    return failures ? failures + " 项未通过" : t.criteria.some(c => c.status === "blocked") ? "验收受阻" : "等待人工核对";
  }
  const who = current(t)?.provider;
  return (live(t) && who ? name(who) + " " : "") + stages[t.phase];
}

const reviewNode = t => t.steps.find(s=>s.kind==="review" && s.round===t.round);
const failedReview = t => dag(t) && t.phase==="blocked" && reviewNode(t)?.status==="failed";
// Older hosts require full approval for every continuation. Never guess the
// scope from a failed node alone, as automatic repair can start a writer.
export function teamNeedsFullAccess(detail, action, mode) {
  if (action === "start") return mode === "full";
  if (!detail?.team?.fullAccess || ["cancel","accept","pause","verify","verify_winner","assign_reviewer","record_preview_check"].includes(action)) return false;
  return !["retry","resume","steer"].includes(action) || detail.review_only_action !== action;
}
const waitingReview = t => dag(t) && ["paused","blocked","awaiting_review"].includes(t.phase) &&
  ["pending","interrupted"].includes(reviewNode(t)?.status);
const hasVerdict = t => dag(t) && ["ready","needs_fix"].includes(t.phase) && reviewNode(t)?.status === "completed";
const eligible = (t,c) => tasks(t).filter(s=>s.status==="completed" && (c?.id!=="host-test" || s.kind==="write"));
const canRoute = (t,c) => t.phase==="needs_fix" && hasVerdict(t) && ["blocked","failed","unverified"].includes(c.status) && eligible(t,c).length>0;
function reviewerAction(t, enabled, routes) {
  if (routes && hasVerdict(t)) return button("retry-review","换人复验","model");
  if (!enabled || !dag(t)) return "";
  if (failedReview(t)) return button("retry-review","改派验收","model");
  if (waitingReview(t)) return button("assign-review","改派验收","model");
  if (t.phase==="planned") return button("edit-reviewer","改派验收","model");
  if (t.phase==="reviewing") return button("pause-adjust","暂停后改派","stop");
  return "";
}
const pendingReplan = t => t.replans?.some(p => p.round === t.round && p.status === "pending");
const acceptAction = t => pendingReplan(t) ? note("请先处理重规划提议，再确认验收。") : primary("accept", "确认验收", "check");

function cardActions(t, retryReviewer, routes) {
  const flow = dag(t) ? button("flow", "查看完整流程", "dag") : link("team", "协作分工", "dag");
  const work = tasks(t);
  const review = reviewerAction(t, retryReviewer, routes);
  const diff = button("diff", "查看变更", "review");
  const checks = showChecks(t) ? link("checks", "查看验收") : "";
  const save = `<button type="button" class="soft" data-do="export-playbook">${icon("layers", 15)}保存为蓝图</button>`;
  const cancel = button("cancel", t.phase === "planned" ? "删除计划" : live(t) ? "停止协作" : "取消协作", "trash", "danger");
  let main = "", extra = "";
  switch (t.phase) {
    case "planned":
      main = primary("confirm-plan", "确认执行", "check");
      extra = checks + cancel;
      break;
    case "awaiting_review":
      main = diff;
      extra = cancel;
      break;
    case "ready":
      if (t.tournament) {
        main = (work.length >= 2 ? primary("compare", "并排对比方案", "layers") : "") + diff;
        extra = button("node-workspaces", "独立工作区验证", "folder", "soft") + cancel;
        break;
      }
      main = acceptAction(t) + diff;
      extra = review + save + checks + cancel;
      break;
    case "accepted":
    case "cancelled":
      main = (t.tournament && work.length >= 2 ? button("compare", "并排对比方案", "layers") : "") + diff;
      if (canReuseTeam(t)) main += '<button type="button" class="soft" data-do="reuse-team">' + icon("layers", 15) + '复用流程</button>';
      extra = (t.phase === "accepted" ? save : "") + checks;
      break;
    case "paused":
      if (hasPendingProofConfirm(t)) main = diff;
      else if (t.budgetStop) {
        main = primary("budget", "调整预算", "settings");
        extra = review + checks + cancel;
      }
      else {
        if (!pendingReplan(t))
          main = primary("resume", "继续执行", "retry");
        extra = review + checks + cancel;
      }
      break;
    case "blocked": {
      const failed = work.filter(needsRetry);
      const permission = t.diagnostic?.category === "permission";
      const interrupted = dag(t) && t.steps.some(s => s.round === t.round && s.status === "interrupted");
      const failures = t.steps.some(s => s.round === t.round && needsRetry(s));
      const retryLabel = interrupted ? (failures ? "重试并继续中断任务" : "继续中断任务") :
        serialRetry(t) ? "逐个重试" : dag(t) ? "重试失败任务" : "重试当前步骤";
      const retry = (permission ? button : primary)("retry", retryLabel, "retry");
      if (permission) main = `<button type="button" class="primary" data-do="diagnose-perm">${icon("shield", 16)}权限诊断</button>`;
      if (permission) extra = retry;
      else if (dag(t) && !failures && !interrupted)
        main = primary("replan-focus", "补充需求并重新规划", "retry");
      else main = retry;
      if (serialRetry(t)) main += diff;
      if (dag(t) && failed.length === 1) {
        const s = failed[0];
        const route = ["quota", "model_route", "auth"].includes(t.diagnostic?.category) && !serialRetry(t);
        if (route) {
          extra += retry;
          main = taskAction("redirect", "调整执行者", s.id, "model", "primary");
        } else extra += taskAction("redirect", "改派任务", s.id, "model");
        extra += taskAction("skip-node", `跳过「${s.title}」并继续`, s.id, "right") + deleteAction(t, s);
      }
      extra += review + checks + cancel;
      break;
    }
    case "needs_fix":
      if (routes && hasVerdict(t)) {
        main = primary("checks", "处理验收项", "check");
        extra = review + (canRepair(t) ? fix(t) : recheck(t));
      } else if (canRepair(t)) {
        main = primary("repair", "交回 " + name(t.writer.provider) + " 修复", "back");
        extra = button("assign", "改派", "model") + link("checks", "查看失败项");
      } else {
        main = primary("checks", "核对验收条件", "check");
        extra = recheck(t);
      }
      extra += cancel;
      break;
    default:
      if (dag(t)) main = button("pause", "暂停协作", "stop");
      extra = checks + cancel;
  }
  if (dag(t) && work.length > 1) extra = button("compare", "对比任务", "layers") + extra;
  return `<div class="tm-actions tm-main-actions">${main}${flow}${extra ?
    `<details class="tm-more" data-card-section="more"><summary>更多操作${icon("drop", 14)}</summary><div class="tm-actions">${extra}</div></details>` : ""}</div>`;
}

function summary(t, preview) {
  if (assigning(t) && t.phase === "analyzing")
    return t.confirmPlan ? "正在拆解目标并选择执行模型，计划生成后等你确认。" :
      hasReview(t) ? "正在为各项任务和独立验收选择模型，规划完成后自动执行。" :
      "正在拆解目标并选择执行模型，规划完成后自动执行。";
  if (t.phase === "planned") return "点击任务可调整分工。确认前不会执行任务。";
  if (t.phase === "blocked") return t.error || (serialRetry(t) ?
    "并行任务执行或合并失败。请先核对项目变更，重试时将逐项执行。" : "当前步骤未能完成。");
  if (t.phase === "paused") return t.error || "已保留完成的步骤。继续时会重新执行中断的步骤。";
  if (t.phase === "cancelled") return "执行已停止，已有修改和交接记录仍保留。";
  if (t.tournament && t.phase === "accepted") return verificationTitle(t);
  if (t.phase === "accepted") return hasReview(t) ? "验收已确认，仍可查看本轮证据和交接记录。" : "协作已完成，仍可查看本轮交付和变更记录。";
  if (t.phase === "needs_fix") {
    const failed = t.criteria.find(c => c.status === "failed") || t.criteria.find(issue) || t.criteria.find(c => c.status === "unverified");
    if (failed) return [failed.title, failed.evidence].filter(Boolean).join(" · ");
  }
  const step = current(t);
  if (!live(t)) {
    const title = step?.summary?.split("\n")[0];
    return title && !t.criteria.some(c => title.startsWith(c.id + " · ")) ? title : "验收条件均已通过，请核对结果。";
  }
  // Structured planning and review streams are machine-readable, not chat replies.
  if (preview && t.phase === "implementing") return preview.length > 125 ? "…" + preview.slice(-125) : preview;
  return step?.title || "正在准备下一步…";
}

// Drop generated plan/review edges, retaining task IDs, join rules and selections.
export function teamNodes(t) {
  const work = tasks(t);
  const ids = new Set(work.map(s => s.id));
  return work.map(s => ({
    id: s.id, name: s.title, instruction: s.instruction || "", kind: s.kind,
    ...(s.skills?.length && {skills:[...s.skills]}),
    ...(s.mcp_servers?.length && {mcp_servers:[...s.mcp_servers]}),
    ...(s.write_scope?.length && {write_scope:[...s.write_scope]}),
    ...(s.mode && {mode:s.mode}),
    ...(t.reviewPolicy && { review_after:!!s.review_after }),
    provider: s.provider, ...(s.model && { model: s.model }), ...(s.effort && { effort: s.effort }),
    depends_on: (s.depends_on || []).filter(id => ids.has(id)),
    join_policy: s.join_policy || "all", ...(s.join_policy === "quorum" && { join_quorum: s.join_quorum }),
    ...(s.when && { when: { node_id: s.when.node_id, outcome: s.when.outcome } }),
  }));
}

function delegatedGroup(work, id) {
  const ids = new Set([id]);
  for (const parent of ids) for (const s of work) if (s.parent_node_id === parent) ids.add(s.id);
  return ids;
}

// A parent can own several levels of delegated tasks. Include the entire
// cascade both in the warning and in the checks applied to remaining edges.
export function removalError(nodes, id, work = nodes) {
  const group = delegatedGroup(work, id);
  if (work.some(s => s.id !== id && group.has(s.id) && (s.status !== "pending" || s.attempts?.length)))
    return "已有子任务开始执行，请先核对其结果，不能直接删除父任务。";
  if (nodes.length <= group.size) return "计划至少需要一个任务。";
  const conditional = new Set(nodes.filter(n => group.has(n.id) && n.when).map(n => n.id));
  const dependent = nodes.find(n => {
    if (group.has(n.id) || !n.depends_on.some(d => group.has(d))) return false;
    const votes = n.join_policy === "any" ? 1 : n.join_policy === "quorum" ? n.join_quorum : 0;
    return group.has(n.when?.node_id) || n.depends_on.some(d => conditional.has(d)) ||
      n.depends_on.filter(d => !group.has(d)).length < votes;
  });
  if (dependent) return `请先调整「${dependent.name}」的触发条件或汇合数量。`;
  return "";
}

function deleteAction(t, step) {
  if (tasks(t).length < 2 || t.reviewId === step.id || !["pending", "failed", "interrupted"].includes(step.status)) return "";
  const error = removalError(teamNodes(t), step.id, tasks(t));
  return error ? note(error) : taskAction("delete-node", "删除任务", step.id, "trash", "danger");
}

function writeWarning(team, ids) {
  if (!ids?.length) return "";
  const titles = ids.map(id => "「" + (team.steps.find(s => s.id === id)?.title || id) + "」").join("、");
  return titles + "已写入文件。旧结果将失效，已有文件不会自动撤销。请先核对变更，满足条件的任务会再次执行。";
}

export function taskEditImpact(team, task, remove) {
  const work = tasks(team);
  const group = delegatedGroup(work, task.id);
  const delegated = work.filter(n => n.id !== task.id && group.has(n.id) && ["pending", "interrupted"].includes(n.status));
  const affected = new Set([task.id, ...delegated.map(s => s.id)]);
  const downstream = work.filter(n => !affected.has(n.id) && n.depends_on?.some(d => affected.has(d)));
  const titles = list => list.map(n => "「" + n.title + "」").join("、");
  const conditional = downstream.filter(n => affected.has(n.when?.node_id) && !n.userSkipped);
  return [
    remove ? "任务将从本轮计划中移除，已产生的文件改动不会撤销。" : "任务会标记为手动跳过，不计入已完成项，已有文件改动会保留。",
    delegated.length && `一并${remove ? "移除" : "跳过"}子任务${titles(delegated)}。`,
    downstream.length && (remove ? `将重新连接${titles(downstream)}的依赖。` :
      `下游任务${titles(downstream)}将不再等待这项成果。`),
    !remove && conditional.length && `${titles(conditional)}依赖本任务的成功或失败结果，将不会触发。`,
    !remove && writeWarning(team, task.skipWriteIds),
    team.phase === "paused" ? "协作会保持暂停，直到你点击「继续执行」。" :
      team.phase === "blocked" ? "其余阻塞解除后将自动继续执行。" :
      live(team) ? "其他正在执行的任务会继续运行。" : "",
  ].filter(Boolean).join("\n");
}

// Match reopen() and downstream(): a conditional / previously inactive
// branch is reconsidered, not promised a run. Manual skips survive rework.
export function restartImpact(team, task) {
  const work = tasks(team);
  const affected = descendants(work, task.id);
  const rerun = [], resume = [], conditional = [], queued = [], kept = [], skipped = [], blocked = [];
  for (const s of work) {
    if (s.userSkipped) skipped.push(s);
    else if (affected.has(s.id)) {
        const dependsOnBranch = conditional.some(parent => s.depends_on.includes(parent.id));
        if (s !== task && (s.when || s.status === "skipped" || dependsOnBranch || s.join_policy === "any" || s.join_policy === "quorum"))
          conditional.push(s);
      else if (s.status === "pending") queued.push(s);
      else rerun.push(s);
    } else if (s.status === "interrupted") resume.push(s);
    else if (s.status === "pending") queued.push(s);
    else if (s.status === "completed") kept.push(s);
    else if (needsRetry(s)) blocked.push(s);
  }
  return { rerun, resume, conditional, queued, kept, skipped, blocked };
}

export function restartPreview(team, task) {
  const work = tasks(team);
  const groups = restartImpact(team, task);
  const row = (title, list) => list.length ?
    `<div><strong>${title}</strong>${list.map(s => "「" + esc(teamTaskName(work,s)) + "」").join("、")}</div>` : "";
  const active = [...groups.rerun, ...groups.resume, ...groups.conditional, ...groups.queued];
  const effects = [
    active.some(s => elevatedTask(team,s)) && "实施任务含 Full access",
    active.some(s => s.review_after) && "保留人工审核点",
    team.test && "重新运行项目测试", hasReview(team) && "重新验收",
    team.budget?.calls && `剩余 ${Math.max(0,team.budget.calls - (team.spent?.calls || 0))} 次模型调用`,
  ].filter(Boolean);
  return `<section class="tm-restart" aria-label="执行影响">
    ${row("重新执行", groups.rerun)}${row("恢复执行", groups.resume)}${row("重新判断条件", groups.conditional)}
    ${row("按依赖排队", groups.queued)}${row("保留成果", groups.kept)}${row("保持跳过", groups.skipped)}
    ${row("仍需处理", groups.blocked)}
    ${effects.length ? note(effects.join(" · ")) : ""}
    ${team.phase === "paused" ? note("确认后将结束暂停，继续整个协作。") : ""}
  </section>`;
}

function restartError(t) {
  if (t.budgetStop) return "请先调整协作预算。";
  if (hasPendingProofConfirm(t) || uncertainNodes(t).length) return "请先核对待确认的文件和写入结果。";
  if (pendingReplan(t)) return "请先处理待确认的重规划方案。";
}

const parallelHint = limit => `独立实施任务最多 ${limit || 3} 个并行，各用一份工作副本。合并前检查冲突，无法创建副本时改为串行。`;
const testTools = {auto:"自动检测项目",npm:"npm test",python:"Python · unittest",pytest:"Python · pytest",go:"Go · go test",cargo:"Rust · cargo test",dotnet:".NET · dotnet test",maven:"Java · Maven"};
const testLabel = t => testTools[t.testRunner] || testTools.npm;
function executionScope(t) {
  const permission = t.fullAccess ? "实施任务继承主会话 Full access。Gemini CLI 沿用项目权限，排查与验收不提权。" : "";
  if (t.reviewPolicy === "all") return permission + policyHints.all;
  if (t.parallelism === 1) return permission + "本轮逐项执行，并发上限为 1。";
  if (t.parallelWrites) return permission + parallelHint(t.parallelism);
  if (permission) return permission + "实施任务逐个执行。";
  return t.isolate ? "Git 项目可用副本并行实施。无法隔离时改为串行，冲突时整组不写回。" :
    `只读任务最多 ${t.parallelism || 3} 个并行。实施任务在项目目录中逐个执行。`;
}

const prefix = n => String(n).padStart(2, "0");
const taskLabel = s =>
  [name(s.provider), reported(s) || s.model, s.effort && s.effort !== "default" && s.effort,
    s.serialFallback ? "串行回退" : s.isolated && s.attempts?.at(-1)?.fullAccess ? "并行副本" : "",
    s.attempts?.at(-1)?.fullAccess ? "Full access" : s.isolated ? "隔离实施" : kindName(s)].filter(Boolean).join(" · ");
const streamable = s => Boolean(s && (isTask(s) || s.kind === "plan" || s.kind === "review" || s.kind === "test"));
// A mobile packet can precede the RPC that marks its task as running. Buffer
// just its latest preview. Only a running task in the accepted snapshot can
// render the text, and a retry does not inherit the previous attempt's text.
export function teamPreviews() {
  const cache = new Map();
  let owner;
  function sync(ctx) {
    if (owner !== ctx.id || !ctx.team || !dag(ctx.team)) cache.clear();
    owner = ctx.id;
    if (!ctx.team) return;
    for (const [id, item] of cache) {
      if (item.revision > ctx.revision) continue;
      const step = ctx.team.steps.find(s => s.id === id);
      const attempt = step?.attempts?.at(-1)?.attempt;
      if (step?.status !== "running" || !streamable(step) || (item.attempt != null && item.attempt !== attempt)) cache.delete(id);
      else item.attempt = attempt;
    }
    for (const step of ctx.team.steps) {
      if (step.status !== "running" || !streamable(step) || typeof step.preview !== "string" || !step.preview) continue;
      const attempt = step.attempts?.at(-1)?.attempt;
      const prior = cache.get(step.id);
      const value = step.preview.slice(-4000);
      if (!prior || prior.revision < ctx.revision || (prior.attempt != null && prior.attempt !== attempt) ||
          (prior.revision === ctx.revision && value.length > prior.value.length)) {
        if (!prior && cache.size >= maxSteps) {
          const oldest = cache.keys().next().value;
          if (oldest !== undefined) cache.delete(oldest);
        }
        cache.set(step.id, { revision: ctx.revision, attempt, value });
      }
    }
  }
  function receive(ctx, packet) {
    const id = packet.step_id;
    if (!ctx.team || !dag(ctx.team) || packet.id !== ctx.id || !Number.isSafeInteger(packet.revision) ||
        packet.revision < ctx.revision || typeof id !== "string" || id.length > 128 || typeof packet.preview !== "string") return;
    if (owner !== ctx.id) sync(ctx);
    const prior = cache.get(id);
    if ((!prior && cache.size >= maxSteps) || prior?.revision > packet.revision) return;
    cache.set(id, { revision: packet.revision, value: packet.preview.slice(-4000) });
    sync(ctx);
  }
  return { sync, receive, get:id => cache.get(id)?.value || "" };
}

function liveToolLine(s) {
  const tools = s.attempts?.at(-1)?.tools || [];
  if (!tools.length) return "";
  const running = tools.findLast(e => e.tool?.status === "running" || e.tool?.status === "pending");
  const latest = running || tools.at(-1);
  const label = latest?.text || "正在调用工具";
  const count = tools.length > 1 ? ` · 共 ${tools.length} 次工具` : "";
  return `<div class="tm-live-tools" data-active="${Boolean(running)}">${running ? '<i class="tm-pulse" aria-hidden="true"></i>' : icon("terminal", 13)}<span>${esc(label + count)}</span></div>`;
}

function streamSlot(s, mode = "full") {
  const isLog = s.kind === "test";
  const isMd = isTask(s);
  const initial = typeof s.preview === "string" && s.preview
    ? (isMd ? text(s.preview) : esc(s.preview))
    : "";
  return `<div class="tm-stream${mode === "card" ? " tm-card-stream" : ""}${isLog ? " tm-stream-log" : isMd ? " prose" : ""}" dir="auto" data-live-step="${esc(s.id)}" data-stream-kind="${esc(s.kind)}">${initial}</div>`;
}

function stepLeadText(summary, limit = 140) {
  const line = (summary || "").trim().split("\n", 1)[0].replace(/^#{1,6}\s+/, "")
    .replace(/\[([^\]\n]{1,180})\]\([^)\n]+\)/g, "$1").replace(/\*\*|\x60/g, "");
  return line.length > limit ? line.slice(0, limit) + "…" : line;
}

function inlineStepResult(s) {
  if (!isTask(s) || s.status !== "completed" || !s.summary) return "";
  const lead = stepLeadText(s.summary, 120) || "查看任务成果";
  return `<details class="tm-step-result" data-card-section="step-${esc(s.id)}"><summary><span dir="auto">${esc(lead)}</span><small>展开成果</small></summary><div class="tm-step-result-body prose" data-team-step="${esc(s.id)}">${text(s.summary)}</div></details>`;
}
function branchRule(step, parents) {
  const gate = parents.find(p => p.id === step.when?.node_id);
  return gate ? `仅在「${gate.title}」${step.when.outcome === "failed" ? "失败" : "成功"}时执行` : "";
}
export function taskContext(t, step, work) {
  const parents = work.filter(p => step.depends_on?.includes(p.id));
  if (step.resolvedBy) return "已由「" + (work.find(n => n.id === step.resolvedBy)?.title || step.resolvedBy) + "」处理";
  if (t.phase === "planned") return branchRule(step, parents);
  if (step.status !== "pending") return "";
  if (step.awaitingSubtasks) {
    const pending = parents.filter(p => p.parent_node_id === step.id && !["completed", "skipped"].includes(p.status));
    const failed = pending.filter(p => p.status === "failed");
    if (failed.length) return "已收到结果，子任务「" + failed.map(p => p.title).join("」「") + "」失败，等待处理";
    if (pending.length) return "已收到结果，等待子任务「" + pending.map(p => p.title).join("」「") + "」";
    return t.reviewId ? "已收到结果，等待子任务审核" : "已收到结果，等待继续协作";
  }
  if (t.phase === "paused") return t.budgetStop ? "预算已用完，等待调整" : "等待继续协作";
  if (t.reviewId) return "等待审核「" + (work.find(p => p.id === t.reviewId)?.title || t.reviewId) + "」";
  const reason = queueReason(t, step);
  if (reason) return reason;
  const waiting = parents.filter(p => !["completed", "skipped", "failed"].includes(p.status));
  const titles = list => list.slice(0, 2).map(p => "「" + teamTaskName(work, p) + "」").join("、") +
    (list.length > 2 ? "等 " + list.length + " 项" : "");
  const gate = parents.find(p => p.id === step.when?.node_id);
  if (gate && ["completed", "failed", "skipped"].includes(gate.status) && gate.status !== step.when.outcome)
    return "未命中条件，自动跳过";
  if (step.join_policy === "any" || step.join_policy === "quorum") {
    const needed = step.join_policy === "any" ? 1 : step.join_quorum;
    const left = needed - parents.filter(p => p.status === "completed" || p.userSkipped).length;
    if (left > 0) return waiting.length ? `还需 ${left} 项通过，等待${titles(waiting)}` : "未满足汇合条件";
  } else {
    if (waiting.length) return "等待" + titles(waiting);
    const failed = parents.filter(p => p.status === "failed" && p !== gate);
    if (failed.length) return "上游受阻 · " + titles(failed);
  }
  if (t.phase === "blocked") return "等待处理受阻任务";
  const active = work.filter(p => p.status === "running");
  if (active.length >= (t.parallelism || 3)) return "等待并发名额 · " + titles(active);
  return gate ? "条件已满足，等待派发" : "";
}

function taskRow(t, s, context, steer, number = "", title = s.title) {
  const running = s.status === "running";
  const planning = t.phase === "planned";
  const op = planning ? "edit-task" : "node-chat";
  const direct = steer && running && s.kind !== "test" && !s.awaitingMerge && Number.isInteger(s.attempts?.at(-1)?.attempt);
  const meta = planning ? taskLabel(s) : name(s.provider);
  const state = planning ? "编辑" : result(s);
  const liveBlock = running && !planning && streamable(s)
    ? `<div class="tm-task-live">${liveToolLine(s)}${streamSlot(s, "card")}</div>`
    : !planning && ["implementing", "testing", "reviewing", "blocked", "paused"].includes(t.phase)
      ? inlineStepResult(s)
      : "";
  return `<li class="tm-task-row" data-state="${esc(s.status)}">
    <div class="tm-task-head">
      <button type="button" class="tm-task-open" data-team-op="${op}" data-task="${esc(s.id)}">
        ${avatar(s.provider)}<span class="tm-task-copy">
          <span class="tm-task-line"><strong>${number ? `<b>${number}</b> ` : ""}${esc(title)}</strong><em class="tm-${tone(s)}">${esc(state)}</em></span>
          <small>${esc([meta, context, elevatedTask(t,s) && !meta.includes("Full access") && "Full access"].filter(Boolean).join(" · "))}</small>
          ${planning ? reason(s.reason) + (s.review_after ? `<small class="tm-review-tag">${icon("shield", 13)}${reviewLabel(s)}</small>` : "") : ""}
        </span>${direct ? "" : icon("right", 15)}
      </button>
      ${direct ? `<button type="button" data-do="team-instruct" data-task="${esc(s.id)}" aria-label="给「${esc(title)}」补充指令" aria-controls="prompt" class="tm-instruct">补充指令</button>` : ""}
    </div>
    ${liveBlock}
  </li>`;
}

function liveTasks(t, steer) {
  if (t.phase === "analyzing") {
    const planStep = t.steps.find(s => s.round === t.round && s.kind === "plan" && s.status === "running");
    return planStep ? `<ul class="tm-workers">${taskRow(t, planStep, "", false)}</ul>` : "";
  }
  const activeStage = ["testing", "reviewing"].includes(t.phase)
    ? t.steps.find(s => s.round === t.round && s.kind === (t.phase === "testing" ? "test" : "review") && s.status === "running")
    : undefined;
  const stageHtml = activeStage ? `<ul class="tm-workers">${taskRow(t, activeStage, "", steer)}</ul>` : "";
  const all = tasks(t);
  if (!all.length) return stageHtml;
  const rows = list => `<ul class="tm-workers">${list.map(s => taskRow(t, s, taskContext(t, s, all), steer, "", teamTaskName(all, s))).join("")}</ul>`;
  if (activeStage) {
    return stageHtml + `<details class="tm-other-tasks" data-card-section="stage-tasks"><summary>本轮任务成果 · ${all.length} 项</summary>${rows(all)}</details>`;
  }
  if (all.length <= 6) return rows(all);
  const focus = all.filter(s => ["running", "interrupted", "failed"].includes(s.status));
  const nearby = all.filter(s => s.status === "pending").slice(0, Math.max(1, 4 - focus.length));
  const visible = new Set([...focus, ...nearby]);
  const rest = all.filter(s => !visible.has(s));
  return rows(all.filter(s => visible.has(s))) + (rest.length ?
    `<details class="tm-other-tasks" data-card-section="other"><summary>其余 ${rest.length} 项任务</summary>${rows(rest)}</details>` : "");
}

const elevatedTask = (t,s) => t.fullAccess && s.kind === "write" && s.provider !== "gemini" && (!s.mode || s.mode==="full");
const correction = {sending:"等待本轮确认",sent:"本轮已接收",queued:"等待本轮结束后续跑",
  restarting:"正在中断并续跑",continued:"已交给续跑任务",interrupted:"已中断，等待恢复"};

// Lay out each topological level on its own row. Non-adjacent dependencies
// pass around the outside of the cards. Only this viewport pans on phones.
export function teamFlow(t) {
  const steps = t.steps.filter(s => s.round === t.round);
  const lookup = new Map(steps.map(s => [s.id,s]));
  const nodes = steps.map(s => ({...s, depends_on:(s.depends_on || []).filter(id => lookup.has(id))}));
  const rows = levels(nodes), positions = new Map();
  const lanes = Math.max(1,...rows.map(r => r.length));
  const hasRules = nodes.some(s => s.when || ["any", "quorum"].includes(s.join_policy));
  const bw = 134, bh = hasRules ? 106 : 86, dy = bh + 40, dx = 144, width = Math.max(272,lanes * dx + 14), height = rows.length * dy - 24;
  const numbers = new Map(tasks(t).map((s,i) => [s.id,prefix(i+1)]));
  const running=nodes.filter(s=>s.status==="running");
  const reasons=new Map(nodes.map(s=>[s.id,queueReason(t,s)]));
  const queued=s=>reasons.get(s.id);
  const waitingReason=nodes.map(queued).find(Boolean);
  rows.forEach((row,i) => row.forEach((s,k) => positions.set(s.id,{
    x:(width-row.length*dx)/2+k*dx+5, y:8+i*dy, level:i
  })));
  const edges = nodes.flatMap(s => s.depends_on.map((id,index) => {
    const a=positions.get(id), b=positions.get(s.id);
    const x=a.x+bw/2, y=a.y+bh, tx=b.x+bw*(index+1)/(s.depends_on.length+1);
    const ty=b.y, outside=x>width/2 ? width-5 : 5;
    const d=b.level === a.level+1 ? `M${x} ${y} C${x} ${y+23} ${tx} ${ty-23} ${tx} ${ty-5}` :
      `M${x} ${y} v12 H${outside} V${ty-16} H${tx} V${ty-5}`;
    const from=lookup.get(id);
    const state=s.status === "skipped" ? "muted" : t.reviewId === id || queued(s) ? "hold" :
      s.status === "running" ? "moving" : from.status === "completed" ? "passed" : "";
    return `<g class="${state}"><path d="${d}"/><path d="M${tx-3} ${ty-8} l3 4 3 -4"/></g>`;
  })).join("");
  const cards = nodes.map(s => {
    const {x,y}=positions.get(s.id);
    const waiting = t.reviewId === s.id;
    const status = waiting ? "待审核" : queued(s) ? "排队中" : s.status === "pending" && s.review_after ? "需审核" : result(s);
    const label = s.kind === "plan" ? "规划" : s.kind === "review" ? "验收" : s.kind === "test" ? "测试" : numbers.get(s.id);
    const hint = s.when ? numbers.get(s.when.node_id) + (s.when.outcome==="failed"?" 失败":" 成功") :
      s.depends_on.length > 1 && ["any","quorum"].includes(s.join_policy) ? joinName(s) : "";
    const title = [s.title,targetLabel(s),hint,reviewLabel(s),queued(s)].filter(Boolean).join(" · ");
    return `<button type="button" data-team-op="node-chat" data-task="${esc(s.id)}" title="${esc(title)}"
      class="tm-box tm-${waiting ? "warn" : tone(s)}" data-current="${waiting || s.status==="running"}"
      style="left:${x}px;top:${y}px;width:${bw}px;height:${bh}px">
      <span class="tm-flow-status">${esc(label)}<b>${s.status==="running"?'<i class="tm-pulse"></i>':""}${esc(status)}</b></span>
      <strong>${esc(s.title)}</strong><small>${avatar(s.provider)}${esc(name(s.provider))}${elevatedTask(t,s)?icon("shield",13):""}</small>
      ${hint ? `<span class="tm-flow-rule">${esc(hint)}</span>` : ""}
    </button>`;
  }).join("");
  const hasDone = nodes.some(n => n.status === "completed" || n.status === "failed");
  const workCount = tasks(t).length;
  return `<div class="tm-flow-head"><strong>第 ${t.round} 轮 · ${esc(headline(t))}</strong>
    <div class="tm-flow-tools">
    ${workCount >= 2 ? button("compare","并排对比","layers","tm-link") : ""}
    ${hasDone ? button("playback","只读回放","restore","tm-link") : ""}
    ${button("node-workspaces","调试工作区","folder","tm-link")}</div></div>
    ${running.length>1 ? note(running.length+" 项正在并行 · 并发上限 "+(t.parallelism||3)) : ""}
    ${waitingReason ? note(waitingReason) : t.fullAccess || t.parallelWrites ? note(executionScope(t)) : ""}
    ${nodes.some(n=>n.excludedFolders) ? note("隔离副本已跳过 "+Math.max(...nodes.map(n=>n.excludedFolders||0))+" 个私有或缓存目录，合并时不会写入这些目录。") : ""}
    <div class="tm-flow-port" aria-label="任务流转图"><div class="tm-flow-board" style="width:${width}px;height:${height}px">
    <svg aria-hidden="true" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${edges}</svg>
    ${cards}</div></div>${note("点击任务查看指令、对话和变更。")}${timeline(t)}${versions(t)}`;
}

export function nodeThread(t,s,retryReviewer=false,routes=false) {
  const parents = t.steps.filter(p => s.depends_on?.includes(p.id));
  const context = isTask(s) && s.round === t.round && t.phase !== "planned" ? taskContext(t,s,tasks(t)) : "";
  const instruction = s.instruction || (s.kind==="plan" ? t.goal : s.kind==="review" ?
    t.criteria.map(c => c.title).join("\n") : "");
  const messages = (s.messages || []).filter((m,i,list) => !(i === list.length-1 &&
    m.role === "assistant" && s.summary?.startsWith(m.text)));
  return `<div class="tm-thread-head">${button("flow","流程","back","tm-link")}
    <div>${avatar(s.provider)}<strong>${esc(s.title)}</strong><span class="tm-${tone(s)}">${esc(result(s))}</span></div>
    ${note([targetLabel(s), elevatedTask(t,s) ? "Full access" : isTask(s) ? kindName(s) : ""].filter(Boolean).join(" · "))}</div>
    ${nodeDelivery(s)}
    ${inputSummary(t,s)}
    ${s.serialReason ? note(s.serialReason) : ""}
    ${s.when ? note(branchRule(s,parents)) : parents.length > 1 && isTask(s) ? note("上游条件 · " + joinName(s)) : ""}
    ${context ? note(context) : ""}
    ${isTask(s) ? note([s.mode|| (elevatedTask(t,s)?"继承 Full access":kindName(s)),s.effort&&"Thinking · "+s.effort,
      s.isolated?"隔离副本":s.serialFallback?"串行执行":"",s.changes?.conflicts?"存在合并冲突，请查看节点变更":""].filter(Boolean).join(" · ")) : ""}
    ${s.provider==="claude" ? note(s.attempts?.at(-1)?.route ? routeSummary(s.attempts.at(-1).route) :
      "派发模型 · " + (s.model || "跟随本机配置") + "　CLI 回报 · " + (reported(s) || "尚未记录") + "　实际后端 · 未知") : ""}
    ${recoveryBox(t, s)}
    ${diagnosticCard(t, s.diagnostic)}
    ${s.parent_node_id ? note("委派子任务 · 第 " + Number(s.depth || 1) + " 层 · 父任务「" + (t.steps.find(n => n.id === s.parent_node_id)?.title || s.parent_node_id) + "」") : ""}
    ${mailboxView(t, s.id)}
    ${s===reviewNode(t) ? `<div class="tm-actions">${reviewerAction(t,retryReviewer,routes)}${routes && t.phase==="needs_fix" ? button("checks","处理验收项","check") : ""}</div>` : ""}
    ${s.reviewSourceId ? note("复验沿用「"+(t.steps.find(n=>n.id===s.reviewSourceId)?.title || s.reviewSourceId)+"」的 Agent 和模型") : ""}
    ${s.assignedCheck ? `<section class="tm-order">${note("接手验收项 · "+s.assignedCheck.title)}${quote(s.assignedCheck.evidence)}</section>` : ""}
    ${instruction ? `<section class="tm-order">${note(s.kind==="review"?"验收条件":s.kind==="plan"?"协作目标":"任务指令")}${quote(instruction)}${reason(s.reason)}</section>` : ""}
    ${parents.length ? `<details data-inputs="${esc(s.id)}"><summary>上游交接 · ${parents.length} 项</summary>${parents.map(p =>
       `<strong>${esc(p.title)}</strong>${p.summary && p.status === "completed" ? deliverable(p) : note(result(p))}`).join("")}</details>` : ""}
    ${messages.map(m=>`<div class="tm-speech ${m.role==="user"?"tm-user":""}">${note([m.role==="user"?"你":name(m.provider || s.provider),
      correction[m.steering]].filter(Boolean).join(" · "))}${quote(m.text)}</div>`).join("")}
    ${s.status === "running" ? liveToolLine(s) : ""}
    ${s.summary ? `<section class="tm-answer">${note(targetLabel(s))}${deliverable(s)}</section>` :
      s.status==="running" && streamable(s) ? `<div class="tm-answer">${note("实时输出")}${streamSlot(s)}</div>` : ""}
    ${reviewHistory(s)}
    ${s.attempts?.some(a => a.tools_truncated) ? note("部分工具调用记录已省略。") : ""}
    ${nodeHistory({...s, attempts:(s.attempts || []).map(a=>({...a,tools_truncated:false}))})}
    <div class="tm-actions">${s.status==="running" ? "" : stepActions(t,s)}</div>`;
}

function dependencyLabel(node, numbers) {
  const deps = (node.depends_on || []).map(parent => numbers.get(parent)).join("、");
  const condition = node.when ? ` · ${numbers.get(node.when.node_id)} ${node.when.outcome === "failed" ? "失败" : "成功"}时` :
    node.depends_on?.length > 1 ? " · " + joinName(node) : "";
  return deps ? "接收 " + deps + condition : "";
}

// The plan uses the same task rows as execution. Only the detail panel draws edges.
export function teamGraph(t, canAssign = automatic(t)) {
  const nodes = teamNodes(t);
  if (!nodes.length) return "";
  const lookup = new Map(tasks(t).map(s => [s.id, s]));
  const groups = levels(nodes);
  const numbers = new Map(groups.flat().map((s, i) => [s.id, prefix(i + 1)]));
  const list = groups.map(group => `<div class="tm-layer">
    ${group.length > 1 ? `<small>同层 ${group.length} 项</small>` : ""}
    <ul class="tm-workers">${group.map(node => {
      const step = lookup.get(node.id);
      return taskRow(t, step, dependencyLabel(node, numbers), false, numbers.get(step.id));
    }).join("")}</ul></div>`).join("");
  const review = hasReview(t) ? `<div class="tm-tail">${icon("shield", 15)}<div>${t.test ? "项目测试 → " : ""}独立验收 · ${esc(targetLabel(t.reviewer))}
    ${reason(t.reviewReason)}</div>${canAssign && t.phase === "planned" ? link("edit-reviewer", "调整验收者") : ""}</div>` :
    t.test ? `<div class="tm-tail">${icon("terminal", 15)}<div>项目测试</div></div>` : "";
  return `<div class="tm-plan-list" aria-label="任务分工">${list}${review}${t.phase === "planned" ? planScope(t, nodes) : ""}</div>`;
}

function planScope(t, nodes) {
  const writes = nodes.filter(n => n.kind === "write").length;
  return note((writes ? `${writes} 项实施任务可修改项目文件。` : "本轮任务只读。") + executionScope(t)) +
    (t.test ? note("项目测试仍需在电脑上确认。") : "") +
    (hasReview(t) ? note(reviewScope(t.reviewer.provider)) : "") +
    (t.criteria?.length ? `<details class="tm-section" data-card-section="criteria"><summary>验收条件 · ${t.criteria.length} 项</summary>
      <ul class="tm-criteria">${t.criteria.map(c => `<li>${esc(c.title)}</li>`).join("")}</ul></details>` : "");
}

export function planDispatchError(ctx, team, nodes) {
  if (!ctx.workspace) return "请先检查项目授权。";
  if (!nodes.length) return "请先添加任务。";
  if (team.test && !ctx.canTest) return "本次计划包含项目测试，请在桌面端确认执行。";
  const usable = available(ctx);
  const missing = nodes.find(node => !usable.includes(node.provider));
  if (missing) return `请为「${missing.name}」选择可用的 Agent。`;
  if (ctx.teamAuto && hasReview(team) && !usable.includes(team.reviewer.provider)) return "请先调整独立验收者，选择可用的 Agent。";
}

function outcomeLine(step, label) {
  const lead = stepLeadText(step.summary, 180);
  return `<button type="button" class="tm-result" data-team-op="node-chat" data-task="${esc(step.id)}">
    <span><strong>${esc(label)}</strong><small dir="auto">${esc(lead || "查看任务记录")}</small></span>${icon("right", 15)}</button>`;
}

function outcomeCard(step, label) {
  return `<article class="tm-outcome-card" data-team-step="${esc(step.id)}">
    <header class="tm-outcome-head">${avatar(step.provider)}<div><strong>${esc(label)}</strong><small>${esc(targetLabel(step))}</small></div>
      <button type="button" class="tm-link" data-team-op="node-chat" data-task="${esc(step.id)}">详情${icon("right", 14)}</button></header>
    <div class="tm-outcome-body prose" dir="auto">${step.summary ? text(step.summary) : note("查看任务记录")}</div>
  </article>`;
}

function deliverySummary(t, work) {
  const all = t.steps.filter(isTask);
  const label = s => s.round === t.round ? teamTaskName(work, s) : "第 " + s.round + " 轮 · " + s.title;
  const outputs = work.filter(s => s.status === "completed");
  const past = all.filter(s => s.round < t.round && s.status === "completed");
  const remaining = all.filter(s => s.userSkipped || (s.round === t.round && !s.resolvedBy && !["completed","skipped"].includes(s.status)));
  const recovered = work.filter(s => s.resolvedBy);
  const files = all.filter(s => s.changes?.count);
  const tests = t.steps.find(s => s.round === t.round && s.kind === "test");
  const preview = t.preview_checks?.at(-1);
  const criteria = t.criteria.filter(c => c.id !== "host-test");
  const open = criteria.filter(c => issue(c) || c.status === "unverified");
  const verification = [
    tests?.passed !== undefined ? result(tests) : t.test ? "测试未完成" : "",
    hasReview(t) && criteria.length && `验收 ${criteria.filter(passed).length}/${criteria.length} 通过`,
    preview && (preview.passed ? "最近预览通过" : "最近预览未通过"),
  ].filter(Boolean).join(" · ");
  const rest = (id, name, list, render) => list.length ?
    `<details class="tm-outcomes" data-card-section="${id}"><summary>${name} · ${list.length} 项</summary>${list.map(render).join("")}</details>` : "";
  const output = s => ["ready", "needs_fix"].includes(t.phase) ? outcomeCard(s, label(s)) : outcomeLine(s, label(s));
  const file = s => `<button type="button" class="tm-link" data-do="node-changes" data-node="${esc(s.id)}">${icon("file", 14)}${esc(label(s))} · ${s.changes.unmerged ? "未合并" : "变更"} ${Number(s.changes.count)} 个文件</button>`;
  if (t.tournament) {
    const canPick = ["ready", "paused", "blocked", "accepted"].includes(t.phase);
    const grouped = new Map();
    for (const node of work) {
      const key = node.status === "completed" && node.patchGroup || node.id;
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(node);
    }
    const card = (s) => {
      const isWinner = t.tournamentWinner === s.id;
      const dur = s.attempts?.at(-1)?.work_duration_ms ?? s.attempts?.at(-1)?.duration_ms;
      const durText = typeof dur === "number" ? `${(dur / 1000).toFixed(1)}s` : "";
      const ch = s.changes;
      const statText = ch ? `变更 ${Number(s.snapshotCount ?? ch.count ?? 0)} 文件${ch.truncated ? "（差异已节选）" : ` (+${Number(ch.added || 0)} / −${Number(ch.removed || 0)})`}` : "暂无变更记录";
      return `<div class="tm-perm-row" data-tournament-cand="${esc(s.id)}">
        <div><strong>${isWinner ? "🏆 " : ""}${esc(label(s))}</strong>
        <small>${esc([targetLabel(s), result(s), durText, statText, s.snapshotComplete === false ? "仅保留补丁" : ""].filter(Boolean).join(" · "))}</small>
        ${candidateEvidence(s, true)}
        ${(t.blindVerdict?.scores || []).filter(v => v.node === s.id).map(v => note((v.sharedWith ? "相同补丁共用评分 " : "匿名评审 ") + v.score + "/100 · " + v.reason)+reviewChecks(t,v)).join("")}
        ${t.tournamentParts?.[s.id] ? note("已选用 " + t.tournamentParts[s.id] + " 个文件") : ""}</div>
        <div class="tm-actions">
          ${ch?.count ? `<button type="button" class="tm-link" data-do="node-changes" data-node="${esc(s.id)}">${icon("file", 14)}查看差异</button>` : ""}
          ${taskAction("node-chat", "详情", s.id, "right", "quiet")}
          ${isWinner
            ? `<span class="pill">${t.tournamentParts ? "组合主方案" : "已写入主项目"}</span>${t.tournamentReceipt ? taskAction("undo-winner", "撤销采纳", s.id, "", "soft") : ""}`
            : canPick && s.status === "completed" && s.snapshotDigest
              ? taskAction("select-winner", t.tournamentWinner ? "改用此方案" : "采纳写入项目", s.id, "check", t.tournamentWinner ? "soft" : "primary")
              : ""}
        </div></div>`;
    };
    const cards = [...grouped.values()].map(group => {
      if (group.length === 1) return card(group[0]);
      const main = group.find(s => s.id === t.tournamentWinner) || group.find(s => s.candidateTest?.status === "passed") || group[0];
      return card(main) + `<details class="tm-outcomes" data-card-section="duplicates-${esc(main.id)}">
        <summary>另有 ${group.length - 1} 份相同补丁 · 查看各自的测试与用量</summary>
        ${group.filter(s => s !== main).map(card).join("")}</details>`;
    }).join("");
    return `<section class="tm-delivered" aria-label="同题竞速对比">
      ${note(t.tournamentParts ? "已按文件合并。原有测试结果仅对应各自的候选方案。" : t.tournamentWinner ? "已将所选方案写入主项目工作区，可随时查看其他候选方案的差异记录。" : "各参赛模型已在独立隔离副本完成同一目标，主项目尚未改动，请对比后择优采纳。")}
      ${t.tournamentReceipt ? verificationDetails(t) + taskAction("verify-winner", "重新验证主项目", t.tournamentWinner, "check", "soft") : ""}
      ${tournamentAdvice(t)}
      ${t.blindVerdict ? note(t.blindVerdict.notice) : ""}
      ${!t.tournamentWinner && work.some(s => s.status === "completed" && !s.snapshotDigest) ? note("旧方案缺少完整性记录，请重新竞速后再采纳。") : ""}
      ${cards}
      ${t.spent?.calls ? note(`累计调用 ${t.spent.calls} 次 · 已报告 ${Number(t.spent.tokens || 0).toLocaleString()} Token`) : ""}
    </section>`;
  }
  return `<section class="tm-delivered" aria-label="交付摘要">
    ${remaining.length ? `<div class="tm-remaining"><strong>未完成项</strong>${remaining.map(s =>
      taskAction("node-chat", label(s) + " · " + result(s), s.id, "right", "tm-link")).join("")}</div>` : ""}
    ${recovered.map(s => `<div class="tm-remaining">${taskAction("node-chat", label(s) + " · " + taskContext(t,s,work), s.id, "check", "tm-link")}</div>`).join("")}
    ${outputs.slice(0, 3).map(output).join("")}
    ${rest("outcomes", "其余成果", outputs.slice(3), output)}
    ${rest("previous", "此前各轮成果", past, output)}
    ${files.length ? `<div class="tm-file-links">${files.slice(0, 3).map(file).join("")}</div>` + rest("changes", "其余变更", files.slice(3), file) : ""}
    ${verification ? `<div class="tm-remaining">${link("checks", verification, "review")}</div>` : note("本轮没有测试或验收记录。")}
    ${open.length ? note("待处理 · " + open.map(c => c.title).join("、")) : ""}
    ${t.spent?.calls ? note(`累计调用 ${t.spent.calls} 次 · 已报告 ${Number(t.spent.tokens || 0).toLocaleString()} Token` +
      (t.spent.unknown ? ` · ${t.spent.unknown} 次用量不全` : "")) : ""}
  </section>`;
}

export function teamCard(t, preview = "", canAssign = t?.routing === "auto", retryReviewer = false, routes = false, steer = false, accountAccess = false, bindings = []) {
  if (!t) return "";
  const {work, fraction, exceptions, manual, failed, interrupted} = teamProgress(t);
  const faces = assigning(t) ? avatar(t.lead.provider) :
    [...new Set([t.lead.provider, ...(work.length ? work.map(s => s.provider) : [t.writer.provider]), ...(hasReview(t) ? [t.reviewer.provider] : [])])].slice(0, 3).map(avatar).join("");
  const incomplete = manual || failed || interrupted || (t.phase === "accepted" && t.steps.some(s => s.userSkipped));
  const state = t.tournament && t.tournamentWinner ?
    (t.winnerTest?.status === "passed" && t.winnerTest.deliveredAt ? "good" : "warn") :
    live(t) ? "live" : incomplete || ["needs_fix", "blocked","awaiting_review"].includes(t.phase) ? "warn" :
    ["accepted", "ready"].includes(t.phase) ? "good" : "";
  const total = t.steps.filter(x => x.round === t.round);
  const legacy = !dag(t);
  const done = total.filter(x => x.status === "completed" || x.status === "skipped").length;
  const progress = legacy ? (total.length ? `${done} / ${total.length} 步` : "") : fraction ? `已完成 ${fraction} 项` : "";
  const delivered = ["accepted", "ready", "needs_fix", "cancelled"].includes(t.phase) ||
    (t.tournament && ["paused", "blocked"].includes(t.phase) && work.some(s => s.status === "completed" && s.snapshotDigest));
  const showTasks = !legacy && ["implementing", "testing", "reviewing", "blocked", "paused"].includes(t.phase) &&
    (work.length > 0 || t.steps.some(s => s.round === t.round && s.status === "running"));
  const output = legacy && ["ready", "needs_fix"].includes(t.phase) &&
    t.steps.findLast(s => s.kind === "write" && s.status === "completed" && s.summary);
  const plan = t.phase === "planned" ? teamGraph(t, canAssign) : "";
  const review = t.steps.find(s => s.kind==="review" && s.round===t.round && reported(s));
  const reviewer = !plan && automatic(t) && !assigning(t) && work.length && hasReview(t) ?
    `<div class="tm-reviewer">${icon("shield", 15)}独立验收 · ${esc(targetLabel(review || t.reviewer))}</div>` : "";
  const gate = checkpoint(t);
  const info = !gate && !hasPendingProofConfirm(t) && !(t.phase === "blocked" && t.diagnostic) &&
    !(showTasks && ["implementing", "testing", "reviewing"].includes(t.phase)) && !(!legacy && delivered && ["accepted","ready"].includes(t.phase));
  const heading = dag(t) && t.phase === "accepted" ? (t.tournament ? verificationTitle(t) : incomplete ? "协作结束 · 有未完成项" : "已交付") : headline(t);
  return `<section class="team-card" aria-label="协作进度">
    <button type="button" data-team-op="fold" aria-expanded="true" class="tm-fold">
      <span class="tm-faces">${faces}</span><strong class="tm-${state}" role="status">${live(t) ? '<i class="tm-pulse"></i>' : ""}${esc(heading)}</strong>
      <span class="tm-round">第 ${esc(t.round)} 轮</span><span class="tm-end">${progress}</span>${icon("drop", 16)}
    </button>
    <div class="tm-brief">
      ${!legacy && exceptions ? `<div class="tm-exceptions ${incomplete ? "tm-warn" : ""}">${esc(exceptions)}</div>` : ""}
      ${info ? `<div class="tm-summary" dir="auto">${esc(summary(t, preview))}</div>` : ""}
      ${proofConfirmationBanner(t)}${uncertainBanner(t)}${replanProposalsView(t)}${gate}
      ${t.phase === "blocked" ? diagnosticCard(t, t.diagnostic) : ""}${routingNote(t)}
      ${plan && work.length > 6 ? `<details class="tm-large-plan" data-card-section="plan"><summary>查看 ${work.length} 项任务分工</summary>${plan}</details>` : plan}
      ${showTasks || (!legacy && t.phase === "analyzing") ? liveTasks(t, steer) : ""}
      ${output ? deliverable(output) : !legacy && delivered && t.steps.some(isTask) ? deliverySummary(t, work) : ""}
      ${accountAccess && !legacy && !t.fullAccess && ["planned","paused","blocked","awaiting_review","needs_fix"].includes(t.phase) &&
         total.some(n=>["codex","claude","gemini","antigravity"].includes(n.provider) && n.kind!=="plan" && ["pending","failed","interrupted"].includes(n.status))
        ? '<div class="tm-actions"><button type="button" class="soft" data-do="node-accounts">分配节点账号'+(bindings.length ? ' · 已绑定 '+bindings.length+' 项' : '')+'</button></div>' : ""}
      ${bindings.length ? '<div class="tm-reviewer">'+bindings.map(a=>esc((total.find(s=>s.id===a.node_id)?.title || "历史节点")+" · 账号 "+a.account_id.slice(0,8))).join(" / ")+'</div>' : ""}
      ${reviewer}${cardActions(t, retryReviewer, routes)}
    </div>
  </section>`;
}

function criterion(x, focus, verify, route, steps = []) {
  const glyph = passed(x) ? "check" : x.status === "pending" ? "restore" : "info";
  const linkedStep = (x.node_id ? steps.find(s => s.id === x.node_id) : null)
    || (x.blueprint_node_id ? steps.find(s => s.id.endsWith("-task-" + x.blueprint_node_id) || s.id === x.blueprint_node_id) : null);
  const linkedBadge = linkedStep
    ? `<span class="pill" style="margin-left:6px;font-size:11px">关联节点：${esc(linkedStep.title)}${linkedStep.attempts?.length > 1 ? ` · 已返工 ${linkedStep.attempts.length - 1} 次` : ""}</span>`
    : "";
  return `<details data-check="${esc(x.id)}" class="tm-check tm-${tone(x)}" ${x === focus ? "open" : ""}>
    <summary>${icon(glyph, 17)}<span><strong>${esc(x.title)}</strong>${linkedBadge}<small>${checks[x.status]}</small></span>${icon("drop", 15)}</summary>
    <div class="tm-evidence">${quote(x.evidence || (x.status === "pending" ? "等待本轮复核。" : "暂无验证证据。"))}
      <div class="tm-actions">${route ? button("resolve-check","交给节点定向返工","dag","tm-link",`data-criterion="${esc(x.id)}"`) : ""}
      ${x.status === "unverified" && x.id !== "host-test" && verify ? button("verify", "手动核对", "check", "tm-link", `data-criterion="${esc(x.id)}"`) : ""}</div>
    </div></details>`;
}
export function teamChecks(t, retryReviewer=false, routes=false) {
  if (t.tournament) return tournamentAdvice(t) + tasks(t).map(s => role(s.title, s) + candidateEvidence(s)).join("");
  const items = t.criteria;
  const focus = items.find(c => c.status === "failed") || items.find(issue) || items.find(c => c.status === "unverified");
  const tested = t.steps.filter(s => s.kind === "test");
  const manual = items.filter(c => c.status === "manual").length;
  const reworkAttempts = t.steps.filter(s => s.kind === "write" || s.kind === "inspect").reduce((acc, s) => acc + Math.max(0, (s.attempts?.length || 0) - 1), 0);
  const verify = t.phase === "needs_fix";
  return `<section><div class="tm-heading">验收条件${t.blueprintMode === "strict" ? '<span class="pill completed" style="margin-left:6px">严格按蓝图执行</span>' : ""}<span class="tm-end tm-note">${items.length ? count(t) : ""}${reworkAttempts ? ` · 返工 ${reworkAttempts} 次` : ""}</span></div>
    <div class="tm-meter" aria-hidden="true">${items.map(x => `<span class="tm-${tone(x)}"></span>`).join("")}</div></section>
    ${routes && hasVerdict(t) ? `<div class="tm-actions">${reviewerAction(t,retryReviewer,routes)}${verify && !canRepair(t) ? recheck(t) : ""}</div>` : ""}
    <div class="tm-list">${items.length ? items.map(x => criterion(x, focus, verify, routes && canRoute(t,x), t.steps || [])).join("") : note("尚未生成验收条件。")}</div>
    ${manual ? note(`其中 ${manual} 项由你手动确认。`) : ""}
    <section class="tm-section"><div class="tm-heading">验证范围</div>
    ${!hasReview(t) ? note("未开启独立验收，任务完成后自动交付。") :
      assigning(t) ? note("主模型正在选择独立验收者。") :
      note("独立复核 · " + targetLabel(reviewNode(t) || t.reviewer)) + reason(t.reviewReason) + note(reviewScope(t.reviewer.provider)) + reviewerAction(t,retryReviewer)}
    ${!t.test ? note("未启用本机测试。") : !tested.length ? note(testLabel(t) + " 尚未执行。") :
      tested.map(s => `<details class="tm-test" data-test="${esc(s.id)}"><summary>第 ${esc(s.round)} 轮 · ${esc(testLabel(t))} · ${result(s)}</summary>${quote(s.summary || "暂无测试输出。")}</details>`).join("")}
    ${t.preview_checks?.length ? `<div class="tm-heading">桌面预览证据 · ${t.preview_checks.length} 条</div>` + t.preview_checks.slice(-4).reverse().map(p =>
      `<div class="tm-note">${esc((p.passed ? "✓ 通过" : "✕ 未通过") + (p.viewport ? " · " + p.viewport : "") + (p.url ? " · " + p.url : "") + " — " + p.summary)}</div>`).join("") : ""}
    </section>
    ${t.phase === "blocked" ? quote(summary(t)) : ""}
    ${verify ? `<div class="tm-actions">${canRepair(t) ? fix(t) : routes && hasVerdict(t) ? "" : recheck(t)}</div>` : t.phase === "ready" ? acceptAction(t) : ""}`;
}

function role(label, target) {
  return `<div class="tm-role">${avatar(target.provider)}<strong>${esc(label)}</strong>
    <span>${name(target.provider)}${target.model ? " · " + esc(target.model) : ""}${target.effort ? " · " + esc(target.effort) : ""}</span></div>`;
}
function stepActions(t, s) {
  if (!dag(t) || !isTask(s) || s.round !== t.round || closed(t) || s.awaitingSubtasks) return "";
  if (editable(t,s)) {
    return taskAction("edit-task", "编辑任务", s.id, "settings") +
      (t.phase === "paused" ? taskAction("skip-node", "跳过任务", s.id, "right") : "") + deleteAction(t, s);
  }
  if (live(t)) {
    return (s.status === "pending" && !s.attempts?.length ? deleteAction(t, s) : "") +
      button("pause-adjust", "暂停后调整", "stop");
  }
  if (t.phase === "awaiting_review") {
    return t.reviewId === s.id
      ? reviewButtons(s)
      : deleteAction(t, s);
  }
  if (s.status === "failed" && s.resolvedBy)
    return ["blocked","paused","ready","needs_fix"].includes(t.phase) ? taskAction("replay-preview", "重放预览", s.id, "retry") : "";
  if (["blocked","paused"].includes(t.phase) && ["pending","failed","interrupted"].includes(s.status))
    return taskAction("redirect", "改派或补充指令", s.id, "model") +
      taskAction("skip-node", t.phase === "blocked" ? "跳过并继续" : "跳过任务", s.id, "right") +
      deleteAction(t, s) +
      (["failed","interrupted"].includes(s.status) ? taskAction("replay-preview", "重放预览", s.id, "retry") : "");
  if (s.status !== "completed") return "";
  return taskAction("followup", "追加消息", s.id, "chats") +
    taskAction("replay-preview", "重放预览", s.id, "retry") +
    (canRepair(t) && s.kind === "write" ? taskAction("fix-task", "交回此任务修复", s.id, "retry") : "");
}

function handoff(s, focus, titles, team, retryReviewer, routes) {
  const parents = (s.depends_on || []).map(id => titles.get(id) || id);
  // The workflow view's truncation note assumes 100 calls. Team snapshots
  // have a smaller, variable budget and can omit older tool payloads.
  const attempts = (s.attempts || []).map(a => ({ ...a, tools_truncated: false }));
  const buttons = s===reviewNode(team) ? reviewerAction(team,retryReviewer,routes) : stepActions(team, s);
  const messages = (s.messages || []).filter((m, i, list) =>
    !(i === list.length - 1 && m.role === "assistant" && s.summary?.startsWith(m.text)));
  return `<details class="tm-point" data-step="${esc(s.id)}" ${s === focus ? "open" : ""}>
    <summary>${avatar(s.provider)}<span><strong>${esc(s.title)}</strong><small>${esc(isTask(s) ? taskLabel(s) : targetLabel(s))}</small></span>
    <span class="tm-state tm-${s.passed === false ? "warn" : tone(s)}">${result(s)}</span>${icon("drop", 15)}</summary>
    <div class="tm-handoff">${parents.length ? note("接收自 " + parents.join("、")) : ""}
      ${reason(s.reason)}
      ${reviewHistory(s)}
      ${s.instruction ? `<div class="tm-instruction">${esc(s.instruction)}</div>` : ""}
      ${messages.map(m => `<div class="tm-msg">${note(m.role === "user" ? "你" : name(m.provider || s.provider))}${quote(m.text)}</div>`).join("")}
      ${s.status === "running" ? liveToolLine(s) : ""}
      ${s.summary ? deliverable(s) : s.status === "running" && streamable(s) ? streamSlot(s) :
        note(s.status === "pending" ? "等待执行。" : s.status === "skipped" ? result(s) : "尚无交接摘要。")}
      ${buttons ? `<div class="tm-actions">${buttons}</div>` : ""}
      ${s.attempts?.some(a => a.tools_truncated) ? note("部分工具调用记录已省略。") : ""}
      ${nodeHistory({ ...s, attempts })}</div></details>`;
}
export function teamHandoffs(t, canAssign = automatic(t), retryReviewer = false, routes = false) {
  const titles = new Map(t.steps.map(s => [s.id, s.title]));
  const focus = reviewStep(t) || current(t);
  let round;
  const timeline = t.steps.map(s => {
    let header = "";
    if (round !== s.round) {
      round = s.round;
      const extra = t.amendments?.find(a => a.round === round);
      header = `<div class="tm-round-title">第 ${esc(round)} 轮${extra ? (extra.scope === "check" ? " · 只补验" : " · 修改并补验") : ""}</div>` +
        (extra ? quote(extra.prompt) : "");
    }
    return header + handoff(s, focus, titles, t, retryReviewer, routes);
  }).join("");
  const plan = t.phase === "planned";
  const toolbar = canRevise(t) ? `<div class="tm-actions">${plan ? primary("confirm-plan", "确认执行", "check") : note("可修改未开始的任务，保存后仍需手动继续。")}
    ${button("add-task", "添加任务", "plus", "soft", tasks(t).length >= maxSteps ? "disabled" : "")}
    ${plan && canAssign && hasReview(t) ? link("edit-reviewer", "调整验收者") : ""}</div>` : "";
  const roles = assigning(t) ? note(hasReview(t) ? "任务执行者与独立验收者将在规划完成后显示。" : "任务执行者将在规划完成后显示。") :
    (automatic(t) ? "" : role(dag(t) ? "默认实施" : "实现", t.writer)) + (hasReview(t) ? role("独立验收", t.reviewer) : "");
  const settings = `<div class="tm-list">${role("主会话", t.lead)}${roles}
    ${dag(t) ? note(executionScope(t)) : ""}
    ${note(t.auto ? (t.autoRepairs ? "已自动修复一次。" : "首次验收失败时自动修复一次。") : "修复前由你确认。")}
    ${canRepair(t) ? button("assign", "改派修复任务", "model") : ""}
    ${!closed(t) ? button("cancel", "取消协作", "", "danger") : ""}</div>`;
  return `${checkpoint(t, true)}${routingNote(t)}${toolbar}
    <details class="tm-section" data-team-handoffs ${dag(t) ? "" : "open"}><summary>交接记录 · ${t.steps.length} 步</summary>
      <div class="tm-track">${timeline || note("尚无交接记录。")}</div></details>
    <details class="tm-section" data-team-settings><summary>分工与权限 · ${policies[t.reviewPolicy] || "成员"}</summary>${settings}</details>`;
}

function changes(t, workspace) {
  const writers = t.steps.filter(s => s.kind === "write" && s.summary);
  return `<section><div class="tm-heading">项目变更</div>${workspace ?
    note("Git 对比包含当前项目的全部工作区修改，也可能包含协作开始前的改动。") + primary("review", "打开 Git 差异", "review") :
    note("当前项目不可用，请检查电脑上的项目授权。")}</section>
    ${writers.length ? `<section class="tm-section"><div class="tm-heading">实现摘要</div>${writers.map(s =>
      `<details class="tm-test" data-write="${esc(s.id)}" ${s === writers.at(-1) ? "open" : ""}><summary>第 ${esc(s.round)} 轮 · ${esc(s.title)}</summary>${deliverable(s)}</details>`).join("")}</section>` : ""}
    ${link("team", "查看交接记录", "dag")}`;
}

export function teamImpact(t, scope) {
  const planning = t.phase === "planned";
  const messages = [
    ["check", planning ? "原计划会保留在交接记录中。" : "保留原始需求、已有修改和交接记录。"],
    ...(live(t) ? [["stop", dag(t) ? "确认后会中断所有正在执行的任务，重新分析补充要求。" :
      "确认后会中断当前步骤，重新分析补充要求。"]] : []),
    scope === "check" ? ["shield", t.criteria.length ? "只增加验收条件，本轮不安排修改。" : "原任务仍会执行，新增要求仅用于验收。"] :
      ["file", planning ? "主会话将结合原始目标和历次补充要求生成新计划，等你确认后再执行。" :
        automatic(t) && !t.confirmPlan ? "主模型将重新分工，按原项目授权直接执行，实施任务可以修改文件。" :
        dag(t) ? "主会话会重新规划受影响的任务，等你确认后再执行。" :
        "交给 " + name(t.writer.provider) + " 调整受影响的部分。"],
    ...(hasReview(t) || scope === "check" ? [["review", (automatic(t) && scope !== "check" ? "新计划的验收者" : name(t.reviewer.provider)) + " 将复核新增条件和原有要求。"]] : []),
  ];
  return messages.map(([glyph, text]) => `<div>${icon(glyph, 16)}<span>${esc(text)}</span></div>`).join("");
}


const $ = id => document.getElementById(id);
const available = ctx => ctx.agents.filter(a => a.available && Object.hasOwn(agents, a.id)).map(a => a.id);
const participants = ctx => available(ctx).filter(id => !ctx.team?.agents || ctx.team.agents.some(a => a.provider === id));
const option = (id, label, value) => `<option value="${esc(id)}" ${id === value ? "selected" : ""}>${esc(label)}</option>`;
const reviewerFrom = node => ({provider:node.provider, from_node_id:node.id});
export function routeField(team, nodes, field, title, fallback, selected = "") {
  const order = tasks(team);
  const choices = [{id:"",label:fallback,detail:""}, ...nodes.map(s=>({
    id:s.id, label:prefix(order.indexOf(s)+1)+" · "+s.title,
    detail:kindName(s)+" · "+targetLabel(s),provider:s.provider
  }))];
  const label = c => (c.provider ? avatar(c.provider) : "")+'<span>'+esc(c.label)+
    (c.detail ? '<small>'+esc(c.detail)+'</small>' : "")+'</span>';
  const current=choices.find(c=>c.id===selected) || choices[0];
  return '<div class="tm-route-field"><div class="tm-heading">'+esc(title)+'</div>'+
    '<input type="hidden" name="'+esc(field)+'" value="'+esc(current.id)+'">'+
    '<details><summary aria-label="'+esc(title+"，"+current.label)+'">'+label(current)+icon("drop",17)+'</summary>'+
    (nodes.length>4 ? '<input type="search" aria-label="搜索节点或模型" placeholder="搜索节点、Agent 或模型">' : "")+
    '<div class="tm-route-list">'+choices.map(c=>'<button type="button" data-route-id="'+esc(c.id)+
      '" aria-pressed="'+(c===current)+'">'+label(c)+icon("check",17)+'</button>').join("")+
    '<p class="tm-note" hidden>没有匹配的节点</p></div></details></div>';
}
function bindRoutes(dialog) {
  for (const root of dialog.querySelectorAll(".tm-route-field")) {
    const details=root.querySelector("details"), header=root.querySelector("summary");
    const input=root.querySelector('input[type="hidden"]'), search=root.querySelector('input[type="search"]');
    const choices=[...root.querySelectorAll("[data-route-id]")];
    if (search) search.oninput=()=>{
      const term=search.value.trim().toLowerCase();
      for (const row of choices) row.hidden=!row.textContent.toLowerCase().includes(term);
      root.querySelector("p").hidden=choices.some(row=>!row.hidden);
    };
    for (const row of choices) row.onclick=()=>{
      input.value=row.dataset.routeId;
      header.replaceChildren(...[...row.children].slice(0,-1).map(el=>el.cloneNode(true)),header.lastElementChild);
      header.setAttribute("aria-label",root.querySelector(".tm-heading").textContent+"，"+row.textContent);
      for (const other of choices) other.setAttribute("aria-pressed",String(other===row));
      if(search) { search.value=""; search.oninput(); }
      details.open=false;
      header.focus({preventScroll:true});
      input.dispatchEvent(new Event("change",{bubbles:true}));
    };
  }
}
const instructions = label => `<label class="tm-input">${esc(label)}（可选）
  <textarea name="instructions" rows="2" maxlength="4000" placeholder="补充要求或需要重点检查的内容"></textarea></label>`;
function routingPrompt(dialog) {
  const prompt = dialog.querySelector('[name="instructions"]')?.value.trim();
  return prompt ? {prompt} : {};
}
const roleFields = '<div class="tm-picker"></div><div class="tm-picker"></div><div class="tm-note" data-review-scope></div>';
const autoDescription = "主模型自动拆解目标，为每项任务选择 Agent。";
const autoDispatch = "生成计划后按项目授权直接执行。";

export function executionPreview(options) {
  const parallel = (options.parallelWrites || options.isolate) && options.parallelism !== 1;
  return [
    options.confirmPlan && "确认计划",
    options.reviewPolicy === "all" ? "逐项执行并审核" : parallel ? "可并行实施" : "逐项实施",
    options.reviewPolicy === "key" && "关键节点审核",
    options.test && "项目测试（电脑确认）",
    options.independentReview && "独立验收",
    "交付",
  ].filter(Boolean).join(" → ");
}

function defaultsBanner(defaults, enabled = true) {
  const configured = Object.entries(defaults?.models || {});
  const locked = defaults?.lock_in_dag !== false;
  return `<div class="tm-options tm-defaults-box">
    ${configured.length
      ? `<label><input type="checkbox" name="useAgentDefaults"${enabled ? " checked" : ""}>本轮遵循各 Agent 全局默认模型${locked ? "（已锁定，控 Token）" : "（优先推荐）"}</label>
         ${note("当前全局默认：" + configured.map(([p, m]) => name(p) + " → " + (m || "CLI 默认")).join(" · "))}`
      : note("未配置各 Agent 全局默认模型，自动协作将按任务自由挑选模型。")}
    <div class="tm-actions"><button type="button" class="tm-link" data-do="open-agent-defaults">${icon("settings", 14)}设置各 Agent 默认模型</button></div>
  </div>`;
}

export function teamSetup(ctx, prompt = "", reuse = "") {
  const goal = `<label class="tm-goal">协作目标<textarea rows="3" placeholder="希望完成什么？">${esc(prompt)}</textarea></label><div data-pb-slot hidden></div>`;
  const tournamentBox = ctx.workspace ? `<div class="tm-options tm-tournament-box">
    <label><input type="checkbox" name="tournament">🏆 同题多模型竞速（多个模型在独立 Worktree 并行解同一题，对比后择优合入）</label>
    <div data-tournament-slots hidden></div>
    <div data-candidate-check hidden></div>
  </div>` : "";
  const test = ctx.canTest && ctx.workspace;
  const advanced = `<div class="tm-options">
    ${ctx.teamAuto ? `<label><input type="checkbox" name="independentReview">完成后进行独立验收（额外调用模型核验）</label>` : ""}
    <label><input type="checkbox" name="auto">首次验收或测试失败时自动修复一次</label>
    <label><input type="checkbox" name="isolate"${ctx.parallel ? " checked" : ""}><span data-isolate-label>${ctx.parallel ? "自动并行实施" : "使用隔离副本并行实施"}</span></label>
    ${ctx.limits ? `<label class="tm-input">并发上限<select name="parallelism">${[1,2,3,4,5,6,7,8].map(n=>option(n,n+" 个任务",3)).join("")}</select></label>` : ""}
    ${ctx.advanced ? '<details class="dag-limits"><summary>运行预算</summary>'+budgetFields()+'</details>' : ""}
    ${note(ctx.parallel ? (ctx.limits ? "审核点单独运行。无法隔离时回退到串行。" : parallelHint()) + (ctx.advanced?"普通目录跳过浏览器资料和依赖目录。触碰已有 Git 改动时需人工核对。":"")+"Full access 仍可访问副本外文件。" : executionScope({ isolate:true }))}
    <label><input type="checkbox" name="test" ${test ? "" : "disabled"}>运行项目测试${ctx.limits ? "" : " npm test"}</label>
    ${test && ctx.limits ? `<label class="tm-input" data-runner hidden>测试工具<select name="testRunner">${Object.entries(testTools).map(([id,label])=>option(id,label,"auto")).join("")}</select></label>` : ""}
    ${note(test ? "每次执行测试前都要在电脑上确认。自动检测只运行一个匹配的工具。" : "请选择项目，手机需在电脑上获得该项目的「编辑与终端」权限。")}</div>`;
  if (!ctx.teamAuto) return goal + tournamentBox +
    note("主会话先拆分任务并推荐分工，你可以调整每个任务的模型和依赖。确认后才会执行。") +
    role("主会话", ctx.lead) +
    `<div class="tm-roster">${available(ctx).map(p => `<span>${mark(p, 15)}${name(p)}</span>`).join("")}</div>` +
    roleFields + advanced;
  return `${goal}${tournamentBox}<section class="tm-route">
      ${role("自动分工", ctx.lead)}
      <div class="tm-note" data-routing>${autoDescription}</div>
      <div class="tm-preview" data-pipeline role="status">${executionPreview(teamOptions(ctx, {isolate:!!ctx.parallel}))}</div>
      ${ctx.full ? `<div class="tm-options tm-elevated"><label><input type="checkbox" name="inherit" checked>实施节点继承 Full access</label>
        ${note("Codex、Claude 与 Antigravity 可运行命令、联网和修改项目外文件。包括重做和改派。Gemini CLI 保留项目权限。排查和验收不提权。")}</div>` :
        `<div class="tm-access">${icon("shield", 16)}<span>实施任务可修改「${esc(ctx.workspaceName || "所选项目")}」中的文件，不继承 Full access。</span></div>`}
    </section>
    <div class="tm-options tm-confirm"><label><input type="checkbox" name="confirmPlan">执行前确认计划</label>
      <div class="tm-note" data-dispatch>${autoDispatch}</div></div>
    <details class="tm-advanced"><summary>${icon("settings", 16)}高级编排<span data-selected></span>${icon("drop", 16)}</summary>
      <div class="tm-options">${reuse}
        <div class="tm-actions"><button type="button" class="tm-link" data-do="open-playbooks">${icon("layers", 14)}从蓝图库选择</button></div>
      </div>
      ${ctx.teamReview ? `<label class="tm-input tm-policy">审核策略<select name="reviewPolicy">
        ${Object.entries(policies).map(([id,title]) => option(id,title,"auto")).join("")}
        </select><small data-policy-hint>${policyHints.auto}</small></label>` : ""}
      <div class="tm-options"><label><input type="checkbox" name="manual">手动指定默认实施方和验收者</label>
        <div data-roles hidden>${roleFields}</div></div>${advanced}${defaultsBanner(ctx.agentDefaults)}</details>`;
}

// An older host must always receive the explicit roster and use plan review.
// The historical "auto" setting means one repair, independent of routing.
/** @param {any} ctx @param {Record<string, any>} [opts] @param {any} [targets] */
export function teamOptions(ctx, { manual, confirmPlan, auto, test, isolate, testRunner, parallelism, reviewPolicy = "auto", independentReview = undefined, useAgentDefaults = true } = {}, targets) {
  /** @type {Record<string, any>} */
  const options = { orchestration:"dag", auto:!!auto, isolate:!ctx.parallel && !!isolate && reviewPolicy !== "all", test:!!test && !!ctx.canTest,
    ...(typeof independentReview === "boolean" && {independentReview}),
    ...(ctx.parallel && {parallelWrites:isolate !== false && reviewPolicy !== "all"}),
    ...(ctx.limits && {parallelism:reviewPolicy === "all" ? 1 : Number(parallelism || 3)}),
    ...(ctx.limits && test && ctx.canTest && {testRunner:testRunner || "auto"}),
    ...(ctx.teamReview && {reviewPolicy}),
    ...(useAgentDefaults === false && {useAgentDefaults:false}) };
  if (ctx.teamAuto && !manual) return { ...options, routing:"auto", confirmPlan:!!confirmPlan };
  const candidates = [targets.writer, targets.reviewer, ctx.lead].filter(Boolean);
  const savedDefaults = useAgentDefaults !== false ? (ctx.agentDefaults?.models || {}) : {};
  const agents = available(ctx).map(provider => {
    const model = candidates.find(x => x.provider === provider)?.model || savedDefaults[provider];
    return { provider, ...(model && { model }) };
  });
  return { ...options, ...(ctx.teamAuto && confirmPlan === false ? {confirmPlan:false} : {}), ...targets, agents };
}

// All team roles use the session model catalog. Only this form's target changes.
export function roleTarget(initial, provider, model) {
  /** @type {Record<string, any>} */
  const target = { provider, ...(model && { model }) };
  if (initial.effort && initial.provider === provider && (initial.model || "") === (model || ""))
    target.effort = initial.effort;
  return target;
}
function rolePicker(root, slot, title, providers, initial, chooseModel) {
  root.dataset.teamRole = slot;
  const provider = providers.includes(initial.provider) ? initial.provider : providers[0];
  let target = roleTarget(initial, provider, provider === initial.provider ? initial.model : "");
  root.innerHTML = '<div class="tm-heading">'+esc(title)+'</div>'+
    '<button type="button" class="tm-pick-model" aria-haspopup="dialog"></button>';
  const trigger = root.querySelector("button");
  function paint() {
    const id = target.provider;
    const label = !id ? "暂无可用 Agent" : target.model || (id==="claude" ? "跟随本机 Claude Code 配置" : "默认模型");
    trigger.disabled = !id;
    trigger.setAttribute("aria-label",title+"，"+name(id)+"，"+label+"，选择模型");
    trigger.innerHTML = (id ? avatar(id) : "")+'<span><strong>'+esc(label)+'</strong><small>'+
      esc([name(id),target.effort].filter(Boolean).join(" · "))+'</small></span>'+icon("drop",16);
  }
  paint();
  trigger.onclick = () => chooseModel({
    title, providers, trigger, selected:{ provider:target.provider, model:target.model || "" },
    apply(id,model) {
      if (!trigger.isConnected || !providers.includes(id)) return;
      target = roleTarget(initial,id,model);
      paint();
      trigger.dispatchEvent(new Event("change",{bubbles:true}));
    }
  });
  return () => ({...target});
}

export function createTeamUI({ get, command, rpc, start, review, chooseModel, nodeOptions, templates, readTemplate, notify, syncFiles }) {
  const narrow = matchMedia("(max-width: 1079px)");
  const panel = document.createElement("aside");
  panel.id = "team-panel";
  panel.setAttribute("aria-label", "协作详情");
  panel.innerHTML = `<header>${Object.entries(tabs).map(([key, title]) => button(key, title, "", "tm-tab")).join("")}
    ${closeButton("close")}</header><div class="tm-pending"></div><div class="tm-content"></div>`;
  const content = panel.querySelector(".tm-content");
  const steerBar = document.createElement("section");
  steerBar.className = "tm-steer";
  steerBar.hidden = true;
  panel.append(steerBar);
  const drafts = new Map();
  function taskPicker(title,initial,kind,providers=participants(get()),previous=initial) {
    const root=dialog.querySelector(".tm-picker");
    const pick=rolePicker(root,"task",title,providers,initial,chooseModel);
    const ctx=get();
    if (!ctx.advanced) return pick;
    const box=document.createElement("div");
    box.className="dag-controls";
    root.append(box);
    let token=0, waiting=false, effort=initial.effort, mode=previous.mode, error="";
    function load() {
      const {provider,model}=pick(), ticket=++token;
      const write=kind()==="write";
      if (write && isReadonlyAgent(provider)) {
        waiting = false;
        error = "只读扩展适配器不支持写入型任务，请改选排查（inspect）或切换其他 Agent。";
        box.innerHTML = note(error);
        return;
      }
      waiting=true; error="";
      box.innerHTML=note("正在检查模型能力…");
      nodeOptions({provider,model,workspace_id:ctx.workspace}).then(data=>{
        if(ticket!==token || !root.isConnected)return;
        const modes=data.modes.filter(m=>!m.elevated);
        const elevated=write && ctx.team?.fullAccess && data.modes.some(m=>m.elevated);
        const inherit=elevated?"继承 · Full access":"跟随项目默认";
        const changed=mode && mode!=="full" && write && !modes.some(m=>m.id===mode);
        const controls=(name,label,choices,selected)=>'<label class="tm-input">'+label+
          '<select aria-label="'+label+'" name="'+name+'">'+choices.map(m=>option(m.id,m.name,selected)).join("")+'</select></label>';
        const choices=[{id:"",name:inherit},...modes];
        const preferred=changed ? modes[0]?.id : mode==="full"?"":mode||"";
        box.innerHTML=(write?controls("nodeMode","工作模式",choices,preferred):"")+
          (data.efforts.length>1?controls("nodeEffort","Thinking",data.efforts,effort||"default"):note("思考强度跟随模型"))+
          (changed?note("原工作模式在当前 Agent 不可用，已选项目权限，请核对后保存。"):"");
        const update=()=>{
          if(write) mode=/** @type {HTMLSelectElement | null} */ (box.querySelector('[name="nodeMode"]'))?.value;
          effort=/** @type {HTMLSelectElement | null} */ (box.querySelector('[name="nodeEffort"]'))?.value;
        };
        update();
        box.onchange=update;
        waiting=false;
        dialog.dispatchEvent(new Event("change"));
      }).catch(()=>{
        if(ticket!==token||!root.isConnected)return;
        waiting=false;
        error="读取模型能力失败，保留原设置，请重试。";
        box.innerHTML='<button type="button" class="soft">重新读取模型能力</button>';
        /** @type {HTMLElement} */ (box.firstChild).onclick=load;
        validate();
      });
    }
    root.querySelector(".tm-pick-model").addEventListener("change",()=>{
      effort=pick().effort;
      load();
    });
    dialog.querySelector('[name="kind"]')?.addEventListener("change",load);
    load();
    const read=()=>{
      const {provider,model}=pick();
      return {provider,...(model&&{model}),...(effort&&effort!=="default"&&{effort}),
        ...(kind()==="write"&&mode&&mode!=="full"&&{mode})};
    };
    read.issue=()=>waiting?"正在检查模型能力…":error;
    return read;
  }
  let selectedStep, draftKey, sendError, posting = false;
  function locate() {
    const port = content.querySelector(".tm-flow-port");
    const node = port?.querySelector('[data-current="true"]') || port?.querySelector(".tm-box.tm-good:last-child") || port?.querySelector(".tm-box");
    if (!node) return;
    node.scrollIntoView({inline:"center",block:"center"});
  }
  function updateComposer(ctx, step) {
    const attempt = step?.attempts?.at(-1);
    const active = ctx.steer && step && step.kind !== "test" && step.round === ctx.team.round &&
      step.status === "running" && !step.awaitingMerge && live(ctx.team) && Number.isInteger(attempt?.attempt);
    const key = step && JSON.stringify([ctx.id, step.round, step.id]);
    const draft = drafts.get(key);
    if (!active && !draft) {
      steerBar.hidden = true;
      draftKey = undefined;
      return;
    }
    const token = teamStepToken(ctx.team, step);
    if (key !== draftKey) {
      sendError = undefined;
      steerBar.innerHTML = `<textarea rows="2" aria-label="节点纠偏指令" placeholder="给当前 Agent 补充指令…"></textarea>
       <div><select aria-label="纠偏方式"><option value="" disabled hidden>重新选择发送方式</option>
       <option value="live">本轮实时发送</option><option value="queue">本轮结束后继续</option>
       <option value="restart">中断并继续</option></select>
       ${button("steer","发送","send","primary")}</div><small role="status"></small>`;
      draftKey = key;
      const box = steerBar.querySelector("textarea"), mode = steerBar.querySelector("select");
      box.value = draft?.text || "";
      const edit = rebind => {
        sendError = undefined;
        const old = drafts.get(key);
        // Typing never transfers a previous attempt's draft to its replacement.
        if (box.value) drafts.set(key, { text: box.value, delivery: mode.value,
          token: !rebind && old ? old.token : steerBar.dataset.token });
        else drafts.delete(key);
        if (drafts.size > 48) drafts.delete(drafts.keys().next().value);
        refreshComposer();
      };
      box.oninput = () => edit(false);
      mode.onchange = () => edit(true);
      box.onkeydown = event => {
        if (event.key === "Enter" && !event.isComposing && (event.metaKey || event.ctrlKey)) {
          event.preventDefault(); steerBar.querySelector("button").click();
        }
      };
      steerBar.dataset.token = "";
    }
    steerBar.hidden = false;
    const mode = steerBar.querySelector("select");
    const stale = !!draft && draft.token !== token;
    const preferred = attempt?.liveSteer ? "live" : "queue";
    mode.options[1].disabled = !attempt?.liveSteer;
    if (stale) mode.value = "";
    else if (draft?.delivery) mode.value = draft.delivery;
    else if (steerBar.dataset.token !== token || !mode.value) mode.value = preferred;
    mode.disabled = !active;
    steerBar.dataset.token = token;
    const waiting = step.messages?.some(m=>["queued","sending","restarting"].includes(m.steering));
    const size = draft?.text.trim().length || 0;
    const unavailable = mode.value === "live" && !attempt?.liveSteer;
    steerBar.querySelector("button").disabled = !!(posting || !ctx.online || !active || stale || unavailable ||
      !mode.value || waiting || !size || size > 4000);
    steerBar.querySelector("small").textContent = !active ? "任务已停止或结束。草稿未发送，可复制或清空。" :
      stale ? "任务已重试或改派。要把草稿交给当前执行者，请重新选择发送方式。" :
      size > 4000 ? `已输入 ${size} / 4000 字，请缩短后再发送。草稿已保留。` :
      !ctx.online ? "等待重新连接电脑" : sendError || (unavailable ? "当前不支持实时发送，请选择其他方式。" :
      waiting ? "指令已提交，等待当前任务处理。" :
      mode.value === "live" ? "实时发送。若本轮结束前未接收，将自动续跑。" :
      mode.value === "queue" ? "等本轮完成再续跑，完成纠偏后才交接下游。" :
      "仅中断此任务并带上补充指令续跑，已执行的操作不会回滚。");
  }
  function refreshComposer() {
    const ctx = get();
    updateComposer(ctx,ctx.team?.steps.find(s => s.id===selectedStep));
  }
  async function sendCorrection() {
    if (!draftKey || posting || !get().online || steerBar.hidden) return;
    const key = draftKey, draft = drafts.get(key);
    refreshComposer();
    if (!draft || key !== draftKey || steerBar.querySelector("button").disabled) return;
    const step = get().team.steps.find(s => s.id === selectedStep);
    const request = {action:"steer",node_id:selectedStep,prompt:draft.text.trim(),
      delivery:steerBar.querySelector("select").value,attempt:step.attempts.at(-1).attempt};
    sendError = undefined;
    posting = true;
    refreshComposer();
    try {
      if (await command(request) && drafts.get(key) === draft) {
        drafts.delete(key);
        if (key === draftKey) steerBar.querySelector("textarea").value = "";
      }
    } catch (e) {
      if (key === draftKey) sendError = e.message;
      notify(e.message);
    } finally {
      posting = false;
      refreshComposer();
    }
  }
  const pendingApprovals = panel.querySelector(".tm-pending");
  const sheet = document.createElement("dialog");
  sheet.id = "team-sheet";
  sheet.setAttribute("aria-label", "协作详情");
  const dialog = document.createElement("dialog");
  dialog.id = "team-dialog";
  dialog.setAttribute("aria-labelledby", "tm-heading");
  document.body.append(sheet, dialog);
  let tab = "flow", last = "", session, folded = false, prior, pending = false, action, lastReview, cardPhase;
  const sections = new Set();
  document.addEventListener("toggle", event => {
    const el = event.target;
    if (!(el instanceof HTMLDetailsElement) || !el.dataset.cardSection || !el.closest(".team-card") || !el.isConnected) return;
    if (el.open) sections.add(el.dataset.cardSection);
    else sections.delete(el.dataset.cardSection);
  }, true);
  const streams = teamPreviews();
  const streamPaint = new WeakMap();
  function drawStream(el, force = false) {
    const value = streams.get(el.dataset.liveStep);
    const state = streamPaint.get(el) || { text: "", nextPaint: 0, timer: undefined };
    if (!force && state.text === value && (value ? el.childNodes.length > 0 : !el.textContent)) return;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
    const kind = el.dataset.streamKind;
    const useMd = (kind === "write" || kind === "inspect") &&
      Boolean(value) && (Boolean(el.firstElementChild) || /[\x60*#|\[<>]|^\s*(?:-|\d+\.) /m.test(value));
    if (useMd) {
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      if (!force && now < state.nextPaint) {
        if (!state.timer) {
          state.timer = setTimeout(() => {
            state.timer = undefined;
            if (el.isConnected) drawStream(el, true);
          }, Math.max(16, state.nextPaint - now));
          streamPaint.set(el, state);
        }
        return;
      }
      clearTimeout(state.timer);
      state.timer = undefined;
      patchMarkdown(el, value);
      state.nextPaint = now + (value.length > 3000 ? 180 : 90);
    } else {
      clearTimeout(state.timer);
      state.timer = undefined;
      if (el.textContent !== value) el.textContent = value;
    }
    state.text = value;
    streamPaint.set(el, state);
    if (bottom) el.scrollTop = el.scrollHeight;
  }
  function preview(packet) {
    streams.receive(get(), packet);
    const log = document.querySelector("#page .chat-log");
    const stickLog = Boolean(log && log.scrollHeight - log.scrollTop - log.clientHeight < 32);
    for (const el of /** @type {NodeListOf<HTMLElement>} */ (document.querySelectorAll("[data-live-step]"))) {
      if (el.dataset.liveStep === packet.step_id) drawStream(el);
    }
    if (stickLog && log) log.scrollTop = log.scrollHeight;
  }
  const wbHost = () => !narrow.matches ? /** @type {HTMLElement | null} */ (document.querySelector("#workbench-dock [data-wb-team-host]")) : null;
  const opened = () => panel.isConnected && (sheet.open || panel.parentNode === $("shell") || Boolean(panel.closest("#workbench-dock")));
  // A modal phone sheet makes the underlying composer inert. Keep the same
  // one-shot approval controls reachable while following a delegated task.
  function syncApprovals() {
    const markup = sheet.open ? $("approvals")?.innerHTML || "" : "";
    if (pendingApprovals.innerHTML !== markup) pendingApprovals.innerHTML = markup;
  }
  // Android adjusts the bottom edge as its keyboard opens. Keep the header
  // fixed until the window width changes, as in the Agent settings sheet.
  function pinTop(el) {
    const { clientWidth, clientHeight } = document.documentElement;
    if (el.open && el.dataset.width === String(clientWidth)) return;
    el.dataset.width = String(clientWidth);
    el.style.setProperty("--tm-top", Math.round(Math.max(clientHeight * .08, clientHeight - 810)) + "px");
  }
  window.addEventListener("resize", () => {
    if (sheet.open) pinTop(sheet);
    if (dialog.open) pinTop(dialog);
  });
  function place() {
    if (narrow.matches) {
      sheet.append(panel);
      if (!sheet.open) { pinTop(sheet); sheet.showModal(); }
    } else {
      if (sheet.open) sheet.close();
      const dockHost = wbHost();
      if (dockHost) dockHost.append(panel);
      else $("shell").append(panel);
    }
    syncApprovals();
  }
  narrow.addEventListener("change", () => { if (opened()) place(); });
  window.addEventListener("ade-sidepanel", (/** @type {any} */ e) => {
    if (e.detail !== "team" && !(e.detail === "workbench" && wbHost()) && opened()) hide();
  });
  function hide() {
    if (!opened()) return;
    if (sheet.open) sheet.close();
    panel.remove();
    prior?.focus?.({ preventScroll: true });
    prior = null;
    last = "";
  }
  function dismiss() {
    action = undefined;
    if (dialog.open) dialog.close();
    delete dialog.dataset.setup;
    dialog.onchange = null;
    dialog.oninput = null;
    dialog.replaceChildren();
  }
  function close() { dismiss(); hide(); }
  function back() {
    // A model or blueprint picker can sit above this still-live form.
    if (document.querySelector("#modal[open]")) return false;
    if (exitChart()) return true;
    if (dialog.open) {
      const route = /** @type {HTMLDetailsElement | null} */ (dialog.querySelector(".tm-route-field details[open]"));
      if (route) { route.open=false; return true; }
      if (!pending) dismiss();
      return true;
    }
    if (!opened() || document.querySelector("dialog[open]:not(#team-sheet)")) return false;
    if (selectedStep) { open("flow"); return true; }
    hide();
    return true;
  }
  // Key disclosures by their record, not by row position. A repair can append
  // several steps while an earlier tool or acceptance item is being inspected.
  function key(el) {
    if (el.matches(".dag-time,.dag-versions,.dag-versions details")) return el.className+"/"+el.querySelector("summary").textContent.split(" · ")[0];
    const data = el.dataset;
    if (data.seq) return "tool/" + el.closest("[data-attempt]")?.dataset.attempt + "/" + data.seq;
    return JSON.stringify(data);
  }
  function syncTabs(team) {
    const checksVisible = showChecks(team);
    if (tab === "checks" && !checksVisible) tab = "flow";
    for (const b of /** @type {NodeListOf<HTMLElement>} */ (panel.querySelectorAll(".tm-tab"))) {
      if (b.dataset.teamOp === "checks") b.hidden = !checksVisible;
      b.setAttribute("aria-pressed", String(b.dataset.teamOp === tab));
    }
  }
  function paint() {
    const ctx = get();
    const { team, workspace, teamAuto } = ctx;
    if (!team || !opened()) return;
    syncTabs(team);
    const step = team.steps.find(s => s.id === selectedStep);
    if (!step) selectedStep = undefined;
    updateComposer(ctx,step);
    const unifiedFlow = () => (team.tournament && ["ready", "accepted", "paused", "blocked"].includes(team.phase)
      && tasks(team).some(s => s.status === "completed" && s.snapshotDigest) ? deliverySummary(team, tasks(team)) : "") +
      (dag(team) ? teamFlow(team) : "") +
      teamHandoffs(team, teamAuto, ctx.retryReviewer, ctx.routes) +
      (ctx.advanced ? `<details class="tm-section" data-team-budget ${team.budgetStop ? "open" : ""}><summary>运行预算与用量</summary>${consumption(team)}</details>` : "");
    const html = step ? nodeThread(team,step,ctx.retryReviewer,ctx.routes) : tab === "flow" ? unifiedFlow() :
      tab === "diff" ? changes(team, workspace) : teamChecks(team,ctx.retryReviewer,ctx.routes);
    if (last === html) {
      for (const el of content.querySelectorAll("[data-live-step]")) drawStream(el);
      return;
    }
    const initial = !last;
    const pan = !initial && chartState(content);
    const stick = step && !initial && content.scrollHeight - content.scrollTop - content.clientHeight < 50;
    const states = new Map();
    if (last) for (const d of content.querySelectorAll("details")) states.set(key(d), d.open);
    const top = last ? content.scrollTop : 0;
    const active = document.activeElement?.closest("details");
    const focus = content.contains(active) && key(active);
    last = html;
    content.innerHTML = html;
    syncFiles?.(content);
    for (const el of content.querySelectorAll("[data-live-step]")) drawStream(el, true);
    for (const d of content.querySelectorAll("details")) {
      const id = key(d);
      if (states.has(id)) d.open = states.get(id);
      if (focus === id) d.querySelector("summary")?.focus({ preventScroll: true });
    }
    content.scrollTop = stick ? content.scrollHeight : top;
    const port = content.querySelector(".tm-flow-port");
    if (port) {
      mountDiagram(port,pan);
      if (initial) locate();
    }
  }
  function open(next = "flow", stepId) {
    const { team, id } = get();
    if (!team) return;
    const wantHandoffs = next === "team" && !stepId;
    const resolved = next === "team" ? "flow" : (Object.hasOwn(tabs, next) ? next : "flow");
    const targetTab = resolved === "checks" && !showChecks(team) ? "flow" : resolved;
    if (!opened()) {
      /** @type {HTMLElement | null} */ ($("review-panel")?.querySelector('[data-review="close"]'))?.click();
      window.dispatchEvent(new CustomEvent("ade-sidepanel", { detail: "team" }));
      prior = document.activeElement;
      session = id;
      place();
    } else if (wbHost() && panel.parentNode !== wbHost()) {
      place();
    }
    if (tab !== targetTab || selectedStep !== stepId) last = "";
    selectedStep = stepId;
    tab = targetTab;
    syncTabs(team);
    paint();
    if (wantHandoffs) {
      const history = /** @type {HTMLDetailsElement | null} */ (content.querySelector("[data-team-handoffs]"));
      if (history) {
        history.open = true;
        history.scrollIntoView({ block: "start" });
      }
    }
    /** @type {HTMLElement | null} */ (panel.querySelector('[aria-pressed="true"]'))?.focus({ preventScroll: true });
  }
  function mountInWorkbench(hostEl) {
    const { team, id } = get();
    if (!team || !hostEl || narrow.matches) return false;
    session = id;
    if (panel.parentNode !== hostEl) {
      if (sheet.open) sheet.close();
      hostEl.append(panel);
      last = "";
    }
    syncTabs(team);
    paint();
    return true;
  }
  function focusStep(id) {
    open("team");
    const step = [.../** @type {NodeListOf<HTMLDetailsElement>} */ (content.querySelectorAll("details[data-step]"))].find(d => d.dataset.step === id);
    if (!step) return;
    step.open = true;
    step.querySelector("summary").focus({ preventScroll: true });
    step.scrollIntoView({ block: "start" });
  }
  function sync() {
    const ctx = get();
    if (ctx.id !== session) {
      close();
      selectedStep = undefined;
      draftKey = undefined;
      folded = false;
      session = ctx.id;
    }
    if (!ctx.team || $("review-panel")) hide();
    syncApprovals();
    streams.sync(ctx);
    for (const el of document.querySelectorAll(".team-card [data-live-step]")) drawStream(el, true);
    const fold = document.querySelector(".team-card .tm-fold");
    // Tool events replace the progress card. Preserve the user's open menus
    // within a phase, without hiding a new failure or approval behind a fold.
    const phase = JSON.stringify([ctx.id, ctx.team?.round, ctx.team?.phase]);
    if (phase !== cardPhase) {
      sections.clear();
      cardPhase = phase;
      if (["blocked", "paused", "awaiting_review", "needs_fix", "ready"].includes(ctx.team?.phase)) folded = false;
    }
    for (const el of document.querySelectorAll(".team-card [data-card-section]")) {
      if (el instanceof HTMLDetailsElement && sections.has(el.dataset.cardSection)) el.open = true;
    }
    const pendingId = ctx.team?.reviewId;
    if (pendingId && lastReview !== pendingId) folded = false;
    lastReview = pendingId;
    fold?.setAttribute("aria-expanded", String(!folded));
    if (dialog.open && !pending) {
      if (action?.valid && !action.valid(ctx)) {
        dismiss();
        notify("会话已变化，请重新确认。");
      } else {
        action?.refresh?.(ctx);
        validate();
      }
    }
    paint();
  }

  function message(text) {
    const alert = dialog.querySelector('[role="alert"]');
    if (alert) alert.textContent = text;
    else notify(text);
  }
  function validate() {
    const ctx = get();
    const error = !ctx.online ? "电脑已离线，重新连接后可继续。" : action?.check?.(ctx) || "";
    message(error);
    /** @type {HTMLButtonElement} */ (dialog.querySelector('[data-team-op="submit"]')).disabled = pending || !!error;
    return !error;
  }
  function show(title, body, label, submit, destructive = false) {
    const ctx = get();
    session = ctx.id;
    action = { submit, valid: next => next.id === ctx.id && next.team?.round === ctx.team?.round &&
      next.team?.phase === ctx.team?.phase && next.workspace === ctx.workspace && next.revision === ctx.revision };
    dialog.innerHTML = `<header><h2 id="tm-heading">${esc(title)}</h2>${closeButton("dismiss")}</header>
      <div class="tm-content">${body}</div>
      <footer><div role="alert"></div><div class="tm-actions">
      ${button("submit", label, destructive ? "stop" : "check", destructive ? "primary destructive" : "primary")}
      ${button("dismiss", "返回", "", "quiet")}</div></footer>`;
    pinTop(dialog);
    bindRoutes(dialog);
    dialog.showModal();
    validate();
  }

  function setup(prompt = "", repair = false, node = null, playbook = null, { suggested = false } = {}) {
    const ctx = get();
    const t = repair ? ctx.team : null;
    const lead = t?.lead || ctx.lead;
    const autoRoute = !repair && ctx.teamAuto;
    const sources = autoRoute && ctx.advanced && ctx.workspace ? templates?.(ctx.workspace) : [];
    const reuse = sources?.length ? '<label class="tm-input">复用已验收流程<select name="template">'+
      option("","从新需求开始","")+sources.map(row=>option(row.session_id,row.title,"")).join("")+
      '</select></label><details class="dag-limits" data-template hidden><summary>查看参考结构</summary><p style="white-space:pre-wrap"></p></details>' : "";
    let activePb, outline = "", loading = false, templateError = "";
    const body = repair ?
      quote(node ? `定向修复「${node.title}」，随后重新验收。` : "接手者会收到原始要求、已有交接记录和待修复项。") +
        role("主会话", lead) + roleFields : teamSetup(ctx, prompt, reuse);
    dialog.dataset.setup = "";
    show(repair ? "改派修复任务" : autoRoute ? "协作" : "规划协作", body,
      repair ? "确认并修复" : autoRoute ? "自动协作" : "生成协作计划", () => {
        if (!repair && field("tournament")?.checked) {
          const racers = tournamentPickers.map((fn) => fn());
          const budget = readBudget(dialog);
          return start(goalText(), {
            orchestration: "dag",
            tournament: true,
            auto: false,
            agents: racers,
            ...(field("candidateTest")?.checked && { test: true, testRunner: "auto" }),
            ...(field("blindReview")?.checked && { blindReview: true }),
            ...(ctx.advanced && Object.keys(budget).length ? { budget } : {}),
          }, false);
        }
        const wantReview = !autoRoute || Boolean(field("independentReview")?.checked);
        const targets = manual() ? { writer:readWriter(), ...(wantReview && readReviewer ? { reviewer:readReviewer() } : {}) } : undefined;
        if (repair) return command({ action:"repair", ...targets, ...(node && {node_id:node.id}) });
        const team = teamOptions(ctx, { ...settings(), manual:manual() }, targets);
        if (activePb) {
          team.blueprintMode = activePb.mode;
          if (activePb._reuse && activePb.mode === "replan") team.reuseWorkflow = true;
          if (activePb.mode === "strict") team.blueprint = strictBlueprint(activePb);
        }
        const budget = readBudget(dialog);
        if(ctx.advanced && Object.keys(budget).length) team.budget=budget;
        return start(goalText(), team, !!field("inherit")?.checked);
      });
    const input = dialog.querySelector("textarea");
    const goalText=()=>input.value.trim()+(outline?"\n\n"+outline:"");
    /** @param {string} key @returns {any} */
    const field = key => dialog.querySelector(`[name="${key}"]`);
    const confirm = field("confirmPlan");
    // A recommendation may originate from a read-only or fully privileged
    // composer. Do not silently inherit Full access or launch any worker.
    if ((suggested || playbook?._reuse) && autoRoute) {
      confirm.checked = true;
      if (field("inherit")) field("inherit").checked = false;
      if (playbook?._reuse) {
        field("independentReview").checked = hasReview(ctx.team);
        if (field("parallelism") && ctx.team.parallelism) field("parallelism").value = String(ctx.team.parallelism);
        for (const [key, value] of Object.entries(ctx.team.budget || {})) {
          const cap = field("cap-" + key);
          if (cap) cap.value = String(value);
        }
      }
    }
    const manual = () => !autoRoute || field("manual").checked;
    const settings = () => ({
      confirmPlan:Boolean(confirm?.checked), reviewPolicy:field("reviewPolicy")?.value,
      independentReview:field("independentReview")?.checked,
      isolate:field("isolate").checked, auto:field("auto").checked && !field("auto").disabled, test:field("test").checked,
      testRunner:field("testRunner")?.value, parallelism:field("parallelism")?.value,
      useAgentDefaults:field("useAgentDefaults")?.checked !== false,
    });
    let readWriter, readReviewer, previousConfirm = false;
    /** @type {Array<() => Record<string, any>>} */
    let tournamentPickers = [];
    /** @type {Array<Record<string, any>>} */
    let tournamentSeeds = [];
    function paintTournamentSlots() {
      const slotHost = /** @type {HTMLElement | null} */ (dialog.querySelector("[data-tournament-slots]"));
      if (!slotHost) return;
      const on = Boolean(field("tournament")?.checked);
      slotHost.hidden = !on;
      const check = /** @type {HTMLElement | null} */ (dialog.querySelector("[data-candidate-check]"));
      if (check) {
        check.hidden = !on;
        if (on && !check.childElementCount) {
          check.innerHTML = (ctx.canTest ? '<label><input type="checkbox" name="candidateTest">用同一套项目测试验证各方案（每次需在电脑确认）</label>' : "") +
            '<label><input type="checkbox" name="blindReview">将匿名文本差异交给主模型单独评分（额外调用一次）</label>';
        }
      }
      for (const sec of /** @type {NodeListOf<HTMLElement>} */ (dialog.querySelectorAll(".tm-route, .tm-confirm, .tm-advanced"))) {
        sec.hidden = on;
      }
      if (!on) return;
      const writable = available(get()).filter((p) => !isReadonlyAgent(p));
      const pool = writable.length ? writable : available(get());
      if (tournamentSeeds.length < 2) {
        const first = pool.includes(lead.provider) ? { provider: lead.provider, model: lead.model || "" } : { provider: pool[0] || lead.provider, model: "" };
        const secondProv = pool.find((p) => p !== first.provider) || first.provider;
        tournamentSeeds = [first, { provider: secondProv, model: "" }];
      }
      slotHost.innerHTML = note("各参赛模型将在互不干扰的隔离副本中同时执行同一指令，执行完毕后不会自动覆盖主项目。") +
        tournamentSeeds.map((_, idx) =>
          `<div class="tm-tournament-row"><div class="tm-picker" data-racer="${idx}"></div>` +
          (tournamentSeeds.length > 2 ? `<button type="button" class="quiet" data-drop-racer="${idx}">移除</button>` : "") +
          `</div>`
        ).join("") +
        (tournamentSeeds.length < 4
          ? `<div class="tm-actions"><button type="button" class="soft" data-add-racer>+ 添加参赛模型（${tournamentSeeds.length}/4）</button></div>`
          : "");
      tournamentPickers = tournamentSeeds.map((seed, idx) => {
        const el = /** @type {HTMLElement} */ (slotHost.querySelector(`[data-racer="${idx}"]`));
        const reader = rolePicker(el, `racer-${idx}`, `参赛模型 #${idx + 1}`, pool, seed, chooseModel);
        el.addEventListener("change", () => { tournamentSeeds[idx] = reader(); validate(); });
        return reader;
      });
      slotHost.querySelector("[data-add-racer]")?.addEventListener("click", () => {
        const nextProv = pool[tournamentSeeds.length % Math.max(1, pool.length)] || lead.provider;
        tournamentSeeds.push({ provider: nextProv, model: "" });
        paintTournamentSlots();
        validate();
      });
      for (const dropBtn of /** @type {NodeListOf<HTMLButtonElement>} */ (slotHost.querySelectorAll("[data-drop-racer]"))) {
        dropBtn.onclick = () => {
          tournamentSeeds.splice(Number(dropBtn.dataset.dropRacer), 1);
          paintTournamentSlots();
          validate();
        };
      }
    }
    function explainRouting() {
      const routing = dialog.querySelector("[data-routing]");
      if (!routing) return;
      const goal = input.value.trim();
      const choice = goal && !activePb && !manual() && !field("template")?.value && recommendTeam(goal);
      routing.textContent = activePb?.mode === "strict" ? "沿用蓝图中的任务、依赖、条件和范围，跳过自动规划。" :
        activePb ? "主模型将参考蓝图重新规划，任务和分支可能变化。" :
        manual() ? "主模型按指定的默认实施方生成任务。" :
        !choice ? autoDescription : choice.mode === "team" ? choice.reason + "，由主模型自动分工。" :
        "建议单 Agent，" + choice.reason + "。继续则按协作执行。";
    }
    function update() {
      if (field("tournament")) {
        const on = Boolean(field("tournament").checked);
        const slotHost = /** @type {HTMLElement | null} */ (dialog.querySelector("[data-tournament-slots]"));
        if (slotHost && slotHost.hidden === on) paintTournamentSlots();
        if (on) {
          dialog.querySelector('[data-team-op="submit"]').lastChild.textContent = `启动 ${tournamentSeeds.length || 2} 模型同题竞速`;
          validate();
          return;
        }
      }
      const runner=/** @type {HTMLElement | null} */ (dialog.querySelector("[data-runner]"));
      if (runner) runner.hidden = !field("test").checked;
      const limit = field("parallelism");
      if (limit) {
        const one = field("reviewPolicy")?.value === "all";
        if (one && !limit.disabled) {
          limit.dataset.previous = limit.value;
          limit.value = "1";
        } else if (!one && limit.disabled) limit.value = limit.dataset.previous || "3";
        limit.disabled = one;
      }
      if (autoRoute) {
        const policy = field("reviewPolicy")?.value || "auto";
        if (field("reviewPolicy")) dialog.querySelector("[data-policy-hint]").textContent = policyHints[policy];
        const disabled = policy === "all" || (!ctx.parallel && !!field("inherit")?.checked);
        if (ctx.parallel) dialog.querySelector("[data-isolate-label]").textContent =
          !disabled && limit?.value === "1" ? "使用隔离副本逐项实施" : "自动并行实施";
        if (disabled && !field("isolate").disabled) {
          field("isolate").dataset.previous = String(field("isolate").checked);
          field("isolate").checked = false;
        } else if (!disabled && field("isolate").disabled) {
          field("isolate").checked = field("isolate").dataset.previous === "true";
        }
        field("isolate").disabled = disabled;
        const handpicked = !!field("template")?.value;
        if (handpicked !== confirm.disabled) {
          if (handpicked) previousConfirm = confirm.checked;
          confirm.checked = handpicked || previousConfirm;
          confirm.disabled = handpicked;
        }
        field("auto").disabled = !field("independentReview").checked && !field("test").checked;
        const strict = activePb?.mode === "strict";
        /** @type {HTMLElement} */ (dialog.querySelector("[data-roles]")).hidden = !manual();
        dialog.querySelector(".tm-route .tm-role strong").textContent = strict ? "按蓝图分工" : manual() ? "手动分工" : "自动分工";
        explainRouting();
        dialog.querySelector("[data-pipeline]").textContent = executionPreview(teamOptions(ctx, settings()));
        dialog.querySelector("[data-dispatch]").textContent = confirm.checked ?
          "确认前不会执行任务。你可以修改分工、审核点和验收者。" :
          policy !== "auto" ? "执行到审核点时等你通过。" : strict ? "按项目授权直接执行蓝图。" : autoDispatch;
        dialog.querySelector("[data-selected]").textContent = policy === "auto" ? "" : policies[policy];
        dialog.querySelector('[data-team-op="submit"]').lastChild.textContent = confirm.checked ? (strict ? "查看协作计划" : "生成协作计划") :
          policy !== "auto" || manual() || strict ? "开始协作" : "自动协作";
      }
      if (manual() && !readWriter) {
        const providers = available(get());
        const writableProviders = providers.filter(p => !isReadonlyAgent(p));
        const writerPool = writableProviders.length ? writableProviders : providers;
        const writer = node || t?.writer || (writerPool.includes("antigravity") && lead.provider !== "antigravity"
          ? { provider:"antigravity" } : (isReadonlyAgent(lead.provider) ? { provider: writerPool[0] } : lead));
        const reviewer = t?.reviewer || { provider: providers.find(p => p !== writer.provider && p !== lead.provider && canRead(p)) ||
          providers.find(p => p !== writer.provider && canRead(p)) ||
          providers.find(canRead) || providers.find(p => p !== writer.provider) || writer.provider };
        const [first, second] = dialog.querySelectorAll(".tm-picker");
        readWriter = rolePicker(first, "writer", repair ? "负责修复" : "默认实施", writerPool, writer, chooseModel);
        readReviewer = rolePicker(second, "reviewer", "独立验收", providers, reviewer, chooseModel);
      }
      if (manual()) {
        const wantReview = !autoRoute || Boolean(field("independentReview")?.checked);
        const [, second] = /** @type {NodeListOf<HTMLElement>} */ (dialog.querySelectorAll(".tm-picker"));
        const scopeEl = /** @type {HTMLElement | null} */ (dialog.querySelector("[data-review-scope]"));
        if (second) second.hidden = !wantReview;
        if (scopeEl) {
          scopeEl.hidden = false;
          scopeEl.textContent = wantReview
            ? "实施方可修改项目。" + reviewScope(readReviewer().provider)
            : "实施方可修改项目；未开启独立验收，任务完成后直接交付。";
        }
      }
      validate();
    }
    const sameSession = action.valid;
    action.valid = next => sameSession(next) && (!(suggested || playbook?._reuse) || next.prompt === ctx.prompt) &&
      (repair || (next.teamAuto === ctx.teamAuto && next.teamReview === ctx.teamReview &&
      next.full === ctx.full && next.lead.provider === lead.provider && next.lead.model === lead.model));
    action.check = current => {
      const usable = available(current);
      const wantReview = !autoRoute || Boolean(field("independentReview")?.checked);
      if (!current.workspace) return "请先选择已授权的项目。";
      if (!repair && field("tournament")?.checked) {
        if (field("candidateTest")?.checked && !current.canTest) return "当前设备无法授权运行测试。";
        if (tournamentPickers.length < 2) return "同题竞速至少需要 2 个参赛模型。";
        if (tournamentPickers.some((fn) => !usable.includes(fn().provider) || isReadonlyAgent(fn().provider))) {
          return "参赛模型须为本机可用且具备写入能力的 Agent。";
        }
        if (input && !input.value.trim()) return "请填写竞速任务目标。";
        if (input && goalText().length > taskLimit) return "目标不能超过 24,000 字。";
        return "";
      }
      if ((!repair && !usable.includes(lead.provider)) || (manual() &&
        (!usable.includes(readWriter().provider) || (wantReview && !usable.includes(readReviewer().provider)))))
        return "请在电脑上检查 Agent 的安装和登录状态。";
      if (field("test")?.checked && !current.canTest) return "当前设备无法授权运行测试。";
      if (input && !input.value.trim()) return "请填写协作目标。";
      if (loading) return "正在读取本项目的流程结构…";
      if (templateError) return templateError;
      if (input && goalText().length > taskLimit) return "协作目标和参考结构合计不能超过 24,000 字。";
    };
    const picker=field("template");
    let request=0;
    if(picker)picker.onchange=async()=>{
      const seq=++request, id=picker.value, preview=/** @type {HTMLElement} */ (dialog.querySelector("[data-template]"));
      loading=!!id; outline=templateError=""; preview.hidden=true;
      update();
      if(!id)return;
      try{
        const source=await readTemplate(id);
        if(seq!==request || !dialog.contains(picker))return;
        outline=templateOutline(source,ctx.workspace);
        preview.querySelector("p").textContent=outline;
        preview.hidden=false;
      }catch(e){if(seq===request)templateError=e.message||"无法加载流程。";}
      finally{if(seq===request && dialog.contains(picker)){loading=false; update();}}
    };
    // Keep the goal, permissions, confirmation and budget controls mounted
    // while browsing templates. A gallery choice only changes its own fields.
    const policy = field("reviewPolicy"), isolate = field("isolate");
    for (const input of [policy, isolate]) if (input) input.onchange = () => { input.dataset.edited = "1"; };
    function setPlaybook(pb) {
      if (!dialog.open || !dialog.contains(input) || !action?.valid(get())) return notify("协作设置已变化，请重新选择蓝图。");
      const slot = /** @type {HTMLElement} */ (dialog.querySelector("[data-pb-slot]"));
      const avail = available(get());
      activePb = pb && {
        ...pb, mode: !pb._reuse && pb.default_mode === "strict" ? "strict" : "replan",
        nodes: pb.nodes.map(n => {
          const writable = p => n.kind !== "write" || !isReadonlyAgent(p);
          const agent = avail.includes(n.agent) && writable(n.agent) ? n.agent : avail.find(writable) || n.agent;
          return { ...n, agent, originalAgent: agent !== n.agent ? n.agent : "", model: agent === n.agent ? (n.model || "") : "" };
        }),
      };
      if (picker) {
        request++;
        loading = false;
        templateError = "";
        if (picker.value) previousConfirm = confirm.checked;
        picker.value = "";
        picker.closest("label").hidden = !!activePb;
        /** @type {HTMLElement} */ (dialog.querySelector("[data-template]")).hidden = true;
      }
      if (policy && !policy.dataset.edited) policy.value = activePb?.reviewPolicy || "auto";
      if (!isolate.dataset.edited) {
        const enabled = activePb?.parallelWrites ?? !!ctx.parallel;
        if (isolate.disabled) isolate.dataset.previous = String(enabled);
        else isolate.checked = enabled;
      }
      slot.hidden = !activePb;
      slot.replaceChildren();
      outline = "";
      if (!activePb) return update();
      if (!input.value.trim() && !activePb._reuse) input.value = activePb.name;
      const missing = activePb.nodes.filter(n => n.originalAgent);
      slot.innerHTML = `<section class="tm-pb-pipe" data-pb-box>
        ${activePb._reuse ? note("请填写新目标。重新规划只参考流程结构和分工，不带入原会话内容。严格执行会沿用原指令和验收标准。项目测试需重新选择。") : ""}
        <div class="tm-heading"><span>已套用蓝图 · ${esc(activePb.name)}</span>
          <button type="button" class="quiet" aria-label="取消套用蓝图" data-pb-clear>×</button></div>
        <div class="tm-actions">
          <label><input type="radio" name="blueprintMode" value="strict"${activePb.mode === "strict" ? " checked" : ""}> 严格按蓝图执行</label>
          <label><input type="radio" name="blueprintMode" value="replan"${activePb.mode !== "strict" ? " checked" : ""}> 参考蓝图重新规划</label>
        </div>
        ${missing.length ? note("部分 Agent 不可用，建议替换为 " + missing.map(n => n.name + " · " + n.originalAgent + " → " + n.agent).join("、")) : ""}
        <details class="tm-pb-list"><summary></summary><div class="tm-pb-nodes"></div></details>
      </section>`;
      const syncPbMode = () => {
        const bpRadio = /** @type {HTMLInputElement | null} */ (dialog.querySelector('input[name="blueprintMode"]:checked'));
        const bpMode = bpRadio?.value === "strict" ? "strict" : "replan";
        activePb.mode = bpMode;
        outline = bpMode === "strict" ? "" : playbookOutline(activePb);
        slot.querySelector("summary").textContent = bpMode === "strict" ?
          `查看 ${activePb.nodes.length} 项分工或更换模型` : `查看 ${activePb.nodes.length} 项参考任务（以新计划为准）`;
      };
      syncPbMode();
      for (const radio of /** @type {NodeListOf<HTMLInputElement>} */ (dialog.querySelectorAll('input[name="blueprintMode"]'))) {
        radio.onchange = syncPbMode;
      }
      const nodesBox = dialog.querySelector(".tm-pb-nodes");
      const paintPbNodes = () => {
        if (!nodesBox) return;
        const numbers = new Map(activePb.nodes.map((node, i) => [node.id, prefix(i + 1)]));
        nodesBox.innerHTML = activePb.nodes.map((n, idx) => {
          const detail = [kindName({ kind:n.kind, provider:n.agent }), dependencyLabel(n, numbers) || "起点",
            n.write_scope?.length && "写入 " + n.write_scope.join("、"), n.review_after && "蓝图审核点"].filter(Boolean);
          return `<button type="button" data-pb-node="${idx}">
            <span><strong>${prefix(idx + 1)} ${esc(n.name)}</strong> · ${esc(name(n.agent) || n.agent || "自动")}${n.model ? " (" + esc(n.model) + ")" : ""}</span>
            <small>${esc(detail.join(" · "))}</small></button>` +
            (activePb._reuse && n.instruction ? `<details class="tm-context"><summary>核对「${esc(n.name)}」的原指令</summary>${quote(n.instruction)}</details>` : "");
        }).join("");
        for (const btn of /** @type {NodeListOf<HTMLButtonElement>} */ (nodesBox.querySelectorAll("[data-pb-node]"))) {
          btn.onclick = () => {
            const idx = Number(btn.dataset.pbNode);
            const targetNode = activePb.nodes[idx];
            if (!targetNode) return;
            const pool = available(get()).filter(p => !(targetNode.kind === "write" && isReadonlyAgent(p)));
            if (!pool.length) return;
            if (chooseModel) {
              chooseModel({
                title: `设置节点「${targetNode.name}」执行模型`,
                providers: pool,
                selected: { provider: targetNode.agent || pool[0], model: targetNode.model || "" },
                apply: (prov, mod) => {
                  targetNode.agent = prov;
                  targetNode.model = mod || "";
                  targetNode.originalAgent = "";
                  syncPbMode();
                  paintPbNodes();
                  validate();
                },
              });
            } else {
              const nextIdx = (pool.indexOf(targetNode.agent) + 1) % pool.length;
              targetNode.agent = pool[nextIdx];
              targetNode.model = "";
              targetNode.originalAgent = "";
              syncPbMode();
              paintPbNodes();
              validate();
            }
          };
        }
      };
      paintPbNodes();
      slot.querySelector("[data-pb-clear]").addEventListener("click", () => setPlaybook(null));
      update();
      dialog.querySelector(".tm-content").scrollTop = 0;
    }
    if (input) input.oninput = () => { explainRouting(); validate(); };
    dialog.onchange = update;
    if (autoRoute) {
      action.setPlaybook = setPlaybook;
      action.refresh = next => {
        if (JSON.stringify(ctx.agentDefaults) === JSON.stringify(next.agentDefaults)) return;
        ctx.agentDefaults = next.agentDefaults;
        const enabled = field("useAgentDefaults")?.checked !== false;
        dialog.querySelector(".tm-defaults-box").outerHTML = defaultsBanner(ctx.agentDefaults, enabled);
      };
    }
    if (playbook && !repair) setPlaybook(playbook);
    else update();
  }
  function confirmPlan(team, trigger) {
    const nodes = teamNodes(team);
    const dispatch = () => command({ action:"dispatch", nodes });
    // A visible plan already lists the workers, review, criteria and access.
    // Keep the explicit review for hidden plans, the side panel and Full access.
    const card = trigger.closest(".team-card");
    if (!team.fullAccess && card?.querySelector(".tm-plan-list") && !card.querySelector(".tm-large-plan:not([open])")) {
      const error = planDispatchError(get(), team, nodes);
      if (error) return notify(error);
      return void execute(dispatch);
    }
    show("确认协作计划", planScope(team, nodes) +
      `<div class="tm-list">${nodes.map(n => role(n.name + " · " + kindName(n) + (n.review_after ? " · 需你审核" : ""), n)).join("")}</div>` +
      routingNote(team) + (hasReview(team) ? role("独立验收", team.reviewer) + reason(team.reviewReason) : ""),
      "开始执行", dispatch);
    action.check = ctx => planDispatchError(ctx, team, nodes);
    validate();
  }

  function editReviewer(team, retry = false) {
    const waiting = waitingReview(team);
    const route = retry && get().routes;
    const recheck = route && hasVerdict(team);
    const sources = route ? eligible(team).filter(s => participants(get()).includes(s.provider)) : [];
    const hint = recheck ? "保留本轮交付和测试结果，另开独立会话复核全部验收项。不会重跑任务或自动返工。" :
      retry ? (get().reviewOnly === "retry"
      ? "只重试独立验收，保留上游任务。无需终端权限，不会自动返工。"
      : team.auto && !team.autoRepairs ? "重试独立验收。验收未通过时可能自动返工，请核对实施权限。"
      : "重试独立验收，保留上游任务。") :
      waiting ? "只更新本轮验收者，不会启动任务或通过审核。" : "保存只会更新验收者，任务仍需确认后执行。";
    show(recheck?"换人复验":retry||waiting?"改派验收":"调整验收者", role("原验收者", team.reviewer) + reason(team.reviewReason) +
      (sources.length ? routeField(team,sources,"source","验收者","手动选择 Agent 和模型") : "") +
      '<div class="tm-picker"></div><div class="tm-note" data-review-scope></div>' +
      (route ? instructions("复验要求") : "") + note(hint), recheck?"开始复验":retry?"重试验收":waiting?"保存改派":"保存计划", () => {
        const reviewer = selected();
        if (retry) return command({action:"retry", reviewer, ...routingPrompt(dialog)});
        if (waiting) return command({action:"assign_reviewer",node_id:reviewNode(team).id,reviewer});
        return command({ action:"save_plan", nodes:teamNodes(team), reviewer });
      });
    const initial = retry && team.reviewer.provider==="claude" ? {provider:"claude"} : team.reviewer;
    const picker = /** @type {HTMLElement} */ (dialog.querySelector(".tm-picker"));
    const read = rolePicker(picker, "reviewer", "独立验收", participants(get()), initial, chooseModel);
    const source = /** @type {HTMLSelectElement | null} */ (dialog.querySelector('[name="source"]'));
    const selected = () => {
      const node = sources.find(s => s.id === source?.value);
      return node ? reviewerFrom(node) : read();
    };
    action.keepSheet = true;
    action.check = ctx => !participants(ctx).includes(selected().provider) ? "请选择可用的协作成员。" : "";
    const refreshReviewer = () => {
      picker.hidden = !!source?.value;
      dialog.querySelector("[data-review-scope]").textContent = (picker.hidden ? "只沿用 Agent 和模型，不继承节点的写权限。" : "") + reviewScope(selected().provider);
      validate();
    };
    dialog.onchange = refreshReviewer;
    refreshReviewer();
  }

  function resolveCheck(team, check) {
    const sources = eligible(team).filter(s => participants(get()).includes(s.provider));
    const handlers = eligible(team,check).filter(s => sources.includes(s));
    const suggested = handlers.find(s => s.id === check.node_id)?.id || "";
    show("交给节点处理", `<div class="tm-route"><strong>${esc(check.title)}</strong>
      ${quote(check.evidence || checks[check.status])}</div>
      ${routeField(team,handlers,"handler","处理节点","请选择本轮已完成的节点",suggested)}
      <div class="tm-note" data-impact></div>${instructions("处理要求")}
      ${routeField(team,sources,"verifier","处理完成后交给","原验收者 · "+targetLabel(team.reviewer))}
      <div class="tm-note" data-review-scope></div>`, "处理并复验", () => {
      const reviewer = verifier();
      return command({action:"resolve_check", criterion_id:check.id, node_id:handler().id,
        ...routingPrompt(dialog), ...(reviewer && {reviewer:reviewerFrom(reviewer)})});
    });
    const handler = () => handlers.find(s => s.id === /** @type {HTMLSelectElement} */ (dialog.querySelector('[name="handler"]')).value);
    const verifier = () => sources.find(s => s.id === /** @type {HTMLSelectElement} */ (dialog.querySelector('[name="verifier"]')).value);
    action.keepSheet = true;
    action.check = ctx => {
      if (!handlers.length) return "没有可用的处理节点，请检查电脑上的 Agent。";
      if (!handler()) return "请选择处理节点。";
      if (team.test && !ctx.canTest) return "需要重新运行本机测试，请在桌面端操作。";
      if (!participants(ctx).includes(handler().provider)) return "处理节点的 Agent 当前不可用。";
      if (!participants(ctx).includes((verifier() || team.reviewer).provider)) return "请选择可用的复验者。";
    };
    const refreshResolve = () => {
      const node = handler();
      dialog.querySelector("[data-impact]").innerHTML = !node ? "将发送这条验收记录和你的处理要求。" :
        (node.kind === "inspect" ? "此节点仅能核查和补充证据。" : "此节点可修改项目。") + restartPreview(team, node);
      dialog.querySelector("[data-review-scope]").textContent = reviewScope((verifier() || team.reviewer).provider);
      validate();
    };
    dialog.onchange = refreshResolve;
    refreshResolve();
  }

  function editTask(team, id) {
    const nodes = teamNodes(team);
    const current = nodes.find(n => n.id === id);
    if (id && !current) return;
    const target = current || team.writer;
    const excluded = id ? descendants(nodes, id) : new Set();
    const choices = nodes.filter(n => !excluded.has(n.id));
    const upstream = current?.depends_on || [];
    const policy = current?.join_policy || "all";
    const gate = current?.when;
    const cannotRemove = current && removalError(nodes, id, tasks(team));
    const body = `<label class="tm-input">任务名称<input name="title" type="text" maxlength="100" value="${esc(current?.name)}" placeholder="例如，检查客户端兼容性"></label>
      <label class="tm-input">任务说明<textarea name="instruction" rows="3" maxlength="4000" placeholder="说明要做的事和预期产出">${esc(current?.instruction)}</textarea></label>
      <div class="tm-picker"></div>
      <label class="tm-input">任务权限<select name="kind">
        ${option("inspect", "只读检查", current?.kind)}${option("write", "实施改动", current?.kind)}
      </select><span class="tm-note" data-scope></span></label>
      <label class="tm-input" data-write-scope hidden>预计写入范围（可选）
        <textarea name="writeScope" rows="2" maxlength="4112" placeholder="src/ui.ts&#10;tests/ui">${esc(current?.write_scope?.join("\n") || "")}</textarea>
        ${note("每行一个项目相对路径，最多 16 个文件或目录。范围重叠的任务将错峰执行，不改变访问权限。")}</label>
      ${team.reviewPolicy === "key" ? `<div class="tm-options"><label><input type="checkbox" name="reviewAfter"
        ${current?.review_after ? "checked" : ""}>完成后等我审核，再继续执行</label></div>` : ""}
      <div class="tm-heading">上游任务</div>
      ${choices.length ? `<div class="tm-upstream">${choices.map(n =>
        `<label><input type="checkbox" name="parent" value="${esc(n.id)}" ${upstream.includes(n.id) ? "checked" : ""}>${esc(n.name)}</label>`).join("")}</div>` :
        note("暂无可选的上游任务。")}
      <div class="tm-note" data-upstream-hint></div>
      <label class="tm-input" data-trigger>触发条件<select name="when"></select>
        ${note("设置条件时需等待所有上游结束。条件未命中则跳过本任务。")}</label>
      <label class="tm-input" data-join>汇合规则<select name="policy">
        ${option("all","全部成功后执行",policy)}${option("any","任一成功即可执行",policy)}
        ${option("quorum","达到指定成功数量",policy)}</select></label>
      <label class="tm-input" data-limit>最少成功数量<select name="min"></select></label>
      ${current ? `<details class="tm-remove"><summary>删除任务</summary>
        ${note(cannotRemove || taskEditImpact(team, tasks(team).find(s => s.id === id), true))}
        ${cannotRemove ? "" : taskAction("delete-task", "确认删除", id, "trash", "danger")}</details>` : ""}`;
    dialog.dataset.setup = "";
    show(current ? "调整任务" : "添加任务", body, "保存计划", () => {
      const [outcome, node_id] = when.value.split("/");
      const join_policy = policySelect.disabled ? "all" : policySelect.value;
      const task = {
        id:id || "task-" + crypto.randomUUID(), name:title.value.trim(), instruction:instruction.value.trim(),
        kind:kind.value, ...read(), depends_on:parents(), join_policy,
        ...(current?.skills && {skills:current.skills}),
        ...(current?.mcp_servers && {mcp_servers:current.mcp_servers}),
        ...(kind.value === "write" && { write_scope:field("writeScope").value.split(/\r?\n/).map(s=>s.trim()).filter(Boolean) }),
        ...(team.reviewPolicy && {review_after:team.reviewPolicy === "all" || !!field("reviewAfter")?.checked}),
        ...(join_policy === "quorum" && { join_quorum:Number(min.value) }),
        ...(node_id && { when:{ node_id, outcome } }),
      };
      return command({ action:"save_plan", nodes:current ?
        nodes.map(n => n.id === id ? task : n) : [...nodes, task] });
    });
    /** @param {string} key @returns {any} */
    const field = key => dialog.querySelector(`[name="${key}"]`);
    const title = field("title"), instruction = field("instruction"), kind = field("kind");
    const when = field("when"), policySelect = field("policy"), min = field("min");
    /** @type {any} */
    const read = taskPicker("执行模型",target,()=>kind.value);
    const parents = () => [.../** @type {NodeListOf<HTMLInputElement>} */ (dialog.querySelectorAll('[name="parent"]:checked'))].map(input => input.value);
    function refreshFields(init) {
      const selected = parents();
      const trigger = init && gate ? gate.outcome + "/" + gate.node_id : when.value;
      const threshold = init ? current?.join_quorum || 1 : min.value;
      when.innerHTML = option("", "按汇合规则执行", trigger) + choices.filter(n => selected.includes(n.id)).map(n =>
        option("completed/" + n.id, "仅当「" + n.name + "」成功时", trigger) +
        option("failed/" + n.id, "仅当「" + n.name + "」失败时", trigger)).join("");
      min.innerHTML = selected.map((_, i) => option(String(i + 1), String(i + 1), String(threshold))).join("");
      /** @type {HTMLElement} */ (dialog.querySelector("[data-trigger]")).hidden = !selected.length;
      /** @type {HTMLElement} */ (dialog.querySelector("[data-write-scope]")).hidden = kind.value !== "write";
      policySelect.disabled = selected.length < 2 || !!when.value;
      /** @type {HTMLElement} */ (dialog.querySelector("[data-join]")).hidden = policySelect.disabled;
      /** @type {HTMLElement} */ (dialog.querySelector("[data-limit]")).hidden = policySelect.disabled || policySelect.value !== "quorum";
      // Removing a checked parent must not reset a branch to unconditional
      // or lower a quorum simply because its selected option disappeared.
      const source = when.value.split("/")[1];
      const atMinimum = !policySelect.disabled && policySelect.value === "quorum" && Number(min.value) === selected.length;
      for (const parent of /** @type {NodeListOf<HTMLInputElement>} */ (dialog.querySelectorAll('[name="parent"]')))
        parent.disabled = parent.checked && (parent.value === source || atMinimum);
      dialog.querySelector("[data-upstream-hint]").textContent = source ?
        "要移除条件引用的上游，请先将触发条件改为「按汇合规则执行」。" : atMinimum ?
        "要移除上游，请先调低最少成功数量，或修改汇合规则。" :
        "不选上游即可独立开始。为避免循环依赖，已隐藏本任务及其下游。";
      dialog.querySelector("[data-scope]").textContent = kind.value === "write" ?
        (get().team?.fullAccess && !read().mode && read().provider !== "gemini" ? "继承 Full access，可运行命令、联网和修改项目外文件。" : "按所选模式使用项目权限，不继承完全访问。") :
        canRead(read().provider) ? "可以读取项目文件，不能修改。" : "此 Agent 只接收文字资料，不能检查本机文件。";
    }
    action.keepSheet = true;
    action.check = ctx => !title.value.trim() ? "请填写任务名称。" : !instruction.value.trim() ? "请填写任务说明。" :
      !participants(ctx).includes(read().provider) ? "请选择可用的协作成员。" : read.issue?.() || "";
    dialog.oninput = validate;
    dialog.onchange = () => { refreshFields(false); validate(); };
    refreshFields(true);
    validate();
  }

  function talkTo(step, redirect) {
    const team = get().team;
    const intro = redirect ? note("保存后不会立即运行。继续或重试时，接手者会收到补充指令。") :
      restartPreview(team, step);
    show(redirect ? "调整分工" : "追加消息", role(teamTaskName(tasks(team),step), step) +
      (redirect ? '<div class="tm-picker"></div>' : step.summary ?
        `<details class="tm-context"><summary>上次回复</summary>${quote(step.summary)}</details>` : "") + intro +
      `<label class="tm-input">${redirect ? "补充指令（可选）" : "给此任务的消息"}
      <textarea rows="4" placeholder="补充要求、反馈结果或纠正方向…"></textarea></label>`,
      redirect ? "保存分工" : "发送并继续协作", () => command({
        action:redirect ? "redirect" : "followup", node_id:step.id, ...(redirect && read()),
        ...(input.value.trim() && {prompt:input.value.trim()}),
      }));
    const input = dialog.querySelector("textarea");
    /** @type {any} */
    const read = redirect && taskPicker("执行模型",step,()=>step.kind);
    action.check = ctx => {
      if (!redirect && restartError(team)) return restartError(team);
      if (redirect && read.issue?.()) return read.issue();
      if (redirect && !participants(ctx).includes(read().provider)) return "请选择可用的协作成员。";
      if (!redirect && !input.value.trim()) return "请输入要发送的消息。";
      if (input.value.trim().length > 4000) return "补充指令不能超过 4000 字。";
    };
    action.keepSheet = true;
    dialog.oninput = validate;
    dialog.onchange = validate;
    validate();
  }

  function reviseStep(step, reassign, draft = "") {
    const options = participants(get());
    const other = options.find(id => id !== step.provider);
    show(reassign ? "改派并重新审核" : "退回修改", role(step.title, step) +
      (reassign ? '<div class="tm-picker"></div><div class="tm-note" data-reassign-scope></div>' : "") +
      note("保留现有改动。此任务重新完成后，仍会等你审核。") +
      `<label class="tm-input">审核意见${reassign ? "（可选）" : ""}
      <textarea rows="4" placeholder="还需要修改或确认什么？">${esc(draft)}</textarea></label>`,
      reassign ? "改派并重做" : "交回修改", () => command({
        action: reassign ? "reassign_step" : "return_step", node_id:step.id,
        ...(reassign && read()), ...(input.value.trim() && {prompt:input.value.trim()}),
      }));
    const input = dialog.querySelector("textarea");
    /** @type {any} */
    const read = reassign && taskPicker("改派给",other ? {provider:other} : step,()=>step.kind,options,step);
    action.check = ctx => {
      if (!reassign && !input.value.trim()) return "请填写具体修改意见。";
      if (input.value.trim().length > 4000) return "审核意见不能超过 4000 字。";
      if (reassign) {
        if(read.issue?.())return read.issue();
        const to = read();
        dialog.querySelector("[data-reassign-scope]").textContent = step.kind === "write" ?
          (ctx.team?.fullAccess && !to.mode && to.provider !== "gemini" ? "接手者将继承 Full access，可运行命令、联网和修改项目外文件。" : "接手者按所选模式执行，不继承完全访问。") :
          canRead(to.provider) ? "接手者可以只读检查项目。" : "接手者只能查看交接文字，无法读取项目。";
        if (!participants(ctx).includes(to.provider)) return "请选择可用的执行者。";
        if (to.provider === step.provider && to.model === step.model) return "请选择其他 Agent 或模型。";
      }
    };
    dialog.oninput = validate;
    dialog.onchange = validate;
    validate();
  }
  const modalDeps = {
    get, restartPreview, restartError, teamTaskName,
    tasks, notify, narrow, option, name, note, role, steps, dialog, show, command, validate, rpc, message,
    getAction: () => action,
  };
  const openCompare = t => openCompareModal(modalDeps, t);
  const openPlayback = ctx => openPlaybackModal(modalDeps, ctx);
  const openReplayPreview = (ctx, step) => openReplayPreviewModal(modalDeps, ctx, step);
  const openNodeWorkspaces = ctx => openNodeWorkspacesModal(modalDeps, ctx);

  function confirmTaskEdit(ctx, task, remove) {
    if (remove) {
      const error = removalError(teamNodes(ctx.team), task.id, tasks(ctx.team));
      if (error) return notify(error);
    }
    const verb = remove ? "删除" : "跳过";
    const impact = taskEditImpact(ctx.team, task, remove);
    show(`${verb}「${task.title}」？`, quote(impact),
      ctx.team.phase === "blocked" ? verb + "并继续" : "确认" + verb,
      () => command({ action:remove ? "delete_node" : "skip_node", node_id:task.id,
        ...(!remove && task.skipWriteIds?.length && { confirm_invalidated_writes: true }) }), true);
    action.keepSheet = true;
    // Tool ticks from another running task must not dismiss an unchanged decision.
    if (live(ctx.team)) action.valid = next => {
      if (next.id !== ctx.id || next.workspace !== ctx.workspace || next.team?.round !== ctx.team.round ||
          next.team.phase !== ctx.team.phase) return false;
      const current = tasks(next.team).find(s => s.id === task.id);
      return current?.status === "pending" && !current.attempts?.length && current.title === task.title &&
        !removalError(teamNodes(next.team), task.id, tasks(next.team)) && taskEditImpact(next.team, current, remove) === impact;
    };
  }

  function amend(prompt, route) {
    const value = prompt.trim();
    if (!value) return notify("请先填写补充要求。");
    const ctx = get(), { team } = ctx;
    if (!team || closed(team)) return;
    if (route.disabled || !route.target || value.length > route.limit) return notify(route.hint);
    const { action: operation, node_id, attempt, token, title } = route.target;
    if (operation === "steer") {
      void execute(async () => {
        const ok = await command({ action: operation, node_id, prompt: value, delivery: route.delivery, attempt }, token);
        if (ok) notify(route.delivery === "live" ? `已向「${title}」提交指令` : `「${title}」将在本轮结束后续跑`);
        return ok;
      }, true);
      return;
    }
    if (operation === "return_step") {
      void execute(() => command({ action: operation, node_id, prompt: value }, token), true);
      return;
    }
    if (operation !== "amend") return notify("请重新选择发送目标。");
    if (team.phase === "planned") {
      void execute(() => command({ action: "amend", prompt: value, scope: "patch" }, token), true);
      return;
    }
    const offerCheckOnly = hasReview(team) && canAddChecks(team);
    show(live(team) ? "中断当前执行并重新规划？" : "按新需求重新规划协作", quote(value) +
      (offerCheckOnly
        ? `<label class="tm-scope">处理方式<select>
            <option value="patch">追加实施改动并复验</option><option value="check">仅补充验收条件</option>
          </select></label>`
        : "") +
      `<div class="tm-impact">${teamImpact(team, "patch")}</div>`,
      "确认重新规划", () => command({ action: "amend", prompt: value, scope: select ? select.value : "patch" }, token));
    const select = /** @type {HTMLSelectElement | null} */ (dialog.querySelector("select"));
    const round = team.round;
    action.valid = cur => cur.id === session && cur.team?.round === round && !closed(cur.team) &&
      (!dag(team) || cur.team.phase === team.phase);
    action.refresh = cur => {
      const target = dialog.querySelector(".tm-impact");
      const impact = teamImpact(cur.team, select ? select.value : "patch");
      if (target && impact !== target.innerHTML) target.innerHTML = impact;
    };
    if (select) select.onchange = () => action.refresh(get());
    action.refresh(get());
  }
  async function execute(task, keepSheet = false) {
    if (pending || !get().online) return notify(pending ? "正在处理，请稍候。" : "请先重新连接电脑。");
    pending = true;
    const request = action;
    if (dialog.open) {
      dialog.inert = true;
      dialog.setAttribute("aria-busy", "true");
    }
    try {
      const success = await task();
      if (request !== action) return;
      if (success) {
        dismiss();
        if (sheet.open && !(keepSheet || request?.keepSheet)) hide();
      } else if (dialog.open) {
        message($("toast")?.textContent || "未能完成操作，请重试。");
      }
    } catch (e) {
      if (request === action) message(e.message);
    } finally {
      pending = false;
      dialog.inert = false;
      dialog.removeAttribute("aria-busy");
      if (dialog.open) /** @type {HTMLButtonElement} */ (dialog.querySelector('[data-team-op="submit"]')).disabled = false;
    }
  }
  document.addEventListener("click", e => {
    const target = /** @type {Element} */ (e.target);
    if (target.closest("#review-anchor button")) hide();
    const b = /** @type {HTMLButtonElement | null} */ (target.closest("[data-team-op]"));
    if (!b || b.disabled) return;
    const op = b.dataset.teamOp;
    const ctx = get(), t = ctx.team;
    if (op === "fold") {
      folded = !folded;
      b.setAttribute("aria-expanded", String(!folded));
      return;
    }
    if (op === "close") return hide();
    if (op === "dismiss") return dismiss();
    if (op === "submit") {
      if (!action?.valid(ctx)) { dismiss(); return notify("会话已变化，请重新确认。"); }
      if (validate()) void execute(action.submit);
      return;
    }
    if (!t) return;
    if (op === "steer") return void sendCorrection();
    if (op === "retry-review" && ((ctx.retryReviewer && failedReview(t)) || (ctx.routes && hasVerdict(t)))) return editReviewer(t,true);
    if (op === "resolve-check" && ctx.routes) {
      const check = t.criteria.find(c => c.id === b.dataset.criterion);
      if (check && canRoute(t,check)) return resolveCheck(t,check);
      return notify("验收状态已变化，请重新选择。");
    }
    if (op === "assign-review" && ctx.retryReviewer && waitingReview(t)) return editReviewer(t);
    if (op === "replan-focus") return $("prompt")?.focus();
    if (op === "node-chat" && t.steps.some(s=>s.id===b.dataset.task)) return open("flow",b.dataset.task);
    if (op === "team" || Object.hasOwn(tabs, op)) return open(op);
    if (dag(t)) {
      const task = tasks(t).find(s => s.id === b.dataset.task);
      if (task && task === reviewStep(t)) {
        if (op === "approve_step") return void execute(() => command({action:op, node_id:task.id}));
        if (op === "return_step" || op === "reassign_step") return reviseStep(task, op === "reassign_step");
      }
      if (op === "focus-step" && task) return focusStep(task.id);
      if (op === "confirm-delivery" && t.tournamentReceipt && task?.id === t.tournamentWinner)
        return show("确认交付", note("两套测试已通过。请核对原始需求和以下验收项，确认均已满足。") +
          quote([t.goal, ...t.criteria.map(c => c.title)].join("\n")), "已核对，确认交付",
          () => command({action:"confirm_delivery"}));
      if (op === "verify-winner" && t.tournamentReceipt && task?.id === t.tournamentWinner)
        return void execute(() => command({ action: "verify_winner" }));
      if ((op === "select-winner" || op === "undo-winner") && task && t.tournament && !live(t)) {
        const undo = op === "undo-winner";
        const previewSelection = async (picks = undefined) => {
          const { preview } = await rpc("session.command", { id: ctx.id, revision: ctx.revision, action: "team",
            operation: "preview_winner", node_id: task.id, undo, picks, request_id: crypto.randomUUID() });
          if (ctx.id !== get().id || ctx.revision !== get().revision) throw Error("会话已变化，请重新预览。");
          const conflict = preview.conflicts.length > 0;
          const list = (title, files) => files.length ? note(title + " · " + files.length) + quote(files.join("\n")) : "";
          const blocked = undo && conflict;
          const files = preview.files || [];
          const picker = !undo && task.snapshotCount && files.length ? `<details class="tm-section" data-selection-files>
            <summary>按文件组合方案</summary>
            ${note("每个文件选一个来源。至少保留当前方案的一个文件，改选后需要重新预览。")}
            ${files.map((file, index) => `<label class="tm-input">${esc(file.path)}
            <select data-winner-file="${index}">${option("", "不采纳", file.selected)}${file.sources.map(id =>
              option(id, tasks(t).find(s => s.id === id)?.title || id, file.selected)).join("")}</select></label>`).join("")}
          </details>` : "";
          const summary = note((undo ? "撤销「" : "采纳「") + task.title + "」") +
            (t.tournamentWinner && !undo ? note("将恢复上个方案独有的改动，再写入新方案。") : "") +
            (picks ? note("已重新预览组合方案，合并后需重新测试。") :
              !undo && t.test && task.candidateTest?.status !== "passed" ? note("该方案尚未通过项目测试。") : "") +
            (!undo && ctx.canTest ? '<label class="tm-check"><input type="checkbox" data-retest-winner '+
              (t.test?"checked":"")+'>采纳后复测主项目。测试变化时，另用原始测试独立验收（每次均需桌面确认）</label>' : "") +
            picker + list(blocked ? "撤销会覆盖后续编辑，请先处理" : "以下文件有本地改动，确认后将覆盖", preview.conflicts) +
            list("新增", preview.added) + list("修改", preview.modified) + list("删除", preview.deleted);
          let dirty = false;
          show(undo ? "撤销预览" : "采纳预览", summary,
            blocked ? "返回" : undo ? "确认撤销" : conflict ? "确认覆盖写入" : "确认采纳",
            () => {
              if (dirty) {
                const controls = /** @type {NodeListOf<HTMLSelectElement>} */ (dialog.querySelectorAll("[data-winner-file]"));
                return previewSelection(Array.from(controls, (el, index) => ({ path: files[index].path, node_id: el.value }))
                  .filter(row => row.node_id));
              }
              const retest=!!/** @type {HTMLInputElement} */ (dialog.querySelector("[data-retest-winner]"))?.checked;
              return blocked || adoptWithRetest(ctx,{ action: undo ? "undo_winner" : "select_winner", node_id: task.id, picks,
                preview_token: preview.preview_token, ...(conflict && { force: true }) },retest,{command,get,notify});
            }, !blocked && (conflict || undo || preview.deleted.length > 0));
          dialog.querySelector("[data-selection-files]")?.addEventListener("change", () => {
            dirty = true;
            dialog.querySelector('[data-team-op="submit"]').textContent = "重新预览组合";
            message("选择已变化，重新预览后才能写入。");
          });
        };
        return void execute(() => previewSelection());
      }
      if (op === "compare") return openCompare(t);
      if (op === "playback") return void openPlayback(ctx);
      if (op === "replay-preview" && task && !live(t)) return void openReplayPreview(ctx, task);
      if (op === "node-workspaces") return void openNodeWorkspaces(ctx);
      if (op==="budget" && ctx.advanced && !live(t)) {
        show("运行预算",note("上限为整个协作的累计值。留空表示不限，不会清除已用额度。")+budgetFields(t.budget),"保存预算",()=>command({action:"budget",budget:readBudget(dialog)}));
        action.keepSheet=true;
        return;
      }
      if (canRevise(t)) {
        if (op === "confirm-plan" && t.phase==="planned") return confirmPlan(t, b);
        if (op === "edit-reviewer" && t.phase==="planned" && ctx.teamAuto) return editReviewer(t);
        if (op === "add-task" && tasks(t).length < maxSteps) return editTask(t);
        if (op === "edit-task" && task && editable(t,task)) return editTask(t, task.id);
        if (op === "delete-task" && task && editable(t,task) && action?.valid(ctx)) {
          const error = removalError(teamNodes(t), task.id, tasks(t));
          if (error) return message(error);
          return void execute(() => command({ action:"delete_node", node_id:task.id }));
        }
      }
      if (op === "pause-adjust" && live(t)) return void execute(() => command({ action:"pause" }), true);
      if (op === "delete-node" && task && tasks(t).length >= 2) return confirmTaskEdit(ctx, task, true);
      if (op === "skip-node" && task && !live(t)) return confirmTaskEdit(ctx, task, false);
      if ((op === "approve-replan" || op === "reject-replan") && b.dataset.proposal) {
        return void execute(() => command({ action: "decide_replan", proposal_id: b.dataset.proposal, approve: op === "approve-replan" }));
      }
      if ((op === "confirm-recovery-retry" || op === "confirm-recovery-keep") && task && t.phase === "paused") {
        const resolution = op === "confirm-recovery-keep" ? "keep_completed" : "retry";
        return void execute(() => command({ action: "confirm_recovery", node_id: task.id, resolution }));
      }
      if ((op === "confirm-proof-keep" || op === "confirm-proof-rebuild") && hasPendingProofConfirm(t)) {
        const choice = op === "confirm-proof-keep" ? "keep_current" : "rebuild_baseline";
        return void execute(() => command({ action: "confirm_proof", choice }));
      }
      if (op === "fix-task" && task && canRepair(t)) return setup("", true, task);
      if ((op === "redirect" || op === "followup") && task && !live(t)) return talkTo(task, op === "redirect");
    }
    if (op === "review") { hide(); return review(); }
    if (op === "assign" && canRepair(t)) return setup("", true);
    if (op === "verify") {
      const criterion = t.criteria.find(x => x.id === b.dataset.criterion && x.status === "unverified");
      if (!criterion || criterion.id === "host-test") return;
      show("手动核对验收条件", quote(criterion.title) + note(criterion.evidence) +
        note("请在核对实际结果后确认。这一项将标记为人工确认。"), "我已核对",
        () => command({ action: "verify", criterion_id: criterion.id }));
      action.keepSheet = true;
      return;
    }
    if (op === "cancel") return show("取消本次协作？", "会停止后续执行，保留已有修改和交接记录。取消后无法继续本次协作。",
      "取消协作", () => command({ action: "cancel" }), true);
    if (op === "resume" && uncertainNodes(t).length) {
      const list = uncertainNodes(t);
      return show("核对状态不明的写入任务",
        note("以下写入任务在重启前状态不明，可能已在项目中留下部分改动：" + list.map(s => s.title).join("、")) +
        note("请先检查项目文件与变更。确认继续将重新执行这些节点；若文件已完整，请先进入对应节点点击「标记已完成」。"),
        "我已核对，重试这些节点", () => command({ action: "resume", confirm_uncertain: true }));
    }
    if (op === "retry" && (serialRetry(t) || t.retryWriteIds?.length)) {
      const serial = serialRetry(t);
      const affected = (t.diagnostic?.affected_nodes || []).map(id => t.steps.find(s => s.id === id)?.title || id);
      return show(serial ? "改为逐个实施？" : "重新判断已写入的任务？",
        (serial ? note("请先确认项目文件和已有改动。失败的并行任务将直接在项目目录中逐个执行。") : "") +
        (t.retryWriteIds?.length ? note(writeWarning(t, t.retryWriteIds)) : "") +
        (affected.length ? note("将影响的节点：" + affected.join("、")) : ""),
        serial ? "逐个执行" : "已核对，重试", () => command({ action: "retry",
          ...(t.retryWriteIds?.length && { confirm_invalidated_writes: true }) }));
    }
    if (["pause", "resume", "retry", "repair", "accept"].includes(op)) void execute(() => command({ action: op }));
  });
  for (const el of [sheet, dialog]) {
    el.addEventListener("cancel", e => { e.preventDefault(); back(); });
    el.addEventListener("click", e => {
      if (e.target !== el) return;
      const rect = el.getBoundingClientRect();
      if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) back();
    });
  }
  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && !e.defaultPrevented && !document.querySelector("dialog[open]") && opened()) hide();
  });
  return { open, mountInWorkbench, hide, setup, amend, sync, syncApprovals, close, back, preview,
    playbookPicker: () => dialog.open && action?.setPlaybook };
}

