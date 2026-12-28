// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import * as tls from "node:tls";
import { HttpsProxyAgent } from "https-proxy-agent";
import { WebSocket, WebSocketServer } from "ws";

const appOrigin = "http://127.0.0.1";
const STATIC_E2EE_ORIGINS = new Set([
  appOrigin,
  "capacitor://localhost",
  "ionic://localhost",
  "http://127.0.0.1:6385",
  "http://localhost:6385",
  "http://[::1]:6385",
]);

export function isAllowedE2eeOrigin(origin: unknown, extraOrigins?: readonly string[]): boolean {
  if (typeof origin !== "string" || !origin || origin === "null" || origin.length > 256) return false;
  if (STATIC_E2EE_ORIGINS.has(origin)) return true;
  if (extraOrigins?.includes(origin)) return true;
  if (!URL.canParse(origin)) return false;
  const parsed = new URL(origin);
  if (parsed.origin !== origin || parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  if (!host || host === "invalid" || host.endsWith(".invalid")) return false;
  return parsed.protocol === "https:";
}
const path = "/ade/connect";
const controlPath = "/ade/host";
const channelPath = "/ade/channel/";
const hostedRoute = /^\/ade\/([a-f0-9]{64})\/(host|connect|channel\/([A-Za-z0-9_-]{32}))$/;
const limit = 24;
const requestLimit = 768 * 1024;
const responseLimit = 32 * 1024 * 1024;
const handshake = 8000;
const options = { perMessageDeflate: false, handshakeTimeout: handshake, followRedirects: false };

const HTTP_STATUS_TEXT: Record<number, string> = {
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  409: "Conflict",
  429: "Too Many Requests",
  503: "Service Unavailable",
};

function rejectUpgrade(socket: import("node:stream").Duplex, status: number) {
  const reason = HTTP_STATUS_TEXT[status] ?? "Forbidden";
  try {
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {
    /* ignore */
  }
  socket.destroy();
}

export type MultiTenantRelayOptions = {
  host?: string;
  publicRegistration?: boolean;
  allowedHosts?: readonly string[];
  allowedOrigins?: readonly string[];
  rateLimitPerMinute?: number;
  maxHosts?: number;
  maxPhonesPerHost?: number;
  maxConnections?: number;
  trustProxy?: boolean;
};

export function validRelayToken(token: unknown): token is string {
  return typeof token === "string" && /^[a-zA-Z0-9_-]{32,256}$/.test(token);
}

export function relayIdentity(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function monitor(ws: WebSocket) {
  ws.on("error", () => ws.terminate());
  let alive = true;
  ws.on("pong", () => (alive = true));
  const timer = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN || !alive) return ws.terminate();
    alive = false;
    ws.ping();
  }, 18000);
  ws.once("close", () => clearInterval(timer));
  return ws;
}

// Relay opaque frames and the expiration close code. Never decode application
// data or store it while a destination is disconnected.
function bridge(a: WebSocket, b: WebSocket) {
  function pipe(source: WebSocket, dest: WebSocket) {
    source.on("message", (data, binary) => {
      if (dest.readyState !== WebSocket.OPEN || dest.bufferedAmount > 8 * 1024 * 1024) {
        source.terminate();
        return;
      }
      dest.send(data, { binary });
    });
    source.once("close", (code) => {
      if (dest.readyState === WebSocket.OPEN) dest.close(code === 4003 ? 4003 : 1000);
    });
  }
  pipe(a, b);
  pipe(b, a);
}

