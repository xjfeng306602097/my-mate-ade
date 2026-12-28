// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { RewindFilePreview, RewindJournal } from "./turn-checkpoints.js";

export function availableCheckpoints(dataDir: string, workspaceId?: string) {
  if (!workspaceId) return [];
  const dir = join(dataDir, "git-checkpoints", workspaceId);
  try {
    const files = readdirSync(dir).filter(f => f.endsWith(".json"));
    return files.map(f => {
      try {
        const data = JSON.parse(readFileSync(join(dir, f), "utf8"));
        return {
          id: String(data.id),
          at: String(data.at),
          title: String(data.title || ""),
          files: Array.isArray(data.files) ? data.files.map((pair: unknown) => Array.isArray(pair) ? String(pair[0]) : "") : [],
        };
      } catch { return null; }
    }).filter((x): x is { id: string; at: string; title: string; files: string[] } => Boolean(x))
      .sort((a, b) => b.at.localeCompare(a.at));
  } catch {
    return [];
  }
}

export type ScanJob = {
  dataDir: string; workspace: string; root: string; id: string; cut: number;
  pending: RewindJournal | null;
};

export type ScanResult = {
  points: ReturnType<typeof availableCheckpoints>;
  files: RewindFilePreview;
};

// Share only identical in-flight scans. No finished ticket or client access
// decision is retained. Bound the number of readers even across devices.
export class RewindPreviews {
  private readonly active = new Map<string, { worker: Worker; promise: Promise<ScanResult> }>();
  private stopped = false;

  scan(job: ScanJob, revision: number, generation: number) {
    const key = JSON.stringify([job.id, revision, job.cut, job.workspace, job.root, generation, job.pending?.op_id]);
    const shared = this.active.get(key);
    if (shared) return shared.promise;
    if (this.stopped || this.active.size >= 3) throw new Error("preview unavailable");
    const worker = new Worker(new URL("./rewind-preview-worker.js", import.meta.url), {
      workerData: job, execArgv: process.execArgv.includes("--experimental-sqlite") ? ["--experimental-sqlite"] : [],
    });
    const promise = new Promise<ScanResult>((resolve, reject) => {
      let result: ScanResult | undefined;
      worker.once("message", value => { result = value; });
      worker.once("error", reject);
      worker.once("exit", code => {
        this.active.delete(key);
        if (code === 0 && result && !this.stopped) resolve(result);
        else reject(new Error("preview interrupted"));
      });
    });
    this.active.set(key, {worker, promise});
    return promise;
  }

  stop() {
    this.stopped = true;
    for (const {worker} of this.active.values()) void worker.terminate();
  }
}
