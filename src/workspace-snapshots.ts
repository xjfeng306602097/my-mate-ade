// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { existsSync, lstatSync, opendirSync, watch, type FSWatcher } from "node:fs";
import { join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { TurnCheckpoint, TurnCheckpoints } from "./turn-checkpoints.js";
import { Worker } from "node:worker_threads";

export type CaptureJob = {
  dataDir: string; root: string; workspace: string; session: string; sequence: number; boundary: number; turnId: string;
  monitored: boolean;
};

// Windows file and process clocks can disagree even when the final write
// preceded the reply. Only a monitored capture can resolve such a timestamp
// by rescanning. The parent still checks for changes at publication.
export function prepareWatchedCheckpoint(store: TurnCheckpoints, job: CaptureJob) {
  const { session, sequence, workspace, root, boundary, turnId } = job;
  let recheck = false;
  const cp = store.prepare(session, sequence, workspace, root, false, boundary, turnId,
    job.monitored ? () => { recheck = true; } : undefined);
  return verifyCheckpoint(store, job, cp, recheck);
}

export async function prepareWorkerCheckpoint(store: TurnCheckpoints, job: CaptureJob) {
  const {session, sequence, workspace, root, boundary, turnId} = job;
  let recheck = false;
  const cp = await store.prepareBackground(session, sequence, workspace, root, boundary, turnId,
    job.monitored ? () => { recheck = true; } : undefined);
  return verifyCheckpoint(store, job, cp, recheck);
}

function verifyCheckpoint(store: TurnCheckpoints, job: CaptureJob, cp: TurnCheckpoint | null, recheck: boolean) {
  if (!cp?.complete || !recheck) return cp;
  const {session, sequence, workspace, root, turnId} = job;
  const verified = store.prepare(session, sequence, workspace, root, false, Infinity, turnId, undefined, false);
  if (!verified?.complete || verified.storage !== cp.storage || verified.ignored_leaf_digest !== cp.ignored_leaf_digest || verified.ignored_inventory !== cp.ignored_inventory ||
      !isDeepStrictEqual(verified.files, cp.files) ||
      !isDeepStrictEqual(verified.ignored_paths?.slice().sort(), cp.ignored_paths?.slice().sort())) {
    cp.complete = false;
    cp.skipped_count++;
    cp.degrade_reason = "采集期间无法确认两次文件清单与内容一致，本轮文件快照不可用于回退。";
  }
  return cp;
}

const gitNoise = /^\.git[\\/](?:index\.lock$|(?:objects|refs|logs)(?:[\\/]|$))/;
const changed = "采集期间项目文件发生变化，本轮文件快照不可用于回退。";

// Inline capture is only for tiny non-Git projects. A background capture can
// also use a bounded metadata inventory, without reading file contents here.
function projectStamps(root: string, background = false) {
  // Include the root before the first enumeration. A deletion can otherwise
  // remove an entry before the first readdir, even in a synchronous capture.
  const top = lstatSync(root, { bigint: true });
  if (!background && existsSync(join(root, ".git"))) return;
  const stamp = (st: typeof top) => [st.dev, st.ino, st.mode, st.size, st.mtimeNs, st.ctimeNs].join("/");
  const stamps = new Map([[root, stamp(top)]]);
  let entries = 0, bytes = 0;
  const dirs = [root];
  while (dirs.length) {
    const current = dirs.pop()!;
    const dir = opendirSync(current);
    try {
      for (let item; (item = dir.readSync());) {
        if (++entries > (background ? 256 : 32)) return;
        const path = join(current, item.name);
        if (background && gitNoise.test(relative(root, path))) continue;
        const st = lstatSync(path, { bigint: true });
        stamps.set(path, stamp(st));
        if (st.isDirectory()) dirs.push(path);
        else if (!background && st.isFile() && (bytes += Number(st.size)) > 65536) return;
      }
    } finally { dir.closeSync(); }
  }
  return stamps;
}

// Snapshot work is serialized within a project. Other projects, read-only RPCs,
// and delivery of the completed reply remain independent of filesystem latency.
export class WorkspaceSnapshots {
  private readonly pending = new Map<string, Promise<void>>();
  private readonly sessions = new Map<string, Promise<void>>();
  private readonly workers = new Set<Worker>();
  private readonly activity = new Map<string, number>();
  generation(key: string) { return this.activity.get(key) ?? 0; }
  markWrite(key: string) { this.activity.set(key, this.generation(key) + 1); }

  private readonly writers = new Map<string, number>();
  private readonly watches = new Set<FSWatcher>();
  private stopped = false;

  writing(key: string) { return !!this.writers.get(key); }

  async withWriter<T>(key: string, invoke: () => Promise<T>) {
    this.markWrite(key);
    this.writers.set(key, (this.writers.get(key) ?? 0) + 1);
    try { return await invoke(); }
    finally {
      const count = this.writers.get(key)! - 1;
      if (count) this.writers.set(key, count);
      else this.writers.delete(key);
    }
  }

  constructor(private readonly dataDir: string, private readonly store: TurnCheckpoints, private readonly resolve?: (key: string) => string) {}

  finishSession(id: string) { return this.sessions.get(id); }
  current(key: string) { return this.pending.get(key); }

  async drain(key: string) {
    while (this.pending.has(key)) await this.pending.get(key);
  }

  enqueue(session: string, sequence: number, workspace: string, turnId: string) {
    if (!this.resolve || this.stopped) return;
    const root = this.resolve(workspace);
    let invalid = this.writing(workspace) ? "回合结束时同一项目还有任务运行，无法确认文件快照。" : undefined;
    // Install the guard before sizing the tree or publishing replyCompleted, including while
    // waiting for another capture. A timestamp scan alone misses deletions.
    let guard: FSWatcher | undefined;
    let baseline: Map<string, string> | undefined;
    let priorRemoved: Set<string> | undefined;
    const fail = () => { invalid ??= "无法持续监测项目变化，本轮文件快照不可用于回退。"; };
    try {
      guard = watch(root, { recursive: true, persistent: false }, (event, name) => {
        // Git may touch the refs and object directories on a read. Neither
        // participates in the worktree byte scan. Keep index and ignore rules.
        if (name && gitNoise.test(name)) return;
        // macOS can coalesce a write or unlink from before watch() with later events.
        // Defer known paths (and files already removed since the previous checkpoint)
        // to the full comparison in seal(). Unknown paths, watcher errors and trees
        // over the bound still fail closed.
        if (name && baseline) {
          const full = join(root, name);
          if (baseline.has(full)) return;
          if (priorRemoved?.has(full) && !lstatSync(full, { throwIfNoEntry: false })) return;
        }
        // Recursive ReadDirectoryChangesW can emit a directory change for
        // access-time metadata during enumeration. Never ignore a rename,
        // an absent path, or a directory modified after the turn boundary.
        if (event === "change" && name) {
          try {
            const st = lstatSync(join(root, name), { throwIfNoEntry: false });
            if (st?.isDirectory() && st.mtimeMs < job.boundary + 1) return;
          } catch { /* The path changed under the watcher. */ }
        }
        invalid ??= changed;
      });
      this.watches.add(guard);
      guard.once("error", fail);
    } catch { fail(); }
    // Establish the timestamp boundary only after watching, so a file change
    // between registration and the first scan cannot masquerade as clock skew.
    const job: CaptureJob = { dataDir: this.dataDir, session, sequence, workspace, root, turnId,
      boundary: Date.now(), monitored: !!guard && !invalid };
    const close = () => {
      if (guard) { this.watches.delete(guard); guard.close(); guard = undefined; }
    };
    const seal = () => {
      if (baseline) {
        try {
          if (!isDeepStrictEqual(projectStamps(root, true), baseline)) invalid ??= changed;
        } catch { fail(); }
      }
      close();
      return invalid;
    };
    try {
      const before = this.pending.has(workspace) ? undefined : projectStamps(root);
      if (before !== undefined) {
        const cp = prepareWatchedCheckpoint(this.store, job);
        if (cp) {
          if (!isDeepStrictEqual(projectStamps(root), before)) invalid ??= changed;
          this.store.publishCheckpoint(cp, invalid);
        }
        close();
        return;
      }
      // FSEvents may also deliver a deletion after the worker has finished.
      // Take the inventory before replyCompleted, while the guard is active.
      if (process.platform === "darwin" && job.monitored) {
        try {
          baseline = projectStamps(root, true);
          if (baseline) {
            const prior = this.store.list(session, true).at(-1);
            if (prior?.workspace_id === workspace) {
              const removed = new Set<string>();
              for (const rel of Object.keys(prior.files)) {
                const full = join(root, ...rel.split("/"));
                if (!baseline.has(full)) removed.add(full);
              }
              if (removed.size) priorRemoved = removed;
            }
          }
        } catch { fail(); }
      }
    } catch (error) {
      close();
      throw error;
    }
    const task = (this.pending.get(workspace) ?? Promise.resolve())
      .then(() => {
        if (!this.stopped && this.resolve?.(workspace) === root) return this.run(job, seal);
      })
      .catch(() => { console.warn("无法采集本轮文件快照，该轮仅支持会话回退。"); })
      .finally(() => {
        close();
        if (this.sessions.get(session) === task) this.sessions.delete(session);
        if (this.pending.get(workspace) === task) this.pending.delete(workspace);
      });
    this.pending.set(workspace, task);
    this.sessions.set(session, task);
  }

  private run(job: CaptureJob, seal: () => string | undefined) {
    return new Promise<void>((resolve, reject) => {
      const worker = new Worker(new URL("./checkpoint-worker.js", import.meta.url), {
        workerData: job, execArgv: process.execArgv.includes("--experimental-sqlite") ? ["--experimental-sqlite"] : [],
      });
      this.workers.add(worker);
      let saved = false;
      worker.on("message", message => {
        if (message === "prepared") {
          // Let pending filesystem events run before sealing the in-memory
          // result. The worker cannot publish on its own or after shutdown.
          setImmediate(() => {
            if (!this.stopped && this.workers.has(worker)) worker.postMessage({ invalid: seal() });
          });
        } else saved = message === true;
      });
      worker.once("error", () => { saved = false; });
      worker.once("exit", code => {
        this.workers.delete(worker);
        if (this.stopped || (code === 0 && saved)) resolve();
        else reject(new Error("checkpoint unavailable"));
      });
    });
  }

  stop() {
    this.stopped = true;
    for (const watcher of this.watches) watcher.close();
    this.watches.clear();
    for (const worker of this.workers) void worker.terminate();
  }
}
