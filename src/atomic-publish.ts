// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import {
  chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmdirSync, unlinkSync, writeFileSync, type BigIntStats,
} from "node:fs";
import { isAbsolute, join, relative } from "node:path";

export type AtomicFile = { bytes?: Buffer; mode: number; stamp: string; size: number };
export type AtomicPatch = Map<string, (AtomicFile & { bytes: Buffer }) | undefined>;

export const MAX_ATOMIC_FILES = 50_000;
export const ATOMIC_CONFLICT_MESSAGE = "并行任务的改动冲突、目录已变化或无法安全合并。请核对项目后再分开执行。";

export function checkAtomic(value: unknown): asserts value {
  if (!value) throw new Error(ATOMIC_CONFLICT_MESSAGE);
}

export const statAtomic = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
// Node on Windows can report dev=0 for lstat, but the actual volume ID for fstat.
export const identityAtomic = (s: BigIntStats) => [process.platform === "win32" ? 0n : s.dev, s.ino, s.birthtimeNs].join("/");
export const stampAtomic = (s: BigIntStats) => [identityAtomic(s), s.mtimeNs, s.ctimeNs, s.mode, s.size].join("/");

export function directoryIdentity(path: string) {
  const info = statAtomic(path);
  checkAtomic(info && info.isDirectory() && !info.isSymbolicLink() && !relative(path, realpathSync.native(path)));
  return identityAtomic(info);
}

