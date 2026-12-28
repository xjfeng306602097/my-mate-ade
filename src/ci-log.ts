// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { stripVTControlCharacters } from "node:util";
import { clean } from "./agents/common.js";

// Read the whole path up to the compiler's location delimiter. Searching for
// individual file-like words would turn "src/checkout page.ts" into "page.ts".
const typescript = /^(?:##\[error\])?(.{1,1500}?)(?:\(\d+,\s*\d+\):|:\d+:\d+\s*[-:])\s*(error|warning|message|suggestion)\s+TS\d+\b/i;
const located = /^(.{1,1500}?\.[\p{L}\p{N}_+-]{1,24})["'\x60]?(?:\(\d+,\s*\d+\)|:\d+(?::\d+)?)(?=$|[\s:),\]])/u;
const named = /^(.{1,1500}?\.[\p{L}\p{N}_+-]{1,24})(?=$|[\s"'(\x60:),\]])/u;
const nonFailure = /^(?:(?:pass(?:ed)?|ok|success(?:ful)?|skip(?:ped)?|0 errors?|warn(?:ing)?s?|info|notice|note|hint)\b(?![./\\])|✓|✔|✅|⚠|通过|警告|提示)/i;
const failure = /^(?:(?:fail(?:ed|ure|ing)?|fatal|panic|traceback|\w*errors?|\w*exception)\b(?![./\\])|✗|✘|❌|失败|错误)/i;

export type CiDiagnosticLine =
  | { file: string; anchor: number; priority: number; repo: boolean }
  | { anchor: number; priority: number };

export function ciLogDiagnostic(line: string): CiDiagnosticLine | undefined {
  // gh run view prefixes the message with job, step and an ISO timestamp.
  const text = line.trimStart().replace(/^(?:[^\t]{1,256}\t){2}/, "")
    .replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s+/, "").trimStart();
  const annotation = /^::error\s+(.+?)::/i.exec(text);
  if (annotation) {
    const file = /(?:^|,)\s*file=([^,]+)/i.exec(annotation[1])?.[1];
    if (file) return evidence(file.replace(/%2C/gi, ",").replace(/%3A/gi, ":").replace(/%25/g, "%"), 0, true);
  }
  // A compiler path itself can start with "error ", "at " or a bracket.
  // Read the compiler's severity before interpreting test-runner prefixes.
  const ts = typescript.exec(text);
  if (ts) return ts[2].toLowerCase() === "error" ? evidence(ts[1], 0) : undefined;
  const body = text.replace(/^(?:##)?\[|^::/, "");
  if (nonFailure.test(body)) return;
  const status = failure.exec(body);
  const source = body.slice(status?.[0].length ?? 0)
    .replace(/^[\s:\]]+/, "").replace(/^at (?:.*? \()?/, "").replace(/^["'\x60(]/, "");
  const location = located.exec(source);
  const label = location ? source.slice(location[0].length).replace(/^[\s:\-\[]+/, "") : "";
  if (nonFailure.test(label)) return;
  const priority = status || failure.test(label) ? 0 : 1;
  const path = location?.[1] ?? (status && named.exec(source)?.[1]);
  if (path) return evidence(path, priority);
  if (status) return { anchor: line.indexOf(body), priority: 2 };

  function evidence(raw: string, priority: number, repo = false) {
    const file = raw.trim().replaceAll("\\", "/").replace(/^file:\/\//, "").replace(/^[a-z]:(?=\/)/i, "").replace(/^\.\//, "");
    if (!file || file.split("/").includes("..")) return;
    return { file, anchor: Math.max(0, line.indexOf(raw)), priority, repo };
  }
}

// The CLI, preview and child message have different size limits. Reserve
// space for diagnostics before filling the rest with the end of the log.
export function ciLogExcerpt(raw: string, limit: number) {
  const log = clean(stripVTControlCharacters(raw));
  if (log.length <= limit) return log;
  // Never cut "PASS file.ts:42" into what looks like a standalone stack frame.
  const tailStart = log.indexOf("\n", log.length - limit - 1);
  const tail = tailStart < 0 ? "" : log.slice(tailStart + 1);
  const groups = [new Set<string>(), new Set<string>(), new Set<string>()];
  const sizes = [0, 0, 0];
  for (const { 0: line } of log.matchAll(/[^\r\n]+/g)) {
    const d = ciLogDiagnostic(line);
    if (!d) continue;
    const start = Math.max(0, d.anchor - 240);
    const snippet = line.length <= 1000 ? line : line.slice(start, start + 1000);
    const bucket = groups[d.priority];
    if (sizes[d.priority] >= limit || bucket.has(snippet)) continue;
    bucket.add(snippet);
    sizes[d.priority] += snippet.length + 1;
  }
  const diagnostics = groups.flatMap(group => [...group]);
  if (diagnostics.every(line => tail.includes(line))) return tail || log.slice(0, limit);
  let excerpt = "";
  for (const line of diagnostics) {
    if (excerpt.length + line.length + 4 > limit) break;
    excerpt += line + "\n";
  }
  const space = limit - excerpt.length - 2;
  const rest = tail.length <= space ? tail : tail.slice(tail.indexOf("\n", tail.length - space - 1) + 1);
  return excerpt + "…\n" + (rest.length <= space ? rest : "");
}
