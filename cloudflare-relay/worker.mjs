// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { DurableObject } from "cloudflare:workers";

const route = /^\/ade\/([a-f0-9]{64})\/(host|connect|channel\/([A-Za-z0-9_-]{32}))$/;
const encoder = new TextEncoder();
const reject = (status) => new Response(null, { status });
const open = (socket) => socket.readyState === WebSocket.OPEN;

// Both directions begin with one ADE public-key frame. Application messages
// after that point are binary ciphertext, never a plaintext command stream.
function isHello(role, frame) {
  if (typeof frame !== "string" || frame.length > 800 || encoder.encode(frame).length > 800) return false;
  try {
    const hello = JSON.parse(frame);
    if (hello?.v !== 1 || typeof hello.key !== "string" || !/^[A-Za-z0-9_-]{87}$/.test(hello.key)) return false;
    return role === "phone"
      ? Object.keys(hello).length === 3 && typeof hello.id === "string" && /^[a-f0-9-]{36}$/.test(hello.id)
      : Object.keys(hello).length === 2;
  } catch {
    return false;
  }
}

const STATIC_CLIENT_ORIGINS = new Set([
  "http://127.0.0.1",
  "capacitor://localhost",
  "ionic://localhost",
  "http://127.0.0.1:6385",
  "http://localhost:6385",
  "http://[::1]:6385",
]);

