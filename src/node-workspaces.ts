// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import type { Suite } from "./tournament-suite.js";
import { randomUUID } from "node:crypto";
import { digest, planSelection, selectionLimit, type Selection } from "./tournament-selection.js";
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { AdeError } from "./agents/index.js";
import { safePart } from "./preview.js";

export type NodeWorkspaceSourceKind = "execution_snapshot" | "current_project_copy";

export type NodeWorkspaceRecord = {
  id: string;
  session_id: string;
  node_id: string;
  node_title: string;
  workspace_id: string;
  path: string;
  source_kind: NodeWorkspaceSourceKind;
  source_label: string;
  baseline_hash?: string;
  branch?: string;
  node_changed_files?: string[];
  snapshot_dir?: string;
  created_at: string;
  last_accessed_at: string;
  files_count: number;
  size_bytes: number;
  status: "active" | "idle" | "released";
  active_processes: number;
  unmerged_changes: string[];
};

type SnapshotRecord = {
  id: string;
  session_id: string;
  node_id: string;
  node_title: string;
  workspace_id: string;
  dir: string;
  patch_dir?: string;
  complete?: boolean;
  tree_hashes?: Record<string, string>;
  original_suite?: Array<[string,string,number]>;
  patch_entries?: Array<{ path: string; base: string | null; target: string | null; mode?: number }>;
  baseline_hash?: string;
  branch?: string;
  changed_files: string[];
  files_count: number;
  size_bytes: number;
  captured_at: string;
};

const MAX_COPY_FILES = 2000;
const MAX_COPY_BYTES = 64 * 1024 * 1024;
const skipDir = /^(?:\.git|node_modules|\.playwright|(?:preview[-_])?(?:browser|chrome|chromium|edge)[-_](?:temp|profile))$/i;

