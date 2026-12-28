// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { clean } from "../agents/common.js";
import type { Provider } from "../agents/discovery.js";
import { harnessOptions } from "../agents/harness.js";
import { fail, required } from "./graph.js";
import { completedWrites, dependentResults, downstream, reopen, resetDelivery, teamGraph, work } from "./team-graph.js";
import { elevatedWrite, rememberPlan, spending } from "./team-policy.js";
import type { Step, Team, TeamTarget } from "./team.js";
import type { Usage } from "../usage/summary.js";

export const MAX_DELEGATION_DEPTH = 3;

export type AgentMessageStatus = "requested" | "delivered" | "replied" | "timed_out" | "cancelled";

export type AgentMessage = {
  id: string;
  client_id?: string;
  from_node: string;
  from_attempt?: number;
  to_node: string;
  round: number;
  target_attempt?: number;
  kind: "request" | "reply";
  status?: AgentMessageStatus;
  sender_bound_by_host?: boolean;
  in_reply_to?: string;
  body: string;
  reply_body?: string;
  replied_at?: string;
  late_reply?: boolean;
  late_reply_body?: string;
  late_reply_at?: string;
  consulted_completed_peer?: boolean;
  extra_calls?: number;
  extra_tokens?: number;
  usage?: Usage;
  created_at: string;
  receipt?: { delivered_at: string; delivered_attempt: number };
};

export type ReplanProposal = {
  id: string;
  proposed_by: string;
  sender_bound_by_host?: boolean;
  round: number;
  baseline_plan_version?: number;
  baseline_revision?: number;
  reason: string;
  add_nodes: Array<{
    id: string;
    name: string;
    instruction: string;
    kind: "write" | "inspect";
    provider: Provider;
    model?: string;
    effort?: string;
    depends_on: string[];
    review_after?: boolean;
    write_scope?: string[];
  }>;
  rewire?: Array<{ node_id: string; add_depends_on: string[] }>;
  impact: {
    added_nodes: string[];
    dependency_changes?: Array<{ node_id: string; add_depends_on: string[] }>;
    affected_nodes: string[];
    preserved_branches?: string[];
    running_nodes?: string[];
    estimated_extra_calls: number;
    budget_ok: boolean;
    permission_impact?: string;
  };
  status: "pending" | "approved" | "rejected";
  created_at: string;
  decided_at?: string;
};

const now = () => new Date().toISOString();

// --- P1-01: Agent Direct Communication (Mailbox) ---

export function postAgentMessage(team: Team, body: Record<string, unknown>): AgentMessage {
  if (team.orchestration !== "dag") fail(409, "仅 DAG 协作支持节点间直接通信。");
  const mailbox = team.mailbox ?? [];
  const fromId = required(body.from_node, "发送节点", 128);
  const toId = required(body.to_node, "接收节点", 128);
  if (fromId === toId) fail(400, "节点不能向自己发送消息。");
  const from = team.steps.find(s => s.id === fromId && s.round === team.round && work(s));
  const to = team.steps.find(s => s.id === toId && s.round === team.round && work(s));
  if (!from || !to) fail(404, "发送或接收节点不存在于当前轮次。");
  const kind = body.kind === "reply" ? "reply" : "request";
  const text = clean(required(body.body, "消息内容", 4000));
  if (body.round !== undefined && body.round !== team.round) {
    fail(409, "旧轮次的消息不能投递到当前轮次。");
  }
  const currentTargetAttempt = to.attempts.at(-1)?.attempt ?? 0;
  if (body.target_attempt !== undefined && body.target_attempt !== currentTargetAttempt) {
    fail(409, "目标节点已更换执行轮次，旧消息不会投递给新的执行者。");
  }
  const fromAttempt = from.attempts.at(-1)?.attempt ?? 0;
  if (body.from_attempt !== undefined && body.from_attempt !== fromAttempt)
    fail(409, "发送节点已更换执行轮次。");
  // ACP peers number their own messages independently. Keep the wire ID when
  // possible, but give every mailbox entry a unique host ID for routing replies.
  const clientId = typeof body.message_id === "string" && /^[\w-]{1,128}$/.test(body.message_id)
    ? body.message_id : randomUUID();
  const existing = mailbox.find(m => (m.client_id ?? m.id) === clientId && m.round === team.round &&
    m.from_node === fromId && (m.from_attempt ?? 0) === fromAttempt && !!m.sender_bound_by_host === (body.sender_bound_by_host === true));
  if (existing) {
    if (existing.to_node !== toId || existing.kind !== kind || existing.body !== text ||
        existing.in_reply_to !== (kind === "reply" ? body.in_reply_to : undefined))
      fail(409, "消息编号已用于另一条请求，请使用新编号。");
    return existing;
  }
  const msgId = mailbox.some(m => m.id === clientId) ? randomUUID() : clientId;
  let in_reply_to: string | undefined;
  let parentMsg: AgentMessage | undefined;
  if (kind === "reply" && typeof body.in_reply_to === "string") {
    parentMsg = mailbox.find(m => m.id === body.in_reply_to && m.round === team.round);
    if (!parentMsg) fail(404, "回复的原消息不存在或不属于当前轮次。");
    if (parentMsg.kind !== "request" || parentMsg.from_node !== toId || parentMsg.to_node !== fromId ||
        parentMsg.status === "replied" || (parentMsg.from_attempt && parentMsg.from_attempt !== currentTargetAttempt) ||
        (parentMsg.receipt && parentMsg.receipt.delivered_attempt !== fromAttempt))
      fail(409, "回复与原请求的收发节点、尝试或状态不匹配。");
    in_reply_to = parentMsg.id;
  }
  const entry: AgentMessage = {
    id: msgId,
    ...(msgId !== clientId ? { client_id: clientId } : {}),
    from_node: fromId,
    from_attempt: fromAttempt,
    to_node: toId,
    round: team.round,
    target_attempt: currentTargetAttempt,
    kind,
    status: "requested",
    ...(body.sender_bound_by_host === true ? { sender_bound_by_host: true } : {}),
    ...(in_reply_to ? { in_reply_to } : {}),
    body: text,
    created_at: now(),
  };
  if (parentMsg) {
    if (parentMsg.status === "timed_out" || parentMsg.status === "cancelled") {
      // Never flip an already-timed-out or cancelled request back to "replied"; preserve as late_reply!
      parentMsg.late_reply_body = text;
      parentMsg.late_reply_at = entry.created_at;
      entry.late_reply = true;
    } else {
      parentMsg.status = "replied";
      parentMsg.reply_body = text;
      parentMsg.replied_at = entry.created_at;
      pendingReplies.get(parentMsg)?.stop.abort();
    }
  }
  team.mailbox = mailbox;
  mailbox.push(entry);
  if (mailbox.length > 100) mailbox.splice(0, mailbox.length - 100);
  return entry;
}

