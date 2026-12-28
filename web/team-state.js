// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { taskLimit } from "./limits.js";
// Count outstanding deliverables. A matched fallback replaces the failed
// path, inactive alternatives are neutral, manual omissions stay visible.
export const isTeamTask = step => step.kind === "write" || step.kind === "inspect";
export const teamTasks = team => (team?.steps || []).filter(s => s.round === team.round && isTeamTask(s));

// A plan may assign identical titles to different agents. Use the same
// task numbers as the flow diagram only when the title is ambiguous.
export function teamTaskName(work, step) {
  return work.some(s => s.id !== step.id && s.title === step.title)
    ? String(work.indexOf(step) + 1).padStart(2, "0") + " · " + step.title
    : step.title;
}

export function teamProgress(team) {
  const work = teamTasks(team);
  const count = status => work.filter(s => s.status === status).length;
  const done = count("completed");
  const skipped = work.filter(s => s.status === "skipped");
  const manual = skipped.filter(s => s.userSkipped).length;
  const recovered = work.filter(s => s.status === "failed" && s.resolvedBy);
  const failed = count("failed") - recovered.length;
  const interrupted = count("interrupted");
  const total = work.length - recovered.length - (skipped.length - manual);
  const fraction = total ? `${done}/${total}` : "";
  const exceptions = [
    manual && `手动跳过 ${manual} 项`,
    recovered.length && `已恢复 ${recovered.length} 项`,
    skipped.length > manual && `分支未触发 ${skipped.length - manual} 项`,
    failed && `失败 ${failed} 项`,
    interrupted && `中断 ${interrupted} 项`,
  ].filter(Boolean).join(" · ");
  return { work, done, total, fraction, exceptions, manual, failed, interrupted, recovered };
}

export function canReuseTeam(team) {
  if (team?.phase !== "accepted" || team.orchestration !== "dag" ||
      team.preview_checks?.at(-1)?.passed === false || team.steps.some(s => s.userSkipped || s.changes?.unmerged)) return false;
  const { done, total } = teamProgress(team);
  return done === total && team.steps.some(s => isTeamTask(s) && s.status === "completed") &&
    !team.criteria?.some(c => ["failed", "blocked", "unverified"].includes(c.status));
}

// Both the session action and the catalog download the same portable shape.
export function playbookFile(pb) {
  return {
    schema_version: 1,
    id: String(pb.id).replace(/^(?:project|plugin:[^:]+):/, ""),
    name: pb.name, description: pb.description,
    ...(pb.default_mode && { default_mode: pb.default_mode }),
    reviewPolicy: pb.reviewPolicy || "auto",
    parallelWrites: pb.parallelWrites !== false,
    ...(pb.acceptance_criteria?.length && { acceptance_criteria: pb.acceptance_criteria }),
    nodes: pb.nodes,
  };
}

export function strictBlueprint(pb) {
  return {
    id: pb.id, name: pb.name,
    nodes: pb.nodes.map(n => ({
      id: n.id, title: n.name, kind: n.kind, provider: n.agent,
      ...(n.model && { model: n.model }),
      ...(n.effort && { effort: n.effort }),
      depends_on: [...(n.depends_on || [])],
      ...(n.join_policy && { join_policy: n.join_policy }),
      ...(n.join_quorum && { join_quorum: n.join_quorum }),
      ...(n.when !== undefined && { when: { ...n.when } }),
      ...(n.review_after && { review_after: true }),
      ...(n.write_scope?.length && { write_scope: [...n.write_scope] }),
      ...(n.skills?.length && { skills: [...n.skills] }),
      ...(n.mcp_servers?.length && { mcp_servers: [...n.mcp_servers] }),
      instruction: n.instruction,
    })),
    ...(pb.acceptance_criteria?.length && { criteria: pb.acceptance_criteria }),
  };
}

// A draft belongs to one session, round, task and attempt. A dropdown's first
// option is not a fallback address if a recipient disappears during a refresh.
export function teamStepToken(team, step, action = "steer") {
  const attempt = step?.attempts?.at(-1);
  return JSON.stringify([team.round, action, step?.id, step?.title, step?.provider, step?.model,
    attempt?.attempt, attempt?.started_at, team.steps?.[0]?.attempts?.[0]?.started_at]);
}

