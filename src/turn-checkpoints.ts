// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import type { DatabaseSync as NodeDatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { isUtf8 } from "node:buffer";
import {
  closeSync, existsSync, lstatSync, mkdirSync, openSync, opendirSync, readdirSync, readFile, readFileSync,
  realpathSync, renameSync, rmSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { AdeError } from "./agents/common.js";
import { executable as resolveGitExecutable } from "./git-host.js";
import { safePart } from "./preview.js";

const require = createRequire(import.meta.url);
type DatabaseSyncCtor = new (path: string) => NodeDatabaseSync;
let cachedSqliteCtor: DatabaseSyncCtor | null = null;
function getDatabaseSync(): DatabaseSyncCtor {
  if (!cachedSqliteCtor) {
    const mod = require("node:sqlite") as { DatabaseSync: DatabaseSyncCtor };
    cachedSqliteCtor = mod.DatabaseSync;
  }
  return cachedSqliteCtor;
}

const MAX_FILES = 1000;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_GIT_FILES = 25_000;
const MAX_GIT_FILE_BYTES = 32 * 1024 * 1024;
const MAX_GIT_TOTAL_BYTES = 256 * 1024 * 1024;
const SKIP_DIR = /^(?:\.git|node_modules|\.playwright|(?:preview[-_])?(?:browser|chrome|chromium|edge)[-_](?:temp|profile))$/i;

// Standard non-secret project dotfiles & dotdirs that are safe to include in checkpoints
const SAFE_DOTFILES = new Set([
  ".gitignore", ".gitattributes", ".gitmodules", ".editorconfig",
  ".prettierrc", ".prettierrc.json", ".prettierrc.js", ".prettierrc.cjs", ".prettierrc.yaml", ".prettierrc.yml", ".prettierignore",
  ".eslintrc", ".eslintrc.json", ".eslintrc.js", ".eslintrc.cjs", ".eslintignore",
  ".browserslistrc", ".nvmrc", ".node-version", ".python-version", ".tool-versions",
  ".dockerignore", ".stylelintrc", ".babelrc", ".swcrc", ".npmrc.example",
]);
const SAFE_DOTDIRS = new Set([".github", ".vscode"]);
const SENSITIVE_NAME = /^(?:\.env(?:\..+)?|\.npmrc|\.pypirc|\.netrc|\.ssh|\.aws|id_rsa.*|id_ed25519.*|.*\.(?:pem|key|p12|pfx))$/i;

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

function safeCheckpointName(name: string, isDir: boolean): boolean {
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\") || name.includes("\0")) return false;
  if (SENSITIVE_NAME.test(name)) return false;
  if (safePart(name)) return true;
  if (isDir) return SAFE_DOTDIRS.has(name.toLowerCase());
  return SAFE_DOTFILES.has(name.toLowerCase());
}

export function safeCheckpointPath(relPath: string): boolean {
  const parts = relPath.split("/");
  if (!parts.length) return false;
  for (let i = 0; i < parts.length; i++) {
    const isDir = i < parts.length - 1;
    if (!safeCheckpointName(parts[i], isDir)) return false;
  }
  return true;
}

export type TurnFileEntry = {
  sha256: string;
  content?: string;
  /** Content-addressed raw blob SHA-256 stored in session `blobs.sqlite` (preserves binary + CRLF/LF). */
  blob_sha256?: string;
  /** Legacy Git object SHA from 0.8.2 checkpoints (read-only backward compat). */
  git_blob?: string;
};

export type TurnCheckpoint = {
  version: 1;
  turn_id?: string;
  id: string;
  session_id: string;
  sequence: number;
  workspace_id: string;
  at: string;
  storage?: "inline" | "git_blob_store" | "git_tree";
  git_tree?: string;
  /** Presence only. Git-ignored files are never read or copied into the store. */
  ignored_paths?: string[];
  /** Hash of the complete Git leaf list when identity sampling skips large trees. */
  ignored_leaf_digest?: string;
  ignored_inventory?: "leaf-v1" | "limited-v1";
  complete: boolean;
  skipped_count: number;
  degrade_reason?: string;
  files: Record<string, TurnFileEntry>;
};

export type RewindFileDiff = {
  path: string;
  status: "modified" | "added_since" | "deleted_since";
  target_sha256: string | null;
  current_sha256: string | null;
};

export type RewindBackupRecord = {
  path: string;
  had_file: boolean;
  backup_file?: string;
  prior_sha256?: string;
  /** Exact SHA-256 written by our failed rewind (null if our rewind deleted the file). */
  applied_sha256?: string | null;
};

export type RewindJournal = {
  version: 1;
  op_id: string;
  session_id: string;
  workspace_id: string;
  checkpoint_id: string;
  target_sequence: number;
  /** The session's atomic rename publishes this receipt. Absent in file-only/legacy restores. */
  session_commit?: { key: string; fingerprint: string; revision: number };
  status: "applying" | "rollback_incomplete";
  started_at: string;
  updated_at: string;
  applied_paths: string[];
  /** Write-ahead intent persisted BEFORE mutating disk so mid-write crashes are never missed. */
  in_flight_path?: string;
  in_flight_sha256?: string | null;
  unrecovered_paths: string[];
  backups: RewindBackupRecord[];
  last_error?: string;
};

export type RewindRecoveryConflict = {
  path: string;
  reason: string;
  prior_sha256: string | null;
  applied_sha256: string | null;
  current_sha256: string | null;
};

export type RewindRecoverResult = {
  already_clean?: boolean;
  op_id?: string;
  recovered: string[];
  preserved_untouched: string[];
  manual_conflicts: RewindRecoveryConflict[];
  still_unrecovered: string[];
};

export type RewindFilePreview = {
  matched_checkpoint: {
    id: string;
    sequence: number;
    at: string;
    complete: boolean;
    skipped_count: number;
    file_count: number;
    storage?: "inline" | "git_blob_store" | "git_tree";
    degrade_reason?: string;
  } | null;
  exact_match: boolean;
  checkpoint_complete: boolean;
  recovery_scope: "exact_complete" | "partial_incomplete" | "none";
  degrade_reason?: string;
  file_diffs: RewindFileDiff[];
  manual_edits: string[];
  preview_token: string | null;
  pending_recovery?: {
    op_id: string;
    workspace_id: string;
    status: RewindJournal["status"];
    unrecovered_paths: string[];
    applied_paths: string[];
    disk_changes: Array<{ path: string; manual_edit_detected: boolean }>;
    started_at: string;
    last_error?: string;
  } | null;
};

export type RewindIoHooks = {
  writeAtomic?: (targetPath: string, bytes: Buffer) => void;
  unlinkFile?: (targetPath: string) => void;
  restoreBackup?: (targetPath: string, backup: Buffer | null) => void;
};

export type RestoredFiles = { restored: string[]; removed: string[]; checkpoint_id: string };
type JointRewind = {
  receipt: NonNullable<RewindJournal["session_commit"]>;
  save: (result: RestoredFiles) => void;
};

function defaultWriteAtomic(targetPath: string, bytes: Buffer) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmp = targetPath + ".ade-rewind-" + randomUUID().slice(0, 8);
  try {
    writeFileSync(tmp, bytes, { flag: "wx", flush: true });
    renameSync(tmp, targetPath);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function defaultRestoreBackup(targetPath: string, backup: Buffer | null) {
  if (backup === null) {
    rmSync(targetPath, { force: true });
    return;
  }
  defaultWriteAtomic(targetPath, backup);
}

function ensureRegularFile(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1)) {
    throw new AdeError(500, "检查点对象库路径不是独立的普通文件。");
  }
  return info;
}

