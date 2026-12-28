// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { checkText, safePart } from "../preview.js";
import { allowBrowser } from "./browser-access.js";
import type { Turn } from "./native.js";
import { object, type CLI, type Frame } from "./process.js";
import type { ToolTracker } from "./tool-activity.js";

// Claude Code 2.1.332 names this mode "manual" in --help and "default" in SDK frames.
export const isManualMode = (mode: unknown) => mode === "default" || mode === "manual";
const validId = (id: unknown): id is string => typeof id === "string" && /^[\w.:-]{1,160}$/.test(id);

// Show only a checked project-relative path and operation. Never copy tool
// descriptions, file contents, permission suggestions or SDK messages into the UI.
function target(root: string, value: unknown) {
  if (typeof value !== "string" || !value || value.length > 1024 ||
      /[\p{C}\p{Zl}\p{Zp}]/u.test(value) || value.split(/[\\/]/).includes("..") ||
      /^(?:~|[\\/]{2})/.test(value) || (process.platform === "win32" && /^(?:[\\/]|[a-z]:(?![\\/]))/i.test(value))) return;
  const file = resolve(root, value);
  const path = relative(root, file);
  const parts = path.split(sep);
  if (!path || isAbsolute(path) || !parts.every(part => safePart(part) && part.trim() === part)) return;
  const label = parts.join("/");
  checkText(label);
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    const stat = lstatSync(current, { bigint: true, throwIfNoEntry: false });
    if (!stat) return { label, stamp: "new" };
    if (stat.isSymbolicLink() || relative(current, realpathSync.native(current))) return;
    if (current === file) {
      if (!stat.isFile() || stat.nlink !== 1n) return;
      return { label, stamp: [stat.dev, stat.ino, stat.birthtimeNs, stat.mtimeNs, stat.size].join("/") };
    }
    if (!stat.isDirectory()) return;
  }
}

async function ask(turn: Turn, request: Frame, signal: AbortSignal) {
  const root = turn.workspacePath;
  if (!root || !turn.ownerId || !turn.workspaceId || !turn.askPermission || signal.aborted ||
      request.blocked_path || request.agent_id) return false;
  if (allowBrowser(turn) && typeof request.tool_name === "string") {
    const allowedIds = ["claude-in-chrome", ...(turn.allowedMcpServers ?? []).filter(s => s.browser).map(s => s.id)];
    for (const id of allowedIds) {
      const prefix = "mcp__" + id + "__";
      const action = request.tool_name.slice(prefix.length);
      if (request.tool_name.startsWith(prefix) && /^[a-zA-Z0-9_.-]{1,80}$/.test(action)) {
        turn.assertLaunchAccess?.();
        const allowed = await turn.askPermission({ kind: "other", title: "浏览器 · " + id + " · " + action }, signal);
        turn.assertLaunchAccess?.();
        return allowed === true && !signal.aborted;
      }
    }
  }
  const data = object(request.input);
  const before = target(root, data.file_path);
  if (!before) return false;
  const only = (...keys: string[]) => Object.keys(data).every(key => key === "file_path" || keys.includes(key));
  let kind: string, operation: string;
  if (request.tool_name === "Write" && only("content") && typeof data.content === "string") {
    kind = "write";
    operation = before.stamp === "new" ? "新建文件" : "覆盖文件";
  } else if (request.tool_name === "Edit" && only("old_string", "new_string", "replace_all") &&
      typeof data.old_string === "string" && typeof data.new_string === "string" &&
      (data.replace_all === undefined || typeof data.replace_all === "boolean")) {
    kind = "edit";
    operation = before.stamp === "new" ? "新建文件" : data.replace_all ? "替换全部匹配" : "编辑文件";
  } else if (request.tool_name === "Read" && only("offset", "limit", "pages") && before.stamp !== "new") {
    kind = "read";
    operation = "读取文件";
  } else return false;
  const allowed = await turn.askPermission({ kind, title: operation + " · " + before.label }, signal);
  return allowed === true && !signal.aborted && target(root, data.file_path)?.stamp === before.stamp;
}

export async function claudeApprovals(cli: CLI, turn: Turn, tools: ToolTracker, prompt: string) {
  const send = (frame: Frame) => cli.input.write(JSON.stringify(frame) + "\n");
  // Do not submit the prompt until the CLI acknowledges manual permissions.
  const init = randomUUID();
  send({type:"control_request", request_id:init, request:{subtype:"initialize", hooks:{}}});
  // Recent clients can invalidate their UI while MCP services connect.
  // Ignore only this notification. No approval or prompt precedes the
  // matching initialization response.
  let hello: Frame | undefined;
  for (let i = 0; i < 16; i++) {
    turn.signal.throwIfAborted();
    hello = (await cli.output.next()).value as Frame | undefined;
    if (hello?.type !== "system" || hello.subtype !== "ui_invalidate") break;
  }
  if (hello?.type !== "control_response") return;
  const status = object(hello.response);
  if (status.subtype !== "success" || status.request_id !== init ||
      !isManualMode(object(status.response).current_permission_mode)) return;
  turn.signal.throwIfAborted();
  send({type:"user", session_id:turn.threadId ?? "", parent_tool_use_id:null, message:{role:"user",content:prompt}});

  // Continue reading while a decision is pending. A cancel, a completed
  // turn or a disconnected CLI must retire every outstanding one-shot grant.
  const pending = new Map<string, AbortController>();
  const seen = new Set<string>();
  let closed = false;
  const stop = () => {
    closed = true;
    for (const controller of pending.values()) controller.abort();
    pending.clear();
  };
  void cli.closed.then(stop);
  function handle(event: Frame, threadId: string) {
    if (event.type !== "control_request" && event.type !== "control_cancel_request") return false;
    const id = event.request_id;
    if (closed || !validId(id)) throw new Error("Invalid Claude control request");
    if (event.type === "control_cancel_request") {
      pending.get(id)?.abort();
      pending.delete(id);
      return true;
    }
    if (seen.has(id) || seen.size >= 256) throw new Error("Repeated Claude control request");
    seen.add(id);
    const request = object(event.request);
    if (request.subtype !== "can_use_tool") {
      send({type:"control_response",response:{subtype:"error",request_id:id,error:"Unsupported request"}});
      return true;
    }
    const callId = request.tool_use_id;
    const scoped = !!threadId && validId(callId) &&
      (event.session_id === undefined || event.session_id === threadId) &&
      (request.session_id === undefined || request.session_id === threadId);
    const controller = new AbortController();
    pending.set(id,controller);
    const signal = AbortSignal.any([controller.signal,turn.signal]);
    const decision = scoped ? ask(turn, request, signal).catch(() => false) : Promise.resolve(false);
    void decision.then(allowed => {
      if (!pending.delete(id) || signal.aborted || closed) return;
      const response = allowed
        ? {behavior:"allow", updatedInput:request.input}
        : {behavior:"deny", message:"Permission not granted for this operation."};
      send({type:"control_response",response:{subtype:"success",request_id:id,response}});
      if (scoped) tools.permission({toolCallId:callId,kind:request.tool_name}, allowed);
    }).catch(() => cli.input.destroy());
    return true;
  }
  return {handle, finish() { stop(); cli.input.end(); }};
}
