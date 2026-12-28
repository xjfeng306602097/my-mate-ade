// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { availableParallelism, totalmem } from "node:os";
import { isAbsolute } from "node:path";
import type { IPty } from "node-pty";
import { windowsTerminal } from "./terminal-bridge.js";
import { AdeError } from "./agents/index.js";

const require = createRequire(import.meta.url);
const windows = process.platform === "win32";
const historySize = 256 * 1024;
const pageSize = 24 * 1024;
export type TerminalLimits = { perWorkspace: number; total: number };

// Small machines keep the original 4 tabs per project / 16 shells overall.
// Larger machines get more tabs; MY_MATE_ADE_TERMINAL_TABS (1-12) overrides the
// per-project value. The child shell never sees MY_MATE_* variables.
export function terminalLimits(input: { cpus?: number; memoryBytes?: number; override?: string } = {}): TerminalLimits {
  const cpus = input.cpus ?? availableParallelism();
  const gib = (input.memoryBytes ?? totalmem()) / 1024 ** 3;
  const raw = input.override ?? process.env.MY_MATE_ADE_TERMINAL_TABS;
  let perWorkspace = cpus >= 12 && gib >= 31 ? 8 : cpus >= 8 && gib >= 15 ? 6 : 4;
  if (raw !== undefined && raw !== "") {
    const value = Number(raw);
    if (Number.isInteger(value) && value >= 1 && value <= 12) perWorkspace = value;
  }
  return { perWorkspace, total: Math.max(16, Math.min(32, perWorkspace * 4)) };
}
const tabIdPattern = /^[a-z0-9_-]{1,32}$/i;
type Size = { cols: number; rows: number };
type Data = Record<string, unknown>;
type Spawn = (root: string, size: Size) => Pick<IPty, "write" | "resize" | "kill" | "onData" | "onExit">;

const spawn: Spawn = (root, size) => {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(?:ELECTRON_|MY_MATE_|MATE_ADE_|NODE_OPTIONS$|NODE_CHANNEL_FD$|NODE_PATH$)/i.test(name)) delete env[name];
  }
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  // The project is the initial working directory, not an OS sandbox. Only the
  // host chooses the executable, arguments and environment.
  if (windows) return windowsTerminal(root,size,env);
  const pty: typeof import("node-pty") = require("node-pty");
  const program = process.platform === "darwin" ? "/bin/zsh" : "/bin/sh";
  const child = pty.spawn(program, ["-i"], {...size, name:env.TERM, cwd:root, env});
  return child;
};

function dimensions({ cols, rows }: Data): Size {
  if (typeof cols !== "number" || !Number.isInteger(cols) || cols < 20 || cols > 320 ||
      typeof rows !== "number" || !Number.isInteger(rows) || rows < 4 || rows > 150)
    throw new AdeError(400, "终端尺寸无效。");
  return { cols, rows };
}

class Session {
  readonly id = randomUUID();
  private tail = "";
  private end = 0;
  private waiting = new Set<() => void>();
  exitCode: number | null = null;

  constructor(
    readonly root: string,
    readonly child: ReturnType<Spawn>,
    private size: Size,
    readonly workspace: string,
    readonly tab: string,
    public label: string,
    readonly nodeWorkspaceId = "",
    onExitHook?: () => void
  ) {
    child.onData((data) => {
      this.end += data.length;
      this.tail += data;
      // Trim in batches to avoid repeatedly copying a full buffer on noisy jobs.
      if (this.tail.length > historySize + pageSize) {
        this.tail = this.tail.slice(-historySize);
        if (/^[\uDC00-\uDFFF]/.test(this.tail)) this.tail = this.tail.slice(1);
      }
      this.wake();
    });
    let exited = false;
    child.onExit(({ exitCode }) => {
      this.exitCode = exitCode ?? -1;
      if (!exited) {
        exited = true;
        onExitHook?.();
      }
      this.wake();
    });
    this.notifyExit = () => {
      if (!exited) {
        exited = true;
        onExitHook?.();
      }
    };
  }
  private readonly notifyExit: () => void;

  private wake() {
    for (const done of this.waiting) done();
  }

