// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { AdeError, clean, isExtensionProvider, isValidProvider, type Provider } from "./agents/index.js";
import { blueprintCriteria, required, resolveTeamExportRounds, taskInstructionLimit, taskNameLimit, testId } from "./playbook-schema.js";
export { resolveTeamExportRounds };

const ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/i;
// 24 full-length CJK instructions alone can exceed 280 KiB.
const maxPlaybookBytes = 1024 * 1024;

export type PlaybookNode = {
  id: string;
  name: string;
  kind: "inspect" | "write";
  agent?: Provider;
  model?: string;
  effort?: string;
  depends_on: string[];
  join_policy?: "all" | "any" | "quorum";
  join_quorum?: number;
  when?: { node_id: string; outcome: "completed" | "failed" };
  review_after?: boolean;
  write_scope?: string[];
  skills?: string[];
  mcp_servers?: string[];
  instruction: string;
};

export type PlaybookCriterion = {
  id?: string;
  title: string;
  node_id?: string;
};

export type Publication = { version: string; author: string; tags: string[] };

export type Playbook = {
  publication?: Publication;
  schema_version?: 1;
  id: string;
  name: string;
  description: string;
  source: "builtin" | "user" | "project" | "plugin";
  plugin_id?: string;
  default_mode?: "strict" | "replan";
  reviewPolicy?: "auto" | "key" | "all";
  parallelWrites?: boolean;
  acceptance_criteria?: PlaybookCriterion[];
  nodes: PlaybookNode[];
  updated_at?: string;
};

