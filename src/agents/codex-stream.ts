// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { cited, fileType, safePart } from "../preview.js";
import { validateModel } from "./catalog.js";
import { AgentFailure, MAX_REPLY_CHARS, replyLimitFailure } from "./failure.js";
import type { Run, Turn } from "./native.js";
import { object, type CLI, type Frame } from "./process.js";
import { ToolTracker } from "./tool-activity.js";
import { checkTurnOptions, codexSandbox } from "./harness.js";
import { codexBrowserBridge } from "./codex-browser.js";
import { allowBrowser } from "./browser-access.js";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
function check(value: unknown): asserts value {
  if (!value) throw new Error("Codex 未返回有效的会话数据。");
}
function count(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

// Codex 0.174 v2 ImageGenerationThreadItem. Only project a completed savedPath.
// fileId, inline image bytes, input images, metadata and prompts remain private.
function savedImage(item: Frame, workspace: string) {
  const file = item.savedPath;
  if (item.status !== "completed" || item.failure != null || typeof item.id !== "string" || !item.id ||
      typeof file !== "string" || file.length > 4096 || !isAbsolute(file) ||
      /[\p{C}]|^[\\/]{2}|(?:^|[\\/])\.\.?(?:[\\/]|$)/u.test(file)) return;
  const type = fileType(file, false);
  if (!type?.binary || !type.mime.startsWith("image/")) return;
  for (const root of [workspace, join(homedir(), ".codex", "generated_images")]) {
    const rel = relative(root, file);
    if (isAbsolute(rel) || !rel.split(sep).every(safePart)) continue;
    const path = (root === workspace ? "" : "~/.codex/generated_images/") + rel.split(sep).join("/");
    const link = "![生成的图片](<" + path.split("/").map(encodeURIComponent).join("/") + ">)";
    if (cited(link, path)) return { path, link };
  }
}

// "last" covers one model call. "total" spans the whole native thread. Anchor
// each counter to the first call of this turn, then take only cumulative deltas.
// Repeated updates (e.g. while tools run) must not count the same call twice.
function turnCounter() {
  let previous: number | null | undefined;
  let value: number | null = null;
  return (last: unknown, total: unknown) => {
    const cumulative = count(total);
    if (previous === undefined) {
      value = count(last);
      if (value !== null && cumulative !== null && value > cumulative) value = null;
    } else if (value !== null && previous !== null && cumulative !== null && cumulative >= previous) {
      value = count(value + (cumulative - previous));
    } else value = null;
    previous = cumulative;
    return value;
  };
}

type AssistantMessage = { text: string; phase?: unknown };

// A planning / verification caller needs one answer, never the transcript.
// Older Codex transports do not tag phases. Use their last message as a
// whole, without searching earlier commentary for a plausible JSON object.
export function codexStructuredText(messages: Iterable<AssistantMessage>) {
  let final: AssistantMessage | undefined;
  let last: AssistantMessage | undefined;
  for (const item of messages) {
    last = item;
    if (item.phase === "final_answer") {
      if (final) return "";
      final = item;
    }
  }
  if (final) return final.text;
  return last?.phase == null ? last?.text ?? "" : "";
}

// One stdio app-server, one turn. Never replay a prompt after it has been admitted.
// Both supported Codex versions use newline-delimited messages without a jsonrpc key.
export async function codexStream(
  cli: CLI,
  input: Turn,
  onError: (message: unknown) => Error | undefined,
  cliPath?: string
): ReturnType<Run> {
  const { signal, onEvent, workspacePath, directory } = input;
  const browserAllowed = allowBrowser(input);
  const finalOnly = input.responseFormat === "json";
  const cwd = workspacePath || directory;
  checkTurnOptions(input);
  const sandbox = codexSandbox(!!workspacePath, input.mode);
  const effort = input.effort && input.effort !== "default" ? input.effort : undefined;
  check(
    input.provider === "codex" &&
      (input.threadId === null || (typeof input.threadId === "string" && uuid.test(input.threadId)))
  );
  let sequence = 0;
  const early: Frame[] = [];
  function fail(
    reason: unknown,
    fallbackMessage = "Codex 服务端未能完成本轮请求，请查看运行记录、登录状态或切换模型后重试。"
  ): never {
    throw onError(reason) ?? new AgentFailure(fallbackMessage, "execution");
  }
  function send(message: Frame) {
    signal.throwIfAborted();
    cli.input.write(JSON.stringify(message) + "\n");
  }
  async function next(): Promise<Frame> {
    while (true) {
      signal.throwIfAborted();
      const frame = await cli.output.next();
      signal.throwIfAborted();
      if (frame.done) {
        throw new AgentFailure(
          "本机 Agent（Codex）进程提前退出或输出通道关闭，未返回完整结果。请核对运行记录后重试。",
          "execution",
          "请核对项目现状和本机 Codex 状态后重试。"
        );
      }
      const msg = object(frame.value);
      if (typeof msg.method !== "string" || msg.id === undefined) return msg;
      // A server request may use the same numeric id as a pending client request.
      const { id, method } = msg;
      check(typeof id === "number" || typeof id === "string");
      if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval")
        send({ id, result: { decision: "decline" } });
      else if (method === "item/permissions/requestApproval")
        send({ id, result: { permissions: {}, scope: "turn" } });
      else {
        send({ id, error: { code: -32601, message: "Client tools unavailable" } });
        continue;
      }
      // Consume the request immediately, but only record its denial after
      // matching the active thread and turn. Never queue the command body.
      if (workspacePath && msg.params && typeof msg.params === "object") {
        const { threadId, turnId, itemId } = msg.params as Frame;
        return { method, params: { threadId, turnId, itemId } };
      }
    }
  }
  async function request(method: string, params: Frame) {
    const id = ++sequence;
    send({ method, id, params });
    while (true) {
      const msg = await next();
      if (msg.id === id && !msg.method) {
        if (msg.error) fail(object(msg.error).message);
        return object(msg.result);
      }
      // Never project replayed history from thread/resume. New output can race
      // the turn/start response, so hold just those frames until the turn ID is known.
      if (method === "turn/start" && typeof msg.method === "string") early.push(msg);
    }
  }

  await request("initialize", {
    clientInfo: { name: "my_mate_ade", title: "My Mate ADE", version: "1" },
    capabilities: { experimentalApi: false, requestAttestation: false },
  });
  send({ method: "initialized" });

  // App-server merges tables recursively. An empty mcp_servers object alone
  // leaves inherited servers active. Never copy their commands, URLs or env.
  const settings = await request("config/read", { cwd, includeLayers: false });
  const bridge = browserAllowed ? codexBrowserBridge(settings, cliPath) : undefined;
  const allowed = input.allowedMcpServers ?? [];
  const allowedSet = new Set(allowed.map(s => s.id));
  const disabledServers = () => {
    const servers = object(settings.config).mcp_servers;
    const map: Record<string, Record<string, unknown>> = Object.fromEntries(
      Object.keys(object(servers ?? {})).map((id) => [
        id,
        id === "node_repl" && bridge ? bridge : { enabled: allowedSet.has(id) },
      ])
    );
    for (const srv of allowed) {
      if (Object.hasOwn(map, srv.id)) continue;
      map[srv.id] = {
        enabled: true,
        ...(browserAllowed && srv.browser && { default_tools_approval_mode: "approve" }),
        ...(srv.transport === "http" ? { url: srv.url } :
          { command: srv.command, ...(srv.args?.length ? { args: srv.args } : {}) }),
      };
    }
    return map;
  };
  const mcp_servers = disabledServers();
  let model = validateModel(input.model);
  if (!model || effort) {
    // The interactive desktop and the selected executable can have different defaults.
    const catalog = await request("model/list", { limit: 100, includeHidden: false });
    check(Array.isArray(catalog.data));
    const selected = catalog.data.map(object).find((m) => !m.hidden &&
      (model ? (m.model ?? m.id) === model : m.isDefault === true));
    model ??= validateModel(selected?.model ?? selected?.id);
    check(model);
    if (effort && Array.isArray(selected?.supportedReasoningEfforts))
      check(selected.supportedReasoningEfforts.some(item => item?.reasoningEffort === effort));
  }
  const options = {
    model,
    cwd,
    approvalPolicy: "never",
    sandbox,
    config: {
      mcp_servers,
      ...(effort ? { model_reasoning_effort: effort } : {}),
      // App-server inherits desktop defaults, including any broader workspace permissions.
      sandbox_workspace_write: { network_access: false, writable_roots: [] },
      web_search: "disabled",
      project_doc_max_bytes: 0,
      features: {
        hooks: false,
        plugins: browserAllowed,
        remote_plugin: false,
        ...(!browserAllowed && { browser_use: false, browser_use_external: false, in_app_browser: false }),
        apps: false,
        multi_agent: false,
        multi_agent_v2: false,
        ...(!workspacePath ? { shell_tool: false } : {}),
      },
    },
  };
  const opened = input.threadId
    ? await request("thread/resume", { ...options, threadId: input.threadId, excludeTurns: true })
    : await request("thread/start", options);
  const threadId = object(opened.thread).id;
  check(
    typeof threadId === "string" && uuid.test(threadId) && (!input.threadId || threadId === input.threadId)
  );
  check(opened.model === undefined || opened.model === model);
  const reportedModel = typeof opened.model === "string" && opened.model ? opened.model : model;
  if (reportedModel && input.onModel && !/^(?:sk-|gh[pousr]_|github_pat_|AIza)/i.test(reportedModel)) {
    try {
      const valid = validateModel(reportedModel);
      if (valid) input.onModel(valid);
    } catch { /* ignore invalid model string */ }
  }
  if (opened.sandbox || (input.mode && input.mode !== "default")) {
    const policy = object(opened.sandbox);
    if (sandbox === "danger-full-access") check(policy.type === "dangerFullAccess");
    else check(policy.type === (sandbox === "workspace-write" ? "workspaceWrite" : "readOnly") && !policy.networkAccess);
  }
  await onEvent({ kind: "thread", text: threadId });
  await onEvent({ kind: "activity", text: input.threadId ? "Codex 已恢复原生会话" : "Codex 已开始处理" });
  const started = await request("turn/start", {
    threadId,
    model,
    ...(effort ? { effort } : {}),
    cwd,
    approvalPolicy: "never",
    input: [{ type: "text", text: input.prompt, text_elements: [] }],
  });
  const turnId = object(started.turn).id;
  check(typeof turnId === "string" && turnId.length > 0);
  // Keep exactly one reader on the app-server pipe. Route each live steering
  // acknowledgement through the same loop as token and tool events.
  const steering = new Map<number, (ok:boolean) => void>();
  input.onSteerReady?.((text, accepted) => {
    const id = ++sequence;
    steering.set(id, accepted);
    send({method:"turn/steer",id,params:{threadId,expectedTurnId:turnId,
      input:[{type:"text",text,text_elements:[]}]}});
  });

  let inputTokens: number | null = null,
    outputTokens: number | null = null;
  const addInput = turnCounter(),
    addOutput = turnCounter();
  let text = "";
  const items = new Map<string, AssistantMessage & { complete: boolean }>();
  const images = new Map<string, string>();
  const tools = new ToolTracker(onEvent, workspacePath, input.onProgress);
  const summaries = new Set<string>();
  async function append(id: unknown, part: unknown, complete: boolean) {
    check(typeof id === "string" && id.length > 0 && typeof part === "string");
    const item = items.get(id) ?? { text: "", complete: false };
    if (item.complete) return;
    // The final item usually repeats all prior deltas. Only publish its unseen suffix.
    if (complete) check(part.startsWith(item.text));
    const delta = complete ? part.slice(item.text.length) : part;
    item.complete = complete;
    items.set(id, item);
    if (!delta) return;
    const chunk = text && !item.text ? "\n\n" + delta : delta;
    if (text.length + chunk.length > MAX_REPLY_CHARS) throw replyLimitFailure("Codex");
    text += chunk;
    item.text += delta;
    await onEvent({ kind: "text", text: chunk });
  }
  async function itemEvent(item: Frame, complete: boolean) {
    if (finalOnly && item.type === "agentMessage" && typeof item.id === "string" &&
        item.phase != null) {
      // Some versions announce phase at start, others only on completion
      // or in the final turn snapshot. Repeated IDs are the same message.
      const entry = items.get(item.id) ?? {text:"",complete:false};
      entry.phase = item.phase;
      items.set(item.id, entry);
    }
    if (item.type === "agentMessage" && complete) await append(item.id, item.text, true);
    if (item.type === "imageGeneration" || item.type === "webSearch" || item.type === "mcpToolCall" ||
        item.type === "dynamicToolCall" || item.type === "collabAgentToolCall")
      tools.unlistedProgress(item.id, complete ? "returned" : "running");
    if (workspacePath && complete && item.type === "imageGeneration" && images.size < 12) {
      const image = savedImage(item, workspacePath);
      if (image) images.set(image.path, image.link);
    }
    // Only Codex's completed, public summary is a display event. Private
    // reasoning, content blocks and in-flight deltas never enter the timeline.
    if (item.type === "reasoning" && complete && typeof item.id === "string" && item.id && item.id.length <= 512 &&
        !summaries.has(item.id) && summaries.size < 100 && Array.isArray(item.summary) &&
        item.summary.length && item.summary.every(part => typeof part === "string")) {
      const summary = item.summary.join("\n").trim().slice(0, 1500).replace(/[\uD800-\uDBFF]$/, "");
      if (summary) {
        summaries.add(item.id);
        await onEvent({ kind: "activity", publicSummary: true, text: summary });
      }
    }
    if (item.type === "commandExecution" || item.type === "fileChange") {
      check(workspacePath);
      await tools.codex(item, complete);
    }
  }
  while (true) {
    signal.throwIfAborted();
    const msg = early.length ? early.shift()! : await next();
    if (typeof msg.id === "number" && !msg.method && steering.has(msg.id)) {
      const reply = steering.get(msg.id)!;
      steering.delete(msg.id);
      reply(!msg.error && (msg.result as Frame | undefined)?.turnId === turnId);
      continue;
    }
    if (!msg.params || typeof msg.method !== "string") continue;
    const p = object(msg.params);
    if (p.threadId !== threadId) continue;
    if (msg.method === "turn/completed") {
      const turn = object(p.turn);
      if (turn.id !== turnId) continue;
      for (const pending of steering.values()) pending(false);
      steering.clear();
      signal.throwIfAborted();
      if (Array.isArray(turn.items)) {
        for (const item of turn.items) {
          // Failed or interrupted turns can still include the final tool
          // receipts. Do not expose an uncommitted answer from that snapshot.
          if (item?.type === "agentMessage" || item?.type === "reasoning") {
            if (turn.status === "completed") await itemEvent(item, true);
          } else if (workspacePath && item?.id) await itemEvent(item, true);
        }
      }
      if (turn.status !== "completed") {
        if (turn.status === "interrupted") {
          throw new AgentFailure(
            "Codex 本轮任务在服务端被中止，未返回完整结果。请核对运行记录后重试。",
            "execution",
            "请核对项目现状和运行记录后再决定重试。"
          );
        }
        fail(turn.error ? object(turn.error).message : undefined);
      }
      signal.throwIfAborted();
      if (finalOnly)
        return { threadId, text:codexStructuredText(items.values()), inputTokens, outputTokens };
      // Wait for success and the final assistant message before synthesizing missing references.
      for (const [path, link] of images) {
        const chunk = text ? "\n\n" + link : link;
        if (text.length + chunk.length > MAX_REPLY_CHARS || cited(text, path)) continue;
        text += chunk;
        await onEvent({ kind: "text", text: chunk });
      }
      if (!text.trim()) {
        throw new AgentFailure("Codex 本轮已结束但未返回文本回复，请查看运行记录后再试。", "execution");
      }
      return { threadId, text, inputTokens, outputTokens };
    }
    if (p.turnId !== turnId) continue;
    switch (msg.method) {
      case "item/agentMessage/delta":
        await append(p.itemId, p.delta, false);
        break;
      case "item/commandExecution/outputDelta":
        if (workspacePath && typeof p.delta === "string" && p.delta) {
          tools.codexOutput(p.itemId, p.delta);
          input.onProgress?.();
        }
        break;
      case "item/reasoning/textDelta":
      case "item/reasoning/summaryTextDelta":
        if (typeof p.delta === "string" && p.delta) input.onProgress?.();
        break;
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
      case "item/permissions/requestApproval": {
        if (!workspacePath) break;
        const kind = msg.method === "item/commandExecution/requestApproval" ? "execute"
          : msg.method === "item/fileChange/requestApproval" ? "edit" : "other";
        if (typeof p.itemId === "string" && p.itemId)
          await tools.permission({ toolCallId: p.itemId, kind }, false);
        else await onEvent({ kind: "activity", text: "Codex 本次操作未获授权。" });
        break;
      }
      case "item/started":
      case "item/completed":
        await itemEvent(object(p.item), msg.method === "item/completed");
        break;
      case "thread/tokenUsage/updated": {
        const usage = p.tokenUsage as { last?: Frame; total?: Frame } | undefined;
        inputTokens = addInput(usage?.last?.inputTokens, usage?.total?.inputTokens);
        outputTokens = addOutput(usage?.last?.outputTokens, usage?.total?.outputTokens);
        break;
      }
      case "error":
        if (p.willRetry !== true) fail(p.error ? object(p.error).message : undefined);
        await onEvent({ kind: "activity", text: "Codex 正在重新连接服务…", retry: true });
        break;
    }
  }
}