export function cancelPendingMessages(team: Team, nodeId: string) {
  for (const msg of team.mailbox ?? []) {
    if (msg.round !== team.round) continue;
    if ((msg.from_node === nodeId || msg.to_node === nodeId) && (!msg.status || msg.status === "requested" || msg.status === "delivered")) {
      msg.status = "cancelled";
      pendingReplies.get(msg)?.stop.abort();
    }
  }
}

export function deliverableMessages(team: Team, node: Step): AgentMessage[] {
  const mailbox = team.mailbox;
  if (!mailbox?.length) return [];
  const attemptNum = node.attempts.at(-1)?.attempt ?? 1;
  const out: AgentMessage[] = [];
  for (const msg of mailbox) {
    if (msg.to_node !== node.id || msg.round !== team.round || msg.late_reply ||
        msg.status === "cancelled" || msg.status === "timed_out") continue;
    // Never deliver stale messages intended for an older attempt/executor
    if (msg.target_attempt !== undefined && msg.target_attempt > attemptNum) continue;
    if (msg.receipt && msg.receipt.delivered_attempt !== attemptNum) continue;
    if (!msg.receipt) msg.receipt = { delivered_at: now(), delivered_attempt: attemptNum };
    if (!msg.status || msg.status === "requested") msg.status = "delivered";
    out.push(msg);
  }
  return out;
}

// --- P1-02: Dynamic Replanning ---

export function canAffordReplan(team: Team, extraCalls: number) {
  return !team.budget?.calls || spending(team).calls + extraCalls <= team.budget.calls;
}

