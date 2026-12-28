// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import type { SessionUpdate } from "../agents/index.js";
import { visibleUpdate } from "../agents/visible-tools.js";

type Data = Record<string, unknown>;
type Options = {
  assets: string;
  dispatch: (method: string, body: Data, deviceId: string) => Promise<unknown>;
  port?: number;
  host?: string;
  methods?: ReadonlySet<string>;
  allowSameHostOrigin?: boolean;
  healthInfo?: () => Record<string, unknown>;
  onWebhook?: (pathname: string, req: IncomingMessage, res: ServerResponse) => Promise<boolean>;
};
type Session = {
  device: { id: string; name: string };
  csrf: string;
  expires: number;
  window: number;
  requests: number;
  uploads: number;
};
export const phoneMethods = new Set([
  "overview",
  "workbench.check",
  "models.list",
  "harness.options",
  "harness.forgetFull",
  "composer.list",
  "attachment.upload",
  "attachment.remove",
  "attachment.preview",
  "usage.summary",
  "usage.quota",
  "account.list",
  "account.save",
  "account.probe",
  "permission.respond",
  "permission.diagnose",
  "workspace.pin",
  "workspace.reorder",
  "workspace.node.list",
  "workspace.node.retain",
  "workspace.node.release",
  "trigger.list",
  "trigger.create",
  "trigger.toggle",
  "trigger.delete",
  "trigger.fire",
  "host.list",
  "host.register",
  "host.connect",
  "host.probe",
  "host.switch",
  "host.reconnect",
  "host.approve",
  "host.dispatch",
  "host.draft",
  "host.revoke",
  "agent.defaults.get",
  "agent.defaults.set",
  "playbook.list",
  "playbook.bundle", "playbook.preview", "playbook.install",
  "playbook.save",
  "playbook.from_team",
  "playbook.delete",
  "update.check",
  "mcp.list",
  "mcp.register",
  "mcp.grant",
  "mcp.remove",
  "hook.list",
  "hook.save",
  "hook.toggle",
  "hook.delete",
  "hook.test",
  "adapter.list",
  "adapter.save",
  "adapter.toggle",
  "adapter.delete",
  "adapter.test",
  "adapter.probe",
  "adapter.registry.sync",
  "plugin.list",
  "plugin.catalog",
  "plugin.install_catalog",
  "plugin.toggle",
  "plugin.uninstall",
  "session.get",
  "session.status",
  "session.changes",
  "session.cooperation",
  "session.receipt",
  "session.handoff_summary",
  "session.search",
  "artifact.preview",
  "artifact.download",
  "artifact.list",
  "node.changes",
  "session.create",
  "session.command",
  "workflow.get",
  "workflow.create",
  "workflow.command",
]);
const assets = new Map([
  ["/", "text/html"],
  ["/build-info.js", "text/javascript"],
  ["/limits.js", "text/javascript"],
  ["/chat-drafts.js", "text/javascript"],
  ["/style.css", "text/css"],
  ["/composer.js", "text/javascript"],
  ["/composer.css", "text/css"],
  ["/agent-sheet.js", "text/javascript"],
  ["/agent-sheet.css", "text/css"],
  ["/team.js", "text/javascript"],
  ["/team-state.js", "text/javascript"],
  ["/team-recommend.js", "text/javascript"],
  ["/team.css", "text/css"],
  ["/rail-menu.js", "text/javascript"],
  ["/rail-menu.css", "text/css"],
  ["/sheets.js", "text/javascript"],
  ["/sheets.css", "text/css"],
  ["/review.js", "text/javascript"],
  ["/review.css", "text/css"],
  ["/workbench-checks.js", "text/javascript"],
  ["/workbench.js", "text/javascript"],
  ["/first-task.js", "text/javascript"],
  ["/github-review.js", "text/javascript"],
  ["/terminal-layout.js", "text/javascript"],
  ["/code-editor.js", "text/javascript"],
  ["/project-pages.js", "text/javascript"],
  ["/vendor/editor.js", "text/javascript"],
  ["/vendor/editor-language.js", "text/javascript"],
  ["/host-cooperation.js", "text/javascript"],
  ["/tournament-visual.js", "text/javascript"],
  ["/web-push.js", "text/javascript"],
  ["/workbench.css", "text/css"],
  ["/settings.js", "text/javascript"],
  ["/preferences.js", "text/javascript"],
  ["/settings.css", "text/css"],
  ["/theme.css", "text/css"],
  ["/pairing.css", "text/css"],
  ["/chat.css", "text/css"],
  ["/desk.css", "text/css"],
  ["/desk.js", "text/javascript"],
  ["/delivery.js", "text/javascript"],
  ["/delivery.css", "text/css"],
  ["/live-preview.js", "text/javascript"],
  ["/live-preview.css", "text/css"],
  ["/git-desk.css", "text/css"],
  ["/git-desk.js", "text/javascript"],
  ["/attention.css", "text/css"],
  ["/attention.js", "text/javascript"],
  ["/surfaces.js", "text/javascript"],
  ["/surfaces.css", "text/css"],
  ["/dag-tools.js", "text/javascript"],
  ["/dag-tools.css", "text/css"],
  ["/conflicts.js", "text/javascript"],
  ["/terminal.js", "text/javascript"],
  ["/terminal.css", "text/css"],
  ["/vendor/xterm.js", "text/javascript"],
  ["/vendor/xterm.css", "text/css"],
  ["/vendor/addon-fit.js", "text/javascript"],
  ["/rich.css", "text/css"],
  ["/tool-view.css", "text/css"],
  ["/timeline.js", "text/javascript"],
  ["/timeline.css", "text/css"],
  ["/preview.css", "text/css"],
  ["/rich.js", "text/javascript"],
  ["/tool-view.js", "text/javascript"],
  ["/preview.js", "text/javascript"],
  ["/vendor/marked.js", "text/javascript"],
  ["/vendor/pdf.js", "text/javascript"],
  ["/vendor/pdf.worker.js", "text/javascript"],
  ["/logo.svg", "image/svg+xml"],
  ["/apple-touch-icon.png", "image/png"],
  ["/icon-192.png", "image/png"],
  ["/icon-512.png", "image/png"],
  ["/manifest.webmanifest", "application/manifest+json"],
  ["/sw.js", "text/javascript"],
  ["/app.js", "text/javascript"],
  ["/plan.js", "text/javascript"],
  ["/client.js", "text/javascript"],
  ["/browser-vault.js", "text/javascript"],
  ["/remote.js", "text/javascript"],
  ["/mobile-continuity.js", "text/javascript"],
  ["/send-receipts.js", "text/javascript"],
  ["/mobile-monitor.js", "text/javascript"],
  ["/ecosystem.js", "text/javascript"],
  ["/ops-panels.js", "text/javascript"],
  ["/phone-panel.js", "text/javascript"],
  ["/team-modals.js", "text/javascript"],
  ["/history.js", "text/javascript"],
  ["/emqx.js", "text/javascript"],
  ["/emqx-frames.js", "text/javascript"],
  ["/vendor/mqtt.js", "text/javascript"],
  ["/protocol.js", "text/javascript"],
  ["/views.js", "text/javascript"],
  ["/usage.js", "text/javascript"],
  ["/icons.js", "text/javascript"],
]);
export const webAssetPaths = Object.freeze([...assets.keys()]);
const secret = () => randomBytes(32).toString("base64url");
const isObject = (v: unknown): v is Data => !!v && typeof v === "object" && !Array.isArray(v);

