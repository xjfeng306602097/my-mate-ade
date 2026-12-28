// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { resolve } from "node:path";
import { AdeError } from "./agents/common.js";
import { fileType, readGrantedFile } from "./preview.js";

export function reviewScope(value: unknown) {
  if (value === undefined || value === "all" || value === "staged" ||
      value === "unstaged" || value === "untracked") return value;
  throw new AdeError(400, "请选择有效的 Git 变更范围。");
}
export type Scope = ReturnType<typeof reviewScope>;
export type Change = {
  path: string;
  status: string;
  staged: boolean;
  unstaged: boolean;
  additions?: number;
  deletions?: number;
  reason?: "binary" | "limited" | "conflict" | "recreated";
};

export function changeFor(name: string, xy: string, scope: Scope): Change | undefined {
  const untracked = xy === "??";
  const staged = !untracked && xy[0] !== " ";
  const unstaged = xy[1] !== " ";
  if ((scope === "staged" && !staged) || (scope === "unstaged" && (!unstaged || untracked)) ||
      (scope === "untracked" && !untracked)) return;
  const pair = scope === "staged" ? xy[0] : scope === "unstaged" ? xy[1] : xy;
  const status = /U|AA|DD/.test(xy) ? "U" : untracked ? "?" : pair.includes("D") ? "D" : pair.includes("A") ? "A" : "M";
  return { path: name, status, staged, unstaged };
}

export function diffOptions(scope: Scope) {
  return [
    "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--ignore-submodules=all",
    ...(scope === "staged" ? ["--cached"] : scope === "unstaged" ? [] : ["HEAD"]),
  ];
}

// On an unborn branch there is no HEAD, but Git can still diff the index
// (--cached) and the unstaged worktree. Only the combined view needs the full file.
export const fullAddition = (item: Change, scope: Scope, head: boolean) =>
  item.status === "?" || (!head && scope !== "staged" && scope !== "unstaged");

export async function countChanges(
  root: string, entries: Change[], scope: Scope, head: boolean,
  run: (args: string[]) => Promise<string>, sizes: Map<string, number>
) {
  const tracked = new Map<string, Change>();
  const added: Change[] = [];
  let remaining = 8 * 1024 * 1024;
  for (const item of entries) {
    if (item.reason) continue;
    const size = sizes.get(item.path) ?? 0;
    if (item.status === "U") item.reason = "conflict";
    else if (fileType(item.path)?.binary) item.reason = "binary";
    else if (!fullAddition(item, scope, head)) tracked.set(item.path, item);
    else if (size > Math.min(remaining, 1024 * 1024)) item.reason = "limited";
    else {
      remaining -= size;
      added.push(item);
    }
  }

  // Keep the initial workspace badge cheap: bulk numstat for tracked paths,
  // never a separate diff process per file. Limit Windows command-line length.
  const args = diffOptions(scope);
  let batch: string[] = [], length = 0;
  async function flush() {
    const result = await run([...args, "--numstat", "-z", "--", ...batch]);
    for (const line of result.split("\0")) {
      const [plus, minus, path] = line.split("\t");
      const entry = tracked.get(path);
      if (!entry) continue;
      if (!/^\d+$/.test(plus) || !/^\d+$/.test(minus)) entry.reason = "binary";
      else {
        entry.additions = Number(plus);
        entry.deletions = Number(minus);
      }
    }
    // A staged edit may be undone in the worktree, leaving zero net lines.
    for (const path of batch) {
      const entry = tracked.get(path)!;
      if (!entry.reason && entry.additions === undefined) entry.additions = entry.deletions = 0;
    }
    batch = [];
    length = 0;
  }
  for (const path of tracked.keys()) {
    if (length + path.length > 24000) await flush();
    batch.push(path);
    length += path.length + 3;
  }
  if (batch.length) await flush();

  // Untracked files are absent from numstat. Respect the exact same checks
  // as a file preview, including links, text encoding and secret detection.
  async function worker() {
    for (let item; (item = added.pop());) {
      try {
        const { content } = await readGrantedFile(root, resolve(root, item.path), "review");
        let lines = content.length && !content.endsWith("\n") ? 1 : 0;
        for (let i = 0; i < content.length; i++) if (content.charCodeAt(i) === 10) lines++;
        item.additions = lines;
        item.deletions = 0;
      } catch {
        item.reason = "limited";
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(added.length, 4) }, worker));
}
