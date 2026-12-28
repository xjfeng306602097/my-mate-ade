// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
/**
 * Open-Core Orchestrator Service Provider Interface (SPI v1).
 *
 * Defines the strict boundary between the open-source ADE Core (sessions,
 * workbench, permissions, E2EE mobile relay, adapters, MCP, hooks, plugins)
 * and the closed-source DAG multi-agent orchestration engine.
 *
 * Proprietary DAG engines (in-process private bundle, external plugin module,
 * or future Rust/Go sidecar / cloud control plane adapter) implement this
 * contract without requiring changes to the open-source core.
 */
import type { AdapterStore, AgentAdapter } from "./adapters.js";
import type { AgentDefaults } from "./agent-defaults.js";
import type { ClaudeRoute } from "./agents/claude-route.js";
import { AdeError, type SessionUpdate } from "./agents/common.js";
import type { Provider } from "./agents/discovery.js";
import type { Entry, EntryAttachment } from "./agents/lifecycle.js";
import type { ModelCache } from "./agents/model-cache.js";
import type { Run } from "./agents/native.js";
import type { TestRunner } from "./project-tests.js";
import type { Suite, WinnerTest } from "./tournament-suite.js";
import type { Usage } from "./usage/summary.js";

export const ORCHESTRATOR_SPI_PROTOCOL = "spi-v1" as const;

export const COMMUNITY_DAG_UNAVAILABLE_MESSAGE =
  "DAG 多 Agent 编排引擎未安装（当前为开源 Community 版本）。如需使用多 Agent DAG 编排、竞速与 CI 归因返工，请安装闭源 Orchestrator 引擎插件或使用完整版。";

export type Budget = { calls?: number; seconds?: number; tokens?: number };
export type Spent = { calls: number; ms: number; tokens: number; unknown: number; asOf?: number };

export type OrchestratorEdition = "community" | "full";
export type OrchestratorTransport = "none" | "in-process" | "external-module" | "sidecar";

export type OrchestratorEngineInfo = {
  loaded: boolean;
  edition: OrchestratorEdition;
  protocol: typeof ORCHESTRATOR_SPI_PROTOCOL;
  transport: OrchestratorTransport;
  name: string;
  version?: string;
};

export type OrchestratorCapabilities = {
  team_supported: boolean;
  team_dag: boolean;
  team_auto: boolean;
  team_review: boolean;
  team_steer: boolean;
  team_parallel: boolean;
  team_limits: boolean;
  team_controls: boolean;
  team_preview: boolean;
  team_retry_reviewer: boolean;
  team_review_routes: boolean;
  team_access: boolean;
  team_diagnostics: boolean;
  team_recovery: boolean;
  team_mailbox: boolean;
  team_replan: boolean;
  team_delegation: boolean;
  team_replay: boolean;
  tournament_dedup: boolean;
  tournament_verification: boolean;
  ci_rework_supported: boolean;
  node_workspaces: boolean;
};

export type NodeChange = {
  path: string;
  status: "A" | "D" | "M";
  added: number;
  removed: number;
  diff: string;
  binary?: true;
  truncated?: true;
};

export type ConflictItem = {
  path: string;
  base: string | null;
  candidate: string | null;
  peers: { index: number; title?: string; candidate: string | null }[];
  local: boolean;
};

export type NodeChanges = {
  workspaceId?: string;
  source: "worktree" | "copy" | "workspace";
  baseline?: string;
  branch?: string;
  entries: NodeChange[];
  truncated?: true;
  unmerged?: true;
  conflicts?: ConflictItem[];
};

export type ProofCandidateFile = {
  path: string;
  source: "prior_node" | "working_tree" | "both";
  status: string;
  node_ids?: string[];
};

export type WaveProof = {
  baseline?: string;
  files: Map<string, unknown>;
  protectExisting?: boolean;
  protectExternal?: boolean;
  externalChangeDetected?: boolean;
  missingProof?: boolean;
  serialFiles?: Map<string, unknown>;
  serialReason?: string;
  excludedFolders?: number;
  metrics?: Record<string, number>;
};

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