class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

function matches(value: unknown, expected: string) {
  if (typeof value !== "string") return false;
  const bytes = Buffer.from(value);
  return bytes.length === expected.length && timingSafeEqual(bytes, Buffer.from(expected));
}

function json(res: ServerResponse, status: number, data: unknown) {
  const content = JSON.stringify(data ?? null);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(content);
}

async function readBody(req: IncomingMessage): Promise<Data> {
  const maxBytes = req.url === "/rpc" ? 512 * 1024 : 128 * 1024;
  if (req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json")
    throw new RequestError(415, "请发送 JSON 请求。");
  if (Number(req.headers["content-length"]) > maxBytes) throw new RequestError(413, "请求过大。");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) throw new RequestError(413, "请求过大。");
    chunks.push(chunk);
  }
  try {
    const data: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (isObject(data)) return data;
  } catch {
    /* Invalid JSON. */
  }
  throw new RequestError(400, "请求格式不正确。");
}

export class PhoneHost {
  private server?: Server;
  private origin?: URL;
  private pairing?: { code: string; expires: number; attempts: number };
  private sessions = new Map<string, Session>();
  private streams = new Map<ServerResponse, Session>();
  private priorReplies = new Map<string, Extract<SessionUpdate, { entry: unknown }>>();
  private heartbeat?: ReturnType<typeof setInterval>;
  private pending = Promise.resolve();

