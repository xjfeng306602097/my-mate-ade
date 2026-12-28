// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { AdeError, clean } from "./agents/index.js";

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const SAFE_CMD_RE = /^[a-z0-9._-]+$/i;

export type McpTransport = "stdio" | "http";

export type McpServerSpec = {
  id: string;
  name: string;
  /** Marks browser MCP servers (auto-allowed on non-read-only project turns). */
  browser?: true;
  transport: McpTransport;
  /** Only command basename (never full paths with secrets) or validated URL origin/path without credentials. */
  command?: string;
  args?: string[];
  url?: string;
  /** Env variable NAMES only; raw secret values are never stored or exposed to clients. */
  env_keys?: string[];
  read_only: boolean;
  source: "ade" | "plugin" | "discovered";
  plugin_id?: string;
  risk: "low" | "elevated";
};

export type McpGrantRecord = {
  /** Per-workspace explicitly approved MCP server IDs (default empty = all disabled). */
  workspace_grants: Record<string, string[]>;
  /** User-registered servers in ADE (stored safely without secret values). */
  servers: McpServerSpec[];
};

export type AllowedMcpServer = {
  browser?: true;
  id: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  url?: string;
  read_only: boolean;
};

function sanitizeHttpUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new AdeError(400, "MCP HTTP 地址无效。");
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && /^(?:127\.0\.0\.1|localhost)$/i.test(parsed.hostname))) {
    throw new AdeError(400, "MCP HTTP 仅允许 HTTPS 或本机回环地址。");
  }
  if (parsed.username || parsed.password) throw new AdeError(400, "MCP 地址不得包含账号或密码。");
  return parsed.origin + parsed.pathname;
}

