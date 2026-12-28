// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import {
  constants, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync, type BigIntStats,
} from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, open, opendir, rm, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  atomicPublish as publish,
  ATOMIC_CONFLICT_MESSAGE as conflict,
  checkAtomic as check,
  directoryIdentity as directory,
  ensureAtomicParents as parents,
  ensureVerifiedDir,
  identityAtomic as identity,
  MAX_ATOMIC_FILES as maxFiles,
  publishSelection,
  stampAtomic as stamp,
  statAtomic as stat,
  validateAtomicNames as names,
  verifiedFileInfo as fileInfo,
  verifiedFileInfoFast as fileInfoFast,
  type AtomicFile as File,
  type AtomicPatch as Patch,
} from "../atomic-publish.js";
import { freezeSuite, profileName, testInput, testScript, type Suite } from "../tournament-suite.js";
import { gitContext } from "../project.js";
import { checkText, fileType, safePart } from "../preview.js";
import { conflictRecord, mergeTextVersions, nodeChanges, type NodeChanges } from "./node-changes.js";
import { isUtf8 } from "node:buffer";

export { publishSelection };
const maxBytes = 512 * 1024 * 1024, lazyThresholdFiles = 2_000, lazyThresholdBytes = 32 * 1024 * 1024;

export type IsolationStage = "prepare" | "run" | "collect" | "cleanup" | "publish";

export class IsolationFailure extends Error {
  constructor(
    message: string,
    readonly stage: IsolationStage,
    readonly operation: string,
    readonly safeDetail: string,
    readonly code?: string,
    readonly nodeIndex?: number
  ) {
    super(message);
    this.name = "IsolationFailure";
  }
}