function recipient(team, action, step, label, placeholder) {
  const attempt = step?.attempts?.at(-1);
  const value = step ? action + ":" + step.id : action;
  return {
    value, token: teamStepToken(team, step, action), action, title: action === "steer" ? label : step?.title, label, placeholder,
    node_id: step?.id, attempt: attempt?.attempt,
    delivery: action === "steer" ? (attempt?.liveSteer ? "live" : "queue") : undefined,
    waiting: step?.messages?.some(m => ["queued", "sending", "restarting"].includes(m.steering)),
  };
}

function recipients(team, canSteer) {
  if (!team || ["cancelled", "accepted"].includes(team.phase)) return [];
  const work = teamTasks(team);
  if (team.phase === "awaiting_review") {
    const gate = work.find(s => s.id === team.reviewId);
    return gate ? [recipient(team, "return_step", gate, "退回修改 · " + gate.title, "填写审核意见，发送后退回此任务修改…")] : [];
  }
  const choices = canSteer && team.orchestration === "dag" && team.phase === "implementing"
    ? work.filter(s => s.status === "running" && !s.awaitingMerge && Number.isInteger(s.attempts?.at(-1)?.attempt))
        .map(s => {
          const label = teamTaskName(work, s);
          return recipient(team, "steer", s, label, "给「" + label + "」补充指令…");
        })
    : [];
  const live = ["analyzing", "implementing", "testing", "reviewing"].includes(team.phase);
  choices.push(recipient(team, "amend", null, live ? "新需求（中断并重规划）" : "补充需求 · 重新规划",
    team.phase === "planned" ? "补充要求，重新生成计划…" : "输入新需求，重新规划协作…"));
  return choices;
}

export function teamComposer(s) {
  const choices = recipients(s.detail?.team, s.teamSteer);
  const saved = s.teamDraftTargets?.get(s.id);
  const hasDraft = Boolean(s.draft?.trim());
  const match = saved && choices.find(c => c.token === saved.token);
  // On reconnect an older client may have restored only the text. In that case
  // require a fresh choice, including when there is just one remaining task.
  const stale = !match && Boolean(saved || (hasDraft && choices.length));
  const target = match || (!stale && choices.length <= 2 ? choices[0] : undefined);
  const closed = !choices.length && Boolean(saved);
  const delivery = match && saved.delivery === "queue" ? "queue" : target?.delivery;
  const limit = target?.action === "amend" || !target ? taskLimit : 4000;
  const overLimit = (s.draft?.trim().length || 0) > limit;
  const hint = stale
    ? (saved?.title ? `「${saved.title}」已结束或已变化。` : "") +
      (closed ? "协作已结束。" : (hasDraft ? "草稿已保留，" : "") + "请重新选择发送目标。")
    : !target ? "请选择接收指令的任务。"
    : overLimit ? `超过 ${limit} 字，请缩短后再发送。草稿已保留。`
    : target.waiting ? "上条指令仍在处理中。"
    : delivery === "live" ? "实时发送" : delivery === "queue" ? "本轮结束后续跑" : target.label;
  return {
    choices, target, saved, closed, stale, limit, overLimit, delivery, hint,
    disabled: !target || overLimit || target.waiting,
    placeholder: target?.placeholder || "选择任务后补充指令…",
  };
}

export function chooseTeamRecipient(s, value) {
  const choice = teamComposer(s).choices.find(c => c.value === value);
  if (!choice) return false;
  s.teamDraftTargets.set(s.id, choice);
  return true;
}

export function bindTeamDraft(s, nextText) {
  if (!nextText.trim()) {
    if (s.draft?.trim()) s.teamDraftTargets.delete(s.id);
    return;
  }
  if (!s.detail?.team || ["accepted", "cancelled"].includes(s.detail.team.phase)) return;
  // Only infer an address if the user hasn't picked one before typing.
  if (!s.teamDraftTargets.has(s.id)) {
    s.teamDraftTargets.set(s.id, teamComposer(s).target || { token: "" });
  }
}