// One relay per desktop, behind a TLS reverse proxy. Incoming phones never
// receive the host's credential. Only the authenticated host can claim a slot.
export function serveRelay(token: string, port: number, signal: AbortSignal) {
  if (!validRelayToken(token)) throw Error("Invalid relay token");
  signal.throwIfAborted();
  const auth = Buffer.from("Bearer " + token);
  const server = createServer({ headersTimeout: 8000, requestTimeout: 12000 }, (_, response) => {
    response.writeHead(404, { "Cache-Control": "no-store" }).end();
  });
  server.maxConnections = 2 * limit + 12;
  const publicSide = new WebSocketServer({
    noServer: true,
    maxPayload: requestLimit,
    perMessageDeflate: false,
  });
  const privateSide = new WebSocketServer({
    noServer: true,
    maxPayload: responseLimit,
    perMessageDeflate: false,
  });
  let owner: WebSocket | undefined;
  const waiting = new Map<string, WebSocket>();
  const clear = () => {
    owner = undefined;
    waiting.clear();
    for (const side of [publicSide, privateSide]) {
      for (const client of side.clients) client.terminate();
    }
  };
  server.on("upgrade", (req, socket, head) => {
    const url = req.url ?? "";
    if (signal.aborted) return socket.destroy();
    if (url === path && isAllowedE2eeOrigin(req.headers.origin)) {
      const control = owner;
      if (control?.readyState !== WebSocket.OPEN || publicSide.clients.size >= limit) return socket.destroy();
      return publicSide.handleUpgrade(req, socket, head, (phone) => {
        monitor(phone).pause();
        const id = randomBytes(24).toString("base64url");
        waiting.set(id, phone);
        const timeout = setTimeout(() => {
          if (waiting.delete(id)) phone.terminate();
        }, handshake);
        phone.once("close", () => {
          clearTimeout(timeout);
          waiting.delete(id);
        });
        control.send(id);
      });
    }
    const supplied = Buffer.from(req.headers.authorization ?? "");
    if (supplied.length !== auth.length || !timingSafeEqual(supplied, auth)) return socket.destroy();
    if (url === controlPath && !owner) {
      return privateSide.handleUpgrade(req, socket, head, (ws) => {
        owner = monitor(ws);
        ws.on("message", () => ws.terminate());
        ws.once("close", () => {
          // The control link only admits new phones. Established channels
          // have their own liveness checks and can continue without it.
          if (owner === ws) owner = undefined;
        });
        ws.send("ready");
        // Reannounce pending phones without resetting their original timeout.
        for (const id of waiting.keys()) ws.send(id);
      });
    }
    if (!url.startsWith(channelPath)) return socket.destroy();
    const id = url.slice(channelPath.length);
    const phone = waiting.get(id);
    if (phone?.readyState !== WebSocket.OPEN) return socket.destroy();
    privateSide.handleUpgrade(req, socket, head, (channel) => {
      waiting.delete(id);
      bridge(phone, monitor(channel));
      phone.resume();
    });
  });
  signal.addEventListener(
    "abort",
    () => {
      clear();
      publicSide.close();
      privateSide.close();
      server.closeAllConnections();
    },
    { once: true }
  );
  return server.listen({ host: "127.0.0.1", port, signal });
}