  wait(offset: number) {
    if (offset !== this.end || this.exitCode !== null) return;
    if (this.waiting.size >= 32) throw new AdeError(429, "连接终端的设备过多，请稍后重试。");
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiting.delete(done);
        resolve();
      };
      const timer = setTimeout(done, 1500);
      this.waiting.add(done);
    });
  }

  resize(size: Size) {
    if (size.cols === this.size.cols && size.rows === this.size.rows) return;
    this.child.resize(size.cols, size.rows);
    this.size = size;
    this.wake();
  }

  read(offset: number) {
    if (offset < 0 || offset > this.end || !Number.isSafeInteger(offset))
      throw new AdeError(400, "终端输出位置无效。");
    const start = this.end - this.tail.length;
    // A slow client can fall behind an unbounded stream. Jump to the live
    // page on overrun, so the user can still send Ctrl+C. New viewers (0)
    // get the retained history in full.
    let index = offset > 0 && offset < start ? Math.max(0, this.tail.length - pageSize) : Math.max(0, offset - start);
    if (/[\uDC00-\uDFFF]/.test(this.tail[index] ?? "")) index++;
    let data = this.tail.slice(index, index + pageSize);
    if (index + data.length < this.tail.length && /[\uD800-\uDBFF]$/.test(data)) data = data.slice(0, -1);
    const next = start + index + data.length;
    return {
      id: this.id, tab: this.tab, label: this.label, ...this.size, data, offset: next, more: next < this.end,
      truncated: offset < start, exitCode: this.exitCode,
      shell: windows ? "PowerShell" : process.platform === "darwin" ? "zsh" : "sh",
    };
  }

  stop() {
    if (this.exitCode === null) {
      this.child.kill();
      this.exitCode = -1;
    }
    this.notifyExit();
    this.wake();
  }
}

export type NodeWorkspaceTerminalResolver = {
  resolve(workspaceId: string, nodeWorkspaceId: string): string;
  onActiveCountChanged?(nodeWorkspaceId: string, activeCount: number): void;
};

// Each project supports a resource-dependent number of named terminal tabs (default tab = "").
// An incarnation ID guards against late writes, resizes and stop requests from clients attached to a previous shell.
export class Terminals {
  private sessions = new Map<string, Session>();
  readonly limits: TerminalLimits;
  constructor(private readonly start: Spawn = spawn, limits: Partial<TerminalLimits> = {}) {
    const auto = terminalLimits();
    const perWorkspace = limits.perWorkspace ?? auto.perWorkspace;
    this.limits = { perWorkspace, total: limits.total ?? Math.max(16, Math.min(32, perWorkspace * 4)) };
  }

  private slotKey(workspace: string, tab: string, nodeWorkspaceId = "") {
    const base = nodeWorkspaceId ? `${workspace}::nw:${nodeWorkspaceId}` : workspace;
    return tab ? `${base}::${tab}` : base;
  }

  private countAliveForNodeWorkspace(nodeWorkspaceId: string): number {
    if (!nodeWorkspaceId) return 0;
    return [...this.sessions.values()].filter((s) => s.nodeWorkspaceId === nodeWorkspaceId && s.exitCode === null).length;
  }

  hasRunning() {
    return [...this.sessions.values()].some((s) => s.exitCode === null);
  }

  stop(workspace: string) {
    const prefix = workspace + "::";
    for (const [key, session] of [...this.sessions.entries()]) {
      if (key === workspace || key.startsWith(prefix)) {
        try { session.stop(); } catch { /* ignore individual exit error */ }
        this.sessions.delete(key);
      }
    }
  }

  stopAll() {
    for (const [key, session] of [...this.sessions.entries()]) {
      try { session.stop(); } catch { /* A shell exiting concurrently must not block the other shutdowns. */ }
      this.sessions.delete(key);
    }
  }

