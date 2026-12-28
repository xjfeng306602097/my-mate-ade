// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { fail, graph } from "./graph.js";
import type { Step, Team, TeamTarget } from "./team.js";
import { modeFor } from "./team-policy.js";

export const work = (node: Step) => node.kind === "write" || node.kind === "inspect";

function fields(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(400, "分工格式不正确。");
  return value as Record<string, unknown>;
}

// Scheduling metadata only. Never use these paths as project grants or tool permissions.
function writeScopes(value: unknown): string[] | undefined {
  if (value == null) return;
  if (!Array.isArray(value) || value.length > 16) fail(400, "每个实施任务最多声明 16 个写入路径。");
  const scopes = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== "string" || !raw.trim() || raw.length > 256 || /[\x00-\x1f]/u.test(raw))
      fail(400, "写入范围需要填写有效的项目相对路径，每个路径最多 256 个字符。");
    const path = raw.trim().replaceAll("\\", "/");
    const parts = path.split("/");
    if (path.startsWith("/") || path.includes(":") || parts.includes(".."))
      fail(400, "写入范围仅支持项目内的相对路径。");
    scopes.add(parts.filter(part => part && part !== ".").join("/") || ".");
  }
  return [...scopes];
}

// The model proposes a topology and chooses from known targets. Only the
// user's edited graph can name a new model. Both go through the same validator.
export function teamGraph(team: Team, raw: unknown, planId: string, proposal: boolean,
  target: (value: unknown) => TeamTarget): Step[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 24) fail(400, "协作计划需要 1 至 24 个任务。");
  const rows = new Map<string, { item: ReturnType<typeof fields>; role: TeamTarget }>();
  const prefix = "r" + team.round + "-task-";
  const installed = team.agents ?? [team.writer, team.lead, team.reviewer];
  const idOf = (id: unknown) => {
    if (typeof id !== "string") fail(400, "任务编号无效。");
    if (id.startsWith(prefix) && !proposal) return id.slice(prefix.length);
    if (/^r\d+-/.test(id)) fail(400, "不能使用其他轮次的任务编号。");
    return id;
  };
  const defs = graph(raw.map(value => {
    const item = fields(value);
    const id = idOf(item.id);
    const provider = item.provider ?? item.agent ?? (proposal ? team.writer.provider : undefined);
    const known = installed.find(a => a.provider === provider && a.model === item.model)
      ?? installed.find(a => a.provider === provider);
    if (!known) fail(400, "计划指定了未加入本次协作的 Agent。");
    const role = proposal ? target(known) : target(item);
    if (item.kind !== "write" && item.kind !== "inspect" && !(proposal && item.kind === undefined))
      fail(400, "任务只能选择排查或实施。");
    if (item.kind === "write" && (known as { readonly?: boolean }).readonly)
      fail(403, "只读扩展适配器不支持写入型任务（write），请改选排查（inspect）或切换具备写入能力的 Agent。");
    if (!Array.isArray(item.depends_on)) fail(400, "请指定任务依赖。");
    rows.set(id, { item, role });
    return { id, name: item.name ?? item.title, instruction: item.instruction,
      depends_on: item.depends_on.map(idOf), agent: role.provider, model: role.model };
  }));
  return defs.map(def => {
    const { item, role } = rows.get(def.id)!;
    const original = team.steps.find(s => s.id === prefix + def.id);
    if (!proposal && item.review_after !== undefined && typeof item.review_after !== "boolean")
      fail(400, "请明确是否需要人工审核。");
    const reviewAfter = team.reviewPolicy === "all" || (team.reviewPolicy === "key" &&
      (item.review_after === true || (!proposal && item.review_after === undefined && original?.review_after)));
    const reason = proposal && team.routing === "auto" && typeof item.reason === "string" ? item.reason :
      original && original.provider === role.provider && original.model === role.model &&
      original.instruction === def.instruction && original.kind === item.kind ? original.reason : undefined;
    const deps = def.depends_on;
    const policy = item.join_policy ?? "all";
    if (policy !== "all" && policy !== "any" && policy !== "quorum") fail(400, "汇合策略无效。");
    if (policy !== "all" && !deps.length) fail(400, "汇合需要上游任务。");
    const count = item.join_quorum;
    if (policy === "quorum" && (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > deps.length))
      fail(400, "汇合数量必须在上游任务数量范围内。");
    let when: Step["when"];
    if (item.when !== undefined) {
      const gate = fields(item.when);
      const id = idOf(gate.node_id);
      if (!deps.includes(id) || policy !== "all" || (gate.outcome !== "completed" && gate.outcome !== "failed"))
        fail(400, "分支条件必须引用直接上游任务的成功或失败结果。");
      when = { node_id: prefix + id, outcome: gate.outcome };
    }
    // Older clients confirm the whole plan without sending write_scope. Retain existing
    // scopes on those edits. New clients explicitly send [] when a user clears the field.
    const writeScope = item.kind === "write"
      ? writeScopes(!proposal && item.write_scope === undefined ? original?.write_scope : item.write_scope)
      : undefined;
    const skills = Array.isArray(item.skills)
      ? item.skills.filter((x): x is string => typeof x === "string" && x.trim().length > 0 && x.length <= 80).map(x => x.trim()).slice(0, 8)
      : undefined;
    const mcpServers = Array.isArray(item.mcp_servers)
      ? item.mcp_servers.filter((x): x is string => typeof x === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(x.trim())).map(x => x.trim()).slice(0, 8)
      : undefined;
    return {
      ...role, ...(!proposal && modeFor(team,role,item.kind,item.mode)),
      ...(reason && { reason }), ...(reviewAfter && { review_after:true }),
      ...(writeScope?.length && { write_scope: writeScope }),
      ...(skills?.length && { skills }),
      ...(mcpServers?.length && { mcp_servers: mcpServers }),
      id: prefix + def.id, kind: item.kind === "inspect" ? "inspect" : "write",
      title: def.name, instruction: def.instruction, status: "pending", attempts: [], summary: "", round: team.round,
      depends_on: deps.length ? deps.map(id => prefix + id) : [planId],
      join_policy: policy, ...(policy === "quorum" && { join_quorum: Number(count) }), ...(when && { when }),
    };
  });
}

