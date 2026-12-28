// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { taskLimit } from "../web/limits.js";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { AdeError } from "./agents/index.js";

export type HostConnectionState = "local" | "unpaired" | "connected" | "offline" | "revoked";

export type HostRecord = {
  id: string;
  name: string;
  online: boolean;
  authenticated: boolean;
  connection_state: HostConnectionState;
  revoked: boolean;
  origin?: string;
  active_route?: string;
  routes: string[];
  last_seen: string;
  last_heartbeat_at?: string;
};

export type HostProject = {
  host_id: string;
  host_name: string;
  workspace_id: string;
  name: string;
  display_name: string;
};

export type HostSessionItem = {
  host_id: string;
  host_name: string;
  session_id: string;
  workspace_id?: string;
  project: string;
  title: string;
  provider: string;
  status: string;
  team_phase?: string;
  revision: number;
  round?: number;
  approval?: boolean;
  queued?: number;
  queue_paused?: boolean;
  spent_calls?: number;
  spent_tokens?: number;
};

export type HostPermissionItem = {
  host_id: string;
  host_name: string;
  id: string;
  owner_id: string;
  kind?: string;
  summary?: string;
  workspace_id?: string;
};

export type ApprovalDedupReceipt = {
  approval_key: string;
  host_id: string;
  kind: "permission" | "team_review";
  target_id: string;
  decision: string;
  request_id: string;
  at: string;
};

export type HostGrant = {
  host_id: string;
  workspace_id: string;
  level: "none" | "read" | "edit" | "shell";
  remembered: boolean;
};

type PersistedHost = {
  id: string;
  name: string;
  revoked: boolean;
  origin?: string;
  routes: string[];
  last_seen: string;
  link?: {
    origin: string;
    paired_origin: string;
    cookie: string;
    csrf: string;
    device_id?: string;
    expires_at: number;
  };
};

type RemoteLink = {
  origin: string;
  paired_origin: string;
  route: string;
  cookie: string;
  csrf: string;
  device_id?: string;
  expires_at: number;
};

function isLoopbackHostname(host: string): boolean {
  const h = host.toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

function validateHostOrigin(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new AdeError(400, "远端主机地址无效。");
  }
  const host = parsed.hostname.toLowerCase();
  const isLocal = isLoopbackHostname(host);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocal)) {
    throw new AdeError(400, "远端主机仅支持 HTTPS 或本机回环地址（127.0.0.1 / localhost / [::1]）。");
  }
  if (parsed.username || parsed.password) throw new AdeError(400, "远端主机地址不得包含账号密码。");
  return parsed.origin;
}

const REMOTE_RPC_ALLOWED = new Set([
  "overview",
  "models.list",
  "session.get",
  "session.create",
  "session.command",
  "session.receipt",
  "session.status",
  "session.changes",
  "session.cooperation",
  "team.command",
  "workflow.get",
  "workflow.create",
  "workflow.command",
  "permission.respond",
  "permission.diagnose",
]);

const MAX_APPROVAL_RECEIPTS = 256;

export function buildApprovalDedupKey(input: {
  host_id: string;
  kind: "permission" | "team_review";
  permission_id?: string;
  session_id?: string;
  node_id?: string;
  review_revision?: number;
  revision?: number;
}): string {
  const hostId = String(input.host_id || "local").trim();
  if (input.kind === "permission") {
    const pid = String(input.permission_id || "").trim();
    if (!pid) throw new AdeError(400, "缺少待审批的权限编号。");
    return `perm:${hostId}:${pid}`;
  }
  const sid = String(input.session_id || "").trim();
  const nid = String(input.node_id || "").trim();
  const rev = Number.isSafeInteger(input.review_revision)
    ? input.review_revision
    : Number.isSafeInteger(input.revision)
      ? input.revision
      : 0;
  if (!sid || !nid) throw new AdeError(400, "缺少待审核的会话或节点编号。");
  return `review:${hostId}:${sid}:${nid}:${rev}`;
}

/**
 * Multi-host unified registry (P1-06 / R05).
 * Strictly isolates projects, sessions, grants, drafts and pending queues per host_id.
 * Unpaired remote hosts NEVER claim online=true; offline hosts never disrupt other hosts;
 * revoking a host blocks access on ALL routes and persists across restarts.
 */