  async request(
    method: string,
    body: Data,
    resolveRoot: (id: string) => string,
    nodeWorkspaces?: NodeWorkspaceTerminalResolver
  ) {
    const workspace = body?.workspace_id;
    if (typeof workspace !== "string" || !workspace) throw new AdeError(400, "请选择已授权的项目。");
    const projectRoot = resolveRoot(workspace);
    if (!projectRoot || !isAbsolute(projectRoot)) throw new AdeError(403, "项目未授权。");
    if (Object.keys(body).some((key) => !["workspace_id", "node_workspace_id", "id", "tab", "label", "cols", "rows", "offset", "data", "wait"].includes(key)))
      throw new AdeError(400, "终端参数无效。");
    const rawNodeWs = body.node_workspace_id === undefined || body.node_workspace_id === "" ? "" : body.node_workspace_id;
    if (typeof rawNodeWs !== "string" || (rawNodeWs && !/^nw_[a-f0-9]{16,64}$/i.test(rawNodeWs)))
      throw new AdeError(400, "节点调试工作区标识无效。");
    const nodeWorkspaceId = rawNodeWs;
    const root = nodeWorkspaceId
      ? (() => {
          if (!nodeWorkspaces) throw new AdeError(400, "当前环境不支持持久调试工作区终端。");
          return nodeWorkspaces.resolve(workspace, nodeWorkspaceId);
        })()
      : projectRoot;

    if (method === "terminal.list") {
      const items = [...this.sessions.values()]
        .filter((s) => s.workspace === workspace && s.nodeWorkspaceId === nodeWorkspaceId && s.root === root)
        .map((s) => ({
          id: s.id,
          tab: s.tab,
          label: s.label,
          alive: s.exitCode === null,
          exitCode: s.exitCode,
          shell: windows ? "PowerShell" : process.platform === "darwin" ? "zsh" : "sh",
        }));
      return { tabs: items, limit: this.limits.perWorkspace };
    }

    const rawTab = body.tab === undefined || body.tab === "" ? "" : body.tab;
    if (typeof rawTab !== "string" || (rawTab && !tabIdPattern.test(rawTab)))
      throw new AdeError(400, "终端标签标识无效。");
    const tab = rawTab;
    const key = this.slotKey(workspace, tab, nodeWorkspaceId);
    const label = typeof body.label === "string" ? body.label.trim() : "";
    if (method === "terminal.rename" || (method === "terminal.open" && body.label !== undefined)) {
      if (!label || label.length > 48 || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(label))
        throw new AdeError(400, "终端名称应为 1 至 48 个可见字符。");
    }

    let session = this.sessions.get(key);
    if (session && session.root !== root) throw new AdeError(409, "项目目录已变化，请重新授权。");
    if (method === "terminal.open") {
      // Dragging an existing tab is an attach operation. A stale drop must
      // never start a new shell in place of one that has exited.
      if (body.id !== undefined && (!session || session.id !== body.id || session.exitCode !== null))
        throw new AdeError(409, "原终端已关闭或更换，请重新选择标签。");
      const size = dimensions({ cols: 80, rows: 24, ...body });
      if (!session || session.exitCode !== null) {
        const wsAlive = [...this.sessions.values()].filter((s) => s.workspace === workspace && s.exitCode === null);
        if (wsAlive.length >= this.limits.perWorkspace) {
          throw new AdeError(409, `单个项目最多同时运行 ${this.limits.perWorkspace} 个终端标签，请先结束其他标签。`);
        }
        if (!session && this.sessions.size >= this.limits.total) {
          const finished = [...this.sessions].find(([, s]) => s.exitCode !== null);
          if (!finished) throw new AdeError(409, "同时运行的终端过多，请先结束其他项目的终端。");
          this.sessions.delete(finished[0]);
        }
        const syncNodeProcs = () => {
          if (nodeWorkspaceId && nodeWorkspaces?.onActiveCountChanged) {
            try { nodeWorkspaces.onActiveCountChanged(nodeWorkspaceId, this.countAliveForNodeWorkspace(nodeWorkspaceId)); } catch { /* ignore */ }
          }
        };
        try {
          session = new Session(root, this.start(root, size), size, workspace, tab, label || session?.label || (tab ? `终端 ${tab}` : "主终端"), nodeWorkspaceId, syncNodeProcs);
        } catch {
          throw new AdeError(409, "无法启动终端，请检查桌面端安装和系统 Shell。");
        }
        this.sessions.set(key, session);
        syncNodeProcs();
      }
      return session.read(0);
    }
    if (!session || session.id !== body.id) throw new AdeError(409, "原终端已关闭，请重新打开。");
    if (method === "terminal.read") {
      const offset = body.offset ?? 0;
      if (typeof offset !== "number") throw new AdeError(400, "终端输出位置无效。");
      if (body.wait === true) {
        await session.wait(offset);
        const currentRoot = nodeWorkspaceId ? nodeWorkspaces?.resolve(workspace, nodeWorkspaceId) : resolveRoot(workspace);
        if (currentRoot !== root || this.sessions.get(key) !== session)
          throw new AdeError(409, "原终端已关闭，请重新打开。");
      }
      return session.read(offset);
    }
    if (session.exitCode !== null) throw new AdeError(409, "终端已退出，请重新打开。");
    if (method === "terminal.rename") {
      session.label = label;
      return { ok: true, label };
    }
    if (method === "terminal.stop") session.stop();
    else if (method === "terminal.resize") session.resize(dimensions(body));
    else if (method === "terminal.write") {
      if (typeof body.data !== "string" || !body.data || body.data.length > 8192)
        throw new AdeError(400, "终端单次输入应为 1 到 8192 个字符。");
      session.child.write(body.data);
    } else throw new AdeError(400, "不支持此终端操作。");
    return { ok: true };
  }
}
