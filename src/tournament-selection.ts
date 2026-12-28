// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { AdeError } from "./agents/index.js";
import { publishSelection } from "./atomic-publish.js";
import { safePart } from "./preview.js";

export const selectionLimit = 96 * 1024 * 1024;
export const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
type Content = { bytes: Buffer; mode: number };
type Entry = { path: string; base: string | null; target: string | null; mode?: number };
type Backup = { session: string; workspace: string; winner: string; nonce: string; entries: Entry[] };
type Candidate = { node: string; entries: (Entry & { dir: string; source: string })[] };
export type Selection = {
  session_id: string; workspace_id: string; project_root: string;
  previous?: string; receipt?: string; force?: boolean; preview_token?: string;
};

function requireValid(value: unknown): asserts value {
  if (!value) throw new AdeError(409, "候选快照或撤销记录不完整，已停止写入。请重新运行竞速。");
}
function checkRoot(root: string) {
  const st = lstatSync(root, { throwIfNoEntry: false });
  if (!st?.isDirectory() || st.isSymbolicLink() || relative(root, realpathSync.native(root)))
    throw new AdeError(403, "项目或快照目录不可用，已停止写入。");
}
function read(root: string, name: string): Content | undefined {
  const parts = name.split("/");
  if (!parts.every(safePart)) throw new AdeError(403, "候选改动包含受限路径，已停止写入。");
  let path = root;
  for (const part of parts.slice(0, -1)) {
    path = join(path, part);
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st) return;
    if (!st.isDirectory() || st.isSymbolicLink()) throw new AdeError(403, "候选文件的上级目录不安全。");
  }
  path = join(root, name);
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isFile() || st.nlink !== 1 || st.size > 32 * 1024 * 1024 || relative(path, realpathSync.native(path)))
    throw new AdeError(409, "目标文件类型或大小不支持安全写入。");
  return { bytes: readFileSync(path), mode: st.mode & 0o777 };
}
const hash = (file?: Content) => file ? digest(file.bytes) : null;

// The session stores only the digest. The local receipt retains the exact bytes
// from before the first selection, including explicitly overwritten local edits.
export function planSelection(store: string, input: Selection, candidate?: Candidate) {
  checkRoot(input.project_root);
  checkRoot(store);
  for (const dir of new Set(candidate?.entries.map(e => e.dir))) checkRoot(dir);
  const old = new Map<string, { entry: Entry; original?: Content }>();
  let previousDir: string | undefined;
  if (input.previous) {
    requireValid(input.receipt && /^[a-f0-9]{64}$/.test(input.receipt));
    previousDir = join(store, "selection-" + input.receipt);
    checkRoot(previousDir);
    const raw = read(previousDir, "receipt.json");
    requireValid(raw && digest(raw.bytes) === input.receipt);
    const receipt: Backup = JSON.parse(raw.bytes.toString());
    requireValid(receipt.session === input.session_id && receipt.workspace === input.workspace_id && receipt.winner === input.previous);
    for (const [index, entry] of receipt.entries.entries()) {
      const original = entry.base === null ? undefined : read(previousDir, String(index));
      requireValid(hash(original) === entry.base);
      if (original) original.mode = entry.mode!;
      old.set(entry.path, { entry, original });
    }
  } else requireValid(candidate);
  const next = new Map(candidate?.entries.map(entry => [entry.path, entry]));
  const changes = new Map<string, { before?: Buffer; after?: Buffer; mode?: number }>();
  const backup: Content[] = [];
  const entries: Entry[] = [];
  const conflicts: string[] = [], restored: string[] = [], added: string[] = [], modified: string[] = [], deleted: string[] = [];
  let total = 0, targetBytes = 0;
  const contributions = new Map<string, number>();
  let matchesSelection = old.size > 0;
  const fingerprint = createHash("sha256").update(JSON.stringify([input.session_id, input.receipt, candidate?.node]));
  for (const path of new Set([...old.keys(), ...next.keys()])) {
    const prior = old.get(path), entry = next.get(path);
    const current = read(input.project_root, path);
    const currentHash = hash(current);
    if (prior && currentHash !== prior.entry.target) matchesSelection = false;
    const original = prior ? prior.original : current;
    let target: Content | undefined;
    if (entry) {
      contributions.set(entry.source, (contributions.get(entry.source) ?? 0) + 1);
      fingerprint.update(JSON.stringify([entry.source, entry.base]));
      if (entry.target !== null) {
        target = read(entry.dir, path);
        requireValid(target && hash(target) === entry.target);
        targetBytes += target.bytes.length;
        if (targetBytes > selectionLimit) throw new AdeError(413, "所选补丁超过 96 MiB，请减少合并文件。");
        target.mode = entry.mode ?? original?.mode ?? 0o600;
      }
      if (original) {
        backup[entries.length] = original;
        total += original.bytes.length;
      }
      entries.push({ path, base: hash(original), target: entry.target, mode: original?.mode });
    } else {
      restored.push(path);
      target = original;
    }
    total += current?.bytes.length ?? 0;
    if (total > 3 * selectionLimit) throw new AdeError(413, "采纳所需备份超出容量，请拆分任务后重试。");
    const targetHash = hash(target);
    const expected = prior ? prior.entry.target : entry!.base;
    fingerprint.update(JSON.stringify([path, currentHash, current?.mode, targetHash, target?.mode]));
    if (currentHash === targetHash && current?.mode === target?.mode) continue;
    if (currentHash !== expected && currentHash !== targetHash) conflicts.push(path);
    (target ? current ? modified : added : deleted).push(path);
    changes.set(path, { before: current?.bytes, after: target?.bytes, mode: target?.mode });
  }
  const preview_token = fingerprint.digest("hex");
  const preview = { added, modified, deleted, restored, conflicts, preview_token };
  return {
    preview, matchesSelection, contributions: Object.fromEntries(contributions),
    commit(save: (receipt?: string) => void) {
      if (input.preview_token !== undefined && input.preview_token !== preview_token)
        throw new AdeError(409, "预览后项目已变化，请重新预览。");
      if (conflicts.length && (!input.force || !candidate))
        throw new AdeError(409, "主工作区文件已发生变化，请核对后再试：" + conflicts.slice(0, 3).join("、"));
      let receipt: string | undefined, created: string | undefined;
      try {
        if (candidate) {
          const raw = JSON.stringify({ session: input.session_id, workspace: input.workspace_id,
            winner: candidate.node, nonce: randomUUID(), entries } satisfies Backup);
          receipt = digest(raw);
          const folder = join(store, "selection-" + receipt);
          mkdirSync(folder, { mode: 0o700 });
          created = folder;
          backup.forEach((file, i) => writeFileSync(join(folder, String(i)), file.bytes, { flag: "wx", mode: 0o600, flush: true }));
          writeFileSync(join(folder, "receipt.json"), raw, { flag: "wx", mode: 0o600, flush: true });
        }
        publishSelection(input.project_root, changes, () => save(receipt));
      } catch (error) {
        if (created) discard(created);
        throw error;
      }
      if (previousDir) discard(previousDir);
      return { applied_files: [...added, ...modified], deleted_files: deleted };
    },
  };
}

function discard(path: string) {
  try { rmSync(path, { recursive: true, force: true }); } catch { /* Stale backups must not invalidate a saved selection. */ }
}
