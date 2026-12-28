// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import { basename, join } from "node:path";
import { existsSync } from "node:fs";
import { WorkbenchChecks } from "./workbench-checks.js";
import { AdeError, discover, extensionAdapterId, harnessOptions, isExtensionProvider, runTurn, Sessions, type Detail, type Provider, type Run, type SessionUpdate } from "./agents/index.js";
import {
  composerList,
  describeAttachments,
  extractImageAttachments,
  formatAttachmentsForTurn,
  hasAttachments,
  MAX_ATTACHMENT_BYTES,
  prepareComposer,
  readAttachmentForPreview,
  removeAttachment,
  uploadAttachment,
  usesComposer,
} from "./composer.js";
import { visibleEntry } from "./agents/visible-tools.js";
import {
  cited,
  DOWNLOAD_CHUNK_BYTES,
  downloadArtifactChunk,
  generatedRoot,
  htmlCompanions,
  missingTeamFiles,
  previewArtifact,
  previewFile,
  previewGenerated,
} from "./preview.js";
import type { Entry, EntryAttachment } from "./agents/lifecycle.js";
import { Permissions, type PermissionOutcome } from "./permissions.js";
import { catalog } from "./agents/catalog.js";
import { ModelCache } from "./agents/model-cache.js";
import { claudeRoute, claudeMenu } from "./agents/claude-route.js";
import { delegatedWrite } from "./agents/harness.js";
import { AccessTrust } from "./access-trust.js";
import type { Level } from "./project-access.js";
import { projectCheckout } from "./project.js";
import { diagnosePermissions } from "./permission-diagnose.js";
import type { SettingsDatabase } from "./settings-database.js";
import { detectTests, runTeamTest, testRunners, validRunner } from "./project-tests.js";
import { COMMUNITY_DAG_UNAVAILABLE_MESSAGE, type OrchestratorEngine } from "./orchestrator-spi.js";
import { getOrchestratorEngine } from "./orchestrator-loader.js";
import { branch, withGitWorkspaces } from "./git-host.js";
import { gitRequest } from "./git-operations.js";
import { Workspaces } from "./workspaces.js";
import { NodeWorkspaces } from "./node-workspaces.js";
import { HostCooperation, branchTaskKey, cooperationSource } from "./host-cooperation.js";
import { MultiHostRegistry } from "./multi-host.js";
import { AgentDefaultsStore } from "./agent-defaults.js";
import { INBOUND_CHANNEL_VERIFICATION, parseInboundWebhook, type InboundChatChannel } from "./inbound-chat.js";
import { bundlePlaybook, installBundle, previewBundle } from "./playbook-bundle.js";
import { PlaybookStore, extractPlaybookFromTeam, playbookPromptOutline, resolveTeamExportRounds } from "./playbooks.js";
import { McpRegistry } from "./mcp-registry.js";
import { HookManager, type HookEventKind } from "./hooks.js";
import { AdapterStore, extractAcpPermissionPrompt } from "./adapters.js";
import { buildPortableHandoff, resolvePortableBudgetChars } from "./context-handoff.js";
import { APP_VERSION, checkLatestRelease, downloadAndVerifyRelease } from "./version.js";
import { branchName } from "./host-graph.js";
import { projectFingerprint, refreshWinner, verifySuites } from "./tournament-suite.js";
import { taskLimit } from "../web/limits.js";
import { hostBuild } from "./build-identity.js";
import { availableBytes, TurnPool } from "./agents/turn-pool.js";
import { withTemporaryProfile } from "./agents/temporary-profile.js";
import { PluginManager } from "./plugins.js";
import { TriggerManager } from "./triggers.js";
import { Deliverables, type Source } from "./deliverables.js";
import { summarize } from "./usage/summary.js";
import { examineCandidates, previewEntry, type VisualAccess } from "./tournament-visual.js";
import { WorktreeEnvironments, type ConfirmEnvironment } from "./worktree-environments.js";
import { AccountProfiles } from "./usage/profiles.js";
import { QuotaBudget } from "./usage/quota-budget.js";
import { AgentFailure } from "./agents/failure.js";
import { Quotas, type Readers } from "./usage/accounts.js";

// Constructed by the transport, never read from RPC payloads.
export type ClientAccess = {
  confirmGenerated?: (path: string) => Promise<boolean>;
  thumbnail?: (file: Awaited<ReturnType<typeof previewFile>>) => Awaited<ReturnType<typeof previewFile>>;
  clientId?: string;
  maxAccessLevel?: Level;
  visual?: VisualAccess;
  confirmEnvironment?: ConfirmEnvironment;
  cooperationEnvironment?: (key:string)=>{mode:"start"|"install";head:string}|undefined;
  confirmTeamTest?: (key: string, command: string) => Promise<boolean>;
  checkRead?: (workspace: string) => void;
  canElevate?: (workspace: string) => boolean;
  workbenchSupported?: boolean;
  projectLevel?: (workspace: string) => { level: Level; remembered: boolean };
  confirmFull?: (workspace: string, provider: Provider, team?: boolean) => Promise<boolean | "remember">;
};

const HOST_ADMIN_METHODS = new Set([
  "agent.defaults.set",
  "account.list", "account.save", "account.probe",
  "playbook.save", "playbook.install",
  "playbook.delete",
  "mcp.register",
  "mcp.remove",
  "mcp.grant",
  "hook.save",
  "hook.toggle",
  "hook.delete",
  "hook.test",
  "adapter.save",
  "adapter.toggle",
  "adapter.delete",
  "adapter.test",
  "adapter.probe",
  "adapter.registry.sync",
  "plugin.install_catalog",
  "plugin.toggle",
  "plugin.uninstall",
  "trigger.create",
  "trigger.toggle",
  "trigger.delete",
  "trigger.fire",
  "host.register",
  "host.connect",
  "host.revoke",
  "host.draft",
  "session.cooperation",
]);

const DESKTOP_ONLY_METHODS = new Set([
  "host.cooperate",
  "tournament.visual", "environment.plan", "environment.status", "environment.start", "environment.stop",
  "update.download",
  "adapter.install",
  "plugin.preview", "plugin.checks",
  "plugin.install",
]);

// The CLI checks this export *before* constructing the store owner. Legacy
// builds ignore inspectionOnly and can interrupt another host's active work.
export const supportsOfflineInspection = true;

export type CoreOptions = {
  maxParallelTurns?: number;
  availableMemory?: () => number;
  /** Local inventory may run beside a live host. It owns no recovery or scheduler. */
  inspectionOnly?: boolean;
  triggerScheduler?: boolean;
  triggerPollMs?: number;
  clock?: () => number;
  orchestrator?: OrchestratorEngine;
};

