// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { setTimeout as delay } from "node:timers/promises";
import { lstatSync } from "node:fs";
import { isAbsolute } from "node:path";
import { environment, findCommand, isBuiltinProvider, type Command, type Provider } from "./discovery.js";
import { gemini } from "./gemini.js";
import { isolateEnvironment } from "./temporary-profile.js";
import { validateModel } from "./catalog.js";
import { checkTurnOptions, codexSandbox } from "./harness.js";
import { codexStream, codexStructuredText } from "./codex-stream.js";
import { acpMcpServers, allowBrowser } from "./browser-access.js";
import type { delegatedWrite } from "./harness.js";
import { claudeApprovals, isManualMode } from "./claude-permissions.js";
import { claudeLimits } from "../usage/claude.js";
import type { QuotaWindow } from "../usage/types.js";
import type { AllowedMcpServer } from "../mcp-registry.js";
import { isProcessResourceError, launch, object, type CLI, type Frame, type FrameOptions } from "./process.js";
import {
  AgentFailure,
  cliStreamFailure,
  explainFailure,
  MAX_REPLY_CHARS,
  providerLabel,
  replyLimitFailure,
} from "./failure.js";
export { AgentFailure, cliStreamFailure, explainFailure, MAX_REPLY_CHARS, providerLabel, replyLimitFailure };
import { ToolTracker, type NativeProgress, type ToolActivity } from "./tool-activity.js";

export type TurnImage = {
  name: string;
  mime: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  base64: string;
};

