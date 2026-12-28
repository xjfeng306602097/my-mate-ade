// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { clean } from "./agents/common.js";
import { ciLogDiagnostic as diagnostic, ciLogExcerpt } from "./ci-log.js";
import { downstream, work } from "./dag/team-graph.js";
import type { Step, Team } from "./dag/team.js";

export { ciLogExcerpt };
export const DEFAULT_MAX_CI_RETRIES = 2;

export type CiFailureInput = {
  check_name: string;
  check_sha: string;
  head_sha: string;
  raw_log: string;
  path_choices?: unknown;
  working_directory?: unknown;
  max_retries?: number;
};

export type CiAnalysis = {
  check_name: string;
  check_sha: string;
  head_sha: string;
  stale: boolean;
  retry_limit_reached: boolean;
  ci_retries_used: number;
  ci_retries_max: number;
  can_rework: boolean;
  reason?: string;
  sanitized_log: string;
  matched_files: string[];
  ambiguous_files?: Array<{ file: string; paths: string[] }>;
  responsible_nodes: Array<{ id: string; title: string; matched_by: string; source: "change" | "scope" | "choice" }>;
  rework_scope: Array<{ id: string; title: string }>;
  resume_nodes?: Array<{ id: string; title: string }>;
  preserved_nodes: Array<{ id: string; title: string }>;
  requires_separate_auth: ["git.push", "pr.create", "pr.comment"];
};

type Owner = { step: Step; path: string; source: "change" | "scope" };
type Origin = { repo: boolean; rel: boolean };
function candidates(writers: Step[], file: string, directory?: string, origin: Origin = { repo: false, rel: true }): Owner[] {
  const changed = writers.flatMap<Owner>(step => {
    const changes = step.changes;
    if (!changes || changes.unmerged || !("entries" in changes)) return [];
    return changes.entries.map(e => ({ step, path: e.path.replaceAll("\\", "/"), source: "change" }));
  });
  // Relative compiler paths are not necessarily rooted in the repository.
  // Explicit repo-root annotations (::error file=...) stay repo-relative; non-annotation
  // paths already prefixed with working_directory consider both repo-root and nested paths.
  const absolute = file.startsWith("/");
  const targets = absolute || !directory
    ? [file]
    : [...new Set([
        ...(origin.repo ? [file] : []),
        ...(origin.rel
          ? (file === directory || file.startsWith(directory + "/") ? [file, directory + "/" + file] : [directory + "/" + file])
          : []),
      ])];
  const suffix = changed.filter(e => absolute
    ? file.endsWith("/" + e.path)
    : targets.some(t => e.path === t || (directory === undefined && e.path.endsWith("/" + t))));
  if (suffix.length) return suffix;
  // A declaration is a fallback for a missing/incomplete receipt only.
  const declared = targets.flatMap(target => writers.filter(step => {
    const c = step.changes;
    if (c?.unmerged || (c && "entries" in c && c.entries.length && !c.truncated)) return false;
    return step.write_scope?.some(scope => {
      const path = scope.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/$/, "");
      return path && (target === path || target.startsWith(path + "/"));
    });
  }).map<Owner>(step => ({ step, path: target, source: "scope" })));
  return new Set(declared.map(d => d.step.id)).size === 1 && new Set(declared.map(d => d.path)).size === 1
    ? [declared[0]] : [];
}

/**
 * Analyze a CI failure against the current DAG round (P1-08).
 * - Rejects stale commits (check_sha !== head_sha)
 * - Enforces retry ceiling
 * - Redacts secrets from CI logs
 * - Attributes failure to minimal responsible write node(s) + downstream rework scope
 * - Keeps push / PR creation / PR comments strictly gated by separate user auth
 */