const BUILTIN_PLAYBOOKS: Playbook[] = [
  {
    id: "fullstack-feature",
    name: "全栈功能开发（方案 + 并行实施 + 联调）",
    description: "先输出架构与接口方案，再并行开发数据/前端模块，最后联调集成交付。",
    source: "builtin",
    reviewPolicy: "auto",
    parallelWrites: true,
    nodes: [
      { id: "design", name: "方案与接口设计", kind: "inspect", agent: "codex", depends_on: [], instruction: "分析现有代码并输出清晰的数据结构、接口契约与模块拆分方案。" },
      { id: "backend", name: "后端/数据实现", kind: "write", agent: "codex", depends_on: ["design"], instruction: "按方案实现数据层与核心逻辑，补充自检说明。" },
      { id: "frontend", name: "前端界面实现", kind: "write", agent: "antigravity", depends_on: ["design"], instruction: "按方案实现页面与交互，确保桌面端与移动端兼容。" },
      { id: "integrate", name: "联调集成与核对", kind: "write", agent: "codex", depends_on: ["backend", "frontend"], instruction: "整合全部产物，排查接口/样式冲突并验证运行结果。" },
    ],
  },
  {
    id: "pr-security-audit",
    name: "代码与安全双路只读审计",
    description: "并行执行安全漏洞排查与架构/性能排查，零文件改动，汇总可复核风险报告。",
    source: "builtin",
    reviewPolicy: "auto",
    parallelWrites: false,
    nodes: [
      { id: "security", name: "安全与边界审计", kind: "inspect", agent: "claude", depends_on: [], instruction: "重点检查路径越界、命令注入、凭据泄露、权限绕过与并发竞态风险。" },
      { id: "architecture", name: "架构与回归风险审计", kind: "inspect", agent: "codex", depends_on: [], instruction: "检查向后兼容性、错误处理、状态恢复边界与测试覆盖缺口。" },
      { id: "summary", name: "汇总审计清单", kind: "inspect", agent: "claude", depends_on: ["security", "architecture"], instruction: "整合两路证据，按 P0/P1/P2 列出具体文件位置、影响范围与最小修复建议。" },
    ],
  },
  {
    id: "bug-root-cause",
    name: "Bug 根因定位 → 定向修复",
    description: "先只读复现与定位根因，再执行最小化定向修复与回归验证。",
    source: "builtin",
    reviewPolicy: "auto",
    parallelWrites: false,
    nodes: [
      { id: "diagnose", name: "根因定位与复现分析", kind: "inspect", agent: "codex", depends_on: [], instruction: "定位问题根因、最小复现路径及受影响文件，不直接修改代码。" },
      { id: "fix", name: "最小化定向修复", kind: "write", agent: "codex", depends_on: ["diagnose"], instruction: "按根因方案完成最小修复，并补充防回归测试。" },
    ],
  },
  {
    id: "frontend-redesign",
    name: "前端改版与双视口响应式整合",
    description: "并行改造页面结构与样式系统，完成后合并校验桌面与手机视口表现。",
    source: "builtin",
    reviewPolicy: "auto",
    parallelWrites: true,
    nodes: [
      { id: "spec", name: "视觉与响应式规范", kind: "inspect", agent: "codex", depends_on: [], instruction: "梳理页面信息架构、组件规范与桌面/手机断点要求。" },
      { id: "markup", name: "页面结构与交互", kind: "write", agent: "antigravity", depends_on: ["spec"], instruction: "更新页面结构与交互逻辑，保持可访问性与移动端触控热区。" },
      { id: "styles", name: "响应式样式系统", kind: "write", agent: "antigravity", depends_on: ["spec"], instruction: "更新样式与主题变量，确保 360px–1440px 无横向溢出。" },
      { id: "verify", name: "整合与预览校验", kind: "write", agent: "codex", depends_on: ["markup", "styles"], instruction: "合并页面与样式改动并整理启动预览方式。" },
    ],
  },
  {
    id: "issue-to-pr-strict",
    name: "Issue → 并行实施 → 独立验收 → 定向返工（严格蓝图样例）",
    description: "标准交付样例：严格按原图依次完成需求拆解审核、源码与测试分域并行写入、集成核对及逐项独立验收，验收失败仅返工对应节点。",
    source: "builtin",
    default_mode: "strict",
    reviewPolicy: "key",
    parallelWrites: true,
    acceptance_criteria: [
      { id: "c-core", title: "核心业务改动完整满足 Issue 要求且边界清晰", node_id: "impl_core" },
      { id: "c-tests", title: "新增/更新单元测试覆盖正常与异常路径并全部通过", node_id: "impl_tests" },
      { id: "c-clean", title: "集成无冲突、无越界文件改动且输出可交付摘要", node_id: "integrate" },
    ],
    nodes: [
      { id: "spec", name: "Issue 需求剖析与边界确认", kind: "inspect", agent: "codex", depends_on: [], review_after: true, instruction: "阅读 Issue/目标与相关源码，明确改动范围、接口契约与测试策略，不修改文件。" },
      { id: "impl_core", name: "核心源码实施", kind: "write", agent: "codex", depends_on: ["spec"], write_scope: ["src/"], instruction: "严格按已批准方案在 src/ 下实现核心改动，保持向后兼容。" },
      { id: "impl_tests", name: "专项与回归测试编写", kind: "write", agent: "claude", depends_on: ["spec"], write_scope: ["test/"], instruction: "围绕需求边界与失败场景在 test/ 下补充可重复执行的自动化测试。" },
      { id: "integrate", name: "联调验证与交付准备", kind: "write", agent: "codex", depends_on: ["impl_core", "impl_tests"], review_after: true, instruction: "核对源码与测试集成结果，运行构建校验并整理待验收证据与 PR 说明。" },
    ],
  },
];

export function noSecrets(text: string): boolean {
  return !/(?:sk-[a-z0-9_-]{16,}|gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[A-Za-z0-9._-]{20,}|BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY)/i.test(text);
}

export function validatePublication(raw: unknown): Publication {
  const data = raw as Record<string,unknown>;
  const version = data?.version;
  const author = data?.author;
  const tags = data?.tags;
  if (typeof version !== "string" || !/^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){2}$/.test(version) ||
      typeof author !== "string" || author.trim().length > 60 || !author.trim() ||
      /[\x00-\x1f\x7f]/.test(author) || !noSecrets(author) || !Array.isArray(tags) || tags.length > 8 ||
      tags.some(tag => typeof tag !== "string" || !/^[\p{L}\p{N}][\p{L}\p{N}._-]{0,23}$/u.test(tag) || !noSecrets(tag)))
    throw new AdeError(400,"请核对模板版本（如 1.0.0）、作者和标签。");
  return { version, author:author.trim(), tags:[...new Set(tags)] };
}

function normalizePlaybookAgent(raw: unknown): Provider | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "host") return undefined;
  if (isValidProvider(trimmed)) return trimmed;
  if (isExtensionProvider("ext:" + trimmed)) return ("ext:" + trimmed) as Provider;
  return undefined;
}