  constructor(private options: Options) {}
  private drop(key: string) {
    const device = this.sessions.get(key);
    this.sessions.delete(key);
    if (device)
      for (const [res, session] of this.streams)
        if (device === session) {
          this.streams.delete(res);
          res.end();
        }
    this.clearIdleHeartbeat();
  }

  private clearIdleHeartbeat() {
    if (!this.streams.size) this.priorReplies.clear();
    if (!this.streams.size && this.heartbeat) {
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
    }
  }

  private openEvents(res: ServerResponse, session: Session) {
    if (Array.from(this.streams.values()).filter((s) => s === session).length >= 3)
      throw new RequestError(429, "该设备的实时连接已达上限。");
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      "X-Accel-Buffering": "no",
    });
    this.priorReplies.clear();
    this.streams.set(res, session);
    res.once("close", () => {
      this.streams.delete(res);
      this.clearIdleHeartbeat();
    });
    res.write("retry: 4000\n: connected\n\n");
    if (!this.heartbeat)
      this.heartbeat = setInterval(() => {
        this.expire();
        for (const stream of this.streams.keys()) if (!stream.writableNeedDrain) stream.write(": alive\n\n");
      }, 15000);
  }

  publish(event: SessionUpdate) {
    if (!this.streams.size) return;
    this.expire();
    if (!this.streams.size) return;
    // Send only the new suffix for long replies, after redaction. If any peer
    // misses a frame, the next update carries a complete entry for recovery.
    let wire: SessionUpdate | (SessionUpdate & { offset: number }) = visibleUpdate(event);
    if ("entry" in event && (event.entry.kind === "assistant" || event.entry.review)) {
      const prev = this.priorReplies.get(event.id);
      if (
        prev &&
        prev.revision === event.revision &&
        prev.entry.sequence === event.entry.sequence &&
        prev.entry.text.length >= 256 &&
        event.entry.text.startsWith(prev.entry.text)
      ) {
        const offset = prev.entry.text.length;
        wire = { ...event, offset, entry: { ...event.entry, text: event.entry.text.slice(offset) } };
      }
      this.priorReplies.set(event.id, event);
    } else if ("done" in event) this.priorReplies.delete(event.id);
    const payload = "data: " + JSON.stringify(wire) + "\n\n";
    for (const res of this.streams.keys()) {
      if (res.writableEnded || res.destroyed) continue;
      if (!res.writableNeedDrain || "done" in event || "permissionsChanged" in event) res.write(payload);
      else this.priorReplies.delete(event.id);
    }
  }

  status() {
    this.expire();
    return {
      enabled: !!this.server?.listening,
      url: this.origin?.href ?? "",
      origin: this.origin?.origin ?? "",
      devices: Array.from(this.sessions.values(), ({ device }) => ({ ...device })),
    };
  }

  private serialize<T>(action: () => Promise<T>) {
    const result = this.pending.then(action);
    this.pending = result.then(
      () => {},
      () => {}
    );
    return result;
  }

  start(origin: string) {
    return this.serialize(async () => {
      const value = origin.trim();
      if (value && (!/^https:\/\/[^/?#@\\\s]+\/?$/i.test(value) || !URL.canParse(value)))
        throw new RequestError(400, "请填写不带路径的 HTTPS 地址，或留空使用本机地址。");
      const remote = value ? new URL(value) : undefined;
      if (this.server && (remote ? this.origin?.origin === remote.origin : this.origin?.protocol === "http:"))
        return this.status();
      await this.close();
      const server = createServer({ headersTimeout: 10_000, requestTimeout: 30_000 }, (req, res) => {
        void this.handle(req, res).catch((error) => {
          if (res.destroyed || res.headersSent) return;
          if (!req.complete) res.setHeader("Connection", "close");
          // Core marks validation errors and revision conflicts with a 4xx status.
          const status = error instanceof Error && "status" in error ? error.status : undefined;
          if (typeof status === "number" && Number.isInteger(status) && status >= 400 && status < 500)
            json(res, status, { message: error.message });
          else json(res, 500, { message: "电脑端无法完成操作，请在电脑上查看详情。" });
        });
      });
      server.maxConnections = 64;
      const bindHost = this.options.host ?? "127.0.0.1";
      server.listen(this.options.port ?? 6385, bindHost);
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("无法获取本机端口。");
      const urlHost = bindHost === "0.0.0.0" || bindHost === "::" ? "127.0.0.1" : bindHost;
      this.origin = remote ?? new URL(`http://${urlHost.includes(":") ? `[${urlHost}]` : urlHost}:${address.port}`);
      this.server = server;
      return this.status();
    });
  }

  stop() {
    return this.serialize(() => this.close());
  }

  private async close() {
    const server = this.server;
    this.server = this.origin = this.pairing = undefined;
    this.sessions.clear();
    for (const res of this.streams.keys()) res.end();
    this.streams.clear();
    this.priorReplies.clear();
    this.clearIdleHeartbeat();
    if (server)
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
  }

  issue() {
    if (!this.server?.listening) throw new RequestError(409, "请先开启手机访问。");
    const code = randomInt(100_000_000).toString().padStart(8, "0");
    const expires = Date.now() + 5 * 60_000;
    this.pairing = { code, expires, attempts: 0 };
    return { code, expires_at: new Date(expires).toISOString() };
  }

  revoke(id: string) {
    for (const [token, session] of this.sessions) if (session.device.id === id) this.drop(token);
  }

  private expire() {
    const now = Date.now();
    for (const [token, session] of this.sessions) if (session.expires <= now) this.drop(token);
    if (this.pairing && this.pairing.expires <= now) this.pairing = undefined;
  }

  private pair(input: Data, token: string) {
    const pairing = this.pairing;
    if (!pairing) throw new RequestError(401, "请在电脑上生成新的配对码。");
    if (pairing.attempts >= 5) throw new RequestError(429, "尝试次数过多，请在电脑上重新生成配对码。");
    if (!matches(input.code, pairing.code)) {
      pairing.attempts++;
      throw new RequestError(401, "配对码不正确。");
    }
    this.pairing = undefined;
    this.drop(token);
    const name = (typeof input.name === "string" && input.name.trim().slice(0, 64)) || "手机";
    const device = { id: randomUUID(), name };
    const csrf = secret(),
      key = secret();
    this.sessions.set(key, {
      device,
      csrf,
      expires: Date.now() + 12 * 3_600_000,
      window: Date.now(),
      requests: 0,
      uploads: 0,
    });
    return { key, device, csrf };
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data:; manifest-src 'self'; worker-src 'self'; base-uri 'none'; frame-src 'self'; frame-ancestors 'none'; form-action 'self'"
    );
    const origin = this.origin;
    const { headers, method, url = "" } = req;
    const reqHost = typeof headers.host === "string" && /^[A-Za-z0-9._:\-[\]]{1,255}$/.test(headers.host) ? headers.host : "";
    const bindHost = this.options.host ?? "127.0.0.1";
    const loopbackBound = bindHost === "127.0.0.1" || bindHost === "::1" || bindHost === "localhost";
    const sameHostAllowed = () => {
      if (!origin || !reqHost || !this.options.allowSameHostOrigin || origin.hostname.endsWith(".invalid")) return false;
      if (origin.protocol === "http:" && loopbackBound) {
        return (
          reqHost === `127.0.0.1:${origin.port}` ||
          reqHost === `localhost:${origin.port}` ||
          reqHost === `[::1]:${origin.port}`
        );
      }
      return origin.port ? reqHost.endsWith(`:${origin.port}`) : false;
    };
    const hostMatches = Boolean(origin && reqHost && (reqHost === origin.host || sameHostAllowed()));
    const expectedOrigin = origin && (sameHostAllowed() ? `${origin.protocol}//${reqHost}` : origin.origin);
    const path = url.split("?")[0];
    if (method === "GET" && path === "/healthz" && origin && hostMatches) {
      if (headers["sec-fetch-site"] === "cross-site" || (headers.origin !== undefined && headers.origin !== expectedOrigin))
        throw new RequestError(403, "请求来源不被允许。");
      return json(res, 200, { ok: true, ...(this.options.healthInfo?.() ?? {}) });
    }
    if ((method === "POST" || method === "GET") && path.startsWith("/webhook/") && this.options.onWebhook && origin && hostMatches) {
      if (headers["sec-fetch-site"] === "cross-site" || headers.origin !== undefined)
        throw new RequestError(403, "Webhook 入口拒绝来自浏览器的跨域请求。");
      if (method === "POST") {
        const ct = headers["content-type"]?.split(";")[0].trim().toLowerCase() ?? "";
        if (ct !== "application/json" && ct !== "application/xml" && ct !== "text/xml")
          throw new RequestError(415, "Webhook 请求必须使用 application/json 或 XML Content-Type。");
      }
      const handled = await this.options.onWebhook(path, req, res);
      if (handled) return;
      throw new RequestError(404, "未找到对应的入站 Webhook 入口。");
    }
    // Trust only the configured Host. Never infer an origin from forwarding headers.
    if (
      !origin ||
      !hostMatches ||
      headers["sec-fetch-site"] === "cross-site" ||
      ((method === "POST" || headers.origin !== undefined) && headers.origin !== expectedOrigin)
    )
      throw new RequestError(403, "请求来源不被允许。");
    const mime = assets.get(path);
    if (method === "GET" && mime) {
      let file = await readFile(join(this.options.assets, path === "/" ? "index.html" : path.slice(1)));
      if (path === "/") {
        const html = file.toString("utf8");
        if (html.includes("connect-src 'self'")) {
          file = Buffer.from(html.replace("connect-src 'self'", "connect-src 'self' ws: wss:"), "utf8");
        }
      }
      const isBinary = mime.startsWith("image/") && !mime.includes("svg");
      res.writeHead(200, { "Content-Type": isBinary ? mime : mime + "; charset=utf-8" });
      return res.end(file);
    }
    if (
      !(method === "GET" && ["/remote/session", "/remote/events"].includes(url)) &&
      !(method === "POST" && ["/remote/pair", "/remote/logout", "/rpc"].includes(url))
    )
      throw new RequestError(404, "此入口不提供该操作。");
    const input = method === "POST" ? await readBody(req) : {};
    if (res.destroyed || origin !== this.origin) return;
    this.expire();
    const secure = origin.protocol === "https:";
    const cookie = secure ? "__Host-ade_phone=" : "ade_phone=";
    const flags = "; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200" + (secure ? "; Secure" : "");
    const token =
      headers.cookie
        ?.split(";")
        .map((c) => c.trim())
        .find((c) => c.startsWith(cookie))
        ?.slice(cookie.length) ?? "";
    if (url === "/remote/pair") {
      const { key, device, csrf } = this.pair(input, token);
      res.setHeader("Set-Cookie", cookie + key + flags);
      return json(res, 200, { device, csrf });
    }
    const session = this.sessions.get(token);
    if (!session) throw new RequestError(401, "请先与电脑配对。");
    const { csrf, device } = session;
    if (url === "/remote/events") return this.openEvents(res, session);
    if (method === "GET") return json(res, 200, { device, csrf });
    if (!matches(headers["x-csrf-token"], csrf)) throw new RequestError(403, "请刷新页面后重试。");
    if (url === "/remote/logout") {
      this.drop(token);
      res.setHeader("Set-Cookie", cookie + flags + "; Max-Age=0");
      return json(res, 200, { ok: true });
    }
    if (Date.now() - session.window >= 60_000) {
      session.window = Date.now();
      session.requests = 0;
      session.uploads = 0;
    }
    const { method: action, body = {} } = input;
    const highRate = action === "attachment.upload" || action === "artifact.download" || action === "project.download";
    if ((highRate ? ++session.uploads > 1800 : ++session.requests > 240))
      throw new RequestError(429, "操作过于频繁，请稍后重试。");
    const allowedMethods = this.options.methods ?? phoneMethods;
    if (typeof action !== "string" || !allowedMethods.has(action))
      throw new RequestError(403, "手机端不支持此操作。");
    if (!isObject(body)) throw new RequestError(400, "参数格式不正确。");
    const result = await this.options.dispatch(action, body, device.id);
    if (this.sessions.get(token) !== session || session.expires <= Date.now())
      throw new RequestError(401, "配对已失效。");
    return json(res, 200, result);
  }
}