export function parentsOf(node: Step, steps: Step[]) {
  return node.depends_on.map(id => steps.find(s => s.id === id) ?? fail(409, "缺少上游任务。"));
}

const activeParent = (p: Step) => p.status !== "skipped" || p.userSkipped;
const requiredCount = (node: Step) => node.join_policy === "any" ? 1 : node.join_quorum!;

// A missed condition is different from a failed prerequisite. Neutral branches
// disappear at a join, but an entirely inactive branch must stay inactive.
export function disposition(node: Step, steps: Step[]): "ready" | "wait" | "skip" | "blocked" {
  const parents = parentsOf(node, steps);
  if (!parents.length) return "ready";
  // Delegation adds mandatory prerequisites, never additional votes toward an
  // existing any/quorum join. A post-delivery child points the opposite way.
  const children = parents.filter(p => p.parent_node_id === node.id);
  if (children.some(p => p.status === "failed")) return "blocked";
  if (children.some(p => p.status !== "completed" && p.status !== "skipped")) return "wait";
  const active = parents.filter(p => p.parent_node_id !== node.id && activeParent(p));
  if (children.length === parents.length) return "ready";
  if (!active.length) return "skip";
  const done = active.filter(p => p.status === "completed" || (p.status === "skipped" && p.userSkipped)).length;
  const open = active.some(p => p.status !== "completed" && p.status !== "failed" && !(p.status === "skipped" && p.userSkipped));
  if (node.join_policy === "any" || node.join_policy === "quorum") {
    if (active.some(p => p.review_after && !p.userSkipped && (p.status === "pending" || p.status === "running" ||
      (p.status === "completed" && p.attempts.at(-1)?.decision?.action !== "approve_step")))) return "wait";
    return done >= requiredCount(node) ? "ready" : open ? "wait" : "blocked";
  }
  if (open) return "wait";
  if (node.when && !active.some(p => p.id === node.when!.node_id && p.status === node.when!.outcome))
    return "skip";
  if (active.some(p => p.status === "failed" && p.id !== node.when?.node_id)) return "blocked";
  return "ready";
}

// A consumer may still be waiting on another parent even though the failed
// input is already indispensable. Retry must include that failure now.
function needsSuccess(consumer: Step, failed: Step, steps: Step[]) {
  if (!work(consumer) || (consumer.status !== "pending" && consumer.status !== "interrupted") ||
      !consumer.depends_on.includes(failed.id)) return false;
  if (failed.parent_node_id === consumer.id) return true;
  if (consumer.join_policy === "any" || consumer.join_policy === "quorum") {
    const possible = parentsOf(consumer, steps).filter(p => p.parent_node_id !== consumer.id && activeParent(p) && p.status !== "failed");
    return possible.length < requiredCount(consumer);
  }
  // The condition itself consumes an outcome, not a successful input.
  // Let a separate gate run and re-evaluate once its outcome is known.
  const gate = consumer.when;
  return !gate || (gate.node_id !== failed.id && steps.some(p => p.id === gate.node_id && p.status === gate.outcome));
}

export function recoveryTarget(node: Step, steps: Step[]) {
  if (steps.some(s => needsSuccess(s, node, steps))) return;
  return steps.find(s => s.status === "completed" && work(s) && s.depends_on.includes(node.id) &&
    (s.join_policy === "any" || s.join_policy === "quorum" ||
      (s.when?.node_id === node.id && s.when.outcome === "failed")));
}

export function handled(node: Step, steps: Step[]) {
  return !!recoveryTarget(node, steps);
}

export function retrySteps(steps: Step[]) {
  return steps.filter(s => s.status === "interrupted" || (s.status === "failed" && !handled(s, steps)));
}

