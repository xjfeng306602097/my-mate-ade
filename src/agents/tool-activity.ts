// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { checkText, fileType, safePart } from "../preview.js";
import type { Frame } from "./process.js";

// Never spread a native frame into an event. Only bounded, validated project
// names, fixed labels and counters are eligible for the activity stream.
export type ToolActivity = {
  kind: "execute" | "read" | "write" | "edit" | "search" | "list" | "delete" | "move" | "fetch" | "other";
  status: "pending" | "running" | "completed" | "failed" | "denied" | "cancelled" | "returned" | "unknown";
  permission?: "approved" | "denied";
  program?: string;
  operation?: string;
  targets?: string[];
  document?: "SKILL.md";
  builtinSkill?: string;
  fields?: number;
  files?: number;
  exitCode?: number;
  durationMs?: number;
  outputBytes?: number;
};
type ToolEvent = { kind: "activity"; text: string; toolCall: number; tool: ToolActivity };
export type NativeProgress = (event?: { toolCall: number; tool: Pick<ToolActivity, "status"> }) => void;

const names = new Map<string, ToolActivity["kind"]>([
  ["bash", "execute"], ["powershell", "execute"], ["run_shell_command", "execute"], ["execute", "execute"],
  ["read", "read"], ["read_file", "read"], ["read_many_files", "read"],
  ["write", "write"], ["write_file", "write"], ["edit", "edit"], ["multiedit", "edit"], ["replace", "edit"],
  ["grep", "search"], ["glob", "search"], ["search", "search"], ["search_file_content", "search"],
  ["list_directory", "list"], ["list", "list"], ["ls", "list"], ["delete", "delete"], ["move", "move"],
  ["webfetch", "fetch"], ["web_fetch", "fetch"], ["fetch", "fetch"],
]);
const programs = new Set([
  "git", "node", "npm", "npx", "pnpm", "yarn", "bun", "deno", "python", "python3", "pip", "go", "cargo",
  "dotnet", "java", "gradle", "make", "docker", "rg", "grep", "ls", "cat", "sh", "bash", "zsh",
  "powershell", "pwsh", "cmd",
]);
function toolKind(value: unknown) {
  return typeof value === "string" ? names.get(value.toLowerCase()) ?? "other" : "other";
}
const operations = [
  "git status", "git log", "git diff", "git show", "git branch", "git rev-parse",
  "npm test", "npm run build", "npm run test", "npm run lint", "npm run check", "npm run dev",
  "pnpm test", "pnpm run build", "yarn test", "yarn build", "node --test", "cargo test", "go test", "dotnet test",
];