export type TeamTarget = { provider: Provider; model?: string; effort?: string };
export type TeamCandidate = TeamTarget & { label?: string; readonly?: boolean };
export type TeamCatalog = (signal: AbortSignal, useDefaults?: boolean) => Promise<TeamCandidate[]>;
export type EffortLookup = (provider: Provider, model?: string) => readonly string[] | undefined;
export type SteerHandler = (prompt: string, attempt: number, delivery: string, commit: () => void) => void;

export type TeamAttempt = {
  reviewRevision?: number;
  attempt: number;
  provider: Provider | "host";
  model?: string;
  started_at: string;
  finished_at?: string;
  duration_ms?: number;
  status: "running" | "completed" | "failed" | "interrupted";
  tools: Entry[];
  usage?: Usage;
  [key: string]: unknown;
};

export type TeamStep = {
  id: string;
  kind: "plan" | "write" | "inspect" | "test" | "review";
  title: string;
  provider: Provider | "host";
  model?: string;
  effort?: string;
  mode?: string;
  status: "pending" | "skipped" | "running" | "completed" | "failed" | "interrupted";
  userSkipped?: true;
  isolated?: boolean;
  accountWait?: string;
  summary: string;
  round: number;
  depends_on: string[];
  instruction?: string;
  attempts: TeamAttempt[];
  messages?: Array<{
    role: "user" | "assistant";
    text: string;
    steering?: string;
    attempt?: number;
    provider?: Provider;
    superseded?: true;
  }>;
  changes?: NodeChanges;
  snapshotDigest?: string;
  patchGroup?: string;
  snapshotCount?: number;
  snapshotComplete?: boolean;
  [key: string]: unknown;
};

export type TeamOptions = {
  budget?: Budget;
  testRunner?: TestRunner | "auto";
  parallelism?: number;
  writer?: TeamTarget;
  reviewer?: TeamTarget;
  auto?: boolean;
  test?: boolean;
  independentReview?: boolean;
  orchestration?: "dag";
  agents?: TeamTarget[];
  isolate?: boolean;
  parallelWrites?: boolean;
  routing?: "auto";
  confirmPlan?: boolean;
  reviewPolicy?: "auto" | "key" | "all";
  useAgentDefaults?: boolean;
  blueprintMode?: "strict" | "replan";
  blueprint?: Record<string, unknown>;
  tournament?: boolean;
  blindReview?: boolean;
  [key: string]: unknown;
};

export type TeamSnapshot = {
  orchestration?: "dag";
  routing?: "auto";
  blueprintMode?: "strict" | "replan";
  isolate?: boolean;
  parallelWrites?: boolean;
  reviewPolicy?: "auto" | "key" | "all";
  fullAccess?: true;
  test?: boolean;
  testRunner?: TestRunner | "auto";
  budget?: Budget;
  spent?: Spent;
  budgetStop?: keyof Budget;
  lead: TeamTarget;
  writer?: TeamTarget;
  reviewer: TeamTarget;
  goal: string;
  phase:
    | "analyzing"
    | "planned"
    | "implementing"
    | "testing"
    | "reviewing"
    | "needs_fix"
    | "ready"
    | "accepted"
    | "paused"
    | "cancelled"
    | "blocked"
    | "awaiting_review";
  reviewId?: string;
  round: number;
  criteria: Array<{
    id: string;
    title: string;
    status: "pending" | "passed" | "failed" | "blocked" | "unverified" | "manual";
    evidence: string;
    [key: string]: unknown;
  }>;
  steps: TeamStep[];
  amendments: Array<{ round: number; prompt: string; scope: "patch" | "check" }>;
  replanRound?: number;
  autoRepairs: number;
  ciRetries?: number;
  error?: string;
  proofConfirmation?: {
    reason: string;
    mode: "serial" | "parallel";
    detected_at: string;
    files: ProofCandidateFile[];
    resolved?: { choice: "keep_current" | "rebuild_baseline"; at: string; kept_files?: string[] };
  };
  mailbox?: Array<{ usage?: Usage; [key: string]: unknown }>;
  tournament?: boolean;
  tournamentWinner?: string;
  tournamentReceipt?: string;
  tournamentParts?: Record<string, number>;
  winnerTest?: WinnerTest;
  blindVerdict?: { usage?: Usage; [key: string]: unknown };
  [key: string]: unknown;
};