// Derive this from the same graph as retry/block. Never persist it on a
// failed attempt: reopening its successful consumer can invalidate recovery.
export function roundOutcome(team: Team) {
  const steps = team.steps.filter(s => s.round === team.round);
  const tasks = steps.filter(work);
  const recovered = new Map<string, Step>();
  const inactive = tasks.filter(s => s.status === "skipped" && !s.userSkipped);
  for (const failed of tasks.filter(s => s.status === "failed")) {
    const target = recoveryTarget(failed, steps);
    if (target) recovered.set(failed.id, target);
  }
  const done = tasks.filter(s => s.status === "completed").length;
  const outstanding = tasks.filter(s => s.status !== "completed" && !inactive.includes(s) && !recovered.has(s.id));
  return { done, total: done + outstanding.length, recovered, inactive, outstanding };
}

export function childMessage(node: Step, role: "assistant" | "user", text: string) {
  const history = node.messages ??= [];
  history.push({ role, text: text.slice(0, 4000),
    ...(role === "assistant" && node.provider !== "host" && {provider:node.provider}) });
  if (history.length > 12) history.splice(0, history.length - 12);
}

export function downstream(team: Team, id: string) {
  const affected = new Set([id]);
  // Steps are stored in topological order. Keep unrelated receipts and usage.
  for (const step of team.steps) {
    if (step.round !== team.round || step.kind === "plan") continue;
    if (work(step) && !affected.has(step.id) && !step.depends_on.some(id => affected.has(id))) continue;
    affected.add(step.id);
  }
  return affected;
}

// Recompute in topological order. A completed early any/quorum join can stay
// valid if it ran without the changed inputs and still has enough other votes.
export function dependentResults(team: Team, roots: Step[]) {
  const changed = new Set(roots.map(s => s.id));
  const affected: Step[] = [];
  for (const step of team.steps) {
    if (step.round !== team.round || !work(step) || step.userSkipped || changed.has(step.id) ||
        !step.depends_on.some(id => changed.has(id))) continue;
    if (step.awaitingSubtasks && parentsOf(step, team.steps).every(p => !changed.has(p.id) || p.parent_node_id === step.id)) continue;
    if (step.status === "completed" && (step.join_policy === "any" || step.join_policy === "quorum")) {
      const inputs = step.attempts.at(-1)?.inputs?.upstream;
      const votes = parentsOf(step, team.steps).filter(p => !changed.has(p.id) &&
        (p.status === "completed" || (p.status === "skipped" && p.userSkipped)));
      if (inputs && !inputs.some(id => changed.has(id)) && votes.length >= requiredCount(step)) continue;
    }
    changed.add(step.id);
    affected.push(step);
  }
  return affected;
}

export function completedWrites(steps: Step[]) {
  return steps.filter(s => s.kind === "write" && (s.status === "completed" || s.awaitingSubtasks));
}

export function resetDelivery(team: Team, keepAssignment = false) {
  const current = team.steps.filter(s => s.round === team.round);
  const tasks = current.filter(work);
  const depended = new Set(tasks.flatMap(s => s.depends_on));
  for (const step of current) {
    if (step.kind !== "review" && step.kind !== "test") continue;
    const last = step.attempts.at(-1);
    if (step.kind === "review" && last?.status === "completed" && step.summary)
      last.verdict ??= step.summary.slice(0, 6000);
    if (tasks.length && (step.kind === "test" || !team.test))
      step.depends_on = tasks.filter(s => !depended.has(s.id)).map(s => s.id);
    step.status = "pending";
    step.summary = "";
    delete step.passed;
    delete step.diagnostic;
    if (!keepAssignment) {
      delete step.recheckOnly;
      delete step.assignedCheck;
    }
  }
  for (const c of team.criteria) {
    c.status = "pending";
    delete c.node_id;
    c.evidence = "";
  }
}

export function reopen(team: Team, node: Step) {
  const affected = downstream(team, node.id);
  // Returning a draft at a human gate continues the same assignment.
  const continueReview = team.phase === "awaiting_review";
  for (const step of team.steps) {
    // Automatic branch skips must be evaluated again after a new upstream
    // result. An explicit skip remains the user's decision for this round.
    if (!work(step) || !affected.has(step.id) || (step.status === "skipped" && step.userSkipped)) continue;
    if (step.id !== node.id && step.attempts.length) {
      for (const m of step.messages ?? []) if (m.role === "assistant") m.superseded = true;
      for (const msg of team.mailbox ?? []) {
        if (msg.round === team.round && (msg.status === "requested" || msg.status === "delivered") &&
            (msg.to_node === step.id || msg.from_node === step.id)) {
          msg.status = "cancelled";
        }
      }
    }
    step.status = "pending";
    delete step.awaitingSubtasks;
    delete step.candidateTest;
    delete step.patchGroup;
    delete step.passed;
    if (!continueReview) {
      delete step.recheckOnly;
      delete step.assignedCheck;
    }
    step.summary = "";
  }
  resetDelivery(team, continueReview);
  delete team.error;
  team.phase = "implementing";
}