export class NodeWorkspaces {
  private readonly storeDir: string;
  private readonly snapshotDir: string;
  private readonly indexFile: string;
  private readonly snapIndexFile: string;
  private readonly records = new Map<string, NodeWorkspaceRecord>();
  private readonly snapshots = new Map<string, SnapshotRecord>();
  private readonly liveProcs = new Map<string, number>();

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const root = realpathSync(dataDir);
    this.storeDir = join(root, "retained-workspaces");
    this.snapshotDir = join(this.storeDir, "snapshots");
    mkdirSync(this.snapshotDir, { recursive: true, mode: 0o700 });
    this.indexFile = join(root, "node-workspaces.json");
    this.snapIndexFile = join(root, "node-snapshots.json");
    this.load();
  }

  private snapKey(sessionId: string, nodeId: string) {
    return `${sessionId}::${nodeId}`;
  }

  private load() {
    try {
      if (existsSync(this.indexFile)) {
        const parsed = JSON.parse(readFileSync(this.indexFile, "utf8"));
        if (parsed?.version === 1 && Array.isArray(parsed.items)) {
          for (const item of parsed.items as NodeWorkspaceRecord[]) {
            if (!item?.id || !item.path) continue;
            if (!this.isManagedPath(item.path)) continue;
            item.active_processes = 0;
            item.source_kind ??= "current_project_copy";
            item.source_label ??= item.source_kind === "execution_snapshot"
              ? "节点执行历史快照（含基线与该节点自身改动）"
              : "当前项目副本（无历史隔离快照证据）";
            this.records.set(item.id, item);
          }
        }
      }
    } catch {
      /* corrupt index never risks user folders */
    }
    try {
      if (existsSync(this.snapIndexFile)) {
        const parsed = JSON.parse(readFileSync(this.snapIndexFile, "utf8"));
        if (parsed?.version === 1 && Array.isArray(parsed.items)) {
          for (const snap of parsed.items as SnapshotRecord[]) {
            if (!snap?.id || !snap.dir || !this.isManagedPath(snap.dir)) continue;
            if (!existsSync(snap.dir)) continue;
            this.snapshots.set(this.snapKey(snap.session_id, snap.node_id), snap);
          }
        }
      }
    } catch {
      /* ignore corrupt snapshot index */
    }
  }

  private save() {
    const temp = this.indexFile + "." + randomUUID() + ".tmp";
    const data = JSON.stringify({ version: 1, items: [...this.records.values()] });
    try {
      writeFileSync(temp, data, { flag: "wx", mode: 0o600, flush: true });
      renameSync(temp, this.indexFile);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  private saveSnapshots() {
    const temp = this.snapIndexFile + "." + randomUUID() + ".tmp";
    const data = JSON.stringify({ version: 1, items: [...this.snapshots.values()] });
    try {
      writeFileSync(temp, data, { flag: "wx", mode: 0o600, flush: true });
      renameSync(temp, this.snapIndexFile);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  private isManagedPath(candidate: string) {
    try {
      const rel = relative(this.storeDir, candidate);
      return Boolean(rel) && !rel.startsWith("..") && !rel.includes(":") && !relative(this.storeDir, realpathSync(this.storeDir));
    } catch {
      return false;
    }
  }

  private copyTree(srcRoot: string, dstRoot: string): { files: number; bytes: number } {
    let files = 0, bytes = 0;
    const walk = (relDir: string, depth: number) => {
      if (depth > 32) throw new AdeError(413, "项目目录层级超限，无法创建完整副本。");
      const srcDir = relDir ? join(srcRoot, relDir) : srcRoot;
      const dstDir = relDir ? join(dstRoot, relDir) : dstRoot;
      mkdirSync(dstDir, { recursive: true, mode: 0o700 });
      for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        if (!safePart(entry.name)) continue;
        if (entry.isDirectory()) {
          if (skipDir.test(entry.name)) continue;
          walk(relDir ? join(relDir, entry.name) : entry.name, depth + 1);
        } else if (entry.isFile()) {
          const srcFile = join(srcDir, entry.name);
          const st = lstatSync(srcFile);
          if (files >= MAX_COPY_FILES || bytes + st.size > MAX_COPY_BYTES)
            throw new AdeError(413, "项目副本超过 2000 个文件或 64 MiB，已取消创建。");
          copyFileSync(srcFile, join(dstDir, entry.name));
          files++;
          bytes += st.size;
        }
      }
    };
    walk("", 0);
    return { files, bytes };
  }

  private scanChanges(wsRoot: string, baselineRoot: string): string[] {
    const changed: string[] = [];
    const walk = (relDir: string, depth: number) => {
      if (depth > 20 || changed.length >= 100) return;
      const cur = relDir ? join(wsRoot, relDir) : wsRoot;
      if (!existsSync(cur)) return;
      for (const entry of readdirSync(cur, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || !safePart(entry.name)) continue;
        const rel = relDir ? relDir + "/" + entry.name : entry.name;
        if (entry.isDirectory()) {
          if (skipDir.test(entry.name)) continue;
          walk(rel, depth + 1);
        } else if (entry.isFile()) {
          const dstPath = join(wsRoot, rel);
          const origPath = join(baselineRoot, rel);
          if (!existsSync(origPath)) {
            changed.push(rel);
          } else {
            const a = readFileSync(dstPath);
            const b = readFileSync(origPath);
            if (!a.equals(b)) changed.push(rel);
          }
        }
      }
    };
    walk("", 0);
    return changed;
  }

  /**
   * Capture a node's true execution snapshot (its wave baseline + ONLY its own changes)
   * right before disposable isolated worktrees are cleaned up (R07).
   */
  captureExecutionSnapshot(input: {
    session_id: string;
    node_id: string;
    node_title: string;
    workspace_id: string;
    baseline_hash?: string;
    branch?: string;
    changed_files: string[];
    files: Map<string, Buffer>;
    patch_files?: Map<string, Buffer>;
    full_snapshot: boolean;
    original_suite?: Suite;
    patch_modes: Record<string, number>;
    deleted_files?: string[];
    base_hashes?: Record<string, string | null>;
  }): SnapshotRecord | undefined {
    const key = this.snapKey(input.session_id, input.node_id);
    const prev = this.snapshots.get(key);
    const id = "snap_" + randomUUID().replaceAll("-", "");
    const dir = join(this.snapshotDir, id);
    const suiteDir = join(this.snapshotDir, id + "_suite");
    const patchDir = input.patch_files ? join(this.snapshotDir, id + "_patch") : undefined;
    let filesCount = 0, sizeBytes = 0;
    const treeHashes: Record<string, string> = Object.create(null);
    const entries: NonNullable<SnapshotRecord["patch_entries"]> = [];
    const deleted = new Set(input.deleted_files);
    const changed = new Set(input.changed_files);
    const patch = input.patch_files;
    if (!patch || !patchDir || !input.base_hashes || changed.size !== input.changed_files.length ||
        changed.size !== deleted.size + patch.size || changed.size > 256)
      throw new AdeError(409, "候选变更清单不完整或超过 256 个文件。");
    let patchSize = 0;
    for (const path of changed) {
      const bytes = patch.get(path);
      const base = input.base_hashes[path];
      if (!path.split("/").every(safePart) || (base !== null && !/^[a-f0-9]{64}$/.test(base)) ||
          deleted.has(path) === Boolean(bytes) || (deleted.has(path) && base === null))
        throw new AdeError(409, "候选变更包含受限路径或缺少文件记录。");
      patchSize += bytes?.length ?? 0;
      if (patchSize > selectionLimit) throw new AdeError(413, "候选补丁超过 96 MiB，请拆分任务后重试。");
      entries.push({ path, base, target: bytes ? digest(bytes) : null, mode: input.patch_modes[path] });
    }
    const complete = input.full_snapshot && input.files.size <= MAX_COPY_FILES &&
      [...input.files].every(([name]) => name.split("/").every(safePart)) &&
      [...input.files.values()].reduce((sum, buf) => sum + buf.length, 0) <= MAX_COPY_BYTES;
    try {
      mkdirSync(dir, { mode: 0o700 });
      mkdirSync(patchDir, { mode: 0o700 });
      if (complete) for (const [path, buf] of input.files) {
        const target = join(dir, path);
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        writeFileSync(target, buf, { mode: 0o600, flag: "wx" });
        treeHashes[path] = digest(buf);
        filesCount++;
        sizeBytes += buf.length;
      }
      for (const [path, buf] of patch) {
        const target = join(patchDir, path);
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        writeFileSync(target, buf, { mode: 0o600, flag: "wx" });
      }
      const suite: SnapshotRecord["original_suite"] = [];
      if (input.original_suite?.size) {
        mkdirSync(suiteDir, {mode:0o700});
        for (const [path, {bytes,mode}] of input.original_suite) {
          if (!path.split("/").every(safePart)) throw new AdeError(409,"原始验收路径不安全。");
          writeFileSync(join(suiteDir,String(suite.length)),bytes,{flag:"wx",mode:0o600});
          suite.push([path,digest(bytes),mode]);
        }
      }
      const record: SnapshotRecord = {
        ...(suite.length && {original_suite:suite}),
        id,
        session_id: input.session_id,
        node_id: input.node_id,
        node_title: input.node_title.slice(0, 100),
        workspace_id: input.workspace_id,
        dir,
        patch_dir: patchDir, complete, patch_entries: entries,
        ...(complete && { tree_hashes: treeHashes }),
        ...(input.baseline_hash ? { baseline_hash: input.baseline_hash } : {}),
        ...(input.branch ? { branch: input.branch } : {}),
        changed_files: [...changed],
        files_count: filesCount,
        size_bytes: sizeBytes,
        captured_at: new Date().toISOString(),
      };
      this.snapshots.set(key, record);
      const oldest = this.snapshots.size > 48
        ? [...this.snapshots.entries()].find(([k]) => k !== key) : undefined;
      if (oldest) this.snapshots.delete(oldest[0]);
      try { this.saveSnapshots(); }
      catch (error) {
        if (prev) this.snapshots.set(key, prev);
        else this.snapshots.delete(key);
        if (oldest) this.snapshots.set(...oldest);
        throw error;
      }
      for (const stale of [prev, oldest?.[1]]) {
        if (!stale || !/^snap_[a-f0-9]{32}$/.test(stale.id)) continue;
        for (const path of [stale.dir, stale.patch_dir, join(this.snapshotDir,stale.id + "_suite")]) {
          if (!path || ![stale.id, stale.id + "_patch", stale.id + "_suite"].some(name => path === join(this.snapshotDir, name))) continue;
          try { rmSync(path, { recursive: true, force: true }); } catch { /* Indexed snapshot already committed. */ }
        }
      }
      return record;
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      rmSync(patchDir, { recursive: true, force: true });
      rmSync(suiteDir, { recursive: true, force: true });
      throw error;
    }
  }

  originalSuite(session:string, workspace:string, node:{id:string; snapshotDigest?:string}):Suite | undefined {
    const snap = this.snapshots.get(this.snapKey(session,node.id));
    if (!snap?.original_suite || snap.workspace_id !== workspace || !/^snap_[a-f0-9]{32}$/.test(snap.id) ||
        digest(JSON.stringify(snap)) !== node.snapshotDigest) return;
    const dir = join(this.snapshotDir,snap.id + "_suite");
    try {
      if (!this.isManagedPath(dir) || relative(dir,realpathSync.native(dir))) return;
      const suite:Suite = new Map();
      for (const [index,[name,hash,mode]] of snap.original_suite.entries()) {
        const path = join(dir,String(index)), info = lstatSync(path);
        if (!name.split("/").every(safePart) || !info.isFile() || info.nlink !== 1 || info.size > 32*1024*1024) return;
        const bytes = readFileSync(path);
        if (hash !== digest(bytes)) return;
        suite.set(name,{bytes,mode});
      }
      return suite;
    } catch { return; }
  }

  selection(input: Selection & {
    node_id?: string; candidates: { id: string; snapshotDigest?: string }[]; picks?: unknown;
  }) {
    const choices = new Map<string, Map<string, NonNullable<SnapshotRecord["patch_entries"]>[number] & { dir: string; source: string }>>();
    let found = false;
    if (input.node_id) for (const node of input.candidates) {
      const snap = this.snapshots.get(this.snapKey(input.session_id, node.id));
      if (!snap?.patch_dir || !snap.patch_entries || snap.workspace_id !== input.workspace_id ||
          !this.isManagedPath(snap.patch_dir) || digest(JSON.stringify(snap)) !== node.snapshotDigest) continue;
      if (node.id === input.node_id) found = true;
      for (const entry of snap.patch_entries) {
        const sources = choices.get(entry.path) ?? new Map();
        sources.set(node.id, { ...entry, dir: snap.patch_dir, source: node.id });
        choices.set(entry.path, sources);
      }
    }
    if (input.node_id && !found) throw new AdeError(409, "候选快照已过期或缺少完整性记录，无法采纳，请重新竞速。");
    const selected = new Map<string, string>();
    if (input.picks !== undefined) {
      if (!Array.isArray(input.picks) || input.picks.length > 256 || !input.node_id)
        throw new AdeError(400, "请选择不超过 256 个候选文件。");
      for (const pick of input.picks) {
        if (!pick || typeof pick.path !== "string" || selected.has(pick.path) ||
            typeof pick.node_id !== "string" || !choices.get(pick.path)?.has(pick.node_id))
          throw new AdeError(400, "无法确认文件所属的候选方案。");
        selected.set(pick.path, pick.node_id);
      }
      if (![...selected.values()].includes(input.node_id))
        throw new AdeError(400, "请至少保留当前方案中的一个文件，或从其他方案发起采纳。");
    } else if (input.node_id) {
      for (const [path, sources] of choices) if (sources.has(input.node_id)) selected.set(path, input.node_id);
    }
    const entries = [...selected].map(([path, node]) => choices.get(path)!.get(node)!);
    const plan = planSelection(this.storeDir, input, input.node_id ? {node: input.node_id, entries} : undefined);
    return { ...plan, preview: { ...plan.preview,
      files: [...choices].map(([path, sources]) => ({
        path, sources: [...sources.keys()], selected: selected.get(path) ?? "",
      })),
    } };
  }

  // Read only immutable, complete execution snapshots. A retained workspace
  // may have been edited by a user, so it cannot supply acceptance evidence.
  previewTree(session:string,node:string,workspace:string,expected:string) {
    const snap=this.snapshots.get(this.snapKey(session,node));
    const missing=()=>new AdeError(409,"候选执行快照已过期、不完整或内容已变化，无法安全预览。");
    if (!snap?.complete || !snap.tree_hashes || snap.workspace_id!==workspace ||
        snap.session_id!==session || snap.node_id!==node || digest(JSON.stringify(snap))!==expected ||
        snap.dir!==join(this.snapshotDir,snap.id) || !this.isManagedPath(snap.dir) ||
        !existsSync(snap.dir) || relative(snap.dir,realpathSync.native(snap.dir))) throw missing();
    const files=new Map<string,Buffer>();
    let size=0;
    try {
      for (const [path,hash] of Object.entries(snap.tree_hashes)) {
        const parts=path.split("/");
        if (files.size>=MAX_COPY_FILES || !parts.every(safePart)) throw missing();
        const file=join(snap.dir,...parts), stat=lstatSync(file);
        if (!stat.isFile() || stat.nlink!==1 || relative(file,realpathSync.native(file)) ||
            size+stat.size>MAX_COPY_BYTES) throw missing();
        const bytes=readFileSync(file);
        if (bytes.length!==stat.size || digest(bytes)!==hash) throw missing();
        size+=bytes.length;
        files.set(path,bytes);
      }
    } catch { throw missing(); }
    if (size!==snap.size_bytes || files.size!==snap.files_count) throw missing();
    return {files,hash:digest(JSON.stringify(Object.entries(snap.tree_hashes).sort(([a],[b])=>a<b?-1:a>b?1:0)))};
  }

  retain(input: {
    session_id: string;
    node_id: string;
    node_title: string;
    workspace_id: string;
    source_root: string;
    snapshot_digest?: string;
    require_snapshot?: boolean;
  }): NodeWorkspaceRecord {
    const snap = this.snapshots.get(this.snapKey(input.session_id, input.node_id));
    const useSnapshot = Boolean(snap?.complete && snap.tree_hashes && snap.workspace_id === input.workspace_id &&
      existsSync(snap.dir) && this.isManagedPath(snap.dir) && !relative(snap.dir, realpathSync.native(snap.dir)) &&
      (!input.snapshot_digest || digest(JSON.stringify(snap)) === input.snapshot_digest));
    if (!useSnapshot && input.require_snapshot)
      throw new AdeError(409, "该候选仅保留补丁或完整快照已过期，无法还原独立验证工作区。");
    // Re-enter existing retained workspace if present and not released!
    for (const existing of this.records.values()) {
      if (existing.session_id === input.session_id && existing.node_id === input.node_id && existing.status !== "released") {
        if (existsSync(existing.path) && this.isManagedPath(existing.path) &&
            (!input.require_snapshot || existing.snapshot_dir === snap?.dir)) {
          const compareBase = existing.source_kind === "execution_snapshot" && existing.snapshot_dir && existsSync(existing.snapshot_dir)
            ? existing.snapshot_dir
            : input.source_root;
          existing.last_accessed_at = new Date().toISOString();
          existing.unmerged_changes = this.scanChanges(existing.path, compareBase);
          existing.active_processes = this.liveProcs.get(existing.id) ?? 0;
          this.save();
          return structuredClone(existing);
        }
      }
    }
    const id = "nw_" + randomUUID().replaceAll("-", "");
    const targetDir = join(this.storeDir, id);
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });

    let stats;
    try {
      stats = this.copyTree(useSnapshot ? snap!.dir : input.source_root, targetDir);
      if (useSnapshot && (stats.files !== snap!.files_count || stats.bytes !== snap!.size_bytes ||
          Object.entries(snap!.tree_hashes!).some(([path, hash]) => !path.split("/").every(safePart) ||
            digest(readFileSync(join(targetDir, path))) !== hash)))
        throw new AdeError(409, "历史快照校验未通过，无法创建独立验证工作区。");
    } catch (error) {
      rmSync(targetDir, { recursive: true, force: true });
      throw error;
    }
    const now = new Date().toISOString();
    const record: NodeWorkspaceRecord = {
      id,
      session_id: input.session_id,
      node_id: input.node_id,
      node_title: input.node_title.slice(0, 100),
      workspace_id: input.workspace_id,
      path: targetDir,
      source_kind: useSnapshot ? "execution_snapshot" : "current_project_copy",
      source_label: useSnapshot
        ? "节点执行历史快照（含基线与该节点自身改动）"
        : "当前项目副本（无历史隔离快照证据）",
      ...(useSnapshot && snap!.baseline_hash ? { baseline_hash: snap!.baseline_hash } : {}),
      ...(useSnapshot && snap!.branch ? { branch: snap!.branch } : {}),
      ...(useSnapshot ? { node_changed_files: [...snap!.changed_files], snapshot_dir: snap!.dir } : {}),
      created_at: now,
      last_accessed_at: now,
      files_count: stats.files,
      size_bytes: stats.bytes,
      status: "idle",
      active_processes: 0,
      unmerged_changes: [],
    };
    this.records.set(id, record);
    this.save();
    return structuredClone(record);
  }

  setActiveProcesses(id: string, count: number) {
    const rec = this.records.get(id);
    if (!rec || rec.status === "released") throw new AdeError(404, "未找到持久工作区。");
    const safe = Math.max(0, Math.floor(count));
    this.liveProcs.set(id, safe);
    rec.active_processes = safe;
    rec.status = safe > 0 ? "active" : "idle";
    this.save();
  }

  list(resolveSource?: (workspaceId: string) => string | undefined): NodeWorkspaceRecord[] {
    const out: NodeWorkspaceRecord[] = [];
    for (const rec of this.records.values()) {
      if (rec.status === "released") continue;
      const compareBase = rec.source_kind === "execution_snapshot" && rec.snapshot_dir && existsSync(rec.snapshot_dir)
        ? rec.snapshot_dir
        : resolveSource?.(rec.workspace_id);
      if (compareBase && existsSync(rec.path) && this.isManagedPath(rec.path)) {
        rec.unmerged_changes = this.scanChanges(rec.path, compareBase);
      }
      rec.active_processes = this.liveProcs.get(rec.id) ?? 0;
      out.push(structuredClone(rec));
    }
    return out.sort((a, b) => b.last_accessed_at.localeCompare(a.last_accessed_at));
  }

  release(id: string, sourceRoot?: string, force = false): { released: true; id: string } {
    const rec = this.records.get(id);
    if (!rec || rec.status === "released") throw new AdeError(404, "未找到持久工作区。");
    if (!this.isManagedPath(rec.path))
      throw new AdeError(403, "工作区路径归属校验失败，已拒绝删除以保护用户目录。");
    const procs = this.liveProcs.get(id) ?? 0;
    if (procs > 0)
      throw new AdeError(409, "该工作区仍有 " + procs + " 个活动进程，请先结束进程后再释放。");
    const compareBase = rec.source_kind === "execution_snapshot" && rec.snapshot_dir && existsSync(rec.snapshot_dir)
      ? rec.snapshot_dir
      : sourceRoot;
    const changes = compareBase && existsSync(rec.path) ? this.scanChanges(rec.path, compareBase) : rec.unmerged_changes;
    rec.unmerged_changes = changes;
    if (changes.length > 0 && !force)
      throw new AdeError(409, "工作区存在 " + changes.length + " 处未合并改动（" + changes.slice(0, 3).join("、") + "），请先核对或明确确认强制释放。");
    rmSync(rec.path, { recursive: true, force: true, maxRetries: 3 });
    rec.status = "released";
    rec.unmerged_changes = [];
    this.liveProcs.delete(id);
    this.save();
    return { released: true, id };
  }
}