export type LiveTeamMutation = (fn: (liveTeam: TeamSnapshot, notify: (entry: Record<string, unknown>) => void) => void) => TeamSnapshot;

export type TeamExecuteContext = {
  accountWait?: (node: TeamStep) => string | undefined;
  deferAccount?: (node: TeamStep, error: unknown) => boolean;
  assignedAccount?: (node: TeamStep) => boolean;
  mayPublish?: (node: TeamStep) => boolean;
  requiresCopy?: (node: TeamStep) => boolean;
  canConsult?: () => boolean;
  modelEfforts?: EffortLookup;
  claudeRoute?: () => ClaudeRoute | undefined;
  run: Run;
  directory: string;
  workspaceId?: string;
  ownerId: string;
  signal: AbortSignal;
  save: (snapshot: TeamSnapshot) => void;
  onBindLiveTeam?: (mutator?: LiveTeamMutation) => void;
  onNodeSnapshot?: (node: TeamStep, snapshot: NodeSnapshotCapture) => void;
  preview: (text: string, stepId?: string) => void;
  resolveProject?: () => string;
  canReadWorkspace?: (provider: Provider) => boolean;
  catalog?: TeamCatalog;
  steering?: Map<string, SteerHandler>;
  test?: (
    signal: AbortSignal,
    candidate?: string,
    index?: number,
    beforeStart?: () => Promise<void>,
    onOutput?: (text: string) => void
  ) => Promise<{ passed: boolean; output: string; runner?: string }>;
  proof?: WaveProof;
  inspectPendingProofFiles?: (
    priorFiles: readonly { path: string; status: string; nodeId: string }[]
  ) => Promise<ProofCandidateFile[]>;
  context: string;
};

export type WorkflowNodeSummary = {
  id: string;
  name: string;
  instruction: string;
  depends_on: string[];
  agent: Provider;
  model?: string;
  summary: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  attempts?: Array<{ started_at?: string; [key: string]: unknown }>;
  [key: string]: unknown;
};

export type WorkflowSummary = {
  id: string;
  title: string;
  project: string;
  provider: Provider;
  model?: string;
  workspace_id?: string;
  status: "generating" | "review_ready" | "running" | "paused" | "failed" | "cancelled" | "completed";
  revision: number;
  archived: boolean;
  updated_at: string;
  completed_steps: number;
  total_steps: number;
  error?: string;
  parallelism?: number;
};

export type WorkflowDetail = WorkflowSummary & {
  objective: string;
  attachments?: EntryAttachment[];
  actions: string[];
  nodes: WorkflowNodeSummary[];
};

export type WorkflowStore = {
  list(): { items: WorkflowSummary[] };
  changes(id: string, nodeId: string): NodeChanges | undefined;
  get(id: string): { workflow: WorkflowDetail };
  create(body: Record<string, unknown>): { workflow: WorkflowDetail };
  command(id: string, body: Record<string, unknown>): { workflow: WorkflowDetail } | { deleted: true; id: string };
  usage(): Iterable<Usage>;
  stop(): void;
};

export type CiFailureRequest = {
  check_name: string;
  check_sha: string;
  head_sha: string;
  raw_log: string;
  path_choices?: unknown;
  working_directory?: unknown;
  max_retries?: number;
};