// Multi-tenant WSS relay compatible with cloudflare-relay/worker.mjs:
//   /ade/<sha256(token)>/host
//   /ade/<sha256(token)>/connect
//   /ade/<sha256(token)>/channel/<id>
// Deploy on a China (ICP-licensed domain) or HK/global VPS behind Nginx/Caddy TLS.
// Every desktop derives an independent 43-char base64url token per relay origin;
// the relay verifies sha256(Bearer token) === hostId and never sees E2EE plaintext.
export function serveMultiTenantRelay(
  port: number,
  signal: AbortSignal,
  opts: MultiTenantRelayOptions = {}
) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error("Invalid relay port");
  signal.throwIfAborted();
  const bindHost = typeof opts.host === "string" && opts.host.trim() ? opts.host.trim() : "127.0.0.1";
  const publicRegistration = opts.publicRegistration === true;
  const allowedHosts = new Set(
    (opts.allowedHosts ?? [])
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry) => /^[a-f0-9]{64}$/.test(entry))
  );
  const allowedOrigins = opts.allowedOrigins?.map((o) => o.trim()).filter(Boolean);
  const rateLimit = Number.isInteger(opts.rateLimitPerMinute) && (opts.rateLimitPerMinute ?? 0) > 0
    ? opts.rateLimitPerMinute!
    : 60;
  const maxHosts = Number.isInteger(opts.maxHosts) && (opts.maxHosts ?? 0) > 0 ? opts.maxHosts! : 256;
  const maxPhonesPerHost = Number.isInteger(opts.maxPhonesPerHost) && (opts.maxPhonesPerHost ?? 0) > 0
    ? opts.maxPhonesPerHost!
    : limit;
  const maxConnections = Number.isInteger(opts.maxConnections) && (opts.maxConnections ?? 0) > 0
    ? opts.maxConnections!
    : Math.max(256, Math.min(4096, maxHosts * 4));
  const trustProxy = opts.trustProxy === true;

  type WaitingPhone = { phone: WebSocket; timer: ReturnType<typeof setTimeout> };
  type HostRoom = {
    owner?: WebSocket;
    waiting: Map<string, WaitingPhone>;
    phones: Set<WebSocket>;
    activeChannels: number;
  };
  const rooms = new Map<string, HostRoom>();
  const rateBuckets = new Map<string, { windowStart: number; count: number }>();

  const pruneRoom = (hostId: string) => {
    const room = rooms.get(hostId);
    if (!room) return;
    if (!room.owner && room.waiting.size === 0 && room.phones.size === 0 && room.activeChannels === 0) {
      rooms.delete(hostId);
    }
  };

  const clientIp = (req: import("node:http").IncomingMessage) => {
    if (trustProxy) {
      const cf = req.headers["cf-connecting-ip"];
      if (typeof cf === "string" && cf.trim()) return cf.trim();
      const real = req.headers["x-real-ip"];
      if (typeof real === "string" && real.trim()) return real.trim();
      const xff = req.headers["x-forwarded-for"];
      if (typeof xff === "string" && xff.trim()) {
        const first = xff.split(",")[0]?.trim();
        if (first) return first;
      }
    }
    return req.socket.remoteAddress ?? "unknown";
  };

  const rateCleanup = setInterval(() => {
    const cutoff = Date.now() - 60_000;
    for (const [key, bucket] of rateBuckets) {
      if (bucket.windowStart <= cutoff) rateBuckets.delete(key);
    }
  }, 60_000);
  rateCleanup.unref();

  const checkRateLimit = (ip: string): boolean => {
    const now = Date.now();
    const bucket = rateBuckets.get(ip);
    if (!bucket || now - bucket.windowStart >= 60_000) {
      if (rateBuckets.size > 10_000) rateBuckets.clear();
      rateBuckets.set(ip, { windowStart: now, count: 1 });
      return true;
    }
    if (bucket.count >= rateLimit) return false;
    bucket.count++;
    return true;
  };

  const server = createServer({ headersTimeout: 8000, requestTimeout: 12000 }, (req, response) => {
    if (req.method === "GET" && req.url === "/healthz") {
      const body = JSON.stringify({ ok: true, mode: "multi-tenant", public_registration: publicRegistration });
      response.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      }).end(body);
      return;
    }
    response.writeHead(404, { "Cache-Control": "no-store" }).end();
  });
  server.maxConnections = maxConnections;

  const publicSide = new WebSocketServer({
    noServer: true,
    maxPayload: requestLimit,
    perMessageDeflate: false,
  });
  const privateSide = new WebSocketServer({
    noServer: true,
    maxPayload: responseLimit,
    perMessageDeflate: false,
  });

  const clear = () => {
    clearInterval(rateCleanup);
    for (const room of rooms.values()) {
      for (const entry of room.waiting.values()) clearTimeout(entry.timer);
      room.waiting.clear();
      room.phones.clear();
      room.owner = undefined;
    }
    rooms.clear();
    rateBuckets.clear();
    for (const side of [publicSide, privateSide]) {
      for (const client of side.clients) client.terminate();
    }
  };

  server.on("upgrade", (req, socket, head) => {
    if (signal.aborted) return socket.destroy();
    const rawUrl = req.url ?? "";
    if (req.method !== "GET" || rawUrl.includes("?") || rawUrl.includes("#")) return rejectUpgrade(socket, 404);
    const match = hostedRoute.exec(rawUrl);
    if (!match) return rejectUpgrade(socket, 404);
    const [, hostId, action, channelId] = match;

    if (!publicRegistration) {
      if (!allowedHosts.has(hostId)) return rejectUpgrade(socket, 403);
    } else if (!checkRateLimit(clientIp(req))) {
      return rejectUpgrade(socket, 429);
    }

    if (action === "connect") {
      if (!isAllowedE2eeOrigin(req.headers.origin, allowedOrigins)) return rejectUpgrade(socket, 403);
      const room = rooms.get(hostId);
      const control = room?.owner;
      if (!room || control?.readyState !== WebSocket.OPEN) return rejectUpgrade(socket, 503);
      if (room.phones.size >= maxPhonesPerHost) return rejectUpgrade(socket, 429);
      return publicSide.handleUpgrade(req, socket, head, (phone) => {
        if (signal.aborted || room.owner?.readyState !== WebSocket.OPEN) return phone.terminate();
        monitor(phone).pause();
        room.phones.add(phone);
        const id = randomBytes(24).toString("base64url");
        const timer = setTimeout(() => {
          if (room.waiting.delete(id)) phone.terminate();
        }, handshake);
        room.waiting.set(id, { phone, timer });
        phone.once("close", () => {
          clearTimeout(timer);
          room.waiting.delete(id);
          room.phones.delete(phone);
          pruneRoom(hostId);
        });
        try {
          room.owner.send(id);
        } catch {
          phone.terminate();
        }
      });
    }

    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? "")?.[1];
    if (!token) return rejectUpgrade(socket, 401);
    const expected = Buffer.from(hostId, "utf8");
    const derived = Buffer.from(relayIdentity(token), "utf8");
    if (derived.length !== expected.length || !timingSafeEqual(derived, expected)) {
      return rejectUpgrade(socket, 401);
    }

    if (action === "host") {
      let room = rooms.get(hostId);
      if (room?.owner && room.owner.readyState === WebSocket.OPEN) return rejectUpgrade(socket, 409);
      if (!room) {
        if (rooms.size >= maxHosts) return rejectUpgrade(socket, 503);
        room = { waiting: new Map(), phones: new Set(), activeChannels: 0 };
        rooms.set(hostId, room);
      }
      return privateSide.handleUpgrade(req, socket, head, (ws) => {
        if (signal.aborted || (room.owner && room.owner.readyState === WebSocket.OPEN)) {
          ws.close(1000);
          return;
        }
        room.owner = monitor(ws);
        ws.on("message", () => ws.terminate());
        ws.once("close", () => {
          if (room.owner === ws) room.owner = undefined;
          pruneRoom(hostId);
        });
        ws.send("ready");
        for (const id of room.waiting.keys()) ws.send(id);
      });
    }

    const room = rooms.get(hostId);
    const waiting = channelId ? room?.waiting.get(channelId) : undefined;
    if (!room || !channelId || !waiting || waiting.phone.readyState !== WebSocket.OPEN) {
      return rejectUpgrade(socket, 404);
    }
    // Atomically claim the pending phone before upgrading so no second socket can race it.
    clearTimeout(waiting.timer);
    room.waiting.delete(channelId);
    const phone = waiting.phone;
    privateSide.handleUpgrade(req, socket, head, (channel) => {
      if (signal.aborted || phone.readyState !== WebSocket.OPEN) {
        channel.terminate();
        pruneRoom(hostId);
        return;
      }
      room.activeChannels++;
      channel.once("close", () => {
        room.activeChannels = Math.max(0, room.activeChannels - 1);
        pruneRoom(hostId);
      });
      bridge(phone, monitor(channel));
      phone.resume();
    });
  });

  signal.addEventListener(
    "abort",
    () => {
      clear();
      publicSide.close();
      privateSide.close();
      server.closeAllConnections();
    },
    { once: true }
  );
  return server.listen({ host: bindHost, port, signal });
}