export type Turn = {
  /** Select the native final message for structured callers. Live events remain unchanged. */
  responseFormat?: "json";
  [delegatedWrite]?: true | "working-copy";
  /** Revalidate a delegated writer's live host grant at tool request time. */
  assertTeamAccess?: () => void;
  /** The request may have waited behind a project snapshot or a busy host. */
  assertLaunchAccess?: () => void;
  onSteerReady?: (send: (text: string, accepted: (ok:boolean) => void) => void) => void;
  provider: Provider;
  model?: string;
  mode?: string;
  effort?: string;
  supportedEfforts?: readonly string[];
  allowElevated?: boolean;
  threadId: string | null;
  directory: string;
  workspaceId?: string;
  workspacePath?: string;
  /** Host-created working copy for one isolated team step. */
  isolated?: boolean;
  temporaryProfile?: boolean;
  accountId?: string;
  accountWorkspace?: string;
  /** Resolved only by the host after checking account and project permissions. */
  accountDirectory?: string;
  servicePorts?: Record<string,number>;
  /** Host-whitelisted MCP servers explicitly permitted for this turn (default empty = all disabled). */
  allowedMcpServers?: readonly AllowedMcpServer[];

  /** Optional requested MCP server IDs for host whitelist resolution. */
  requestedMcpServers?: readonly string[];
  ownerId?: string;
  nodeId?: string;
  /** A read-only peer question, independent of the task's execution thread and grant. */
  consultation?: true;
  onQuota?: (windows: QuotaWindow[]) => void;
  onModel?: (model: string) => void;
  /** Structured selected/requested/confirmed model identity evidence (P1-1). */
  onModelEvidence?: (evidence: {
    selected?: string;
    requested?: string;
    confirmed?: string;
    switchRejected?: boolean;
    reason?: string;
  }) => void;
  /** Host-bound collaboration request channel for live DAG tool calls (R03/R04). */
  onCollabRequest?: (request: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** Live mid-turn inbox push registration for running ACP/native processes (R03). */
  onCollabPushReady?: (push: (message: Record<string, unknown>) => void) => void;
  askPermission?: (info: { kind: string; title: string }, signal: AbortSignal) => Promise<boolean>;
  prompt: string;
  /** Full multi-turn conversation history for stateless HTTP compat adapters (R02). */
  messages?: Array<{ role: "user" | "assistant"; content: string }>;
  /** Verified base64 image blocks for multimodal HTTP API / ACP turns (never persisted to disk). */
  images?: readonly TurnImage[];
  signal: AbortSignal;
  // Report live protocol progress without forwarding private content to the timeline.
  onSnapshotWait?: (waiting: boolean, elapsedMs?: number) => void;
  onScheduling?: (update: { slot_wait?: boolean; quota_wait_until?: string; retry_wait?: boolean; auto_retries?: number }) => void;
  onProgress?: NativeProgress;
  onEvent: (event: {
    kind: "thread" | "text" | "activity";
    text: string;
    /** An ACP process reported a new session without session/load support. */
    transientThread?: true;
    retry?: true;
    tool?: ToolActivity;
    toolCall?: number;
    publicSummary?: true | "plan";
  }) => void;
};
export type Run = (input: Turn) => Promise<{
  text: string;
  threadId: string;
  inputTokens: number | null;
  outputTokens: number | null;
  modelEvidence?: {
    selected?: string;
    requested?: string;
    confirmed?: string;
    switchRejected?: boolean;
    reason?: string;
  };
}>;

import type { ErrorCategory } from "../diagnostics.js";

// Never copy untrusted CLI output, local paths or provider credentials into the session log.
function diagnostic(provider: Provider, detail: unknown) {
  const text = typeof detail === "string" ? detail : "";
  if (provider === "gemini" && /API key not valid|invalid API key|API_KEY_INVALID/i.test(text))
    return new AgentFailure(
      "Gemini CLI 的 API Key 无效。请在本机 Gemini CLI 更新登录，或改选 Antigravity 提供的 Gemini 模型。",
      "auth"
    );
  const label = providerLabel(provider);
  const matched: [string, ErrorCategory] | undefined =
    /(?:not supported|unsupported|not found|unavailable|does not exist|invalid).{0,45}model|model.{0,50}(?:not supported|not found|not available|invalid|not exist)/i.test(
      text
    )
      ? ["当前登录方式不支持所选模型。请刷新模型列表，换用可用模型。", "model_route"]
      : /403|forbidden|unsupported region|not allowed in your region/i.test(text)
        ? ["服务拒绝请求（403），请检查账号权限和服务在当前网络或地区的可用性。", "permission"]
        : /401|not logged in|unauthenticated|sign in|authentication required|login required|invalid api key|credentials not found|invalid_grant/i.test(
              text
            )
          ? ["登录已失效或未配置。请先在本机 CLI 登录并重新检测。", "auth"]
          : /429|rate.limit|quota|usage limit|overloaded/i.test(text)
            ? ["服务限流或额度不足，请稍后重试或切换模型。", "quota"]
            : /context[_ ]?length|context window|maximum context|too many tokens|prompt is too long|input.*too long/i.test(
                  text
                )
              ? ["上下文长度超出模型限制，请新建会话或精简输入后重试。", "execution"]
              : /50[0234]|internal server error|bad gateway|service unavailable|server_error/i.test(text)
                ? ["模型服务暂时异常（服务端错误），请稍后重试或切换模型。", "connection"]
                : /timed? ?out|connection|network|reconnecting|socket|certificate|fetch failed|tls|ECONN/i.test(
                      text
                    )
                  ? ["无法连接模型服务，请检查网络、证书和系统代理。", "connection"]
                  : /session.{0,30}(not found|does not exist|unknown)|no conversation found/i.test(text)
                    ? ["无法恢复原生会话，请切换到其他模型或新建会话。", "execution"]
                    : undefined;
  return matched ? new AgentFailure(label + " · " + matched[0], matched[1]) : undefined;
}
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const acpId = /^[^\0\r\n]{1,512}$/;
function check(value: unknown): asserts value {
  if (!value) throw new Error("Invalid native turn");
}

function claudeMode(project: boolean, mode?: string) {
  if (!project) return "dontAsk";
  if (mode === "full") return "bypassPermissions";
  if (mode === "manual") return "manual";
  return mode === "plan" || mode === "auto" ? mode : "acceptEdits";
}

function options(
  turn: Turn,
  env: NodeJS.ProcessEnv,
  stream: boolean
) {
  const { provider, directory, workspacePath, threadId, model, mode, effort, supportedEfforts, nodeId, allowedMcpServers, temporaryProfile, accountDirectory } = turn;
  const browserAllowed = allowBrowser(turn);
  const cwd = workspacePath || directory;
  const selection = model ? ["--model", model] : [];
  const reasoning = effort && effort !== "default" ? effort : undefined;
  const sandbox = codexSandbox(!!workspacePath, mode);
  switch (provider) {
    case "codex":
      return {
        // The server boots outside the project. Only the actual thread gets the authorized cwd.
        cwd: stream ? directory : cwd,
        args: [
          ...(stream
            ? [
                "app-server",
                "--stdio",
                "-c",
                "sandbox_mode=" + JSON.stringify(sandbox),
              ]
            : [
                "exec",
                "--json",
                "--ignore-user-config",
                "--skip-git-repo-check",
                "--sandbox",
                sandbox,
              ]),
          ...(workspacePath && mode !== "full" && process.platform === "win32" ? ["-c", 'windows.sandbox="unelevated"'] : []),
          ...(reasoning ? ["-c", "model_reasoning_effort=" + JSON.stringify(reasoning)] : []),
          "-c",
          'approval_policy="never"',
          "--disable",
          "apps",
          ...(workspacePath ? [] : ["--disable", "shell_tool"]),
          ...(browserAllowed
            ? ["--enable", "plugins", "--disable", "remote_plugin"]
            : ["--disable", "plugins"]),
          "--disable",
          "hooks",
          "--disable",
          "multi_agent",
          "-c",
          "mcp_servers={}",
          "-c",
          'web_search="disabled"',
          "-c",
          "project_doc_max_bytes=0",
          ...(stream ? [] : [...selection, ...(threadId ? ["resume", threadId] : []), "-"]),
        ],
      };
    case "claude": {
      // Let Claude Code and its configured backend choose the supported
      // output budget. Reasoning and a multi-check verdict share this budget.
      const claudeMcpServers: Record<string, Record<string, unknown>> = Object.create(null);
      for (const srv of allowedMcpServers ?? []) {
        claudeMcpServers[srv.id] = srv.transport === "http"
          ? { type: "http", url: srv.url }
          : { command: srv.command, args: srv.args ?? [] };
      }
      const claudeAllowedBrowserTools = browserAllowed && mode !== "manual"
        ? ["mcp__claude-in-chrome", ...(allowedMcpServers ?? []).filter(s => s.browser).map(s => "mcp__" + s.id)]
        : [];
      return {
        cwd,
        args: [
          "--print",
          ...selection,
          ...(reasoning || (!nodeId && !model && (!supportedEfforts || supportedEfforts.includes("low")))
            ? ["--effort", reasoning || "low"] : []),
          "--setting-sources",
          "user",
          browserAllowed ? "--chrome" : "--no-chrome",
          ...(claudeAllowedBrowserTools.length
            ? ["--allowedTools", claudeAllowedBrowserTools.join(",")] : []),
          "--tools",
          !workspacePath ? "" : mode === "plan" ? "Read,Glob,Grep"
            : mode === "full" ? "Read,Write,Edit,Glob,Grep,Bash" : "Read,Write,Edit,Glob,Grep",
          ...(mode === "full" ? ["--allow-dangerously-skip-permissions"] : []),
          "--permission-mode",
          claudeMode(!!workspacePath, mode),
          ...(mode === "manual" ? [
            "--restricted", "--input-format", "stream-json", "--permission-prompts", "host",
            "--permission-prompt-tool", "stdio",
          ] : []),
          "--strict-mcp-config",
          "--mcp-config",
          JSON.stringify({ mcpServers: claudeMcpServers }),
          "--settings",
          '{"disableAllHooks":true,"disableClaudeAiConnectors":true}',
          "--disable-slash-commands",
          ...(threadId ? ["--resume", threadId] : []),
          "--output-format",
          "stream-json",
          "--verbose",
          "--include-partial-messages",
        ],
      };
    }
    case "gemini": {
      const config = gemini(directory, threadId, env, workspacePath, mode === "plan", temporaryProfile, accountDirectory,
        browserAllowed, allowedMcpServers);
      return { cwd: config.cwd, args: [...selection, ...config.args] };
    }
    case "antigravity":
      return {
        cwd,
        args: ["acp", mode === "full" ? "--dangerously-skip-permissions" : "--sandbox",
          ...(browserAllowed ? [] : ["--include-default-customizations=false"]),
          "--disable-telemetry"],
      };
    default:
      throw new AgentFailure("不支持由原生 CLI 启动该扩展提供方。", "execution");
  }
}

// Usage is optional metadata. Bad or missing counts must not discard a valid reply.
function tokens(...values: unknown[]) {
  let total = 0;
  for (const value of values) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
    total += value;
  }
  return Number.isSafeInteger(total) ? total : null;
}

