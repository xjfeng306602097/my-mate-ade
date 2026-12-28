// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { clean } from "../agents/common.js";
import { isExtensionProvider, type Provider } from "../agents/discovery.js";
import type { ModelCache } from "../agents/model-cache.js";
import { claudeMenu, type ClaudeRoute } from "../agents/claude-route.js";
import type { AgentDefaults } from "../agent-defaults.js";
import type { AgentAdapter } from "../adapters.js";
import { hasIndependentReview, type Step, type Team, type TeamTarget } from "./team.js";
import { fail } from "./graph.js";

type Candidate = TeamTarget & { label?: string; readonly?: boolean };
export type TeamCatalog = (signal: AbortSignal, useDefaults?: boolean) => Promise<Candidate[]>;

// This list is built on the desktop, never from the phone's selections or a
// model response. Keep one bad CLI from hiding the other installed agents.
export async function teamCatalog(
  providers: Provider[],
  cache: ModelCache,
  signal: AbortSignal,
  route?: ClaudeRoute,
  defaults?: AgentDefaults,
  extAdapters: readonly AgentAdapter[] = []
) {
  signal.throwIfAborted();
  const lock = defaults?.lock_in_dag !== false;
  const builtinProviders = providers.filter(p => !isExtensionProvider(p));
  const groups = await Promise.all(builtinProviders.map(async provider => {
    const preferred = defaults?.models && Object.hasOwn(defaults.models, provider) ? defaults.models[provider] : undefined;
    // A CLI can advertise aliases unrelated to the explicit local selection.
    // Keep manual overrides available, but do not invent one in auto routing.
    const local = provider === "claude" ? route : undefined;
    const menu = local ? undefined : await cache.list(provider, false).catch(() => undefined);
    const items = claudeMenu(menu?.models ?? [], local);
    if (preferred !== undefined && lock) {
      if (preferred === "") {
        return [{ provider, label: "全局默认（CLI 默认）" }] as Candidate[];
      }
      const matched = items.find(m => m.id === preferred);
      const label = matched && matched.name !== matched.id ? `${matched.name}（全局默认）` : "全局默认模型";
      return [{ provider, model: preferred, label }] as Candidate[];
    }
    const candidates: Candidate[] = [];
    // Bound each provider separately so a long menu can't crowd out the others.
    let remaining = 9_000;
    const ordered = preferred
      ? [...items.filter(m => m.id === preferred), ...items.filter(m => m.id !== preferred)]
      : items;
    if (preferred && !ordered.some(m => m.id === preferred)) {
      candidates.push({ provider, model: preferred, label: "全局默认（优先）" });
    }
    for (const { id, name } of ordered) {
      const baseLabel = name === id ? undefined : name;
      const label = preferred === id ? (baseLabel ? `${baseLabel}（全局默认，优先）` : "全局默认（优先）") : baseLabel;
      const size = Buffer.byteLength(id) + Buffer.byteLength(label ?? "") + 10;
      if (remaining < size) break;
      remaining -= size;
      candidates.push({ provider, model: id, ...(label && { label }) });
    }
    if (!candidates.length) candidates.push({ provider });
    return candidates;
  }));
  signal.throwIfAborted();
  const extCandidates: Candidate[] = extAdapters
    .filter(a => a.enabled)
    .map(a => ({
      provider: ("ext:" + a.id) as Provider,
      ...(a.model ? { model: a.model } : {}),
      label: a.name + (a.capabilities.includes("write") ? "（扩展 ACP）" : "（扩展只读）"),
      readonly: !a.capabilities.includes("write"),
    }));
  return [...groups.flat(), ...extCandidates];
}

export function routingPrompt(agents: Candidate[], withReviewer = true) {
  const choices = new Map<Provider, string[][]>();
  for (const { provider, model, label } of agents) {
    const list = choices.get(provider) ?? [];
    list.push(label ? [model ?? "", label] : [model ?? ""]);
    choices.set(provider, list);
  }
  const hasPinnedDefaults = agents.some(a => a.label?.includes("全局默认"));
  return [
    withReviewer
      ? "你是调度者。由你决定每项任务的 Agent、具体模型及最终独立验收者。用户无需指定角色。"
      : "你是调度者。由你决定每项任务的 Agent 和具体模型。用户无需指定角色。",
    "只在明确需要修改项目时指定 write。简单任务尽量精简，独立调查可以并行，避免为凑人数重复工作。",
    "结合任务复杂度、技术栈、上下文、工具和验证需求选择合适的模型。优先满足用户点名的可用型号，同一 Agent 的不同任务可使用不同型号。",
    ...(hasPinnedDefaults ? ["用户已为部分 Agent 配置全局默认模型以控制 token 消耗。请优先并严格使用候选字典中标有「全局默认」的模型，不要擅自替换为更昂贵或更高思考强度的型号。"] : []),
    "codex 可在项目沙箱内编辑和执行命令，claude、gemini 可进行项目文件操作，antigravity 按项目策略申请工具权限。ext:* 扩展模型若标为「扩展只读」，仅可用于规划、排查或纯文本复核，严禁分配 write 写入任务。需要读取项目的排查和验收优先使用 codex 或 claude，其他只能依据文字证据复核。",
    withReviewer
      ? "每个 nodes 元素必须额外填写 agent、model、reason。reason 简短说明分工依据。另在顶层返回 reviewer 对象，包含 provider、model、reason。尽量让独立验收与实施使用不同的可核验模型。"
      : "每个 nodes 元素必须额外填写 agent、model、reason。reason 简短说明分工依据。",
    "以下是主机提供的候选字典。键为 provider，每个数组项依次是精确 model ID 和可选显示名。只复制对应 provider 的 ID，空字符串表示仅提供 CLI 默认模型。禁止自行添加模型、权限或测试命令。",
    JSON.stringify(Object.fromEntries(choices)),
  ].join("\n");
}