// Proxy and extra trust roots apply only to encrypted outbound relay sockets.
export function relaySocketOptions(origin: string, proxy?: string) {
  const url = new URL(origin);
  if (!["https:", "wss:"].includes(url.protocol) || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    return {};
  const getCerts = tls.getCACertificates;
  let ca: string[] | undefined;
  if (getCerts) {
    try {
      ca = [...new Set([...getCerts("default"), ...getCerts("system")])];
    } catch {
      // Keep normal TLS verification when this runtime cannot read the OS store.
    }
  }
  if (!proxy) return ca ? { ca } : {};
  const parsed = new URL(proxy);
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash)
    throw Error("无效的中继代理地址。");
  const agent = new HttpsProxyAgent(parsed, ca ? { ca } : undefined);
  return { agent, ...(ca ? { ca } : {}) };
}

// A desktop always connects outwards. The control stream can only ask for
// random channel IDs, never change the destination, headers or local port.
export function startRelay(
  origin: string,
  token: string,
  port: number,
  signal: AbortSignal,
  onState: (connected: boolean, problem?: string) => void,
  hosted = false,
  proxy?: string
): void {
  if (!validRelayToken(token) || (hosted && !/^[A-Za-z0-9_-]{43}$/.test(token))) throw Error("无效的中继令牌。");
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 6385)
    throw Error("无效的手机连接端口。");
  if (!/^(?:https:\/\/[^/?#@\\\s]+|http:\/\/127\.0\.0\.1:\d+)\/?$/.test(origin) || !URL.canParse(origin))
    throw Error("请输入不带路径的 HTTPS 中继地址。");
  if (signal.aborted) return;
  const endpoint = new URL(origin).origin.replace(/^http/, "ws");
  const basePath = hosted ? "/ade/" + relayIdentity(token) : "/ade";
  const headers = { Authorization: "Bearer " + token };
  const socketOptions = hosted ? relaySocketOptions(origin, proxy) : {};
  let retry: ReturnType<typeof setTimeout> | undefined;
  let current: WebSocket | undefined;
  let backoff = 1000;
  const channels = new Map<string, { local: WebSocket; channel?: WebSocket }>();
  const disconnect = () => {
    clearTimeout(retry);
    current?.terminate();
    for (const { local, channel } of channels.values()) {
      local.terminate();
      channel?.terminate();
    }
    channels.clear();
  };
  signal.addEventListener("abort", disconnect, { once: true });
  function join(id: string) {
    if (channels.has(id)) return;
    const local = monitor(
      new WebSocket("ws://127.0.0.1:" + port + path, {
        ...options,
        origin: appOrigin,
        maxPayload: responseLimit,
      })
    );
    channels.set(id, { local });
    local.once("close", () => {
      const channel = channels.get(id)?.channel;
      channels.delete(id);
      if (channel?.readyState === WebSocket.CONNECTING) channel.terminate();
    });
    local.once("open", () => {
      if (signal.aborted || !channels.has(id)) return local.terminate();
      const channel = monitor(
        new WebSocket(endpoint + basePath + "/channel/" + id, {
          ...options,
          ...socketOptions,
          headers,
          maxPayload: requestLimit,
        })
      );
      channels.set(id, { local, channel });
      channel.once("close", () => {
        if (local.readyState === WebSocket.OPEN) local.terminate();
      });
      channel.once("open", () => {
        if (local.readyState !== WebSocket.OPEN) return channel.terminate();
        bridge(local, channel);
      });
    });
  }
  function dial() {
    if (signal.aborted) return;
    const control = monitor(
      new WebSocket(endpoint + basePath + "/host", {
        ...options,
        ...socketOptions,
        headers,
        maxPayload: 128,
      })
    );
    current = control;
    let ready = false;
    let problem: string | undefined;
    control.once("error", (err: NodeJS.ErrnoException) => {
      // Only surface known causes. Server responses can include arbitrary data.
      const code = err.code ?? "";
      if (
        /^(CERT_|ERR_TLS_CERT_|UNABLE_TO_VERIFY_|UNABLE_TO_GET_ISSUER_)/.test(code) ||
        code === "DEPTH_ZERO_SELF_SIGNED_CERT" ||
        code === "SELF_SIGNED_CERT_IN_CHAIN"
      )
        problem = "无法验证固定中继的 HTTPS 证书。请检查域名、证书链及网络代理是否替换了证书。";
      else if (code === "ENOTFOUND" || code === "EAI_AGAIN")
        problem = "无法解析固定中继域名，请核对地址和 DNS。";
      else if (code === "ECONNREFUSED")
        problem = "固定中继拒绝了连接，请检查服务器端口及 HTTPS 代理。";
    });
    const timeout = setTimeout(() => control.terminate(), handshake);
    control.on("message", (data, binary) => {
      if (binary || signal.aborted) return control.terminate();
      const message = data.toString();
      if (!ready) {
        if (message !== "ready") return control.terminate();
        clearTimeout(timeout);
        ready = true;
        backoff = 1000;
        onState(true);
      } else if (!/^[a-zA-Z0-9_-]{32}$/.test(message)) control.terminate();
      else if (channels.size < limit) join(message);
    });
    control.once("close", () => {
      clearTimeout(timeout);
      current = undefined;
      if (signal.aborted) return;
      onState(false, problem);
      retry = setTimeout(dial, backoff);
      backoff = Math.min(backoff * 2, 30000);
    });
  }
  dial();
}