// Only project current assistant text, an exact native ID, and safe activity summaries.
async function jsonTurn(cli: CLI, input: Turn, prompt: string) {
  const { provider, signal, onEvent, workspacePath } = input;
  const seen = new Set<string>();
  const answers = provider === "codex" && input.responseFormat === "json" ?
    [] as { text:string; phase?:unknown }[] : undefined;
  const tools = new ToolTracker(onEvent, workspacePath, input.onProgress);
  const manual = provider === "claude" && input.mode === "manual";
  let limited = false;
  const limitError = () => new AgentFailure("Claude Code · 达到模型输出上限，回复不完整。请精简要求或更换模型后重试。");
  const stopReason = (value:unknown) => {
    if (value === "max_tokens" || value === "model_context_window_exceeded") limited = true;
    else if (value === "end_turn" || value === "stop_sequence") limited = false;
  };
  const reportModel = (raw:unknown) => {
    if (!input.onModel) return;
    let model: string | undefined;
    try { model = validateModel(raw); } catch { return; }
    if (model && !/^(?:sk-|gh[pousr]_|github_pat_|AIza)/i.test(model)) input.onModel(model);
  };
  const approvals = manual ? await claudeApprovals(cli, input, tools, prompt) : undefined;
  if (manual && !approvals)
    throw new AgentFailure("Claude Code 未启用逐次授权，请更新本机 Claude Code 或切换工作模式。");
  if (!manual) cli.input.end(prompt);
  let threadId = "",
    text = "",
    usage: Frame | undefined;
  let issue: AgentFailure | undefined;
  for await (const event of cli.output) {
    signal.throwIfAborted();
    const type = event.type;
    check(typeof type === "string");
    if (approvals && approvals.handle(event, threadId)) continue;
    if (provider === "claude" && type === "rate_limit_event") {
      const windows = claudeLimits(event.rate_limit_info);
      if (windows.length) input.onQuota?.(windows);
      continue;
    }
    if (type === "error" || type === "turn.failed") {
      const message = event.message ?? (event.error as Frame | undefined)?.message;
      issue = diagnostic(provider, message) ?? issue;
      if (provider === "codex" && type === "error") {
        if (typeof message === "string" && /reconnecting/i.test(message))
          await onEvent({ kind: "activity", text: "Codex 正在重新连接服务…", retry: true });
        continue;
      }
      if (provider === "gemini" && event.severity === "warning") continue;
      throw issue ?? new AgentFailure("模型服务未能完成该请求，请检查所选模型和登录状态。");
    }
    if (usage && type === "system") continue;
    check(!usage);
    const init =
      provider === "codex"
        ? type === "thread.started"
        : provider === "claude"
          ? type === "system" && event.subtype === "init"
          : type === "init";
    const id = provider === "codex" ? event.thread_id : event.session_id;
    if (init || id !== undefined) {
      check(
        typeof id === "string" &&
          uuid.test(id) &&
          (!input.threadId || input.threadId === id) &&
          (!threadId || threadId === id)
      );
      if (init && !threadId) {
        if (provider === "claude") reportModel(event.model);
        if (provider === "claude" && input.mode && input.mode !== "default" &&
            (manual ? !isManualMode(event.permissionMode)
              : typeof event.permissionMode === "string" && event.permissionMode !== claudeMode(!!workspacePath, input.mode)))
          throw new AgentFailure("Claude Code 未启用所选的工作模式，请检查本机权限设置。");
        threadId = id;
        await onEvent({ kind: "thread", text: id });
        await onEvent({ kind: "activity", text: provider + (input.threadId ? " 已恢复原生会话" : " 已开始处理") });
      }
    }
    let delta = "";
    if (provider === "codex") {
      if (type.startsWith("item.")) {
        const item = object(event.item);
        // Startup warnings and intermediate retries are also encoded as item errors.
        if (item.type === "error") {
          issue = diagnostic(provider, item.message) ?? issue;
          continue;
        }
        if (workspacePath && (item.type === "command_execution" || item.type === "file_change")) {
          await tools.codex(item, type === "item.completed");
          continue;
        }
        check(item.type === "reasoning" || item.type === "agent_message" || item.type === "todo_list");
        if (threadId && item.type === "reasoning" && typeof item.text === "string" && item.text)
          input.onProgress?.();
        if (type === "item.completed" && item.type === "agent_message") {
          check(typeof item.id === "string" && typeof item.text === "string");
          if (!seen.has(item.id) && (item.text.trim() || answers)) {
            seen.add(item.id);
            answers?.push({ text:item.text, phase:item.phase });
            if (item.text.trim()) delta = (text ? "\n\n" : "") + item.text;
          }
        }
      }
      if (type === "turn.completed") usage = object(event.usage ?? {});
    } else if (provider === "gemini") {
      if (workspacePath && ["tool_use", "tool_result"].includes(type)) {
        await tools.gemini(event);
        continue;
      }
      check(["init", "message", "result"].includes(type));
      if (type === "message" && event.role === "assistant") {
        check(typeof event.content === "string");
        delta = event.content;
      }
      if (type === "result") {
        usage = object(event.stats ?? {});
        if (event.status !== "success")
          throw (
            diagnostic(provider, (event.error as Frame | undefined)?.message) ??
            issue ??
            new AgentFailure("Gemini 未能完成本轮任务，请检查 CLI 的登录状态。")
          );
        check(workspacePath || !usage.tool_calls);
      }
    } else {
      if (threadId && type === "system" && event.subtype === "api_retry")
        await onEvent({ kind: "activity", text: "Claude Code 正在重试请求…", retry: true });
      if (threadId && type === "system" && event.subtype === "compact_boundary")
        await onEvent({ kind: "activity", text: "Claude Code 已压缩会话上下文" });
      if (workspacePath && threadId && type === "tool_progress" && typeof event.tool_use_id === "string")
        await tools.claude(event);
      const checkBlock = async (block: unknown) => {
        const item = object(block);
        const kind = item.type;
        check((workspacePath || kind !== "tool_use") && kind !== "server_tool_use");
        if (workspacePath && kind === "tool_use") await tools.claude(item);
      };
      if (type === "assistant") {
        const message = object(event.message);
        reportModel(message.model);
        stopReason(message.stop_reason);
        const blocks = message.content;
        if (Array.isArray(blocks)) for (const block of blocks) await checkBlock(block);
      }
      if (workspacePath && type === "user") {
        const blocks = (event.message as Frame | undefined)?.content;
        if (Array.isArray(blocks)) {
          for (const block of blocks) if (block?.type === "tool_result") await tools.claude(block);
        }
      }
      if (type === "stream_event") {
        const stream = object(event.event);
        if (stream.content_block) await checkBlock(stream.content_block);
        if (stream.delta) {
          const d = object(stream.delta);
          // The CLI may continue a capped response before emitting its result.
          // Do not kill it mid-stream, or accept an unresolved partial report.
          stopReason(d.stop_reason);
          if (stream.type === "content_block_delta" && d.type === "text_delta" && typeof d.text === "string")
            delta = d.text;
          else if (threadId && stream.type === "content_block_delta") {
            const chunk = d.type === "thinking_delta" ? d.thinking : d.type === "input_json_delta" ? d.partial_json : null;
            if (typeof chunk === "string" && chunk) input.onProgress?.();
          }
        }
      }
      if (type === "result") {
        approvals?.finish();
        stopReason(event.stop_reason);
        if (limited || event.subtype === "error_max_output_tokens" ||
            (event.is_error === true && typeof event.result === "string" &&
              /(?:max[_ ](?:output[_ ])?tokens|output token limit|maximum output)/i.test(event.result))) throw limitError();
        // Claude can report a permission denial only in the final receipt,
        // including on an unsuccessful turn. Never persist the original input.
        if (workspacePath && threadId && Array.isArray(event.permission_denials)) {
          for (const denial of event.permission_denials) {
            if (denial && typeof denial === "object" && !Array.isArray(denial)) await tools.claudeDenied(denial);
          }
        }
        if (event.is_error === true)
          throw (
            diagnostic(provider, event.result) ??
            new AgentFailure("Claude Code 未能完成请求，请检查模型和账号状态。")
          );
        check(event.is_error === false && typeof event.result === "string");
        if (event.result.trim() !== text.trim()) {
          if (event.result.startsWith(text)) delta = event.result.slice(text.length);
          else if (workspacePath && event.result.trim()) text = event.result;
          else check(false);
        }
        usage = object(event.usage ?? {});
      }
    }
    if (delta) {
      check(threadId);
      if (text.length + delta.length > MAX_REPLY_CHARS) throw replyLimitFailure(providerLabel(provider));
      text += delta;
      await onEvent({ kind: "text", text: delta });
    }
  }
  const code = await cli.closed;
  if (limited) throw limitError();
  if (code !== 0 || !usage || !text.trim())
    throw issue ?? new AgentFailure("本机 Agent 提前退出或没有返回完整结果，请检查登录和 CLI 版本。");
  check(threadId);
  // Claude reports cache creation and reads separately from uncached input.
  // Codex and Gemini already include cache reads in their input counts.
  const inputTokens =
    provider === "claude"
      ? tokens(usage.input_tokens, usage.cache_read_input_tokens ?? 0, usage.cache_creation_input_tokens ?? 0)
      : tokens(usage.input_tokens);
  const outputTokens = tokens(usage.output_tokens);
  return { text:answers ? codexStructuredText(answers) : text, threadId, inputTokens, outputTokens };
}