type Row = Record<string, unknown>;
function reason(raw: unknown) {
  if (typeof raw !== "string") return;
  return clean(raw.trim().replace(/\s+/g, " ")).slice(0, 180) || undefined;
}

export function assignedTarget(step: Step): TeamTarget {
  if (step.provider === "host") fail(400, "本机测试不能作为协作成员。");
  return { provider:step.provider, ...(step.model && { model:step.model }), ...(step.effort && { effort:step.effort }) };
}

// Resolve the entire plan, including its independent reviewer, before any
// write can start. A substitute is only a draft for the user to approve.
export function automaticRoutes(team: Team, proposal: Row) {
  const choices = team.agents ?? [];
  if (!choices.length) fail(409, "没有可用的本机 Agent。");
  if (!Array.isArray(proposal.nodes) || !proposal.nodes.length || proposal.nodes.length > 24)
    fail(400, "自动协作需要 1 至 24 个任务。");
  const canRead = (c: TeamTarget) =>
    c.provider === "codex" || c.provider === "claude" || (isExtensionProvider(c.provider) && !(c as Candidate).readonly);
  const readers = choices.filter(canRead);
  const holds = new Set<string>();
  const notes = new Set<string>();
  function choose(row: Row, review: boolean, writeTask = false) {
    const id = row.provider ?? row.agent;
    const matches = choices.filter(c => c.provider === id);
    const rawModel = typeof row.model === "string" ? row.model.trim() : row.model;
    const model = rawModel === "" || rawModel === null || rawModel === "default" ? undefined : rawModel;
    const exact = model === undefined
      ? matches[0]
      : typeof model === "string"
        ? (matches.find(c => c.model === model) ??
           matches.find(c => c.model?.toLowerCase() === model.toLowerCase() || (c as Candidate).label === model))
        : undefined;
    const writable = choices.filter(c => !(c as Candidate).readonly);
    const eligible = review && readers.length ? readers : (writeTask && writable.length ? writable : choices);
    const locked = matches.length === 1 && (matches[0] as Candidate).label?.includes("全局默认") && eligible.includes(matches[0])
      ? matches[0]
      : undefined;
    const resolved = exact ?? locked;
    const approved = Boolean(resolved && eligible.includes(resolved));
    const safe = approved ? resolved! : eligible.find(c => c.provider === id)
      ?? eligible.find(c => c.provider === team.lead.provider && c.model === team.lead.model) ?? eligible[0];
    if (!exact && locked) {
      notes.add("已按全局默认模型锁定执行");
    } else if (!approved) {
      holds.add(review ? "验收模型不可用或无法读取项目" : writeTask && exact && !eligible.includes(exact)
        ? "部分写入任务不能分配给只读扩展适配器" : "部分任务的模型与本机清单不符");
    }
    if (row.mode !== undefined || row.allowElevated !== undefined || row.workspacePath !== undefined ||
        row.isolated !== undefined || (row.provider !== undefined && row.agent !== undefined && row.provider !== row.agent))
      notes.add("已忽略规划中不受支持的权限或执行设置");
    return {
      member: { provider:safe.provider, ...(safe.model && { model:safe.model }) },
      reason: approved ? reason(row.reason) : "已推荐可用替代项，请确认分工。",
    };
  }

  const rows = proposal.nodes.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) fail(400, "任务格式不正确。");
    const row = item as Row;
    const { member, reason } = choose(row, false, row.kind === "write");
    if (row.kind === undefined) notes.add("部分任务未声明读写类型，已按只读处理");
    // Project only DAG data. No permission, cwd, CLI flags, or test scripts
    // can be smuggled in with a routing decision.
    return { id:row.id, name:row.name ?? row.title, instruction:row.instruction, kind:row.kind ?? "inspect",
      ...(row.kind === "write" && row.write_scope !== undefined && { write_scope:row.write_scope }),
      depends_on:row.depends_on, join_policy:row.join_policy, join_quorum:row.join_quorum,
      when:row.when, review_after:row.review_after === true, ...member, reason };
  });
  const withReviewer = hasIndependentReview(team);
  const rawReviewer = proposal.reviewer;
  let review: { member: TeamTarget; reason: string | undefined };
  if (!withReviewer) {
    review = { member: team.lead, reason: undefined };
  } else if (rawReviewer === undefined || rawReviewer === null) {
    const pool = readers.length ? readers : choices;
    const picked = pool.find(c => !rows.some(r => r.provider === c.provider)) ?? pool[0];
    review = { member: { provider: picked.provider, ...(picked.model && { model: picked.model }) }, reason: undefined };
  } else {
    review = choose(typeof rawReviewer === "object" && !Array.isArray(rawReviewer) ? rawReviewer as Row : { provider: "" }, true);
  }
  const allNotes = [...holds, ...notes];
  return {
    rows, reviewer:review.member, reviewReason:review.reason,
    hold: holds.size > 0,
    note: holds.size
      ? allNotes.join("，") + "。已暂停自动执行，请核对分工后确认。"
      : notes.size ? [...notes].join("，") + "。" : undefined,
  };
}
