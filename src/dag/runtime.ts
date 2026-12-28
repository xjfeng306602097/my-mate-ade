// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { AgentFailure } from "../agents/failure.js";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { watchChatIdle } from "../agents/chat-idle.js";
import { toolLabel } from "../agents/tool-activity.js";
import type { Entry } from "../agents/lifecycle.js";
import type { Turn } from "../agents/native.js";
import {
  detectExternalSerialEdits,
  IsolationFailure,
  recordSerialFileProof,
  restoreModifiedProtectedFiles,
  runIsolatedWrites,
  snapshotProtectedFiles,
  type IsolationPrepareProgress,
  type NodeSnapshotCapture,
  type WaveProof,
} from "./isolated-writes.js";
import { beginNodeChanges, type NodeChanges } from "./node-changes.js";

export const parallelism = 3;
export const validParallelism = (value:unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 8;
type Outcome = "completed" | "failed" | "interrupted" | "cancelled";
export type Reason = "error" | "timeout" | "pause" | "cancel" | "restart" | "shutdown" | "conflict";
export type CheckpointStage = "started" | "active" | "received" | "merging" | "merged" | Outcome;
export type Checkpoint = {
  stage: CheckpointStage;
  at: string;
  reason?: Reason;
  previous_stage?: CheckpointStage;
  uncertain?: boolean;
};
export type RecoveryState = {
  state: "dispatched" | "received" | "merged" | "awaiting_review" | "uncertain";
  reason: string;
  at: string;
  confirmed?: boolean;
  resolution?: "retry" | "keep_completed";
};
type RunRecord = {
  started_at: string;
  finished_at?: string;
  duration_ms?: number;
  recovered_at?: string;
  checkpoint?: Checkpoint;
  tools: Entry[];
};

export function mark(stage: Checkpoint["stage"], reason?: Reason, extra?: Pick<Checkpoint, "previous_stage" | "uncertain">): Checkpoint {
  return {
    stage,
    at: new Date().toISOString(),
    ...(reason && { reason }),
    ...(extra?.previous_stage && { previous_stage: extra.previous_stage }),
    ...(extra?.uncertain && { uncertain: true }),
  };
}

// All DAG variants use the same activity clock, including planning and review.
// Connection retries alone never extend an idle lease.
export function nodeClock(signal: AbortSignal) {
  const clock = watchChatIdle(signal);
  return {
    ...clock,
    observe(event: Parameters<Turn["onEvent"]>[0], attempt?: RunRecord) {
      if (clock.signal.aborted || event.retry || !(event.text || event.tool)) return;
      clock.progress(event);
      if (attempt) attempt.checkpoint = mark("active");
    },
  };
}

// A checkpoint records what was observed. It is never authority to replay a
// process or grant access, and never stores partial replies or provider IDs.
export function closeRun(record: RunRecord, outcome: Outcome, reason?: Reason, uncertain?: boolean) {
  const previous_stage = record.checkpoint?.stage;
  record.checkpoint = mark(outcome, reason, {
    ...(previous_stage && previous_stage !== outcome ? { previous_stage } : {}),
    ...(uncertain ? { uncertain: true } : {}),
  });
  if (reason === "restart") record.recovered_at = record.checkpoint.at;
  else {
    record.finished_at = record.checkpoint.at;
    const duration = Date.parse(record.finished_at) - Date.parse(record.started_at);
    if (duration >= 0) record.duration_ms = duration;
  }
  for (const entry of record.tools) {
    if (entry.tool?.status !== "pending" && entry.tool?.status !== "running") continue;
    entry.tool = { ...entry.tool, status: "unknown" };
    entry.text = toolLabel(entry.tool);
  }
}

// Both graph adapters pass a topologically ordered collection. Evaluate
// skipped parents immediately, and never admit a sibling past a human gate.
type Disposition = "ready" | "wait" | "skip" | "blocked";
export function schedule<T>(tasks: T[], disposition: (task: T) => Disposition,
    options: { barrier?: (task:T) => boolean; skip?: (task:T) => void } = {}) {
  const ready: T[] = [], blocked: T[] = [];
  let atBarrier = false;
  for (const task of tasks) {
    const state = disposition(task);
    const gate = options.barrier?.(task);
    if (state === "skip") { options.skip?.(task); continue; }
    if (state === "blocked") blocked.push(task);
    if (!atBarrier && state === "ready" && (!gate || !ready.length)) ready.push(task);
    if (gate) atBarrier = true;
  }
  return { ready, blocked };
}

type ChangeSummary = Pick<NodeChanges, "source" | "baseline" | "branch" | "truncated"> &
  { count: number; added: number; removed: number; conflicts?:number; unmerged?:true };
export type CandidateTest = {
  status: "passed" | "failed" | "unverified";
  batch: string;
  runner?: string;
  duration_ms: number;
  output: string;
};
export type ChangedNode = { changes?: NodeChanges | ChangeSummary; status: string; candidateTest?: CandidateTest };

// Public session snapshots expose counts. Diff bodies require node.changes,
// and only authorized handoffs receive the separate path/status projection.
export function readChanges(node?: ChangedNode): NodeChanges | undefined {
  if (!node || !["completed","failed"].includes(node.status) || !node.changes || !("entries" in node.changes)) return;
  return node.changes;
}

export function publicNode<T extends ChangedNode>(node:T): T {
  const {changes: _, candidateTest, ...fields} = node;
  // Do not display a previous attempt's test receipt during recovery or retry.
  const visible = node.status === "completed" && candidateTest ? {...fields, candidateTest} : fields;
  const changes = readChanges(node);
  if (!changes) return visible as T;
  const {source, baseline, branch, entries, truncated} = changes;
  const summary: ChangeSummary = {
    source, ...(baseline && {baseline}), ...(branch && {branch}), ...(truncated && {truncated}),
    ...(changes.unmerged && {unmerged:true as const,conflicts:changes.conflicts?.length ?? 0}),
    count:entries.length, added:0, removed:0,
  };
  for (const entry of entries) {
    summary.added += entry.added;
    summary.removed += entry.removed;
  }
  return { ...visible, changes:summary } as T;
}

// Host-only projection for an authorized handoff. Never include patches or conflict bodies.
export function summarized<T extends ChangedNode>(node:T): T {
  const changes = readChanges(node);
  const result = publicNode(node);
  if (!changes || changes.unmerged || !result.changes) return result;
  return { ...result, changes: { ...result.changes,
    items: changes.entries.map(({path, status}) => ({path, status})) } };
}

type Writer<T> = {
  proof: WaveProof;
  workspaceId: string;
  resolve: () => string;
  signal: AbortSignal;
  isolate: boolean;
  allowPlain: boolean;
  execute: (node:T, folder?: string, fallback?: boolean) => Promise<void>;
  /** Drain readers before any shared-directory execution or isolated publish. */
  beforeCommit?: () => Promise<void>;
  onBeforePublish?: (nodes: T[]) => void;
  onPublished?: (nodes: T[]) => void;
  onNodeSnapshot?: (node: T, snapshot: NodeSnapshotCapture) => void;
  onPrepareProgress?: (progress: IsolationPrepareProgress) => void;
  holdPublish?: boolean;
  requireCopy?: boolean;
  verifyCandidate?: (signal: AbortSignal, directory: string, index: number) =>
    Promise<{ passed: boolean; output: string; runner?: string; executed?: boolean }>;
  onCandidateFailed?: (node: T, error: unknown) => void;
  deferred?: (node:T,error:unknown)=>boolean;
  deferResult?: (node:T)=>boolean;
};

// Claim a wave, never two concurrent writers on the real checkout. A failed
// preparation may admit exactly one serial task. Once a worker has started a
// failure must reach the user; do not silently execute it a second time.
export async function writeBatch<T extends ChangedNode>(nodes:T[], options:Writer<T>) {
  const { signal, workspaceId, resolve, execute } = options;
  const root = resolve();
  const validate = () => {
    signal.throwIfAborted();
    if (resolve() !== root) throw new Error("Workspace changed");
  };
  const holdPublish = options.holdPublish === true;
  const isolate = options.requireCopy || holdPublish || (options.isolate && (nodes.length > 1 || existsSync(join(root, ".git"))));
  if (isolate) {
    const failedSet = new Set<number>();
    const verify = holdPublish && options.verifyCandidate;
    const batch = holdPublish ? randomUUID() : "";
    const isolated = await runIsolatedWrites(root, nodes.map(node => async folder => {
      validate();
      delete node.changes;
      delete node.candidateTest;
      await execute(node,folder);
      if (options.beforeCommit) await options.beforeCommit();
    }), signal, validate, holdPublish || options.allowPlain, (index,changes) => {
      nodes[index].changes = {...changes, workspaceId};
    }, options.proof, {
      holdPublish,
      onCandidateTest: verify ? async (index, materialize) => {
        const result: CandidateTest = {
          batch, status: "unverified", duration_ms: 0, output: "无法重建候选副本，未运行测试。",
        };
        const node = nodes[index];
        node.candidateTest = result;
        try {
          const folder = await materialize();
          if (!folder) {
            result.output = "方案改动了测试文件或工具配置，无法按原测试集比较。请单独复核。";
            return;
          }
          validate();
          const start = Date.now();
          const receipt = await verify(signal, folder, index);
          result.duration_ms = Math.max(0, Date.now() - start);
          result.runner = receipt.runner;
          result.output = receipt.output.length > 2000
            ? receipt.output.slice(0, 300) + "\n…\n" + receipt.output.slice(-1690)
            : receipt.output;
          if (receipt.executed !== false && typeof receipt.passed === "boolean" && receipt.output.trim())
            result.status = receipt.passed ? "passed" : "failed";
        } catch (error) {
          signal.throwIfAborted();
          const status = (error as {status?: number})?.status;
          if (status === 403) result.output = "测试未获桌面确认或授权已变化。";
          else if (status === 400) result.output = "未检测到匹配的项目测试工具。";
          // Test setup/authorization failures do not discard a valid candidate.
        }
      } : undefined,
      deferResult: index=>{
        if (!options.deferResult?.(nodes[index])) return false;
        failedSet.add(index);
        return true;
      },
      deferred: (index,error)=>{
        if (!options.deferred?.(nodes[index],error)) return false;
        failedSet.add(index);
        return true;
      },
      onCandidateFailed: options.onCandidateFailed
        ? (index, err) => {
            failedSet.add(index);
            options.onCandidateFailed!(nodes[index], err);
          }
        : (index) => { failedSet.add(index); },
      onBeforePublish: () => options.onBeforePublish?.(nodes.filter((_,i)=>!failedSet.has(i))),
      onPublished: () => options.onPublished?.(nodes.filter((_,i)=>!failedSet.has(i))),
      onNodeSnapshot: options.onNodeSnapshot ? (index, snap) => options.onNodeSnapshot!(nodes[index],
        batch ? { ...snap, candidateBatch: batch } : snap) : undefined,
      onPrepareProgress: options.onPrepareProgress,
    });
    if (isolated) return {isolated:true, executed:nodes.filter((_, idx) => !failedSet.has(idx))};
    if (options.requireCopy)
      throw new AgentFailure("账号仅获准在隔离副本中写入，未回退到主目录。"+(options.proof.serialReason || ""),"permission");
    if (holdPublish) {
      const detail = options.proof.serialReason || "同题多模型竞速需要可在独立副本中隔离执行的 Git 仓库或中小型项目目录。";
      throw new IsolationFailure(
        detail,
        "prepare",
        "hold_publish",
        detail,
        "TOURNAMENT_ISOLATION"
      );
    }
  }
  if (options.beforeCommit) await options.beforeCommit();
  validate();
  if (!isolate && options.proof.protectExternal) {
    const externalPaths = detectExternalSerialEdits(root, options.proof);
    if (externalPaths.length) {
      const preview = externalPaths.slice(0, 3).join("、") +
        (externalPaths.length > 3 ? ` 等 ${externalPaths.length} 个文件` : "");
      throw new IsolationFailure(
        `检测到原项目文件（${preview}）在审核暂停期间发生外部修改，已暂停写入以保护人工改动，请核对后再继续。`,
        "prepare",
        "verify_external_edits",
        "external_serial_edit",
        "EXTERNAL_CHANGE"
      );
    }
  }
  // Snapshot files the user explicitly locked via keep_current before serial execution.
  const protectedSnap = snapshotProtectedFiles(root, options.proof);
  const preservedProtected = new Map<string, { stamp: string; hash: string; protected: true; deleted?: true }>();
  for (const [p, entry] of options.proof.files) {
    if (entry.protected) preservedProtected.set(p, { ...entry, protected: true });
  }
  for (const [p, entry] of options.proof.serialFiles ?? []) {
    if (entry.protected) preservedProtected.set(p, { ...entry, protected: true });
  }
  // A serial writer may have changed any path. A later wave can start from
  // a clean Git tree, but cannot attribute arbitrary dirty files to itself.
  options.proof.files.clear();
  delete options.proof.baseline;
  options.proof.protectExternal = false;
  if (preservedProtected.size) {
    const map = options.proof.serialFiles ?? (options.proof.serialFiles = new Map());
    for (const [p, entry] of preservedProtected) map.set(p, entry);
  }
  if (isolate) options.proof.protectExisting=false;
  const node = nodes[0];
  delete node.changes;
  const finish = await beginNodeChanges(root);
  validate();
  await execute(node,undefined,isolate);
  validate();
  if (protectedSnap.size) {
    const violated = restoreModifiedProtectedFiles(root, protectedSnap);
    if (violated.length) {
      const preview = violated.slice(0, 3).join("、") + (violated.length > 3 ? ` 等 ${violated.length} 个文件` : "");
      throw new IsolationFailure(
        `检测到写入任务尝试修改已选择「保留当前内容」的文件（${preview}），已自动还原并暂停写入。`,
        "publish",
        "verify_protected_files",
        "protected_file_modified",
        "PROTECTED_FILE"
      );
    }
  }
  const changes = await finish();
  validate();
  if (changes) {
    node.changes = {...changes, workspaceId};
    recordSerialFileProof(root, changes.entries.map(e => e.path), options.proof);
  }
  return {isolated:false, executed:[node]};
}
