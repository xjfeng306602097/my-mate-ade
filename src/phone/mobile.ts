// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { randomBytes, randomUUID } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { hostname, networkInterfaces } from "node:os";
import { isIPv4 } from "node:net";
import qrCode from "qrcode-generator";
import { WebSocket, WebSocketServer } from "ws";
import { ephemeral, channel } from "../../web/protocol.js";
import type { WebPush, TaskStatus } from "./web-push.js";
import { phoneMethods } from "./index.js";
import { projectMethods } from "../project-access.js";
import { APP_VERSION } from "../version.js";
import { findTunnel, startTunnel } from "./tunnel.js";
import { isAllowedE2eeOrigin, relayIdentity, startRelay, validRelayToken } from "./relay.js";
import { startEmqx } from "./emqx.js";
import { account, phoneSlots, type EmqxConfig } from "./emqx-config.js";
import type { DeviceStore, Registry, Grant } from "./devices.js";
import type { SessionUpdate } from "../agents/index.js";
import { visibleUpdate } from "../agents/visible-tools.js";

type Data = Record<string, unknown>;
type Mode = "lan" | "quick" | "custom" | "relay";
type RelayConfig = {
  origin: string;
  token: string;
  hosted?: boolean;
  proxy?: string;
  resolveProxy?: () => Promise<string | undefined>;
  start?: typeof startRelay;
};
type RelayRoute = { endpoint: string; online: boolean; problem?: string };
type Options = {
  store: DeviceStore;
  dispatch: (method: string, body: Data, deviceId: string) => Promise<unknown>;
  push?: { service:WebPush; taskStatus:(id:string)=>TaskStatus };
  onRevoke?: (deviceId: string) => void;
  checkRead?: (device: string, workspace: string) => void;
  guardTransfer?: (method: string, body: Data, deviceId: string) => () => void;
  port?: number;
  addresses?: () => string[];
  allowedOrigins?: () => readonly string[];
  apkFile?: (download?: boolean) => {
    path: string; filename: string; issue?: string; source_fingerprint?: string; verifiedBytes?: Buffer;
  } | undefined;
  tunnel?: typeof startTunnel;
  relay?: RelayConfig & { backups?: RelayConfig[] };
  emqx?: EmqxConfig;
};
const secret = () => randomBytes(32).toString("base64url");
const error = (message: string) => Object.assign(new Error(message), { status: 409 });
const object = (v: unknown): v is Data => !!v && typeof v === "object" && !Array.isArray(v);
const path = "/ade/connect";
function privateIP(ip: string) {
  return (
    isIPv4(ip) &&
    /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(
      ip
    )
  );
}
function addresses() {
  return Object.entries(networkInterfaces())
    .sort(
      ([a], [b]) =>
        Number(/virtual|docker|vmware|vethernet|wsl/i.test(a)) -
        Number(/virtual|docker|vmware|vethernet|wsl/i.test(b))
    )
    .flatMap(([, entries]) =>
      (entries ?? []).filter((i) => !i.internal && i.family === "IPv4").map((i) => i.address)
    );
}
function secureEndpoint(origin: string) {
  if (!/^https:\/\/[^/?#@\\\s]+\/?$/i.test(origin) || !URL.canParse(origin))
    throw error("请输入不带路径的 HTTPS 地址。");
  return "wss://" + new URL(origin).host + path;
}
type Peer = {
  socket: WebSocket;
  replies: Map<string, Extract<SessionUpdate, { entry: unknown }>>;
  device?: Grant;
  alive: boolean;
  send: (data: unknown) => Promise<void>;
};
type Listener = {
  server: Server;
  wss: WebSocketServer;
  control: AbortController;
  port: number;
  external?: string;
  relayOnline?: boolean;
  routes?: RelayRoute[];
  domestic?: RelayRoute;
  timer?: ReturnType<typeof setInterval>;
};

export class MobileHost {
  private registry: Registry = { devices: [] };
  private current?: Listener;
  private mode: Mode = "lan";
  private peers = new Set<Peer>();
  private invite?: { id: string; secret: string; expires: number };
  private problem?: string;
  private locked = false;
  private starting = false;
  private readonly apkToken = randomBytes(16).toString("hex");
  private apkQr?: { url: string; qr: string; filename: string };
  private readonly relay?: Options["relay"];
  constructor(private options: Options) {
    const config = options.relay;
    if (config && validRelayToken(config.token) && (!config.hosted || /^[A-Za-z0-9_-]{43}$/.test(config.token))) {
      try {
        if (!(config.hosted && /^http:\/\/127\.0\.0\.1:\d+\/?$/.test(config.origin))) secureEndpoint(config.origin);
        this.relay = { ...config, origin: new URL(config.origin).origin, backups: [] };
        if (config.hosted) {
          const seenOrigins = new Set<string>([this.relay.origin]);
          const seenTokens = new Set<string>([config.token]);
          for (const alt of config.backups ?? []) {
            if (this.relay.backups!.length >= 4) break;
            if (!alt.hosted || !/^[A-Za-z0-9_-]{43}$/.test(alt.token) || seenTokens.has(alt.token)) continue;
            try {
              if (!/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(alt.origin)) secureEndpoint(alt.origin);
              const origin = new URL(alt.origin).origin;
              if (seenOrigins.has(origin)) continue;
              seenOrigins.add(origin);
              seenTokens.add(alt.token);
              this.relay.backups!.push({ ...alt, origin });
            } catch { /* An unusable secondary must not disable the primary. */ }
          }
        }
      } catch {
        // An invalid optional relay must not block local pairing.
      }
    }
    try {
      this.registry = options.store.load();
    } catch {
      this.locked = true;
      this.problem = "无法解锁本机设备凭据，请使用原系统账户。";
    }
  }
  private save(next: Registry) {
    if (this.locked) throw error("无法解锁本机设备凭据。");
    if (!next.emqx && this.registry.emqx) next = { ...next, emqx: this.registry.emqx };
    try {
      this.options.store.save(next);
    } catch {
      throw error("无法安全保存设备凭据，请检查系统密钥服务。");
    }
    this.registry = next;
  }
  private brokerIdentities() {
    const state = this.registry.emqx;
    return state && state.room === this.options.emqx?.room ? state.identities : [];
  }
  private brokerGrant(id: string, registry: Registry) {
    const config = this.options.emqx;
    if (!config || !this.current?.domestic) return;
    const identities = this.brokerIdentities();
    let index = identities.indexOf(id);
    if (index < 0) {
      if (identities.length >= phoneSlots.length) return;
      index = identities.length;
      registry.emqx = { room: config.room, identities: [...identities, id] };
    }
    return account(config, phoneSlots[index]);
  }
  private endpoints() {
    const state = this.current;
    if (!state?.port) return [];
    const local = [...new Set((this.options.addresses ?? addresses)().filter(privateIP))].slice(0, 6);
    const routes = local.map((ip) => "ws://" + ip + ":" + state.port + path);
    if (this.mode === "relay" && this.relay?.hosted && state.routes)
      routes.unshift(...state.routes.map((route) => route.endpoint));
    else if (state.external) routes.push(state.external);
    routes.push("ws://127.0.0.1:" + state.port + path);
    return routes;
  }
  private get legacyLan() {
    return !!this.current && this.mode === "lan" && !!this.relay?.hosted && this.registry.lanSelected !== true;
  }
  private androidInstaller() {
    if (!this.options.apkFile) return {};
    const info: {version: string; filename: string; issue?: string; source_fingerprint?: string} = { version: APP_VERSION, filename: "" };
    try {
      const apk = this.options.apkFile();
      if (apk?.issue) info.issue = apk.issue;
      if (apk?.source_fingerprint) info.source_fingerprint = apk.source_fingerprint;
      if (apk && /^[A-Za-z0-9._-]+\.apk$/i.test(apk.filename)) {
        const st = statSync(apk.path);
        if (st.isFile() && st.size > 0) info.filename = apk.filename;
      }
    } catch { /* Removed or inaccessible installer should not prevent pairing. */ }
    if (!info.filename || !this.current?.server.listening || !this.current.port) return { apkInfo: info };
    const lanIp = (this.options.addresses ?? addresses)().find(privateIP);
    if (!lanIp) return { apkInfo: info };
    const url = `http://${lanIp}:${this.current.port}/apk/${this.apkToken}/${info.filename}`;
    if (this.apkQr?.url !== url) {
      const qr = qrCode(0, "L");
      qr.addData(url, "Byte");
      qr.make();
      this.apkQr = { url, qr: qr.createDataURL(4, 16), filename: info.filename };
    }
    return { apkInfo: info, apkDownload: { ...this.apkQr } };
  }
  status() {
    if (this.invite && this.invite.expires <= Date.now()) this.invite = undefined;
    const domestic = this.current?.domestic;
    const relayRoutes = this.current?.routes?.map(({ endpoint, online }) => ({ host: new URL(endpoint).host, online }));
    return {
      enabled: !!this.current?.server.listening,
      starting: this.starting,
      mode: this.mode,
      legacyLan: this.legacyLan,
      tunnelAvailable: !!findTunnel(),
      relayHost: this.relay ? new URL(this.relay.origin).host : undefined,
      relayOnline: this.current?.relayOnline,
      relayRoutes: domestic && relayRoutes ? [...relayRoutes, {
        emqx: true, host: new URL(domestic.endpoint).host, online: domestic.online, problem: domestic.problem,
      }] : relayRoutes,
      relayHosted: !!this.relay?.hosted,
      endpoints: this.endpoints(),
      ...this.androidInstaller(),
      error: this.problem,
      expires_at: this.invite ? new Date(this.invite.expires).toISOString() : undefined,
      devices: this.registry.devices.map(({ id, name, pairedAt }) => ({
        id,
        name,
        pairedAt,
        online: [...this.peers].some((p) => p.device?.id === id && p.socket.readyState === WebSocket.OPEN),
      })),
    };
  }
  async resume() {
    const origin = this.registry.resume;
    if (origin === undefined || this.locked) return;
    if (
      this.registry.relay &&
      (!this.relay ||
        this.relay.origin !== origin ||
        !!this.registry.relayHosted !== !!this.relay.hosted ||
        (this.registry.relayIdentity !== undefined && this.registry.relayIdentity !== relayIdentity(this.relay.token)))
    ) {
      this.problem = "固定中继配置已更改，请核对地址后重新开启。";
      return;
    }
    try {
      await this.open(this.registry.relay ? "relay" : origin ? "custom" : "lan", origin, true);
    } catch {
      this.problem = "手机连接未能恢复，请检查端口和网络后重新开启。";
    }
  }
  async start(mode: Mode = "relay", origin = "") {
    return this.open(mode, origin, false);
  }
  private async open(mode: Mode, origin: string, restoring: boolean) {
    if (this.locked) throw error("本机设备凭据不可用。");
    if (!["lan", "quick", "custom", "relay"].includes(mode)) throw error("请选择连接方式。");
    // Both the credential and its destination are controlled by the host.
    // Never let a renderer choose where the relay credential gets sent.
    const relay = mode === "relay" ? this.relay : undefined;
    if (mode === "relay" && !relay) throw error("请先在桌面端配置固定中继地址和主机令牌。");
    if (this.current) {
      // Attaching the relay must not tear down the listener or its authenticated peers.
      if (restoring || this.starting || this.mode !== "lan" || (!relay && mode !== "lan"))
        throw error("请先关闭当前连接。");
      if (!relay) {
        this.save({ devices: this.registry.devices, resume: "", lanSelected: true });
        return this.status();
      }
      const state = this.current;
      this.starting = true;
      try {
        await this.attachRelay(state, relay);
      } finally {
        if (this.current === state) this.starting = false;
      }
      return this.status();
    }
    const external = mode === "custom" ? secureEndpoint(origin.trim()) : undefined;
    const server = createServer({ headersTimeout: 8000, requestTimeout: 30000 }, (req, res) => {
      if (
        (req.method === "GET" || req.method === "HEAD") &&
        this.options.apkFile &&
        privateIP(req.socket.remoteAddress ?? "") &&
        privateIP(req.socket.localAddress ?? "") &&
        req.url?.startsWith("/apk/" + this.apkToken + "/")
      ) {
        const apk = this.options.apkFile(true);
        const expectedPath = apk && /^[A-Za-z0-9._-]+\.apk$/i.test(apk.filename)
          ? `/apk/${this.apkToken}/${apk.filename}`
          : "";
        if (apk && expectedPath && (req.url || "").split("?")[0] === expectedPath) {
          try {
            const st = statSync(apk.path);
            if (st.isFile() && st.size > 0) {
              res.writeHead(200, {
                "Content-Type": "application/vnd.android.package-archive",
                "Content-Length": String(apk.verifiedBytes?.length ?? st.size),
                "Content-Disposition": `attachment; filename="${apk.filename}"`,
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
              });
              if (req.method === "HEAD") {
                res.end();
                return;
              }
              if (apk.verifiedBytes) {
                res.end(apk.verifiedBytes);
                return;
              }
              const stream = createReadStream(apk.path);
              stream.on("error", () => res.destroy());
              stream.pipe(res);
              return;
            }
          } catch { /* fall through to 404 */ }
        }
      }
      res.writeHead(404, { "Cache-Control": "no-store" });
      res.end();
    });
    server.maxConnections = 48;
    const wss = new WebSocketServer({ noServer: true, maxPayload: 768 * 1024, perMessageDeflate: false });
    const state: Listener = { server, wss, control: new AbortController(), port: 0, external };
    this.current = state;
    this.starting = true;
    this.problem = undefined;
    this.mode = mode;
    server.on("upgrade", (req, socket, head) => {
      const allowed =
        req.url === path &&
        isAllowedE2eeOrigin(req.headers.origin, this.options.allowedOrigins?.()) &&
        this.current === state &&
        !this.starting &&
        this.peers.size < 32 &&
        privateIP(req.socket.remoteAddress ?? "") &&
        privateIP(req.socket.localAddress ?? "");
      if (!allowed) {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws, state));
    });
    try {
      server.listen({
        port: this.options.port ?? 6386,
        host: this.options.port === 0 ? "127.0.0.1" : "0.0.0.0",
        signal: state.control.signal,
      });
      await once(server, "listening", { signal: state.control.signal });
      const addr = server.address();
      if (!addr || typeof addr === "string") throw error("无法打开手机连接端口。");
      state.port = addr.port;
      if (mode === "quick") {
        const remote = await (this.options.tunnel ?? startTunnel)(state.port, state.control.signal, () => {
          if (this.current !== state) return;
          state.external = undefined;
          this.problem = "临时隧道已断开。局域网仍可用，重开跨网连接可获取新地址。";
          this.invite = undefined;
        });
        state.external = secureEndpoint(remote);
      }
      if (this.current !== state) throw error("连接已取消。");
      if (relay) await this.attachRelay(state, relay);
      else {
        // Resuming an old LAN listener neither enrolls it in a public service
        // nor turns the old default into an explicit local-only preference.
        this.save({
          devices: this.registry.devices,
          resume: mode === "quick" ? undefined : mode === "custom" ? origin.trim() : "",
          ...(mode === "lan" && (!restoring || this.registry.lanSelected === true) ? { lanSelected: true } : {}),
        });
      }
      if (this.current !== state) throw error("连接已取消。");
      this.starting = false;
      state.timer = setInterval(() => {
        for (const peer of this.peers) {
          if (!peer.alive) {
            peer.socket.terminate();
            continue;
          }
          peer.alive = false;
          peer.socket.ping();
        }
      }, 18000);
      return this.status();
    } catch (e) {
      if (this.current === state) await this.close();
      throw e;
    }
  }
  private async attachRelay(state: Listener, relay: NonNullable<Options["relay"]>) {
    const configs = [relay, ...(relay.backups ?? [])];
    const proxies = await Promise.all(configs.map(async (item) =>
      item.resolveProxy ? item.resolveProxy() : item.proxy));
    if (this.current !== state) throw error("连接已取消。");
    const identity = relayIdentity(relay.token);
    const routes: RelayRoute[] = configs.map((item) => ({
      endpoint: item.hosted
        ? item.origin.replace(/^http/, "ws") + "/ade/" + relayIdentity(item.token) + "/connect"
        : secureEndpoint(item.origin),
      online: false,
    }));
    const rollback = new AbortController();
    const signal = AbortSignal.any([state.control.signal, rollback.signal]);
    state.relayOnline = false;
    state.routes = routes;
    this.problem = undefined;
    const domestic = relay.hosted ? this.options.emqx : undefined;
    const all = [...routes];
    if (domestic) {
      state.domestic = { endpoint: domestic.url, online: false };
      all.push(state.domestic);
    }
    const report = (route: RelayRoute) => (online: boolean, problem?: string) => {
      if (signal.aborted || this.current !== state) return;
      route.online = online;
      route.problem = online ? undefined : problem;
      state.relayOnline = all.some((r) => r.online);
      this.problem = state.relayOnline ? undefined : all.find((r) => r.problem)?.problem;
    };
    try {
      let started = 0;
      if (domestic && state.domestic) {
        const update = report(state.domestic);
        try {
          startEmqx(domestic, state.port, signal, update, (slot, id) => {
            if (slot === "join") return this.invite?.id === id && this.invite.expires > Date.now();
            return this.brokerIdentities()[phoneSlots.indexOf(slot)] === id &&
              this.registry.devices.some(device => device.id === id);
          });
          started++;
        } catch { update(false, "国内中继启动失败。"); }
      }
      for (const [i, item] of configs.entries()) {
        const update = report(routes[i]);
        try {
          (item.start ?? startRelay)(item.origin, item.token, state.port, signal, update, !!item.hosted, proxies[i]);
          started++;
        } catch (failure) {
          update(false, "此中继暂时无法启动。");
          if (i === configs.length - 1 && !started) throw failure;
        }
      }
      this.save({
        devices: this.registry.devices,
        resume: relay.origin,
        relay: true,
        relayHosted: !!relay.hosted,
        relayIdentity: identity,
      });
    } catch (failure) {
      rollback.abort();
      state.relayOnline = undefined;
      state.routes = undefined;
      state.domestic = undefined;
      this.problem = undefined;
      throw failure;
    }
    this.invite = undefined;
    this.mode = "relay";
    state.external = routes[0].endpoint;
  }
  issue(allowLocal = false) {
    if (this.starting || !this.current?.server.listening) throw error("请先开启 App 连接。");
    if (this.legacyLan) throw error("请先开启扫码远程，或明确选择仅限同一 Wi-Fi。");
    const hosted = this.mode === "relay" && this.relay?.hosted;
    const remote = this.current.routes?.map((route) => route.endpoint).filter((url) => url.startsWith("wss://"));
    if (hosted && !allowLocal && (!this.current.relayOnline || !remote?.length))
      throw error("中继尚未连接，暂时无法生成跨网二维码。");
    if (this.registry.devices.length >= 24) throw error("已达设备上限，请先移除旧设备。");
    if (this.current.domestic && this.brokerIdentities().length >= phoneSlots.length &&
        !this.current.routes?.some(r => r.online) && !allowLocal)
      throw error("私有中继的设备账号已用完。请更新配置或使用兼容码。");
    const expires = Date.now() + 300000;
    const invite = (this.invite = { id: randomUUID(), secret: secret(), expires });
    const data = {
      v: 1,
      id: invite.id,
      secret: invite.secret,
      name: hostname().slice(0, 80),
      // Never disclose LAN addresses in a hosted invitation by default.
      endpoints: hosted && !allowLocal ? remote : this.endpoints(),
      ...(this.current.domestic && this.options.emqx && this.brokerIdentities().length < phoneSlots.length
        ? { emqx: account(this.options.emqx, "join") } : {}),
    };
    const link = "mymate://pair#" + Buffer.from(JSON.stringify(data)).toString("base64url");
    const qr = qrCode(0, "M");
    qr.addData(link, "Byte");
    qr.make();
    return {
      link,
      allowLocal: !!hosted && allowLocal,
      qr: qr.createDataURL(5, 20),
      // Four clear modules on each side are included in the rendered image.
      qrModules: qr.getModuleCount() + 8,
      expires_at: new Date(expires).toISOString(),
    };
  }
  revoke(id: string) {
    this.save({ ...this.registry, devices: this.registry.devices.filter((g) => g.id !== id) });
    // Drop live project grants before pending operations can resume. Both
    // authenticated logout and desktop revocation pass through this point.
    try { this.options.push?.service.revoke(id); } catch { /* the revoked ID no longer receives events */ }
    this.options.onRevoke?.(id);
    for (const p of this.peers)
      if (p.device?.id === id) {
        p.device = undefined;
        void p.send({ type: "revoked" }).finally(() => p.socket.close(4003));
      }
  }
  publish(event: SessionUpdate) {
    const push=this.options.push;
    if (this.current && push) push.service.publish(event,this.registry.devices,push.taskStatus);
    for (const p of this.peers)
      if (p.device && p.socket.readyState === WebSocket.OPEN) {
        if ("done" in event) p.replies.delete(event.id);
        if (p.socket.bufferedAmount > 512 * 1024 && "entry" in event) {
          p.replies.delete(event.id);
          continue;
        }
        // Diff the already redacted text, separately for each connected phone.
        // A correction, a missed frame or a newly connected phone gets a full base.
        const check = this.options.checkRead;
        const device = p.device.id;
        let frame: SessionUpdate | (SessionUpdate & { offset: number }) =
          visibleUpdate(event, check ? (workspace) => check(device, workspace) : undefined);
        if ("entry" in event && (event.entry.kind === "assistant" || event.entry.review)) {
          const base = p.replies.get(event.id);
          if (base && base.revision === event.revision && base.entry.sequence === event.entry.sequence &&
              base.entry.text.length >= 256 && event.entry.text.startsWith(base.entry.text)) {
            const offset = base.entry.text.length;
            frame = { ...event, offset, entry: { ...event.entry, text: event.entry.text.slice(offset) } };
          }
          p.replies.set(event.id, event);
        }
        void p.send({ type: "event", event: frame });
      }
  }
  async stop() {
    await this.close();
    if (!this.locked) this.save({ devices: this.registry.devices });
  }
  async close() {
    this.options.push?.service.close();
    const state = this.current;
    if (!state) return;
    this.current = undefined;
    this.invite = undefined;
    this.starting = false;
    this.problem = undefined;
    clearInterval(state.timer);
    for (const p of this.peers) {
      p.device = undefined;
      p.socket.terminate();
    }
    this.peers.clear();
    state.wss.close();
    const closed = state.server.listening ? once(state.server, "close") : undefined;
    state.control.abort();
    state.server.closeAllConnections();
    await closed;
  }

  private accept(socket: WebSocket, listener: Listener) {
    let cipher: Awaited<ReturnType<typeof channel>> | undefined;
    let identity: string | undefined;
    let outgoing = Promise.resolve(),
      incoming = Promise.resolve();
    let writes = 0,
      reads = 0,
      active = 0,
      count = 0,
      terminalCount = 0,
      since = Date.now();
    // On a relay the local socket opens before the outbound data channel attaches.
    const timer = setTimeout(() => socket.terminate(), this.mode === "relay" ? 18000 : 10000);
    const connected = () => this.current === listener && socket.readyState === WebSocket.OPEN;
    const fail = () => socket.terminate();
    // One preview per phone. Wait for the encrypted acknowledgement before
    // sending another slice so a PDF cannot fill a slow relay's send queue.
    const sliceSize = 512 * 1024;
    let transfer: {
      id: number; device: Grant; meta: Data; content: string; offset: number; timer?: NodeJS.Timeout;
      guard?: () => void;
    } | undefined;
    const discard = () => {
      clearTimeout(transfer?.timer);
      transfer = undefined;
    };
    const peer: Peer = {
      socket,
      replies: new Map(),
      alive: true,
      send: (value) => {
        if (!connected()) return Promise.resolve();
        if (++writes > 96 || socket.bufferedAmount > 8 * 1024 * 1024) {
          fail();
          return Promise.resolve();
        }
        outgoing = outgoing
          .then(async () => {
            if (!connected()) return;
            const data = await cipher!.seal(value);
            if (connected()) socket.send(data);
          })
          .catch(fail)
          .finally(() => {
            writes--;
          });
        return outgoing;
      },
    };
    this.peers.add(peer);
    socket.on("pong", () => (peer.alive = true));
    socket.once("close", () => {
      clearTimeout(timer);
      discard();
      this.peers.delete(peer);
    });
    socket.on("error", fail);
    const sendPart = () => {
      if (!transfer || peer.device !== transfer.device || !connected()) return discard();
      const { content, id, offset, meta } = transfer;
      try {
        transfer.guard?.();
      } catch {
        discard();
        return peer.send({ type: "result", id, error: "项目权限或回复已变化，文件传输已停止。" });
      }
      const part = content.slice(offset, offset + sliceSize);
      clearTimeout(transfer.timer);
      transfer.offset += part.length;
      if (transfer.offset >= content.length) {
        discard();
        return peer.send({ type: "result", id, data: { ...meta, content: part } });
      }
      transfer.timer = setTimeout(() => {
        discard();
        if (connected() && peer.device) void peer.send({ type: "result", id, error: "文件传输超时，请重试。" });
      }, 25000);
      return peer.send({ type: "artifact-part", id, offset, total: content.length, part });
    };
    const answer = async (msg: Data, device: Grant) => {
      const id = msg.id;
      if (!Number.isSafeInteger(id) || typeof msg.method !== "string" || !object(msg.body)) return fail();
      const reply = (payload: Data) =>
        peer.device === device && connected() ? peer.send({ type: "result", id, ...payload }) : undefined;
      const pushMethod=["push.status","push.key","push.enable","push.disable"].includes(msg.method);
      if (!pushMethod && !phoneMethods.has(msg.method) && !projectMethods.has(msg.method)) return reply({ error: "手机端不支持此操作。" });
      if (Date.now() - since > 60000) {
        count = 0;
        terminalCount = 0;
        since = Date.now();
      }
      const io = [
        "terminal.read", "terminal.write", "terminal.resize",
        "attachment.upload", "artifact.download", "project.download",
      ].includes(msg.method);
      if ((io ? ++terminalCount > 1800 : ++count > 240) || active >= 12)
        return reply({ error: "请求过于频繁，请稍后重试。" });
      active++;
      try {
        if (pushMethod) {
          const push=this.options.push;
          if (!push && msg.method!=="push.status") return reply({error:"此主机未启用加密的网页推送存储。"});
          if (!connected() || peer.device!==device || !this.registry.devices.some(d=>d.id===device.id)) return;
          const data=push ? push.service.rpc(msg.method,msg.body,device.id) :
            {supported:false,enabled:false,reason:"请先为主机配置持久化加密凭据。"};
          return reply({data});
        }
        const value = await this.options.dispatch(msg.method, msg.body, device.id);
        if (["artifact.preview", "project.read", "attachment.preview"].includes(msg.method) && msg.slices === true && object(value) &&
            value.encoding === "base64" && typeof value.content === "string" && value.content.length > sliceSize) {
          if (!connected() || peer.device !== device) return;
          const guard = this.options.guardTransfer?.(msg.method, msg.body, device.id);
          if (transfer) await peer.send({ type: "result", id: transfer.id, error: "已切换预览文件。" });
          discard();
          const { content, ...meta } = value;
          transfer = { id: id as number, device, content, meta, offset: 0, guard };
          return sendPart();
        }
        await reply({ data: value ?? null });
      } catch (e) {
        const status = (e as { status?: number })?.status;
        const clientStatus = typeof status === "number" && Number.isInteger(status) && status >= 400 && status < 500
          ? status
          : undefined;
        await reply({
          error:
            clientStatus && e instanceof Error
              ? e.message
              : "电脑端无法完成操作。",
          ...(clientStatus ? { status: clientStatus } : {}),
        });
      } finally {
        active--;
      }
    };
    const receive = async (data: Buffer, binary: boolean) => {
      if (!connected()) return;
      if (!cipher) {
        if (binary || data.length > 800) return fail();
        const hello = JSON.parse(data.toString());
        if (hello?.v !== 1 || typeof hello.id !== "string" || typeof hello.key !== "string") return fail();
        const grant = this.registry.devices.find((d) => d.id === hello.id);
        const invite = this.invite;
        const key =
          grant?.secret ??
          (invite && invite.id === hello.id && invite.expires > Date.now() ? invite.secret : undefined);
        if (!key) return socket.close(4003);
        const pair = await ephemeral();
        cipher = await channel("host", pair, hello.key, hello.id, key);
        if (!connected()) return;
        identity = hello.id;
        socket.send(JSON.stringify({ v: 1, key: pair.key }));
        return peer.send({ type: "challenge" });
      }
      if (!binary) return fail();
      const msg = await cipher.open(Uint8Array.from(data).buffer);
      if (!connected() || !object(msg)) return fail();
      if (!peer.device) {
        if (msg.type !== "auth") return fail();
        let grant = this.registry.devices.find((d) => d.id === identity);
        const next = { ...this.registry };
        if (!grant) {
          const invite = this.invite;
          if (
            !invite ||
            invite.id !== identity ||
            invite.expires <= Date.now() ||
            this.registry.devices.length >= 24
          )
            return socket.close(4003);
          const id = randomUUID();
          grant = {
            id,
            secret: secret(),
            name: (msg.platform === "ios" ? "iOS" : "Android") + " · " + id.slice(0, 6),
            pairedAt: new Date().toISOString(),
          };
          next.devices = [...this.registry.devices, grant];
        }
        const emqx = this.brokerGrant(grant.id, next);
        if (next.devices !== this.registry.devices || next.emqx !== this.registry.emqx) {
          const enrolling = next.devices !== this.registry.devices;
          this.save(next);
          if (enrolling) this.invite = undefined;
        }
        clearTimeout(timer);
        for (const prior of this.peers)
          if (prior.device === grant) {
            prior.device = undefined;
            prior.socket.terminate();
          }
        peer.device = grant;
        return peer.send({
          type: "ready",
          host: {
            id: grant.id,
            name: hostname().slice(0, 80),
            secret: grant.secret,
            endpoints: this.endpoints(),
            emqx,
          },
        });
      }
      if (msg.type === "ping") return peer.send({ type: "pong" });
      if (msg.type === "artifact-next") {
        if (transfer && msg.id === transfer.id && msg.offset === transfer.offset) return sendPart();
        return;
      }
      if (msg.type === "logout") {
        this.revoke(peer.device.id);
        return;
      }
      if (msg.type !== "rpc") return fail();
      void answer(msg, peer.device).catch(fail);
    };
    socket.on("message", (data, binary) => {
      if (!Buffer.isBuffer(data) || ++reads > 32) return fail();
      incoming = incoming
        .then(() => receive(data, binary))
        .then(() => {
          reads--;
        })
        .catch(fail);
    });
  }
}