export class MultiHostRegistry {
  private readonly file?: string;
  private readonly hosts = new Map<string, HostRecord>();
  private readonly projects = new Map<string, HostProject[]>();
  private readonly sessions = new Map<string, HostSessionItem[]>();
  private readonly permissions = new Map<string, HostPermissionItem[]>();
  private readonly grants = new Map<string, Map<string, HostGrant>>();
  private readonly drafts = new Map<string, Map<string, string>>();
  private readonly links = new Map<string, RemoteLink>();
  private readonly approvalReceipts = new Map<string, ApprovalDedupReceipt>();
  private readonly inFlightApprovals = new Map<string, Promise<Record<string, unknown>>>();
  private activeHostId = "local";

  constructor(dataDir?: string) {
    if (dataDir) {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      this.file = join(realpathSync(dataDir), "hosts.json");
      this.load();
    }
  }

  private load() {
    if (!this.file || !existsSync(this.file)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8"));
      if (parsed?.version !== 1 || !Array.isArray(parsed.hosts)) return;
      for (const item of parsed.hosts as PersistedHost[]) {
        if (!item?.id || item.id === "local") continue;
        const validSavedLink =
          !item.revoked &&
          item.link &&
          typeof item.link.origin === "string" &&
          typeof item.link.cookie === "string" &&
          typeof item.link.csrf === "string" &&
          typeof item.link.expires_at === "number" &&
          item.link.expires_at > Date.now()
            ? item.link
            : undefined;
        if (validSavedLink) {
          this.links.set(item.id, {
            origin: validSavedLink.origin,
            paired_origin: validSavedLink.paired_origin || validSavedLink.origin,
            route: validSavedLink.origin,
            cookie: validSavedLink.cookie,
            csrf: validSavedLink.csrf,
            device_id: validSavedLink.device_id,
            expires_at: validSavedLink.expires_at,
          });
        }
        this.hosts.set(item.id, {
          id: item.id,
          name: item.name || item.id,
          online: false,
          authenticated: Boolean(validSavedLink),
          connection_state: item.revoked ? "revoked" : validSavedLink ? "offline" : "unpaired",
          revoked: Boolean(item.revoked),
          ...(item.origin ? { origin: item.origin } : {}),
          routes: Array.isArray(item.routes) ? [...new Set(item.routes.map(String))] : [],
          last_seen: item.last_seen || new Date().toISOString(),
        });
      }
      if (typeof parsed.active_host_id === "string" && parsed.active_host_id) {
        const target = parsed.active_host_id;
        if (target === "local" || (this.hosts.has(target) && !this.hosts.get(target)?.revoked)) {
          this.activeHostId = target;
        }
      }
      if (Array.isArray(parsed.approval_receipts)) {
        for (const rec of parsed.approval_receipts.slice(-MAX_APPROVAL_RECEIPTS)) {
          if (
            rec &&
            typeof rec.approval_key === "string" &&
            typeof rec.host_id === "string" &&
            (rec.kind === "permission" || rec.kind === "team_review") &&
            typeof rec.target_id === "string" &&
            typeof rec.decision === "string" &&
            typeof rec.request_id === "string"
          ) {
            this.approvalReceipts.set(rec.approval_key, {
              approval_key: rec.approval_key,
              host_id: rec.host_id,
              kind: rec.kind,
              target_id: rec.target_id,
              decision: rec.decision,
              request_id: rec.request_id,
              at: typeof rec.at === "string" ? rec.at : new Date().toISOString(),
            });
          }
        }
      }
    } catch {
      /* corrupt hosts file never marks any remote host online */
    }
  }