export function proposeReplan(
  team: Team,
  body: Record<string, unknown>,
  target: (value: unknown) => TeamTarget
): ReplanProposal {
  if (team.orchestration !== "dag") fail(409, "仅 DAG 协作支持动态重规划。");
  const proposedBy = required(body.proposed_by, "提议节点", 128);
  const proposer = team.steps.find(s => s.id === proposedBy && s.round === team.round && work(s));
  if (!proposer) fail(404, "提议节点不存在于当前轮次。");
  const reason = clean(required(body.reason, "重规划原因", 2000));
  if (!Array.isArray(body.add_nodes) || !body.add_nodes.length || body.add_nodes.length > 8)
    fail(400, "请提供 1 至 8 个待新增节点。");

  const prefix = "r" + team.round + "-task-";
  const planner = team.steps.find(s => s.kind === "plan" && s.round === team.round) ?? fail(409, "缺少规划节点。");
  const existingWork = team.steps.filter(s => s.round === team.round && work(s));
  const existingIds = new Set(existingWork.map(s => s.id));

  const addNodes: ReplanProposal["add_nodes"] = [];
  for (const raw of body.add_nodes) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail(400, "新增节点格式不正确。");
    const item = raw as Record<string, unknown>;
    const rawId = required(item.id, "节点编号", 64);
    const fullId = rawId.startsWith(prefix) ? rawId : prefix + rawId;
    if (existingIds.has(fullId)) fail(409, "节点编号已存在：" + rawId);
    const role = target(item);
    if (item.kind !== "write" && item.kind !== "inspect") fail(400, "新增节点类型须为 write 或 inspect。");
    const deps = Array.isArray(item.depends_on) ? item.depends_on.map(String) : [];
    addNodes.push({
      id: rawId.startsWith(prefix) ? rawId.slice(prefix.length) : rawId,
      name: clean(required(item.name ?? item.title, "节点名称", 100)),
      instruction: clean(required(item.instruction, "任务指令", 4000)),
      kind: item.kind,
      provider: role.provider,
      ...(role.model ? { model: role.model } : {}),
      ...(role.effort ? { effort: role.effort } : {}),
      depends_on: deps,
      ...(item.review_after === true ? { review_after: true } : {}),
      ...(Array.isArray(item.write_scope) ? { write_scope: item.write_scope.map(String) } : {}),
    });
  }

  const rewire: NonNullable<ReplanProposal["rewire"]> = [];
  if (Array.isArray(body.rewire)) {
    for (const item of body.rewire) {
      if (!item || typeof item !== "object" || Array.isArray(item)) fail(400, "依赖调整格式不正确。");
      const r = item as Record<string, unknown>;
      const nodeId = required(r.node_id, "目标节点", 128);
      if (!existingIds.has(nodeId)) fail(404, "待调整依赖的节点不存在：" + nodeId);
      const addDeps = Array.isArray(r.add_depends_on) ? r.add_depends_on.map(d => {
        const s = String(d);
        return s.startsWith(prefix) ? s : prefix + s;
      }) : [];
      if (addDeps.length) rewire.push({ node_id: nodeId, add_depends_on: addDeps });
    }
  }

  // Dry-run graph validation (cycle check, max 24 nodes, valid providers)
  const mergedSpec = buildMergedNodeSpecs(team, existingWork, addNodes, rewire, prefix);
  teamGraph(team, mergedSpec, planner.id, false, target);

  const affected = new Set<string>();
  // An addition, even with no rewired edge, invalidates a completed verdict.
  for (const s of team.steps) {
    if (s.round === team.round && (s.kind === "test" || s.kind === "review") && s.status === "completed") affected.add(s.id);
  }
  for (const r of rewire) {
    for (const id of downstream(team, r.node_id)) affected.add(id);
  }
  for (const step of existingWork) if (step.userSkipped) affected.delete(step.id);
  const addedFullIds = addNodes.map(n => prefix + n.id);
  const preservedBranches = existingWork
    .filter(s => s.status === "completed" && !affected.has(s.id))
    .map(s => s.id);
  const runningNodes = existingWork
    .filter(s => s.status === "running")
    .map(s => s.id);
  const estimated_extra_calls = addNodes.length + team.steps.filter(s => affected.has(s.id) && s.provider !== "host").length;
  const budget_ok = canAffordReplan(team, estimated_extra_calls);
  const writeAdded = addNodes.filter(n => n.kind === "write").length;
  const permission_impact = writeAdded > 0
    ? `新增 ${writeAdded} 个写入节点（沿用当前项目授权，无自动提权）`
    : "仅新增只读排查节点，不涉及文件写入权限变化";
  const baseline_plan_version = team.versions?.at(-1)?.version ?? 1;

  const proposal: ReplanProposal = {
    id: typeof body.proposal_id === "string" && /^[\w-]{1,128}$/.test(body.proposal_id) ? body.proposal_id : randomUUID(),
    proposed_by: proposedBy,
    ...(body.sender_bound_by_host === true ? { sender_bound_by_host: true } : {}),
    round: team.round,
    baseline_plan_version,
    ...(typeof body.baseline_revision === "number" ? { baseline_revision: body.baseline_revision } : {}),
    reason,
    add_nodes: addNodes,
    ...(rewire.length ? { rewire } : {}),
    impact: {
      added_nodes: addedFullIds,
      dependency_changes: rewire.map(r => ({ node_id: r.node_id, add_depends_on: [...r.add_depends_on] })),
      affected_nodes: [...affected],
      preserved_branches: preservedBranches,
      running_nodes: runningNodes,
      estimated_extra_calls,
      budget_ok,
      permission_impact,
    },
    status: "pending",
    created_at: now(),
  };
  const list = team.replans ??= [];
  const existing = list.find(p => p.id === proposal.id && p.round === team.round);
  if (existing) return existing;
  list.push(proposal);
  return proposal;
}