export function validatePlaybook(raw: unknown, source: Playbook["source"] = "user", pluginId?: string): Playbook {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new AdeError(400, "蓝图格式无效。");
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  if (!ID_RE.test(id)) throw new AdeError(400, "蓝图 ID 须为 2-64 位字母数字及 - _。");
  const name = typeof obj.name === "string" ? clean(obj.name.trim()).slice(0, 80) : "";
  if (!name) throw new AdeError(400, "请填写蓝图名称。");
  const rawDesc = typeof obj.description === "string" ? obj.description.trim() : "";
  if (!noSecrets(rawDesc)) throw new AdeError(400, "蓝图禁止包含密钥或令牌。");
  const description = clean(rawDesc).slice(0, 300);
  if (!Array.isArray(obj.nodes) || !obj.nodes.length || obj.nodes.length > 24) {
    throw new AdeError(400, "蓝图需要 1 至 24 个节点。");
  }
  const seen = new Set<string>();
  const nodes: PlaybookNode[] = obj.nodes.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new AdeError(400, "蓝图节点格式无效。");
    const n = item as Record<string, unknown>;
    const nid = typeof n.id === "string" ? n.id.trim() : "";
    if (!ID_RE.test(nid) || seen.has(nid)) throw new AdeError(400, "蓝图节点 ID 无效或重复：" + nid);
    seen.add(nid);
    const nname = clean(required(n.name, "蓝图节点名称", taskNameLimit));
    const rawInst = typeof n.instruction === "string" ? n.instruction.trim() : "";
    if (!noSecrets(rawInst)) throw new AdeError(400, "蓝图禁止包含密钥或令牌。");
    const instruction = clean(required(rawInst, "蓝图节点指令", taskInstructionLimit));
    if (!nname || !instruction) throw new AdeError(400, "蓝图节点须填写名称与指令。");
    const kind = n.kind === "write" ? "write" : "inspect";
    const agent = normalizePlaybookAgent(n.agent ?? n.provider);
    const rawModel = typeof n.model === "string" ? n.model.trim() : "";
    if (rawModel && !noSecrets(rawModel)) throw new AdeError(400, "蓝图禁止包含密钥或令牌。");
    const model = rawModel ? clean(rawModel).slice(0, 120) : undefined;
    const effort = typeof n.effort === "string" && /^[a-z0-9_-]{1,24}$/i.test(n.effort.trim()) ? n.effort.trim() : undefined;
    const join_policy = n.join_policy === "any" || n.join_policy === "quorum" || n.join_policy === "all" ? n.join_policy : undefined;
    const join_quorum = join_policy === "quorum" && typeof n.join_quorum === "number" && Number.isSafeInteger(n.join_quorum) && n.join_quorum >= 1
      ? n.join_quorum
      : undefined;
    const depends_on = n.depends_on ?? [];
    if (!Array.isArray(depends_on) || depends_on.length > 23 ||
        depends_on.some(d => typeof d !== "string" || !ID_RE.test(d)) || new Set(depends_on).size !== depends_on.length)
      throw new AdeError(400, "蓝图依赖格式无效或重复：" + nid);
    if ((n.join_policy !== undefined && !join_policy) || (join_policy === "any" && !depends_on.length) ||
        (join_policy === "quorum" && (!join_quorum || join_quorum > depends_on.length)))
      throw new AdeError(400, "蓝图汇合规则与上游数量不匹配：" + nid);
    let when: PlaybookNode["when"];
    if (n.when !== undefined) {
      const gate = n.when as Record<string, unknown> | null;
      if (!gate || typeof gate.node_id !== "string" || !depends_on.includes(gate.node_id) ||
          (join_policy && join_policy !== "all") || (gate.outcome !== "completed" && gate.outcome !== "failed"))
        throw new AdeError(400, "蓝图分支条件必须引用直接上游的成功或失败结果：" + nid);
      when = { node_id: gate.node_id, outcome: gate.outcome };
    }
    const skills = Array.isArray(n.skills)
      ? n.skills.filter((s): s is string => typeof s === "string" && s.trim().length > 0).map(s => clean(s.trim()).slice(0, 80)).slice(0, 8)
      : undefined;
    const mcp_servers = Array.isArray(n.mcp_servers)
      ? n.mcp_servers.filter((s): s is string => typeof s === "string" && ID_RE.test(s.trim())).map(s => s.trim()).slice(0, 8)
      : undefined;
    const write_scope = Array.isArray(n.write_scope)
      ? n.write_scope.filter((p): p is string => typeof p === "string" && !p.includes("..") && !/^[a-z]:|^[/\\]/i.test(p)).map(p => p.trim()).slice(0, 16)
      : undefined;
    return {
      id: nid,
      name: nname,
      kind,
      ...(agent && { agent }),
      ...(model && { model }),
      ...(effort && { effort }),
      depends_on: [...depends_on],
      ...(when && { when }),
      ...(join_policy && join_policy !== "all" && { join_policy }),
      ...(join_quorum !== undefined && { join_quorum }),
      ...(n.review_after === true && { review_after: true }),
      ...(write_scope?.length && { write_scope }),
      ...(skills?.length && { skills }),
      ...(mcp_servers?.length && { mcp_servers }),
      instruction,
    };
  });
  for (const node of nodes) {
    for (const dep of node.depends_on) {
      if (!seen.has(dep) || dep === node.id) throw new AdeError(400, "蓝图依赖节点不存在或自循环：" + dep);
    }
  }
  // Reject cycles on import, before offering an unusable strict template.
  const unresolved = new Set(seen);
  while (unresolved.size) {
    const ready = nodes.find(n => unresolved.has(n.id) && n.depends_on.every(d => !unresolved.has(d)));
    if (!ready) throw new AdeError(400, "蓝图中存在循环依赖。");
    unresolved.delete(ready.id);
  }
  const reviewPolicy = obj.reviewPolicy === "auto" || obj.reviewPolicy === "key" || obj.reviewPolicy === "all" ? obj.reviewPolicy : "auto";
  const default_mode = obj.default_mode === "strict" || obj.default_mode === "replan" ? obj.default_mode : undefined;
  const rawCriteria = obj.acceptance_criteria ?? [];
  const acceptance_criteria = blueprintCriteria(rawCriteria).map(({ id, title, node_id }, index) => {
    // Check the original input before persisting the normalized, redacted title.
    if (Array.isArray(rawCriteria) && !noSecrets(rawCriteria[index].title))
      throw new AdeError(400, "蓝图禁止包含密钥或令牌。");
    return { id, title, ...(node_id && seen.has(node_id) && { node_id }) };
  });
  const publication = source === "user" && obj.publication ? validatePublication(obj.publication) : undefined;
  return {
    id,
    name,
    description,
    source,
    ...(publication && { publication }),
    ...(pluginId && { plugin_id: pluginId }),
    ...(default_mode && { default_mode }),
    reviewPolicy,
    parallelWrites: obj.parallelWrites !== false,
    ...(acceptance_criteria?.length && { acceptance_criteria }),
    nodes,
    updated_at: typeof obj.updated_at === "string" ? obj.updated_at : new Date().toISOString(),
  };
}