// Treat names from Git and workers alike. Reject aliases before projecting
// a batch onto a possibly case-insensitive filesystem.
export function validateAtomicNames(raw: string) {
  if (!raw) return [];
  checkAtomic(raw.endsWith("\0"));
  const paths = raw.slice(0, -1).split("\0");
  checkAtomic(paths.length <= MAX_ATOMIC_FILES);
  const seen = new Set<string>();
  for (const path of paths) {
    const key = path.normalize().toLowerCase();
    checkAtomic(path.length <= 1024 && !seen.has(key));
    seen.add(key);
    for (const part of path.split("/")) {
      checkAtomic(part && !/[.\s]$|[\x00-\x1f\x7f<>:"\\|?*]|~\d+(?:\.|$)/.test(part) &&
        !/^(?:\.git|con|prn|aux|nul|clock\$|conin\$|conout\$|(?:com|lpt)[0-9¹²³])(?: *\.|$)/i.test(part));
    }
  }
  return paths;
}

export function ensureAtomicParents(root: string, name: string, create?: string[]) {
  let path = root;
  for (const part of name.split("/").slice(0, -1)) {
    path = join(path, part);
    const info = statAtomic(path);
    if (info) checkAtomic(info.isDirectory() && !info.isSymbolicLink());
    else if (!create) return false;
    else {
      mkdirSync(path);
      create.push(path);
    }
  }
  return true;
}

export function verifiedFileInfo(root: string, name: string) {
  if (!ensureAtomicParents(root, name)) return;
  const path = join(root, name);
  const info = statAtomic(path);
  if (!info) return;
  checkAtomic(info.isFile() && info.nlink === 1n && info.size <= 32n * 1024n * 1024n &&
    !(info.mode & 0o7000n) && !relative(path, realpathSync.native(path)));
  return info;
}

export function ensureVerifiedDir(root: string, relDir: string, cache: Set<string>): boolean {
  if (cache.has(relDir)) return true;
  if (!relDir) {
    directoryIdentity(root);
    cache.add("");
    return true;
  }
  const parts = relDir.split("/");
  let cur = root;
  let prefix = "";
  for (const part of parts) {
    prefix = prefix ? prefix + "/" + part : part;
    cur = join(cur, part);
    if (cache.has(prefix)) continue;
    const info = statAtomic(cur);
    if (!info) return false;
    checkAtomic(info.isDirectory() && !info.isSymbolicLink() && !relative(cur, realpathSync.native(cur)));
    cache.add(prefix);
  }
  return true;
}

export function verifiedFileInfoFast(root: string, name: string, dirCache: Set<string>) {
  const slash = name.lastIndexOf("/");
  const relDir = slash >= 0 ? name.slice(0, slash) : "";
  if (!ensureVerifiedDir(root, relDir, dirCache)) return;
  const path = join(root, name);
  const info = statAtomic(path);
  if (!info) return;
  checkAtomic(info.isFile() && !info.isSymbolicLink() && info.nlink === 1n &&
    info.size <= 32n * 1024n * 1024n && !(info.mode & 0o7000n));
  return info;
}

// Commit only after every writer has exited. Keep the original file itself
// until the batch succeeds. Exclusive links cannot overwrite a concurrent
// creation, and no host callback runs between validation and publication.
export function atomicPublish(
  root: string,
  base: Map<string, AtomicFile>,
  changes: AtomicPatch,
  rootId: string,
  commit?: () => void
) {
  checkAtomic(directoryIdentity(root) === rootId);
  if (!changes.size) { commit?.(); return; }
  const all = [...base.keys(), ...[...changes.keys()].filter(name => !base.has(name))];
  validateAtomicNames(all.join("\0") + "\0");
  const rootDirs = new Set<string>();
  for (const [name, before] of base) {
    const current = changes.has(name) ? verifiedFileInfo(root, name) : verifiedFileInfoFast(root, name, rootDirs);
    checkAtomic(current && stampAtomic(current) === before.stamp);
    if (changes.has(name)) checkAtomic(before.mode & 0o222);
  }
  for (const name of changes.keys()) if (!base.has(name)) checkAtomic(!verifiedFileInfo(root, name));
  const stage = mkdtempSync(join(root, ".ade-merge-"));
  const stageId = directoryIdentity(stage);
  const undo: Array<() => void> = [];
  const created: string[] = [], scratch: string[] = [];
  let preserve = false;
  const verify = () => checkAtomic(directoryIdentity(root) === rootId && directoryIdentity(stage) === stageId);
  try {
    // A filesystem without hard links could neither publish nor roll back.
    // Detect this before the first original is moved (including delete-only batches).
    const probe = join(stage, "probe"), alias = join(stage, "alias");
    writeFileSync(probe, "", { flag: "wx", mode: 0o600 });
    scratch.push(probe);
    linkSync(probe, alias);
    scratch.push(alias);
    let index = 0;
    for (const [name, after] of changes) {
      verify();
      ensureAtomicParents(root, name, created);
      const path = join(root, name), before = base.get(name);
      const next = join(stage, "new-" + index), backup = join(stage, "old-" + index++);
      if (after) {
        writeFileSync(next, after.bytes, { flag: "wx", mode: 0o600, flush: true });
        scratch.push(next);
        chmodSync(next, after.mode);
      }
      if (before) {
        const current = verifiedFileInfo(root, name);
        checkAtomic(current && stampAtomic(current) === before.stamp);
        renameSync(path, backup);
        scratch.push(backup);
        undo.push(() => { checkAtomic(ensureAtomicParents(root, name)); linkSync(backup, path); });
        const moved = statAtomic(backup);
        checkAtomic(moved?.isFile() && identityAtomic(moved) === identityAtomic(current) && before.bytes && readFileSync(backup).equals(before.bytes));
      }
      if (after) {
        linkSync(next, path);
        undo.push(() => {
          checkAtomic(ensureAtomicParents(root, name));
          const actual = statAtomic(path), staged = statAtomic(next);
          checkAtomic(actual && staged && identityAtomic(actual) === identityAtomic(staged) && readFileSync(path).equals(after.bytes));
          unlinkSync(path);
        });
      }
    }
    commit?.();
  } catch (error) {
    for (const restore of undo.reverse()) {
      try { verify(); restore(); } catch { preserve = true; }
    }
    for (const path of created.reverse()) {
      try { verify(); rmdirSync(path); } catch { /* never remove a non-empty directory */ }
    }
    if (preserve) {
      try {
        verify();
        writeFileSync(join(stage, "recovery.json"),
          JSON.stringify([...changes.keys()].map((path, i) => ({ path, backup: base.has(path) ? "old-" + i : null })), null, 2),
          { flag: "wx", mode: 0o600 });
      } catch { /* report the backup location even if the disk is full */ }
      throw new Error("有文件在写入时被外部修改，未能完整回滚。请核对备份目录 " + stage, { cause: error });
    }
    throw error;
  } finally {
    // When an external write prevents rollback, leave backups for recovery.
    if (!preserve) {
      // Cleanup cannot reverse a completed session commit, or mask its error.
      try {
        verify();
        for (const path of scratch) unlinkSync(path);
        rmdirSync(stage);
      } catch { /* retain any remaining backup files */ }
    }
  }
}

/** Apply a validated selection and its session update as one rollback unit. */
export function publishSelection(
  root: string,
  items: Map<string, { before?: Buffer; after?: Buffer; mode?: number }>,
  commit: () => void
) {
  const rootId = directoryIdentity(root);
  const base = new Map<string, AtomicFile>(), changes: AtomicPatch = new Map();
  const paths = [...items.keys()];
  checkAtomic(isAbsolute(root) && paths.every(path => !path.includes("\0")));
  if (paths.length) validateAtomicNames(paths.join("\0") + "\0");
  for (const [name, { before, after, mode }] of items) {
    const info = verifiedFileInfo(root, name);
    if (before !== undefined) {
      checkAtomic(info && info.size === BigInt(before.length) && readFileSync(join(root, name)).equals(before));
      base.set(name, { bytes: before, mode: Number(info.mode & 0o777n), size: before.length, stamp: stampAtomic(info) });
    } else checkAtomic(!info);
    const nextMode = mode ?? base.get(name)?.mode ?? 0o644;
    checkAtomic(Number.isInteger(nextMode) && nextMode >= 0 && nextMode <= 0o777);
    changes.set(name, after === undefined ? undefined : {
      bytes: after, mode: nextMode, size: after.length, stamp: "",
    });
  }
  atomicPublish(root, base, changes, rootId, commit);
}