export function createCore(
  dir: string,
  run: Run = runTurn,
  inspect = discover,
  listModels = catalog,
  readers?: Readers,
  settings?: SettingsDatabase,
  options?: CoreOptions
) {
  const orchestrator = options?.orchestrator ?? getOrchestratorEngine();
  const requireOrchestrator = () => {
    if (!orchestrator.info.loaded) throw new AdeError(403, COMMUNITY_DAG_UNAVAILABLE_MESSAGE);
  };
  const workspaces = new Workspaces(dir);
  const environments = new WorktreeEnvironments(workspaces);
  let visualRunning=false,closed=false;
  const nodeWorkspaces = new NodeWorkspaces(dir);
  const triggers = new TriggerManager(dir, options?.clock);
  const trust = new AccessTrust(dir,settings);
  type Approval = {workspace:string; provider:Provider; root:string; remembered:boolean};
  // Each participating client must obtain its own grant. A phone joining a
  // live session cannot acquire or replace the desktop's temporary approval.
  const teamGrants = new Map<string, Map<string, Approval>>();
  const quotas = new Quotas(readers);
  const profiles = new AccountProfiles(dir);
  const accountQuotas = new Map<string,Quotas>();
  const quotasFor = (id?:string) => {
    if (!id) return quotas;
    const directory=profiles.directory(id);
    if (!accountQuotas.has(id)) accountQuotas.set(id,new Quotas(readers,directory));
    return accountQuotas.get(id)!;
  };
  function resetQuotas() {
    quotas.reset();
    for (const reader of accountQuotas.values()) reader.reset();
    accountQuotas.clear();
  }
  const listeners = new Set<(msg: SessionUpdate) => void>();
  const publish = (msg: SessionUpdate) => {
    if ("done" in msg && msg.done) {
      if (environments.owns(msg.id)) {
        try {
          if (msg.deleted || !["running","reviewing"].includes(sessions.metadata(msg.id).status)) environments.finished(msg.id);
        } catch { environments.finished(msg.id); }
      }
      if ("deleted" in msg && msg.deleted) {
        try { artifacts.forget(msg.id); } catch { console.warn("会话已删除，清理本地产物失败。"); }
      } else if(msg.replyCompleted||msg.completedNodes?.length) queueMicrotask(() => {
        void artifacts.collect(msg.id,false,false,msg.completedNodes).catch((e) => {
          if (!(e instanceof AdeError)) console.warn("本次产物快照未能保存。");
        });
      });
    }
    for (const listener of listeners) {
      try {
        listener(msg);
      } catch {
        /* A renderer closing must not interrupt a native turn. */
      }
    }
    if ("done" in msg || "revision" in msg) dispatchLifecycleHook(msg);
  };
  const permissions = new Permissions((id) => publish({ id, permissionsChanged: true }));
  const pool = new TurnPool(options?.maxParallelTurns ?? Number(process.env.MY_MATE_ADE_MAX_TURNS), undefined,
    options?.availableMemory ?? (run === runTurn ? availableBytes : undefined),
    undefined, new QuotaBudget(Date.now,60_000,dir));
  const workbenchChecks = new WorkbenchChecks();
  const winnerTests = new Map<string, AbortController>();
  const branchStarts = new Map<string, { key: string; users: number; task: Promise<{id:string; name:string; environmentId?:string}> }>();
  const activeProfiles = new Set<{id:string; workspace?:string; controller:AbortController}>();
  const runWithIdentity:Run=turn=>turn.accountId ? runProfile(turn) : run(turn);
  const runProfile: Run = async turn=>{
    if (!turn.accountId) throw new AgentFailure("账号身份无效。","permission");
    const ticket={id:turn.accountId,workspace:turn.accountWorkspace || turn.workspaceId,controller:new AbortController()};
    const signal=AbortSignal.any([turn.signal,ticket.controller.signal]);
    activeProfiles.add(ticket);
    try {
      signal.throwIfAborted();
      const answer=await run({...turn,signal});
      signal.throwIfAborted();
      return answer;
    } catch (error) {
      // Native launchers may translate abort into a generic exit code. Keep
      // a revoked identity distinguishable from a normal provider failure.
      ticket.controller.signal.throwIfAborted();
      throw error;
    } finally {activeProfiles.delete(ticket);}
  };
  const runInProject: Run = turn => {
    if (!turn.isolated && !turn.nodeId) environments.bind(turn.workspaceId,turn.ownerId);
    return pool.run(turn, runAfterCapture);
  };
  const runAfterCapture: Run = (turn) => {
    if (turn.workspaceId && sessions.snapshots.current(turn.workspaceId)) {
      return waitForCapture(turn, turn.workspaceId);
    }
    if (turn.workspaceId && !turn.isolated)
      return sessions.snapshots.withWriter(turn.workspaceId, () => runBoundTurn(turn));
    return runBoundTurn(turn);
  };
  // An interrupted message can leave the queue immediately. Its predecessor's
  // snapshot still has to finish, even if no other turn is waiting for it.
  async function waitForCapture(turn: Parameters<Run>[0], workspace: string) {
    const since = performance.now();
    turn.signal.throwIfAborted();
    turn.onSnapshotWait?.(true);
    let cancel!: () => void;
    const aborted = new Promise<void>(resolve => { cancel = resolve; });
    turn.signal.addEventListener("abort", cancel, {once:true});
    try {
      turn.signal.throwIfAborted();
      await Promise.race([sessions.snapshots.drain(workspace), aborted]);
      turn.signal.throwIfAborted();
    } finally {
      turn.signal.removeEventListener("abort", cancel);
      turn.onSnapshotWait?.(false, Math.round(performance.now()-since));
    }
    return runAfterCapture(turn);
  }
  const runBoundTurn: Run = turn => {
    return turn.temporaryProfile ? withTemporaryProfile(turn, invokeTurn) : invokeTurn(turn);
  };
  const invokeTurn: Run = (turn) => {
    // A disposable worker path is supplied by the host scheduler only. It
    // never replaces the original project's grant or its permission checks.
    const projectRoot = turn.workspaceId ? workspaces.resolve(turn.workspaceId) : undefined;
    const isolated = turn.isolated === true;
    const copyGrant = turn[delegatedWrite] === "working-copy" && turn.mode === "full" && turn.allowElevated === true;
    if (isolated && (!projectRoot || !turn.nodeId || !turn.workspacePath || turn.workspacePath === projectRoot ||
        ((turn.mode === "full" || turn.allowElevated) && !copyGrant)))
      throw new AdeError(403, "隔离任务缺少有效的项目授权。");
    const workspacePath = isolated ? turn.workspacePath : projectRoot;
    const validate = () => {
      if (workspaces.resolve(turn.workspaceId) !== projectRoot) throw new AdeError(409, "项目已变化，请重新选择。");
      turn.assertTeamAccess?.();
    };
    const owner_id = turn.ownerId;
    const provider = turn.provider;
    const delegated = provider === "antigravity" && turn.mode === "full" && turn.allowElevated === true &&
      !!turn.nodeId && !!turn.assertTeamAccess && turn[delegatedWrite] === (isolated ? "working-copy" : true);
    const askPermission =
      workspacePath && owner_id && (provider === "antigravity" || (provider === "claude" && turn.mode === "manual"))
        ? (info: { kind: string; title: string }, signal: AbortSignal) =>
            permissions.ask({ ...info, provider, owner_id, node_id: turn.nodeId }, signal, validate,
              delegated && ["read", "search", "list", "write", "edit", "execute"].includes(info.kind))
        : undefined;
    const allowedMcpServers = turn.temporaryProfile || turn.accountId ? [] : mcpRegistry.resolveForTurn(
      turn.workspaceId,
      turn.requestedMcpServers ? [...turn.requestedMcpServers] : undefined,
      turn.mode === "read-only" || turn.mode === "plan",
      { pluginMcpFiles: plugins.enabledMcpFiles() }
    );
    turn.assertLaunchAccess?.();
    turn.assertTeamAccess?.();
    if (turn.accountId) {
      try {
        if (turn.accountWorkspace) workspaces.resolve(turn.accountWorkspace);
        if (turn.mode==="full" || turn.allowElevated || turn.temporaryProfile) throw new Error();
        const accountDirectory = profiles.resolve(turn.accountId,provider,turn.accountWorkspace || turn.workspaceId);
        turn={...turn,accountDirectory};
      } catch {
        throw new AgentFailure("账号已停用、登录失效或项目绑定已变化，未启动 Agent。","permission");
      }
    }
    const result = isExtensionProvider(provider)
      ? (() => {
          const adapter = adapters.dispatchable(extensionAdapterId(provider));
          if (turn.mode === "full" || turn.allowElevated)
            throw new AdeError(403, "扩展适配器不支持完全访问（Full access）。");
          if (adapter.kind !== "acp" && isolated)
            throw new AdeError(403, "HTTP 兼容适配器仅支持文本对话、规划与只读复核，不支持写入隔离副本。");
          const onPermissionRequest =
            adapter.kind === "acp" && workspacePath && owner_id
              ? async (req: { toolCall?: Record<string, unknown>; signal?: AbortSignal }) => {
                  const info = extractAcpPermissionPrompt(req.toolCall);
                  if (!info) return "cancel" as const;
                  const state: { outcome: PermissionOutcome } = { outcome: "deny" };
                  const allowed = await permissions.ask(
                    { ...info, provider, owner_id, node_id: turn.nodeId },
                    req.signal ?? turn.signal,
                    validate,
                    false,
                    (o) => { state.outcome = o; }
                  );
                  if (allowed) return "allow_once" as const;
                  return state.outcome === "timeout" || state.outcome === "cancel" ? ("cancel" as const) : ("reject_once" as const);
                }
              : undefined;
          return adapters.runTurn(
            adapter,
            { ...turn, workspacePath, ...(allowedMcpServers.length ? { allowedMcpServers } : {}) },
            onPermissionRequest ? { onPermissionRequest } : undefined
          );
        })()
      : runWithIdentity({
          ...turn,
          workspacePath,
          ...(!turn.isolated && {servicePorts:environments.ports(turn.workspaceId,turn.ownerId)}),
          ...(allowedMcpServers.length ? { allowedMcpServers } : {}),
          askPermission,
          onQuota: turn.provider === "claude" && !turn.temporaryProfile ? (windows) => {
            quotasFor(turn.accountId).observeClaude(windows);
            pool.budget.observe(turn,windows);
          } : undefined,
        });
    if (turn.accountId) return result.then(answer=>{
      if (isolated) validate();
      profiles.resolve(turn.accountId,provider,turn.accountWorkspace || turn.workspaceId);
      return answer;
    }).catch(error=>{
      if (error instanceof AgentFailure && error.category==="auth") profiles.rejected(turn.accountId!);
      throw error;
    });
    return isolated ? result.then(value => { validate(); return value; }) : result;
  };
  const workspaceName = (id: unknown) => basename(workspaces.resolve(id)).slice(0, 80);
  const agentDefaults = new AgentDefaultsStore(dir);
  const plugins = new PluginManager(dir);
  const playbooks = new PlaybookStore(dir);
  const mcpRegistry = new McpRegistry(dir);
  const hooks = new HookManager(dir);
  const adapters = new AdapterStore(dir);
  const hosts = new MultiHostRegistry(dir);
  const cooperation = new HostCooperation(dir, workspaces, hosts);
  const notifiedHooks = new Map<string, string>();
  const dispatchLifecycleHook = (msg: SessionUpdate) => {
    if (!msg.id.startsWith("ade_") || ("deleted" in msg && msg.deleted)) return;
    try {
      const detail = sessions.get(msg.id, { tail_turns: 1 });
      if (!("session" in detail) || !detail.session.team) return;
      const team = detail.session.team;
      if (team.phase === "accepted" || team.phase === "cancelled") {
        teamGrants.delete(msg.id);
      }
      const eventMap: Record<string, HookEventKind> = {
        planned: "plan_ready",
        awaiting_review: "review_waiting",
        blocked: "step_failed",
        ready: "team_ready",
        accepted: "team_ready",
      };
      const kind = eventMap[team.phase];
      if (!kind) return;
      const stamp = `${team.round}:${kind}:${team.reviewId ?? ""}`;
      if (notifiedHooks.get(msg.id) === stamp) return;
      notifiedHooks.set(msg.id, stamp);
      if (notifiedHooks.size > 300) notifiedHooks.delete(notifiedHooks.keys().next().value!);
      const gate = team.reviewId ? team.steps.find(s => s.id === team.reviewId) : undefined;
      void hooks.notify({
        event: kind,
        session_id: msg.id,
        title: detail.session.title,
        workspace_id: detail.session.workspace_id,
        project: detail.session.project,
        round: team.round,
        node_title: gate?.title,
        summary: team.error || gate?.title || team.phase,
      }).catch(() => {});
    } catch { /* Never block session publish */ }
  };
  hosts.upsertHost({
    id: "local",
    name: os.hostname() || "本机",
    online: true,
    authenticated: true,
    connection_state: "local",
    routes: ["local"],
    active_route: "local",
  });
  const catalogs = new ModelCache(dir, listModels);
  const readClaude = listModels === catalog ? claudeRoute() : () => undefined;
  function catalogVersions() {
    const versions = catalogs.versions();
    const route = readClaude();
    if (route && versions.claude) versions.claude += "/" + route.version;
    return versions;
  }
  const sessions = new Sessions(dir, runInProject, publish, workspaceName,
    (provider, model) => catalogs.efforts(provider, model), (id: string) => workspaces.resolve(id), async (signal, useDefaults = true) => {
      if (scanning) await scanning;
      const current = roster;
      if (failed) throw new AdeError(409, "请重新检测本机 Agent。");
      const candidates = await orchestrator.teamCatalog(
        availableAgents(),
        catalogs,
        signal,
        readClaude(),
        useDefaults ? agentDefaults.get() : undefined,
        adapters.enabledReadiness().filter(a => a.auto_eligible)
      );
      if (scanning || roster !== current || failed) throw new AdeError(409, "Agent 清单已变化，请重新规划。");
      return candidates;
    }, readClaude, (sessionId, workspaceId, node, snap) => {
      const snapshot = nodeWorkspaces.captureExecutionSnapshot({
        session_id: sessionId,
        node_id: node.id,
        node_title: node.title,
        workspace_id: workspaceId,
        baseline_hash: snap.baselineHash,
        branch: snap.branch,
        changed_files: snap.changedPaths,
        files: snap.files,
        patch_files: snap.patchFiles,
        full_snapshot: snap.fullSnapshot,
        patch_modes: snap.patchModes,
        deleted_files: snap.deletedPaths,
        base_hashes: snap.baseHashes,
        original_suite: snap.originalSuite,
      });
      if (!snapshot) throw new AdeError(409, "隔离快照未保存。");
      node.snapshotDigest = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
      node.snapshotComplete = snapshot.complete;
      node.snapshotCount = snapshot.changed_files.length;
      // A snapshot digest includes paths and node identity, so it cannot
      // identify duplicates. Compare full verified patch bytes and modes,
      // never a truncated/normalized public diff or a model's summary.
      if (snap.candidateBatch && snapshot.patch_entries?.length) {
        const patch = snapshot.patch_entries.map(e => [e.path, e.base, e.target, e.mode ?? null] as const)
          .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
        node.patchGroup = createHash("sha256").update(JSON.stringify([snap.candidateBatch, patch])).digest("hex");
      }
    }, (p) =>
      p === "codex" || p === "claude" ||
      (isExtensionProvider(p) && adapters.getEnabled(extensionAdapterId(p))?.kind === "acp"),
    (queuedAtts) => {
      const ids = queuedAtts.map((a) => a.id);
      const instructions = formatAttachmentsForTurn(ids, dir, "desktop", undefined, false);
      const images = extractImageAttachments(ids, dir, "desktop", false);
      return {
        instructions,
        key: createHash("sha256").update(instructions).digest("hex"),
        ...(images.length ? { images } : {}),
        attachments: queuedAtts.map((a) => ({ ...a })),
      };
    }, {inspectionOnly:options?.inspectionOnly, orchestrator, canConsult:() => pool.available(),
      validateAccount:(id,provider,project)=>{
        workspaces.resolve(project);
        verify(provider,id);
        profiles.resolve(id,provider,project);
      },
      accountWait:(id,provider,project)=>{
        try {
          workspaces.resolve(project);
          profiles.resolve(id,provider,project);
          verify(provider,id);
        } catch {return "账号授权或登录状态已变化，未启动";}
        const until=pool.budget.deadline(pool.budget.key({accountId:id,provider}));
        return until ? "账号限流至 "+new Date(until).toLocaleString("zh-CN",{hour12:false}) : undefined;
      }}
    );
  const workflows = orchestrator.createWorkflows(dir, runInProject, publish, (id:string) => workspaces.resolve(id), options?.inspectionOnly);
  let roster: Awaited<ReturnType<typeof discover>> = [];
  let scanning: Promise<void> | undefined;
  let failed = false;
  let startup = true;
  function scan() {
    if (!scanning) {
      if (!startup) catalogs.reset();
      startup = false;
      resetQuotas();
      scanning = inspect()
        .then((list) => {
          roster = list;
          catalogs.configure(list);
          failed = false;
        })
        .catch(() => {
          failed = true;
        })
        .finally(() => {
          scanning = undefined;
        });
    }
    return scanning;
  }
  void scan();
  const issue = (message: string) => Object.assign(new Error(message), { status: 400 });
  const extensionRoster = () =>
    adapters.enabledReadiness().map((a) => ({
      id: ("ext:" + a.id) as Provider,
      adapter_id: a.id,
      name: a.name,
      kind: a.kind,
      extension: true as const,
      capabilities: a.capabilities,
      readonly: !a.capabilities.includes("write"),
      ...(a.model ? { model: a.model } : {}),
      available: a.available,
      status: a.available ? a.matrix.protocol_verified ? "ready" : "unverified" : "unavailable",
      readiness_state: a.readiness_state,
      readiness_state_label: a.readiness_state_label,
      auto_eligible: a.auto_eligible,
      ...(a.reason && {reason:a.reason}),
      ...(a.auth_rejected && {auth_rejected:true}),
      ...(a.probe_restricted && {probe_restricted:true}),
      ...(a.verification_stale && {verification_stale:true}),
    }));
  const verify = (id: unknown, accountId?:unknown): Provider => {
    if (isExtensionProvider(id)) {
      adapters.dispatchable(extensionAdapterId(id));
      return id;
    }
    const found = roster.find((agent) => agent.id === id && (agent.available || (accountId && agent.status === "needs_sign_in")));
    if (!found) throw issue("请先确认本机 Agent 已安装并登录。");
    return found.id;
  };
  const availableAgents = (): Provider[] => [
    ...roster.filter((a) => a.available).map((a) => a.id),
    ...adapters.enabledReadiness().filter(a => a.auto_eligible).map((a) => ("ext:" + a.id) as Provider),
  ];
  const project = (body: Record<string, unknown>) => {
    if (body.workspace_id == null) return body;
    return { ...body, project: workspaceName(body.workspace_id) };
  };
  // Older sessions recorded a workspace switch only in a supervisor notice.
  const scopeBoundary = (e:Entry) => e.workspace_changed ||
    (e.kind === "supervisor" && !e.review && /^已切换到(?: Agent 模式|仅对话模式)/.test(e.text));
  const reply = (e:Entry) => e.kind === "assistant" || (e.kind === "supervisor" && e.review);
  const artifacts = new Deliverables(dir, id => {
    const sources:Source[]=[];
    let workspace:string|undefined;
    let boundary=0;
    if (id.startsWith("ade_")) {
      const {session}=sessions.get(id);
      workspace=session.workspace_id;
      const replies:Entry[]=[];
      for(let i=session.events.length-1;i>=0;i--) {
        const entry=session.events[i];
        if(scopeBoundary(entry)) {boundary=entry.sequence;break;}
        if(replies.length<12 && !entry.incomplete && reply(entry)) replies.push(entry);
      }
      const done=session.team?.steps.filter(s=>s.status==="completed" && (s.kind==="write"||s.kind==="inspect"))??[];
      for(const s of done.slice(-24).reverse()) sources.push({
        ref:"team/"+s.id+"/"+s.round+"/"+(s.attempts.at(-1)?.started_at??0),node:s.id,round:s.round,title:s.title,text:s.summary,
        companions:done.filter(t=>t.round===s.round).map(t=>t.summary)
      });
      for(const e of replies) sources.push({ref:"reply/"+e.sequence,title:"会话回复 #"+e.sequence,text:e.text});
    } else {
      const {workflow}=workflows.get(id);
      workspace=workflow.workspace_id;
      for(const n of workflow.nodes) if(n.status==="completed") sources.push({
        ref:"node/"+n.id+"/"+(n.attempts?.at(-1)?.started_at??0),node:n.id,title:n.name,text:n.summary
      });
    }
    if(!workspace) throw new AdeError(403,"当前会话没有授权项目。");
    return {workspace,boundary,root:workspaces.resolve(workspace),sources};
  });
  function previewSource(id: string, { sequence, node_id, team_step }: Record<string, unknown>) {
    if (team_step !== undefined) {
      if (typeof team_step !== "string" || sequence !== undefined || node_id !== undefined) throw issue("请选择一个协作步骤。");
      const { session } = sessions.get(id);
      const step = session.team?.steps.find(s => s.id === team_step && (s.kind === "write" || s.kind === "inspect") && s.status === "completed");
      if (!session.workspace_id || !step) throw new AdeError(403, "请选择已完成的协作任务。");
      return { workspace: session.workspace_id, text: step.summary };
    }
    if (typeof sequence === "number" && Number.isSafeInteger(sequence) && sequence > 0 && node_id === undefined) {
      const { session } = sessions.get(id);
      const entry = session.events[sequence - 1];
      if (entry?.sequence === sequence && reply(entry)) {
        if (session.events.some(e => e.sequence > sequence && scopeBoundary(e)))
          throw new AdeError(403,"会话已切换项目。请在原项目的会话中打开，或让 Agent 在当前项目重新提供文件链接。");
        if (!session.workspace_id) throw new AdeError(403,"这条回复没有关联项目，请选择项目后重新生成文件链接。");
        if (entry.incomplete) throw new AdeError(403,["running","reviewing"].includes(session.status)
          ? "Agent 还在处理，请在这轮回复完成后再打开。" : "这轮回复未完成，请让 Agent 确认文件已保存并重新提供链接。");
        return { workspace: session.workspace_id, text: entry.text };
      }
    } else if (typeof node_id === "string" && node_id && sequence === undefined) {
      const { workflow } = workflows.get(id);
      const node = workflow.nodes.find((step) => step.id === node_id);
      if (workflow.workspace_id && node?.status === "completed") {
        return { workspace: workflow.workspace_id, text: node.summary };
      }
    } else throw issue("请指定一条会话回复或一个工作流节点。");
    throw new AdeError(403, "只能预览当前授权项目中已完成的 Agent 回复所引用的文件。");
  }
  function previewGuard(body: Record<string, unknown>) {
    const id = typeof body.id === "string" ? body.id : "";
    if(body.version!==undefined) return {...artifacts.guard(id,body.version),text:""};
    const { workspace, text } = previewSource(id, body);
    const root = workspaces.resolve(workspace);
    const check = () => {
      const current = previewSource(id, body);
      if (current.workspace !== workspace || current.text !== text || workspaces.resolve(workspace) !== root)
        throw new AdeError(409, "项目或回复已变化，请刷新后再试。");
    };
    return { root, text, check };
  }
  const ATTACHMENT_ID_RE = /^att_[a-f0-9]{32}$/;
  function attachmentGuard(body: Record<string, unknown>) {
    const attachmentId = typeof body.attachment_id === "string" ? body.attachment_id : "";
    if (!ATTACHMENT_ID_RE.test(attachmentId)) throw issue("无效的附件编号。");
    const ownerId = typeof body.id === "string" ? body.id : "";
    if (!ownerId) {
      return {
        attachmentId,
        requireClient: true,
        check: () => {},
      };
    }
    const verifyBound = () => {
      if (ownerId.startsWith("ade_")) {
        const { session } = sessions.get(ownerId);
        if (typeof body.queue_item === "string" && body.queue_item) {
          const pending = session.queue?.find((q) => q.id === body.queue_item);
          if (!pending?.attachments?.some((att) => att.id === attachmentId)) {
            throw new AdeError(403, "只能预览该排队消息中实际附加的文件。");
          }
          return;
        }
        const seq = body.sequence;
        if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1)
          throw issue("请指定有效的会话消息。");
        const entry = session.events[seq - 1];
        if (!entry || entry.sequence !== seq || entry.kind !== "user" ||
            !entry.attachments?.some((att) => att.id === attachmentId)) {
          throw new AdeError(403, "只能预览该会话消息中实际附加的文件。");
        }
        return;
      }
      const { workflow } = workflows.get(ownerId);
      if (!workflow.attachments?.some((att) => att.id === attachmentId)) {
        throw new AdeError(403, "只能预览该工作流中实际附加的文件。");
      }
    };
    verifyBound();
    return {
      attachmentId,
      requireClient: false,
      check: verifyBound,
    };
  }
  const dispatch = async (method: string, body: Record<string, unknown> = {}, rawAccess: ClientAccess = {}) => {
    const access: ClientAccess = rawAccess && typeof rawAccess === "object" ? rawAccess : {};
    if (!body || typeof body !== "object" || Array.isArray(body)) throw issue("无效的请求。");
    if (["session.create","session.command","workflow.create"].includes(method)) {
      const text = body.prompt ?? body.goal;
      if (typeof text === "string" && text.length > taskLimit)
        throw new AdeError(400,"消息超过 24,000 字，未发送。");
      if (body.prompt_sha256 !== undefined && (typeof text !== "string" ||
          createHash("sha256").update(text).digest("hex") !== body.prompt_sha256))
        throw new AdeError(400,"任务正文与发送前的摘要不一致，未执行。请核对原文后重试。");
    }
    if ("isolated" in body) throw new AdeError(403, "隔离副本只能由主机分配。");
    const isRemote = Boolean(access.clientId && access.clientId !== "desktop" && access.clientId !== "scheduler");
    const isHostAdmin = !isRemote || access.maxAccessLevel === "shell";
    // A new checkout has a separate grant. Only desktop and the headless
    // host's explicit all-project shell mode can create AND run in it.
    const canStartBranch = (!access.clientId || access.clientId === "desktop" || access.maxAccessLevel === "shell") &&
      (!access.maxAccessLevel || access.maxAccessLevel === "shell");
    const assertHostAdmin = (label = "此系统配置操作") => {
      if (!isHostAdmin) {
        throw new AdeError(403, `${label}仅允许在桌面端或以 --access shell 启动的管理端执行。`);
      }
    };
    if (DESKTOP_ONLY_METHODS.has(method) && access.clientId && access.clientId !== "desktop") {
      throw new AdeError(403, "此本机安装操作仅允许在桌面端执行。");
    }
    if (HOST_ADMIN_METHODS.has(method)) {
      assertHostAdmin();
    }
    const id = typeof body.id === "string" ? body.id : "";
    const workspace = typeof body.workspace_id === "string" ? body.workspace_id : "";
    const remoteProjectLevel = (key: string): Level => {
      if (!isRemote) return "shell";
      if (access.projectLevel) return access.projectLevel(key).level;
      if (access.canElevate?.(key)) return "shell";
      if (access.checkRead) {
        try {
          access.checkRead(key);
          return "read";
        } catch {
          return "none";
        }
      }
      return "none";
    };
    const reader = (key: string) => {
      const original = workspaces.resolve(key);
      return () => {
        access.checkRead?.(key);
        if (workspaces.resolve(key) !== original) throw new AdeError(409, "项目已变化，请重新选择。");
        return original;
      };
    };
    const trusted = (provider: Provider, key: string) => !!access.clientId && !!access.canElevate?.(key) &&
      trust.has(access.clientId, key, provider);
    const compose = async (provider: Provider, key: string, collaborative = false, continuing = "") => {
      const read = !continuing && key && usesComposer(body.prompt) ? reader(key) : undefined;
      read?.();
      const extra = continuing
        ? undefined
        : await prepareComposer(body, provider, read, plugins.enabledSkillDirs(), {
            storeDir: dir,
            clientId: access.clientId || "desktop",
          });
      const elevated = !!continuing || body.mode === "full";
      let remember = false;
      let canLaunch: (() => boolean) | undefined;
      let grant: import("./agents/index.js").TeamGrant | undefined;
      if (elevated) {
        if (!key || !access.canElevate?.(key) || !access.confirmFull) {
          if (key && (access.clientId?.startsWith("mobile:") || access.clientId?.startsWith("browser:")))
            throw new AdeError(403, "这台设备没有「" + workspaceName(key) +
              "」的终端权限。请在电脑「项目工作台 → 手机权限」顶部选中该项目，再为该设备授权「编辑与终端」。");
          throw new AdeError(403, "完全访问需要选择项目，手机还需获得该项目的终端权限。");
        }
        const root = workspaces.resolve(key);
        if (collaborative && !harnessOptions(provider, undefined, true).modes.some(m => m.elevated))
          throw new AdeError(403, "主 Agent 不支持完全访问。");
        const previous = continuing && access.clientId ? teamGrants.get(continuing)?.get(access.clientId) : undefined;
        const reuse = previous && !previous.remembered &&
          key === previous.workspace && previous.provider === provider && previous.root === root;
        const remembered = trusted(provider, key);
        const choice = remembered || reuse || await access.confirmFull(key, provider, collaborative);
        if (!choice) throw new AdeError(403, "已取消完全访问，本轮未发送。");
        remember = choice === "remember";
        if (!access.canElevate(key) || workspaces.resolve(key) !== root)
          throw new AdeError(403, "项目权限已变化，本轮未发送。");
        if (!collaborative) canLaunch = () => workspaces.resolve(key) === root && !!access.canElevate?.(key) &&
          (!(remember || remembered) || trusted(provider,key));
        if (collaborative) {
          const client = access.clientId;
          let checkStored = remembered;
          let active: {session:string;approval:Approval}|undefined;
          grant = {
            assert() {
              if (!access.canElevate?.(key) || workspaces.resolve(key) !== root ||
                  (client && active && teamGrants.get(active.session)?.get(client)!==active.approval) ||
                  (checkStored && !trusted(provider, key)))
                throw new AdeError(403, "主会话的完全访问已失效，任务已停止。");
            },
            commit(session) {
              if (!continuing) teamGrants.delete(session);
              if (!client) return;
              if (remember) {
                trust.set(client, key, provider, true);
                checkStored = true;
              }
              const clients = teamGrants.get(session) ?? new Map<string, Approval>();
              // Steering an existing task must not invalidate that task's live grant.
              const prior=clients.get(client);
              active={session,approval:prior&&prior.root===root&&prior.provider===provider&&
                prior.workspace===key&&prior.remembered===checkStored?prior:{workspace:key,provider,root,remembered:checkStored}};
              clients.set(client,active.approval);
              teamGrants.set(session,clients);
            },
          };
        }
      }
      if (!elevated && key && isRemote && (body.recover === true || body.branch_task !== undefined)) {
        const root = workspaces.resolve(key);
        const needsShell = body.branch_task !== undefined;
        const readOnly = body.mode === "read-only" || body.mode === "plan";
        canLaunch = () => {
          access.checkRead?.(key);
          const level = remoteProjectLevel(key);
          return workspaces.resolve(key) === root && (level === "shell" ||
            (!needsShell && (level === "edit" || (readOnly && level === "read"))));
        };
      }
      read?.();
      return { extra, elevated, grant, canLaunch, commit: () => {
        if (remember && access.clientId) trust.set(access.clientId, key, provider, true);
      } };
    };
    async function projectReceipt(result:{session:Detail}) {
      const {session} = result, key = session.workspace_id;
      if (!session.team?.winnerTest) return result;
      let root: string | undefined;
      try {
        if (key && remoteProjectLevel(key) !== "none" && access.maxAccessLevel !== "none") {
          access.checkRead?.(key);
          root = workspaces.resolve(key);
        }
      } catch { /* inaccessible checkouts never show a current pass */ }
      const prior = session.team.winnerTest;
      const matches = () => !!root && !!prior.checkout && prior.checkout===projectCheckout(root,workspaces);
      let receipt = await refreshWinner(prior,matches() ? root : undefined,true);
      if (receipt.status!=="stale" && !matches()) receipt = await refreshWinner(prior);
      if (root && key) {
        access.checkRead?.(key);
        if (workspaces.resolve(key)!==root) throw new AdeError(409,"项目目录已变化，请重新打开。");
      }
      session.team.winnerTest = receipt;
      if (receipt.status === "stale") session.observation = "竞速 · 验证已过期，请重新核对文件";
      return result;
    }
    function teamTest(key: string, options: unknown, beforeRun?: () => void | Promise<void>) {
      const {test, testRunner} = (options ?? {}) as {test?:boolean; testRunner?:unknown};
      if (test !== true || !access.confirmTeamTest) return;
      const permitted = () => !isRemote || !!access.canElevate?.(key);
      // Read-only rechecks and human decisions may continue without a runner.
      if (!permitted()) return;
      const root = workspaces.resolve(key);
      return async (signal: AbortSignal, candidate?: string, index = 0, beforeStart?:()=>Promise<void>, onOutput?:(text:string)=>void) => {
        signal.throwIfAborted();
        if (!permitted() || workspaces.resolve(key) !== root) throw new AdeError(403,"测试权限或项目目录已改变。");
        const available = detectTests(candidate && index === -1 ? candidate : root);
        const runner = testRunner === "auto" ? available[0] : testRunner ?? "npm";
        if (!validRunner(runner) || !available.includes(runner))
          throw new AdeError(400,"未在项目根目录检测到对应测试配置。");
        const command = testRunners[runner] + (candidate && index === -1 ? "（竞速前冻结的原始测试，在临时副本执行所选代码）" : candidate ? `（竞速隔离副本 ${index + 1}，将执行该方案的代码）` : "");
        if (!await access.confirmTeamTest!(key,command) ||
            !permitted() || workspaces.resolve(key) !== root) throw new AdeError(403, "项目测试未获确认或授权已变化。");
        signal.throwIfAborted();
        await beforeRun?.();
        await beforeStart?.();
        signal.throwIfAborted();
        if (!permitted() || workspaces.resolve(key) !== root) throw new AdeError(403,"测试权限或项目目录已改变。");
        onOutput?.("正在运行 " + testRunners[runner] + " …");
        const result = await runTeamTest(candidate ?? root, signal, runner, onOutput);
        if (!permitted() || workspaces.resolve(key) !== root) throw new AdeError(403,"测试权限或项目目录已改变。");
        return { ...result, runner };
      };
    }
    function teamScope(data: unknown, start = false) {
      if (!data || typeof data !== "object") return;
      if ("isolated" in data || "workspacePath" in data) throw new AdeError(403, "隔离副本只能由主机分配。");
      if ((!start && "mode" in data && data.mode === "full") || ("allowElevated" in data && data.allowElevated === true) ||
          "fullAccess" in data) throw new AdeError(403, "只有主会话可以申请协作权限。");
      if (start && "mode" in data && data.mode === "full") {
        const team = body.team as {orchestration?:unknown;isolate?:unknown};
        if (team?.orchestration !== "dag" || team.isolate)
          throw new AdeError(403, "完全访问仅可用于非隔离的 DAG 会话协作。");
      }
    }
    function verifyMember(member: unknown, profileId?:string) {
      teamScope(member);
      const m = member as { provider?: unknown; kind?: unknown } | undefined;
      const prov = verify(m?.provider,profileId);
      if (m?.kind === "write" && isExtensionProvider(prov)) {
        const adapter = adapters.getEnabled(extensionAdapterId(prov));
        if (!adapter || !adapter.capabilities.includes("write")) {
          throw new AdeError(403, `扩展适配器「${adapter?.name || prov}」不具备文件写入能力，仅可用于规划、排查或只读复核节点。`);
        }
      }
    }
    function verifyTeam(data: unknown) {
      teamScope(data);
      const options = data as {
        writer?: unknown;
        reviewer?: unknown;
        orchestration?: unknown;
        agents?: unknown;
        routing?: unknown;
        blueprintMode?: unknown;
        blueprint?: { nodes?: Array<Record<string, unknown>> };
        tournament?: unknown;
      };
      if (options?.tournament === true) {
        const candidates = Array.isArray(options?.blueprint?.nodes) && options.blueprint.nodes.length
          ? options.blueprint.nodes.map((n) => ({ provider: n?.provider ?? n?.agent, model: n?.model, effort: n?.effort, kind: "write" }))
          : Array.isArray(options?.agents)
            ? options.agents.map((a) => ({ ...(a as Record<string, unknown>), kind: "write" }))
            : [];
        if (candidates.length < 2 || candidates.length > 8) {
          throw issue("同题多模型竞速需要选择 2 至 8 个参赛模型。");
        }
        candidates.forEach(member=>verifyMember(member));
        return;
      }
      if (options?.blueprintMode !== undefined && options.blueprintMode !== "strict" && options.blueprintMode !== "replan") {
        throw issue("无效的蓝图执行模式（仅支持 strict 或 replan）。");
      }
      if (options?.blueprintMode === "strict") {
        const bpNodes = options?.blueprint?.nodes;
        if (!Array.isArray(bpNodes) || !bpNodes.length || bpNodes.length > 24) {
          throw issue("严格按蓝图执行需要 1 至 24 个节点。");
        }
        const unavailable: string[] = [];
        for (const node of bpNodes) {
          const prov = node?.provider ?? node?.agent;
          try {
            verifyMember({ provider: prov, model: node?.model, effort: node?.effort });
          } catch (err) {
            const label = String(node?.title || node?.name || node?.id || "未命名节点");
            unavailable.push(`${label} (${String(prov || "未指定")}): ${err instanceof Error ? err.message : "不可用"}`);
          }
        }
        if (unavailable.length) {
          throw issue(`严格蓝图中有节点指定的 Agent/模型当前不可用，请替换后再启动：\n${unavailable.join("\n")}`);
        }
      }
      if (options?.routing === "auto") {
        if (options.orchestration !== "dag" || options.agents !== undefined ||
            options.writer !== undefined || options.reviewer !== undefined)
          throw issue("自动协作由主机加载候选模型，不能同时指定固定成员。");
        return;
      }
      if (options?.routing !== undefined) throw issue("无效的协作分工方式。");
      verifyMember(options?.writer);
      if (options?.reviewer !== undefined || options?.orchestration !== "dag" ||
          (options as { independentReview?: unknown })?.independentReview === true) {
        verifyMember(options?.reviewer);
      }
      if (options?.orchestration === "dag") {
        if (!Array.isArray(options.agents) || !options.agents.length) throw issue("请选择可用的协作 Agent。");
        options.agents.forEach(member=>verifyMember(member));
      }
    }
    async function executeTeamReviewAction(
      sid: string,
      op: "approve_step" | "return_step" | "reassign_step",
      cmdBody: Record<string, unknown>,
      current: { session: { workspace_id?: string; revision: number; node_accounts?:{node_id:string;account_id:string}[]; review_only_action?: string; team?: { round: number; fullAccess?: true; lead: { provider: Provider }; steps: Array<{ id: string; round: number; status: string; provider: Provider | "host" }> } } }
    ) {
      const key = current.session.workspace_id || "";
      const team = current.session.team;
      if (current.session.node_accounts?.length) assertHostAdmin("使用协作节点账号");
      workspaces.resolve(key);
      if (op === "reassign_step") {
        const provider = verify(cmdBody.provider);
        if (cmdBody.effort && cmdBody.effort !== "default" && !isExtensionProvider(provider)) {
          await catalogs.ensureEfforts(provider, cmdBody.model, cmdBody.effort);
        }
        verifyMember(cmdBody);
      }
      if (team) {
        for (const step of team.steps) {
          if (step.round !== team.round || step.provider === "host") continue;
          if (step.status === "pending" || (op === "return_step" && step.id === cmdBody.node_id)) {
            verify(step.provider,current.session.node_accounts?.find(a=>a.node_id===step.id)?.account_id);
          }
        }
      }
      const onlyReview = !!access.clientId && current.session.review_only_action === op;
      const grant = team?.fullAccess && !onlyReview ? (await compose(team.lead.provider, key, true, sid)).grant : undefined;
      return sessions.teamCommand(sid, cmdBody, teamTest(key, team), undefined, grant);
    }
    switch (method) {
      case "tournament.visual": {
        requireOrchestrator();
        if (access.clientId!=="desktop" || !access.visual) throw new AdeError(403,"请在桌面端进行候选页面验收。");
        if (closed || visualRunning) throw new AdeError(409,"请等待当前验收结束。");
        const detail=sessions.get(id,{tail_turns:1});
        if (!("session" in detail)) throw new AdeError(409,"请刷新竞速会话。");
        const {session}=detail;
        const team=session.team;
        const key=session.workspace_id;
        if (!team?.tournament || !key || !["ready","accepted","blocked","paused"].includes(team.phase))
          throw new AdeError(409,"请先等待候选方案执行完成。");
        if (!Array.isArray(body.node_ids) || body.node_ids.length<2 || body.node_ids.length>3 ||
            new Set(body.node_ids).size!==body.node_ids.length) throw issue("请选取 2 至 3 个不同的候选方案。");
        const entry=previewEntry(body.entry);
        const candidates=body.node_ids.map(node=>{
          const step=team.steps.find(s=>s.id===node && s.round===team.round && s.kind==="write" && s.status==="completed");
          if (!step?.snapshotDigest) throw new AdeError(409,"方案未完成或缺少快照凭据。");
          return {id:step.id,snapshotDigest:step.snapshotDigest};
        });
        const root=workspaces.resolve(key);
        const check=()=>{
          const current=sessions.metadata(id);
          if (closed || current.revision!==body.revision || current.archived || current.workspace_id!==key || workspaces.resolve(key)!==root)
            throw new AdeError(409,"会话、权限或项目已变化，请重新打开对比。");
        };
        check();
        visualRunning=true;
        try { return await examineCandidates(nodeWorkspaces,id,key,candidates,entry,access.visual,check); }
        finally { visualRunning=false; }
      }
      case "workbench.check": {
        const resolveRoot=reader(workspace);
        const root=resolveRoot();
        const guard=()=>{
          if (closed || !access.confirmTeamTest || (access.maxAccessLevel && access.maxAccessLevel!=="shell") ||
              remoteProjectLevel(workspace)!=="shell" || (isRemote && !access.canElevate?.(workspace)) || resolveRoot()!==root)
            throw new AdeError(403,"工作台测试需要终端权限和桌面确认。");
        };
        return workbenchChecks.request(body,{
          workspace,root,guard,owner:access.clientId || "desktop",
          git:async()=>{
            if (!existsSync(join(root,".git"))) return;
            const state=await gitRequest({workspace_id:workspace,operation:"status"},resolveRoot,workspaces,dir);
            if (!("head" in state)) throw new AdeError(409,"无法确认当前分支。");
            return {branch:state.branch,head:state.head,revision:state.revision};
          },
          test:async(runner,signal,before)=>{
            guard();
            const run=teamTest(workspace,{test:true,testRunner:runner},before);
            if (!run) throw new AdeError(403,"项目测试需要在电脑上确认。");
            if (winnerTests.has(workspace) || sessions.snapshots.writing(workspace) || sessions.snapshots.current(workspace))
              throw new AdeError(409,"请等待当前项目的写入或验证结束。");
            return sessions.snapshots.withWriter(workspace,()=>run(signal));
          },
        });
      }
      case "environment.plan":
        return {plan:environments.plan(workspace),status:environments.status(workspace)};
      case "environment.status":
        workspaces.resolve(workspace);
        return environments.status(workspace);
      case "environment.start":
        if (body.confirmed!==true || access.clientId!=="desktop" || !access.confirmEnvironment)
          throw new AdeError(403,"需要在桌面确认工作树环境。");
        await sessions.snapshots.drain(workspace);
        return environments.start(workspace,body.revision,body.prepare===true,body.auto_stop!==false,access.confirmEnvironment);
      case "environment.stop":
        if (!id) throw issue("请刷新并核对当前运行的环境。");
        return environments.stop(workspace,id);
      case "agent.defaults.get":
        return { defaults: agentDefaults.get() };
      case "agent.defaults.set":
        return { defaults: agentDefaults.update(body) };
      case "playbook.preview":
        return previewBundle(playbooks, body.file);
      case "playbook.install":
        return installBundle(playbooks, body);
      case "playbook.bundle":
      case "playbook.list": {
        let projectRoot: string | undefined;
        if (workspace) {
          try { if (remoteProjectLevel(workspace) !== "none") projectRoot = reader(workspace)(); } catch { /* global entries remain visible */ }
        }
        const items = playbooks.list({ projectRoot, pluginPlaybookDirs: plugins.enabledPlaybookDirs() });
        if (method === "playbook.bundle") {
          const selected = items.find(item=>item.id === id);
          if (!selected) throw new AdeError(404,"未找到可分享的蓝图。");
          return {bundle:bundlePlaybook(selected, body.publication)};
        }
        return { items: items.map(pb => ({ ...pb, outline: playbookPromptOutline(pb) })) };
      }
      case "playbook.save":
        return { playbook: playbooks.save(body) };
      case "playbook.from_team": {
        if (body.save === true) assertHostAdmin("保存全局蓝图");
        const sid = typeof body.session_id === "string" ? body.session_id : id;
        const { session } = sessions.get(sid);
        if (session.workspace_id) access.checkRead?.(session.workspace_id);
        const exportScope = body.scope === "latest_repair" ? "latest_repair" as const : "workflow" as const;
        const extracted = extractPlaybookFromTeam(session, {
          id: typeof body.playbook_id === "string" ? body.playbook_id : undefined,
          name: typeof body.name === "string" ? body.name : undefined,
          description: typeof body.description === "string" ? body.description : undefined,
          scope: exportScope,
        });
        const roundsInfo = session.team ? resolveTeamExportRounds(session.team as unknown as Record<string, unknown>) : null;
        const saved = body.save === true ? playbooks.save(extracted) : extracted;
        return {
          playbook: { ...saved, outline: playbookPromptOutline(saved) },
          saved: body.save === true,
          export_scope: exportScope,
          ...(roundsInfo ? {
            source_round: exportScope === "latest_repair" ? roundsInfo.latestRepairRound : roundsInfo.workflowRound,
            has_repair_rounds: roundsInfo.latestRepairRound !== null,
          } : {}),
        };
      }
      case "playbook.delete":
        return playbooks.delete(id);
      case "update.check": {
        const channel = body.channel === "beta" ? "beta" : "stable";
        return checkLatestRelease(undefined, typeof body.repo === "string" ? body.repo : undefined, channel);
      }
      case "update.download": {
        if (access.clientId && access.clientId !== "desktop") {
          throw new AdeError(403, "下载并校验安装包仅允许在桌面端执行。");
        }
        const channel = body.channel === "beta" ? "beta" : "stable";
        const repo = typeof body.repo === "string" ? body.repo : undefined;
        let targetVersion = typeof body.version === "string" ? body.version.trim() : "";
        let targetFilename = typeof body.filename === "string" && body.filename.trim() ? body.filename.trim() : undefined;
        let publishedAssets: string[] | undefined;
        if (!targetVersion || !targetFilename) {
          const latest = await checkLatestRelease(undefined, repo, channel);
          if (!targetVersion) {
            if (!latest.has_update || latest.status !== "update_available") {
              throw new AdeError(400, latest.message || "当前暂无可下载的新版本。");
            }
            targetVersion = latest.latest;
          }
          if ((latest.status === "update_available" || latest.status === "up_to_date") && latest.latest === targetVersion.replace(/^v/i, "")) {
            publishedAssets = latest.downloads?.available_assets;
            if (!targetFilename) {
              if (latest.downloads && !latest.downloads.recommended_available) {
                throw new AdeError(400, `当前平台（${process.platform}/${process.arch}）暂无 v${targetVersion} 的官方预构建更新包，请前往 Releases 页面查看。`);
              }
              targetFilename = latest.downloads?.recommended_filename || undefined;
            }
          }
        }
        return downloadAndVerifyRelease({
          storeDir: dir,
          version: targetVersion,
          repo,
          filename: targetFilename,
          publishedAssets,
        });
      }
      case "mcp.list":
        return mcpRegistry.list({ workspaceId: workspace || undefined, pluginMcpFiles: plugins.enabledMcpFiles() });
      case "mcp.register":
        return { server: mcpRegistry.register(body) };
      case "mcp.remove":
        return mcpRegistry.remove(id);
      case "mcp.grant": {
        if (!workspace) throw issue("请先选择已授权项目。");
        workspaces.resolve(workspace);
        const ids = Array.isArray(body.server_ids) ? body.server_ids.map(String) : [];
        return mcpRegistry.grantWorkspace(workspace, ids, { pluginMcpFiles: plugins.enabledMcpFiles() });
      }
      case "hook.list":
        return hooks.list();
      case "hook.save":
        return { hook: hooks.saveHook(body) };
      case "hook.toggle":
        if (typeof body.enabled !== "boolean") throw issue("请指定启用或停用状态。");
        return { hook: hooks.toggle(id, body.enabled) };
      case "hook.delete":
        return hooks.remove(id);
      case "hook.test":
        return { delivery: await hooks.testHook(id) };
      case "adapter.list":
        return adapters.list();
      case "adapter.save":
        return { adapter: adapters.saveAdapter(body) };
      case "adapter.toggle":
        if (typeof body.enabled !== "boolean") throw issue("请指定启用或停用状态。");
        return { adapter: adapters.toggle(id, body.enabled) };
      case "adapter.delete":
        return adapters.remove(id);
      case "adapter.test":
        return { result: await adapters.testAdapter(id) };
      case "adapter.probe": {
        if (body.top5 === true) {
          return { results: await adapters.probeTop5() };
        }
        if (Array.isArray(body.ids)) {
          const ids = body.ids.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 10);
          const results = [];
          for (const targetId of ids) results.push(await adapters.probeAdapter(targetId));
          return { results };
        }
        if (!id) throw issue("请指定要探测的适配器或预设 ID。");
        return { result: await adapters.probeAdapter(id) };
      }
      case "adapter.registry.sync": {
        const url = typeof body.url === "string" && body.url.trim() ? body.url.trim() : undefined;
        return await adapters.syncOfficialRegistry(undefined, url);
      }
      case "adapter.install": {
        const presetId = typeof body.id === "string" ? body.id.trim() : id;
        if (!presetId) throw issue("请指定要安装的适配器预设 ID。");
        if (access.clientId && access.clientId !== "desktop") {
          throw new AdeError(403, "下载并安装二进制扩展适配器仅允许在桌面端执行。");
        }
        return await adapters.installPreset(presetId);
      }
      case "plugin.list":
        return plugins.list();
      case "plugin.catalog":
        return { catalog: plugins.listCatalog() };
      case "plugin.install_catalog": {
        const catalogId = typeof body.catalog_id === "string" ? body.catalog_id.trim() : id;
        if (!catalogId) throw issue("请指定要安装的插件目录 ID。");
        return { plugin: plugins.installFromCatalog(catalogId) };
      }
      case "plugin.checks": return plugins.enabledChecks();
      case "plugin.preview": {
        if (access.clientId && access.clientId !== "desktop") throw new AdeError(403, "仅桌面端可浏览本机插件目录。");
        if (typeof body.source_dir !== "string" || !body.source_dir.trim()) throw issue("请提供本地插件目录路径。");
        return plugins.preview(body.source_dir.trim());
      }
      case "plugin.install": {
        if (access.clientId && access.clientId !== "desktop") throw new AdeError(403, "仅桌面端可安装本地插件包。");
        if (typeof body.source_dir !== "string" || !body.source_dir.trim()) throw issue("请提供本地插件目录路径。");
        return { plugin: plugins.install(body.source_dir.trim(),body.digest) };
      }
      case "plugin.toggle":
        if (typeof body.enabled !== "boolean") throw issue("请指定启用或停用状态。");
        return { plugin: plugins.toggle(id, body.enabled) };
      case "plugin.uninstall":
        return plugins.uninstall(id);
      case "host.cooperate":
        if (access.clientId!=="desktop" || !canStartBranch) throw new AdeError(403,"请从本机桌面发起跨主机分工。");
        return cooperation.request(body,(name,payload):Promise<unknown>=>dispatch(name,payload,access),
          async(key,suite,guard)=>{
            if (winnerTests.has(key) || sessions.snapshots.writing(key) || sessions.snapshots.current(key))
              throw new AdeError(409,"集成项目仍有未结束的任务。");
            const root=workspaces.resolve(key);
            const controller=new AbortController();
            winnerTests.set(key,controller);
            try {
              return await sessions.snapshots.withWriter(key,async()=>{
                const initial=await projectFingerprint(root,controller.signal);
                const test=teamTest(key,{test:true,testRunner:"auto"},async()=>{
                  await guard();
                  if (await projectFingerprint(root,controller.signal)!==initial)
                    throw new AdeError(409,"集成内容已变化，请重新检查。");
                });
                if (!test) throw new AdeError(403,"请在本机桌面确认集成测试。");
                return verifySuites(root,suite,test,controller.signal);
              });
            } finally {winnerTests.delete(key);}
          });
      case "session.cooperation":
        return cooperationSource(body,dir,workspaces,sessions,key=>{
          if (closed || !canStartBranch || remoteProjectLevel(key)!=="shell")
            throw new AdeError(403,"执行主机需要明确开放该项目的终端权限。");
          access.checkRead?.(key);
        },verify, access.clientId==="desktop" && access.confirmEnvironment ? ["start","install"] :
          access.maxAccessLevel==="shell" && access.cooperationEnvironment?.(workspace) ?
            access.cooperationEnvironment(workspace)?.mode==="install" ? ["start","install"] : ["start"] : []);
      case "host.list": {
        const localPerms = permissions.list();
        const localApprovals = new Set(localPerms.map(p => p.owner_id));
        hosts.syncHostState("local", {
          projects: workspaces.list().map(w => ({ id: w.id, name: w.name })),
          sessions: sessions.list().items.map(s => ({
            session_id: s.session_id,
            workspace_id: s.workspace_id,
            project: s.project,
            title: s.title,
            provider: s.provider,
            status: s.status,
            team_phase: s.team_phase,
            revision: s.revision,
            approval: localApprovals.has(s.session_id),
            queued: s.queued,
            queue_paused: s.queue_paused,
          })),
          permissions: localPerms.map(p => ({
            id: p.id,
            owner_id: p.owner_id,
            kind: p.kind,
            summary: p.title,
          })),
        });
        const activeHostId = hosts.getActiveHostId();
        return {
          active_host_id: activeHostId,
          cooperation: access.clientId==="desktop" && canStartBranch,
          hosts: hosts.listHosts().map(h => {
            const hostSessions = hosts.listSessions({ host_id: h.id });
            const hostPermissions = hosts.listPermissions(h.id);
            const pendingReviews = hostSessions.filter(s => s.team_phase === "awaiting_review").length;
            let binding:string | undefined;
            if (isHostAdmin && h.id!=="local") {
              try { binding=hosts.pairingIdentity(h.id); } catch { /* offline or no longer paired */ }
            }
            return {
              ...h,
              ...(binding && {host_binding:binding}),
              active: h.id === activeHostId,
              workspaces: hosts.listProjects(h.id),
              sessions: hostSessions,
              permissions: hostPermissions,
              pending_approvals: hostPermissions.length + pendingReviews,
            };
          }),
        };
      }
      case "host.switch": {
        const hid = typeof body.id === "string" ? body.id.trim() : "";
        if (!hid) throw issue("请选择要切换的目标主机。");
        return hosts.switchHost(hid);
      }
      case "host.reconnect": {
        const hid = typeof body.id === "string" ? body.id.trim() : "";
        if (!hid) throw issue("请指定要重连的远端主机。");
        const routes = isHostAdmin && Array.isArray(body.routes) ? body.routes.map(String).slice(0, 8) : undefined;
        return hosts.reconnectHost(hid, routes);
      }
      case "host.approve": {
        const hid = typeof body.host_id === "string" && body.host_id.trim() ? body.host_id.trim() : "local";
        if (hid !== "local") assertHostAdmin("跨主机远程审批");
        const kind = body.kind === "team_review" ? "team_review" as const : body.kind === "permission" ? "permission" as const : null;
        if (!kind) throw issue("请指定有效的审批类型（permission 或 team_review）。");
        return hosts.dispatchApproval(
          {
            host_id: hid,
            kind,
            permission_id: typeof body.permission_id === "string" ? body.permission_id : undefined,
            allow: typeof body.allow === "boolean" ? body.allow : undefined,
            remember: typeof body.remember === "boolean" ? body.remember : undefined,
            session_id: typeof body.session_id === "string" ? body.session_id : undefined,
            node_id: typeof body.node_id === "string" ? body.node_id : undefined,
            operation: typeof body.operation === "string"
              ? (body.operation as "approve_step" | "return_step" | "reassign_step")
              : undefined,
            revision: typeof body.revision === "number" ? body.revision : undefined,
            review_revision: typeof body.review_revision === "number" ? body.review_revision : undefined,
            prompt: typeof body.prompt === "string" ? body.prompt : undefined,
            provider: typeof body.provider === "string" ? body.provider : undefined,
            model: typeof body.model === "string" ? body.model : undefined,
          },
          (localMethod: string, localBody: Record<string, unknown>): Promise<unknown> => dispatch(localMethod, localBody, access)
        );
      }
      case "host.register": {
        const hid = typeof body.id === "string" && body.id.trim() ? body.id.trim().slice(0, 64) : "host-" + randomUUID().slice(0, 8);
        if (hid === "local") throw issue("不能覆盖本机主机标识。");
        const hname = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 80) : hid;
        const routes = Array.isArray(body.routes) ? body.routes.map(String).slice(0, 8) : [];
        const origin = typeof body.origin === "string" && body.origin.trim() ? body.origin.trim().slice(0, 256) : undefined;
        return {
          host: hosts.upsertHost({
            id: hid,
            name: hname,
            // Never trust caller-supplied online flag before an authenticated handshake.
            online: false,
            authenticated: false,
            connection_state: "unpaired",
            routes,
            ...(origin ? { origin } : {}),
          }),
        };
      }
      case "host.connect": {
        const hid = typeof body.id === "string" && body.id.trim() ? body.id.trim().slice(0, 64) : "host-" + randomUUID().slice(0, 8);
        return hosts.connectHost({
          id: hid,
          name: typeof body.name === "string" ? body.name : undefined,
          origin: String(body.origin ?? ""),
          code: String(body.code ?? ""),
          clientName: typeof body.client_name === "string" ? body.client_name : undefined,
          routes: Array.isArray(body.routes) ? body.routes.map(String).slice(0, 8) : undefined,
        });
      }
      case "host.probe": {
        const hid = typeof body.id === "string" ? body.id : "";
        if (hid) return hosts.probeHost(hid);
        const results = await Promise.all(
          hosts.listHosts().filter(h => h.id !== "local").map(h => hosts.probeHost(h.id))
        );
        return { hosts: results.map(r => r.host).filter(Boolean) };
      }
      case "host.dispatch": {
        const hid = typeof body.host_id === "string" ? body.host_id : "";
        const remoteMethod = typeof body.method === "string" ? body.method : "";
        const remoteBody = body.body && typeof body.body === "object" && !Array.isArray(body.body)
          ? (body.body as Record<string, unknown>)
          : {};
        if (!hid || !remoteMethod) throw issue("请指定目标主机和远端操作。");
        if (hid === "local" && body.host_binding===undefined) return dispatch(remoteMethod, remoteBody, access);
        assertHostAdmin("跨主机转发操作");
        const binding=hosts.pairingIdentity(hid);
        if (body.host_binding!==undefined && body.host_binding!==binding)
          throw new AdeError(409,"主机配对已变化，请刷新列表并在原主机核对消息。");
        const response=(await hosts.dispatchRemote(hid, remoteMethod, remoteBody)) as Record<string, unknown>;
        if (binding!==hosts.pairingIdentity(hid)) throw new AdeError(409,"主机配对已变化，请在原主机核对消息。");
        return remoteMethod==="session.get" ? {...response,host_binding:binding} : response;
      }
      case "host.draft": {
        const hid = typeof body.host_id === "string" ? body.host_id : "";
        const sid = typeof body.session_id === "string" ? body.session_id : "";
        if (!hid || !sid) throw issue("请指定主机和会话编号。");
        if (typeof body.text === "string") hosts.setDraft(hid, sid, body.text);
        return { host_id: hid, session_id: sid, text: hosts.getDraft(hid, sid) };
      }
      case "host.revoke": {
        const hid = typeof body.id === "string" ? body.id : "";
        if (!hid || hid === "local") throw issue("请选择要撤销的远端主机。");
        await hosts.revokeRemote(hid);
        return { ok: true, id: hid, revoked: true };
      }
      case "trigger.list":
        return { items: triggers.list() };
      case "trigger.create": {
        if (workspace) workspaces.resolve(workspace);
        return { trigger: triggers.create(body) };
      }
      case "trigger.toggle": {
        if (typeof body.enabled !== "boolean") throw issue("请指定启用或停用状态。");
        return { trigger: triggers.toggle(id, body.enabled) };
      }
      case "trigger.delete":
        return triggers.remove(id);
      case "trigger.fire": {
        return triggers.fire(
          id,
          {
            delivery_id: typeof body.delivery_id === "string" ? body.delivery_id : undefined,
            now_ms: typeof body.now_ms === "number" ? body.now_ms : undefined,
            missed_slots: typeof body.missed_slots === "number" ? body.missed_slots : undefined,
            payload_summary: typeof body.payload_summary === "string" ? body.payload_summary : undefined,
            source: body.source === "webhook" ? "webhook" : "manual",
          },
          inspectTriggerSession,
          (trigger, payloadSummary) => executeTrigger(trigger, payloadSummary, access)
        );
      }
      case "trigger.inbound_receive": {
        if (isRemote && !access.clientId?.startsWith("webhook:")) {
          throw new AdeError(403, "入站触发器回调仅允许经由受控 Webhook 入口调用。");
        }
        const rawChannel = typeof body.channel === "string" ? body.channel.trim().toLowerCase() : "generic";
        const channel: InboundChatChannel =
          rawChannel === "feishu" || rawChannel === "dingtalk" || rawChannel === "wecom" ? rawChannel : "generic";
        const payload = body.payload && typeof body.payload === "object" && !Array.isArray(body.payload)
          ? (body.payload as Record<string, unknown>)
          : {};
        const headers = body.headers && typeof body.headers === "object" && !Array.isArray(body.headers)
          ? (body.headers as Record<string, string | string[] | undefined>)
          : {};
        const secret = typeof body.secret === "string" ? body.secret : process.env.MY_MATE_ADE_WEBHOOK_SECRET || "";
        const wecomAesKey = typeof body.wecom_aes_key === "string" ? body.wecom_aes_key : process.env.MY_MATE_ADE_WECOM_AES_KEY || "";
        const wecomCorpId = typeof body.wecom_corp_id === "string" ? body.wecom_corp_id : process.env.MY_MATE_ADE_WECOM_CORP_ID || "";
        const query = body.query && typeof body.query === "object" && !Array.isArray(body.query)
          ? (body.query as Record<string, string | undefined>)
          : undefined;
        const rawXml = typeof body.raw_xml === "string" ? body.raw_xml : undefined;
        const requireSecret = body.require_secret === true;
        const msg = parseInboundWebhook(channel, payload, headers, {
          secret,
          requireSecret,
          ...(wecomAesKey ? { wecomAesKey } : {}),
          ...(wecomCorpId ? { wecomCorpId } : {}),
          ...(query ? { query } : {}),
          ...(rawXml ? { rawXml } : {}),
          nowMs: typeof body.now_ms === "number" ? body.now_ms : undefined,
        });
        if (msg.challenge) {
          return { ok: true, challenge: msg.challenge, channel };
        }
        const triggerId = typeof body.trigger_id === "string" ? body.trigger_id.trim() : id;
        const trig = triggers.list().find((t) => t.id === triggerId);
        if (!trig) throw new AdeError(404, "未找到对应的入站触发器。");
        const webhookLevel = access.clientId?.startsWith("webhook:")
          ? access.projectLevel?.(trig.workspace_id || "")?.level
          : undefined;
        if (webhookLevel === "none") {
          throw new AdeError(403, "当前无头服务未开启项目访问权限（--access none），已拒绝入站 Webhook 操作。");
        }
        const targetSessionId = trig.session_id || trig.last_session_id || "";
        const channelVerification = INBOUND_CHANNEL_VERIFICATION[channel];
        if (msg.directive.kind === "status") {
          const st = targetSessionId ? inspectTriggerSession(targetSessionId) : null;
          let reviewNodeId: string | undefined;
          let reviewNodeTitle: string | undefined;
          if (st?.exists && st.team_phase === "awaiting_review" && targetSessionId) {
            try {
              const cur = sessions.get(targetSessionId, { tail_turns: 1 });
              const team = "session" in cur ? cur.session.team : undefined;
              reviewNodeId = team?.reviewId;
              reviewNodeTitle = team?.steps.find((s) => s.id === reviewNodeId)?.title;
            } catch { /* ignore */ }
          }
          return {
            ok: true,
            channel,
            channel_verification: channelVerification,
            action: "status",
            trigger_id: trig.id,
            session_id: targetSessionId,
            ...(reviewNodeId ? { review_node_id: reviewNodeId, review_node_title: reviewNodeTitle } : {}),
            summary: st?.exists
              ? `会话 ${targetSessionId} 状态：${st.status}${st.team_phase === "awaiting_review" ? `（等待人工审核${reviewNodeTitle ? ` · ${reviewNodeTitle}` : ""}）` : ""}`
              : "触发器就绪，尚无关联活跃会话。",
          };
        }
        if (msg.directive.kind === "approve" || msg.directive.kind === "reject") {
          if (webhookLevel === "read") {
            throw new AdeError(403, "当前无头服务为只读档位（--access read），群聊 Webhook 仅支持查询「状态」，不支持审批或写操作。");
          }
          const directive = msg.directive;
          const nowMs = typeof body.now_ms === "number" ? body.now_ms : undefined;
          const deliveryRes = await triggers.runInboundDelivery(
            trig.id,
            { delivery_id: msg.delivery_id, now_ms: nowMs, session_id: targetSessionId || undefined },
            async () => {
              if (!targetSessionId) {
                return { ok: false, reason: "当前触发器尚未绑定关联会话，无法执行群聊审批。" };
              }
              const cur = sessions.get(targetSessionId, { tail_turns: 1 });
              if (!("session" in cur)) {
                return { ok: false, reason: "关联会话不存在，无法执行群聊审批。" };
              }
              const team = cur.session.team;
              if (!team || team.phase !== "awaiting_review" || !team.reviewId) {
                return { ok: false, session_id: targetSessionId, reason: "当前关联会话没有等待审核的节点。" };
              }
              const op = directive.kind === "approve" ? "approve_step" : "return_step";
              const promptText = directive.kind === "reject" ? directive.reason : directive.note;
              const reqId = "inb_" + createHash("sha256").update(`${trig.id}:${msg.delivery_id}`).digest("hex").slice(0, 32);
              const res = await executeTeamReviewAction(
                targetSessionId,
                op,
                {
                  action: "team",
                  operation: op,
                  request_id: reqId,
                  revision: cur.session.revision,
                  node_id: team.reviewId,
                  ...(promptText ? { prompt: promptText } : {}),
                },
                cur
              );
              return {
                ok: true,
                session_id: targetSessionId,
                reason: `${channel}:${msg.sender} 执行 ${op}（节点 ${team.reviewId}）`,
                data: { op, node_id: team.reviewId, result: res },
              };
            }
          );
          if (deliveryRes.duplicate) {
            return {
              ok: true,
              duplicate: true,
              channel,
              channel_verification: channelVerification,
              action: directive.kind,
              trigger_id: trig.id,
              delivery_id: msg.delivery_id,
              session_id: targetSessionId,
              sender: msg.sender,
              message: "重复消息已去重，未重复审批。",
            };
          }
          if (deliveryRes.disabled) {
            return {
              ok: false,
              duplicate: false,
              channel,
              channel_verification: channelVerification,
              action: directive.kind,
              trigger_id: trig.id,
              delivery_id: msg.delivery_id,
              message: "触发器已停用。",
            };
          }
          if (!deliveryRes.ok || !deliveryRes.data) {
            return {
              ok: false,
              duplicate: false,
              channel,
              channel_verification: channelVerification,
              action: directive.kind,
              trigger_id: trig.id,
              delivery_id: msg.delivery_id,
              session_id: targetSessionId,
              message: deliveryRes.run.reason || "当前关联会话没有等待审核的节点。",
            };
          }
          return {
            ok: true,
            duplicate: false,
            channel,
            channel_verification: channelVerification,
            action: deliveryRes.data.op,
            trigger_id: trig.id,
            delivery_id: msg.delivery_id,
            session_id: targetSessionId,
            node_id: deliveryRes.data.node_id,
            sender: msg.sender,
            result: deliveryRes.data.result,
          };
        }
        if (webhookLevel === "read") {
          throw new AdeError(403, "当前无头服务为只读档位（--access read），群聊 Webhook 仅支持查询「状态」，不支持发起新任务。");
        }
        const summary = `[${channel}:${msg.sender}] ${msg.directive.prompt}`;
        const fired = await triggers.fire(
          trig.id,
          {
            delivery_id: msg.delivery_id,
            payload_summary: summary,
            source: "webhook",
          },
          inspectTriggerSession,
          (trigger, payloadSummary) => executeTrigger(trigger, payloadSummary, access)
        );
        return {
          ok: true,
          channel,
          channel_verification: channelVerification,
          action: "task",
          sender: msg.sender,
          delivery_id: msg.delivery_id,
          fired,
        };
      }
      case "workspace.pin": {
        if (access.maxAccessLevel === "none" || access.maxAccessLevel === "read") {
          throw new AdeError(403, "当前只读或无权限档位不允许修改项目置顶状态。");
        }
        const list = workspaces.setPinned(body.id, body.pinned);
        const stripPath = isRemote;
        return {
          workspaces: stripPath
            ? list.map(({ id, name, pinned }) => (pinned ? { id, name, pinned: true } : { id, name }))
            : list,
        };
      }
      case "workspace.reorder": {
        if (access.maxAccessLevel === "none" || access.maxAccessLevel === "read") {
          throw new AdeError(403, "当前只读或无权限档位不允许修改项目排序。");
        }
        const list =
          body.ids !== undefined
            ? workspaces.reorder(body.ids)
            : workspaces.move(body.id, body.direction);
        const stripPath = isRemote;
        return {
          workspaces: stripPath
            ? list.map(({ id, name, pinned }) => (pinned ? { id, name, pinned: true } : { id, name }))
            : list,
        };
      }
      case "workspace.node.list": {
        if (workspace) {
          if (isRemote && remoteProjectLevel(workspace) === "none") {
            throw new AdeError(403, "查看节点调试工作区需要此项目的浏览权限。");
          }
          access.checkRead?.(workspace);
          workspaces.resolve(workspace);
        } else if (isRemote && access.maxAccessLevel === "none") {
          throw new AdeError(403, "当前无头服务未开启项目访问权限（--access none）。");
        }
        const allItems = nodeWorkspaces.list(wsId => {
          try { return workspaces.resolve(wsId); } catch { return undefined; }
        });
        const filtered = allItems.filter(item => {
          if (workspace && item.workspace_id !== workspace) return false;
          if (isRemote && remoteProjectLevel(item.workspace_id) === "none") return false;
          return true;
        });
        return {
          items: isRemote
            ? filtered.map(({ path: _p, snapshot_dir: _s, ...rest }) => rest)
            : filtered,
        };
      }
      case "workspace.node.retain": {
        const sid = typeof body.session_id === "string" ? body.session_id : "";
        const nodeId = typeof body.node_id === "string" ? body.node_id : "";
        if (!sid || !nodeId) throw issue("请指定会话和节点编号。");
        const detail = sessions.get(sid, { tail_turns: 1 });
        if (!("session" in detail) || !detail.session.workspace_id) throw new AdeError(403, "会话未关联授权项目。");
        const wsId = detail.session.workspace_id;
        if (isRemote) {
          const lvl = remoteProjectLevel(wsId);
          if (lvl !== "edit" && lvl !== "shell") {
            throw new AdeError(403, "保留节点调试工作区需要此项目的编辑权限。");
          }
        }
        const root = workspaces.resolve(wsId);
        const step = detail.session.team?.steps.find(s => s.id === nodeId);
        if (!step) throw new AdeError(404, "未找到对应协作节点。");
        const retained = nodeWorkspaces.retain({
          session_id: sid,
          node_id: nodeId,
          node_title: step.title,
          snapshot_digest: step.snapshotDigest,
          require_snapshot: !!detail.session.team?.tournament && step.kind === "write",
          workspace_id: wsId,
          source_root: root,
        });
        if (isRemote) {
          const { path: _p, snapshot_dir: _s, ...safe } = retained;
          return { workspace: safe };
        }
        return { workspace: retained };
      }
      case "workspace.node.release": {
        const nwId = typeof body.id === "string" ? body.id : "";
        if (!nwId) throw issue("请指定要释放的工作区编号。");
        const existing = nodeWorkspaces.list().find(i => i.id === nwId);
        if (existing && isRemote) {
          const lvl = remoteProjectLevel(existing.workspace_id);
          if (lvl !== "edit" && lvl !== "shell") {
            throw new AdeError(403, "释放节点调试工作区需要此项目的编辑权限。");
          }
        }
        let srcRoot: string | undefined;
        if (existing) {
          try { srcRoot = workspaces.resolve(existing.workspace_id); } catch { /* workspace already removed */ }
        }
        return nodeWorkspaces.release(nwId, srcRoot, body.force === true);
      }
      case "permission.diagnose": {
        const sid = typeof body.session_id === "string" ? body.session_id : "";
        let sessionDetail: ReturnType<typeof sessions.get> | undefined;
        let wsId = workspace;
        if (sid) {
          sessionDetail = sessions.get(sid, { tail_turns: 1 });
          if ("session" in sessionDetail && !wsId) wsId = sessionDetail.session.workspace_id || "";
        }
        let wsInfo: { id: string; name: string; authorized: boolean } | undefined;
        if (wsId) {
          try {
            wsInfo = { id: wsId, name: workspaceName(wsId), authorized: true };
          } catch {
            wsInfo = { id: wsId, name: wsId, authorized: false };
          }
        }
        const levelInfo = wsId && access.projectLevel
          ? access.projectLevel(wsId)
          : {
              level: (!access.clientId || access.clientId === "desktop")
                ? "shell" as Level
                : access.canElevate?.(wsId) ? "shell" as Level : (() => {
                    if (!wsId) return "none" as Level;
                    try { access.checkRead?.(wsId); return "read" as Level; } catch { return "none" as Level; }
                  })(),
              remembered: !access.clientId || access.clientId === "desktop",
            };
        const clientKey = access.clientId || "desktop";
        const providersList = (["codex", "claude", "gemini", "antigravity"] as const).map(provider => {
          const available = roster.some(a => a.id === provider && a.available);
          const canElevate = Boolean(wsInfo?.authorized && access.canElevate?.(wsId));
          const remembered = Boolean(wsId && trust.has(clientKey, wsId, provider));
          const temporary = Boolean(wsId && [...teamGrants.values()].some(clients => {
            const item = clients.get(clientKey);
            return item?.workspace === wsId && item.provider === provider && !item.remembered;
          }));
          return { provider, available, remembered, temporary, canElevate };
        });
        const team = sessionDetail && "session" in sessionDetail && sessionDetail.session.team
          ? {
              fullAccess: sessionDetail.session.team.fullAccess,
              reviewOnlyAction: sessionDetail.session.review_only_action,
            }
          : undefined;
        return {
          report: diagnosePermissions({
            clientId: clientKey,
            workspace: wsInfo,
            projectLevel: levelInfo.level,
            projectRemembered: levelInfo.remembered,
            providers: providersList,
            team,
          }),
        };
      }
      case "artifact.list":
        return artifacts.list(id,body.refresh===true);
      case "node.changes": {
        const node=body.node_id;
        if(typeof node!=="string"||!node) throw issue("请选择一个任务节点。");
        const chat=id.startsWith("ade_");
        const record=chat?sessions.metadata(id):workflows.get(id).workflow;
        const key=record.workspace_id;
        if(!key) throw new AdeError(403,"请选择已授权项目。");
        reader(key)();
        if (body.revision!==undefined && body.revision!==record.revision)
          throw new AdeError(409,"任务已有更新，请重新打开节点变更。");
        const diff=chat?sessions.changes(id,node):workflows.changes(id,node);
        if(!diff||diff.workspaceId!==key) throw new AdeError(404,"该节点没有可用的变更记录，旧任务请查看项目变更。");
        const {workspaceId,...changes}=diff;
        return {changes};
      }
      case "harness.forgetFull": {
        if (!access.clientId) throw new AdeError(403, "此客户端不能管理完全访问权限。");
        if(body.provider!=="codex" && body.provider!=="claude" && body.provider!=="antigravity") throw issue("请核对 Agent。");
        const provider = body.provider;
        trust.set(access.clientId, workspace, provider, false);
        for(const clients of teamGrants.values()) {
          const item=clients.get(access.clientId);
          if(item?.workspace===workspace&&item.provider===provider) clients.delete(access.clientId);
        }
        return { ok: true };
      }
      case "harness.options": {
        if (scanning) await scanning;
        const provider = verify(body.provider);
        if (workspace) workspaces.resolve(workspace);
        // Passive rendering reuses a warm snapshot. Opening the effort picker
        // also resolves the CLI default when the user did not set a model ID.
        const levels = isExtensionProvider(provider)
          ? []
          : await catalogs.ensureEfforts(provider, body.model, undefined,
              body.discover === true || (body.discover !== false && Boolean(body.model)));
        const options = harnessOptions(provider, typeof body.model === "string" ? body.model : undefined, !!workspace, levels);
        const modes = options.modes.filter((m) => !m.elevated || (workspace && access.canElevate?.(workspace)));
        const canRemember = !!access.clientId && !!access.confirmFull && modes.some(m => m.elevated);
        return { ...options, modes, ...(canRemember ? {
          can_remember_full: true, remembered_full: trusted(provider, workspace),
        } : {}) };
      }
      case "composer.list": {
        if (scanning) await scanning;
        // Browsing project files or skills does not launch an adapter. A saved
        // extension may still be undergoing installation or authentication.
        if (!isExtensionProvider(body.provider) || !adapters.getEnabled(extensionAdapterId(body.provider)))
          verify(body.provider);
        const read = workspace ? reader(workspace) : undefined;
        read?.();
        const result = await composerList(body, read, plugins.enabledSkillDirs());
        read?.();
        return result;
      }
      case "attachment.upload":
        if (access.maxAccessLevel === "none" || access.maxAccessLevel === "read") {
          throw new AdeError(403, "当前无头服务档位不允许上传附件。");
        }
        return uploadAttachment(dir, body, access.clientId || "desktop");
      case "attachment.remove":
        if (access.maxAccessLevel === "none" || access.maxAccessLevel === "read") {
          throw new AdeError(403, "当前无头服务档位不允许移除附件。");
        }
        return removeAttachment(dir, body.id, access.clientId || "desktop");
      case "attachment.preview": {
        const clientId = access.clientId || "desktop";
        const { attachmentId, requireClient, check } = attachmentGuard(body);
        const result = readAttachmentForPreview(dir, attachmentId, {
          clientId,
          requireClient,
          remote: clientId !== "desktop",
        });
        check();
        if (body.thumbnail === true) {
          if (!result.mime.startsWith("image/")) throw new AdeError(415, "只有图片支持缩略图。");
          if (result.mime === "image/svg+xml") {
            if (result.size <= 128 * 1024) return result;
            throw new AdeError(415, "不支持生成缩略图。");
          }
          if (access.thumbnail && result.encoding === "base64") {
            try {
              return access.thumbnail(result);
            } catch {
              /* Fall back to bounded original bytes for formats nativeImage does not decode (e.g. WebP/GIF). */
            }
          }
          if (result.encoding === "base64" && /^image\/(?:png|jpeg|webp|gif)$/.test(result.mime) && result.size <= 150 * 1024) {
            return result;
          }
          throw new AdeError(415, "不支持生成缩略图。");
        }
        return result;
      }
      case "artifact.preview": {
        if(body.version!==undefined) return artifacts.open(id,body.version);
        const { root, text, check } = previewGuard(body);
        if (body.team_step && body.probe === true) {
          const missing = await missingTeamFiles(root,text);
          check();
          return {missing};
        }
        const path = body.path;
        const generated = generatedRoot(text, path);
        if (generated) {
          if (body.thumbnail || !access.confirmGenerated || typeof path !== "string")
            throw new AdeError(403, "图片在 Agent 私有产出目录，请在电脑上点开确认，或让 Agent 保存到当前项目。");
          if (!await access.confirmGenerated(path)) throw new AdeError(403, "已取消打开这张图片。");
          check();
        }
        const artifact = generated ? {file:await previewGenerated(text, path, generated),path} :
          await previewArtifact(root, text, path).catch(error => {
            if (body.team_step && body.reviewMode === true && error instanceof AdeError && error.status === 404)
              return null;
            throw error;
          });
        // A project may be revoked, switched or replaced while reading a large file.
        check();
        if (!artifact) return {missing:true};
        const result = artifact.file;
        const htmlPath = artifact.path;
        if ((body.sequence || (body.team_step && body.reviewMode === true)) && !body.thumbnail &&
            result.mime === "text/html" && typeof htmlPath === "string") {
          const sources = () => {
            const {session} = sessions.get(id);
            if (typeof body.sequence === "number") {
              // An accepted DAG becomes a normal reply. Its page may be
              // linked again later without repeating the CSS and JS links.
              const sources = [text];
              let remaining = 12;
              for (let i=body.sequence-2;i>=0 && remaining;i--) {
                const prior = session.events[i];
                if (!prior || scopeBoundary(prior)) break;
                if (prior.incomplete || !reply(prior)) continue;
                remaining--;
                if (cited(prior.text,htmlPath)) sources.push(prior.text);
              }
              return sources;
            }
            const team = session.team;
            const selected = team?.steps.find(s => s.id === body.team_step);
            return team?.steps.filter(s => s.round === selected?.round && s.status === "completed" &&
              (s.kind === "write" || s.kind === "inspect")).map(s => s.summary) ?? [];
          };
          const before = sources();
          const assets = await htmlCompanions(root,htmlPath,result.content,before);
          check();
          if (JSON.stringify(sources()) !== JSON.stringify(before)) throw new AdeError(409,"交付内容已更新，请重试。");
          return {...result,assets};
        }
        if (body.thumbnail === true) {
          if (!access.thumbnail || !result.mime.startsWith("image/") || result.encoding !== "base64")
            throw new AdeError(415, "不支持生成缩略图。");
          return access.thumbnail(result);
        }
        return result;
      }
      case "artifact.download": {
        const { root, text, check } = previewGuard(body);
        const offset = body.offset === undefined ? 0 : body.offset;
        const length = body.length === undefined ? DOWNLOAD_CHUNK_BYTES : body.length;
        const fingerprint = typeof body.fingerprint === "string" && body.fingerprint ? body.fingerprint : undefined;
        if (typeof offset !== "number" || typeof length !== "number")
          throw new AdeError(400, "下载分片参数无效。");
        const chunk = await downloadArtifactChunk(root, text, body.path, offset, length, fingerprint);
        check();
        return chunk;
      }
      case "overview":
        return {
          version: APP_VERSION,
          build: hostBuild(), task_limit: taskLimit,
          agent_slots: pool.status(),
          chat_recovery: true,
          session_status: true,
          session_changes: true,
          temporary_profile: true,
          edition: orchestrator.info.edition,
          orchestrator_engine: orchestrator.info,
          account_profiles: isHostAdmin,
          account_branch: isHostAdmin && canStartBranch,
          node_accounts: isHostAdmin,
          ...orchestrator.capabilities,
          branch_task: canStartBranch,
          worktree_environment: access.clientId==="desktop" && !!access.confirmEnvironment,
          delivery_supported:true,
          artifact_thumbnails: !!access.thumbnail,
          tournament_visual: orchestrator.capabilities.team_dag && access.clientId==="desktop" && !!access.visual,
          chat_queue: true,
          send_receipts: true,
          git_supported: true,
          workbench_checks: !!access.confirmTeamTest && (!access.maxAccessLevel || access.maxAccessLevel==="shell"),
          team_test_workspaces: access.confirmTeamTest && isRemote ?
            workspaces.list().filter(w=>access.canElevate?.(w.id)).map(w=>w.id) : [],
          session_fork: true,
          session_rewind: true,
          first_turn_rewind: true,
          permission_diagnose: true,
          multi_host_monitor: true,
          triggers_supported: true,
          ecosystem_supported: true,
          workbench_supported: Boolean(access.workbenchSupported || !isRemote),
          attachments_max_bytes: MAX_ATTACHMENT_BYTES,
          attachment_previews: true,
          agent_defaults: agentDefaults.get(),
          playbooks: playbooks
            .list({ pluginPlaybookDirs: plugins.enabledPlaybookDirs() })
            .slice(0, 8)
            .map(pb => ({ ...pb, outline: playbookPromptOutline(pb) })),
          agents: [...roster, ...extensionRoster()],
          catalog_versions: catalogVersions(),
          permissions: permissions.list(),
          workspaces: workspaces.list().map(({ id, name, pinned }) => (pinned ? { id, name, pinned: true } : { id, name })),
          scanning: !!scanning,
          failed,
          sessions: sessions.list().items,
          workflows: workflows.list().items,
        };
      case "permission.respond": {
        if (isRemote && body.allow === true) {
          if (access.maxAccessLevel === "none") {
            throw new AdeError(403, "当前无头服务未开启项目访问权限（--access none），无法批准工具权限。");
          }
          const pendingReq = permissions.list().find(p => p.id === id);
          if (pendingReq) {
            let wsKey = "";
            try {
              wsKey = pendingReq.owner_id.startsWith("ade_")
                ? (sessions.metadata(pendingReq.owner_id).workspace_id || "")
                : (workflows.get(pendingReq.owner_id).workflow.workspace_id || "");
            } catch { /* let permissions.respond surface stale request */ }
            if (wsKey) {
              const lvl = remoteProjectLevel(wsKey);
              const readOnlyKind = pendingReq.kind === "read" || pendingReq.kind === "search" || pendingReq.kind === "list";
              const shellKind = pendingReq.kind === "execute";
              if (lvl === "none" || (shellKind && lvl !== "shell") || (!readOnlyKind && lvl === "read")) {
                throw new AdeError(403, "当前设备缺少批准该工具请求的对应项目权限，请在桌面端确认或提升设备授权。");
              }
            }
          }
        }
        return permissions.respond(id, body.allow);
      }
      case "usage.summary": {
        const days = body.days ?? 7;
        if (typeof days !== "number" || ![0, 1, 7, 30].includes(days)) throw issue("请选择统计时间范围。");
        return summarize([sessions.usage(), workflows.usage()], days);
      }
      case "account.list":
        return { accounts: profiles.list().map(a => ({...a,
          ...pool.budget.report({provider:a.provider,accountId:a.id},[])})) };
      case "account.save": {
        const account=profiles.save(body,key=>workspaces.resolve(key));
        pool.checkAccount(account);
        for (const ticket of activeProfiles) if (ticket.id===account.id &&
          (!account.enabled || !(ticket.workspace ? account.workspace_ids.includes(ticket.workspace) : account.allow_chat)))
          ticket.controller.abort(new AgentFailure("账号授权已撤销，已中止本轮调用。","permission"));
        if (!account.enabled) {
          accountQuotas.get(account.id)?.reset();
          accountQuotas.delete(account.id);
        }
        return {account};
      }
      case "account.probe":
        return profiles.probe(id);
      case "usage.quota": {
        const account = body.account_id === undefined ? undefined : (() => {
          assertHostAdmin("查询独立账号");
          const selected=profiles.get(body.account_id);
          if (!selected.enabled || selected.provider!==body.provider) throw new AdeError(403,"账号不可用。");
          return selected;
        })();
        const provider=verify(body.provider,account?.id);
        const scope={provider,accountId:account?.id};
        const result=await quotasFor(account?.id).read(provider);
        if (result.status==="ok" && !result.passive) pool.budget.observe(scope,result.windows,Date.parse(result.at!));
        return {...result,...pool.budget.report(scope,result.windows)};
      }
      case "models.list": {
        if (scanning) await scanning;
        if (failed || scanning) throw issue("请重新检测本机 Agent。");
        const provider = verify(body.provider);
        if (isExtensionProvider(provider)) {
          const adapter = adapters.getEnabled(extensionAdapterId(provider))!;
          const modelId = adapter.model || adapter.id;
          const result = {
            source: "adapter",
            version: "adapter:" + adapter.id + ":" + modelId,
            models: [{ id: modelId, name: adapter.name + (adapter.model ? " · " + adapter.model : "") }],
          };
          return body.versioned === true ? result : { source: result.source, models: result.models };
        }
        const result = await catalogs.list(provider, body.refresh === true);
        const route = provider === "claude" && readClaude();
        if (route) {
          result.models = claudeMenu(result.models,route);
          result.version += "/" + route.version;
        }
        return body.versioned === true ? result : { source: result.source, models: result.models };
      }
      case "session.search":
        return sessions.search(body.query);
      case "session.get": {
        const result = sessions.get(id, body, access.checkRead);
        const details = "session" in result && result.session.team?.winnerTest ? await projectReceipt(result) : result;
        if (body.include_pending_permissions === true) {
          // No permission payload is needed to stop observers at a human gate.
          return {...details,pending_permissions:permissions.list().filter(request => request.owner_id === id).length};
        }
        return details;
      }
      case "session.status":
        return { session: sessions.metadata(id), ...(sessions.snapshots.finishSession(id) ? {snapshot_pending:true} : {}),
          permissions: permissions.list().filter(request => request.owner_id === id) };
      case "session.changes": {
        const session = sessions.metadata(id);
        const key = session.workspace_id;
        if (!key || remoteProjectLevel(key) === "none" || access.maxAccessLevel === "none")
          throw new AdeError(403, "查看会话变更需要项目浏览权限。");
        if (body.revision !== session.revision || workspace !== key)
          throw new AdeError(409, "会话或项目已变化，请刷新后重试。");
        const check = reader(key);
        check();
        await sessions.snapshots.drain(key);
        check();
        const preview = await sessions.previewRewind(id, {revision:session.revision, to_sequence:0});
        check();
        if (remoteProjectLevel(key) === "none") throw new AdeError(403, "项目浏览权限已失效。");
        if (!preview.checkpoint_complete || preview.pending_recovery)
          throw new AdeError(409, preview.degrade_reason || "首轮前的文件基线暂不可用，请核对 Git 变更。");
        // Reuse the verified snapshot inventory without revealing blobs,
        // hashes, history or a write-capable rewind token to the change list.
        const external = new Set(preview.manual_edits);
        const entries = preview.file_diffs.map(({path,status}) => ({path,status,external:external.has(path)}));
        return {session_id:id, revision:session.revision, workspace_id:key, scope:"since_start",
          entries:entries.slice(0,1000), total:entries.length, truncated:entries.length>1000,
          external_count:preview.manual_edits.length,latest_verified:!!sessions.completedFileState(id,key,session.revision)};
      }
      case "session.receipt":
        return sessions.receipt(id, body.request_id);
      case "session.handoff_summary": {
        const session = sessions.handoffDetail(id, key => reader(key)());
        let maxChars: number;
        if (body.budget !== undefined && (typeof body.budget !== "string" || !["compact", "standard", "extended"].includes(body.budget))) {
          throw new AdeError(400, "交接预算档位仅支持 compact、standard 或 extended。");
        }
        maxChars = resolvePortableBudgetChars(body.budget, body.max_chars);
        return { handoff: buildPortableHandoff(session, maxChars) };
      }
      case "session.create": {
        if (access.maxAccessLevel === "none") {
          throw new AdeError(403, "当前无头服务为无项目权限档位（--access none），禁止发起新会话。");
        }
        if (access.maxAccessLevel === "read" && (body.team !== undefined || (workspace && body.mode !== "read-only" && body.mode !== "plan"))) {
          throw new AdeError(403, "当前无头服务为只读档位（--access read），关联项目时仅支持只读或规划模式（read-only / plan），不支持默认写模式或协作写入。");
        }
        if (body.account_id !== undefined) {
          assertHostAdmin("使用独立账号");
          if (body.temporary_profile || body.team !== undefined || body.mode==="full")
            throw new AdeError(403,"独立账号不能与临时配置或完全访问同时使用。协作请在确认分工时逐项分配。");
          if (body.branch_task!==undefined && (body.branch_task as {authorize_account?:unknown})?.authorize_account!==true)
            throw new AdeError(403,"请明确授权此账号在本次新建的独立工作树中运行。");
        }
        const provider = verify(body.provider,body.account_id);
        if (body.account_id !== undefined) profiles.resolve(body.account_id,provider,workspace);
        if (body.temporary_profile && (body.mode === "full" || body.team !== undefined))
          throw new AdeError(403, "临时配置仅用于普通单 Agent 任务。");
        if (body.team !== undefined) {
          requireOrchestrator();
          teamScope(body,true);
          verifyTeam(body.team);
        }
        if (!isExtensionProvider(provider)) {
          await catalogs.ensureEfforts(provider, body.model, body.effort ?? "default");
        }
        if (body.branch_task !== undefined) {
          if (!canStartBranch) throw new AdeError(403, "独立分支任务需要桌面端或主机的 Git 终端权限。");
          sessions.validateBranchTask(body, provider, workspace);
          const choice = body.branch_task as {name?:unknown; revision?:unknown; confirmed?:unknown; environment?:unknown};
          const environment=choice?.environment;
          const name = branch(choice?.name);
          const grant=environment!==undefined && isRemote && access.maxAccessLevel==="shell" && branchName.test(name)
            ? access.cooperationEnvironment?.(workspace) : undefined;
          const permittedEnvironment=grant && (grant.mode==="install" || environment==="start");
          if (environment!==undefined && (!(environment==="start" || environment==="install") ||
              !permittedEnvironment && (access.clientId!=="desktop" || !access.confirmEnvironment)))
            throw new AdeError(403,"自动准备环境需要本机桌面确认或执行主机明确授权。");
          if (choice.confirmed !== true || typeof choice.revision !== "string" || !/^[0-9a-f]{64}$/.test(choice.revision))
            throw issue("请核对当前 Git 提交并确认在独立分支执行。");
          // Persist only opaque identifiers. Reserve the request through
          // composer preparation and session save, including lost responses.
          const request = String(body.request_id);
          const taskKey = branchTaskKey(request,workspace,name,environment);
          const assertRoot = reader(workspace);
          const root = assertRoot();
          const resolveRoot = () => {
            if (assertRoot() !== root || remoteProjectLevel(workspace) !== "shell")
              throw new AdeError(403, "项目或终端授权已变化，请重新确认。");
            return root;
          };
          resolveRoot();
          let pending = branchStarts.get(request);
          if (pending && pending.key !== taskKey) throw new AdeError(409, "同一请求正在创建其他分支。");
          if (!pending) {
            const creating = (async () => {
              const prior = workspaces.branchTask(taskKey);
              const receipt = sessions.receipt("", body.request_id);
              if (receipt.deleted || (receipt.accepted && !prior)) throw new AdeError(409, "此请求已处理，请核对原会话。");
              const launch = async (target:{id:string;name:string})=>{
                if (environment && !receipt.accepted) {
                  resolveRoot();
                  try {
                    const revision=environments.plan(target.id).revision;
                    const confirm:ConfirmEnvironment|undefined=grant ? async key=>{
                      const allowed=access.cooperationEnvironment?.(workspace);
                      if (key!==target.id || closed || !allowed || allowed.head!==grant.head || allowed.mode!==grant.mode ||
                          remoteProjectLevel(target.id)!=="shell" || !access.canElevate?.(workspace)) return false;
                      const current=await gitRequest({operation:"status",workspace_id:key},reader(key),workspaces,dir);
                      resolveRoot();
                      return !closed && "head" in current && current.head===grant.head && current.linked_worktree &&
                        current.branch===name && !current.omitted && !current.entries.length && !!access.canElevate?.(key);
                    } : access.confirmEnvironment;
                    const running=await environments.start(target.id,revision,environment==="install",true,confirm);
                    return {...target,environmentId:running.id};
                  } catch (error) {
                    throw new AdeError((error as AdeError).status || 409,"已保留工作树「"+target.name+"」。"+
                      (error instanceof AdeError ? error.message : "请检查开发环境。"));
                  }
                }
                return target;
              };
              if (prior) {
                if (!receipt.accepted) {
                  const target = await gitRequest({operation:"status", workspace_id:prior.id},
                    reader(prior.id), workspaces, dir);
                  const source = await gitRequest({operation:"status", workspace_id:workspace}, resolveRoot, workspaces, dir);
                  if (!("head" in target) || !("head" in source) || target.branch !== name ||
                      target.head !== source.head || target.entries.length || target.omitted)
                    throw new AdeError(409, "之前创建的工作树已发生变化，请核对后直接选择该工作树。");
                }
                return launch(prior);
              }
              await sessions.snapshots.drain(workspace);
              const result = await gitRequest({operation:"worktree", workspace_id:workspace, branch:name,
                confirmed:true, revision:choice.revision}, resolveRoot, workspaces, dir, taskKey);
              if (!("workspace" in result) || !result.workspace) throw issue("独立工作树创建失败。");
              return launch(result.workspace);
            })();
            pending = {key:taskKey, users:0, task:creating};
            branchStarts.set(request, pending);
          }
          pending.users++;
          let target: {id:string; name:string; environmentId?:string} | undefined;
          try {
            target = await pending.task;
            resolveRoot();
            if (remoteProjectLevel(target.id) !== "shell") throw new AdeError(403, "新工作树尚未取得终端权限。");
            const {extra,commit,canLaunch} = await compose(provider, target.id);
            resolveRoot();
            if (remoteProjectLevel(target.id) !== "shell") throw new AdeError(403, "新工作树的终端权限已变化。");
            workspaces.resolve(target.id);
            if (target.environmentId && !sessions.receipt("",body.request_id).accepted) {
              const current=environments.status(target.id);
              if (current.state!=="ready" || current.id!==target.environmentId || current.session_id)
                throw new AdeError(409,"已确认的开发环境已停止或被占用，未启动任务。");
            }
            // Bind to this specific, host-created checkout and the original
            // project grant. Do not permanently add a new authorized project.
            if (body.account_id!==undefined) profiles.resolve(body.account_id,provider,workspace);
            return sessions.create(project({...body, workspace_id:target.id}), false, extra, undefined, commit, undefined,
              canLaunch, body.account_id ? workspace : undefined);
          } catch (error) {
            if (!target) throw error;
            if (target.environmentId && pending.users===1 && !sessions.receipt("",body.request_id).accepted &&
                environments.status(target.id).id===target.environmentId && !environments.status(target.id).session_id)
              await environments.stop(target.id,target.environmentId);
            throw new AdeError((error as {status?: number})?.status || 409,
              "已保留独立工作树「" + target.name + "」。" + (error instanceof Error ? error.message : "请检查任务后重试。"));
          } finally {
            if (!--pending.users) branchStarts.delete(request);
          }
        }
        const { extra, elevated, commit, grant, canLaunch } = await compose(provider, workspace, body.team !== undefined);
        if (branchStarts.has(String(body.request_id))) throw new AdeError(409, "同一请求正在创建独立分支。");
        return sessions.create(project(body), elevated, extra,
          teamTest(workspace, body.team), commit, grant, canLaunch);
      }
      case "session.command": {
        if (body.account_id !== undefined) throw issue("不能在会话中更换账号，请另建任务。");
        if (["send","review","queue","team","workspace"].includes(String(body.action))) {
          const meta=sessions.metadata(id);
          if (meta.account_id) {
            assertHostAdmin("使用独立账号");
            if (body.action==="team" || body.action==="workspace" || body.mode==="full" ||
                (body.provider!==undefined && body.provider!==meta.provider))
              throw new AdeError(403,"此任务已绑定独立账号、项目和 Agent，请另建任务。");
            if (body.action!=="queue" || ["resume","add","steer"].includes(String(body.operation)))
              profiles.resolve(meta.account_id,meta.provider,sessions.accountScope(id));
          }
        }
        const readOnlyTeamOp = body.action === "team" && ["playback", "replay_preview", "ci_analyze"].includes(String(body.operation));
        if (access.maxAccessLevel === "none" && body.action !== "interrupt" && !readOnlyTeamOp) {
          throw new AdeError(403, "当前无头服务为无项目权限档位（--access none），禁止修改或执行会话任务。");
        }
        if (access.maxAccessLevel === "read" && !readOnlyTeamOp && body.action !== "interrupt" && body.action !== "rewind_preview") {
          const sessWs = sessions.metadata(id).workspace_id;
          const allowReadSend = body.action === "send" && (!sessWs || body.mode === "read-only" || body.mode === "plan");
          const allowSessionOnlyRewind = body.action === "rewind" && body.rewind_mode !== "session_and_files";
          if (!allowReadSend && !allowSessionOnlyRewind) {
            throw new AdeError(403, "当前无头服务为只读档位（--access read），禁止执行项目写入或协作变更操作。");
          }
        }
        // Session-only history changes do not imply permission to read or edit files.
        const writesProject = body.action === "rewind_recover" ||
          (body.action === "rewind" && body.rewind_mode === "session_and_files") ||
          (body.action === "team" && ["select_winner", "preview_winner", "undo_winner"].includes(String(body.operation)));
        const checkRewindAccess = () => {
          if (!isRemote || (!writesProject && body.action !== "rewind_preview")) return true;
          const key = sessions.metadata(id).workspace_id;
          if (!key) return !writesProject;
          const level = remoteProjectLevel(key);
          if (level === "none") throw new AdeError(403, "预览文件变化需要此项目的浏览权限，请在桌面端的手机权限中授权。");
          access.checkRead?.(key);
          const canEdit = level === "edit" || level === "shell";
          if (writesProject && !canEdit) throw new AdeError(403, "恢复文件需要此项目的编辑权限，请在桌面端的手机权限中授权。");
          return canEdit;
        };
        const projectRewindPreview = (preview: Awaited<ReturnType<typeof sessions.previewRewind>>) => {
          if (checkRewindAccess()) return preview;
          if (preview.pending_recovery) throw new AdeError(403, "项目有未完成的文件恢复，请在桌面端继续或授予手机编辑权限。");
          return { ...preview, preview_token: null,
            available_modes: preview.available_modes.filter(mode => mode !== "session_and_files"),
            notice: "手机仅有浏览权限，可核对差异、分叉或仅回退会话。恢复文件需在桌面端授予编辑权限。" };
        };
        if (["rewind","rewind_preview","rewind_recover","workspace"].includes(String(body.action)) ||
            (body.action === "team" && body.operation === "start")) {
          checkRewindAccess();
          const projectId = sessions.metadata(id).workspace_id;
          if (projectId) await sessions.snapshots.drain(projectId);
          checkRewindAccess();
        }
        if (body.action === "rewind_preview") {
          const result = await sessions.previewRewind(id, body);
          return projectRewindPreview(result);
        }
        if (body.action === "delete") {
          const response = sessions.command(id, body);
          teamGrants.delete(id);
          await sessions.snapshots.finishSession(id);
          return response;
        }
        if (body.action === "queue") {
          const meta=sessions.metadata(id);
          const key=meta.workspace_id;
          let checkElevated: (() => boolean) | undefined;
          let queuedAttachments: EntryAttachment[] | undefined;
          const op = String(body.operation || "");
          if (["resume","add","steer","edit"].includes(op)) {
            const root = key ? workspaces.resolve(key) : "";
            if (op !== "edit") verify(meta.provider,meta.account_id);
            if (op === "steer" && (usesComposer(body.prompt) || hasAttachments(body)))
              throw issue("实时纠偏仅支持纯文本，带附件请点击发送加入排队。");
            if (op !== "steer" && usesComposer(body.prompt))
              throw issue("排队消息暂不支持 @ 文件或 / 技能引用，请在正常发送时使用。");
            if (op !== "add" && hasAttachments(body))
              throw issue("仅新增排队消息支持附加文件。");
            if (op === "add" && hasAttachments(body)) {
              const clientId = access.clientId || "desktop";
              queuedAttachments = describeAttachments(body.attachments, dir, clientId, true);
            }
            if (!meta.temporary_profile && !meta.account_id && key && root && !!access.confirmFull && trusted(meta.provider, key) &&
                harnessOptions(meta.provider, undefined, true).modes.some(m => m.elevated)) {
              checkElevated = () => {
                try {
                  return workspaces.resolve(key) === root && trusted(meta.provider, key);
                } catch {
                  return false;
                }
              };
            }
          }
          return sessions.queueCommand(id,body,!!key && trusted(meta.provider,key), k => reader(k)(), checkElevated, queuedAttachments);
        }
        if (body.action === "organize") return sessions.organize(id, body);
        if (body.action === "team") {
          requireOrchestrator();
          teamScope(body,body.operation === "start");
          const current = sessions.get(id, { tail_turns: 1 });
          if (!("session" in current)) throw issue("会话不存在。");
          const { team, workspace_id: key = "", node_accounts:bindings } = current.session;
          if (body.operation==="assign_accounts" || (bindings?.length &&
              !["pause","cancel","playback","replay_preview","ci_analyze"].includes(String(body.operation))))
            assertHostAdmin("分配或使用协作节点账号");
          const assigned = (nodeId:unknown)=>bindings?.find(a=>a.node_id===nodeId)?.account_id;
          const reviewerAccount = assigned(team?.steps.find(n=>n.round===team.round && n.kind==="review")?.id);
          if (body.operation==="assign_accounts") {
            workspaces.resolve(key);
            return sessions.teamCommand(id,body);
          }
          if (body.operation === "start") {
            const provider = verify(body.provider ?? current.session.provider);
            verifyTeam(body.team);
            workspaces.resolve(key);
            const { extra,grant } = await compose(provider, key, true);
            workspaces.resolve(key);
            return sessions.teamCommand(id, body, teamTest(key, body.team), extra, grant);
          }
          if (body.operation === "verify_winner" || body.operation === "confirm_delivery") {
            if (!team?.tournament || !team.tournamentWinner || !team.tournamentReceipt || !key)
              throw issue("请先采纳一个候选方案。");
            const root = workspaces.resolve(key);
            const checkout = projectCheckout(root,workspaces);
            const check = () => {
              if (!checkout || projectCheckout(root,workspaces)!==checkout)
                throw new AdeError(409,"分支已变化或无法核对，请回到原工作树后再验收。");
              if (sessions.metadata(id).revision !== body.revision || workspaces.resolve(key) !== root ||
                  !nodeWorkspaces.selection({ session_id: id, workspace_id: key, project_root: root,
                    previous: team.tournamentWinner, receipt: team.tournamentReceipt, candidates: [] }).matchesSelection)
                throw new AdeError(409, "采纳记录或已写入的文件已变化，无法将测试结果绑定到此次采纳。");
            };
            if (body.operation === "confirm_delivery") {
              if (isRemote && !["edit","shell"].includes(remoteProjectLevel(key))) throw new AdeError(403,"确认交付需要项目编辑权限。");
              return sessions.verifyWinner(id, body, async () => {
                check();
                if (!team.winnerTest || team.winnerTest.checkout!==checkout || team.winnerTest.deliveredAt ||
                    winnerTests.has(key) || sessions.snapshots.writing(key) || sessions.snapshots.current(key) ||
                    (await refreshWinner(team.winnerTest,root)).status !== "passed")
                  throw new AdeError(409,"请先通过当前项目与原始验收，再确认交付。");
                check();
                if (isRemote && !["edit","shell"].includes(remoteProjectLevel(key))) throw new AdeError(403,"项目权限已变化。");
                return {...team.winnerTest,deliveredAt:new Date().toISOString()};
              }).then(projectReceipt);
            }
            const test = teamTest(key, {test:true, testRunner:team.testRunner ?? "auto"}, check);
            if (!test) throw new AdeError(403,"重新验证采纳结果需要桌面端确认及终端权限。");
            return sessions.verifyWinner(id, body, async () => {
              if (winnerTests.has(key) || sessions.snapshots.writing(key) || sessions.snapshots.current(key))
                throw new AdeError(409, "项目仍在运行任务或保存快照，请稍后重试。");
              const controller = new AbortController();
              winnerTests.set(key, controller);
              try {
                check();
                const winner = team.steps.find(s => s.id === team.tournamentWinner)!;
                const frozen = nodeWorkspaces.originalSuite(id,key,winner);
                const result = await sessions.snapshots.withWriter(key, () => verifySuites(root,frozen,test,controller.signal));
                controller.signal.throwIfAborted();
                check();
                return {...result,checkout};
              } finally { winnerTests.delete(key); }
            }).then(projectReceipt);
          }
          if (body.operation === "select_winner" || body.operation === "preview_winner" || body.operation === "undo_winner") {
            checkRewindAccess();
            if (winnerTests.has(key)) throw new AdeError(409,"项目正在验证采纳结果，请稍后再操作。");
            const projectRoot = workspaces.resolve(key);
            if (!Number.isSafeInteger(body.revision) || body.revision !== current.session.revision || current.session.archived)
              throw new AdeError(409, "会话已变化，请刷新后重试。");
            if (!team?.tournament) throw issue("当前协作不是同题竞速模式。");
            const undo = body.operation === "undo_winner" || (body.operation === "preview_winner" && body.undo === true);
            const winnerNode = undo ? undefined : team.steps.find(s => s.round === team.round &&
              s.id === body.node_id && s.kind === "write" && s.status === "completed");
            if (!undo && !winnerNode) throw new AdeError(404, "未找到已完成的候选方案节点。");
            if (undo && !team.tournamentWinner) throw new AdeError(409, "尚未采纳方案。");
            const plan = nodeWorkspaces.selection({
              session_id: id, workspace_id: key, project_root: projectRoot,
              node_id: winnerNode?.id, picks: body.picks,
              candidates: team.steps.filter(s => s.round === team.round && s.kind === "write" && s.status === "completed"),
              previous: team.tournamentWinner, receipt: team.tournamentReceipt,
              force: body.force === true, preview_token: typeof body.preview_token === "string" ? body.preview_token : undefined,
            });
            if (body.operation === "preview_winner") return { preview: plan.preview };
            if (body.picks !== undefined && typeof body.preview_token !== "string") throw issue("请先预览组合改动。");
            let applied: ReturnType<typeof plan.commit> | undefined;
            const result = sessions.teamCommand(id, body, undefined, undefined, undefined, (next, save) => {
              applied = plan.commit(receipt => {
                if (receipt) {
                  next.tournamentReceipt = receipt;
                  if (body.picks !== undefined) {
                    next.tournamentParts = plan.contributions;
                    for (const node of next.steps) {
                      if (node.round !== next.round || node.kind !== "write" || !node.changes) continue;
                      if (node.snapshotCount && next.tournamentParts[node.id] === node.snapshotCount) delete node.changes.unmerged;
                      else node.changes.unmerged = true;
                    }
                  }
                }
                save();
              });
            });
            teamGrants.delete(id);
            return { ...result, applied };
          }
          if (["playback", "replay_preview", "ci_analyze", "confirm_recovery", "agent_message", "propose_replan", "cancel_subtasks", "record_preview_check"].includes(String(body.operation))) {
            if (!["playback", "replay_preview", "ci_analyze"].includes(String(body.operation))) workspaces.resolve(key);
            return sessions.teamCommand(id, body);
          }
          if (body.operation === "decide_replan" || body.operation === "delegate_subtask" || body.operation === "replay_node" || body.operation === "ci_rework" || body.operation === "delete_node" || body.operation === "skip_node") {
            workspaces.resolve(key);
            if ((body.operation === "delete_node" || body.operation === "skip_node") && team?.orchestration === "dag") {
              for (const step of team.steps) {
                if (step.round !== team.round || step.provider === "host" || step.id === body.node_id) continue;
                if (step.status === "pending" || step.status === "interrupted") verify(step.provider,assigned(step.id));
              }
            }
            const grant = team?.fullAccess ? (await compose(team.lead.provider, key, true, id)).grant : undefined;
            return sessions.teamCommand(id, body, teamTest(key, team), undefined, grant);
          }
          if (body.operation === "assign_reviewer") {
            workspaces.resolve(key);
            verifyMember(body.reviewer);
            return sessions.teamCommand(id, body);
          }
          if (["approve_step", "return_step", "reassign_step"].includes(String(body.operation))) {
            return executeTeamReviewAction(
              id,
              body.operation as "approve_step" | "return_step" | "reassign_step",
              body,
              current
            );
          }
          if (body.operation === "confirm_proof") {
            if (body.choice === "cancel") {
              const result = sessions.teamCommand(id, body);
              teamGrants.delete(id);
              return result;
            }
            workspaces.resolve(key);
            if (team?.orchestration === "dag") {
              for (const step of team.steps) {
                if (step.round !== team.round || step.provider === "host") continue;
                if (step.status === "pending" || step.status === "interrupted") verify(step.provider,assigned(step.id));
              }
            }
            const grant = team?.fullAccess ? (await compose(team.lead.provider, key, true, id)).grant : undefined;
            return sessions.teamCommand(id, body, teamTest(key, team), undefined, grant);
          }
          if (["amend","repair","resume","retry","dispatch","save_plan","redirect","followup","resolve_check","budget",
               "steer"].includes(String(body.operation))) {
            workspaces.resolve(key);
            if (body.operation === "redirect") {
              const provider = verify(body.provider);
              if (body.effort && body.effort !== "default")
                await catalogs.ensureEfforts(provider, body.model, body.effort);
            }
            if (body.operation === "dispatch" || body.operation === "save_plan") {
              if (body.nodes !== undefined) {
                if (!Array.isArray(body.nodes)) throw issue("请检查协作任务列表。");
                for (const node of body.nodes) {
                  // Only an existing approved session may inherit elevated access.
                  // The caller is checked again by compose before any transition.
                  if (node?.mode==="full" && team?.fullAccess && node.kind==="write" && !team.isolate)
                    verifyMember({...node,mode:undefined});
                  else verifyMember(node,assigned(node.id));
                  if (node.effort && node.effort !== "default" &&
                      (node.provider === "codex" || node.provider === "claude"))
                    await catalogs.ensureEfforts(node.provider, node.model, node.effort);
                }
              } else if (team) {
                for (const step of team.steps)
                  if (step.round === team.round && step.status === "pending" && step.provider !== "host") verify(step.provider,assigned(step.id));
              }
              if (body.reviewer !== undefined) verifyMember(body.reviewer);
              else if (body.operation === "dispatch" && team &&
                team.steps.some(s => s.round === team.round && s.kind === "review")) verifyMember(team.reviewer,reviewerAccount);
            } else if (body.operation === "budget") {
              if (!team || team.orchestration !== "dag") throw issue("请选择当前协作。");
            } else if (body.operation === "steer") {
              if (!team || team.orchestration !== "dag") throw issue("请选择当前协作中的任务。");
            } else if (body.operation === "redirect") {
              verify(body.provider);
            } else if (team && ["needs_fix","ready"].includes(team.phase) && body.operation === "retry") {
              verifyMember(body.reviewer ?? team.reviewer,reviewerAccount);
            } else if (team?.orchestration === "dag" &&
              (body.operation === "resume" || body.operation === "retry" || body.operation === "followup" || body.operation === "resolve_check")) {
              // A redirected task no longer depends on the original default writer.
              const rerun = body.operation === "followup" || body.operation === "resolve_check" ? orchestrator.downstream(team, String(body.node_id)) : undefined;
              const changeReviewer = (body.operation === "retry" || body.operation === "resolve_check") && body.reviewer !== undefined;
              if (changeReviewer) verifyMember(body.reviewer);
              for (const step of team.steps) {
                if (step.round !== team.round || step.provider === "host") continue;
                if (changeReviewer && step.kind === "review") continue;
                if (step.status === "pending" || step.status === "interrupted" ||
                    (body.operation === "retry" && step.status === "failed") ||
                    rerun?.has(step.id)) verify(step.provider,assigned(step.id));
              }
              if (body.operation === "followup" &&
                team.steps.some(s => s.round === team.round && s.kind === "review")) verifyMember(team.reviewer,reviewerAccount);
            } else if (team?.routing === "auto" && body.operation === "amend") {
              verify(team.lead.provider);
              if (body.scope === "check") verifyMember(team.reviewer,reviewerAccount);
            } else if (team) {
              const selected = body.operation === "repair" && body.node_id !== undefined
                ? team.steps.find(s => s.id === body.node_id && s.round === team.round && s.kind === "write") : undefined;
              verifyTeam({ writer: body.writer ?? (selected ? { provider: selected.provider } : team.writer),
                reviewer: body.reviewer ?? team.reviewer });
            }
            // Never infer access from a client flag or the proposed reviewer.
            const onlyReview = !!access.clientId && current.session.review_only_action === body.operation;
            const grant = team?.fullAccess && !onlyReview ? (await compose(team.lead.provider, key, true, id)).grant : undefined;
            return sessions.teamCommand(id, body, teamTest(key, team), undefined, grant);
          }
          const result = sessions.teamCommand(id, body);
          if (body.operation === "cancel" || body.operation === "accept") teamGrants.delete(id);
          return result;
        }
        if (body.action === "send" || body.action === "review") {
          const current = sessions.metadata(id);
          const provider = verify(body.action === "send" && body.provider !== undefined ? body.provider : current.provider,current.account_id);
          if (body.action === "send") {
            const key = current.workspace_id || "";
            if (current.temporary_profile && body.mode === "full")
              throw new AdeError(403,"临时配置不能同时开启完全访问。");
            if (body.recover && (body.prompt !== undefined || body.attachments !== undefined || body.mode === "full"))
              throw issue("续作不能附带新指令、附件或完全访问授权。");
            if (key) workspaces.resolve(key);
            if (body.recover === true && key && isRemote) {
              const level = remoteProjectLevel(key);
              if (level === "none" || (level === "read" && body.mode !== "read-only" && body.mode !== "plan"))
                throw new AdeError(403, "请先核对该设备的项目权限，再继续原任务。");
              access.checkRead?.(key);
            }
            if (!isExtensionProvider(provider)) await catalogs.ensureEfforts(provider, body.model === undefined ? current.model : body.model,
              body.effort ?? current.effort ?? "default");
            const { extra, elevated, commit, canLaunch } = await compose(provider, key, false, "");
            if (key) workspaces.resolve(key);
            return sessions.command(id, body, elevated, extra, commit, k => reader(k)(), canLaunch);
          }
        }
        const response = sessions.command(id, body);
        if (body.action === "delete") teamGrants.delete(id);
        return response;
      }
      case "workflow.get":
        requireOrchestrator();
        return workflows.get(id);
      case "workflow.create": {
        requireOrchestrator();
        if (access.maxAccessLevel === "none" || access.maxAccessLevel === "read") {
          throw new AdeError(403, "当前无头服务为只读或无权限档位（--access none|read），不支持创建可写工作流。");
        }
        verify(body.provider);
        const clientId = access.clientId || "desktop";
        let attachment_ids: string[] | undefined;
        let workflow_attachments: EntryAttachment[] | undefined;
        if (hasAttachments(body)) {
          // Validate ownership & readiness upfront before creating the workflow record.
          formatAttachmentsForTurn(body.attachments, dir, clientId, 48 * 1024);
          workflow_attachments = describeAttachments(body.attachments, dir, clientId);
          attachment_ids = workflow_attachments.map((a) => a.id);
        }
        return workflows.create({
          ...project(body),
          ...(attachment_ids ? { attachment_ids, attachment_client: clientId, attachments: workflow_attachments } : {}),
          available_agents: availableAgents(),
        });
      }
      case "workflow.command": {
        requireOrchestrator();
        if ((access.maxAccessLevel === "none" || access.maxAccessLevel === "read") && body.action !== "cancel") {
          throw new AdeError(403, "当前无头服务为只读或无权限档位（--access none|read），不支持执行或修改工作流。");
        }
        if (["confirm", "retry", "resume","followup"].includes(String(body.action))) {
          const current = workflows.get(id).workflow;
          if (!current.nodes.length) verify(current.provider);
          if (current.workspace_id) workspaces.resolve(current.workspace_id);
          if(body.action==="followup") {
            const rerun=new Set([String(body.node_id)]);
            for(let i=0;i<current.nodes.length;i++){
              const size=rerun.size;
              for(const n of current.nodes) if(n.depends_on.some(id=>rerun.has(id))) rerun.add(n.id);
              if(rerun.size===size) break;
            }
            for(const n of current.nodes) if(rerun.has(n.id)) verify(n.agent);
          } else for (const node of current.nodes) if (node.status !== "completed") verify(node.agent);
        }
        return workflows.command(id, { ...body, available_agents: availableAgents() });
      }
      default:
        throw issue("不支持此操作。");
    }
  };
  const hasRunning = () => cooperation.running() || workbenchChecks.running() || environments.running() || winnerTests.size > 0 ||
    [...sessions.list().items, ...workflows.list().items].some((x) =>
      ["generating", "running", "reviewing", "paused"].includes(x.status)
    );
  const inspectTriggerSession = (sid: string) => {
    try {
      const res = sessions.get(sid, { tail_turns: 1 });
      if (!("session" in res)) return { exists: false };
      return {
        exists: true,
        archived: res.session.archived,
        status: res.session.status,
        team_phase: res.session.team?.phase,
        budget_stop: res.session.team?.budgetStop,
        queue_paused: Boolean(res.session.queue_paused),
        manually_paused: res.session.team?.phase === "paused" || Boolean(res.session.queue_paused),
      };
    } catch {
      return { exists: false };
    }
  };
  const executeTrigger = async (
    trigger: import("./triggers.js").TriggerConfig,
    payloadSummary: string | undefined,
    access: ClientAccess
  ): Promise<{ session_id?: string }> => {
    if (trigger.kind === "heartbeat" && trigger.session_id) {
      const detail = sessions.get(trigger.session_id, { tail_turns: 1 });
      if (!("session" in detail)) throw new AdeError(404, "目标会话不存在。");
      if (trigger.prompt) {
        const promptText = [trigger.prompt, payloadSummary].filter(Boolean).join("\n\n");
        await dispatch("session.command", {
          id: trigger.session_id,
          action: "send",
          prompt: promptText,
          revision: detail.session.revision,
          request_id: randomUUID(),
        }, access);
      }
      return { session_id: trigger.session_id };
    }
    const promptText = [trigger.prompt || trigger.name, payloadSummary].filter(Boolean).join("\n\n");
    if (!availableAgents().length && !scanning) await scan();
    if (scanning) await scanning;
    const provider = availableAgents()[0];
    if (!provider) throw new AdeError(409, "没有可用的本机 Agent。");
    const created = await dispatch("session.create", {
      request_id: randomUUID(),
      provider,
      ...(trigger.workspace_id ? { workspace_id: trigger.workspace_id } : {}),
      prompt: promptText,
    }, access) as { session?: { session_id?: string } };
    return { session_id: created.session?.session_id };
  };
  if (!options?.inspectionOnly && options?.triggerScheduler !== false) {
    triggers.startScheduler(
      inspectTriggerSession,
      (trigger, payloadSummary) => executeTrigger(trigger, payloadSummary, { clientId: "scheduler" }),
      options?.triggerPollMs ?? 1000
    );
  }

  return {
    subscribe(fn: (msg: SessionUpdate) => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    orchestrator: orchestrator.info,
    workspaces,
    environments,
    waitForSnapshots: (key:string) => sessions.snapshots.drain(key),
    nodeWorkspaces,
    hosts,
    triggers,
    runDueTriggers(nowMs?: number) {
      return triggers.scanDue(
        inspectTriggerSession,
        (trigger, payloadSummary) => executeTrigger(trigger, payloadSummary, { clientId: "scheduler" }),
        nowMs
      );
    },
    playbooks,
    mcpRegistry,
    hooks,
    adapters,
    plugins,
    artifacts,
    trust,
    // This guard is additive to project.save's edit grant, path verification
    // and file CAS. A conflict receipt never gives the caller write access.
    checkConflict(input:unknown,workspace:string,path:unknown) {
      const {id,node_id,revision}=(input??{}) as Record<string,unknown>;
      if (typeof id!=="string" || typeof node_id!=="string" || typeof path!=="string" ||
          !Number.isSafeInteger(revision)) throw new AdeError(400,"请重新打开节点变更。");
      const chat=id.startsWith("ade_");
      const record=chat?sessions.metadata(id):workflows.get(id).workflow;
      if (!workspace || record.workspace_id!==workspace) throw new AdeError(403,"项目授权已变更。");
      if (record.archived || record.status!=="failed" || record.revision!==revision)
        throw new AdeError(409,"任务状态已变化，请重新核对冲突。");
      const diff=chat?sessions.changes(id,node_id):workflows.changes(id,node_id);
      if (!diff?.unmerged || diff.workspaceId!==workspace ||
          !diff.conflicts?.some(item=>item.path===path && item.candidate!==null))
        throw new AdeError(409,"没有可安全合并的对应候选。");
    },
    accessSummary(client:string,workspace:string,canElevate:boolean) {
      workspaces.resolve(workspace);
      return (["codex","claude","gemini","antigravity"] as const).map(provider=>{
        const supported=harnessOptions(provider,undefined,true).modes.some(m=>m.elevated);
        const available=roster.some(agent=>agent.id===provider&&agent.available);
        const remembered=supported&&trust.has(client,workspace,provider);
        const temporary=[...teamGrants.values()].some(clients=>{
          const item=clients.get(client);
          return item?.workspace===workspace&&item.provider===provider&&!item.remembered;
        });
        return {provider,available,remembered,temporary,supported,canElevate:canElevate&&available&&supported};
      });
    },
    clearTeamGrants(client:string,workspace?:string) {
      for(const grants of teamGrants.values()) if(!workspace||grants.get(client)?.workspace===workspace) grants.delete(client);
    },
    previewGuard,
    attachmentGuard,
    taskStatus(id:string) {
      const item=id.startsWith("ade_")?sessions.metadata(id):workflows.get(id).workflow;
      return {status:item.status,archived:item.archived,phase:"team_phase" in item?item.team_phase:undefined,
        queued:"queued" in item && !!item.queued, queuePaused:"queue_paused" in item && !!item.queue_paused,
        approval:permissions.list().some(p=>p.owner_id===id)};
    },
    async dispatch(method: string, body: Record<string, unknown> = {}, access: ClientAccess = {}) {
      if (options?.inspectionOnly && !["overview", "plugin.list", "adapter.list", "hook.list", "mcp.list", "playbook.list", "trigger.list"].includes(method))
        throw new AdeError(403, "本地检查模式只能读取概览和配置清单。");
      const result = await withGitWorkspaces(workspaces, () => dispatch(method, body, access));
      // Session.create, command and get can all return full history.
      if (access.checkRead && result && typeof result === "object" && "session" in result &&
          result.session && typeof result.session === "object" && "events" in result.session && Array.isArray(result.session.events)) {
        const check = access.checkRead;
        result.session.events = result.session.events.map((entry: Entry) => visibleEntry(entry, check));
      }
      return result;
    },
    scan,
    hasRunning,
    stop() {
      closed=true;
      workbenchChecks.close();
      cooperation.close();
      void environments.close();
      for (const controller of winnerTests.values()) controller.abort();
      triggers.close();
      artifacts.close();
      teamGrants.clear();
      catalogs.stop();
      resetQuotas();
      permissions.stop();
      listeners.clear();
      workflows.stop();
      sessions.stop();
    },
  };
}