export function playbookPromptOutline(playbook: Playbook): string {
  const index = new Map(playbook.nodes.map((n, i) => [n.id, i + 1]));
  const lines = playbook.nodes.map((n, i) => {
    const deps = n.depends_on.map(d => index.get(d)).filter(Boolean);
    const meta = [
      `${i + 1}. ${JSON.stringify(n.name)}`,
      n.kind === "write" ? "实施" : "只读",
      n.agent ? "建议 " + n.agent + (n.model ? "/" + n.model : "") : "",
      deps.length ? "依赖 " + deps.join(",") : "起点",
      n.when ? `仅当 ${index.get(n.when.node_id)} ${n.when.outcome === "failed" ? "失败" : "成功"}时执行` : "",
      n.join_policy === "any" ? "任一上游成功" : n.join_policy === "quorum" ? `至少 ${n.join_quorum} 项成功` : "",
      n.review_after ? "完成后人工审核" : "",
      n.skills?.length ? "挂载技能 " + n.skills.join(",") : "",
    ].filter(Boolean).join(" · ");
    return `${meta}\n   说明：${n.instruction}`;
  });
  return `参考协作蓝图「${playbook.name}」的阶段、依赖与审核点组织任务（按当前项目目标与默认模型配置执行）：\n` + lines.join("\n");
}