function withBlobDb<T>(sessionDir: string, action: (db: NodeDatabaseSync) => T): T {
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  const file = join(sessionDir, "blobs.sqlite");
  for (const suffix of ["-journal", "-wal", "-shm"]) ensureRegularFile(file + suffix);
  if (!ensureRegularFile(file)) closeSync(openSync(file, "wx", 0o600));
  const DatabaseSync = getDatabaseSync();
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    db.exec(`
      CREATE TABLE IF NOT EXISTS blobs (
        sha256 TEXT PRIMARY KEY,
        data BLOB NOT NULL
      ) STRICT;
    `);
    return action(db);
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

function writeBlobsBatch(sessionDir: string, blobs: Map<string, Buffer>) {
  if (!blobs.size) return;
  withBlobDb(sessionDir, (db) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const known = db.prepare("SELECT 1 FROM blobs WHERE sha256=?");
      const ins = db.prepare("INSERT OR IGNORE INTO blobs(sha256, data) VALUES(?, ?)");
      for (const [hash, buf] of blobs) {
        if (!known.get(hash)) ins.run(hash, buf);
      }
      db.exec("COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw err;
    }
  });
}

function readBlobBySha(sessionDir: string, hash: string): Buffer {
  if (!/^[a-f0-9]{64}$/i.test(hash)) throw new AdeError(409, "检查点对象哈希无效。");
  const bytes = withBlobDb(sessionDir, (db) => {
    const row = db.prepare("SELECT data FROM blobs WHERE sha256 = ?").get(hash) as { data?: Uint8Array } | undefined;
    return row?.data ? Buffer.from(row.data) : null;
  });
  if (!bytes) throw new AdeError(409, "检查点对象库缺少所需文件内容，已中止回退。");
  return bytes;
}

function cleanGitEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_|^SSH_ASKPASS$/i.test(key)) delete env[key];
  }
  return {
    ...env,
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "Never",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_LITERAL_PATHSPECS: "1",
    ...(extra ?? {}),
  };
}

function detectGitRepo(root: string): { root: string; commonObjectsDir: string; gitBin: string } | null {
  if (!existsSync(join(root, ".git"))) return null;
  try {
    const gitBin = resolveGitExecutable(root, "git");
    const out = execFileSync(gitBin, ["-c", "core.fsmonitor=false", "rev-parse", "--is-inside-work-tree", "--show-toplevel", "--git-common-dir"], {
      cwd: root, env: cleanGitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true, timeout: 8000,
    }).trim().split(/\r?\n/);
    if (out.length < 3 || out[0].trim() !== "true") return null;
    const top = out[1].trim();
    const commonRaw = out[2].trim();
    if (!top || !commonRaw) return null;
    const realRoot = realpathSync.native(root).toLowerCase();
    const realTop = realpathSync.native(top).toLowerCase();
    if (realRoot !== realTop) return null;
    const commonDir = /^[a-zA-Z]:[\\/]|^\//.test(commonRaw) ? commonRaw : join(root, commonRaw);
    return { root, commonObjectsDir: join(realpathSync.native(commonDir), "objects"), gitBin };
  } catch {
    return null;
  }
}

// Do not globally case-fold: different files really can have spellings which
// differ only by case. Check actual directory entries and let the filesystem
// decide whether a different spelling resolves to the same path.
function diskSpelling(root: string) {
  const listings = new Map<string, Set<string>>();
  return (relative: string) => {
    let current = root;
    try {
      for (const part of relative.split("/")) {
        let names = listings.get(current);
        if (!names) listings.set(current, names = new Set(readdirSync(current)));
        current = join(current, part);
        if (!names.has(part)) return !lstatSync(current, { throwIfNoEntry: false });
      }
      return true;
    } catch { return false; }
  };
}

function presenceKey(path: string) {
  return sha256(path.replace(/\/+$/, ""));
}

// A path alone cannot distinguish a newly created file from one moved out of
// an ignored directory. Record opaque entry identities without reading bytes.
// No file names, inode numbers or ignored content are written to the manifest.
function ignoredIdentity(st: { dev: bigint; ino: bigint; birthtimeNs: bigint; mtimeNs: bigint; ctimeNs: bigint; size: bigint }) {
  return sha256(["ignored", st.dev, st.ino, st.birthtimeNs, st.mtimeNs, st.ctimeNs, st.size].join("\0"));
}

function ignoredInventory(root: string, hidden: string[]) {
  const keys = new Set(hidden.map(presenceKey));
  let limited = false;
  let remaining = 4096;
  function remember(path: string, depth: number) {
    if (remaining-- <= 0 || depth > 32) { limited = true; return; }
    const full = join(root, path);
    const stat = lstatSync(full, { bigint: true });
    keys.add(presenceKey(path));
    if (stat.isDirectory()) {
      // Git reports an entire ignored subtree as one path. Never treat an
      // unchanged directory name as evidence that every child is still there.
      if (SKIP_DIR.test(path.split("/").at(-1)!)) { limited = true; return; }
      const dir = opendirSync(full);
      try {
        for (let item; (item = dir.readSync());) {
          if (remaining <= 0) { limited = true; break; }
          remember(path + "/" + item.name, depth + 1);
        }
      } finally { dir.closeSync(); }
    } else if (stat.ino !== 0n && !stat.isSymbolicLink()) {
      keys.add(ignoredIdentity(stat));
    } else {
      limited = true;
    }
  }
  for (const name of hidden) {
    if (remaining <= 0) { limited = true; break; }
    try { remember(name.replace(/\/+$/, ""), 0); }
    catch { limited = true; }
  }
  return {
    ignored_paths: [...keys].sort(),
    ignored_inventory: limited ? "limited-v1" as const : "leaf-v1" as const,
  };
}
function ignoredAtCapture(keys: Set<string>, path: string) {
  if (!keys.size) return false;
  let prefix = "";
  for (const part of path.split("/")) {
    prefix = prefix ? prefix + "/" + part : part;
    if (keys.has(presenceKey(prefix))) return true;
  }
  return false;
}

/**
 * Reliable Git working-tree scanner (P0-3):
 * - Enumerates ALL Git-tracked files (`git ls-files -z`, including tracked files matching `.gitignore`!)
 *   PLUS untracked non-ignored files (`git ls-files --others --exclude-standard -z`, including `.gitignore`).
 * - Reads raw workspace bytes directly via Node `readFileSync` (100% preserves binary assets & CRLF/LF bytes
 *   regardless of `core.autocrlf`!).
 * - Zero `git add -A` loose-file writes -> immune to Windows `%TEMP%` loose-object `Permission denied` errors!
 * - Filters sensitive files/symlinks BEFORE storing anything in `blobs.sqlite`.
 */