function buildMergedNodeSpecs(
  team: Team,
  existingWork: Step[],
  addNodes: ReplanProposal["add_nodes"],
  rewire: NonNullable<ReplanProposal["rewire"]>,
  prefix: string
) {
  const workIds = new Set(existingWork.map(s => s.id));
  const rewireMap = new Map<string, string[]>();
  for (const r of rewire) {
    rewireMap.set(r.node_id, [...(rewireMap.get(r.node_id) ?? []), ...r.add_depends_on]);
  }
  const existingSpecs = existingWork.map(s => ({
    id: s.id,
    name: s.title,
    instruction: s.instruction || "",
    kind: s.kind,
    provider: s.provider,
    ...(s.model ? { model: s.model } : {}),
    ...(s.effort ? { effort: s.effort } : {}),
    ...(s.mode ? { mode: s.mode } : {}),
    ...(s.review_after ? { review_after: true } : {}),
    ...(s.write_scope ? { write_scope: s.write_scope } : {}),
    depends_on: [...new Set([
      ...s.depends_on.filter(d => workIds.has(d)),
      ...(rewireMap.get(s.id) ?? []),
    ])],
    join_policy: s.join_policy ?? "all",
    ...(s.join_quorum ? { join_quorum: s.join_quorum } : {}),
    ...(s.when ? { when: s.when } : {}),
  }));
  const newSpecs = addNodes.map(n => ({
    id: prefix + n.id,
    name: n.name,
    instruction: n.instruction,
    kind: n.kind,
    provider: n.provider,
    ...(n.model ? { model: n.model } : {}),
    ...(n.effort ? { effort: n.effort } : {}),
    ...(n.review_after ? { review_after: true } : {}),
    ...(n.write_scope ? { write_scope: n.write_scope } : {}),
    depends_on: n.depends_on.map(d => d.startsWith(prefix) ? d : prefix + d),
    join_policy: "all" as const,
  }));
  return [...existingSpecs, ...newSpecs];
}

export function decideReplan(
  team: Team,
  body: Record<string, unknown>,
  target: (value: unknown) => TeamTarget
) {
  if (team.orchestration !== "dag") fail(409, "仅 DAG 协作支持动态重规划审批。");
  const proposalId = required(body.proposal_id, "重规划方案编号", 128);
  const proposal = team.replans?.find(p => p.id === proposalId && p.round === team.round);
  if (!proposal || proposal.status !== "pending") fail(409, "该重规划方案已处理或不存在。");
  if (typeof body.approve !== "boolean") fail(400, "请明确选择同意或拒绝该方案。");
  if (body.baseline_plan_version !== undefined && proposal.baseline_plan_version !== undefined &&
      body.baseline_plan_version !== proposal.baseline_plan_version) {
    fail(409, "计划版本已变化，旧审批已失效，请刷新重规划方案后再决定。");
  }
  if (body.approve) {
    if (!canAffordReplan(team, proposal.impact.estimated_extra_calls)) {
      fail(409, "当前剩余调用预算不足以批准该重规划方案，请先调高协作预算或拒绝提案。");
    }
    proposal.impact.budget_ok = true;
  }
  proposal.decided_at = now();
  delete team.error;
  if (!body.approve) {
    proposal.status = "rejected";
    return proposal;
  }
  const planner = team.steps.find(s => s.kind === "plan" && s.round === team.round) ?? fail(409, "缺少规划节点。");
  const existingWork = team.steps.filter(s => s.round === team.round && work(s));
  const prefix = "r" + team.round + "-task-";
  const mergedSpec = buildMergedNodeSpecs(team, existingWork, proposal.add_nodes, proposal.rewire ?? [], prefix);
  const rebuilt = teamGraph(team, mergedSpec, planner.id, false, target);

  const previousPhase = team.phase;
  const rewiredIds = new Set((proposal.rewire ?? []).map(r => r.node_id));
  const reviewId = team.reviewId;
  if (reviewId && [...rewiredIds].some(id => downstream(team, id).has(reviewId)))
    fail(409, "方案影响正在审核的任务，请先处理该任务的审核。");
  const originalById = new Map(existingWork.map(s => [s.id, s]));
  const finalWork = rebuilt.map(node => {
    const orig = originalById.get(node.id);
    if (!orig) return node;
    if (!rewiredIds.has(node.id)) return orig;
    // Reopen below so manual skips survive a dependency change.
    return { ...orig, depends_on: node.depends_on };
  });

  const checks = team.steps.filter(s => s.round === team.round && s !== planner && !work(s));
  team.steps = team.steps.filter(s => s.round !== team.round || s === planner);
  team.steps.push(...finalWork, ...checks);
  resetDelivery(team);
  // Reopen downstream of any rewired branch while keeping unrelated completed branches intact
  for (const id of rewiredIds) {
    const step = team.steps.find(s => s.id === id);
    if (step) reopen(team, step);
  }
  proposal.status = "approved";
  // Reopening a rewired node is not permission to pass a separate human
  // checkpoint or to execute while another proposal still awaits a decision.
  if (previousPhase === "planned" || previousPhase === "awaiting_review") team.phase = previousPhase;
  else if (team.replans?.some(p => p.round === team.round && p.status === "pending")) team.phase = "paused";
  else team.phase = "implementing";
  rememberPlan(team);
  return proposal;
}

// --- P1-03: Multi-layer Delegation ---

