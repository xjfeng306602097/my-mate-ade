// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import type { Step, Team } from "./team.js";
import { disposition, parentsOf } from "./team-graph.js";

const fileTokenRe = /(?:^|[\s(`"'[（【「，、；：])((?:[\w.-]+\/)*[\w.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|html|htm|css|scss|md|txt|py|go|rs|java|kt|xml|yaml|yml|toml|sql|sh|ps1|png|jpg|jpeg|webp|svg|pdf|csv|tsv))(?=$|[\s)`"',;:\]。，、；：）】」])/gi;

function normalizeScope(raw: string) {
  const path = raw.trim().replaceAll("\\", "/").toLowerCase();
  if (!path) return "";
  const parts = path.split("/").filter(part => part && part !== ".");
  // A pattern can cover any descendant of its literal prefix. Serialize conservatively.
  const wildcard = parts.findIndex(part => /[*?\[\]{}]/.test(part));
  return (wildcard < 0 ? parts : parts.slice(0, wildcard)).join("/") || ".";
}

export function declaredWriteScope(node: Pick<Step, "write_scope" | "instruction" | "title">): string[] {
  if (Array.isArray(node.write_scope) && node.write_scope.length) {
    return [...new Set(node.write_scope.map(normalizeScope).filter(Boolean))];
  }
  const found: string[] = [];
  const text = [node.title, node.instruction].filter(Boolean).join("\n");
  for (const match of text.matchAll(fileTokenRe)) {
    const token = normalizeScope(match[1]);
    if (!token || token.includes("..")) continue;
    found.push(token);
  }
  return [...new Set(found)];
}

export function findScopeOverlap(a: string[], b: string[]): string | undefined {
  if (!a.length || !b.length) return undefined;
  for (const left of a) {
    for (const right of b) {
      if (left === "." || right === ".") return ".";
      if (left === right || left.startsWith(right + "/") || right.startsWith(left + "/")) {
        return left.length <= right.length ? left : right;
      }
    }
  }
  return undefined;
}

export type WriteWavePlan = {
  selected: Step[];
  deferred: Array<{ node: Step; reason: string; conflictWith?: string; path?: string }>;
};

// schedule() has already applied dependencies and human gates. When there are
// more eligible readers than free slots, start the longest mandatory chains
// first. Do not change the stored graph, the order of writers or strict plans.
export function selectReaders(team: Team, tasks: Step[], ready: Step[], free: number) {
  if (free <= 0) return [];
  const readers = ready.filter(node => node.kind === "inspect");
  if (readers.length > free && team.routing === "auto" && team.blueprintMode !== "strict") {
    const depths = new Map<string, number>();
    // The current round is stored in topological order. An optional join or
    // conditional consumer need not run, so do not give its parents priority.
    for (let i = tasks.length - 1; i >= 0; i--) {
      const task = tasks[i];
      if (task.status !== "pending" || task.when || (task.join_policy ?? "all") !== "all") continue;
      const depth = (depths.get(task.id) ?? 0) + 1;
      for (const id of task.depends_on) depths.set(id, Math.max(depth, depths.get(id) ?? 0));
    }
    readers.sort((a, b) => (depths.get(b.id) ?? 0) - (depths.get(a.id) ?? 0));
  }
  return readers.slice(0, free);
}

/**
 * Select a conflict-free write wave up to `capacity` while allowing independent
 * writers to launch immediately. Any ready writer whose explicit `write_scope`
 * overlaps an already-selected writer is deferred with a clear wait reason.
 */
export function selectWriteWave(
  readyWrites: Step[],
  limit: number,
  budgetSlots: number,
  tokenReason?: string
): WriteWavePlan {
  const cap = Math.max(0, Math.min(limit, budgetSlots));
  const selected: Step[] = [];
  const selectedScopes: Array<{ node: Step; explicit: string[] }> = [];
  const deferred: WriteWavePlan["deferred"] = [];

  for (const node of readyWrites) {
    if (selected.length >= cap) {
      deferred.push({
        node,
        reason: budgetSlots <= limit && budgetSlots < readyWrites.length
          ? "剩余模型调用预算槽位不足（当前可用 " + budgetSlots + " 槽位），等待前序任务结束或调整预算。"
          : tokenReason ?? "当前并发槽位已满（上限 " + limit + "），等待运行中任务释放槽位。",
      });
      continue;
    }
    // Mentioning another task's file in prose does not declare ownership.
    const explicit = Array.isArray(node.write_scope) && node.write_scope.length
      ? node.write_scope.map(normalizeScope).filter(Boolean)
      : [];
    let overlap: { with: Step; path: string } | undefined;
    if (explicit.length) {
      for (const prior of selectedScopes) {
        const hit = findScopeOverlap(explicit, prior.explicit);
        if (hit) {
          overlap = { with: prior.node, path: hit };
          break;
        }
      }
    }
    if (overlap) {
      deferred.push({
        node,
        conflictWith: overlap.with.id,
        path: overlap.path,
        reason: "写入范围与「" + overlap.with.title + "」均涉及 " + overlap.path + "，已自动错峰排队以避免文件冲突。",
      });
      continue;
    }
    selected.push(node);
    selectedScopes.push({ node, explicit });
  }
  return { selected, deferred };
}

export function annotateWaitReasons(
  team: Team,
  ready: Step[],
  deferred: WriteWavePlan["deferred"],
  options: { checkpoint?: Step; capacity: number; limit: number; activeCount: number; tokenReason?: string; starting?: Step[] }
) {
  const deferredMap = new Map(deferred.map(d => [d.node.id, d.reason]));
  const readyIds = new Set(ready.map(s => s.id));
  let gate: Step | undefined;

  for (const step of team.steps) {
    if (step.round !== team.round) continue;
    if (step.status !== "pending" || options.starting?.includes(step)) {
      delete step.waitReason;
      continue;
    }
    // A barrier still controls dispatch, but only explains a task that
    // could otherwise start. An any/quorum join may already have enough
    // results even when another direct parent is running.
    const barrier = gate;
    const state = readyIds.has(step.id) ? "ready" : disposition(step, team.steps);
    if (step.review_after && !gate && state !== "skip") gate = step;
    if (state !== "ready") {
      delete step.waitReason;
      if (state === "wait") {
        const pending = parentsOf(step, team.steps).filter(p => ["pending", "running", "interrupted"].includes(p.status));
        if (pending.length) step.waitReason = "等待上游完成：" + pending.slice(0, 3).map(p => p.title).join("、");
      }
      continue;
    }
    if (barrier) {
      step.waitReason = "等待「" + barrier.title + "」通过人工审核。";
      continue;
    }
    if (deferredMap.has(step.id)) {
      step.waitReason = deferredMap.get(step.id);
      continue;
    }
    if (options.checkpoint && options.checkpoint.id !== step.id && readyIds.has(step.id)) {
      step.waitReason = "前方存在人工审核门槛「" + options.checkpoint.title + "」，需审核通过后再派发。";
      continue;
    }
    if (readyIds.has(step.id) && options.capacity <= 0) {
      step.waitReason = "当前模型调用预算槽位已满，等待调整预算或前序任务结算。";
      continue;
    }
    if (readyIds.has(step.id) && options.activeCount >= options.limit) {
      step.waitReason = options.tokenReason ?? "当前并发数已达上限（" + options.limit + "），等待运行中任务释放槽位。";
      continue;
    }
    delete step.waitReason;
  }
}
