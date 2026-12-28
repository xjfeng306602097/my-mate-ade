// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import type { Provider } from "./discovery.js";
import type { ToolActivity } from "./tool-activity.js";
import type { HandoffManifest } from "../context-handoff.js";
import type { Diagnostic } from "../diagnostics.js";
import { sessionUsage, type Usage } from "../usage/summary.js";

// One marker per attempt, attached to the existing host-authored start event.
// The marker's sequence and created_at are its identity and start time. Text,
// approvals, tools and usage stay at their original positions in the log.
export type Lifecycle = {
  turn: number;
  mode: "chat" | "review";
  native: "new" | "resume" | "handoff" | "review" | "unknown";
  native_reason?: string;
  handoff_manifest?: HandoffManifest;
  status: "running" | "completed" | "failed" | "interrupted" | "unknown";
  workspace?: boolean;
  provider_changed?: true;
  model_changed?: true;
  native_bound?: boolean;
  snapshot_wait?: boolean;
  snapshot_wait_ms?: number;
  chrome_running?: true; // compatibility with old persisted attempts
  browser_action?: string;
  browser_calls?: number;
  slot_wait?: boolean;
  quota_wait_until?: string;
  retry_wait?: boolean;
  auto_retries?: number;
  diagnostic?: Diagnostic;
  bound_at?: string;
  first_response_at?: string;
  interrupt_requested_at?: string;
  finished_at?: string;
  duration_ms?: number;
  reason?: "restart" | "timeout" | "interrupt" | "shutdown" | "error";
  recovered_at?: string;
  legacy?: true;
};

export type EntryAttachment = {
  id: string;
  name: string;
  mime: string;
  size: number;
  is_text?: boolean;
  is_image?: boolean;
  lines?: number;
};

export type Entry = {
  usage?: Usage;
  /** Host-only verification result. Never part of the primary agent's transcript. */
  chrome_report?: string;
  tool?: ToolActivity;
  // Keep the original grant on each entry, even if the conversation moves.
  tool_workspace?: string;
  public_summary?: true | "plan";
  team_report?: true;
  steering?: true;
  // Position of this tool's first event in the single redacted assistant reply.
  reply_sequence?: number;
  reply_offset?: number;
  tool_times?: { requested_at?: string; decided_at?: string; finished_at?: string };
  lifecycle?: Lifecycle;
  session_action?: "archive" | "restore" | "workspace" | "provider" | "interrupt" | "restart" | "fork" | "rewind";
  sequence: number;
  created_at: string;
  workspace_changed?: true;
  review?: boolean;
  incomplete?: true;
  provider?: Provider;
  model?: string;
  mode?: string;
  effort?: string;
  kind: "user" | "assistant" | "activity" | "supervisor" | "error";
  text: string;
  attachments?: EntryAttachment[];
};

export function routingChanges(previous: Entry | undefined, current: Entry) {
  if (!previous) return {};
  return {
    ...(previous.provider && previous.provider !== current.provider ? { provider_changed: true as const } : {}),
    ...(previous.model !== current.model ? { model_changed: true as const } : {}),
  };
}

export function timing(start: Entry, end: string) {
  const elapsed = Date.parse(end) - Date.parse(start.created_at);
  return { finished_at: end, ...(elapsed >= 0 ? { duration_ms: elapsed } : {}) };
}

export function recordTool(entry: Entry, tool: ToolActivity) {
  const previous = entry.tool_times;
  const times = { ...previous };
  const at = entry.tool ? new Date().toISOString() : entry.created_at;
  if (tool.status === "pending") times.requested_at ??= at;
  if (tool.permission || tool.status === "denied") times.decided_at ??= at;
  if (!["pending", "running", "unknown"].includes(tool.status)) times.finished_at ??= at;
  if (times.requested_at || times.decided_at || times.finished_at) entry.tool_times = times;
  entry.tool = tool;
  return previous?.requested_at !== times.requested_at || previous?.decided_at !== times.decided_at;
}

// Upgrade only the public copy. Never rewrite a saved conversation on read or
// treat a tool, assistant, user or review message as a host-authored marker.
export function restoreLegacy(events: Entry[], fallback: Provider) {
  let request: Entry | undefined;
  let previous: Entry | undefined;
  let start: Entry | undefined;
  let turn = 0;
  let handoff = false;
  let resumable = false;
  for (const entry of events) {
    if (entry.lifecycle) break; // New writers only append after legacy history.
    if (entry.kind === "user") {
      previous = request;
      request = entry;
      start = undefined;
      turn++;
      continue;
    }
    if (entry.kind === "supervisor" && !entry.review) {
      if (entry.workspace_changed || /^已切换到(?: Agent 模式|仅对话模式)/.test(entry.text)) {
        entry.session_action = "workspace";
        handoff = true;
        resumable = false;
      } else if (/^已从 \w+ 切换到 \w+。使用新的原生会话/.test(entry.text)) {
        entry.session_action = "provider";
        handoff = true;
        resumable = false;
      }
      const chat = /^正在跟踪第 (\d+) 轮(?:，(已授权项目目录|仅处理文本))?。$/.exec(entry.text);
      const review = entry.text === "正在独立复核会话记录。";
      if (request && (review || (chat && Number(chat[1]) === turn))) {
        start = entry;
        start.provider = request.provider ?? fallback;
        if (request.model) start.model = request.model;
        start.lifecycle = {
          legacy: true, turn, mode: review ? "review" : "chat", status: "unknown",
          native: review ? "review" : handoff ? "handoff" : turn === 1 ? "new" : resumable ? "resume" : "unknown",
          ...(review || chat?.[2] ? { workspace: !review && chat?.[2] === "已授权项目目录" } : {}),
          ...(!review && routingChanges(previous, request)),
        };
        continue;
      }
    }
    const life = start?.lifecycle;
    if (!start || !life || !request) continue;
    if (entry.kind === "error") {
      const interrupted = entry.text === "本轮已中断。";
      life.status = interrupted ? "interrupted" : "failed";
      life.reason = interrupted ? "interrupt" : entry.text === "本轮执行超时。" ? "timeout" : "error";
      Object.assign(life, timing(start, entry.created_at));
      start = undefined;
    } else if (entry.kind === "supervisor" && !entry.review && entry.text.startsWith("上次执行被中断，未自动重发。")) {
      entry.session_action = "restart";
      life.status = "interrupted";
      life.reason = "restart";
      life.recovered_at = entry.created_at;
      start = undefined;
    } else if (entry.kind === "supervisor" && !!entry.review === (life.mode === "review")) {
      // Reuse the original strict receipt decoder. It ignores incomplete reviews.
      const [usage] = sessionUsage([request, entry], fallback);
      if (!usage || usage.source !== life.mode) continue;
      life.status = "completed";
      if (life.mode === "chat") {
        life.native_bound = resumable = true;
        handoff = false;
      }
      // Legacy reviews without receipts only have a first-delta timestamp.
      if (entry.usage || life.mode === "chat") Object.assign(life, timing(start, usage.at));
      entry.usage = usage;
      start = undefined;
    }
  }
}