export function delegateSubtask(
  team: Team,
  body: Record<string, unknown>,
  target: (value: unknown) => TeamTarget
): Step {
  if (team.orchestration !== "dag") fail(409, "仅 DAG 协作支持多层委派。");
  const parentId = required(body.parent_node_id, "父任务节点", 128);
  const parent = team.steps.find(s => s.id === parentId && s.round === team.round && work(s));
  if (!parent) fail(404, "父任务节点不存在。");
  if (parent.status === "skipped") fail(409, "已跳过的任务不能继续委派。");
  const depth = (parent.depth ?? 0) + 1;
  if (depth > MAX_DELEGATION_DEPTH)
    fail(400, "子任务委派深度不能超过 " + MAX_DELEGATION_DEPTH + " 层。");

  const prefix = "r" + team.round + "-task-";
  const rawId = required(body.subtask_id ?? body.node_id, "子任务编号", 64);
  const fullId = rawId.startsWith(prefix) ? rawId : prefix + rawId;
  // Cycle detection: reject delegating to self or any ancestor in parent_node_id chain
  if (fullId === parent.id) fail(400, "检测到循环委派：子任务不能委派给自身。");
  let cursor: Step | undefined = parent;
  const visited = new Set<string>([parent.id]);
  while (cursor?.parent_node_id) {
    if (cursor.parent_node_id === fullId || visited.has(cursor.parent_node_id))
      fail(400, "检测到循环委派，已拒绝。");
    visited.add(cursor.parent_node_id);
    cursor = team.steps.find(s => s.id === cursor!.parent_node_id);
  }
  if (team.steps.some(s => s.id === fullId)) fail(409, "子任务编号已存在：" + rawId);

  const kind = body.kind === "inspect" ? "inspect" : body.kind === "write" ? "write" : fail(400, "子任务类型须为 inspect 或 write。");
  // Privilege ceiling: subtask can NEVER escalate above parent!
  if (parent.kind === "inspect" && kind === "write")
    fail(403, "只读父任务不能委派写入型子任务（禁止越权）。");
  const role = target(body);
  const parentElevated = elevatedWrite(team, parent);
  const roleModes = harnessOptions(role.provider, role.model, true).modes;
  if (body.mode !== undefined) {
    if (typeof body.mode !== "string") fail(400, "子任务工作模式格式无效。");
    const chosen = roleModes.find(m => m.id === body.mode);
    if (!chosen) fail(400, "子任务选择了当前 Agent 不支持的工作模式。");
    if (chosen.elevated && !parentElevated)
      fail(403, "子任务不能超越父任务的完全访问权限上限。");
  }
  if (body.bypass_review === true)
    fail(403, "子任务不得绕过父级人工审核关卡。");

  const existingWork = team.steps.filter(s => s.round === team.round && work(s));
  if (existingWork.length >= 24) fail(409, "单轮协作任务总数已达上限（24）。");

  // Enforce non-elevated effective mode when parent was downgraded, even if child omits mode!
  let effectiveMode: string | undefined;
  if (typeof body.mode === "string") {
    effectiveMode = body.mode;
  } else if (kind === "write" && team.fullAccess && !parentElevated) {
    const inherited = parent.mode && roleModes.find(m => m.id === parent.mode && !m.elevated)?.id;
    effectiveMode = inherited ?? roleModes.find(m => !m.elevated)?.id ?? "default";
  }

  const child: Step = {
    ...role,
    id: fullId,
    kind,
    title: clean(required(body.name ?? body.title, "子任务名称", 100)),
    instruction: clean(required(body.instruction, "子任务指令", 4000)),
    status: "pending",
    attempts: [],
    summary: "",
    round: team.round,
    ...(parent.status === "completed" ? { depends_on: [parent.id] } : {
      depends_on: parent.depends_on.filter(d => !existingWork.some(s => s.id === d && s.parent_node_id === parent.id)),
      ...(parent.when && { when: { ...parent.when } }),
      ...(parent.join_policy && { join_policy: parent.join_policy }),
      ...(parent.join_quorum && { join_quorum: parent.join_quorum }),
    }),
    parent_node_id: parent.id,
    depth,
    ...(parent.review_after ? { review_after: true } : {}),
    ...(effectiveMode ? { mode: effectiveMode } : {}),
    ...(Array.isArray(body.write_scope) ? { write_scope: body.write_scope.map(String) } : {}),
  };

  // Completed parents supply input to additional work. Otherwise the delegated
  // check must finish before its parent's receipt can be released downstream.
  const idx = team.steps.findIndex(s => s.id === parent.id);
  team.steps.splice(parent.status === "completed" ? idx + 1 : idx, 0, child);
  if (parent.status !== "completed" && !parent.depends_on.includes(child.id)) {
    const planId = team.steps.find(s => s.round === team.round && s.kind === "plan")?.id;
    parent.depends_on = [...parent.depends_on.filter(d => d !== planId), child.id];
  }
  resetDelivery(team);
  if (team.phase === "ready" || team.phase === "needs_fix") {
    team.phase = "implementing";
    delete team.error;
  }
  rememberPlan(team);
  return child;
}