export type OrchestratorEngine = {
  readonly info: OrchestratorEngineInfo;
  readonly capabilities: OrchestratorCapabilities;
  createWorkflows(
    dataDir: string,
    run: Run,
    publish: (event: SessionUpdate) => void,
    resolveProject?: (id: string) => string,
    inspectionOnly?: boolean
  ): WorkflowStore;
  teamCatalog(
    providers: Provider[],
    cache: ModelCache,
    signal: AbortSignal,
    route?: ClaudeRoute,
    defaults?: AgentDefaults,
    extAdapters?: readonly AgentAdapter[]
  ): Promise<TeamCandidate[]>;
  downstream(team: TeamSnapshot, nodeId: string): Set<string>;
  publicNode<T extends TeamStep>(node: T): T;
  readChanges(node?: Pick<TeamStep, "changes">): NodeChanges | undefined;
  completedWrites(steps: readonly TeamStep[]): TeamStep[];
  dependentResults(team: TeamSnapshot, roots: readonly TeamStep[]): TeamStep[];
  retrySteps(steps: readonly TeamStep[]): TeamStep[];
  roundOutcome(team: TeamSnapshot): {
    done: number;
    total: number;
    recovered: Map<string, TeamStep>;
    inactive: TeamStep[];
    outstanding: TeamStep[];
  };
  work(step: TeamStep): boolean;
  analyzeCiFailure(team: TeamSnapshot, input: CiFailureRequest): unknown;
  applyTeamEvent(
    team: TeamSnapshot,
    event: Record<string, unknown>,
    modelEfforts?: EffortLookup,
    notify?: (entry: Record<string, unknown>) => void
  ): void;
  buildPlayback(team: TeamSnapshot, version?: number): unknown;
  buildReplayPreview(team: TeamSnapshot, nodeId: string): unknown;
  createTeam(goal: string, lead: TeamTarget, options: TeamOptions, modelEfforts?: EffortLookup): TeamSnapshot;
  deleteTeamNode(team: TeamSnapshot, nodeId: string, liveOnly?: boolean): void;
  executeTeam(team: TeamSnapshot, context: TeamExecuteContext): Promise<void>;
  isTeamRunning(team: TeamSnapshot): boolean;
  recoverTeam(team: TeamSnapshot, reason?: "restart" | "shutdown" | "error"): TeamSnapshot;
  reviewOnlyAction(team: TeamSnapshot): string | undefined;
  unfinishedDelivery(team: TeamSnapshot): boolean;
  updateTeam(team: TeamSnapshot, event: Record<string, unknown>, modelEfforts?: EffortLookup): TeamSnapshot;
  buildConfirmedWaveProof(
    root: string,
    files: readonly string[],
    choice: "keep_current" | "rebuild_baseline"
  ): Promise<WaveProof>;
  deserializeWaveProof(raw: unknown): WaveProof | undefined;
  inspectPendingProofFiles(
    root: string,
    priorFiles: readonly { path: string; status: string; nodeId: string }[]
  ): Promise<ProofCandidateFile[]>;
  serializeWaveProof(proof: WaveProof): unknown;
};

export const COMMUNITY_CAPABILITIES: Readonly<OrchestratorCapabilities> = Object.freeze({
  team_supported: false,
  team_dag: false,
  team_auto: false,
  team_review: false,
  team_steer: false,
  team_parallel: false,
  team_limits: false,
  team_controls: false,
  team_preview: false,
  team_retry_reviewer: false,
  team_review_routes: false,
  team_access: false,
  team_diagnostics: false,
  team_recovery: false,
  team_mailbox: false,
  team_replan: false,
  team_delegation: false,
  team_replay: false,
  tournament_dedup: false,
  tournament_verification: false,
  ci_rework_supported: false,
  node_workspaces: false,
});

export const FULL_CAPABILITIES: Readonly<OrchestratorCapabilities> = Object.freeze({
  team_supported: true,
  team_dag: true,
  team_auto: true,
  team_review: true,
  team_steer: true,
  team_parallel: true,
  team_limits: true,
  team_controls: true,
  team_preview: true,
  team_retry_reviewer: true,
  team_review_routes: true,
  team_access: true,
  team_diagnostics: true,
  team_recovery: true,
  team_mailbox: true,
  team_replan: true,
  team_delegation: true,
  team_replay: true,
  tournament_dedup: true,
  tournament_verification: true,
  ci_rework_supported: true,
  node_workspaces: true,
});

function unavailable(): never {
  throw new AdeError(403, COMMUNITY_DAG_UNAVAILABLE_MESSAGE);
}

/**
 * Fail-closed Community Edition engine used when no proprietary DAG engine is installed.
 * Single-agent sessions, IDE workbench, permissions, adapters, MCP, hooks, plugins,
 * triggers, and E2EE mobile relay continue working with full fidelity; proprietary DAG
 * creation/execution cleanly returns a 403 error while legacy stored snapshots stay readable.
 */