type CaptureFile = { rel: string; full: string; size: number };
function scanGitRawBytes(
  root: string,
  sessionDir: string,
  persistBlobs: boolean,
  boundary = Infinity,
  onLaterStamp?: () => void,
  deferred?: CaptureFile[]
): { files: Record<string, TurnFileEntry>; complete: boolean; skipped: number; degradeReason?: string; ignored_paths?: string[]; ignored_leaf_digest?: string; ignored_inventory?: TurnCheckpoint["ignored_inventory"] } | null {
  const repo = detectGitRepo(root);
  if (!repo) {
    if (!existsSync(join(root, ".git"))) return null;
    // Never fall back to an unfiltered text walk if Git is temporarily unavailable.
    return {files: {}, complete: false, skipped: 1, degradeReason: "无法确认 Git 项目的文件和忽略范围。"};
  }
  try {
    const paths = (...args: string[]) => {
      const output = execFileSync(repo.gitBin, ["-c", "core.fsmonitor=false", "ls-files", "-z", "--exclude-standard", ...args], {
        cwd: repo.root, env: cleanGitEnv(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
        timeout: 15000, maxBuffer: 32 * 1024 * 1024,
      });
      if (!isUtf8(output)) throw new Error("目录中存在无法可靠识别的文件名");
      return output.toString("utf8").split("\0").filter(Boolean);
    };
    const relSet = new Set(paths("--cached", "--others"));
    const hidden = paths("--others", "--ignored", "--directory");
    if (hidden.length > MAX_GIT_FILES) throw new Error("忽略路径数量超出检查点上限");
    const inventory = ignoredInventory(repo.root, hidden);
    // A collapsed node_modules entry alone cannot prove no draft moved out.
    // Ask Git for names only, with the same timeout/buffer bounds. Retain
    // only a digest. A failed scan cannot grant permission to overwrite.
    let ignored_leaf_digest: string | undefined;
    if (inventory.ignored_inventory === "limited-v1") {
      try {
        const leaves = paths("--others", "--ignored").sort();
        // Never emit a trusted leaf digest without per-file identities: above
        // the 4,096 stat budget, leave it undefined so destructive rewind stops.
        // ponytail: 4,096 lstat cap; move to dir-mtime index if giant node_modules need joint rewind
        if (leaves.length <= 4096) {
          const identities: string[] = [];
          let complete = true;
          for (const path of leaves) {
            const st = lstatSync(join(repo.root, ...path.split("/")), { bigint: true });
            if (st.ino === 0n || st.isSymbolicLink()) { complete = false; break; }
            identities.push(ignoredIdentity(st));
          }
          if (complete) ignored_leaf_digest = sha256("id-v1\0" + JSON.stringify([leaves, identities]));
        }
      } catch { /* limited inventory stays untrusted */ }
    }
    const exactSpelling = diskSpelling(repo.root);

    const files: Record<string, TurnFileEntry> = Object.create(null);
    const newBlobs = new Map<string, Buffer>();
    let count = 0;
    let totalBytes = 0;
    let skipped = 0;
    const reasons = new Set<string>();

    for (const rel of relSet) {
      if (rel === ".git" || rel.startsWith(".git/")) continue;
      if (!safeCheckpointPath(rel)) {
        skipped++;
        reasons.add("存在敏感或受限路径（如 .env/密钥/非白名单隐藏路径）");
        continue;
      }
      const full = join(repo.root, ...rel.split("/"));
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (!st) continue; // Tracked file deleted in working tree -> accurately absent from live tree
      if (!exactSpelling(rel)) {
        skipped++;
        reasons.add("项目文件或目录的实际大小写与 Git 清单不一致，请核对名称后重试");
        continue;
      }
      if (st.isSymbolicLink()) {
        skipped++;
        reasons.add("存在符号链接");
        continue;
      }
      if (!st.isFile()) {
        skipped++;
        reasons.add(st.isDirectory() ? `路径「${rel}」已变为目录（存在目录冲突）` : "存在子模块或非普通文件");
        continue;
      }
      if (st.size > MAX_GIT_FILE_BYTES) {
        skipped++;
        reasons.add("存在超过 32 MiB 的单文件");
        continue;
      }
      if (count >= MAX_GIT_FILES || totalBytes + st.size > MAX_GIT_TOTAL_BYTES) {
        skipped++;
        reasons.add("仓库超过检查点容量上限（25,000 文件 / 256 MiB）");
        continue;
      }
      if (st.mtimeMs >= boundary + 1 || st.ctimeMs >= boundary + 1) {
        if (onLaterStamp) onLaterStamp();
        else { skipped++; reasons.add("回合结束后文件已变化"); continue; }
      }
      if (deferred) deferred.push({rel, full, size:st.size});
      else {
        const rawBytes = readFileSync(full);
        const hash = sha256(rawBytes);
        files[rel] = { sha256: hash, blob_sha256: hash };
        if (persistBlobs) newBlobs.set(hash, rawBytes);
      }
      count++;
      totalBytes += st.size;
    }

    if (persistBlobs && newBlobs.size) {
      writeBlobsBatch(sessionDir, newBlobs);
    }

    return {
      files, ...inventory, ignored_leaf_digest,
      complete: skipped === 0,
      skipped,
      ...(reasons.size ? { degradeReason: [...reasons].join("；") } : {}),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message.slice(0, 160) : String(err);
    return {
      files: {},
      complete: false,
      skipped: 1,
      degradeReason: `Git 仓库快照采集失败：${msg}`,
    };
  }
}

function readLegacyGitBlob(root: string, blobSha: string, sessionDir: string): Buffer {
  if (!/^[a-f0-9]{40,64}$/i.test(blobSha)) throw new AdeError(409, "检查点 Git 对象标识无效。");
  const repo = detectGitRepo(root);
  const gitBin = repo?.gitBin ?? resolveGitExecutable(root, "git");
  const objDir = join(sessionDir, "git-objects");
  const env = repo && existsSync(objDir)
    ? cleanGitEnv({ GIT_OBJECT_DIRECTORY: objDir, GIT_ALTERNATE_OBJECT_DIRECTORIES: repo.commonObjectsDir })
    : cleanGitEnv();
  return execFileSync(gitBin, ["-c", "core.fsmonitor=false", "cat-file", "blob", blobSha], {
    cwd: root, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 15000, maxBuffer: 64 * 1024 * 1024,
  });
}

function scanWorkspaceText(root: string, boundary = Infinity, onLaterStamp?: () => void): { files: Record<string, TurnFileEntry>; complete: boolean; skipped: number; degradeReason?: string } {
  const files: Record<string, TurnFileEntry> = Object.create(null);
  if (existsSync(join(root, ".git")))
    return { files, complete: false, skipped: 1, degradeReason: "项目现已启用 Git，无法核对旧快照的文件范围。" };
  let count = 0;
  let totalBytes = 0;
  let skipped = 0;
  const reasons = new Set<string>();
  const walk = (relDir: string, depth: number) => {
    if (depth > 16) { skipped++; reasons.add("目录层级超过 16 层"); return; }
    const cur = relDir ? join(root, relDir) : root;
    if (!existsSync(cur)) return;
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) { skipped++; reasons.add("存在符号链接"); continue; }
      if (entry.name === ".git") continue;
      if (entry.isDirectory() && SKIP_DIR.test(entry.name)) continue;
      if (!safeCheckpointName(entry.name, entry.isDirectory())) {
        skipped++;
        reasons.add("存在敏感或受限隐藏路径");
        continue;
      }
      const rel = relDir ? relDir + "/" + entry.name : entry.name;
      if (entry.isDirectory()) {
        walk(rel, depth + 1);
      } else if (entry.isFile()) {
        const full = join(cur, entry.name);
        const st = lstatSync(full, { throwIfNoEntry: false });
        if (!st || st.nlink !== 1 || st.size > MAX_FILE_BYTES) { skipped++; reasons.add("存在大文件或硬链接"); continue; }
        if (count >= MAX_FILES || totalBytes + st.size > MAX_TOTAL_BYTES) { skipped++; reasons.add("超过非 Git 目录容量上限（1,000 文件 / 16 MiB）"); continue; }
        if (st.mtimeMs >= boundary + 1 || st.ctimeMs >= boundary + 1) {
          if (onLaterStamp) onLaterStamp();
          else { skipped++; reasons.add("回合结束后文件已变化"); continue; }
        }
        const bytes = readFileSync(full);
        if (!isUtf8(bytes)) { skipped++; reasons.add("非 Git 目录包含二进制文件"); continue; }
        const content = bytes.toString("utf8");
        if (content.includes("\0")) { skipped++; reasons.add("非 Git 目录包含二进制文件"); continue; }
        files[rel] = { sha256: sha256(bytes), content };
        count++;
        totalBytes += st.size;
      }
    }
  };
  walk("", 0);
  return {
    files,
    complete: skipped === 0,
    skipped,
    ...(reasons.size ? { degradeReason: [...reasons].join("；") } : {}),
  };
}