export function subtasksOf(team: Team, parentId: string) {
  const seen = new Set([parentId]);
  const descendants: Step[] = [];
  for (const pid of seen) {
    for (const step of team.steps) {
      if (step.round !== team.round || step.parent_node_id !== pid || seen.has(step.id)) continue;
      seen.add(step.id);
      descendants.push(step);
    }
  }
  return descendants;
}

export function cascadeCancelSubtasks(team: Team, parentId: string) {
  const cancelled: string[] = [];
  for (const step of subtasksOf(team, parentId)) {
    if (step.status !== "pending" && step.status !== "running") continue;
    step.status = "interrupted";
    const last = step.attempts.at(-1);
    if (last?.status === "running") last.status = "interrupted";
    cancelled.push(step.id);
  }
  return cancelled;
}

// --- P1-09: History Playback (Read-Only) & Node Replay ---

export function buildPlayback(team: Team, version?: number) {
  const versions = team.versions ?? [];
  const selectedVersion = version !== undefined
    ? versions.find(v => v.version === version) ?? fail(404, "未找到指定的计划版本。")
    : versions.at(-1);
  return {
    readonly: true as const,
    round: team.round,
    phase: team.phase,
    version: selectedVersion?.version ?? 1,
    total_versions: versions.length,
    plan_snapshot: selectedVersion ?? null,
    timeline: team.steps.map(s => ({
      id: s.id,
      title: s.title,
      kind: s.kind,
      round: s.round,
      status: s.status,
      provider: s.provider,
      model: s.model,
      parent_node_id: s.parent_node_id,
      depth: s.depth ?? 0,
      attempts: s.attempts.map(a => ({
        attempt: a.attempt,
        status: a.status,
        provider: a.provider,
        model: a.model,
        reportedModel: a.reportedModel,
        started_at: a.started_at,
        finished_at: a.finished_at,
        duration_ms: a.duration_ms,
        decision: a.decision,
        checkpoint: a.checkpoint,
      })),
    })),
    mailbox: structuredClone(team.mailbox ?? []),
    replans: structuredClone(team.replans ?? []),
  };
}

export function buildReplayPreview(team: Team, nodeId: string) {
  if (team.orchestration !== "dag") fail(409, "仅 DAG 协作支持节点重放。");
  const node = team.steps.find(s => s.id === nodeId && s.round === team.round && work(s));
  if (!node) fail(404, "未找到要重放的节点。");
  const affectedIds = downstream(team, node.id);
  for (const step of team.steps) {
    if (step.round !== team.round) continue;
    if (step.userSkipped) affectedIds.delete(step.id);
    if (step.status === "interrupted") affectedIds.add(step.id);
  }
  const invalidated = team.steps
    .filter(s => s.round === team.round && affectedIds.has(s.id) && s.id !== node.id)
    .map(s => ({ id: s.id, title: s.title, status: s.status }));
  const preserved = team.steps
    .filter(s => s.round === team.round && work(s) && !affectedIds.has(s.id) && s.status === "completed")
    .map(s => ({ id: s.id, title: s.title }));
  const fileImpact = team.steps
    .filter(s => s.round === team.round && affectedIds.has(s.id) && s.changes && "entries" in s.changes)
    .flatMap(s => (s.changes as { entries: Array<{ path: string }> }).entries.map(e => e.path));
  const branchAffected = dependentResults(team, [node]);
  const branchRisk = node.status !== "completed" ||
    branchAffected.some(s => Boolean(s.when) || (s.join_policy && s.join_policy !== "all"));
  const invalidatedWrites = branchRisk
    ? completedWrites(branchAffected).map(s => ({ id: s.id, title: s.title }))
    : [];
  const used = spending(team);
  const estimated_calls = team.steps.filter(s => affectedIds.has(s.id) && s.provider !== "host").length;
  return {
    node_id: node.id,
    title: node.title,
    target_version: team.versions?.at(-1)?.version ?? 1,
    prior_attempts: node.attempts.length,
    invalidated_downstream: invalidated,
    invalidated_writes: invalidatedWrites,
    preserved_branches: preserved,
    file_impact: [...new Set(fileImpact)],
    estimated_calls,
    budget_calls_remaining: team.budget?.calls ? Math.max(0, team.budget.calls - used.calls) : null,
  };
}

// --- R03 & R04: Host-Bound Agent Collaboration Request Channel ---

export type CollabDeliveryMode = "live_push" | "next_turn_inject" | "unsupported";