function isAllowedClientOrigin(origin, env) {
  if (typeof origin !== "string" || !origin || origin === "null" || origin.length > 256) return false;
  if (STATIC_CLIENT_ORIGINS.has(origin)) return true;
  if (typeof env?.ADE_ALLOWED_ORIGINS === "string" && env.ADE_ALLOWED_ORIGINS.trim()) {
    return env.ADE_ALLOWED_ORIGINS.split(",").some((entry) => entry.trim() === origin);
  }
  try {
    const parsed = new URL(origin);
    if (parsed.origin !== origin || parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (!host || host === "invalid" || host.endsWith(".invalid")) return false;
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}
async function sha256(text) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function admit(request, env, hostId) {
  if (env.ADE_PUBLIC_REGISTRATION !== "true") {
    const allowed = typeof env.ADE_ALLOWED_HOSTS === "string" ? env.ADE_ALLOWED_HOSTS.split(",") : [];
    return allowed.some((entry) => entry.trim() === hostId) ? null : reject(403);
  }

  // All upgrades from one source share a bucket, even across desktop IDs.
  const ip = request.headers.get("CF-Connecting-IP")?.trim();
  if (!ip || typeof env.ADE_LIMITER?.limit !== "function") return reject(503);
  try {
    const key = await sha256("ade-source:" + ip);
    const result = await env.ADE_LIMITER.limit({ key });
    return result.success === true ? null : reject(429);
  } catch {
    return reject(503);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const local = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (
      (url.protocol !== "https:" && !local) ||
      request.method !== "GET" ||
      request.headers.get("Upgrade")?.toLowerCase() !== "websocket" ||
      request.url.includes("?") ||
      request.url.includes("#")
    ) return reject(404);
    const match = route.exec(url.pathname);
    if (!match) return reject(404);
    const [, hostId, action] = match;
    const denial = await admit(request, env, hostId);
    if (denial) return denial;
    if (action === "connect") {
      if (!isAllowedClientOrigin(request.headers.get("Origin"), env)) return reject(403);
    } else {
      const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get("Authorization") ?? "")?.[1];
      if (!token || !crypto.subtle.timingSafeEqual(encoder.encode(await sha256(token)), encoder.encode(hostId)))
        return reject(401);
    }

    // The object receives the route only, never credentials or source headers.
    const relay = env.RELAY.get(env.RELAY.idFromName(hostId));
    const upgrade = new Request(request.url, { headers: { Upgrade: "websocket" } });
    return relay.fetch(upgrade);
  },
};

// No long-lived timers or in-memory routing tables. The runtime retains sockets,
// tags and their small attachments across hibernation. Only deadlines use storage.
export class AdeRelay extends DurableObject {
  #find(tag) {
    return this.ctx.getWebSockets(tag).find(open);
  }

  #pending() {
    const pending = [];
    for (const phone of this.ctx.getWebSockets("phone")) {
      if (!open(phone)) continue;
      const state = phone.deserializeAttachment();
      if (!state.deadline) continue;
      if (state.deadline <= Date.now()) phone.close(1000);
      else pending.push(state);
    }
    return pending;
  }

  async alarm() {
    const deadlines = this.#pending().map((state) => state.deadline);
    if (deadlines.length) await this.ctx.storage.setAlarm(Math.min(...deadlines));
  }

  async fetch(request) {
    const match = route.exec(new URL(request.url).pathname);
    if (!match) return reject(404);
    const [, , action, channelId] = match;
    const owner = this.#find("host");
    const pending = this.#pending();
    const [client, socket] = Object.values(new WebSocketPair());
    if (action === "host") {
      if (owner) return reject(409);
      this.ctx.acceptWebSocket(socket, ["host"]);
      socket.serializeAttachment({ role: "host" });
      socket.send("ready");
      for (const { id } of pending) socket.send(id);
    } else if (action === "connect") {
      if (!owner) return reject(503);
      if (this.ctx.getWebSockets("phone").filter(open).length >= 24) return reject(429);
      const id = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24))))
        .replaceAll("+", "-")
        .replaceAll("/", "_");
      const deadline = Date.now() + 8000;
      this.ctx.acceptWebSocket(socket, ["phone", "phone:" + id]);
      socket.serializeAttachment({ role: "phone", id, deadline });
      owner.send(id);
      if (!pending.length) await this.ctx.storage.setAlarm(deadline);
    } else {
      const id = channelId;
      const phone = this.#find("phone:" + id);
      const state = phone?.deserializeAttachment();
      if (!state?.deadline || state.deadline <= Date.now()) return reject(404);
      // Consume this ID before yielding; a second data socket cannot claim it.
      this.ctx.acceptWebSocket(socket, ["channel:" + id]);
      socket.serializeAttachment({ role: "channel", id });
      phone.serializeAttachment({ role: "phone", id, started: state.hello !== undefined });
      if (state.hello !== undefined) socket.send(state.hello);
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  #peer({ role, id }) {
    if (role === "host") return;
    return this.#find((role === "phone" ? "channel:" : "phone:") + id);
  }

  webSocketMessage(socket, message) {
    if (!open(socket)) return;
    const state = socket.deserializeAttachment();
    if (state.role === "host") return socket.close(1000);
    if (state.deadline) {
      if (state.hello !== undefined || !isHello(state.role, message) || Date.now() >= state.deadline)
        return socket.close(1000);
      socket.serializeAttachment({ ...state, hello: message });
      return;
    }
    const peer = this.#peer(state);
    const limit = state.role === "phone" ? 768 * 1024 : 32 * 1024 * 1024;
    if (!peer) return this.webSocketClose(socket, 1000);
    if (!state.started) {
      if (!isHello(state.role, message)) return this.webSocketClose(socket, 1000);
      socket.serializeAttachment({ ...state, started: true });
    } else if (typeof message === "string" || message.byteLength < 16 || message.byteLength > limit) {
      return this.webSocketClose(socket, 1000);
    }
    try {
      peer.send(message);
    } catch {
      this.webSocketClose(socket, 1000);
    }
  }

  webSocketClose(socket, code) {
    const peer = this.#peer(socket.deserializeAttachment());
    const status = code === 4003 ? 4003 : 1000;
    peer?.close(status);
    if (socket.readyState !== WebSocket.CLOSED) socket.close(status);
  }

  webSocketError(socket) {
    this.webSocketClose(socket, 1000);
  }
}
