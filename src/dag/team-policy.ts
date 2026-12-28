// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { performance } from "node:perf_hooks";
import { harnessOptions } from "../agents/harness.js";
import type { Budget, Spent } from "../orchestrator-spi.js";
import { fail } from "./graph.js";
import type { Step, Team, TeamTarget } from "./team.js";

export type { Budget, Spent };

export function validateBudget(value: unknown): Budget {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(400, "请提供协作预算。");
  const limits: Budget = {};
  for (const [key, n] of Object.entries(value)) {
    if (key !== "calls" && key !== "seconds" && key !== "tokens") fail(400,"未知的协作预算项。");
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1 || (key === "seconds" && n > 2147483))
      fail(400,"预算须为正整数，执行时间上限不能超过 2147483 秒。");
    limits[key] = n;
  }
  return limits;
}

// Older sessions have no counter. Recover what remains in their bounded attempt
// history, coalescing overlapping durations rather than charging parallel time twice.
export function spending(team: Team): Spent {
  if (team.spent) return team.spent;
  const spent: Spent = {calls:0,ms:0,tokens:0,unknown:0};
  let end = 0;
  for (const a of team.steps.flatMap(s => s.attempts).sort((a,b) => a.started_at.localeCompare(b.started_at))) {
    const start = Date.parse(a.started_at), stop = start + (a.duration_ms ?? 0);
    if (Number.isFinite(stop)) {
      spent.ms += Math.max(0,stop - Math.max(end,start));
      end = Math.max(end,stop);
    }
    if (a.provider === "host") continue;
    spent.calls++;
    spent.tokens += (a.usage?.input ?? 0) + (a.usage?.output ?? 0);
    if (a.usage?.input == null || a.usage.output == null) spent.unknown++;
  }
  return team.spent = spent;
}

export function settleClock(team:Team, interrupted = false) {
  const spent = team.spent;
  if (!spent?.asOf) return;
  if (!interrupted) spent.ms += Math.max(0,Date.now() - spent.asOf);
  delete spent.asOf;
}

export function budgetMessage(reason: keyof Budget) {
  return "已达到" + ({calls:"模型调用次数",seconds:"执行时间",tokens:"已上报的 token 用量"})[reason] +
    "上限，已暂停。请调整协作预算后继续。";
}

// Token usage arrives after each call. Limit the total number in flight, including
// readers that survived the previous wave. Estimates never stop a run or charge
// the user; only meter() can do that on the basis of actual receipts.
export function adaptiveConcurrency(team: Team, ceiling: number) {
  const budget = team.budget?.tokens;
  if (!budget || ceiling === 1) return { limit: ceiling };
  const spent = spending(team);
  const receipts = spent.calls - spent.unknown;
  const remaining = Math.max(0, budget - spent.tokens);
  if (!receipts || !spent.tokens) {
    return { limit: 1, tokenReason: "已设 token 预算，暂无可用的用量估计，暂时逐项执行。" };
  }
  // Partial receipts add to the numerator only, so missing usage cannot
  // artificially lower the estimated cost of the next call.
  const estimate = Math.ceil(spent.tokens / receipts);
  const limit = Math.max(1, Math.floor(remaining / estimate));
  if (limit >= ceiling) return { limit: ceiling };
  return { limit, tokenReason: `剩余 ${remaining} token，按已上报用量将并发降至 ${limit}，等待本批完成。` };
}

// Reserve synchronously before starting a native call, including retries and
// continuations. Token counts can only be enforced at provider receipt boundaries.
export function meter(team:Team, parent:AbortSignal) {
  const spent = spending(team);
  const since = performance.now(), initial = spent.ms;
  const controller = new AbortController();
  const signal = AbortSignal.any([parent, controller.signal]);
  const limits = team.budget ?? {};
  function tick() {
    spent.ms = initial + Math.floor(performance.now() - since);
    spent.asOf = Date.now();
  }
  function stop(reason:keyof Budget) {
    if (signal.aborted) return;
    team.budgetStop = reason;
    controller.abort();
  }
  const remaining = limits.seconds === undefined ? undefined : limits.seconds * 1000 - initial;
  if (remaining !== undefined && remaining <= 0) stop("seconds");
  const timer = remaining && remaining > 0 ? setTimeout(() => stop("seconds"), remaining) : undefined;
  function slots() {
    tick();
    if (limits.seconds && spent.ms >= limits.seconds * 1000 || limits.tokens && spent.tokens >= limits.tokens) return 0;
    return limits.calls ? Math.max(0,limits.calls - spent.calls) : Infinity;
  }
  function check() {
    if (!slots()) stop(limits.seconds && spent.ms >= limits.seconds * 1000 ? "seconds" :
      limits.tokens && spent.tokens >= limits.tokens ? "tokens" : "calls");
    signal.throwIfAborted();
  }
  return {
    signal, slots, check, tick,
    reserve() {
      check();
      spent.calls++;
      spent.unknown++;
    },
    record(input: number | null, output: number | null) {
      spent.tokens += (input ?? 0) + (output ?? 0);
      if (input !== null && output !== null) spent.unknown--;
    },
    close() {
      if (timer) clearTimeout(timer);
      tick();
      delete spent.asOf;
    }
  };
}