export function analyzeCiFailure(team: Team, input: CiFailureInput): CiAnalysis {
  const check_name = clean(String(input.check_name || "CI Check")).slice(0, 120);
  const check_sha = String(input.check_sha || "").trim();
  const head_sha = String(input.head_sha || "").trim();
  const ci_retries_used = team.ciRetries ?? 0;
  const ci_retries_max = typeof input.max_retries === "number" && Number.isSafeInteger(input.max_retries) && input.max_retries >= 1
    ? Math.min(input.max_retries, 5)
    : DEFAULT_MAX_CI_RETRIES;
  // childMessage stores at most 4000 characters including the task header.
  // Attribute only from the exact redacted excerpt that both parties see.
  const sanitized_log = ciLogExcerpt(String(input.raw_log || ""), 3600);
  const evidence = sanitized_log.split(/[\r\n]+/).flatMap(line => {
    const d = diagnostic(line);
    return d && "file" in d ? [d] : [];
  });
  // Compiler errors outrank unlabelled locations, such as secondary frames
  // and references in a diagnostic. Never mix those into an explicit failure.
  const errors = evidence.filter(d => d.priority === 0);
  const chosen = errors.length ? errors : evidence;
  const origins = new Map<string, Origin>();
  for (const d of chosen) {
    const cur = origins.get(d.file) ?? { repo: false, rel: false };
    if (d.repo) cur.repo = true;
    else cur.rel = true;
    origins.set(d.file, cur);
  }
  const matched_files = [...origins.keys()].slice(0, 32);
  const requires_separate_auth: ["git.push", "pr.create", "pr.comment"] = ["git.push", "pr.create", "pr.comment"];

  if (!check_sha || !head_sha || check_sha !== head_sha) {
    return {
      check_name, check_sha, head_sha, stale: true, retry_limit_reached: false,
      ci_retries_used, ci_retries_max, can_rework: false,
      reason: "CI 失败来自过期提交（" + (check_sha.slice(0, 7) || "未知") + " ≠ 当前 HEAD " + (head_sha.slice(0, 7) || "未知") + "），不会触发返工。",
      sanitized_log, matched_files, responsible_nodes: [], rework_scope: [], preserved_nodes: [],
      requires_separate_auth,
    };
  }

  if (ci_retries_used >= ci_retries_max) {
    return {
      check_name, check_sha, head_sha, stale: false, retry_limit_reached: true,
      ci_retries_used, ci_retries_max, can_rework: false,
      reason: "CI 返工次数已达到上限（" + ci_retries_used + "/" + ci_retries_max + "），请人工核对后再决定是否继续。",
      sanitized_log, matched_files, responsible_nodes: [], rework_scope: [], preserved_nodes: [],
      requires_separate_auth,
    };
  }

  const writers = team.steps.filter(s => s.round === team.round && s.kind === "write" && s.status === "completed");
  const rawDir = input.working_directory;
  const cwd = typeof rawDir === "string" ? rawDir.trim().replaceAll("\\", "/") : "";
  const directory = cwd && !/^(\/|[a-z]:)|(?:^|\/)\.\.(?:\/|$)/i.test(cwd)
    ? cwd.split("/").filter(part => part && part !== ".").join("/") : undefined;
  const options = matched_files.map(file => ({file, owners: candidates(writers, file, directory, origins.get(file))}));
  const ambiguous_files = options.map(({file, owners}) => ({file, paths: [...new Set(owners.map(o => o.path))]}))
    .filter(group => group.paths.length > 1);
  // Only a path drawn from the current round's competing receipts may be
  // selected. Revalidate choices on execution without rewriting the log.
  const choices = input.path_choices === undefined ? [] : input.path_choices;
  if (!Array.isArray(choices) || choices.length !== ambiguous_files.length ||
      ambiguous_files.some(({file, paths}, i) => choices[i]?.file !== file || !paths.includes(choices[i].path))) {
    return {
      check_name, check_sha, head_sha, stale: false, retry_limit_reached: false,
      ci_retries_used, ci_retries_max, can_rework: false,
      reason: ambiguous_files.length ? "有多个变更文件与日志路径匹配，请逐项选择完整路径后重新分析。" : "文件候选已变化，请重新分析。",
      sanitized_log, matched_files, ambiguous_files, responsible_nodes: [], rework_scope: [], preserved_nodes: [],
      requires_separate_auth,
    };
  }
  const matches = new Map<string, CiAnalysis["responsible_nodes"][number]>();
  for (const {file, owners} of options) {
    const choice = choices.find(c => c.file === file);
    for (const {step, path, source} of owners) {
      if (choice && choice.path !== path) continue;
      const existing = matches.get(step.id);
      if (choice && existing?.source === "choice") existing.matched_by += "\n" + path;
      else if (choice || !existing) matches.set(step.id, {
        id: step.id, title: step.title, matched_by: path, source: choice ? "choice" : source,
      });
    }
  }
  const responsible = writers.flatMap(({id}) => matches.get(id) ?? []);

  if (!responsible.length) {
    return {
      check_name, check_sha, head_sha, stale: false, retry_limit_reached: false,
      ci_retries_used, ci_retries_max, can_rework: false,
      reason: "无法从脱敏 CI 日志中确定责任节点，请核对失败行和变更文件后重新分析。",
      sanitized_log, matched_files, responsible_nodes: [], rework_scope: [], preserved_nodes: [],
      requires_separate_auth,
    };
  }

  const affectedIds = new Set<string>();
  for (const r of responsible) {
    for (const id of downstream(team, r.id)) affectedIds.add(id);
  }
  const rework_scope = team.steps
    .filter(s => s.round === team.round && affectedIds.has(s.id) && !s.userSkipped)
    .map(s => ({ id: s.id, title: s.title }));
  const resume_nodes = team.steps
    .filter(s => s.round === team.round && !affectedIds.has(s.id) && s.status === "interrupted")
    .map(s => ({ id: s.id, title: s.title }));
  const preserved_nodes = team.steps
    .filter(s => s.round === team.round && work(s) && !affectedIds.has(s.id) && s.status === "completed")
    .map(s => ({ id: s.id, title: s.title }));

  return {
    check_name, check_sha, head_sha, stale: false, retry_limit_reached: false,
    ci_retries_used, ci_retries_max, can_rework: true,
    sanitized_log, matched_files, responsible_nodes: responsible, rework_scope, resume_nodes, preserved_nodes,
    requires_separate_auth,
  };
}