  private save() {
    if (!this.file) return;
    const persisted: PersistedHost[] = [];
    for (const h of this.hosts.values()) {
      if (h.id === "local") continue;
      const link = !h.revoked ? this.links.get(h.id) : undefined;
      persisted.push({
        id: h.id,
        name: h.name,
        revoked: h.revoked,
        ...(h.origin ? { origin: h.origin } : {}),
        routes: h.routes,
        last_seen: h.last_seen,
        ...(link && link.expires_at > Date.now()
          ? {
              link: {
                origin: link.origin,
                paired_origin: link.paired_origin,
                cookie: link.cookie,
                csrf: link.csrf,
                ...(link.device_id ? { device_id: link.device_id } : {}),
                expires_at: link.expires_at,
              },
            }
          : {}),
      });
    }
    const receipts = [...this.approvalReceipts.values()].slice(-MAX_APPROVAL_RECEIPTS);
    const temp = this.file + "." + randomUUID() + ".tmp";
    try {
      writeFileSync(
        temp,
        JSON.stringify({
          version: 1,
          active_host_id: this.activeHostId,
          hosts: persisted,
          ...(receipts.length ? { approval_receipts: receipts } : {}),
        }),
        { flag: "wx", mode: 0o600, flush: true }
      );
      renameSync(temp, this.file);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  upsertHost(
    host: Omit<HostRecord, "revoked" | "last_seen" | "authenticated" | "connection_state"> & {
      revoked?: boolean;
      last_seen?: string;
      authenticated?: boolean;
      connection_state?: HostConnectionState;
    }
  ) {
    const existing = this.hosts.get(host.id);
    if (existing?.revoked && host.revoked !== false) {
      throw new AdeError(403, "该主机授权已被撤销，请重新配对后再连接。");
    }
    const isLocal = host.id === "local";
    const revoked = Boolean(host.revoked);
    const authenticated = isLocal ? true : (host.authenticated ?? (host.online === true));
    const online = !revoked && (isLocal ? true : Boolean(host.online && authenticated));
    const connection_state: HostConnectionState = revoked
      ? "revoked"
      : isLocal
        ? "local"
        : host.connection_state ?? (online ? "connected" : authenticated ? "offline" : "unpaired");

    const next: HostRecord = {
      id: host.id,
      name: host.name,
      online,
      authenticated,
      connection_state,
      revoked,
      ...(host.origin ? { origin: host.origin } : existing?.origin ? { origin: existing.origin } : {}),
      active_route: online ? host.active_route : undefined,
      routes: [...new Set(host.routes)],
      last_seen: host.last_seen ?? new Date().toISOString(),
      ...(host.last_heartbeat_at ? { last_heartbeat_at: host.last_heartbeat_at } : {}),
    };
    this.hosts.set(host.id, next);
    this.save();
    return structuredClone(next);
  }

  markConnected(hostId: string, activeRoute: string, origin?: string) {
    const host = this.hosts.get(hostId);
    if (!host || host.revoked) throw new AdeError(403, "该主机未授权或已被撤销。");
    const now = new Date().toISOString();
    host.authenticated = true;
    host.online = true;
    host.connection_state = "connected";
    host.active_route = activeRoute;
    if (origin) host.origin = origin;
    if (!host.routes.includes(activeRoute)) host.routes.push(activeRoute);
    host.last_seen = now;
    host.last_heartbeat_at = now;
    this.save();
    return structuredClone(host);
  }

  setOnline(hostId: string, online: boolean, activeRoute?: string) {
    const host = this.hosts.get(hostId);
    if (!host || host.revoked) return;
    if (online && hostId !== "local" && !host.authenticated) return;
    host.online = online;
    host.connection_state = hostId === "local" ? "local" : online ? "connected" : (host.authenticated ? "offline" : "unpaired");
    if (activeRoute !== undefined) host.active_route = online ? activeRoute : undefined;
    const now = new Date().toISOString();
    host.last_seen = now;
    if (online) host.last_heartbeat_at = now;
    this.save();
  }

  revokeHost(hostId: string) {
    const host = this.hosts.get(hostId);
    if (!host) return;
    host.revoked = true;
    host.online = false;
    host.authenticated = false;
    host.connection_state = "revoked";
    host.routes = [];
    delete host.active_route;
    this.links.delete(hostId);
    this.projects.delete(hostId);
    this.sessions.delete(hostId);
    this.permissions.delete(hostId);
    this.grants.delete(hostId);
    this.drafts.delete(hostId);
    if (this.activeHostId === hostId) this.activeHostId = "local";
    this.save();
  }

  async revokeRemote(hostId: string) {
    const link = this.links.get(hostId);
    this.revokeHost(hostId);
    if (link) {
      try {
        await fetch(link.origin + "/remote/logout", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: link.origin,
            cookie: link.cookie,
            "x-csrf-token": link.csrf,
          },
          body: "{}",
          redirect: "error",
          signal: AbortSignal.timeout(2500),
        });
      } catch {
        /* Host may already be offline; local revocation is already enforced */
      }
    }
  }