export function validateMcpServer(raw: unknown, source: McpServerSpec["source"] = "ade", pluginId?: string): McpServerSpec {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new AdeError(400, "MCP 配置格式无效。");
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  if (!ID_RE.test(id)) throw new AdeError(400, "MCP 标识无效：" + id);
  const name = typeof obj.name === "string" && obj.name.trim() ? clean(obj.name.trim()).slice(0, 80) : id;
  const endpoint = obj.url ?? obj.httpUrl;
  const transport: McpTransport = obj.transport === "http" || typeof endpoint === "string" ? "http" : "stdio";
  // This classification can only narrow an existing grant. Never launch or
  // add a server to the project just because it resembles a browser tool.
  const browser = obj.browser === true ||
    /^(?:browser(?:[-_]?use)?|browsermcp|playwright|puppeteer|(?:chrome|edge)[-_]devtools)(?:[-_.]|$)/i.test(id) ||
    [obj.command, ...(Array.isArray(obj.args) ? obj.args : [])].some(value => typeof value === "string" &&
      /(?:^|[\\/])(?:@playwright\/mcp|@browsermcp\/mcp|(?:chrome|edge)-devtools-mcp|browser-use|playwright-mcp)(?:@[^\\/]+|\.(?:cmd|exe))?$/i.test(value));
  const read_only = !browser && obj.read_only === true;

  // Never trim away a profile, executable flag, or part of the URL and
  // inadvertently connect to a different browser than the user approved.
  if (browser && (obj.disabled === true || obj.enabled === false || obj.type === "sse" ||
      obj.transport === "sse" || (obj.url !== undefined && obj.httpUrl !== undefined && obj.url !== obj.httpUrl)))
    throw new AdeError(400, "浏览器 MCP 已停用或连接配置不明确。");
  if (transport === "http") {
    if (typeof endpoint !== "string" || !endpoint.trim()) throw new AdeError(400, "HTTP MCP 必须提供有效网址。");
    if (browser && (/[?#\r\n\0]/.test(endpoint) || obj.command !== undefined))
      throw new AdeError(400, "请为浏览器 MCP 提供不含查询参数和片段的单一服务地址。");
    const url = sanitizeHttpUrl(endpoint.trim());
    return {
      id,
      name,
      transport: "http",
      url,
      read_only,
      ...(browser && { browser: true }),
      source,
      ...(pluginId && { plugin_id: pluginId }),
      risk: read_only ? "low" : "elevated",
    };
  }

  const rawCmd = typeof obj.command === "string" ? obj.command.trim() : "";
  const cmdName = basename(rawCmd).replace(/\.(?:exe|cmd|bat)$/i, "");
  if (!rawCmd || !SAFE_CMD_RE.test(cmdName)) throw new AdeError(400, "stdio MCP 命令名无效。");
  const args = Array.isArray(obj.args)
    ? obj.args
        .filter((a): a is string => typeof a === "string" && a.length <= 256 && !/[\r\n\0]/.test(a))
        .slice(0, 24)
    : [];
  if (browser && (rawCmd.length > 256 || /[\r\n\0]/.test(rawCmd) ||
      (obj.args !== undefined && (!Array.isArray(obj.args) || args.length !== obj.args.length))))
    throw new AdeError(400, "浏览器 MCP 的命令或参数无效，请核对完整的启动配置。");
  const env_keys = obj.env && typeof obj.env === "object" && !Array.isArray(obj.env)
    ? Object.keys(obj.env as Record<string, unknown>).filter(k => /^[A-Z0-9_]{1,64}$/i.test(k)).slice(0, 16)
    : Array.isArray(obj.env_keys)
      ? obj.env_keys.filter((k): k is string => typeof k === "string" && /^[A-Z0-9_]{1,64}$/i.test(k)).slice(0, 16)
      : undefined;
  return {
    id,
    name,
    transport: "stdio",
    command: rawCmd.slice(0, 256),
    args,
    ...(env_keys?.length && { env_keys }),
    read_only,
    ...(browser && { browser: true }),
    source,
    ...(pluginId && { plugin_id: pluginId }),
    risk: "elevated",
  };
}

/** Read-only discovery of local MCP declarations (strips all secret values). */
function readMcpJson(file: string, source: McpServerSpec["source"], pluginId?: string): McpServerSpec[] {
  const out: McpServerSpec[] = [];
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info || !info.isFile() || info.size > 256 * 1024) return out;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const map = (parsed.mcpServers && typeof parsed.mcpServers === "object" && !Array.isArray(parsed.mcpServers))
      ? (parsed.mcpServers as Record<string, unknown>)
      : (parsed.servers && typeof parsed.servers === "object" && !Array.isArray(parsed.servers))
        ? (parsed.servers as Record<string, unknown>)
        : undefined;
    if (!map) return out;
    for (const [id, spec] of Object.entries(map)) {
      if (!spec || typeof spec !== "object" || Array.isArray(spec)) continue;
      try {
        out.push(validateMcpServer({ ...(spec as Record<string, unknown>), id }, source, pluginId));
      } catch { /* skip invalid entry */ }
    }
  } catch { /* ignore unreadable config */ }
  return out;
}

export class McpRegistry {
  private readonly file: string;
  private state: McpGrantRecord;

  constructor(
    private readonly dir: string,
    private readonly discoverLocal = true
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = join(dir, "mcp-grants.json");
    this.state = this.load();
  }

  private load(): McpGrantRecord {
    try {
      const info = lstatSync(this.file, { throwIfNoEntry: false });
      if (!info || !info.isFile() || info.nlink !== 1 || info.size > 256 * 1024) {
        return { workspace_grants: {}, servers: [] };
      }
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Record<string, unknown>;
      const grants: Record<string, string[]> = {};
      if (raw.workspace_grants && typeof raw.workspace_grants === "object" && !Array.isArray(raw.workspace_grants)) {
        for (const [ws, list] of Object.entries(raw.workspace_grants as Record<string, unknown>)) {
          if (Array.isArray(list)) {
            grants[ws] = [...new Set(list.filter((s): s is string => typeof s === "string" && ID_RE.test(s)))];
          }
        }
      }
      const servers: McpServerSpec[] = [];
      if (Array.isArray(raw.servers)) {
        for (const item of raw.servers) {
          try { servers.push(validateMcpServer(item, "ade")); } catch { /* skip */ }
        }
      }
      return { workspace_grants: grants, servers };
    } catch {
      return { workspace_grants: {}, servers: [] };
    }
  }

  private save() {
    const tmp = this.file + ".tmp";
    writeFileSync(tmp, JSON.stringify(this.state, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  list(opts?: { workspaceId?: string; pluginMcpFiles?: Array<{ pluginId: string; file: string }> }) {
    const byId = new Map<string, McpServerSpec>();
    if (this.discoverLocal) {
      const home = homedir();
      for (const candidate of [
        join(home, ".ade", "mcp.json"),
        join(home, ".claude.json"),
        join(home, ".gemini", "settings.json"),
        join(home, ".gemini", "config", "mcp_config.json"),
      ]) {
        for (const srv of readMcpJson(candidate, "discovered")) byId.set(srv.id, srv);
      }
    }
    for (const p of opts?.pluginMcpFiles ?? []) {
      for (const srv of readMcpJson(p.file, "plugin", p.pluginId)) byId.set(srv.id, srv);
    }
    for (const srv of this.state.servers) byId.set(srv.id, srv);

    const granted = new Set(opts?.workspaceId ? (this.state.workspace_grants[opts.workspaceId] ?? []) : []);
    return {
      servers: [...byId.values()].map(s => ({
        ...s,
        enabled_for_workspace: granted.has(s.id),
      })),
      workspace_grants: structuredClone(this.state.workspace_grants),
    };
  }

  register(raw: unknown): McpServerSpec {
    const spec = validateMcpServer(raw, "ade");
    this.state.servers = [...this.state.servers.filter(s => s.id !== spec.id), spec];
    this.save();
    return spec;
  }

  remove(id: string) {
    if (!ID_RE.test(id)) throw new AdeError(400, "无效的 MCP 标识。");
    this.state.servers = this.state.servers.filter(s => s.id !== id);
    for (const ws of Object.keys(this.state.workspace_grants)) {
      this.state.workspace_grants[ws] = this.state.workspace_grants[ws].filter(item => item !== id);
    }
    this.save();
    return { deleted: true, id };
  }

  grantWorkspace(workspaceId: string, serverIds: string[], opts?: { pluginMcpFiles?: Array<{ pluginId: string; file: string }> }) {
    if (!workspaceId) throw new AdeError(400, "请先选择项目目录。");
    const catalog = new Map(this.list({ workspaceId, pluginMcpFiles: opts?.pluginMcpFiles }).servers.map(s => [s.id, s]));
    const cleanIds = [...new Set(serverIds.filter(id => typeof id === "string" && catalog.has(id)))].slice(0, 16);
    if (!cleanIds.length) delete this.state.workspace_grants[workspaceId];
    else this.state.workspace_grants[workspaceId] = cleanIds;
    this.save();
    return { workspace_id: workspaceId, granted: cleanIds };
  }

  /**
   * Resolve the strict minimal MCP servers allowed for a single turn/node.
   * Never enables anything unless explicitly whitelisted for the workspace.
   * Read-only nodes (review / inspect) may ONLY receive servers tagged `read_only: true`.
   */
  resolveForTurn(
    workspaceId: string | undefined,
    requestedIds: string[] | undefined,
    readOnlyNode: boolean,
    opts?: { pluginMcpFiles?: Array<{ pluginId: string; file: string }> }
  ): AllowedMcpServer[] {
    if (!workspaceId) return [];
    const granted = new Set(this.state.workspace_grants[workspaceId] ?? []);
    if (!granted.size) return [];
    const wanted = requestedIds?.length ? new Set(requestedIds) : granted;
    const catalog = this.list({ workspaceId, pluginMcpFiles: opts?.pluginMcpFiles }).servers;
    const allowed: AllowedMcpServer[] = [];
    for (const srv of catalog) {
      if (!granted.has(srv.id) || !wanted.has(srv.id)) continue;
      if (readOnlyNode && !srv.read_only) continue;
      allowed.push({
        id: srv.id,
        ...(srv.browser && { browser: true }),
        transport: srv.transport,
        ...(srv.command ? { command: srv.command } : {}),
        ...(srv.args?.length ? { args: srv.args } : {}),
        ...(srv.url ? { url: srv.url } : {}),
        read_only: srv.read_only,
      });
    }
    return allowed;
  }
}