function sanitizeText(raw: string): string {
  return raw
    .replace(/(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[A-Za-z0-9._-]{20,})/gi, "[REDACTED]")
    .replace(/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g, "[REDACTED_KEY]")
    .replace(/[A-Za-z]:\\[^\s"'`]+/g, "<local-path>");
}

export type PlaybookExportScope = "workflow" | "latest_repair";

type TeamLike = {
  phase?: string;
  round?: number;
  replanRound?: number;
  amendments?: { round: number; scope: string }[];
  reviewPolicy?: string;
  parallelWrites?: boolean;
  blueprintMode?: string;
  blueprint?: {
    id?: string;
    name?: string;
    nodes?: Array<Record<string, unknown>>;
    criteria?: Array<Record<string, unknown>>;
  };
  steps?: Array<Record<string, unknown>>;
  criteria?: Array<Record<string, unknown>>;
};

export function extractPlaybookFromTeam(
  session: { title?: string; team?: unknown },
  meta?: { id?: string; name?: string; description?: string; scope?: PlaybookExportScope }
): Playbook {
  const team = session?.team as TeamLike | undefined;
  if (!team || (team.phase !== "ready" && team.phase !== "accepted")) {
    throw new AdeError(409, "仅已完成验收（待采纳或已采纳）的协作流程可导出为可复用蓝图。");
  }
  const scope: PlaybookExportScope = meta?.scope === "latest_repair" ? "latest_repair" : "workflow";
  const { workflowRound, latestRepairRound } = resolveTeamExportRounds(team);
  let targetRound = workflowRound;
  if (scope === "latest_repair") {
    if (latestRepairRound === null) {
      throw new AdeError(400, "当前协作未包含独立的修复轮次步骤。");
    }
    targetRound = latestRepairRound;
  }
  const prefix = `r${targetRound}-task-`;
  const planId = `r${targetRound}-plan`;
  const workSteps = (team.steps ?? []).filter(
    (s) => s.round === targetRound && (s.kind === "inspect" || s.kind === "write")
  );
  if (!workSteps.length) {
    throw new AdeError(400, "当前协作未包含可导出的 DAG 阶段节点。");
  }
  const stripPrefix = (rawId: string, idx: number) => {
    const base = rawId.startsWith(prefix) ? rawId.slice(prefix.length) : rawId.replace(/^r\d+-/, "");
    const safe = base.replace(/[^a-zA-Z0-9_-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
    return ID_RE.test(safe) ? safe : `step_${idx + 1}`;
  };
  const idMap = new Map<string, string>();
  workSteps.forEach((s, idx) => {
    const rawId = typeof s.id === "string" ? s.id : `step_${idx + 1}`;
    let mapped = stripPrefix(rawId, idx);
    let suffix = idx + 1;
    const base = mapped;
    while ([...idMap.values()].includes(mapped)) mapped = `${base.slice(0, 60)}_${suffix++}`;
    idMap.set(rawId, mapped);
  });

  const bpNodeById = new Map<string, Record<string, unknown>>();
  if (Array.isArray(team.blueprint?.nodes)) {
    for (const bn of team.blueprint.nodes) {
      if (bn && typeof bn === "object" && typeof bn.id === "string" && bn.id.trim()) {
        bpNodeById.set(bn.id.trim(), bn);
      }
    }
  }

  const slugBase = (meta?.id || meta?.name || session.title || "team-playbook")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const pbId = ID_RE.test(slugBase) ? slugBase : `playbook-${Date.now().toString(36)}`;
  const pbName = (meta?.name?.trim() || session.title?.trim() || "团队协作复用蓝图").slice(0, 80);
  const pbDesc = sanitizeText(
    meta?.description?.trim() || (
      scope === "latest_repair"
        ? `从第 ${targetRound} 轮定向修复沉淀的 ${workSteps.length} 节点修复步骤蓝图。`
        : `从已验收通过的 ${workSteps.length} 节点协作流程沉淀的可复用 DAG 蓝图。`
    )
  ).slice(0, 300);

  const rawNodes = workSteps.map((s) => {
    const rawId = String(s.id ?? "");
    const mappedId = idMap.get(rawId)!;
    // Generated planning and earlier-round review edges are not blueprint
    // tasks, but a missing task in the same graph must not turn into a root.
    if (Array.isArray(s.depends_on) && s.depends_on.some(d =>
      typeof d !== "string" || (d.startsWith(prefix) && !idMap.has(d))))
      throw new AdeError(400, "导出的蓝图缺少上游任务：" + mappedId);
    const deps = Array.isArray(s.depends_on)
      ? s.depends_on
          .filter((d): d is string => typeof d === "string" && d !== planId && idMap.has(d))
          .map((d) => idMap.get(d)!)
      : [];
    const condition = s.when as Record<string, unknown> | undefined;
    const bpFallback = bpNodeById.get(rawId.slice(prefix.length)) ?? bpNodeById.get(mappedId);
    const instSource = typeof s.instruction === "string" && s.instruction.trim()
      ? s.instruction.trim()
      : typeof bpFallback?.instruction === "string" && bpFallback.instruction.trim()
        ? bpFallback.instruction.trim()
        : `执行阶段「${String(s.title || mappedId)}」并交付可核验结果。`;
    return {
      id: mappedId,
      name: sanitizeText(String(s.title || mappedId)),
      kind: s.kind === "write" ? "write" : "inspect",
      agent: normalizePlaybookAgent(s.provider),
      ...(typeof s.model === "string" && s.model.trim() ? { model: sanitizeText(s.model.trim()) } : {}),
      ...(typeof s.effort === "string" && s.effort.trim() ? { effort: s.effort.trim() } : {}),
      depends_on: deps,
      ...(s.when !== undefined && { when: {
        node_id: idMap.get(String(condition?.node_id ?? "")), outcome: condition?.outcome,
      } }),
      ...(s.join_policy === "any" || s.join_policy === "quorum" ? { join_policy: s.join_policy } : {}),
      ...(typeof s.join_quorum === "number" ? { join_quorum: s.join_quorum } : {}),
      ...(s.review_after === true ? { review_after: true } : {}),
      ...(Array.isArray(s.write_scope) ? { write_scope: s.write_scope } : {}),
      ...(Array.isArray(s.skills) ? { skills: s.skills } : {}),
      ...(Array.isArray(s.mcp_servers) ? { mcp_servers: s.mcp_servers } : {}),
      instruction: sanitizeText(instSource),
    };
  });

  const validExportedIds = new Set(rawNodes.map((n) => n.id));
  const exportedId = (ref: string) => idMap.get(ref) ?? idMap.get(prefix + ref) ??
    (validExportedIds.has(ref) ? ref : undefined);
  const bpCritById = new Map<string, string>();
  const bpCritByTitle = new Map<string, string>();
  if (Array.isArray(team.blueprint?.criteria)) {
    for (const bc of team.blueprint.criteria) {
      if (!bc || typeof bc !== "object") continue;
      const ref = typeof bc.node_id === "string" ? exportedId(bc.node_id.trim()) : undefined;
      if (!ref) continue;
      if (typeof bc.id === "string" && bc.id.trim()) bpCritById.set(bc.id.trim(), ref);
      if (typeof bc.title === "string" && bc.title.trim()) bpCritByTitle.set(clean(bc.title.trim()), ref);
    }
  }

  const rawCriteria = Array.isArray(team.criteria)
    ? team.criteria
        .filter((c) => c && typeof c === "object" && c.id !== testId)
        .map(c => {
          const rec = c as Record<string, unknown>;
          const title = sanitizeText(String(rec.title || ""));
          if (!title) return null;
          const rawCid = typeof rec.id === "string" ? rec.id.trim() : "";
          const mappedNode = (typeof rec.blueprint_node_id === "string" ? exportedId(rec.blueprint_node_id.trim()) : undefined)
            ?? (typeof rec.node_id === "string" ? exportedId(rec.node_id.trim()) : undefined)
            ?? bpCritById.get(rawCid) ?? bpCritByTitle.get(clean(title));
          return { id: rawCid, title, ...(mappedNode && { node_id: mappedNode }) };
        })
        .filter(Boolean)
    : [];

  const validated = validatePlaybook(
    {
      schema_version: 1,
      id: pbId,
      name: pbName,
      description: pbDesc,
      default_mode: team.blueprintMode === "strict" ? "strict" : "replan",
      reviewPolicy: team.reviewPolicy === "key" || team.reviewPolicy === "all" ? team.reviewPolicy : "auto",
      parallelWrites: team.parallelWrites !== false,
      ...(rawCriteria.length ? { acceptance_criteria: rawCriteria } : {}),
      nodes: rawNodes,
    },
    "user"
  );
  return { schema_version: 1, ...validated };
}

function readFolderPlaybooks(folder: string, source: Playbook["source"], pluginId?: string): Playbook[] {
  const out: Playbook[] = [];
  const st = lstatSync(folder, { throwIfNoEntry: false });
  if (!st || !st.isDirectory()) return out;
  for (const name of readdirSync(folder)) {
    if (!name.endsWith(".json")) continue;
    const full = join(folder, name);
    try {
      const info = lstatSync(full, { throwIfNoEntry: false });
      if (!info || !info.isFile() || info.nlink !== 1 || info.size > maxPlaybookBytes) continue;
      out.push(validatePlaybook(JSON.parse(readFileSync(full, "utf8")), source, pluginId));
    } catch { /* skip malformed playbook file without breaking others */ }
  }
  return out;
}

export class PlaybookStore {
  private readonly dir: string;
  constructor(storeDir: string) {
    this.dir = join(storeDir, "playbooks");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  list(opts?: { projectRoot?: string; pluginPlaybookDirs?: Array<{ pluginId: string; dir: string }> }): Playbook[] {
    const map = new Map<string, Playbook>();
    for (const pb of BUILTIN_PLAYBOOKS) map.set(pb.id, structuredClone(pb));
    for (const entry of opts?.pluginPlaybookDirs ?? []) {
      for (const pb of readFolderPlaybooks(entry.dir, "plugin", entry.pluginId)) {
        map.set("plugin:" + entry.pluginId + ":" + pb.id, { ...pb, id: "plugin:" + entry.pluginId + ":" + pb.id });
      }
    }
    if (opts?.projectRoot) {
      for (const pb of readFolderPlaybooks(join(opts.projectRoot, ".ade", "playbooks"), "project")) {
        map.set("project:" + pb.id, { ...pb, id: "project:" + pb.id });
      }
    }
    for (const pb of readFolderPlaybooks(this.dir, "user")) {
      map.set(pb.id, pb);
    }
    return [...map.values()];
  }

  save(raw: unknown): Playbook {
    const pb = validatePlaybook(raw, "user");
    if (BUILTIN_PLAYBOOKS.some(b => b.id === pb.id)) {
      throw new AdeError(400, "内置蓝图不可覆盖，请换用自定义蓝图 ID。");
    }
    pb.updated_at = new Date().toISOString();
    const target = join(this.dir, pb.id + ".json");
    const tmp = target + "." + randomUUID() + ".tmp";
    const data = JSON.stringify(pb, null, 2) + "\n";
    if (Buffer.byteLength(data) > maxPlaybookBytes) throw new AdeError(400, "蓝图文件不能超过 1 MiB。");
    writeFileSync(tmp, data, { mode: 0o600, flag:"wx" });
    try { renameSync(tmp, target); }
    finally { rmSync(tmp,{force:true}); }
    return pb;
  }

  assertInstallTarget(id: string, exists: boolean) {
    if (!ID_RE.test(id) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id))
      throw new AdeError(400,"蓝图 ID 无效或与系统保留名冲突。");
    const info = lstatSync(join(this.dir,id+".json"), {throwIfNoEntry:false});
    if (!!info !== exists || (info && (!info.isFile() || info.nlink !== 1)))
      throw new AdeError(409,"本机已有同名文件或状态发生变化，请更换模板 ID 或重新预览。");
  }

  delete(id: string): { deleted: true; id: string } {
    if (!ID_RE.test(id)) throw new AdeError(400, "无效的蓝图 ID。");
    if (BUILTIN_PLAYBOOKS.some(b => b.id === id)) throw new AdeError(400, "内置蓝图不可删除。");
    const target = join(this.dir, id + ".json");
    const info = lstatSync(target, { throwIfNoEntry: false });
    if (!info || !info.isFile()) throw new AdeError(404, "找不到该自定义蓝图。");
    rmSync(target, { force: true });
    return { deleted: true, id };
  }
}