  /**
   * Perform a real authenticated pairing handshake against a remote ADE PhoneHost.
   * Only transitions host to online=true after the remote host verifies the pairing code
   * and issues an authenticated session cookie + CSRF token.
   */
  async connectHost(input: {
    id: string;
    name?: string;
    origin: string;
    code: string;
    clientName?: string;
    routes?: string[];
  }): Promise<{ host: HostRecord; projects: HostProject[]; sessions: HostSessionItem[] }> {
    const hostId = input.id.trim().slice(0, 64);
    if (!hostId || hostId === "local") throw new AdeError(400, "请指定有效的远端主机 ID。");
    const existing = this.hosts.get(hostId);
    if (existing?.revoked) {
      throw new AdeError(403, "该主机授权已被撤销，无法通过原有或备用线路恢复连接。");
    }
    const origin = validateHostOrigin(input.origin);
    const code = String(input.code ?? "").trim();
    if (!code) throw new AdeError(400, "请提供远端主机的配对码。");

    let pairRes: Response;
    try {
      pairRes = await fetch(origin + "/remote/pair", {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({ code, name: input.clientName || "ADE Multi-Host" }),
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      throw new AdeError(502, "无法连接到远端主机，请确认远端服务已启动且地址可达。");
    }
    if (!pairRes.ok) {
      throw new AdeError(pairRes.status === 401 || pairRes.status === 403 ? 403 : 502, "远端主机配对认证失败（HTTP " + pairRes.status + "）。");
    }
    const setCookie = pairRes.headers.get("set-cookie") || "";
    const cookie = setCookie.split(";")[0]?.trim() || "";
    const data = (await pairRes.json().catch(() => ({}))) as { csrf?: string; device?: { id?: string } };
    const validCookie =
      cookie.startsWith("ade_phone=") ||
      (origin.startsWith("https://") && cookie.startsWith("__Host-ade_phone="));
    if (!validCookie || typeof data.csrf !== "string" || !data.csrf) {
      throw new AdeError(502, "远端主机未返回有效的认证凭据。");
    }

    const routes = [...new Set([origin, ...(input.routes ?? [])])];
    this.links.set(hostId, {
      origin,
      paired_origin: origin,
      route: origin,
      cookie,
      csrf: data.csrf,
      device_id: data.device?.id,
      expires_at: Date.now() + 12 * 3_600_000,
    });
    this.upsertHost({
      id: hostId,
      name: (input.name?.trim() || existing?.name || hostId).slice(0, 80),
      online: true,
      authenticated: true,
      connection_state: "connected",
      origin,
      routes,
      active_route: origin,
      last_heartbeat_at: new Date().toISOString(),
    });
    await this.probeHost(hostId);
    return {
      host: this.getHost(hostId)!,
      projects: this.listProjects(hostId),
      sessions: this.listSessions({ host_id: hostId }),
    };
  }

  /**
   * Perform a real liveness probe + task/project/permission state sync against a paired remote host.
   * Supports automatic multi-route failover across saved routes.
   * Marks host offline cleanly on failure without disturbing any other host or discarding drafts.
   */
  async probeHost(hostId: string, extraRoutes?: readonly string[]): Promise<{ online: boolean; reconnected?: boolean; route?: string; host?: HostRecord }> {
    const host = this.hosts.get(hostId);
    if (!host || host.revoked) return { online: false };
    if (hostId === "local") return { online: true, route: "local", host: structuredClone(host) };
    const link = this.links.get(hostId);
    if (!link) {
      this.setOnline(hostId, false);
      return { online: false, host: this.getHost(hostId) };
    }
    const wasOffline = !host.online;
    const candidateRoutes: string[] = [];
    const pushRoute = (r?: string) => {
      if (!r) return;
      try {
        const cleanOrigin = validateHostOrigin(r);
        if (!candidateRoutes.includes(cleanOrigin)) candidateRoutes.push(cleanOrigin);
      } catch { /* skip invalid route */ }
    };
    pushRoute(link.origin);
    for (const r of host.routes) pushRoute(r);
    for (const r of extraRoutes ?? []) pushRoute(r);

    for (const routeOrigin of candidateRoutes) {
      // Never downgrade a Secure/__Host- cookie onto plaintext HTTP or leak a
      // paired cookie onto a completely different non-loopback host domain.
      if (link.cookie.startsWith("__Host-") && !routeOrigin.startsWith("https://")) continue;
      if (routeOrigin !== link.paired_origin) {
        const pairedHost = new URL(link.paired_origin).hostname;
        const routeHost = new URL(routeOrigin).hostname;
        if (pairedHost !== routeHost && !(isLoopbackHostname(pairedHost) && isLoopbackHostname(routeHost))) {
          continue;
        }
      }
      const prevOrigin = link.origin;
      const prevRoute = link.route;
      link.origin = routeOrigin;
      link.route = routeOrigin;
      try {
        const board = (await this.dispatchRemote(hostId, "overview", {}, true)) as {
          workspaces?: Array<{ id: string; name: string }>;
          sessions?: Array<{
            session_id: string;
            workspace_id?: string;
            project?: string;
            title: string;
            provider: string;
            status: string;
            team_phase?: string;
            revision: number;
            queued?: number;
            queue_paused?: boolean;
          }>;
          permissions?: Array<{ id?: string; owner_id: string; kind?: string; summary?: string; workspace_id?: string }>;
        };
        const approvals = new Set((board.permissions ?? []).map(p => p.owner_id));
        this.markConnected(hostId, routeOrigin, routeOrigin);
        this.syncHostState(hostId, {
          projects: (board.workspaces ?? []).map(w => ({ id: w.id, name: w.name })),
          sessions: (board.sessions ?? []).map(s => ({
            session_id: s.session_id,
            workspace_id: s.workspace_id,
            project: s.project || "",
            title: s.title,
            provider: s.provider,
            status: s.status,
            team_phase: s.team_phase,
            revision: s.revision,
            approval: approvals.has(s.session_id),
            queued: s.queued,
            queue_paused: s.queue_paused,
          })),
          permissions: (board.permissions ?? [])
            .filter(p => typeof p.id === "string" && p.id)
            .map(p => ({
              id: p.id!,
              owner_id: p.owner_id,
              kind: p.kind,
              summary: p.summary,
              workspace_id: p.workspace_id,
            })),
        });
        return { online: true, reconnected: wasOffline || routeOrigin !== prevOrigin, route: routeOrigin, host: this.getHost(hostId) };
      } catch (err) {
        link.origin = prevOrigin;
        link.route = prevRoute;
        // 401 on the host's primary origin means session expired/revoked; stop failing over immediately.
        // An alternate route returning 401 (e.g. a different session store) should not wipe the primary link.
        if (err instanceof AdeError && err.status === 401 && routeOrigin === host.origin) {
          this.setOnline(hostId, false);
          return { online: false, host: this.getHost(hostId) };
        }
      }
    }
    this.setOnline(hostId, false);
    return { online: false, host: this.getHost(hostId) };
  }

  async reconnectHost(hostId: string, extraRoutes?: readonly string[]) {
    const host = this.hosts.get(hostId);
    if (!host || host.revoked) throw new AdeError(403, "该主机未授权或已被撤销。");
    if (extraRoutes?.length) {
      for (const r of extraRoutes) {
        const cleanOrigin = validateHostOrigin(r);
        if (!host.routes.includes(cleanOrigin)) host.routes.push(cleanOrigin);
      }
      this.save();
    }
    return this.probeHost(hostId, extraRoutes);
  }

  getActiveHostId(): string {
    return this.activeHostId;
  }

  switchHost(hostId: string) {
    const target = String(hostId || "").trim();
    const host = this.hosts.get(target);
    if (!host || host.revoked) throw new AdeError(404, "目标主机不存在或授权已撤销。");
    this.activeHostId = target;
    this.save();
    const sessions = this.listSessions({ host_id: target });
    const permissions = this.listPermissions(target);
    const pendingReviews = sessions.filter(s => s.team_phase === "awaiting_review").length;
    return {
      active_host_id: target,
      host: structuredClone(host),
      workspaces: this.listProjects(target),
      sessions,
      permissions,
      pending_approvals: permissions.length + pendingReviews,
    };
  }

  /**
   * Cross-host idempotent approval & review dispatcher.
   * Guarantees zero duplicate approvals across disconnect/reconnect retries, host switches,
   * and concurrent mobile/desktop taps via host-scoped approval keys + deterministic request IDs.
   */
  async dispatchApproval(
    input: {
      host_id: string;
      kind: "permission" | "team_review";
      permission_id?: string;
      allow?: boolean;
      remember?: boolean;
      session_id?: string;
      node_id?: string;
      operation?: "approve_step" | "return_step" | "reassign_step";
      revision?: number;
      review_revision?: number;
      prompt?: string;
      provider?: string;
      model?: string;
    },
    localDispatch?: (method: string, body: Record<string, unknown>) => Promise<unknown>
  ): Promise<Record<string, unknown>> {
    const hostId = String(input.host_id || "local").trim();
    const host = this.hosts.get(hostId);
    if (!host || host.revoked) throw new AdeError(403, "该主机授权已被撤销或不存在。");
    if (input.kind !== "permission" && input.kind !== "team_review") {
      throw new AdeError(400, "无效的审批类型（仅支持 permission 或 team_review）。");
    }
    const approvalKey = buildApprovalDedupKey({
      host_id: hostId,
      kind: input.kind,
      permission_id: input.permission_id,
      session_id: input.session_id,
      node_id: input.node_id,
      review_revision: input.review_revision,
      revision: input.revision,
    });
    const existing = this.approvalReceipts.get(approvalKey);
    if (existing) {
      return {
        ok: true,
        duplicate: true,
        deduped: true,
        host_id: hostId,
        approval_key: approvalKey,
        previous_decision: existing.decision,
        request_id: existing.request_id,
        message: "该审批已在跨主机台账中去重，未重复提交。",
      };
    }
    const inFlight = this.inFlightApprovals.get(approvalKey);
    if (inFlight) {
      const res = await inFlight;
      return { ...res, duplicate: true, deduped: true };
    }

    const decision = input.kind === "permission"
      ? (input.allow ? "allow" : "deny")
      : String(input.operation || "approve_step");
    const requestId = createHash("sha256").update(`${approvalKey}:${decision}`).digest("hex").slice(0, 32);
    const targetId = input.kind === "permission" ? String(input.permission_id) : `${input.session_id}:${input.node_id}`;

    const runCall = async (): Promise<Record<string, unknown>> => {
      const invoke = async (method: string, body: Record<string, unknown>) => {
        if (hostId === "local") {
          if (!localDispatch) throw new AdeError(500, "本机调度器不可用。");
          return localDispatch(method, body);
        }
        return this.dispatchRemote(hostId, method, body);
      };

      let result: unknown;
      let alreadySettled = false;
      if (input.kind === "permission") {
        try {
          result = await invoke("permission.respond", {
            id: input.permission_id,
            allow: Boolean(input.allow),
            ...(input.remember !== undefined ? { remember: Boolean(input.remember) } : {}),
          });
        } catch (err) {
          // If the permission disappeared on host (e.g. settled before a mid-flight disconnect), reconcile!
          if (err instanceof AdeError && (err.status === 404 || err.status === 409)) {
            const probe = hostId === "local"
              ? { online: true }
              : await this.probeHost(hostId);
            if (probe.online) {
              const stillPending = this.listPermissions(hostId).some(p => p.id === input.permission_id);
              if (!stillPending) {
                alreadySettled = true;
              } else {
                throw err;
              }
            } else {
              throw err;
            }
          } else {
            throw err;
          }
        }
      } else {
        const op = input.operation || "approve_step";
        if (!["approve_step", "return_step", "reassign_step"].includes(op)) {
          throw new AdeError(400, "无效的协作审核操作。");
        }
        result = await invoke("session.command", {
          id: input.session_id,
          action: "team",
          operation: op,
          node_id: input.node_id,
          revision: Number(input.revision ?? 0),
          request_id: requestId,
          ...(typeof input.prompt === "string" && input.prompt.trim() ? { prompt: input.prompt.trim() } : {}),
          ...(typeof input.provider === "string" && input.provider ? { provider: input.provider } : {}),
          ...(typeof input.model === "string" && input.model ? { model: input.model } : {}),
        });
      }

      const receipt: ApprovalDedupReceipt = {
        approval_key: approvalKey,
        host_id: hostId,
        kind: input.kind,
        target_id: targetId,
        decision,
        request_id: requestId,
        at: new Date().toISOString(),
      };
      this.approvalReceipts.set(approvalKey, receipt);
      while (this.approvalReceipts.size > MAX_APPROVAL_RECEIPTS) {
        const oldest = this.approvalReceipts.keys().next().value;
        if (oldest) this.approvalReceipts.delete(oldest);
      }
      if (input.kind === "permission") {
        const list = this.permissions.get(hostId);
        if (list) this.permissions.set(hostId, list.filter(p => p.id !== input.permission_id));
      }
      this.save();
      return {
        ok: true,
        duplicate: alreadySettled,
        deduped: alreadySettled,
        already_settled: alreadySettled,
        host_id: hostId,
        approval_key: approvalKey,
        decision,
        request_id: requestId,
        ...(result !== undefined ? { result } : {}),
      };
    };

    const promise = runCall();
    this.inFlightApprovals.set(approvalKey, promise);
    try {
      return await promise;
    } finally {
      if (this.inFlightApprovals.get(approvalKey) === promise) {
        this.inFlightApprovals.delete(approvalKey);
      }
    }
  }

  listApprovalReceipts(hostId?: string): ApprovalDedupReceipt[] {
    const out: ApprovalDedupReceipt[] = [];
    for (const r of this.approvalReceipts.values()) {
      if (hostId && r.host_id !== hostId) continue;
      out.push(structuredClone(r));
    }
    return out;
  }

  /**
   * Dispatch an authenticated RPC call to a paired remote host.
   * Rejects unpaired, offline, or revoked hosts cleanly.
   */
  async dispatchRemote(
    hostId: string,
    method: string,
    body: Record<string, unknown> = {},
    allowWhileProbing = false
  ): Promise<unknown> {
    const host = this.hosts.get(hostId);
    if (!host || host.revoked) throw new AdeError(403, "该主机授权已被撤销或不存在。");
    const link = this.links.get(hostId);
    if (!link || !host.authenticated) throw new AdeError(403, "该主机尚未完成配对认证。");
    if (!allowWhileProbing && !host.online) throw new AdeError(503, "该远端主机当前离线，无法执行操作。");
    if (!REMOTE_RPC_ALLOWED.has(method)) throw new AdeError(403, "远端主机不支持跨主机执行该操作。");
    if (link.cookie.startsWith("__Host-") && !link.origin.startsWith("https://")) {
      throw new AdeError(403, "禁止通过非 HTTPS 线路发送加密认证 Cookie。");
    }

    let res: Response;
    try {
      res = await fetch(link.origin + "/rpc", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: link.origin,
          cookie: link.cookie,
          "x-csrf-token": link.csrf,
        },
        body: JSON.stringify({ method, body }),
        redirect: "error",
        // An opted-in linked worktree can install locked dependencies (5 min)
        // and wait up to 2 min for service readiness before acknowledging.
        signal: AbortSignal.timeout(method==="session.create" && (body.branch_task as {environment?:string})?.environment
          ? 450000 : 8000),
      });
    } catch {
      if (link!==this.links.get(hostId)) throw new AdeError(409,"主机配对已变化，请刷新。");
      this.setOnline(hostId, false);
      throw new AdeError(503, "远端主机连接中断，已标记为离线。");
    }
    if (link!==this.links.get(hostId)) {
      await res.body?.cancel().catch(()=>{});
      throw new AdeError(409,"主机配对已变化，请刷新。");
    }
    if (res.status === 401 || res.status === 403) {
      if (res.status === 401 && (!allowWhileProbing || link.origin === host.origin)) {
        this.links.delete(hostId);
        host.authenticated = false;
        host.connection_state = "unpaired";
        this.setOnline(hostId, false);
      }
      const errData = (await res.json().catch(() => ({}))) as { error?: string };
      throw new AdeError(res.status, errData.error || "远端主机拒绝了请求。");
    }
    if (!res.ok) {
      const errData = (await res.json().catch(() => ({}))) as { error?: string };
      throw new AdeError(res.status, errData.error || "远端主机返回错误 HTTP " + res.status);
    }
    return res.json();
  }