// Look only at the first command, never an arbitrary substring of its
// arguments. Return a constant, not arguments, paths, flags or command text.
function operation(command: string) {
  const words = command.slice(0, 512).trimStart()
    .replace(/^(?:"[^"\r\n]*[\\/])?(?:powershell|pwsh|cmd|bash|zsh|sh)(?:\.exe)?"?(?:\s+-(?:NoProfile|NonInteractive|NoLogo))*\s+(?:-command|-lc|-c|\/c)\s+["']?/i, "")
    .replace(/^([a-z]+)\.(?:cmd|exe)(?=\s)/i, "$1")
    .split(/[\s;&|<>"']+/, 3);
  return operations.find(value => value.split(" ").every((word, i) => word === words[i]));
}

// Never infer a filename from a command, a title or raw output. Only project
// files which are already present and pass the normal preview policy qualify.
function targets(tool: ToolActivity, root: string | undefined, values: unknown[]) {
  if (!root || !isAbsolute(root)) return;
  for (const value of values.slice(0, 8)) {
    if (typeof value !== "string" || !value || value.length > 1024 || (tool.targets?.length ?? 0) >= 3) continue;
    const name = value.replaceAll("\\", "/");
    if (name.startsWith("//") || name.split("/").includes("..") || /[\p{C}<>|?*]/u.test(name)) continue;
    if (tool.kind === "read" && /(?:^|\/)skills\/[\w.-]+\/SKILL\.md$/i.test(name)) {
      tool.document = "SKILL.md";
      // Distinguish the agent's bundled skills without disclosing the
      // account name, arbitrary external skill names or absolute directories.
      const id = name.split("/").at(-2)!;
      if (/^[a-zA-Z0-9_-]{1,64}$/.test(id) && safePart(id) && isAbsolute(name)) {
        const bundled = join(homedir(), ".gemini", "antigravity-cli", "builtin", "skills", id, "SKILL.md");
        try {
          if (!relative(bundled, name)) {
            checkText(id);
            const stat = lstatSync(bundled);
            if (stat.isFile() && stat.nlink === 1 && !relative(bundled,realpathSync.native(bundled)))
              tool.builtinSkill = id;
          }
        } catch { /* keep the generic document indicator */ }
      }
      continue;
    }
    if (process.platform === "win32" && /^(?:\/|[a-z]:(?!\/))/i.test(name)) continue;
    const path = relative(root, resolve(root, name));
    const parts = path.split(sep);
    if (!path || path.length > 160 || isAbsolute(path) || parts.length > 12 || !parts.every(safePart)) continue;
    const label = parts.join("/");
    if (tool.targets?.includes(label)) continue;
    try {
      checkText(label);
      let current = root;
      for (const [index, part] of parts.entries()) {
        current = join(current, part);
        const stat = lstatSync(current);
        if (stat.isSymbolicLink()) throw Error();
        if (index === parts.length - 1) {
          if (stat.isDirectory() && (tool.kind === "search" || tool.kind === "list")) continue;
          if (!stat.isFile() || stat.nlink !== 1 || !fileType(current)) throw Error();
        } else if (!stat.isDirectory()) throw Error();
      }
      if (!relative(current, realpathSync.native(current))) (tool.targets ??= []).push(label);
    } catch { /* Inaccessible or untrusted names are omitted. */ }
  }
}

function input(tool: ToolActivity, args: unknown, root?: string) {
  if (args && typeof args === "object" && !Array.isArray(args)) {
    tool.fields = Object.keys(args).length;
    const data = args as Frame;
    if (tool.kind === "execute") program(tool, data.command ?? data.CommandLine, root);
    else if (tool.kind !== "other" && tool.kind !== "fetch") {
      const files = data.paths ?? data.file_paths ?? data.FilePaths;
      targets(tool, root, [data.file_path, data.path, data.filePath, data.AbsolutePath, data.TargetFile,
        data.directory_path, ...(Array.isArray(files) ? files.slice(0, 8) : [])].filter(value => typeof value === "string"));
    }
  }
}
function program(tool: ToolActivity, command: unknown, root?: string) {
  if (typeof command !== "string") return;
  const name = /^\s*([a-z0-9]+)(?:\.exe)?(?:\s|$)/i.exec(command)?.[1].toLowerCase();
  if (name && programs.has(name)) tool.program = name;
  const label = root && operation(command);
  if (label) tool.operation = label;
}
function output(tool: ToolActivity, content: unknown) {
  if (typeof content === "string") tool.outputBytes = Buffer.byteLength(content);
  else if (Array.isArray(content)) {
    for (const block of content) {
      const part = block?.type === "content" ? block.content : block;
      if (part?.type === "text" && typeof part.text === "string")
        tool.outputBytes = (tool.outputBytes ?? 0) + Buffer.byteLength(part.text);
    }
  }
}

export function toolLabel(tool: ToolActivity) {
  const subject = tool.kind === "execute" ? "项目命令" : tool.kind === "edit" ? "文件变更" : "项目工具";
  return subject + {
    pending: "等待授权", running: "已开始", completed: "已完成", failed: "失败", denied: "未获授权",
    cancelled: "已取消", returned: "已返回", unknown: "未收到执行结果",
  }[tool.status];
}

// One tracker per turn. Native call IDs can contain paths and are kept only
// in this map. Interleaved calls never match by name or position.
export class ToolTracker {
  private calls = new Map<string, ToolEvent>();
  private streamed = new Map<string, number>();
  private unlisted = new Map<string, number>();
  private hiddenId = 0;
  private count = 0;
  constructor(private send: (event: ToolEvent) => void, private readonly root?: string,
    private readonly onProgress?: NativeProgress) {}

  // Tools without a timeline card (including calls past the history cap)
  // still count as progress. Only track live IDs, in a separate number range.
  unlistedProgress(id: unknown, status: ToolActivity["status"]) {
    if (!this.onProgress) return;
    if (typeof id !== "string" || !id || id.length > 512) return this.onProgress();
    let toolCall = this.unlisted.get(id);
    if (status !== "running") this.unlisted.delete(id);
    else if (!toolCall && this.unlisted.size < 100) {
      toolCall = --this.hiddenId;
      this.unlisted.set(id, toolCall);
    }
    this.onProgress(toolCall ? { toolCall, tool: { status } } : undefined);
  }

  private publish(id: unknown, next: ToolActivity) {
    const key = typeof id === "string" && id.length > 0 && id.length <= 512 ? id : undefined;
    const previous = key ? this.calls.get(key) : undefined;
    if (!previous && this.count >= 100) return this.unlistedProgress(key, next.status);
    const tool = { ...previous?.tool, ...next };
    if (previous) {
      if (tool.kind === "other") tool.kind = previous.tool.kind;
      const status = previous.tool.status;
      if (status !== "running" && status !== "pending") {
        // A final snapshot can supply missing counters, or an explicit denial
        // after a generic error. Never restart an already closed native call.
        if (next.status === "running" || next.status === "pending") return;
        if (status !== "returned" && status !== next.status && next.permission !== "denied") return;
        if (previous.tool.kind !== "other" && previous.tool.kind !== tool.kind) return;
      }
      if (JSON.stringify(previous.tool) === JSON.stringify(tool)) return;
    }
    const event: ToolEvent = {
      kind: "activity", text: toolLabel(tool), toolCall: previous?.toolCall ?? ++this.count, tool,
    };
    if (key) this.calls.set(key, event);
    return this.send(event);
  }

  codexOutput(id: unknown, delta: unknown) {
    if (typeof id !== "string" || typeof delta !== "string") return;
    const tool = this.calls.get(id)?.tool;
    if (tool?.kind === "execute" && tool.status === "running")
      this.streamed.set(id, (this.streamed.get(id) ?? 0) + Buffer.byteLength(delta));
  }

  codex(item: Frame, complete: boolean) {
    const code = item.exitCode ?? item.exit_code;
    const duration = item.durationMs ?? item.duration_ms;
    const tool: ToolActivity = {
      kind: item.type === "fileChange" || item.type === "file_change" ? "edit" : "execute",
      status: complete ? "completed" : "running",
    };
    if (tool.kind === "execute") {
      program(tool, item.command, this.root);
      const actions = item.commandActions ?? item.command_actions;
      if (Array.isArray(actions)) targets(tool, this.root, actions.slice(0, 8).map(action => action?.path));
      if (typeof code === "number" && Number.isSafeInteger(code)) tool.exitCode = code;
      if (complete) {
        output(tool, item.aggregatedOutput ?? item.aggregated_output);
        if (typeof item.id === "string" && this.streamed.has(item.id)) {
          tool.outputBytes ??= this.streamed.get(item.id);
          this.streamed.delete(item.id);
        }
      }
    } else if (Array.isArray(item.changes)) {
      tool.files = item.changes.length;
      targets(tool, this.root, item.changes.slice(0, 8).map(change => change?.path));
    }
    if (typeof duration === "number" && Number.isSafeInteger(duration) && duration >= 0) tool.durationMs = duration;
    if (item.status === "declined" || item.status === "denied") tool.status = "denied";
    else if (item.status === "cancelled" || item.status === "canceled" || item.status === "interrupted") tool.status = "cancelled";
    else if (item.status === "failed" || tool.exitCode) tool.status = "failed";
    else if (item.status === "inProgress" || item.status === "in_progress") tool.status = "running";
    else if (complete && item.status !== "completed" && tool.exitCode !== 0) tool.status = "returned";
    return this.publish(item.id, tool);
  }

  gemini(event: Frame) {
    const tool: ToolActivity = { kind: toolKind(event.tool_name), status: "running" };
    if (event.type === "tool_use") input(tool, event.parameters, this.root);
    else {
      tool.status = event.status === "success" ? "completed" : event.status === "error" || event.error ? "failed" : "returned";
      output(tool, event.output);
    }
    return this.publish(event.tool_id, tool);
  }

  claude(block: Frame) {
    if (block.type === "tool_progress") {
      const tool: ToolActivity = { kind: toolKind(block.tool_name), status: "running" };
      const elapsed = block.elapsed_time_seconds;
      if (typeof elapsed === "number" && elapsed >= 0 && Number.isSafeInteger(Math.round(elapsed * 1000)))
        tool.durationMs = Math.round(elapsed * 1000);
      return this.publish(block.tool_use_id, tool);
    }
    if (block.type === "tool_use") {
      const tool: ToolActivity = { kind: toolKind(block.name), status: "running" };
      input(tool, block.input, this.root);
      return this.publish(block.id, tool);
    }
    if (block.type === "tool_result") {
      const tool: ToolActivity = { kind: "other", status: block.is_error === true ? "failed" : "completed" };
      output(tool, block.content);
      return this.publish(block.tool_use_id, tool);
    }
  }

  claudeDenied(block: Frame) {
    const tool: ToolActivity = { kind: toolKind(block.tool_name), permission: "denied", status: "denied" };
    input(tool, block.tool_input, this.root);
    return this.publish(block.tool_use_id, tool);
  }

  acp(update: Frame) {
    const status = update.status;
    const previous = typeof update.toolCallId === "string" ? this.calls.get(update.toolCallId)?.tool : undefined;
    const tool: ToolActivity = {
      kind: toolKind(update.kind ?? previous?.kind),
      status: status === "completed" || status === "failed" || status === "pending" ? status
        : status === "cancelled" || status === "canceled" || status === "interrupted" ? "cancelled"
        : status === "denied" || status === "rejected" ? "denied"
        : status == null && previous ? previous.status : "running",
    };
    input(tool, update.rawInput, this.root);
    if (Array.isArray(update.locations)) {
      tool.files = update.locations.length;
      targets(tool, this.root, update.locations.slice(0, 8).map(location => location?.path));
    }
    if (tool.status === "completed" || tool.status === "failed") {
      output(tool, update.rawOutput);
      if (tool.outputBytes === undefined) output(tool, update.content);
    }
    return this.publish(update.toolCallId, tool);
  }

  permission(call: Frame, approved: boolean) {
    return this.publish(call.toolCallId, {
      kind: toolKind(call.kind),
      permission: approved ? "approved" : "denied",
      status: approved ? "running" : "denied",
    });
  }
}