async function acpTurn(
  cli: CLI,
  { signal, onEvent, onProgress, onModel, onCollabRequest, onCollabPushReady, directory, workspacePath, prompt, threadId, model, mode = "default", askPermission, allowedMcpServers }: Turn
) {
  let sequence = 0,
    text = "";
  let denied = false;
  let lastPlan = "";
  const tools = new Map<string, { kind: string; title: string }>();
  const tracker = new ToolTracker(onEvent, workspacePath, onProgress);
  const configs = (frame: Frame) =>
    Array.isArray(frame.configOptions) ? frame.configOptions.map(object) : [];
  const choicesFor = (option?: Frame) => Array.isArray(option?.options)
    ? option.options.map(object).flatMap(entry => Array.isArray(entry.options) ? entry.options.map(object) : [entry])
    : [];
  const modeOption = (frame: Frame) => configs(frame).find(c => c.category === "mode" || c.id === "mode");
  const modeError = "Antigravity 未启用所选工作模式。请更新本机 CLI，或选择 Default 后重试。";
  const planRead = (kind: string) => kind === "read" || kind === "search" || kind === "list";
  function send(data: Frame) {
    cli.input.write(JSON.stringify({ jsonrpc: "2.0", ...data }) + "\n");
  }
  async function request(method: string, params: Frame, failure?: string) {
    signal.throwIfAborted();
    const id = ++sequence;
    send({ id, method, params });
    while (true) {
      const { done, value } = await cli.output.next();
      signal.throwIfAborted();
      if (done) {
        throw new AgentFailure(
          "本机 Agent（Antigravity）进程提前退出或输出通道关闭，未返回完整结果。请核对运行记录后重试。",
          "execution",
          "请核对项目现状和本机 Antigravity CLI 状态后重试。"
        );
      }
      const m = object(value);
      if (typeof m.method === "string" && m.id !== undefined) {
        check(typeof m.id === "number" || typeof m.id === "string");
        if (m.method === "session/request_permission") {
          const params = object(m.params),
            call = object(params.toolCall ?? {});
          const known = typeof call.toolCallId === "string" ? tools.get(call.toolCallId) : undefined;
          const kind = typeof call.kind === "string" ? call.kind : known?.kind || "other";
          const title = typeof call.title === "string" ? call.title : known?.title || "";
          const choices = Array.isArray(params.options) ? params.options.map(object) : [];
          const once = choices.find((o) => o.kind === "allow_once" && typeof o.optionId === "string");
          const reject = choices.find((o) => o.kind === "reject_once" && typeof o.optionId === "string");
          const canAsk =
            method === "session/prompt" &&
            params.sessionId === threadId &&
            (mode !== "full" || (typeof call.toolCallId === "string" && !!call.toolCallId.trim() &&
              (!known || known.kind === kind) && !!once?.optionId &&
              choices.filter(o => o.optionId === once.optionId).length === 1)) &&
            (mode !== "plan" || (planRead(kind) && (!known || planRead(known.kind)))) &&
            workspacePath &&
            once &&
            title &&
            askPermission;
          // ACP permits the permission request to arrive before tool_call.
          // Give the in-flight decision the same timeline slot as its result.
          if (canAsk && typeof call.toolCallId === "string" && call.toolCallId)
            await tracker.acp({ toolCallId: call.toolCallId, kind, status: "pending", rawInput: call.rawInput, locations: call.locations });
          const approved = !!canAsk && (await canAsk({ kind, title }, signal));
          signal.throwIfAborted();
          const choice = approved ? once : reject;
          if (!approved) denied = true;
          send({
            id: m.id,
            result: {
              outcome: choice ? { outcome: "selected", optionId: choice.optionId } : { outcome: "cancelled" },
            },
          });
          if (method === "session/prompt" && params.sessionId === threadId && workspacePath)
            await tracker.permission({ kind, toolCallId: call.toolCallId }, approved);
          else if (method === "session/prompt" && params.sessionId === threadId)
            await onEvent({ kind: "activity", text: "本次工具操作未获授权。" });
        } else if (m.method === "ade/collab" && onCollabRequest) {
          try {
            const collabRes = await onCollabRequest(object(m.params ?? {}));
            send({ id: m.id, result: collabRes });
          } catch (err) {
            const msg = err instanceof Error ? err.message : "协作请求被主机拒绝。";
            send({ id: m.id, error: { code: -32000, message: msg } });
          }
        } else send({ id: m.id, error: { code: -32601, message: "Client tools unavailable" } });
      } else if (m.id === id) {
        if (m.error)
          throw (
            diagnostic("antigravity", object(m.error).message) ??
            new AgentFailure(failure || "Antigravity 拒绝了本轮请求，请核对登录与所选模型。")
          );
        check(!m.error);
        return object(m.result);
      } else if (method === "session/prompt" && m.method === "session/update") {
        // session/load can replay every previous message. Ignore those and foreign threads.
        const params = object(m.params);
        if (params.sessionId !== threadId) continue;
        const update = object(params.update);
        // A live change from the requested policy must not grant new rights.
        // Ignore old mode notifications replayed during session/load above.
        const currentMode = update.sessionUpdate === "current_mode_update" ? update.currentModeId :
          update.sessionUpdate === "config_option_update" ? modeOption(update)?.currentValue : undefined;
        if (mode !== "full" && currentMode !== undefined && currentMode !== mode)
          throw new AgentFailure("Antigravity 工作模式已变化，本轮已停止。请重新选择模式。");
        if (update.sessionUpdate === "agent_message_chunk") {
          const content = object(update.content);
          if (content.type !== "text") continue;
          check(typeof content.text === "string");
          if (text.length + content.text.length > MAX_REPLY_CHARS) throw replyLimitFailure("Antigravity");
          text += content.text;
          await onEvent({ kind: "text", text: content.text });
        } else if (update.sessionUpdate === "agent_thought_chunk") {
          const chunk = (update.content as Frame | undefined)?.text;
          if (typeof chunk === "string" && chunk) onProgress?.();
        } else if (update.sessionUpdate === "plan" && Array.isArray(update.entries)) {
          // ACP plans are public task updates. No text from agent_thought_chunk
          // or unrecognized fields is projected into the session.
          const plan: string[] = [];
          for (const entry of update.entries.slice(0, 12)) {
            if (typeof entry?.content !== "string" || !entry.content.trim()) continue;
            const state = entry.status === "completed" ? "已完成" : entry.status === "in_progress" ? "进行中"
              : entry.status === "pending" ? "待处理" : "";
            if (state) plan.push(state + " · " + entry.content.trim().slice(0, 250));
          }
          const summary = plan.join("\n").slice(0, 1500).replace(/[\uD800-\uDBFF]$/, "");
          if (summary && summary !== lastPlan) {
            lastPlan = summary;
            await onEvent({kind:"activity", publicSummary:"plan", text:summary});
          }
        } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
          if (workspacePath && typeof update.toolCallId === "string") {
            const known = tools.get(update.toolCallId);
            if (known || tools.size < 100) tools.set(update.toolCallId, {
              title: typeof update.title === "string" ? update.title : known?.title || "",
              kind: typeof update.kind === "string" ? update.kind : known?.kind || "other",
            });
          }
          if (workspacePath) {
            if (Array.isArray(update.content) && update.content.length) onProgress?.();
            await tracker.acp(update);
          }
        }
      }
    }
  }
  const init = await request("initialize", {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: "my-mate-ade", version: "1" },
  });
  const acpMcp = acpMcpServers(allowedMcpServers, init.agentCapabilities);
  const params = { cwd: workspacePath || directory, mcpServers: acpMcp };
  const resuming = !!threadId;
  let session: Frame;
  if (threadId) {
    check(object(init.agentCapabilities).loadSession === true);
    session = await request("session/load", { ...params, sessionId: threadId });
    check(session.sessionId === undefined || session.sessionId === threadId);
    await onEvent({ kind: "thread", text: threadId });
  } else {
    session = await request("session/new", params);
    check(typeof session.sessionId === "string" && acpId.test(session.sessionId));
    threadId = session.sessionId;
    await onEvent({ kind: "thread", text: threadId });
  }
  onCollabPushReady?.((msg) => {
    if (!signal.aborted) send({ method: "ade/collab_message", params: msg });
  });
  const modelOption = (frame: Frame) => configs(frame).find(c => c.category === "model" || c.id === "model");
  const levelOption = (frame: Frame) => configs(frame).find(c => c.category === "thought_level" || c.id === "thought_level");
  const offers = (option: Frame | undefined, value: string) =>
    option?.currentValue === value || choicesFor(option).some(entry => entry.value === value);
  const unavailable = (detail = "原生会话未确认选定的模型或思考强度") => new AgentFailure(
    "本机 Agent Antigravity " + detail + "。已在提交任务前停止，请刷新模型列表后重试。", "model_route"
  );
  const variant = model && /^(.+)-(low|medium|high|xhigh|max)$/.exec(model);
  function verifyModel(frame: Frame) {
    if (!model) return;
    const actual = object(frame.models ?? {}).currentModelId;
    const family = modelOption(frame)?.currentValue, level = levelOption(frame)?.currentValue;
    // Some agents expose the family as the legacy ID after a mode
    // change. Only accept it with an explicit matching thought level.
    const split = variant && actual === variant[1] && family === variant[1] && level === variant[2];
    if ((actual !== undefined && actual !== model && !split) ||
        (family !== undefined && family !== model && (!variant || family !== variant[1])) ||
        (variant && level !== undefined && level !== variant[2])) throw unavailable("返回的模型或思考强度与选择不一致");
  }
  let changedModel: Frame | undefined;
  if (model) {
    const route = (frame: Frame): 'exact' | { value:string; level?:string } | undefined => {
      const option = modelOption(frame), models = object(frame.models ?? {});
      if (offers(option, model)) return { value: model };
      if (models.currentModelId === model ||
          (Array.isArray(models.availableModels) && models.availableModels.some(m => object(m).modelId === model)))
        return "exact";
      // Some ACP sessions only publish a family and a separate effort selector.
      if (variant && offers(option, variant[1]) &&
          (option?.currentValue !== variant[1] || offers(levelOption(frame), variant[2])))
        return { value: variant[1], level: variant[2] };
    };
    // Retry metadata only. Never create another thread or resend a prompt.
    let selection = route(session);
    if (!selection && object(init.agentCapabilities).loadSession === true) {
      // Concurrent ACP startup can return an empty menu before discovery
      // finishes. Refresh the same session, bounded and abortable. Never
      // silently substitute a different model or retry a submitted prompt.
      const menuEmpty = (frame: Frame) => {
        const values = object(frame.models ?? {}).availableModels;
        return !choicesFor(modelOption(frame)).length && !(Array.isArray(values) && values.length);
      };
      for (const wait of [450, 1250]) {
        if (menuEmpty(session)) await delay(wait, undefined, {signal});
        session = await request("session/load", { ...params, sessionId: threadId });
        check(session.sessionId === undefined || session.sessionId === threadId);
        selection = route(session);
        if (selection || !menuEmpty(session) || object(session.models ?? {}).currentModelId) break;
      }
    }
    if (!selection) {
      const values = object(session.models ?? {}).availableModels;
      throw unavailable(choicesFor(modelOption(session)).length || (Array.isArray(values) && values.length)
        ? "本轮原生模型列表中没有对应选项" : "本轮未返回可用的模型列表");
    }
    if (selection === "exact") {
      // Legacy set_model can acknowledge with {}. Reject an explicit mismatch.
      if (object(session.models).currentModelId !== model)
        changedModel = await request("session/set_model", { sessionId: threadId, modelId: model });
    } else {
      const select = async (option: Frame | undefined, value: string) => {
        if (!option || typeof option.id !== "string" || !offers(option, value)) throw unavailable();
        if (option.currentValue === value) return;
        const changed = await request("session/set_config_option", { sessionId: threadId, configId: option.id, value });
        if (!configs(changed).some(c => c.id === option.id && c.currentValue === value)) throw unavailable();
        changedModel = changed;
      };
      await select(modelOption(session), selection.value);
      // Changing family can invalidate the old menu. Only use its fresh choices.
      if (selection.level) await select(levelOption(changedModel ?? session), selection.level);
    }
    verifyModel(changedModel ?? session);
  }
  // agy acp does not accept the print CLI's --mode flag. Apply the policy
  // after selecting the model, including restoring Default on an old thread.
  // Full access is a separately confirmed, single-use process, never an ACP mode.
  if (mode !== "full") {
    const option = (changedModel && modeOption(changedModel)) || modeOption(session);
    const legacy = object(changedModel?.modes ?? session.modes ?? {});
    if (option) {
      if (typeof option.id !== "string" || !choicesFor(option).some(entry => entry.value === mode))
        throw new AgentFailure(modeError);
      if (changedModel || option.currentValue !== mode || (legacy.currentModeId && legacy.currentModeId !== mode)) {
        const changed = await request("session/set_config_option", {
          sessionId: threadId, configId: option.id, value: mode,
        }, modeError);
        if (!configs(changed).some(c => c.id === option.id && c.currentValue === mode))
          throw new AgentFailure(modeError);
        verifyModel(changed);
      }
    } else if (Array.isArray(legacy.availableModes)) {
      if (!legacy.availableModes.some(entry => object(entry).id === mode))
        throw new AgentFailure(modeError);
      if (changedModel || legacy.currentModeId !== mode) {
        // ACP set_mode normally acknowledges with {}, followed by a notification.
        const changed = await request("session/set_mode", { sessionId: threadId, modeId: mode }, modeError);
        const actual = changed.currentModeId ?? object(changed.modes ?? {}).currentModeId;
        if (actual !== undefined && actual !== mode) throw new AgentFailure(modeError);
        verifyModel(changed);
      }
    } else if (mode !== "default" || (legacy.currentModeId !== undefined && legacy.currentModeId !== mode)) {
      // Old clients without mode negotiation retain only the sandboxed default.
      throw new AgentFailure(modeError);
    }
  }
  const activeModel = model ?? object(session.models ?? {}).currentModelId ?? modelOption(session)?.currentValue;
  if (activeModel !== undefined && onModel) {
    try {
      const valid = validateModel(activeModel);
      if (valid && !/^(?:sk-|gh[pousr]_|github_pat_|AIza)/i.test(valid)) onModel(valid);
    } catch { /* ignore invalid model string */ }
  }
  await onEvent({ kind: "activity", text: resuming ? "Antigravity 已恢复原生会话" : "Antigravity 已开始处理" });
  const result = await request("session/prompt", {
    sessionId: threadId,
    prompt: [{ type: "text", text: prompt }],
  });
  if (!text.trim() && denied && mode === "plan")
    throw new AgentFailure("Antigravity Plan 下的工具请求未获授权。编辑或执行命令前请先切换工作模式。", "permission");
  if (!text.trim() && denied)
    throw new AgentFailure(
      workspacePath
        ? "Antigravity 的项目操作未获授权或授权已过期。请重新发送并确认具体操作。"
        : "Antigravity 需要项目权限。点击「仅对话」并选择项目目录后重试。",
      "permission"
    );
  if (result.stopReason !== "end_turn" || !text.trim())
    throw new AgentFailure("Antigravity 未返回完整的文本回复，请查看运行记录后再试。");
  // ACP session/update usage_update.used is context occupancy. Only the
  // matching session/prompt response can provide the turn's token receipt.
  const usage = result.usage as Frame | undefined;
  return {
    text,
    threadId,
    inputTokens: tokens(usage?.inputTokens),
    outputTokens: tokens(usage?.outputTokens),
  };
}