export function harnessCollabCapability(
  provider: Provider | "host",
  adapterKind?: "acp" | "openai_compat" | "anthropic_compat"
): {
  mode: "live_tool" | "structured_block" | "unsupported";
  delivery: CollabDeliveryMode;
  note: string;
} {
  if (provider === "host") {
    return {
      mode: "unsupported",
      delivery: "unsupported",
      note: "主机内置步骤不参与 Agent 协作协议。",
    };
  }
  if (provider.startsWith("ext:") && adapterKind !== "openai_compat" && adapterKind !== "anthropic_compat") {
    return {
      mode: "live_tool",
      delivery: "live_push",
      note: "自定义 ACP 适配器支持运行期通过 ade/collab 与 ade/collab_message 实时双向通信，并兼容末尾 ```ade-collab-request 块。",
    };
  }
  return {
    mode: "structured_block",
    delivery: "next_turn_inject",
    note: "原生 CLI 或无状态 HTTP 适配器按「下一轮注入 + 末尾 ```ade-collab-request 结构化块 + 已完成节点按需咨询」协作，不假定运行中实时回调。",
  };
}

const COLLAB_BLOCK_RE = /```ade-collab-request\s*([\s\S]*?)```/g;

export function parseCollabBlocks(text: string): Array<Record<string, unknown>> {
  if (!text || !text.includes("ade-collab-request")) return [];
  const items: Array<Record<string, unknown>> = [];
  for (const match of text.matchAll(COLLAB_BLOCK_RE)) {
    const raw = match[1]?.trim();
    if (!raw || raw.length > 16_000) continue;
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const el of parsed.slice(0, 4)) {
          if (el && typeof el === "object" && !Array.isArray(el)) items.push(el as Record<string, unknown>);
        }
      } else if (parsed && typeof parsed === "object") {
        items.push(parsed as Record<string, unknown>);
      }
    } catch {
      /* Ignore malformed agent collab blocks; never crash the step */
    }
    if (items.length >= 6) break;
  }
  return items;
}

export type BoundSender = {
  nodeId: string;
  attempt: number;
  revision?: number;
};

export type PeerConsultResult = {
  text?: string;
  inputTokens?: number | null;
  outputTokens?: number | null;
  skipped?: "budget" | "capacity" | "reassigned" | "unsupported";
  timedOut?: boolean;
};

type CollabHooks = {
  onMutated?: () => void;
  onMessagePosted?: (entry: AgentMessage) => void;
  consultPeer?: (targetNode: Step, entry: AgentMessage, signal: AbortSignal) => Promise<PeerConsultResult | null>;
  signal?: AbortSignal;
};

// An ACP message ID is local to a sender. Key by the validated mailbox object,
// so two peers (or two sessions) can both wait on "m1" without sharing a reply.
const pendingReplies = new WeakMap<AgentMessage, {
  stop: AbortController;
  response: Promise<Record<string, unknown>>;
}>();

function replyReceipt(team: Team, msg: AgentMessage) {
  const reply = team.mailbox?.find(m => m.in_reply_to === msg.id && !m.late_reply);
  if (!reply) fail(409, "该请求的原答复已不可用。");
  return {
    ok: true, action: "agent_message", message_id: msg.id, status: "replied",
    ...(msg.consulted_completed_peer && { consulted_completed_peer: true, extra_calls: msg.extra_calls }),
    ...(msg.extra_tokens && { extra_tokens: msg.extra_tokens }),
    reply: { id: reply.id, from_node: reply.from_node, body: reply.body, created_at: reply.created_at },
  };
}

async function waitForAgentReply(team: Team, bound: BoundSender, request: Record<string, unknown>,
  msg: AgentMessage, stop: AbortController, hooks?: CollabHooks): Promise<Record<string, unknown>> {
  // A live reply, cancellation, and a read-only consultation share one deadline.
  // Receiving a valid reply also stops any consultation still in flight.
  const timeoutMs = typeof request.timeout_ms === "number" && Number.isFinite(request.timeout_ms)
    ? Math.max(50, Math.min(15_000, Math.floor(request.timeout_ms)))
    : 5_000;
  const deadline = Date.now() + timeoutMs;
  const timer = setTimeout(() => stop.abort(), timeoutMs);
  const signal = hooks?.signal ? AbortSignal.any([hooks.signal, stop.signal]) : stop.signal;
  const finished = new Promise<null>(resolve => {
    if (signal.aborted) resolve(null);
    else signal.addEventListener("abort", () => resolve(null), { once: true });
  });
  try {
    const target = team.steps.find(s => s.id === msg.to_node && s.round === team.round && work(s));
    if (request.consult_completed === true && target?.status === "completed" &&
        !msg.receipt && hooks?.consultPeer && !signal.aborted) {
      const result = await Promise.race([hooks.consultPeer(target, msg, signal), finished]);
      if (!signal.aborted && result?.skipped === "capacity") {
        msg.status = "cancelled";
        hooks.onMutated?.();
        return {ok:false, action:"agent_message", message_id:msg.id, status:"capacity_exhausted",
          reason:"主机暂无空闲 Agent 名额，本次咨询未启动，未扣减模型调用预算。"};
      }
      if (!signal.aborted && result?.skipped === "budget") {
        msg.status = "cancelled";
        hooks.onMutated?.();
        return { ok: false, action: "agent_message", message_id: msg.id, status: "budget_exhausted", reason: "协作预算已耗尽，未发起已完成节点追加咨询。" };
      }
      if (!signal.aborted && Date.now() <= deadline && result?.text?.trim()) {
        const extraTokens = (result.inputTokens ?? 0) + (result.outputTokens ?? 0);
        if (extraTokens > 0) msg.extra_tokens = extraTokens;
        const reply = postAgentMessage(team, {
          from_node: target.id, from_attempt: target.attempts.at(-1)?.attempt ?? 0,
          to_node: bound.nodeId, round: team.round, kind: "reply", in_reply_to: msg.id,
          body: result.text.trim(), sender_bound_by_host: true,
        });
        reply.receipt = { delivered_at: now(), delivered_attempt: bound.attempt };
        hooks.onMutated?.();
      }
      if (result?.timedOut) stop.abort();
    }
    if (msg.status !== "replied") await finished;
    if (msg.status === "replied") return replyReceipt(team, msg);
    msg.status = hooks?.signal?.aborted || msg.status === "cancelled" ? "cancelled" : "timed_out";
    hooks?.onMutated?.();
    return { ok: false, action: "agent_message", message_id: msg.id, status: msg.status };
  } finally {
    clearTimeout(timer);
    stop.abort();
  }
}