function sanitizeErrorDetail(err: unknown): { code?: string; detail: string } {
  const code = err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
    ? String((err as { code: string }).code)
    : undefined;
  const raw = err instanceof Error ? err.message : String(err ?? "");
  const detail = raw
    .replace(/[A-Za-z]:\\[^\s"'`]+/g, "<path>")
    .replace(/\/(?:Users|home|tmp|var|private)\/[^\s"'`]+/g, "<path>")
    .replace(/Bearer\s+\S+/gi, "Bearer <redacted>")
    .slice(0, 240);
  return { code, detail };
}

export class MergeConflict extends Error {
  readonly #reports:NodeChanges[];
  constructor(readonly affected:number[],readonly count:number,reports:NodeChanges[]=[],readonly local=false) {
    super(conflict);
    this.#reports=reports;
  }
  receipt(index:number,titles:string[],workspaceId:string) {
    const report=this.#reports[index];
    // With no safe, complete candidates preserve the old conflict-only path.
    if (!report || !this.#reports.some(r=>r.conflicts?.length)) return;
    for (const file of report.conflicts ?? []) for (const peer of file.peers)
      peer.title=titles[peer.index].slice(0,80);
    return {...report,workspaceId};
  }
  describe(nodes:{title:string}[]) {
    const group=this.affected.map(i=>"「"+nodes[i].title.slice(0,48)+"」").join("、");
    return group+" 在 "+this.count+" 个文件上产生冲突，整批未写入。"+
      (this.local ? "检测到原项目已有改动，请先核对节点变更。" : "请核对节点变更，重试时将逐项执行。");
  }
}

// Bound open handles on large projects. Drain the batch on error before any
// disposable folder is removed, including during cancellation.
async function each<T>(items: T[], action: (item: T) => Promise<void>, concurrency = 48) {
  for (let offset = 0; offset < items.length; offset += concurrency) {
    const batch = await Promise.allSettled(items.slice(offset, offset + concurrency).map(action));
    check(batch.every(entry => entry.status === "fulfilled"));
  }
}

async function read(root: string, name: string, info: BigIntStats): Promise<File & { bytes: Buffer }> {
  const file = await open(join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const expected = stamp(info);
    check(stamp(await file.stat({ bigint: true })) === expected);
    const bytes = await file.readFile();
    check(stamp(await file.stat({ bigint: true })) === expected);
    return { bytes, stamp: expected, mode: Number(info.mode & 0o777n), size: bytes.length };
  } finally {
    await file.close();
  }
}

async function ensureBytes(root: string, name: string, entry: File): Promise<Buffer> {
  if (entry.bytes) return entry.bytes;
  const info = fileInfo(root, name);
  check(info && stamp(info) === entry.stamp);
  const loaded = await read(root, name, info);
  check(loaded.stamp === entry.stamp);
  entry.bytes = loaded.bytes;
  return loaded.bytes;
}

// A live dispatch may consume its own prior published files. This proof is
// stored privately under <store>/team-proofs/ across active review restarts,
// never sent by clients.
export type Proof = { stamp:string; hash:string; protected?:true; deleted?:true };
export type SerialFileProof = { stamp: string; hash: string; protected?: true; deleted?: true };
export type ProofCandidateFile = {
  path: string;
  source: "prior_node" | "working_tree" | "both";
  status: string;
  node_ids?: string[];
};
export type IsolationMetrics = {
  prepare_ms: number;
  run_ms: number;
  collect_ms: number;
  publish_ms: number;
  files: number;
  bytes: number;
  mode: "eager" | "lazy";
  scoped_subdir?: boolean;
  reused_workers?: number;
};

export type IsolationPrepareProgress = {
  phase: "scanning" | "materializing" | "syncing_pool" | "ready";
  filesTotal: number;
  filesDone: number;
  workers: number;
  reusedWorkers: number;
  elapsedMs: number;
};

type PooledWorkspaceSlot = {
  rootId: string;
  kind: "git" | "plain";
  folder: string;
  folderId: string;
  files: Map<string, { srcStamp: string; dstStamp: string; mode: number }>;
  dirtyPaths: Set<string>;
  lastUsed: number;
};

const POOL_MAX_SLOTS = 6;
const POOL_TTL_MS = 10 * 60 * 1000;
const idleWorkspacePool: PooledWorkspaceSlot[] = [];

function removePooledFolderSync(slot: PooledWorkspaceSlot) {
  try {
    if (directory(slot.folder) === slot.folderId) {
      rmSync(slot.folder, { recursive: true, force: true });
    }
  } catch { /* ignore */ }
}

function pruneWorkspacePool(nowMs = Date.now()) {
  for (let i = idleWorkspacePool.length - 1; i >= 0; i--) {
    const slot = idleWorkspacePool[i];
    let alive = false;
    try { alive = directory(slot.folder) === slot.folderId; } catch { alive = false; }
    if (!alive || nowMs - slot.lastUsed > POOL_TTL_MS) {
      idleWorkspacePool.splice(i, 1);
      if (alive) removePooledFolderSync(slot);
    }
  }
  while (idleWorkspacePool.length > POOL_MAX_SLOTS) {
    const oldest = idleWorkspacePool.shift();
    if (oldest) removePooledFolderSync(oldest);
  }
}

export function clearWarmWorkspacePool(root?: string) {
  let targetRootId: string | undefined;
  if (root) {
    try { targetRootId = directory(root); } catch { targetRootId = undefined; }
  }
  for (let i = idleWorkspacePool.length - 1; i >= 0; i--) {
    const slot = idleWorkspacePool[i];
    if (!targetRootId || slot.rootId === targetRootId) {
      idleWorkspacePool.splice(i, 1);
      removePooledFolderSync(slot);
    }
  }
}

process.once("exit", () => {
  clearWarmWorkspacePool();
});
export type WaveProof = {
  baseline?:string; files: Map<string,Proof>; protectExisting?:boolean;
  protectExternal?:boolean; externalChangeDetected?:boolean;
  missingProof?:boolean;
  serialFiles?: Map<string, SerialFileProof>;
  serialReason?:string; excludedFolders?:number; metrics?:IsolationMetrics;
};
export type SerializedWaveProof = {
  version: 1;
  baseline?: string;
  protectExisting?: boolean;
  protectExternal?: boolean;
  files: Array<[string, Proof]>;
  serialFiles?: Array<[string, SerialFileProof]>;
};

export function serializeWaveProof(proof: WaveProof): SerializedWaveProof {
  return {
    version: 1,
    ...(proof.baseline ? { baseline: proof.baseline } : {}),
    ...(proof.protectExisting !== undefined ? { protectExisting: proof.protectExisting } : {}),
    ...(proof.protectExternal !== undefined ? { protectExternal: proof.protectExternal } : {}),
    files: [...proof.files.entries()].slice(0, maxFiles),
    ...(proof.serialFiles?.size ? { serialFiles: [...proof.serialFiles.entries()].slice(0, maxFiles) } : {}),
  };
}

export function deserializeWaveProof(raw: unknown): WaveProof | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1 || !Array.isArray(obj.files)) return undefined;
  const validHash = (h: unknown, deleted: boolean) =>
    typeof h === "string" && ((deleted && h === "deleted") || /^[a-f0-9]{64}$/i.test(h));
  const files = new Map<string, Proof>();
  for (const item of obj.files) {
    if (!Array.isArray(item) || item.length !== 2) continue;
    const [path, entry] = item;
    if (typeof path !== "string" || !path || !entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const deleted = rec.deleted === true;
    if (typeof rec.stamp !== "string" || !validHash(rec.hash, deleted)) continue;
    files.set(path, {
      stamp: rec.stamp,
      hash: rec.hash as string,
      ...(rec.protected === true ? { protected: true as const } : {}),
      ...(deleted ? { deleted: true as const } : {}),
    });
  }
  const serialFiles = new Map<string, SerialFileProof>();
  if (Array.isArray(obj.serialFiles)) {
    for (const item of obj.serialFiles) {
      if (!Array.isArray(item) || item.length !== 2) continue;
      const [path, entry] = item;
      if (typeof path !== "string" || !path || !entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const deleted = rec.deleted === true;
      if (typeof rec.stamp !== "string" || !validHash(rec.hash, deleted)) continue;
      serialFiles.set(path, {
        stamp: rec.stamp,
        hash: rec.hash as string,
        ...(rec.protected === true ? { protected: true as const } : {}),
        ...(deleted ? { deleted: true as const } : {}),
      });
    }
  }
  return {
    ...(typeof obj.baseline === "string" && obj.baseline ? { baseline: obj.baseline } : {}),
    files,
    protectExisting: obj.protectExisting !== false,
    protectExternal: obj.protectExternal === true,
    ...(serialFiles.size ? { serialFiles } : {}),
  };
}
const profilePath = (path:string)=>path.split("/").some(name=>profileName.test(name.normalize()));
const digest = (value:Buffer|string) => createHash("sha256").update(value).digest("hex");

export function recordSerialFileProof(root: string, paths: readonly string[], proof?: WaveProof) {
  if (!proof) return;
  const map = proof.serialFiles ?? (proof.serialFiles = new Map());
  for (const relPath of paths) {
    if (!relPath) continue;
    // Never downgrade an explicitly protected file record from keep_current.
    if (map.get(relPath)?.protected) continue;
    try {
      const info = fileInfo(root, relPath);
      if (!info) {
        map.set(relPath, { stamp: "", hash: "deleted", deleted: true });
        continue;
      }
      const bytes = readFileSync(join(root, relPath));
      map.set(relPath, { stamp: stamp(info), hash: digest(bytes) });
    } catch {
      map.delete(relPath);
    }
  }
}

export function detectExternalSerialEdits(root: string, proof?: WaveProof): string[] {
  if (!proof?.protectExternal) return [];
  const candidates = new Map<string, SerialFileProof>();
  if (proof.serialFiles) {
    for (const [path, entry] of proof.serialFiles) candidates.set(path, entry);
  }
  for (const [path, entry] of proof.files) {
    if (!entry.protected && !candidates.has(path)) {
      candidates.set(path, { stamp: entry.stamp, hash: entry.hash, ...(entry.deleted ? { deleted: true } : {}) });
    }
  }
  const changed: string[] = [];
  for (const [path, expected] of candidates) {
    if (expected.protected) continue;
    try {
      const info = fileInfo(root, path);
      if (expected.deleted) {
        if (info) changed.push(path);
        continue;
      }
      if (!info) {
        changed.push(path);
        continue;
      }
      const bytes = readFileSync(join(root, path));
      if (digest(bytes) !== expected.hash) {
        changed.push(path);
      }
    } catch {
      changed.push(path);
    }
  }
  return changed;
}

export function protectedProofPaths(proof?: WaveProof): string[] {
  if (!proof) return [];
  const out = new Set<string>();
  for (const [path, entry] of proof.files) if (entry.protected) out.add(path);
  for (const [path, entry] of proof.serialFiles ?? []) if (entry.protected) out.add(path);
  return [...out].sort();
}

export function snapshotProtectedFiles(root: string, proof?: WaveProof): Map<string, { exists: boolean; bytes?: Buffer; mode?: number; hash: string }> {
  const snap = new Map<string, { exists: boolean; bytes?: Buffer; mode?: number; hash: string }>();
  for (const relPath of protectedProofPaths(proof)) {
    try {
      const info = fileInfo(root, relPath);
      if (!info) {
        snap.set(relPath, { exists: false, hash: "deleted" });
      } else {
        const bytes = readFileSync(join(root, relPath));
        snap.set(relPath, { exists: true, bytes, mode: Number(info.mode & 0o777n), hash: digest(bytes) });
      }
    } catch { /* unreadable path left untouched */ }
  }
  return snap;
}

export function restoreModifiedProtectedFiles(
  root: string,
  snap: Map<string, { exists: boolean; bytes?: Buffer; mode?: number; hash: string }>
): string[] {
  const violated: string[] = [];
  for (const [relPath, expected] of snap) {
    try {
      const info = fileInfo(root, relPath);
      const currentHash = info ? digest(readFileSync(join(root, relPath))) : "deleted";
      if (currentHash === expected.hash) continue;
      violated.push(relPath);
      const fullPath = join(root, relPath);
      if (expected.exists && expected.bytes) {
        parents(root, relPath, []);
        writeFileSync(fullPath, expected.bytes, { mode: expected.mode ?? 0o644, flush: true });
      } else if (!expected.exists && info) {
        unlinkSync(fullPath);
      }
    } catch {
      violated.push(relPath);
    }
  }
  return violated;
}

function porcelainStatusLabel(code: string): string {
  if (code === "??") return "untracked";
  if (code.includes("D")) return "deleted";
  if (code.includes("A")) return "added";
  return "modified";
}

export async function inspectPendingProofFiles(
  root: string,
  priorFiles: readonly { path: string; status: string; nodeId: string }[] = []
): Promise<ProofCandidateFile[]> {
  const byPath = new Map<string, { source: "prior_node" | "working_tree" | "both"; status: string; nodeIds: Set<string> }>();
  for (const item of priorFiles) {
    const p = String(item.path || "").replace(/\\/g, "/").trim();
    if (!p || profilePath(p)) continue;
    const existing = byPath.get(p);
    if (existing) {
      existing.nodeIds.add(item.nodeId);
      existing.status = item.status || existing.status;
    } else {
      byPath.set(p, { source: "prior_node", status: item.status || "modified", nodeIds: new Set([item.nodeId]) });
    }
  }
  if (stat(join(root, ".git"))) {
    const temp = await mkdtemp(join(realpathSync.native(tmpdir()), "ade-proof-inspect-"));
    try {
      const git = await gitContext(root, temp);
      const raw = await git.run(["status", "--porcelain=v1", "--no-renames", "--untracked-files=all", "-z"]);
      for (const entry of raw.split("\0")) {
        if (!entry || entry.length < 4) continue;
        const code = entry.slice(0, 2);
        const rel = entry.slice(3).replace(/\\/g, "/");
        if (!rel || profilePath(rel)) continue;
        const st = porcelainStatusLabel(code);
        const existing = byPath.get(rel);
        if (existing) {
          existing.source = "both";
          existing.status = st;
        } else {
          byPath.set(rel, { source: "working_tree", status: st, nodeIds: new Set() });
        }
      }
    } catch { /* fall back to prior node file list */ }
    finally {
      await rm(temp, { recursive: true, force: true }).catch(() => {});
    }
  }
  return [...byPath.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(0, 256)
    .map(([path, info]) => ({
      path,
      source: info.source,
      status: info.status,
      ...(info.nodeIds.size ? { node_ids: [...info.nodeIds] } : {}),
    }));
}

export async function buildConfirmedWaveProof(
  root: string,
  candidatePaths: readonly string[],
  choice: "keep_current" | "rebuild_baseline"
): Promise<WaveProof> {
  const protect = choice === "keep_current";
  const files = new Map<string, Proof>();
  const serialFiles = new Map<string, SerialFileProof>();
  const pathSet = new Set<string>(
    candidatePaths.map((p) => String(p || "").replace(/\\/g, "/").trim()).filter((p) => Boolean(p) && !profilePath(p))
  );
  let baseline: string | undefined;
  if (stat(join(root, ".git"))) {
    const temp = await mkdtemp(join(realpathSync.native(tmpdir()), "ade-proof-confirm-"));
    try {
      const git = await gitContext(root, temp);
      if (git.hash) {
        const index = await git.run(["ls-files", "--stage", "-v", "-z"]);
        baseline = digest(JSON.stringify([root, directory(root), git.hash, git.branch, index]));
        const status = await git.run(["status", "--porcelain=v1", "--no-renames", "--untracked-files=all", "-z"]);
        for (const item of status.split("\0")) {
          if (!item || item.length < 4) continue;
          const rel = item.slice(3).replace(/\\/g, "/");
          if (rel && !profilePath(rel)) pathSet.add(rel);
        }
      }
    } catch { /* plain fallback */ }
    finally {
      await rm(temp, { recursive: true, force: true }).catch(() => {});
    }
  }
  for (const relPath of pathSet) {
    try {
      const info = fileInfo(root, relPath);
      if (!info) {
        serialFiles.set(relPath, {
          stamp: "",
          hash: "deleted",
          deleted: true,
          ...(protect ? { protected: true as const } : {}),
        });
        continue;
      }
      const bytes = readFileSync(join(root, relPath));
      const entry: Proof = {
        stamp: stamp(info),
        hash: digest(bytes),
        ...(protect ? { protected: true as const } : {}),
      };
      if (baseline) files.set(relPath, entry);
      serialFiles.set(relPath, { ...entry });
    } catch { /* skip unreadable / unsafe symlink paths */ }
  }
  return {
    ...(baseline ? { baseline } : {}),
    files,
    serialFiles,
    protectExisting: protect,
    protectExternal: true,
    missingProof: false,
  };
}

async function repository(root: string, temp: string, proof?:WaveProof, onReason?: (msg: string) => void) {
  const git = await gitContext(root, temp);
  check(!stat(git.indexFile+".lock"));
  check(git.hash);
  const index = await git.run(["ls-files", "--stage", "-v", "-z"]);
  // Only normal, fully materialized, stage-zero files. No gitlinks, links,
  // assume-unchanged, skip-worktree or unresolved index entries.
  const trackedNames = index.replace(/(^|\0)H 100(?:644|755) [\da-f]{40} 0\t/g, "$1");
  const baseline = digest(JSON.stringify([root,directory(root),git.hash,git.branch,index]));
  const status = await git.run(["status", "--porcelain=v1", "--no-renames", "--untracked-files=all", "-z"]);
  let added = "";
  const protectedNames=new Set<string>();
  const failExternal: () => never = () => {
    if (proof?.protectExternal && proof.baseline) proof.externalChangeDetected = true;
    throw new Error(conflict);
  };
  if (status || proof?.baseline || proof?.files.size) {
    const initial=!!proof?.protectExisting && !proof.baseline && !proof.files.size;
    const baselineMatches=!!proof && proof.baseline === baseline;
    const canAdoptExternal=!!proof?.protectExternal && baselineMatches;
    const cleanAfterCommit=!!proof?.protectExternal && !status && !baselineMatches;
    if (!proof || (!initial && !baselineMatches && !cleanAfterCommit)) failExternal();
    if (cleanAfterCommit) {
      proof.files.clear();
      delete proof.baseline;
      proof.protectExternal = false;
    } else {
      for (const item of status.split("\0")) {
        if (!item) continue;
        // Snapshot pre-existing uncommitted files as protected inputs. Never
        // publish over those paths or mistake their contents for our changes.
        if (!/^(?: M|M[ M]|A[ M]|\?\?) /.test(item)) failExternal();
        const path=item.slice(3);
        if (initial) {
          const serialKnown = proof.serialFiles?.get(path);
          let ownedByPriorSerial = false;
          if (serialKnown && !serialKnown.protected && !serialKnown.deleted) {
            try {
              const info = fileInfo(root, path);
              if (info && digest(readFileSync(join(root, path))) === serialKnown.hash) {
                ownedByPriorSerial = true;
              }
            } catch { /* treat as external */ }
          }
          if (!ownedByPriorSerial) {
            if (profilePath(path) || !path.split("/").every(safePart)) {
              onReason?.("工作区存在未加入 .gitignore 的私有文件、隐藏文件或敏感配置目录，隔离副本不会复制此类文件。请在本机将其加入 .gitignore 或移出项目目录后再试（无需删除原文件）。");
              check(false);
            }
            if (!fileType(path)) {
              onReason?.("工作区存在未跟踪或未提交的非标准后缀本地文件（如 .local 等私有文件），隔离副本无法复制。请在本机将其加入 .gitignore、使用 git stash 暂存或移出工作区后再试（无需删除原文件）。");
              check(false);
            }
            protectedNames.add(path);
          }
        } else {
          const known=proof.files.get(path);
          if (!known) {
            if (!canAdoptExternal) check(false);
            if (profilePath(path) || !path.split("/").every(safePart) || !fileType(path)) failExternal();
            protectedNames.add(path);
          } else if (known.protected) {
            protectedNames.add(path);
          } else if (canAdoptExternal) {
            const info=fileInfo(root,path);
            if (!info || stamp(info)!==known.stamp) {
              if (profilePath(path) || !path.split("/").every(safePart) || !fileType(path)) failExternal();
              protectedNames.add(path);
            }
          }
        }
        if (item.startsWith("?? ")) added += path + "\0";
      }
    }
  }
  const tracked=names(trackedNames + added);
  if (proof?.files.size) {
    const included=new Set(tracked);
    for (const [path,expected] of proof.files) {
      if (expected.protected) protectedNames.add(path);
      if (proof.protectExternal && protectedNames.has(path)) continue;
      if (!included.has(path)) failExternal();
      const info=fileInfo(root,path);
      if (!info) failExternal();
      if (stamp(info)!==expected.stamp) {
        if (proof.protectExternal) {
          if (profilePath(path) || !path.split("/").every(safePart) || !fileType(path)) failExternal();
          protectedNames.add(path);
        } else {
          check(false);
        }
      }
    }
  }
  check(!tracked.some(profilePath));
  return { tracked, temp, hash:git.hash, baseline, objects:git.objects, protectedNames, version: JSON.stringify([baseline,status]), run: git.run };
}

type Git = Awaited<ReturnType<typeof repository>>;
type Linked = { branch:string; pointer:string; gitDir:string };

// Give EACH linked worktree its own private Git admin dir (alternates -> real objects).
// Separate per-worker objects/refs dirs eliminate concurrent Windows EACCES/EPERM
// races when sibling workers run `git add` or write loose objects simultaneously.
async function linkTree(root:string, git:Git, folder:string, index:number, workerGitDir:string, nonEmptyFolder = false):Promise<Linked> {
  check(!/[\r\n]/.test(root));
  await mkdir(join(workerGitDir,"objects","info"),{recursive:true});
  const objects=git.objects;
  check(!/[\r\n]/.test(objects));
  await writeFile(join(workerGitDir,"objects","info","alternates"),
    (process.platform==="win32" ? objects.replaceAll("\\","/") : objects)+"\n",{flag:"wx",mode:0o600});
  const workerGit = await gitContext(root, workerGitDir);
  const branch="codex/ade-"+(index+1)+"-"+randomUUID().slice(0,12);
  // Keep the bytes and mode of the approved files, including CRLF. Invoking a
  // checkout would let attributes change the content or materialize links.
  // For warm-pooled non-empty folders, bootstrap worktree metadata in an empty staging dir and relocate the .git pointer.
  const stageParent = nonEmptyFolder ? join(workerGitDir, "wt-stage") : "";
  if (stageParent) await mkdir(stageParent, { recursive: true });
  const wtTarget = stageParent ? join(stageParent, basename(folder)) : folder;
  await workerGit.run(["worktree","add","--no-checkout","-q","-b",branch,wtTarget,git.hash]);
  const admin=join(workerGitDir,"worktrees",basename(folder));
  if (stageParent) {
    const dotGitTarget = join(folder, ".git");
    await writeFile(join(admin, "gitdir"), (process.platform === "win32" ? dotGitTarget.replaceAll("\\", "/") : dotGitTarget) + "\n", { mode: 0o600 });
    renameSync(join(wtTarget, ".git"), dotGitTarget);
    try { rmdirSync(wtTarget); rmdirSync(stageParent); } catch { /* ignore */ }
  }
  const pointer=readFileSync(join(folder,".git"),"utf8");
  check(pointer.startsWith("gitdir: ") && !relative(admin,pointer.slice(8).trim()));
  await copyFile(join(workerGitDir,"index"),join(admin,"index"),constants.COPYFILE_EXCL);
  return { branch, pointer, gitDir: workerGitDir };
}

// Plain folders have no ignore rules or index. Decline the entire snapshot
// before starting workers if it would include hidden files, links or secrets.
async function plainTree(root: string, signal: AbortSignal, source = false, onReason?: (msg: string) => void) {
  const files: string[] = [], folders: string[] = [];
  let excludedFolders=0;
  async function visit(prefix: string, depth: number) {
    check(depth <= 32);
    const dir = join(root, prefix);
    directory(dir);
    for await (const entry of await opendir(dir)) {
      signal.throwIfAborted();
      const name = prefix + entry.name;
      // Never enumerate a browser profile. Its tokens, cookies and databases
      // must not enter a worker directory. Reject worker-created paths with
      // the same names, even when the original folder did not exist.
      if (profileName.test(entry.name.normalize())) {
        check(source && entry.isDirectory() && !entry.isSymbolicLink());
        excludedFolders++;
        continue;
      }
      if (!safePart(entry.name)) {
        onReason?.("普通目录包含不可复制的私有文件或隐藏文件，隔离副本不会复制此类文件。请在本机移出项目目录或初始化 Git 并配置 .gitignore 后再试（无需删除原文件）。");
        check(false);
      }
      check(name.length <= 1024 && files.length + folders.length < maxFiles);
      if (entry.isDirectory()) {
        folders.push(name);
        await visit(name + "/", depth + 1);
      } else {
        check(entry.isFile());
        files.push(name);
      }
    }
  }
  await visit("", 0);
  const all = [...files, ...folders].sort();
  if (all.length) names(all.join("\0") + "\0");
  return {tracked:files, folders, excludedFolders, version:JSON.stringify([files.sort(),folders.sort()])};
}

function outsideGit(root: string) {
  for (let current = root; ; current = dirname(current)) {
    if (stat(join(current, ".git"))) return false;
    if (current === dirname(current)) return true;
  }
}

async function collect(root: string, folder: string, base: Map<string, File>, changes: Patch,
  git: Git | undefined, signal: AbortSignal, linked?:Linked, workerStamps?: Map<string, string>): Promise<string[]> {
  const marker=join(folder,".git");
  const info=stat(marker);
  if (linked) check(info?.isFile() && info.nlink===1n && info.size<=4096n &&
    readFileSync(marker,"utf8")===linked.pointer);
  else check(!info);
  const list = ["--work-tree=" + folder, "ls-files", "--others", "-z"];
  const added = git ? names(await git.run([...list, "--exclude-standard"])).filter(name=>!base.has(name)) :
    (await plainTree(folder, signal)).tracked.filter(name => !base.has(name));
  const splitNullPaths = (raw: string) =>
    raw ? raw.split("\0").map(n => n.replace(/\/+$/, "")).filter(Boolean) : [];
  const ignored = git ? splitNullPaths(await git.run([...list, "--ignored", "--exclude-standard"])) : [];
  const ignoredDirs = git
    ? splitNullPaths(await git.run([...list, "--ignored", "--exclude-standard", "--directory"]))
    : [];
  let total = 0;
  const folderDirs = new Set<string>();
  await each([...base.keys(), ...added], async name => {
    signal.throwIfAborted();
    check(!profilePath(name));
    const before = base.get(name);
    const info = fileInfoFast(folder, name, folderDirs);
    if (info) total += Number(info.size);
    check(total <= maxBytes && (info || before));
    // Fast path in lazy mode: untouched worker copy keeps identical OS stat stamp & mode.
    if (info && before && workerStamps && workerStamps.get(name) === stamp(info)) return;
    const after = info && await read(folder, name, info);
    if (after && before) {
      const beforeBytes = await ensureBytes(root, name, before);
      if (beforeBytes.equals(after.bytes) && before.mode === after.mode) return;
    } else if (before && !after) {
      await ensureBytes(root, name, before);
    }
    if (changes.size >= 256) throw new IsolationFailure("单个方案变更超过 256 个文件。", "collect", "collect_changes",
      "单个方案超过 256 个文件，未写入项目。请拆分任务。", "PATCH_LIMIT");
    check(!changes.has(name));
    changes.set(name, after);
  });
  // Reject ignored writes that collide with an existing path in root or where the
  // worker produced ONLY ignored output (preventing silent zero-file delivery).
  if (ignored.length) {
    check(changes.size > 0 && !ignored.some(name => Boolean(stat(join(root, name)))));
  }
  return [...new Set([...ignored, ...ignoredDirs])];
}

/** false means no job ran and the caller may safely dispatch serially. */
export type NodeSnapshotCapture = {
  candidateBatch?: string;
  originalSuite?: Suite;
  fullSnapshot: boolean;
  patchModes: Record<string, number>;
  baselineHash?: string;
  branch?: string;
  changedPaths: string[];
  files: Map<string, Buffer>;
  patchFiles?: Map<string, Buffer>;
  deletedPaths?: string[];
  baseHashes?: Record<string, string | null>;
};
export type IsolatedWriteHooks = {
  onBeforePublish?: () => void;
  onPublished?: (reports: NodeChanges[]) => void;
  /** Capture a node's exact historical snapshot (baseline + its own changes only) before disposable folders are removed. */
  onNodeSnapshot?: (index: number, snapshot: NodeSnapshotCapture) => void;
  /** Hold isolated candidate outputs without merging or modifying the live project checkout (Cross-Agent Tournament mode). */
  holdPublish?: boolean;
  /** Rebuild from collected bytes, excluding worker metadata and ignored files. */
  onCandidateTest?: (index: number, materialize: () => Promise<string | undefined>) => Promise<void>;
  /** Explicitly deferred workers never contribute files or reusable directories. */
  deferred?: (index:number,error:unknown)=>boolean;
  deferResult?: (index:number)=>boolean;
  /** Called per rejected candidate when `holdPublish` allows surviving candidates to finish. */
  onCandidateFailed?: (index: number, error: unknown) => void;
  /** Explicit opt-in to isolate a Git subdirectory strictly within `root` without expanding the authorized root. */
  scopedSubdir?: boolean;
  /** Live preparation progress callback (scanning / materializing / syncing_pool / ready). */
  onPrepareProgress?: (progress: IsolationPrepareProgress) => void;
  /** Enable or disable warm workspace reuse pool (default: auto-enabled for large repos >2,000 files). */
  reusePool?: boolean;
};

// Do not give a modified test harness the same standing as the original suite.
// This recognizes conventional test paths and runner configs, plus explicit
// npm test script inputs. As with all project tests, user consent is required.
async function changesTestInputs(root: string, base: Map<string, File>, patch: Patch) {
  const manifest = base.get("package.json");
  const script = testScript(manifest && manifest.size <= 1024 * 1024
    ? await ensureBytes(root,"package.json",manifest) : undefined);
  return [...patch.keys()].some(path => testInput(path,script));

}

export async function runIsolatedWrites(root: string, jobs: Array<(folder: string) => Promise<void>>,
  signal: AbortSignal, validate?: () => void, allowPlain = false,
  receipt?: (index:number,changes:NodeChanges)=>void, proof?:WaveProof, hooks?:IsolatedWriteHooks): Promise<boolean> {
  const prepStart = Date.now();
  const disposable = new Map<string, string>();
  let started = false;
  let stage: IsolationStage = "prepare";
  let operation = "init";
  let failingNode: number | undefined;
  let reason="项目位置无法安全创建隔离副本。";
  if (proof) { delete proof.serialReason; delete proof.excludedFolders; delete proof.metrics; delete proof.externalChangeDetected; }
  const temp = async () => {
    const path = await mkdtemp(join(realpathSync.native(tmpdir()), "ade-isolated-"));
    disposable.set(path, directory(path));
    return path;
  };
  const makeWritableRecursive = async (target: string, depth = 0) => {
    if (depth > 24) return;
    try {
      const dir = await opendir(target);
      for await (const entry of dir) {
        const full = join(target, entry.name);
        if (entry.isDirectory()) await makeWritableRecursive(full, depth + 1);
        else if (entry.isFile()) {
          try { await chmod(full, 0o666); } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }
  };
  const cleanup = async () => {
    for (const [path, id] of disposable) {
      try {
        if (directory(path) !== id) continue;
        try {
          await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
        } catch {
          await makeWritableRecursive(path);
          await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
        }
      } catch { /* never follow a replaced worker root */ }
    }
    disposable.clear();
  };
  try {
    signal.throwIfAborted();
    check(jobs.length >= (receipt ? 1 : 2) && jobs.length <= 8 && isAbsolute(root));
    const rootId = directory(root);
    const rel = relative(root, realpathSync.native(tmpdir()));
    check(isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep));
    const isGitRoot = Boolean(stat(join(root, ".git")));
    const isOutsideGit = outsideGit(root);
    const scopedSubdir = Boolean(hooks?.scopedSubdir && allowPlain && !isGitRoot && !isOutsideGit);
    const plain = (allowPlain && isOutsideGit) || scopedSubdir;
    if (!plain && !isGitRoot) {
      reason=allowPlain ? "当前项目在 Git 仓库的子目录中，请从仓库根目录发起并行任务。" :
        "当前隔离方式需要从 Git 仓库根目录启动。";
      check(false);
    }
    // A Git checkout disappearing between waves must not silently enable
    // copying the entire directory, including formerly ignored files.
    check(!plain || !proof?.baseline);
    reason=plain ? "普通目录包含不可复制的私有文件、链接或目录层级过深。" :
      (proof?.baseline ? "前一批合并后，项目内容或 Git 索引发生变化。" :
        "Git 工作区存在未解决冲突、不可安全复制的改动或索引不可用。");
    const setReason = (msg: string) => { reason = msg; };
    const git = plain ? undefined : await repository(root, await temp(), proof, setReason);
    const tree = git ?? await plainTree(root, signal, true, setReason);
    if (proof && "excludedFolders" in tree && tree.excludedFolders) proof.excludedFolders=tree.excludedFolders;
    reason="文件超出隔离容量、包含私有内容或读取期间发生变化。";
    const base = new Map<string, File>();
    let bytes = 0;
    const useLazy = tree.tracked.length > lazyThresholdFiles;
    const rootScanDirs = new Set<string>();
    await each(tree.tracked, async name => {
      signal.throwIfAborted();
      const info = fileInfoFast(root, name, rootScanDirs);
      check(info);
      const size = Number(info.size);
      bytes += size;
      check(bytes <= maxBytes);
      const needsBytes = !useLazy && bytes <= lazyThresholdBytes ||
        Boolean(git?.protectedNames.has(name)) || Boolean(git && proof?.files.has(name));
      if (needsBytes) {
        const file = await read(root, name, info);
        if (git?.protectedNames.has(name) && !fileType(name)?.binary) {
          check(isUtf8(file.bytes));
          checkText(file.bytes.toString("utf8"));
        }
        const expected = git && proof?.files.get(name);
        if (expected && !git.protectedNames.has(name)) {
          if (file.stamp !== expected.stamp || digest(file.bytes) !== expected.hash) {
            if (proof?.protectExternal) {
              if (profilePath(name) || !name.split("/").every(safePart) || !fileType(name)) {
                proof.externalChangeDetected = true;
                check(false);
              }
              if (!fileType(name)?.binary) {
                if (!isUtf8(file.bytes)) {
                  proof.externalChangeDetected = true;
                  check(false);
                }
                try { checkText(file.bytes.toString("utf8")); } catch {
                  proof.externalChangeDetected = true;
                  check(false);
                }
              }
              git.protectedNames.add(name);
            } else {
              check(false);
            }
          }
        }
        base.set(name, file);
      } else {
        base.set(name, { stamp: stamp(info), mode: Number(info.mode & 0o777n), size });
      }
    });
    // Freeze before any worker runs, including when pre-selection tests are off.
    const originalSuite = hooks?.holdPublish && hooks.onNodeSnapshot
      ? await freezeSuite(base.keys(), async name => {
          const file = base.get(name)!;
          return {bytes: await ensureBytes(root,name,file), mode:file.mode};
        }) : undefined;
    const mode: "eager" | "lazy" = [...base.values()].some(f => !f.bytes) ? "lazy" : "eager";
    const poolKind: "git" | "plain" = plain ? "plain" : "git";
    const shouldPool = hooks?.reusePool === true || (useLazy && hooks?.reusePool !== false);
    const totalOps = base.size * jobs.length;
    let doneOps = 0;
    let lastProgressAt = 0;
    const emitProgress = (phase: IsolationPrepareProgress["phase"], reusedWorkers: number, force = false) => {
      if (!hooks?.onPrepareProgress) return;
      const nowMs = Date.now();
      if (!force && nowMs - lastProgressAt < 120) return;
      lastProgressAt = nowMs;
      try {
        hooks.onPrepareProgress({
          phase,
          filesTotal: totalOps,
          filesDone: Math.min(doneOps, totalOps),
          workers: jobs.length,
          reusedWorkers,
          elapsedMs: nowMs - prepStart,
        });
      } catch { /* progress reporting never aborts isolation */ }
    };
    emitProgress("scanning", 0, true);

    const folders: string[] = [];
    const workerStampMaps: Array<Map<string, string> | undefined> = [];
    const workerSlots: Array<PooledWorkspaceSlot | null> = [];
    const links:Linked[]=[];
    let reusedWorkers = 0;
    reason="无法建立独立工作区，请检查临时目录的空间和写入权限。";
    operation = "materialize_worktree";
    const relDirs = [...new Set([...base.keys()].map(name => dirname(name)).filter(d => d !== "."))];
    if ("folders" in tree) for (const d of tree.folders) if (!relDirs.includes(d)) relDirs.push(d);
    const baseEntries = [...base.entries()];
    if (shouldPool) pruneWorkspacePool();
    for (let j = 0; j < jobs.length; j++) {
      check(typeof jobs[j] === "function");
      failingNode = j;
      let checkedOut: PooledWorkspaceSlot | null = null;
      if (shouldPool) {
        const idx = idleWorkspacePool.findIndex(s => s.rootId === rootId && s.kind === poolKind);
        if (idx >= 0) {
          const cand = idleWorkspacePool.splice(idx, 1)[0];
          try {
            if (directory(cand.folder) === cand.folderId) {
              checkedOut = cand;
              disposable.set(cand.folder, cand.folderId);
              reusedWorkers++;
            } else {
              removePooledFolderSync(cand);
            }
          } catch {
            removePooledFolderSync(cand);
          }
        }
      }
      const folder = checkedOut ? checkedOut.folder : await temp();
      if (checkedOut) {
        // Ensure no stale .git file/dir remains from a prior checkout before linking fresh private gitDir
        try { await rm(join(folder, ".git"), { recursive: true, force: true }); } catch { /* ignore */ }
      }
      if (git && receipt) {
        const workerGitDir = await temp();
        links.push(await linkTree(root, git, folder, j, workerGitDir, Boolean(checkedOut)));
        check(directory(folder) === disposable.get(folder));
      }
      folders.push(folder);
      workerSlots.push(checkedOut);
      workerStampMaps.push(mode === "lazy" ? new Map<string, string>() : undefined);
    }
    const copyFlags = constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE;
    const isWin = process.platform === "win32";
    const prepPhase: IsolationPrepareProgress["phase"] = reusedWorkers > 0 ? "syncing_pool" : "materializing";
    emitProgress(prepPhase, reusedWorkers, true);
    const nextSlotFiles: Array<Map<string, { srcStamp: string; dstStamp: string; mode: number }>> = [];
    await Promise.all(folders.map(async (folder, j) => {
      const wStamps = workerStampMaps[j];
      const slot = workerSlots[j];
      const slotMap = new Map<string, { srcStamp: string; dstStamp: string; mode: number }>();
      nextSlotFiles[j] = slotMap;
      const verifySrcDirs = new Set<string>();
      if (slot) {
        // Clean any files modified/added by prior run or deleted from root
        const toRemove = new Set<string>(slot.dirtyPaths);
        for (const oldName of slot.files.keys()) {
          if (!base.has(oldName)) toRemove.add(oldName);
        }
        await each([...toRemove], async name => {
          signal.throwIfAborted();
          try { await rm(join(folder, name), { recursive: true, force: true }); } catch { /* ignore */ }
          slot.files.delete(name);
        });
      }
      await each(relDirs, async relDir => {
        signal.throwIfAborted();
        await mkdir(join(folder, relDir), { recursive: true });
      });
      await each(baseEntries, async ([name, file]) => {
        signal.throwIfAborted();
        const dstPath = join(folder, name);
        if (slot) {
          const prev = slot.files.get(name);
          if (prev && prev.srcStamp === file.stamp && prev.mode === file.mode && !slot.dirtyPaths.has(name)) {
            const dstInfo = stat(dstPath);
            if (dstInfo && dstInfo.isFile() && stamp(dstInfo) === prev.dstStamp) {
              wStamps?.set(name, prev.dstStamp);
              slotMap.set(name, prev);
              doneOps++;
              emitProgress(prepPhase, reusedWorkers);
              return;
            }
          }
          // File changed or missing in warm slot: remove old copy before fresh exclusive write/copy
          try { await rm(dstPath, { recursive: true, force: true }); } catch { /* ignore */ }
        }
        if (file.bytes) {
          await writeFile(dstPath, file.bytes, { mode: 0o600, flag: "wx" });
          if (!isWin || file.mode !== 0o666) await chmod(dstPath, file.mode);
          const dstInfo = stat(dstPath);
          if (dstInfo && dstInfo.isFile()) {
            const ds = stamp(dstInfo);
            wStamps?.set(name, ds);
            slotMap.set(name, { srcStamp: file.stamp, dstStamp: ds, mode: file.mode });
          }
        } else {
          await copyFile(join(root, name), dstPath, copyFlags);
          const dstInfo = stat(dstPath);
          check(dstInfo && dstInfo.isFile());
          let ds: string;
          if (!isWin && Number(dstInfo.mode & 0o777n) !== file.mode) {
            await chmod(dstPath, file.mode);
            const updatedDst = stat(dstPath);
            check(updatedDst && updatedDst.isFile());
            ds = stamp(updatedDst);
          } else {
            ds = stamp(dstInfo);
          }
          wStamps?.set(name, ds);
          slotMap.set(name, { srcStamp: file.stamp, dstStamp: ds, mode: file.mode });
          const afterCopy = fileInfoFast(root, name, verifySrcDirs);
          check(afterCopy && stamp(afterCopy) === file.stamp);
        }
        doneOps++;
        emitProgress(prepPhase, reusedWorkers);
      });
    }));
    emitProgress("ready", reusedWorkers, true);
    const prepare_ms = Date.now() - prepStart;
    const runStart = Date.now();
    signal.throwIfAborted();
    started = true;
    stage = "run";
    operation = "execute_worker";
    failingNode = undefined;
    const results = await Promise.allSettled(jobs.map(async (job, i) => {
      signal.throwIfAborted();
      await job(folders[i]);
    }));
    const run_ms = Date.now() - runStart;
    signal.throwIfAborted();
    const holdPublish = hooks?.holdPublish === true;
    const deferred=new Set<number>();
    // An account can be revoked while another worker is still running.
    // Check after the wave barrier and again at the synchronous commit.
    const excludeRevoked=()=>{
      let modified=false;
      for (const [i,result] of results.entries()) {
        if (result.status!=="fulfilled" || !hooks?.deferResult?.(i)) continue;
        results[i]={status:"rejected",reason:new Error("authorization changed")};
        deferred.add(i);
        modified=true;
      }
      return modified;
    };
    excludeRevoked();
    const hasFulfilled = results.some(result => result.status === "fulfilled");
    for (const [i,result] of results.entries()) {
      if (result.status==="rejected" && !deferred.has(i) && hooks?.deferred?.(i,result.reason)) deferred.add(i);
    }
    const rejectedIdx = results.findIndex((result,index) => result.status === "rejected" && !deferred.has(index));
    if (rejectedIdx >= 0 && (!holdPublish || !hasFulfilled)) {
      failingNode = rejectedIdx;
      throw (results[rejectedIdx] as PromiseRejectedResult).reason;
    }
    if (holdPublish && rejectedIdx >= 0) {
      for (const [i, res] of results.entries()) {
        if (res.status === "rejected" && !deferred.has(i)) {
          try { hooks?.onCandidateFailed?.(i, res.reason); } catch { /* handled by caller */ }
        }
      }
    }
    const collectStart = Date.now();
    stage = "collect";
    operation = "collect_changes";
    const changes: Patch = new Map();
    const groups = new Map<string,{index:number;file:(File & { bytes: Buffer })|undefined}[]>();
    let changedBytes=0;
    const reports: Array<NodeChanges | undefined> = [];
    const nodePatches: Patch[] = [];
    const nodeIgnored: string[][] = [];
    // Never point the host's Git process at worker-writable metadata after
    // dispatch. A new read-only view also detects changes to the real index.
    const view=git && receipt ? await repository(root,await temp(),proof) : git;
    if (view) check(view.baseline===git!.baseline);
    for (const [i,folder] of folders.entries()) {
      if (results[i].status !== "fulfilled") {
        nodePatches.push(new Map());
        nodeIgnored.push([]);
        reports.push(undefined);
        continue;
      }
      failingNode = i;
      check(directory(folder) === disposable.get(folder));
      const patch:Patch=new Map();
      const ignoredPaths = await collect(root,folder,base,patch,view,signal,links[i],workerStampMaps[i]);
      nodePatches.push(patch);
      nodeIgnored.push(ignoredPaths);
      for (const [name,file] of patch) {
        const group=groups.get(name) ?? [];
        changedBytes+=file?.bytes.length ?? 0;
        check(changedBytes<=maxBytes && (group.length || groups.size<256 || holdPublish));
        group.push({index:i,file});
        groups.set(name,group);
      }
      if (receipt) {
        const rep = nodeChanges(links[i] ?
          {source:"worktree",branch:links[i].branch,baseline:git!.hash} : {source:"copy"},
          [...patch].map(([path,file])=>({path,before:base.get(path)?.bytes,after:file?.bytes})));
        if (holdPublish) rep.unmerged = true;
        reports.push(rep);
      }
    }
    failingNode = undefined;
    const mergeEligible=()=>{
      changes.clear();
      let conflicts=0, localConflicts=false;
      const affected=new Set<number>();
      for (const [name,all] of groups) {
        const group=deferred.size ? all.filter(item=>!deferred.has(item.index)) : all;
        if (!group.length) continue;
        const original=base.get(name);
        const actual=fileInfo(root,name);
        const local=!!git?.protectedNames.has(name) || (actual ? stamp(actual) : undefined)!==original?.stamp;
        if (!local && group.length===1) { changes.set(name,group[0].file); continue; }
        const merged=!local && original?.bytes && group.every(({file})=>file?.mode===original.mode) &&
          mergeTextVersions(original.bytes,group.map(({file})=>file!.bytes));
        if (original && merged) changes.set(name,{...original,bytes:merged,size:merged.length});
        else {
          conflicts++;
          if (local) localConflicts=true;
          for (const {index} of group) {
            affected.add(index);
            if (reports[index]) conflictRecord(reports[index]!,name,original?.bytes,group,index,local);
          }
        }
      }
      if (conflicts) {
        for (const report of reports) if (report) report.unmerged=true;
        throw new MergeConflict([...affected],conflicts,reports.filter((r): r is NodeChanges => Boolean(r)),localConflicts);
      }
    };
    const pruneRevoked=()=>{
      if (!excludeRevoked()) return false;
      for (const i of deferred) reports[i]=undefined;
      return true;
    };
    pruneRevoked();
    if (!holdPublish) mergeEligible();
    if (view) check(view.version===tree.version);
    const collect_ms = Date.now() - collectStart;
    const includeFullSnap = base.size <= 2000 && bytes <= 64 * 1024 * 1024;
    if (hooks?.onNodeSnapshot && (includeFullSnap || holdPublish)) {
      for (let i = 0; i < nodePatches.length; i++) {
        if (results[i].status !== "fulfilled") continue;
        try {
          const patch = nodePatches[i];
          const snapFiles = new Map<string, Buffer>();
          if (includeFullSnap) {
            for (const [name, entry] of base) {
              const buf = entry.bytes ?? await ensureBytes(root, name, entry);
              snapFiles.set(name, buf);
            }
          }
          const patchFiles = new Map<string, Buffer>();
          const deletedPaths: string[] = [];
          const baseHashes: Record<string, string | null> = Object.create(null);
          const patchModes: Record<string, number> = Object.create(null);
          for (const [name, after] of patch) {
            const origEntry = base.get(name);
            if (origEntry) {
              const origBuf = origEntry.bytes ?? await ensureBytes(root, name, origEntry);
              baseHashes[name] = digest(origBuf);
            } else {
              baseHashes[name] = null;
            }
            if (after === undefined) {
              snapFiles.delete(name);
              deletedPaths.push(name);
            } else {
              if (includeFullSnap) snapFiles.set(name, after.bytes);
              patchFiles.set(name, after.bytes);
              patchModes[name] = after.mode;
            }
          }
          hooks.onNodeSnapshot(i, {
            fullSnapshot: includeFullSnap, originalSuite,
            patchModes,
            baselineHash: git?.hash,
            branch: links[i]?.branch,
            changedPaths: [...patch.keys()],
            files: snapFiles,
            patchFiles,
            deletedPaths,
            baseHashes,
          });
        } catch (error) {
          // Held candidates have no other durable copy once the workers are removed.
          if (holdPublish) throw error;
        }
      }
    }
    if (holdPublish && hooks?.onCandidateTest) {
      operation = "verify_candidate";
      // Serial execution prevents overlapping dialogs. Never use a worker or
      // the live checkout for tests: both can diverge from the saved patch.
      for (const [i, patch] of nodePatches.entries()) {
        if (results[i].status !== "fulfilled") continue;
        signal.throwIfAborted();
        validate?.();
        let copy: string | undefined;
        await hooks.onCandidateTest(i, async () => {
          if (await changesTestInputs(root, base, patch)) return;
          const folder = copy = await temp();
          const files = new Map(base);
          for (const [path, file] of patch) {
            if (file) files.set(path, file);
            else files.delete(path);
          }
          await each([...files], async ([name, file]) => {
            signal.throwIfAborted();
            const bytes = file.bytes ?? await ensureBytes(root, name, file);
            const dest = join(folder, name);
            await mkdir(dirname(dest), { recursive: true });
            await writeFile(dest, bytes, { mode: file.mode, flag: "wx" });
          });
          validate?.();
          check(directory(folder) === disposable.get(folder));
          return folder;
        });
        if (copy) {
          try {
            check(directory(copy) === disposable.get(copy));
            await rm(copy, { recursive:true, force:true, maxRetries:3 });
            disposable.delete(copy);
          } catch { /* retry in normal cleanup */ }
        }
      }
    }
    if (pruneRevoked() && !holdPublish) mergeEligible();
    stage = "cleanup";
    operation = "cleanup_temp";
    if (shouldPool) {
      for (let i = 0; i < folders.length; i++) {
        if (results[i].status==="rejected") continue;
        const folder = folders[i];
        const expectedId = disposable.get(folder);
        try {
          if (expectedId && directory(folder) === expectedId) {
            // Detach linked .git metadata so only clean working files stay pooled
            try { await rm(join(folder, ".git"), { recursive: true, force: true }); } catch { /* ignore */ }
            const dirtyPaths = new Set<string>([...nodePatches[i].keys(), ...(nodeIgnored[i] ?? [])]);
            disposable.delete(folder);
            idleWorkspacePool.push({
              rootId,
              kind: poolKind,
              folder,
              folderId: expectedId,
              files: nextSlotFiles[i],
              dirtyPaths,
              lastUsed: Date.now(),
            });
          }
        } catch { /* leave in disposable for normal cleanup */ }
      }
      pruneWorkspacePool();
    }
    await cleanup();
    signal.throwIfAborted();
    if (holdPublish) {
      pruneRevoked();
      if (proof) {
        proof.metrics = {
          prepare_ms, run_ms, collect_ms, publish_ms: 0, files: base.size, bytes, mode,
          ...(scopedSubdir ? { scoped_subdir: true } : {}),
          ...(reusedWorkers > 0 ? { reused_workers: reusedWorkers } : {}),
        };
      }
      if (receipt) reports.forEach((report, index) => {
        if (!report) return;
        try { receipt(index, report); } catch { /* diagnostic receipt only */ }
      });
      return true;
    }
    stage = "publish";
    operation = "verify_root";
    check(directory(root) === rootId);
    if (plain) check((scopedSubdir ? !isGitRoot : outsideGit(root)) && (await plainTree(root, signal,true)).version === tree.version);
    else check((await repository(root, await temp(),proof)).version === tree.version);
    signal.throwIfAborted();
    operation = "validate_grant";
    validate?.();
    const publishStart = Date.now();
    operation = "publish_files";
    if (pruneRevoked()) mergeEligible();
    hooks?.onBeforePublish?.();
    publish(root, base, changes, rootId);
    const publish_ms = Date.now() - publishStart;
    if (proof) {
      proof.metrics = {
        prepare_ms, run_ms, collect_ms, publish_ms, files: base.size, bytes, mode,
        ...(scopedSubdir ? { scoped_subdir: true } : {}),
        ...(reusedWorkers > 0 ? { reused_workers: reusedWorkers } : {}),
      };
    }
    // Publishing is the commit point. A UI/reporting failure must not cause a
    // successful write to be replayed, or falsely claim the batch rolled back.
    if (git && proof) {
      try {
        proof.baseline=git.baseline;
        proof.protectExisting=false;
        proof.protectExternal=false;
        delete proof.externalChangeDetected;
        for (const path of git.protectedNames) {
          const file=base.get(path)!;
          proof.files.set(path,{stamp:file.stamp,hash:digest(file.bytes!),protected:true});
        }
        for (const [path,after] of changes) {
          if (!after) {
            proof.files.delete(path);
            continue;
          }
          const info=fileInfo(root,path);
          check(info);
          proof.files.set(path,{stamp:stamp(info),hash:digest(after.bytes)});
        }
      } catch {
        proof.files.clear();
        delete proof.baseline;
      }
    }
    if (receipt) reports.forEach((report,index)=>{
      if (!report) return;
      try { receipt(index,report); } catch { /* diagnostic receipt only */ }
    });
    try { hooks?.onPublished?.(reports.filter((r): r is NodeChanges => Boolean(r))); } catch { /* commit point already reached */ }
    return true;
  } catch (error) {
    if (signal.aborted) throw new DOMException("并行任务已取消。", "AbortError");
    if (!started) {
      if (proof?.externalChangeDetected) {
        throw new IsolationFailure(
          "检测到原项目在审核暂停期间发生外部改动或 Git 状态变化，已暂停写入以保护人工修改，请核对后再继续。",
          stage,
          operation,
          "external_change_detected",
          "EXTERNAL_CHANGE"
        );
      }
      if (proof) proof.serialReason=reason;
      return false;
    }
    if (error instanceof MergeConflict || error instanceof IsolationFailure) throw error;
    const { code, detail } = sanitizeErrorDetail(error);
    throw new IsolationFailure(conflict, stage, operation, detail, code, failingNode);
  } finally {
    if (disposable.size) await cleanup();
  }
}