// A separate command argument lets protocol tests run a stub CLI without changing discovery.
export async function execute(
  input: Turn,
  command: Command,
  transport: "app-server" | "exec" = "exec",
  streamOptions?: FrameOptions
) {
  // Sessions, reviews and workflow steps own their respective deadlines.
  const { provider, threadId, directory, signal } = input;
  signal.throwIfAborted();
  let startup: Awaited<ReturnType<CLI["startupFailure"]>> = null;
  let launched = false;
  let exhausted = false;
  try {
    const acp = provider === "antigravity";
    const model = validateModel(input.model);
    check(
      isBuiltinProvider(provider) &&
        isAbsolute(directory) &&
        !/[\r\n\0]/.test(directory) &&
        lstatSync(directory).isDirectory()
    );
    check(threadId === null || (acp ? acpId : uuid).test(threadId));
    checkTurnOptions(input);
    // Prefixing JSON also prevents slash commands. Gemini expands @file before policy checks.
    const message = JSON.stringify(input.prompt);
    const prompt =
      (input.mode === "plan" || input.mode === "read-only"
        ? "Inspect the authorized project in read-only mode. Do not modify files. Report findings and a plan.\nUser message (JSON):\n"
        : input.mode === "full" && input.allowElevated
        ? "Work on the requested task in the selected project. Full access is granted for this task only. Keep changes within the user request and report verification.\nUser message (JSON):\n"
        : input.workspacePath
        ? "Work in the current project directory only. File edits are permitted for this task. Never change files outside this directory. Report actual changes and verification.\nUser message (JSON):\n"
        : "Respond using text only. No tools, files or commands.\nUser message (JSON):\n") +
      (provider === "gemini" ? message.replaceAll("@", "\\u0040") : message);
    check(input.prompt.trim() && Buffer.byteLength(prompt) <= 512_000);
    const env = environment(provider, command);
    if (input.accountId && !input.accountDirectory) throw new AgentFailure("账号未获授权。","permission");
    if (input.accountDirectory) isolateEnvironment(env,input.accountDirectory);
    else if (input.temporaryProfile) isolateEnvironment(env, directory);
    for (const [name,port] of Object.entries(input.servicePorts || {}))
      if (/^[a-z][a-z0-9_]{0,23}$/.test(name)) env["ADE_PORT_"+name.toUpperCase()]=String(port);
    const stream = provider === "codex" && transport === "app-server";
    const { args, cwd } = options({ ...input, directory, model }, env, stream);
    const cli = launch(
      { file: command.file, args: [...command.args, ...args] },
      cwd,
      env,
      signal,
      provider === "codex" && !!input.workspacePath,
      streamOptions
    );
    launched = true;
    // A pending async listener must not keep a cancelled child or session alive.
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    let innerError: unknown;
    try {
      const turn = { ...input, model, signal, prompt };
      const result = stream
        ? codexStream(cli, turn, (message) => diagnostic("codex", message), command.file)
        : acp
          ? acpTurn(cli, turn)
          : jsonTurn(cli, turn, prompt);
      return await Promise.race([cancelled, result]);
    } catch (inner) {
      innerError = inner;
      throw inner;
    } finally {
      signal.removeEventListener("abort", abort);
      await cli.dispose();
      exhausted = cli.resourceExhausted();
      if (innerError && !signal.aborted) startup = await cli.startupFailure().catch(() => null);
    }
  } catch (error) {
    signal.throwIfAborted();
    if (startup === "ENOENT") throw new AgentFailure("本机 Agent 启动失败：未找到可执行文件，请检查 CLI 安装路径。");
    if (startup === "EACCES") throw new AgentFailure("本机 Agent 启动失败：系统拒绝执行该程序，请检查文件权限或安全策略。");
    if (startup === "BAD_EXE") throw new AgentFailure("本机 Agent 启动失败：目标文件不是有效的可执行程序。");
    if (startup === "JOB_OBJECT") throw new AgentFailure("本机 Agent 启动失败：Windows 进程作业容器（Job Object）初始化受限。");
    if (exhausted) throw new AgentFailure("本机 Agent 因内存不足退出，请先核对已有改动。", "resource");
    if (startup === "RESOURCE" || isProcessResourceError(error))
      throw new AgentFailure("本机资源不足，未能启动 Agent。", "resource", undefined, startup === "RESOURCE" || !launched);
    if (startup === "SPAWN_FAILED") throw new AgentFailure("本机 Agent 启动失败：无法创建子进程，请检查本机运行环境。");
    const streamFailure = cliStreamFailure(error, providerLabel(provider));
    if (streamFailure) throw streamFailure;
    if (error instanceof AgentFailure) throw error;
    throw new Error("本机 Agent 未能安全完成本轮执行。");
  }
}

export const runTurn: Run = async (input) => {
  const command = findCommand(input.provider);
  if (!command) throw new Error("未找到本机 Agent。");
  return execute(input, command, process.env.MY_MATE_CODEX_TRANSPORT === "exec" ? "exec" : "app-server");
};