export function modeFor(team:Team, role:TeamTarget, kind:unknown, value:unknown) {
  if (value === undefined) return {};
  const mode = harnessOptions(role.provider, role.model, true).modes.find(m => m.id === value);
  if (!mode || kind !== "write") fail(400,"请选择当前实施节点支持的模式，排查节点保持只读。");
  if (mode.elevated && (!team.fullAccess || team.isolate)) fail(403,"节点不能超出主会话的授权范围。");
  return {mode:mode.id};
}

export function elevatedWrite(team: Team, node: Step): boolean {
  if (!team.fullAccess || node.kind !== "write" || node.provider === "host") return false;
  if (node.mode !== undefined && node.mode !== "full") return false;
  if (!harnessOptions(node.provider, node.model, true).modes.some(m => m.elevated)) return false;
  // Walk delegation ancestry: a child of a downgraded parent can NEVER re-elevate by omitting mode.
  const seen = new Set<string>([node.id]);
  let parentId = node.parent_node_id;
  while (parentId) {
    if (seen.has(parentId)) return false;
    seen.add(parentId);
    const parent = team.steps.find(s => s.id === parentId && s.round === node.round);
    if (!parent) return false;
    if (parent.kind !== "write" || parent.provider === "host" ||
        (parent.mode !== undefined && parent.mode !== "full") ||
        !harnessOptions(parent.provider, parent.model, true).modes.some(m => m.elevated)) {
      return false;
    }
    parentId = parent.parent_node_id;
  }
  return true;
}

function config(s: Step) {
  const {id,kind,title,provider,model,mode,effort,instruction,depends_on,join_policy,join_quorum,when,review_after} = s;
  return {id,kind,title,provider,...(model && {model}),...(mode && {mode}),...(effort && {effort}),
    ...(s.write_scope?.length && {write_scope:s.write_scope}),
    ...(instruction && {instruction}),depends_on,join_policy:join_policy ?? "all",
    ...(join_quorum && {join_quorum}),...(when && {when}),review_after:!!review_after};
}

type Config = ReturnType<typeof config>;
export type PlanVersion = {
  version:number; at:string; round:number; nodes:Config[]; reviewer:TeamTarget;
  changes:{added:string[];removed:string[];changed:string[]};
};

// Keep only the configuration, never duplicate transcripts, tools or diff bodies.
export function rememberPlan(team:Team) {
  if (team.orchestration !== "dag") return;
  const nodes = team.steps.filter(s => s.round === team.round && (s.kind === "write" || s.kind === "inspect")).map(config);
  if (!nodes.length) return;
  const history = team.versions ??= [];
  const last = history.at(-1);
  const prev = new Map(last?.nodes.map(n => [n.id, JSON.stringify(n)]));
  const added = nodes.filter(n => !prev.has(n.id)).map(n => n.id);
  const removed = [...prev.keys()].filter(id => !nodes.some(n => n.id === id));
  const changed = nodes.filter(n => prev.has(n.id) && prev.get(n.id) !== JSON.stringify(n)).map(n => n.id);
  if (!added.length && !removed.length && !changed.length && JSON.stringify(last?.reviewer) === JSON.stringify(team.reviewer) &&
    last?.nodes.every((n,i) => n.id === nodes[i].id)) return;
  history.push({version:(last?.version ?? 0)+1,at:new Date().toISOString(),round:team.round,
    nodes:structuredClone(nodes),reviewer:structuredClone(team.reviewer),changes:{added,removed,changed}});
  while (history.length > 2 && (history.length > 16 || Buffer.byteLength(JSON.stringify(history)) > 320 * 1024)) history.shift();
}

export function preserveExecuted(team: Team, tasks: Step[], planner: Step) {
  const normalizeCfg = (s: Step) => {
    const c = config(s);
    const workDeps = c.depends_on.filter(d => d !== planner.id);
    return { ...c, depends_on: workDeps.length ? workDeps : c.depends_on };
  };
  for (const original of team.steps) {
    if (original.round !== team.round || original === planner) continue;
    if (original.status === "pending" && !original.attempts.length && !original.messages?.length) continue;
    if (original.kind !== "write" && original.kind !== "inspect") fail(409, "测试、补充计划或验收已开始，不能再修改本轮分工。");
    const index = tasks.findIndex(task => task.id === original.id);
    if (index < 0 || JSON.stringify(normalizeCfg(original)) !== JSON.stringify(normalizeCfg(tasks[index])))
      fail(409, "不能删除或更改已有执行记录的节点及其依赖。");
    tasks[index] = original;
  }
}