  pairingIdentity(hostId:string) {
    if (hostId==="local") return "local";
    const host=this.hosts.get(hostId), link=this.links.get(hostId);
    if (!host?.authenticated || host.revoked || !link || link.expires_at<=Date.now())
      throw new AdeError(403,"请先重新连接已配对的执行主机。");
    if (!host.online) throw new AdeError(503,"该远端主机当前离线，无法执行操作。");
    return createHash("sha256").update(JSON.stringify([hostId,link.paired_origin,link.device_id,link.cookie])).digest("hex");
  }

  getHost(hostId: string): HostRecord | undefined {
    const host = this.hosts.get(hostId);
    return host ? structuredClone(host) : undefined;
  }

  canAccess(hostId: string, route?: string): boolean {
    const host = this.hosts.get(hostId);
    if (!host || host.revoked || !host.online || !host.authenticated) return false;
    if (route && !host.routes.includes(route)) return false;
    return true;
  }

  syncHostState(hostId: string, state: {
    projects: Array<{ id: string; name: string }>;
    sessions: Array<Omit<HostSessionItem, "host_id" | "host_name">>;
    permissions?: Array<Omit<HostPermissionItem, "host_id" | "host_name">>;
    grants?: Array<{ workspace_id: string; level: HostGrant["level"]; remembered: boolean }>;
  }) {
    const host = this.hosts.get(hostId);
    if (!host || host.revoked) throw new AdeError(403, "该主机未授权或已被撤销。");
    this.projects.set(hostId, state.projects.map(p => ({
      host_id: hostId,
      host_name: host.name,
      workspace_id: p.id,
      name: p.name,
      display_name: host.name + " · " + p.name,
    })));
    this.sessions.set(hostId, state.sessions.map(s => ({
      ...s,
      host_id: hostId,
      host_name: host.name,
    })));
    if (state.permissions) {
      this.permissions.set(hostId, state.permissions.map(p => ({
        ...p,
        host_id: hostId,
        host_name: host.name,
      })));
    }
    if (state.grants) {
      const map = new Map<string, HostGrant>();
      for (const g of state.grants) map.set(g.workspace_id, { host_id: hostId, ...g });
      this.grants.set(hostId, map);
    }
  }