function liveFileSha256(targetPath: string): string | null {
  const st = lstatSync(targetPath, { throwIfNoEntry: false });
  if (!st || !st.isFile() || st.isSymbolicLink()) return null;
  return sha256(readFileSync(targetPath));
}

export class TurnCheckpoints {
  private readonly baseDir: string;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.baseDir = join(realpathSync(dataDir), "turn-checkpoints");
    mkdirSync(this.baseDir, { recursive: true, mode: 0o700 });
  }

  private sessionDir(sessionId: string) {
    if (!/^ade_[a-f0-9]{64}$/.test(sessionId)) throw new AdeError(400, "会话编号无效。");
    return join(this.baseDir, sessionId);
  }

  private journalPath(sessionId: string) {
    return join(this.sessionDir(sessionId), "rewind-journal.json");
  }

  private writeJournal(journal: RewindJournal) {
    const file = this.journalPath(journal.session_id);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = file + "." + randomUUID() + ".tmp";
    try {
      writeFileSync(tmp, JSON.stringify(journal), { flag: "wx", mode: 0o600, flush: true });
      renameSync(tmp, file);
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  private sessionCommitted(journal: RewindJournal): boolean {
    const receipt = journal.session_commit;
    if (!receipt) return false;
    // The in-memory record can already be truncated when a save fails. Only the
    // durable receipt can distinguish a failed rename from a lost acknowledgement.
    try {
      const file = join(dirname(this.baseDir), "sessions", journal.session_id + ".json");
      const saved = JSON.parse(readFileSync(file, "utf8"));
      if (saved?.session_id !== journal.session_id || !saved.receipts || !Number.isSafeInteger(saved.revision))
        throw new Error();
      return saved.revision >= receipt.revision && saved.receipts[receipt.key] === receipt.fingerprint;
    } catch {
      throw new AdeError(503, "无法确认回退后的会话是否已保存。备份和日志已保留，请稍后重新核查。");
    }
  }

  private finishCommit(journal: RewindJournal) {
    const dir = this.sessionDir(journal.session_id);
    // This step is restartable. Keep the journal until all stale checkpoints
    // have been pruned so a crash never turns a committed rewind into an undo.
    for (const name of readdirSync(dir)) {
      if (/^\d+\.json$/.test(name) && Number.parseInt(name, 10) > journal.target_sequence)
        rmSync(join(dir, name), { force: true });
    }
    rmSync(join(dir, "rewind-backups", journal.op_id), { recursive: true, force: true });
    rmSync(this.journalPath(journal.session_id), { force: true });
  }

  getPendingRecovery(sessionId: string): RewindJournal | null {
    const file = this.journalPath(sessionId);
    if (!lstatSync(file, { throwIfNoEntry: false })) return null;
    let parsed: RewindJournal;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
      if (parsed?.version !== 1 || parsed.session_id !== sessionId ||
          !/^rw_[a-f0-9]{32}$/.test(parsed.op_id) || !Number.isSafeInteger(parsed.target_sequence) ||
          parsed.target_sequence < 0 || !Array.isArray(parsed.backups) ||
          !Array.isArray(parsed.applied_paths) || !Array.isArray(parsed.unrecovered_paths) ||
          (parsed.session_commit && (!/^[a-f0-9]{64}$/.test(parsed.session_commit.key) ||
            !/^[a-f0-9]{64}$/.test(parsed.session_commit.fingerprint) ||
            !Number.isSafeInteger(parsed.session_commit.revision)))) throw new Error();
    } catch {
      throw new AdeError(409, "回退日志无法读取，已保留备份并暂停更改，请先检查日志。");
    }
    if (this.sessionCommitted(parsed)) {
      this.finishCommit(parsed);
      return null;
    }
    return parsed;
  }

  /**
   * Surgical, non-clobbering abnormal recovery (P0-2):
   * - ONLY restores files in `unrecovered_paths` (or `applied_paths` after hard crash).
   * - NEVER rewrites untouched files or files that already rolled back cleanly!
   * - Checks live disk content BEFORE writing: if the user manually edited even an unrecovered file
   *   after the failure, refuses to silently clobber unless explicitly confirmed (`force` or `keep_manual`).
   * - Idempotent on repeated calls after recovery completes.
   */
  recoverPending(
    sessionId: string,
    root: string,
    opts?: {
      op_id?: string;
      workspace_id?: string;
      force?: boolean;
      keep_manual?: boolean;
      io?: RewindIoHooks;
    }
  ): RewindRecoverResult {
    const journal = this.getPendingRecovery(sessionId);
    if (!journal) {
      return { already_clean: true, recovered: [], preserved_untouched: [], manual_conflicts: [], still_unrecovered: [] };
    }
    if (opts?.op_id && opts.op_id !== journal.op_id) {
      throw new AdeError(409, "恢复操作编号与当前待恢复日志不匹配，请刷新恢复状态后再试。");
    }
    if (opts?.workspace_id && opts.workspace_id !== journal.workspace_id) {
      throw new AdeError(409, "恢复日志所属项目与当前会话项目不一致，已拒绝覆盖。");
    }

    const restoreFn = opts?.io?.restoreBackup ?? defaultRestoreBackup;
    const applyingTargets = [
      ...journal.applied_paths,
      ...(journal.in_flight_path ? [journal.in_flight_path] : []),
    ];
    const targetPaths = new Set<string>(
      journal.status === "rollback_incomplete"
        ? journal.unrecovered_paths
        : applyingTargets
    );

    const recovered: string[] = [];
    const preservedUntouched: string[] = [];
    const manualConflicts: RewindRecoveryConflict[] = [];
    const stillUnrecovered: string[] = [];

    for (const b of [...journal.backups].reverse()) {
      // CRITICAL (P0-2): Never rewrite files that were never applied or already rolled back cleanly!
      if (!targetPaths.has(b.path)) {
        preservedUntouched.push(b.path);
        continue;
      }
      if (!safeCheckpointPath(b.path)) {
        stillUnrecovered.push(b.path);
        continue;
      }
      const targetPath = join(root, ...b.path.split("/"));
      const liveSha = liveFileSha256(targetPath);
      const expectedPrior = b.had_file ? (b.prior_sha256 ?? null) : null;

      // Already matches pre-rewind original -> no disk write needed!
      if (liveSha === expectedPrior) {
        recovered.push(b.path);
        continue;
      }

      // Detect subsequent user manual edit on an unrecovered or mid-crash in-flight file!
      const expectedFailedDisk = b.applied_sha256 !== undefined
        ? b.applied_sha256
        : (journal.in_flight_path === b.path && journal.in_flight_sha256 !== undefined ? journal.in_flight_sha256 : undefined);
      const manuallyEditedAfterFailure = expectedFailedDisk !== undefined && liveSha !== expectedFailedDisk;
      if (manuallyEditedAfterFailure) {
        if (opts?.keep_manual === true) {
          // User explicitly chose to keep their manual edit -> do NOT overwrite!
          preservedUntouched.push(b.path);
          recovered.push(b.path);
          continue;
        }
        if (opts?.force !== true) {
          manualConflicts.push({
            path: b.path,
            reason: "检测到故障后您已手工修改该文件，已保留您的修改；请选择「保留手工修改」或「用备份覆盖」。",
            prior_sha256: expectedPrior,
            applied_sha256: expectedFailedDisk,
            current_sha256: liveSha,
          });
          continue;
        }
      }

      try {
        const bytes = b.had_file && b.backup_file && existsSync(b.backup_file) ? readFileSync(b.backup_file) : null;
        if (b.had_file && (bytes === null || sha256(bytes) !== expectedPrior)) {
          stillUnrecovered.push(b.path);
          continue;
        }
        restoreFn(targetPath, bytes);
        const postSha = liveFileSha256(targetPath);
        if (postSha !== expectedPrior) {
          stillUnrecovered.push(b.path);
          continue;
        }
        recovered.push(b.path);
      } catch {
        stillUnrecovered.push(b.path);
      }
    }

    const remaining = [...new Set([...stillUnrecovered, ...manualConflicts.map(c => c.path)])];
    if (remaining.length === 0) {
      rmSync(this.journalPath(sessionId), { force: true });
      rmSync(join(this.sessionDir(sessionId), "rewind-backups", journal.op_id), { recursive: true, force: true });
    } else {
      journal.status = "rollback_incomplete";
      journal.unrecovered_paths = remaining;
      journal.updated_at = new Date().toISOString();
      this.writeJournal(journal);
    }

    return {
      op_id: journal.op_id,
      recovered,
      preserved_untouched: preservedUntouched,
      manual_conflicts: manualConflicts,
      still_unrecovered: stillUnrecovered,
    };
  }

  // A sequence is only a position on a timeline. A session-only rewind can
  // reuse that position, but it can never reuse the committed turn UUID.
  private bindings(sessionId: string): (sequence: number) => string | undefined {
    this.sessionDir(sessionId);
    const path = join(dirname(this.baseDir), "sessions", sessionId + ".json");
    if (!existsSync(path)) return () => "standalone";
    try {
      const saved = JSON.parse(readFileSync(path, "utf8"));
      if (saved.session_id !== sessionId || !Array.isArray(saved.events)) return () => undefined;
      return sequence => {
        if (sequence === 0) return saved.snapshotTurns?.[0];
        const entry = saved.events[sequence - 1];
        if (entry?.sequence !== sequence) return undefined;
        // Synchronous captures from the storage API can bind a legacy event
        // directly. An old checkpoint without a binding is never trusted.
        return saved.snapshotTurns?.[sequence] ?? "event-" + sha256(JSON.stringify(entry));
      };
    } catch { return () => undefined; }
  }

  capture(sessionId: string, sequence: number, workspaceId: string, root: string, forceIncomplete = false,
      boundary = Infinity, turnId?: string): TurnCheckpoint | null {
    const cp = this.prepare(sessionId, sequence, workspaceId, root, forceIncomplete, boundary, turnId);
    return cp && this.publishCheckpoint(cp);
  }

  // Worker only. Preview and commit still perform independent synchronous
  // scans. An unchanged timestamp is never treated as proof of equal content.
  async prepareBackground(sessionId: string, sequence: number, workspaceId: string, root: string,
      boundary: number, turnId: string, onLaterStamp?: () => void) {
    const files: CaptureFile[] = [];
    const cp = this.prepare(sessionId, sequence, workspaceId, root, false, boundary, turnId, onLaterStamp, false, files);
    if (!cp || cp.storage !== "git_blob_store" || !files.length) return cp;
    const blobs = new Map<string, Buffer>();
    let cursor = 0;
    const readNext = async () => {
      while (cursor < files.length) {
        const {rel, full, size} = files[cursor++];
        const bytes = await new Promise<Buffer>((resolve, reject) => {
          readFile(full, (err, result) => err ? reject(err) : resolve(result));
        });
        if (size !== bytes.length) throw new Error("file size changed");
        const hash = sha256(bytes);
        cp.files[rel] = {sha256:hash, blob_sha256:hash};
        blobs.set(hash, bytes);
      }
    };
    try {
      // Keep the watcher live through the last read, hash and database commit.
      const results = await Promise.allSettled(Array.from({length: Math.min(files.length, 12)}, readNext));
      if (results.some(r => r.status === "rejected")) throw new Error("incomplete scan");
      writeBlobsBatch(this.sessionDir(sessionId), blobs);
    } catch {
      cp.complete = false;
      cp.files = {};
      cp.skipped_count++;
      cp.degrade_reason = "保存快照时文件发生变化或无法读取，已停用本轮文件回退。";
    }
    return cp;
  }

  prepare(sessionId: string, sequence: number, workspaceId: string, root: string, forceIncomplete = false,
      boundary = Infinity, turnId?: string, onLaterStamp?: () => void, persistBlobs = true, deferred?: CaptureFile[]): TurnCheckpoint | null {
    try {
      const dir = this.sessionDir(sessionId);
      mkdirSync(dir, { recursive: true, mode: 0o700 });

      const gitSnap = scanGitRawBytes(root, dir, persistBlobs, boundary, onLaterStamp, deferred);
      let cp: TurnCheckpoint;
      if (gitSnap) {
        cp = {
          version: 1,
          id: "tcp_" + randomUUID().replaceAll("-", ""),
          session_id: sessionId,
          sequence,
          workspace_id: workspaceId,
          at: new Date().toISOString(),
          storage: "git_blob_store",
          complete: !forceIncomplete && gitSnap.complete,
          skipped_count: gitSnap.skipped + (forceIncomplete ? 1 : 0),
          ...(gitSnap.degradeReason ? { degrade_reason: gitSnap.degradeReason } : {}),
          files: gitSnap.files,
          ignored_paths: gitSnap.ignored_paths,
          ignored_leaf_digest: gitSnap.ignored_leaf_digest,
          ignored_inventory: gitSnap.ignored_inventory,
        };
      } else {
        const scanned = scanWorkspaceText(root, boundary, onLaterStamp);
        cp = {
          version: 1,
          id: "tcp_" + randomUUID().replaceAll("-", ""),
          session_id: sessionId,
          sequence,
          workspace_id: workspaceId,
          at: new Date().toISOString(),
          storage: "inline",
          complete: !forceIncomplete && scanned.complete,
          skipped_count: scanned.skipped + (forceIncomplete ? 1 : 0),
          ...(scanned.degradeReason ? { degrade_reason: scanned.degradeReason } : {}),
          files: scanned.files,
        };
      }

      cp.turn_id = turnId ?? this.bindings(sessionId)(sequence);
      return cp;
    } catch { return null; }
  }

  publishCheckpoint(cp: TurnCheckpoint, invalid?: string): TurnCheckpoint | null {
    try {
      const dir = this.sessionDir(cp.session_id);
      if (invalid) {
        cp.complete = false;
        cp.skipped_count++;
        cp.degrade_reason = invalid;
      }
      const file = join(dir, String(cp.sequence) + ".json");
      const tmp = file + "." + randomUUID() + ".tmp";
      try {
        writeFileSync(tmp, JSON.stringify(cp), { flag: "wx", mode: 0o600, flush: true });
        renameSync(tmp, file);
      } finally {
        rmSync(tmp, { force: true });
      }
      return cp;
    } catch {
      return null;
    }
  }

  // Sequence zero is the pre-execution baseline, not a completed turn.
  list(sessionId: string, includeBaseline = false): TurnCheckpoint[] {
    try {
      const dir = this.sessionDir(sessionId);
      if (!existsSync(dir)) return [];
      const out: TurnCheckpoint[] = [];
      for (const name of readdirSync(dir)) {
        if (!/^\d+\.json$/.test(name)) continue;
        try {
          const parsed = JSON.parse(readFileSync(join(dir, name), "utf8")) as TurnCheckpoint;
          if (parsed?.version === 1 && parsed.session_id === sessionId && Number.isSafeInteger(parsed.sequence) &&
              (includeBaseline || parsed.sequence !== 0) && name === String(parsed.sequence) + ".json") {
            out.push(parsed);
          }
        } catch { /* skip corrupt */ }
      }
      return out.sort((a, b) => a.sequence - b.sequence);
    } catch {
      return [];
    }
  }

  previewRewind(sessionId: string, targetSequence: number, workspaceId: string, root: string,
      pending = this.getPendingRecovery(sessionId)): RewindFilePreview {
    const pendingInfo = pending
      ? {
          op_id: pending.op_id,
          workspace_id: pending.workspace_id,
          status: pending.status,
          unrecovered_paths: pending.unrecovered_paths,
          applied_paths: [
            ...pending.applied_paths,
            ...(pending.in_flight_path && !pending.applied_paths.includes(pending.in_flight_path) ? [pending.in_flight_path] : []),
          ],
          disk_changes: (
            pending.status === "rollback_incomplete"
              ? pending.unrecovered_paths
              : [...new Set([...pending.applied_paths, ...(pending.in_flight_path ? [pending.in_flight_path] : [])])]
          ).map(p => {
            const b = pending.backups.find(x => x.path === p);
            const liveSha = safeCheckpointPath(p) ? liveFileSha256(join(root, ...p.split("/"))) : null;
            const expectedWritten = b?.applied_sha256 !== undefined
              ? b.applied_sha256
              : (pending.in_flight_path === p ? pending.in_flight_sha256 : undefined);
            const manual = Boolean(
              b &&
              expectedWritten !== undefined &&
              liveSha !== expectedWritten &&
              liveSha !== (b.had_file ? (b.prior_sha256 ?? null) : null)
            );
            return { path: p, manual_edit_detected: manual };
          }),
          started_at: pending.started_at,
          last_error: pending.last_error,
        }
      : null;

    const binding = this.bindings(sessionId);
    const history = this.list(sessionId, targetSequence === 0).filter(cp => cp.workspace_id === workspaceId);
    const all = history.filter(cp => cp.turn_id && binding(cp.sequence) === cp.turn_id);
    const exact = all.find(cp => cp.sequence === targetSequence) ?? null;
    const latest = all.at(-1) ?? null;
    if (!exact) {
      const stale = history.some(cp => cp.sequence === targetSequence);
      return {
        ...(stale && {degrade_reason: "历史快照不属于当前轮次或缺少轮次标识，不能用于恢复文件。"}),
        matched_checkpoint: null,
        exact_match: false,
        checkpoint_complete: false,
        recovery_scope: stale ? "partial_incomplete" : "none",
        file_diffs: [],
        manual_edits: [],
        preview_token: null,
        pending_recovery: pendingInfo,
      };
    }

    const dir = this.sessionDir(sessionId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const isGitStore = exact.storage === "git_blob_store";
    const gitScan = isGitStore ? scanGitRawBytes(root, dir, false) : null;
    const live = gitScan ?? (isGitStore
      ? { files: {} as Record<string, TurnFileEntry>, complete: false, skipped: 1, degradeReason: "当前目录不再是 Git 仓库" }
      : scanWorkspaceText(root));

    // Legacy snapshots cannot authorize destructive changes to unaccounted files.
    const priorIgnored = Array.isArray(exact.ignored_paths) &&
      exact.ignored_paths.every(key => typeof key === "string" && /^[0-9a-f]{64}$/.test(key))
      ? new Set(exact.ignored_paths) : null;
    const nowIgnored = new Set(gitScan?.ignored_paths);
    const exactSpelling = diskSpelling(root);
    // A changed leaf or identity invalidates both deletes and overwrites.
    // Atomic saves and copy/delete can change the destination's identity.
    const covered = exact.ignored_inventory === "leaf-v1" && gitScan?.ignored_inventory === "leaf-v1" ||
      (exact.ignored_inventory === "limited-v1" && gitScan?.ignored_inventory === "limited-v1" &&
       !!exact.ignored_leaf_digest && exact.ignored_leaf_digest === gitScan.ignored_leaf_digest);
    const limited = !covered;
    const missingIgnored = exact.ignored_paths?.some(key => !nowIgnored.has(key));
    let unsafeRemoval: string | undefined;
    const allPaths = new Set([...Object.keys(exact.files), ...Object.keys(live.files)]);
    const file_diffs: RewindFileDiff[] = [];
    // An incomplete capture must not advertise missing files as deletions.
    for (const p of exact.complete && live.complete ? [...allPaths].sort() : []) {
      const targetEntry = Object.hasOwn(exact.files, p) ? exact.files[p] : undefined;
      const liveEntry = Object.hasOwn(live.files, p) ? live.files[p] : undefined;
      if (targetEntry && !liveEntry) {
        if (!safeCheckpointPath(p) || !exactSpelling(p)) {
          unsafeRemoval = "文件或目录存在大小写差异，无法准确恢复原名称。请先核对文件名。";
          break;
        }
        if (isGitStore && ignoredAtCapture(nowIgnored, p)) {
          unsafeRemoval = "文件现已被 Git 忽略，无法核对工作区内容。为保留原文件，已停用联合回退。";
          break;
        }
        file_diffs.push({ path: p, status: "deleted_since", target_sha256: targetEntry.sha256, current_sha256: null });
      } else if (!targetEntry && liveEntry) {
        if (isGitStore && (missingIgnored || limited)) {
          unsafeRemoval = missingIgnored
            ? "Git 忽略范围内的原文件已移动或消失，无法确认是否应移除当前文件。已保留文件并停用联合回退。"
            : "此快照的 Git 忽略清单未覆盖全部文件，无法确认新增文件的来源。已停用联合回退。";
          break;
        }
        if (isGitStore && (!priorIgnored || ignoredAtCapture(priorIgnored, p))) {
          unsafeRemoval = priorIgnored
            ? "本轮有文件或目录当时被 Git 忽略，无法确认文件是后来新增的。为保留原文件，已停用联合回退。"
            : "旧快照没有记录 Git 忽略范围，无法确认文件是后来新增的。为保留原文件，已停用联合回退。";
          break;
        }
        file_diffs.push({ path: p, status: "added_since", target_sha256: null, current_sha256: liveEntry.sha256 });
      } else if (targetEntry && liveEntry && targetEntry.sha256 !== liveEntry.sha256) {
        if (isGitStore && (!priorIgnored || limited || missingIgnored)) {
          unsafeRemoval = "Git 忽略文件已变化或旧清单不完整，无法确认覆盖是否安全。请保留当前文件，仅回退会话。";
          break;
        }
        file_diffs.push({ path: p, status: "modified", target_sha256: targetEntry.sha256, current_sha256: liveEntry.sha256 });
      }
    }

    const manual_edits: string[] = [];
    if (latest?.complete && live.complete && (latest.storage === exact.storage || (!latest.storage && !exact.storage))) {
      const latestPaths = new Set([...Object.keys(latest.files), ...Object.keys(live.files)]);
      for (const p of [...latestPaths].sort()) {
        if (latest.files[p]?.sha256 !== live.files[p]?.sha256) manual_edits.push(p);
      }
    }

    if (unsafeRemoval) {
      file_diffs.length = 0;
      manual_edits.length = 0;
    }
    const degradeParts = [exact.degrade_reason, live.degradeReason, unsafeRemoval].filter(Boolean);
    const degrade_reason = degradeParts.length ? [...new Set(degradeParts)].join("；") : undefined;
    const checkpoint_complete = !pending && !unsafeRemoval && exact.complete && live.complete;
    const liveDigestInput = Object.keys(live.files).sort().map(p => [p, live.files[p].sha256]);
    const preview_token = checkpoint_complete
      ? sha256(JSON.stringify([sessionId, targetSequence, exact.id, liveDigestInput]))
      : null;

    return {
      matched_checkpoint: {
        id: exact.id,
        sequence: exact.sequence,
        at: exact.at,
        complete: checkpoint_complete,
        skipped_count: exact.skipped_count + live.skipped,
        file_count: Object.keys(exact.files).length,
        storage: exact.storage ?? "inline",
        ...(degrade_reason ? { degrade_reason } : {}),
      },
      exact_match: true,
      checkpoint_complete,
      recovery_scope: checkpoint_complete ? "exact_complete" : "partial_incomplete",
      ...(degrade_reason ? { degrade_reason } : {}),
      file_diffs,
      manual_edits,
      preview_token,
      pending_recovery: pendingInfo,
    };
  }

  /**
   * Two-phase durable transactional file restore with verified rollback & surgical recovery journal.
   */
  restoreToCheckpoint(
    sessionId: string,
    targetSequence: number,
    workspaceId: string,
    root: string,
    previewToken: string,
    io?: RewindIoHooks,
    joint?: JointRewind
  ): RestoredFiles {
    const existingJournal = this.getPendingRecovery(sessionId);
    if (existingJournal) {
      const affected = existingJournal.unrecovered_paths.length
        ? existingJournal.unrecovered_paths.join("、")
        : existingJournal.applied_paths.join("、");
      throw new AdeError(409, `检测到未完成的文件回退恢复日志（受影响文件：${affected || "未知"}），请先核查或恢复后再继续操作。`);
    }

    const livePreview = this.previewRewind(sessionId, targetSequence, workspaceId, root);
    if (!livePreview.exact_match || !livePreview.matched_checkpoint || !livePreview.checkpoint_complete) {
      const detail = livePreview.degrade_reason ? `（原因：${livePreview.degrade_reason}）` : "";
      throw new AdeError(409, `历史文件检查点缺失或不完整${detail}，无法安全同步恢复项目文件。请改用「仅回退会话」或「会话分叉」。`);
    }
    if (!previewToken || livePreview.preview_token !== previewToken) {
      throw new AdeError(409, "预览后检测到项目文件已被外部修改，已中止覆盖。请重新预览并核对文件差异后再确认。");
    }

    const cp = this.list(sessionId, targetSequence === 0).find(c => c.id === livePreview.matched_checkpoint!.id);
    if (!cp) throw new AdeError(404, "未找到匹配的轮次检查点。");

    const sessDir = this.sessionDir(sessionId);

    // External editors can run during the scan, backup fsyncs and individual
    // writes. Revalidate the path and content at each mutation boundary.
    const readCurrent = (path: string) => {
      const parts = path.split("/");
      let cur = root;
      for (let i = 0; i < parts.length; i++) {
        const parent = lstatSync(cur, { throwIfNoEntry: false });
        if (parent && (!parent.isDirectory() || parent.isSymbolicLink()))
          throw new AdeError(409, `路径「${path}」的父目录已变化，已中止回退。`);
        cur = join(cur, parts[i]);
      }
      const st = lstatSync(cur, { throwIfNoEntry: false });
      if (!st) return null;
      if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_GIT_FILE_BYTES)
        throw new AdeError(409, `路径「${path}」已变化，已中止回退。`);
      return readFileSync(cur);
    };
    const digest = (bytes: Buffer | null) => bytes === null ? null : sha256(bytes);
    const verify = (path: string, expected: string | null) => {
      if (digest(readCurrent(path)) !== expected)
        throw new AdeError(409, `文件「${path}」在回退期间被外部修改，已中止覆盖。请重新预览。`);
    };

    // Phase 1: load and verify both versions before touching any project file.
    const plannedOps: Array<{
      diff: RewindFileDiff;
      targetPath: string;
      targetBytes?: Buffer;
      targetSha256?: string;
      priorBytes: Buffer | null;
      priorSha256?: string;
    }> = [];

    const exactSpelling = diskSpelling(root);
    for (const diff of livePreview.file_diffs) {
      if (!safeCheckpointPath(diff.path) || !exactSpelling(diff.path)) {
        throw new AdeError(409, `路径「${diff.path}」不符合安全规则，已中止回退，项目文件未变动。`);
      }
      const targetPath = join(root, ...diff.path.split("/"));
      const priorBytes = readCurrent(diff.path);
      const priorSha256 = digest(priorBytes) ?? undefined;
      if ((priorSha256 ?? null) !== diff.current_sha256)
        throw new AdeError(409, `文件「${diff.path}」在预检期间被外部修改，已中止覆盖。请重新预览。`);
      if (diff.status === "modified" || diff.status === "deleted_since") {
        const entry = cp.files[diff.path];
        if (!entry) throw new AdeError(409, `检查点缺少「${diff.path}」的内容，已中止回退。`);
        let targetBytes: Buffer;
        if (entry.blob_sha256) {
          targetBytes = readBlobBySha(sessDir, entry.blob_sha256);
        } else if (entry.git_blob) {
          targetBytes = readLegacyGitBlob(root, entry.git_blob, sessDir);
        } else if (typeof entry.content === "string") {
          targetBytes = Buffer.from(entry.content, "utf8");
        } else {
          throw new AdeError(409, `检查点缺少「${diff.path}」的可恢复数据，已中止回退。`);
        }
        const targetSha256 = sha256(targetBytes);
        if (targetSha256 !== diff.target_sha256)
          throw new AdeError(409, `检查点文件「${diff.path}」内容校验失败，已中止回退。`);
        plannedOps.push({ diff, targetPath, targetBytes, targetSha256, priorBytes, priorSha256 });
      } else {
        plannedOps.push({ diff, targetPath, priorBytes, priorSha256 });
      }
    }

    // Persist durable recovery journal + backup files BEFORE mutating workspace files
    const opId = "rw_" + randomUUID().replaceAll("-", "");
    const backupDir = join(sessDir, "rewind-backups", opId);
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const orderedOps = [
      ...plannedOps.filter(o => o.diff.status === "added_since"),
      ...plannedOps.filter(o => o.diff.status !== "added_since"),
    ];
    const backupsByPath = new Map<string, RewindBackupRecord>();
    const journal: RewindJournal = {
      version: 1,
      op_id: opId,
      session_id: sessionId,
      workspace_id: workspaceId,
      checkpoint_id: cp.id,
      target_sequence: targetSequence,
      ...(joint && { session_commit: joint.receipt }),
      status: "applying",
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      applied_paths: [],
      unrecovered_paths: [],
      backups: orderedOps.map((op, idx) => {
        let rec: RewindBackupRecord;
        if (op.priorBytes === null) {
          rec = { path: op.diff.path, had_file: false };
        } else {
          const bf = join(backupDir, `${idx}.bak`);
          writeFileSync(bf, op.priorBytes, { mode: 0o600, flush: true });
          rec = { path: op.diff.path, had_file: true, backup_file: bf, prior_sha256: op.priorSha256 };
        }
        backupsByPath.set(op.diff.path, rec);
        return rec;
      }),
    };
    this.writeJournal(journal);

    // Phase 2: Write-ahead journaled execution (intent persisted BEFORE each disk mutation) & verified rollback
    const restored: string[] = [];
    const removed: string[] = [];
    const appliedOps: typeof plannedOps = [];
    const replace = (op: typeof plannedOps[number], undo: boolean) => {
      const bytes = undo ? op.priorBytes : op.targetBytes ?? null;
      const check = () => verify(op.diff.path, undo ? op.targetSha256 ?? null : op.diff.current_sha256);
      check();
      // A write can fail after a successful rename. Rollback verifies both
      // known versions of the attempted path before acting.
      if (!undo) appliedOps.push(op);
      if (undo && io?.restoreBackup) return io.restoreBackup(op.targetPath, bytes);
      if (bytes === null) return (undo ? unlinkSync : io?.unlinkFile ?? unlinkSync)(op.targetPath);
      if (!undo && io?.writeAtomic) return io.writeAtomic(op.targetPath, bytes);
      // Flush the potentially large payload before checking for intervening
      // edits one last time, immediately before the atomic replacement.
      mkdirSync(dirname(op.targetPath), { recursive: true });
      const tmp = op.targetPath + ".ade-rewind-" + randomUUID();
      try {
        writeFileSync(tmp, bytes, { flag: "wx", flush: true });
        check();
        renameSync(tmp, op.targetPath);
      } finally {
        rmSync(tmp, { force: true });
      }
    };

    try {
      for (const op of orderedOps) {
        const path = op.diff.path;
        journal.in_flight_path = path;
        journal.in_flight_sha256 = op.targetSha256 ?? null;
        journal.updated_at = new Date().toISOString();
        this.writeJournal(journal);
        replace(op, false);
        journal.applied_paths.push(path);
        backupsByPath.get(path)!.applied_sha256 = journal.in_flight_sha256;
        journal.in_flight_path = undefined;
        journal.in_flight_sha256 = undefined;
        journal.updated_at = new Date().toISOString();
        this.writeJournal(journal);
        (op.diff.status === "added_since" ? removed : restored).push(path);
      }
      for (const op of appliedOps) verify(op.diff.path, op.targetSha256 ?? null);
    } catch (err) {
      const unrecovered: string[] = [];
      for (let i = appliedOps.length - 1; i >= 0; i--) {
        const op = appliedOps[i];
        try {
          if (digest(readCurrent(op.diff.path)) === op.diff.current_sha256) continue;
          // Undo only our own bytes. A later editor's version stays on disk
          // and the durable journal lets the user resolve that conflict.
          replace(op, true);
          verify(op.diff.path, op.diff.current_sha256);
        } catch {
          unrecovered.push(op.diff.path);
        }
      }

      if (unrecovered.length > 0) {
        journal.status = "rollback_incomplete";
        journal.unrecovered_paths = [...new Set(unrecovered)];
        journal.updated_at = new Date().toISOString();
        journal.last_error = err instanceof Error ? err.message : String(err);
        this.writeJournal(journal);
        throw new AdeError(
          500,
          `联合文件回退写入失败，且撤销回滚未完整完成，磁盘可能存在部分改动。未恢复文件：${journal.unrecovered_paths.join("、")}。恢复日志与备份已持久化，重启后可继续核查恢复。`
        );
      }

      rmSync(this.journalPath(sessionId), { force: true });
      rmSync(backupDir, { recursive: true, force: true });
      if (err instanceof AdeError) throw err;
      throw new AdeError(409, "联合文件回退过程中发生写入异常，已核验并完整回滚全部已改动文件。");
    }

    const result = { restored, removed, checkpoint_id: cp.id };
    if (joint) {
      // All file intents are durable and backed up. Keep them until the history
      // and its idempotency receipt have both reached the session file.
      try { joint.save(result); } catch { /* Reconcile via the durable receipt below. */ }
      if (!this.sessionCommitted(journal)) {
        const undo = this.recoverPending(sessionId, root, { op_id: opId, workspace_id: workspaceId, io });
        if (undo.manual_conflicts.length || undo.still_unrecovered.length)
          throw new AdeError(500, "会话未保存，部分文件待核查，已保留备份。请在回退预览中执行异常恢复。");
        throw new AdeError(500, "会话保存失败，已撤销本次文件回退，原会话和检查点均已保留。");
      }
    }
    this.finishCommit(journal);
    return result;
  }
}