export async function executeHostBoundCollab(
  team: Team,
  bound: BoundSender,
  request: Record<string, unknown>,
  target: (value: unknown) => TeamTarget,
  hooks?: CollabHooks,
): Promise<Record<string, unknown>> {
  const action = request.action;
  if (action === "poll_messages") {
    const self = team.steps.find(s => s.id === bound.nodeId && s.round === team.round && work(s));
    if (!self) fail(404, "当前节点不存在。");
    const undelivered = (team.mailbox ?? []).filter(
      m => m.to_node === bound.nodeId && m.round === team.round && !m.receipt && !m.late_reply &&
        m.status !== "cancelled" && m.status !== "timed_out"
    );
    const at = now();
    for (const m of undelivered) {
      m.receipt = { delivered_at: at, delivered_attempt: bound.attempt };
      if (!m.status || m.status === "requested") m.status = "delivered";
    }
    if (undelivered.length) hooks?.onMutated?.();
    return {
      ok: true,
      action: "poll_messages",
      messages: undelivered.map(m => ({
        id: m.id,
        from_node: m.from_node,
        to_node: m.to_node,
        kind: m.kind,
        ...(m.in_reply_to ? { in_reply_to: m.in_reply_to } : {}),
        body: m.body,
        created_at: m.created_at,
      })),
    };
  }
  if (action === "agent_message") {
    // Host ALWAYS binds sender identity (from_node, from_attempt, round); agent payload cannot spoof it!
    const msg = postAgentMessage(team, {
      ...request,
      from_node: bound.nodeId,
      from_attempt: bound.attempt,
      round: team.round,
      sender_bound_by_host: true,
    });
    hooks?.onMessagePosted?.(msg);
    hooks?.onMutated?.();
    if (msg.kind === "request" && request.wait_for_reply === true) {
      const pending = pendingReplies.get(msg);
      if (pending) return pending.response;
      if (msg.status === "replied") return replyReceipt(team, msg);
      if (msg.status === "cancelled" || msg.status === "timed_out")
        return { ok: false, action: "agent_message", message_id: msg.id, status: msg.status };
      const stop = new AbortController();
      const response = waitForAgentReply(team, bound, request, msg, stop, hooks);
      pendingReplies.set(msg, { stop, response });
      try { return await response; }
      finally { pendingReplies.delete(msg); }
    }
    return { ok: true, action: "agent_message", message_id: msg.id, status: msg.status ?? "requested" };
  }

  if (action === "delegate_subtask") {
    // Host ALWAYS binds parent_node_id to the requesting node!
    const child = delegateSubtask(team, {
      ...request,
      parent_node_id: bound.nodeId,
    }, target);
    hooks?.onMutated?.();
    return {
      ok: true,
      action: "delegate_subtask",
      node_id: child.id,
      parent_node_id: child.parent_node_id,
      depth: child.depth,
      mode: child.mode,
    };
  }

  if (action === "propose_replan") {
    // Host ALWAYS binds proposed_by and baseline_revision!
    const proposal = proposeReplan(team, {
      ...request,
      proposed_by: bound.nodeId,
      baseline_revision: bound.revision,
      sender_bound_by_host: true,
    }, target);
    hooks?.onMutated?.();
    return {
      ok: true,
      action: "propose_replan",
      proposal_id: proposal.id,
      status: proposal.status,
      baseline_plan_version: proposal.baseline_plan_version,
      impact: proposal.impact,
    };
  }

  fail(400, "不支持的协作请求动作（仅支持 agent_message / delegate_subtask / propose_replan）。");
}