  listPermissions(hostId?: string): HostPermissionItem[] {
    if (hostId) {
      const host = this.hosts.get(hostId);
      if (!host || host.revoked) return [];
      return structuredClone(this.permissions.get(hostId) ?? []);
    }
    const out: HostPermissionItem[] = [];
    for (const [id, list] of this.permissions) {
      const host = this.hosts.get(id);
      if (!host || host.revoked) continue;
      out.push(...list);
    }
    return structuredClone(out);
  }

  setDraft(hostId: string, sessionId: string, text: string) {
    const host = this.hosts.get(hostId);
    if (!host || host.revoked) throw new AdeError(403, "该主机未授权或已被撤销。");
    const map = this.drafts.get(hostId) ?? new Map<string, string>();
    if (!text) map.delete(sessionId);
    else if (text.length > taskLimit) throw new AdeError(400, "远端草稿超过 24,000 字，未保存。");
    else map.set(sessionId, text);
    this.drafts.set(hostId, map);
  }

  getDraft(hostId: string, sessionId: string): string {
    const host = this.hosts.get(hostId);
    if (!host || host.revoked) return "";
    return this.drafts.get(hostId)?.get(sessionId) ?? "";
  }

  getGrant(hostId: string, workspaceId: string): HostGrant | undefined {
    const host = this.hosts.get(hostId);
    if (!host || host.revoked) return undefined;
    return this.grants.get(hostId)?.get(workspaceId);
  }

  listHosts(): HostRecord[] {
    return [...this.hosts.values()].filter(h => !h.revoked).map(h => structuredClone(h));
  }

  listProjects(hostId?: string): HostProject[] {
    if (hostId) {
      const host = this.hosts.get(hostId);
      if (!host || host.revoked) return [];
      return structuredClone(this.projects.get(hostId) ?? []);
    }
    const out: HostProject[] = [];
    for (const [id, list] of this.projects) {
      const host = this.hosts.get(id);
      if (!host || host.revoked) continue;
      out.push(...list);
    }
    return structuredClone(out);
  }

  listSessions(filter?: { host_id?: string; workspace_id?: string; onlineOnly?: boolean }): HostSessionItem[] {
    const out: HostSessionItem[] = [];
    for (const [id, list] of this.sessions) {
      const host = this.hosts.get(id);
      if (!host || host.revoked) continue;
      if (filter?.host_id && id !== filter.host_id) continue;
      if (filter?.onlineOnly && !host.online) continue;
      for (const item of list) {
        if (filter?.workspace_id && item.workspace_id !== filter.workspace_id) continue;
        out.push(item);
      }
    }
    return structuredClone(out);
  }
}
