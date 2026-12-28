// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { AdeError, clean } from "./agents/common.js";

export const taskNameLimit = 100;
export const taskInstructionLimit = 4000;
export const maxCriteria = 24;
export const criterionTitleLimit = 300;
export const testId = "host-test";

export function fail(status: number, message: string): never {
  throw new AdeError(status, message);
}

export function required(value: unknown, name: string, limit: number) {
  if (typeof value !== "string" || !value.trim() || value.length > limit || value.includes("\0"))
    fail(400, name + "不能为空，且不能超过 " + limit + " 个字符。");
  return value.trim();
}

function row(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(400, "工作流中存在无效的对象。");
  return value as Record<string, unknown>;
}

function taskText(value: unknown, field: string, limit: number) {
  const text = required(value, field, limit);
  return required(clean(text), field, limit);
}

// Reserve every valid ID first. A generated ID must not collide with a later
// explicit one, another fallback, or the host's project test.
export function blueprintCriteria(items: unknown) {
  if (!Array.isArray(items) || items.length > maxCriteria) fail(400, "蓝图最多允许 24 项验收标准。");
  const rows = items.map(item => {
    const c = row(item);
    const title = taskText(c.title, "验收标准", criterionTitleLimit);
    const raw = typeof c.id === "string" ? c.id.trim() : "";
    const id = /^[\w-]{1,64}$/.test(raw) && raw !== testId && clean(raw) === raw ? raw : "";
    const ref = typeof c.node_id === "string" ? c.node_id.trim() : "";
    return { id, title, ...(ref && { node_id: ref }) };
  });
  const reserved = new Set(rows.map(c => c.id));
  const used = new Set<string>();
  let next = 1;
  for (const c of rows) {
    if (!c.id || used.has(c.id)) {
      while (reserved.has("c" + next)) next++;
      c.id = "c" + next++;
    }
    used.add(c.id);
  }
  return rows;
}

export type RoundHistory = {
  round?: number;
  replanRound?: number;
  amendments?: { round: number; scope: string }[];
  steps?: { round?: unknown; kind?: unknown; repairIds?: unknown }[];
};

// Export, history compaction and the project picker must agree on which plan
// owns the workflow. An amendment during execution can be a full replan even
// though it uses the same "patch" command as a small post-delivery change.
export function resolveTeamExportRounds(team: RoundHistory) {
  const currentRound = typeof team.round === "number" && Number.isSafeInteger(team.round) && team.round >= 1 ? team.round : 1;
  const patches = new Set((team.amendments ?? []).filter(a => a.scope === "patch" && a.round !== team.replanRound).map(a => a.round));
  const plans = new Set<number>(), work = new Set<number>(), ordinary = new Set<number>();
  for (const step of team.steps ?? []) {
    const round = typeof step.round === "number" ? step.round : 1;
    if (step.kind === "plan") plans.add(round);
    if (step.kind !== "inspect" && step.kind !== "write") continue;
    work.add(round);
    if (!Array.isArray(step.repairIds) || !step.repairIds.length) ordinary.add(round);
  }
  const rounds = [...work].sort((a, b) => b - a);
  const workflowRound = rounds.find(r => plans.has(r) && !patches.has(r))
    ?? rounds.find(r => ordinary.has(r) && !patches.has(r))
    ?? rounds.find(r => plans.has(r) || ordinary.has(r))
    ?? currentRound;
  const latestRepairRound = rounds.find(r => r > workflowRound && !plans.has(r) && !ordinary.has(r)) ?? null;
  return { workflowRound, latestRepairRound, currentRound };
}