export function createCommunityOrchestratorEngine(): OrchestratorEngine {
  const info: OrchestratorEngineInfo = Object.freeze({
    loaded: false,
    edition: "community",
    protocol: ORCHESTRATOR_SPI_PROTOCOL,
    transport: "none",
    name: "community-stub",
  });
  return {
    info,
    capabilities: COMMUNITY_CAPABILITIES,
    createWorkflows(): WorkflowStore {
      return {
        list: () => ({ items: [] }),
        changes: () => undefined,
        get: () => unavailable(),
        create: () => unavailable(),
        command: () => unavailable(),
        usage: () => [],
        stop: () => {},
      };
    },
    async teamCatalog() {
      unavailable();
    },
    downstream(_team, nodeId) {
      return new Set(nodeId ? [nodeId] : []);
    },
    publicNode<T extends TeamStep>(node: T): T {
      const copy = { ...node };
      if ("changes" in copy) delete copy.changes;
      return copy;
    },
    readChanges(node) {
      return node?.changes;
    },
    completedWrites: () => [],
    dependentResults: () => [],
    retrySteps: () => [],
    roundOutcome: () => ({
      done: 0,
      total: 0,
      recovered: new Map(),
      inactive: [],
      outstanding: [],
    }),
    work: (step) => step.kind === "write" || step.kind === "inspect",
    analyzeCiFailure: () => unavailable(),
    applyTeamEvent: () => unavailable(),
    buildPlayback: () => unavailable(),
    buildReplayPreview: () => unavailable(),
    createTeam: () => unavailable(),
    deleteTeamNode: () => unavailable(),
    async executeTeam() {
      unavailable();
    },
    isTeamRunning: (team) =>
      ["analyzing", "implementing", "testing", "reviewing"].includes(team.phase),
    recoverTeam: (team) =>
      ["analyzing", "implementing", "testing", "reviewing"].includes(team.phase)
        ? { ...team, phase: "paused", error: COMMUNITY_DAG_UNAVAILABLE_MESSAGE }
        : team,
    reviewOnlyAction: () => undefined,
    unfinishedDelivery: () => false,
    updateTeam: () => unavailable(),
    async buildConfirmedWaveProof() {
      unavailable();
    },
    deserializeWaveProof: () => undefined,
    async inspectPendingProofFiles() {
      return [];
    },
    serializeWaveProof: () => ({ version: 1, files: [] }),
  };
}

const REQUIRED_ENGINE_METHODS = [
  "createWorkflows",
  "teamCatalog",
  "downstream",
  "publicNode",
  "readChanges",
  "completedWrites",
  "dependentResults",
  "retrySteps",
  "roundOutcome",
  "work",
  "analyzeCiFailure",
  "applyTeamEvent",
  "buildPlayback",
  "buildReplayPreview",
  "createTeam",
  "deleteTeamNode",
  "executeTeam",
  "isTeamRunning",
  "recoverTeam",
  "reviewOnlyAction",
  "unfinishedDelivery",
  "updateTeam",
  "buildConfirmedWaveProof",
  "deserializeWaveProof",
  "inspectPendingProofFiles",
  "serializeWaveProof",
] as const;

export function validateOrchestratorEngine(candidate: unknown): OrchestratorEngine {
  if (!candidate || typeof candidate !== "object") {
    throw new Error("Invalid orchestrator engine: expected an object implementing OrchestratorEngine.");
  }
  const engine = candidate as Record<string, unknown>;
  const info = engine.info as Record<string, unknown> | undefined;
  const capabilities = engine.capabilities as Record<string, unknown> | undefined;
  if (!info || typeof info !== "object" || info.protocol !== ORCHESTRATOR_SPI_PROTOCOL) {
    throw new Error(`Invalid orchestrator engine: protocol must be "${ORCHESTRATOR_SPI_PROTOCOL}".`);
  }
  if (typeof info.loaded !== "boolean" || (info.edition !== "community" && info.edition !== "full")) {
    throw new Error("Invalid orchestrator engine: malformed info metadata.");
  }
  if (!capabilities || typeof capabilities !== "object") {
    throw new Error("Invalid orchestrator engine: missing capabilities object.");
  }
  for (const method of REQUIRED_ENGINE_METHODS) {
    if (typeof engine[method] !== "function") {
      throw new Error(`Invalid orchestrator engine: missing method "${method}".`);
    }
  }
  return candidate as OrchestratorEngine;
}

// Re-export type-only helpers needed by adapters/consumers.
export type { AdapterStore };
