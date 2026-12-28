// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { channel, decode64, ephemeral } from "./protocol.js";
const prefix = "mymate://pair#";
const hostedPath = /^\/ade\/[0-9a-f]{64}\/connect$/;
const hostedRoute = (url) => hostedPath.test(new URL(url).pathname);
function validEndpoint(s) {
  if (typeof s !== "string" || s.length > 400) return false;
  try {
    const url = new URL(s);
    return (
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      (url.pathname === "/ade/connect" || (url.protocol === "wss:" && hostedPath.test(url.pathname))) &&
      (url.protocol === "wss:" ||
        (url.protocol === "ws:" &&
          url.port &&
          /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(
            url.hostname
          ) &&
          /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname)))
    );
  } catch {
    return false;
  }
}
// Keep broker credentials bound to a canonical TLS endpoint and to one role.
// A malformed optional route never disables an otherwise valid pairing.
const brokerURL = /^wss:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+emqxsl\.(?:cn|com):8084\/mqtt$/;
function emqxConfig(config, invitation) {
  if (!config) return;
  const { url, room, slot, username, password } = config;
  if (
    typeof url !== "string" || url.length > 269 || !brokerURL.test(url) ||
    typeof room !== "string" || !/^[a-f0-9]{16}$/.test(room) ||
    typeof slot !== "string" || !(invitation ? slot === "join" : /^p(?:[01]\d|2[0-3])$/.test(slot)) ||
    username !== "ade_" + room + "_" + slot ||
    typeof password !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(password)
  ) return;
  return { url, room, slot, username, password };
}
export function validateHost(host, invitation = false) {
  if (
    !host ||
    !/^[a-f0-9-]{36}$/.test(host.id) ||
    !/^[a-zA-Z0-9_-]{43}$/.test(host.secret) ||
    typeof host.name !== "string" ||
    !host.name.trim() ||
    host.name.length > 80 ||
    !Array.isArray(host.endpoints) ||
    !host.endpoints.length ||
    host.endpoints.length > 12 ||
    !host.endpoints.every(validEndpoint)
  )
    throw Error("电脑连接信息无效，请重新扫码。");
  const clean = { id: host.id, name: host.name, secret: host.secret, endpoints: [...new Set(host.endpoints)] };
  const emqx = emqxConfig(host.emqx, invitation);
  if (emqx) clean.emqx = emqx;
  return clean;
}
export function targetOf({ host, invite }) {
  if (host) return validateHost(host);
  if (typeof invite !== "string" || !invite.startsWith(prefix)) throw Error("无效的配对链接。");
  const data = JSON.parse(new TextDecoder().decode(decode64(invite.slice(prefix.length))));
  if (data.v !== 1) throw Error("请升级手机 App 后重新配对。");
  return validateHost(data, true);
}

const disconnected = "连接已中断。操作可能已送达，请在恢复后查看任务状态。";
function routeName(endpoint) {
  const { protocol, hostname } = new URL(endpoint);
  if (protocol === "wss:") return "跨网";
  return hostname.startsWith("127.") ? "USB" : "局域网";
}
export class MobileClient {
  constructor(bridge, show, create = (url) => new WebSocket(url), loadEmqx = () => import("./emqx.js")) {
    this.bridge = bridge;
    this.show = show;
    this.create = create;
    this.loadEmqx = loadEmqx;
    this.pending = new Map();
    this.sequence = 0;
    this.attempts = 0;
    this.generation = 0;
    this.stopped = false;
    this.first = true;
    this.sockets = new Set();
    /** @type {(() => void) | undefined} */
    this.onStop = undefined;
    /** @type {any} */
    this.continuity = undefined;
    /** @type {(() => void) | undefined} */
    this.workspaceReady = undefined;
  }
  start() {
    const begin = (raw) => {
      const opening = JSON.parse(raw);
      this.enrolling = !!opening.invite;
      this.host = targetOf(opening);
      this.dial();
      return new Promise((resolve) => {
        this.ready = resolve;
      });
    };
    const rawOpening = this.bridge.opening();
    return typeof rawOpening === "string" ? begin(rawOpening) : Promise.resolve(rawOpening).then(begin);
  }
  subscribe(receive, status) {
    this.receive = receive;
    this.status = status;
    status(!!this.connection);
    return () => {
      this.receive = this.status = undefined;
    };
  }
  send(value) {
    const link = this.connection;
    if (!link) throw Error("正在重新连接电脑，请稍后重试。");
    link.write = link.write
      .then(async () => {
        const data = await link.cipher.seal(value);
        if (link === this.connection) link.socket.send(data);
      })
      .catch(() => link.socket.close());
  }
  rpc(method, body = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      const preview = method === "artifact.preview" || method === "project.read" || method === "attachment.preview";
      const download = method === "artifact.download" || method === "project.download";
      const upload = method === "attachment.upload";
      this.send({ type: "rpc", method, body, id, ...(preview ? { slices: true } : {}) });
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Error(download ? "下载文件超时，请检查连接后重试。" : preview ? "读取文件超时，请检查连接后重试。" : upload ? "上传文件超时，请检查连接后重试。" : "电脑响应超时，请先核对任务状态。"));
      }, method==="live.accept" || method==="git.request" ? 120000 : method==="live.open" ? 65000 : download || preview || upload || method==="artifact.list" ? 60000 : 20000);
      this.pending.set(id, { resolve, reject, timer, preview });
    });
  }
  reset() {
    this.generation++;
    clearTimeout(this.retry);
    clearInterval(this.health);
    clearTimeout(this.probe);
    this.probe = undefined;
    this.probeWaitMs = undefined;
    this.nextRetryAt = undefined;
    const connected = !!this.connection;
    this.connection = undefined;
    this.redeeming = false;
    for (const socket of this.sockets) socket.close();
    this.sockets.clear();
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(Error(disconnected));
    }
    this.pending.clear();
    // Report a transition once, not on every attempt in the backoff loop.
    if (connected) this.status?.(false);
  }
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.reset();
    this.onStop?.();
  }
  // A suspended workbench keeps its UI and pairing, but the Android
  // notification service now owns the network. Never replay pending RPCs.
  suspend() {
    if (this.stopped || this.enrolling || this.suspended) return;
    this.suspended = true;
    this.reset();
  }
  resume() {
    if (!this.suspended || this.stopped) return;
    this.suspended = false;
    this.retryNow();
  }
  retryNow() {
    // A network/visibility event can arrive between redeeming a one-time
    // invitation and saving the grant. Let that exchange finish or time out.
    if (this.stopped || this.redeeming) return;
    this.attempts = 0;
    this.dial();
  }
  wake(probeMs = 8000) {
    if (this.stopped || this.suspended || !this.host) return;
    if (!this.connection) {
      // pageshow, visibilitychange and online often arrive together. Do not
      // restart a fresh handshake once per event.
      const age = Date.now() - this.lastDialAt;
      if (age >= 0 && age < 750) return;
      return this.retryNow();
    }
    if (this.connection.socket?.readyState > 1) return this.retryNow();
    const waitMs = Number.isInteger(probeMs) && probeMs >= 500 && probeMs <= 8000 ? probeMs : 8000;
    // WebView can report a change of network while a working connection
    // still has requests in flight, or keep a dead socket open on resume.
    if (this.probe) {
      // Timers can be frozen while locked, or a fast network-transition probe
      // can supersede a slower visibility probe on a dead NAT path.
      const elapsed = Date.now() - this.probeAt;
      if (elapsed >= waitMs) this.retryNow();
      else if (waitMs < (this.probeWaitMs || 8000)) {
        clearTimeout(this.probe);
        const link = this.connection;
        this.probeWaitMs = waitMs;
        this.probe = setTimeout(() => { if (this.connection === link) this.retryNow(); }, Math.max(200, waitMs - elapsed));
      }
      return;
    }
    const link=this.connection;
    this.probeAt=Date.now();
    this.probeWaitMs=waitMs;
    this.send({ type: "ping" });
    this.probe = setTimeout(() => { if (this.connection===link) this.retryNow(); }, waitMs);
  }
  dial() {
    if (this.stopped || this.suspended) return;
    this.lastDialAt = Date.now();
    this.reset();
    const generation = this.generation;
    this.show(this.first && !this.attempts ? "connecting" : "retrying", this.host.name);
    const { endpoints, emqx } = this.host;
    const hosted = endpoints.filter(hostedRoute);
    const relays = emqx ? [emqx.url, ...hosted] : hosted;
    const routes = emqx ? [emqx.url, ...endpoints] : endpoints;
    const preferred = relays.includes(this.lastRelay) && this.lastRelay !== this.failedRelay
      ? this.lastRelay : relays.find((url) => url !== this.failedRelay) ?? relays[0];
    const denied = new Set();
    let remaining = routes.length,
      winner,
      relayOpened = false,
      rejected = false;
    const lost = () => {
      if (generation !== this.generation || this.stopped) return;
      this.reset();
      // An old LAN address can now belong to another computer. Only an
      // authenticated "revoked" message can retire a saved device grant.
      if (rejected && this.enrolling && (!relays.length || denied.size === relays.length)) {
        this.stop();
        this.show("expired", this.host.name);
        return;
      }
      // Before the first connection the page is a full-screen wait with no
      // workspace to read. Retry sooner so a recovered desktop appears quickly.
      const delay = Math.min(this.first ? 5000 : 15000, 1000 * 2 ** Math.min(4, this.attempts++));
      this.nextRetryAt = Date.now() + delay;
      this.show(rejected ? "unverified" : "offline", this.host.name, undefined, relayOpened);
      this.retry = setTimeout(() => this.dial(), delay);
    };
    const route = async (url) => {
      if (generation !== this.generation || winner) return;
      const startedAt = performance.now();
      const domestic = url === emqx?.url;
      let socket;
      try {
        if (domestic) {
          const { emqxSocket } = await this.loadEmqx();
          // Another route may have authenticated while the adapter loaded.
          if (generation !== this.generation || winner) return;
          socket = emqxSocket(emqx);
        } else socket = this.create(url);
      } catch {
        if (generation !== this.generation || winner) return;
        if (!--remaining) lost();
        return;
      }
      this.sockets.add(socket);
      socket.binaryType = "arraybuffer";
      let pair,
        cipher,
        queue = Promise.resolve(),
        verified = false;
      const secure = url.startsWith("wss:");
      let timeout = setTimeout(() => socket.close(), secure ? 15000 : 5000);
      socket.onclose = async (e) => {
        clearTimeout(timeout);
        // Authenticate any final revocation before interpreting the close code.
        await queue;
        this.sockets.delete(socket);
        if (generation !== this.generation || (winner && winner !== socket)) return;
        if (e.code === 4003 && (!relays.length || relays.includes(url))) {
          denied.add(url);
          rejected = true;
        }
        if (winner === socket && relays.includes(url)) this.failedRelay = url;
        if (winner === socket || !--remaining) lost();
      };
      socket.onerror = () => socket.close();
      socket.onopen = async () => {
        if (generation !== this.generation || winner) return socket.close();
        if (secure) {
          // Mobile DNS/TLS setup and the relay's per-phone data socket have
          // distinct deadlines. A slow TLS upgrade must not consume both.
          clearTimeout(timeout);
          timeout = setTimeout(() => socket.close(), 18000);
          if (relays.includes(url)) {
            relayOpened = true;
            this.show("verifying", this.host.name);
          }
        }
        try {
          pair = await ephemeral();
          if (generation === this.generation && socket.readyState === 1)
            socket.send(JSON.stringify({ v: 1, id: this.host.id, key: pair.key }));
        } catch {
          socket.close();
        }
      };
      const process = async (data) => {
        if (generation !== this.generation || (winner && winner !== socket)) return;
        if (!cipher) {
          if (typeof data !== "string" || data.length > 500) throw Error();
          const hello = JSON.parse(data);
          if (hello.v !== 1) throw Error();
          cipher = await channel("app", pair, hello.key, this.host.id, this.host.secret);
          return;
        }
        if (!(data instanceof ArrayBuffer) || data.byteLength > 32 * 1024 * 1024) throw Error();
        const message = await cipher.open(data);
        if (generation !== this.generation || (winner && winner !== socket)) return;
        if (verified && this.connection && message.type === "revoked") {
          this.stop();
          this.bridge.forget(this.host.id);
          this.show("expired", this.host.name);
          return;
        }
        // onclose waits for this queue. Persist a final authenticated ready
        // even if the network drops while its ciphertext is being opened.
        if (socket.readyState !== 1 && !(verified && message.type === "ready")) return;
        if (!verified) {
          if (message.type !== "challenge") throw Error();
          // Race endpoints only through authenticated discovery. Redeem an invite
          // exactly once, even when both Wi-Fi and the tunnel are reachable.
          verified = true;
          winner = socket;
          this.redeeming = this.enrolling;
          rejected = false;
          for (const candidate of this.sockets) if (candidate !== socket) candidate.close();
          socket.send(await cipher.seal({ type: "auth" }));
          return;
        }
        this.lastSeen = Date.now();
        // Only authenticated replies count. A live renderer or a connected
        // MQTT broker alone is not proof of a working desktop connection.
        if (this.connection && this.lastSeen - (this.lastSignal || 0) >= 8000) {
          this.lastSignal = this.lastSeen;
          this.bridge.linkState?.(true);
        }
        clearTimeout(this.probe);
        this.probe = undefined;
        if (!this.connection) {
          if (message.type !== "ready") throw Error();
          const saved = validateHost(message.host);
          if (!this.enrolling && saved.id !== this.host.id) throw Error();
          // The signed ready message defines the only endpoints we may keep.
          // Use their order as the preference in Android's encrypted vault.
          const current = saved.endpoints.filter(hostedRoute);
          const index = current.indexOf(url);
          const last = index >= 0 ? url : relays.find((item) => current.includes(item));
          if (last && current.length > 1)
            saved.endpoints = [last, ...saved.endpoints.filter((item) => item !== last)];
          const savedResult = this.bridge.save(JSON.stringify(saved));
          if (!(savedResult instanceof Promise ? await savedResult : savedResult)) {
            if (this.enrolling && socket.readyState === 1) socket.send(await cipher.seal({ type: "logout" }));
            this.stop();
            this.show("storage", saved.name);
            return;
          }
          clearTimeout(timeout);
          this.host = saved;
          this.lastRelay = relays.includes(url) ? url : undefined;
          this.failedRelay = undefined;
          this.enrolling = false;
          this.redeeming = false;
          if (socket.readyState !== 1) return;
          this.connection = { socket, cipher, write: Promise.resolve(), emqx: domestic, hasEmqx: !!saved.emqx,
            line: index + 1, count: current.length, elapsed: Math.round(performance.now() - startedAt) };
          this.attempts = 0;
          this.first = false;
          this.health = setInterval(() => {
            // The desktop tracks inbound MQTT traffic per phone. A busy
            // response stream alone does not tell it this phone is alive.
            if (domestic || Date.now() - this.lastSeen > 14000) this.wake();
          }, 18000);
          this.show("online", saved.name, domestic ? "国内中继" : routeName(url));
          this.status?.(true);
          this.ready?.();
          this.ready = undefined;
          return;
        }
        if (message.type === "event") {
          this.receive?.(message.event);
          return;
        }
        if (message.type === "artifact-part") {
          const call = this.pending.get(message.id);
          if (!call?.preview) return;
          const { part, total, offset } = message;
          if (!Number.isSafeInteger(total) || total > 24 * 1024 * 1024 ||
              (call.total && call.total !== total) || offset !== (call.offset || 0) ||
              typeof part !== "string" || !part.length || part.length > 512 * 1024 ||
              offset + part.length >= total) throw Error();
          (call.parts ??= []).push(part);
          call.total = total;
          call.offset = offset + part.length;
          this.send({ type: "artifact-next", id: message.id, offset: call.offset });
          return;
        }
        if (message.type === "result") {
          const call = this.pending.get(message.id);
          if (!call) return;
          if (!message.error && call.parts) {
            if (typeof message.data?.content !== "string" || message.data.encoding !== "base64" ||
                message.data.content.length + call.offset !== call.total) throw Error();
            call.parts.push(message.data.content);
            message.data.content = call.parts.join("");
          }
          clearTimeout(call.timer);
          this.pending.delete(message.id);
          if (message.error) call.reject(Object.assign(Error(message.error), {
            hostRejected: true,
            ...(typeof message.status === "number" ? { status: message.status } : {}),
          }));
          else call.resolve(message.data);
        }
      };
      socket.onmessage = (e) => {
        queue = queue.then(() => process(e.data)).catch(() => socket.close());
      };
    };
    // First pairing races the authenticated challenges, without sending any
    // prompt or redeeming twice. On reconnect give the last good route a
    // short head start, rotating away from an interrupted live connection.
    const hasLAN = endpoints.some((url) => routeName(url) === "局域网");
    for (const url of routes) {
      const name = routeName(url);
      const directDelay = name === "USB" && hasLAN ? 300 : 0;
      const delay = relays.includes(url)
        ? (this.enrolling || url === preferred ? 0 : 420)
        : hosted.length ? 1500 + directDelay : name === "跨网" ? 450 : directDelay;
      setTimeout(() => route(url), delay);
    }
  }
}

function offlineMessage(host, relayOpened) {
  if (host.emqx || host.endpoints.some(hostedRoute))
    return relayOpened
      ? "已连到中继，尚未完成电脑端验证。请保持桌面端运行，手机正在重试。"
      : "暂时无法连接扫码中继，正在重试。请检查手机网络，并确认桌面端显示「已连接中继」。";
  if (host.endpoints.some((url) => routeName(url) === "跨网"))
    return "无法连接电脑，正在重试。请确认桌面端和跨网服务仍在运行。临时地址变更后需重新配对。";
  if (host.endpoints.some((url) => routeName(url) === "局域网"))
    return "此连接仅支持局域网或 USB。使用手机流量时，请在电脑端开启「扫码远程」并扫描新码。正在重试。";
  return "只保存了 USB 地址。请检查 USB 转发，或在电脑端开启「扫码远程」并扫描新码。";
}

const relayReasons = new Map([
  ["tls", "手机无法验证中继的安全连接。请检查系统时间和当前网络的证书设置。"],
  ["dns", "手机无法解析中继域名。请检查网络或切换到其他网络。"],
  ["proxy", "手机网络代理未能连到中继。请检查网络代理或切换网络。"],
  ["timeout", "手机连接中继超时。请切换网络重试。"],
  ["reset", "手机到中继的连接被中途断开。请检查当前网络是否支持 WebSocket。"],
  ["network", "手机没有网络连接。请恢复网络。"],
  ["host", "中继暂时找不到这台电脑。请确认桌面端显示「已连接中继」。"],
  ["busy", "中继暂时限制了连接。请稍后再试。"],
]);

const shortRelayReasons = new Map([
  ["tls","中继证书未通过验证"], ["dns","中继域名解析失败"], ["proxy","网络代理连接失败"],
  ["timeout","连接中继超时"], ["reset","中继连接被断开"], ["network","手机网络离线"],
  ["host","中继找不到电脑"], ["busy","中继繁忙"],
]);

export function nativeClient(bridge) {
  const shell = document.getElementById("shell");
  let panel, strip, longWait, lastFailure, phase, workspace, retryTicker, locked = false;
  let lastReconnectReason, linkSummary, shortReason, prolonged = false;
  function showLinkSummary(state, route) {
    if (!linkSummary) {
      linkSummary = document.createElement("div");
      linkSummary.className = "mobile-link-summary";
      linkSummary.setAttribute?.("role", "status");
      document.getElementById("top")?.before?.(linkSummary);
    }
    const safeRoute = ["USB", "局域网", "跨网", "国内中继"].includes(route) ? route : "未知线路";
    linkSummary.hidden = state !== "online";
    linkSummary.textContent = `连接正常 · ${safeRoute}` +
      (lastReconnectReason ? ` · 上次重连：${lastReconnectReason}` : "");
  }
  // The full-screen wait must say that it retries on its own. A static
  // failure text with a button reads as a dead end.
  function showRetry() {
    const note = panel?.querySelector(".retry-note");
    const left = Math.ceil(((client.nextRetryAt || 0) - Date.now()) / 1000);
    const waiting = !!note && (phase === "offline" || phase === "unverified") && left > 0;
    if (note) {
      note.textContent = waiting ? left + " 秒后自动重试" : "";
      note.hidden = !waiting;
    }
    if (!waiting) {
      clearInterval(retryTicker);
      retryTicker = undefined;
    } else if (!retryTicker) retryTicker = setInterval(showRetry, 1000);
  }
  function clearStrip() {
    clearTimeout(longWait);
    strip?.remove();
    strip = shortReason = undefined;
    prolonged = false;
  }
  function lock(terminal) {
    locked = true;
    shell.hidden = true;
    clearStrip();
    if (terminal) {
      clearInterval(retryTicker);
      retryTicker = undefined;
    }
    window.dispatchEvent(terminal
      ? new CustomEvent("ade-locked", { detail: { terminal: true } })
      : new Event("ade-locked"));
    /** @type {HTMLDialogElement | null} */ (document.getElementById("modal"))?.close();
    if (!terminal) return;
    workspace = undefined;
    delete document.body.dataset.link;
    delete document.body.dataset.computer;
    for (const id of ["page", "rail", "top", "modal", "toast"]) document.getElementById(id)?.replaceChildren();
  }
  function switchComputer() {
    client.stop();
    bridge.home();
  }
  function renderReason() {
    if (!strip) return;
    const detail = navigator.onLine === false ? "手机网络离线" : shortReason;
    strip.querySelector("p").textContent = (prolonged ? "仍在重连" : "正在自动重连") +
      (detail ? " · " + detail : prolonged ? "，请检查网络和电脑" : "…");
  }
  function reconnect(relayOpened) {
    if (phase === "verifying" || relayOpened) shortReason = "已连中继，等待电脑验证";
    else if (phase === "offline" && !shortReason) {
      const host = client.host;
      shortReason = host.emqx || host.endpoints.some(hostedRoute) ? "中继连接中断"
        : host.endpoints.some(url => routeName(url) === "跨网") ? "请检查电脑和跨网服务"
        : host.endpoints.some(url => routeName(url) === "局域网") ? "请检查局域网或 USB"
        : "请检查 USB 转发";
    }
    if (strip) return renderReason();
    // A sibling of the header participates in the main flex column. Keep
    // this node, the conversation, and the focused composer across attempts.
    strip = document.createElement("div");
    strip.className = "mobile-reconnect";
    strip.innerHTML = '<p role="status">正在自动重连…</p><button type="button" class="retry">立即重试</button><button type="button" class="switch">切换电脑</button>';
    /** @type {HTMLElement} */ (strip.querySelector(".retry")).onclick = () => client.retryNow();
    /** @type {HTMLElement} */ (strip.querySelector(".switch")).onclick = switchComputer;
    document.getElementById("top").before(strip);
    renderReason();
    longWait = setTimeout(() => { prolonged = true; renderReason(); }, 15000);
  }
  const client = new MobileClient(bridge, (state, name, route, relayOpened) => {
    phase = state;
    if (state === "offline") lastReconnectReason = navigator.onLine === false ? "网络离线" : "连接中断";
    if (state === "unverified") lastReconnectReason = "等待电脑授权确认";
    if (state === "online" || state === "offline" || state === "retrying" || state === "unverified") showLinkSummary(state, route);
    if (state === "online" || state === "verifying" || state === "connecting") lastFailure = undefined;
    if (state === "online") {
      client.continuity?.connection(true);
      clearStrip();
      locked = false;
      shell.hidden = false;
      panel?.remove();
      panel = undefined;
      showRetry();
      document.body.classList.add("mobile-app");
      const { line, count } = client.connection;
      document.body.dataset.link = line && count > 1 ? route + " " + line : route;
      document.body.dataset.computer = name;
      return;
    }
    delete document.body.dataset.link;
    if (state === "offline" || state === "retrying") client.continuity?.connection(false);
    if (state === "unverified" && !locked) lock(false);
    if (!locked && workspace && workspace === client.host.id) {
      reconnect(relayOpened);
      return;
    }
    // A first connection has no workspace yet. A failed authorization check
    // stays locked through every retry until an authenticated ready arrives.
    shell.hidden = true;
    if (!panel) {
      panel = document.createElement("div");
      panel.className = "mobile-link";
      panel.innerHTML =
        '<section><img src="./logo.svg" width="40" alt=""><h2></h2><p role="status"></p><div><button class="soft">切换电脑</button><button class="primary">立即重试</button></div><p class="retry-note" hidden></p></section>';
      /** @type {HTMLElement} */ (panel.querySelector(".soft")).onclick = switchComputer;
      /** @type {HTMLElement} */ (panel.querySelector(".primary")).onclick = () => client.retryNow();
      document.body.append(panel);
    }
    panel.querySelector("h2").textContent = name || "My Mate ADE";
    if (!locked && !client.enrolling) client.continuity?.offer(panel);
    else panel.querySelector(".read-copy")?.remove?.();
    if (state === "offline" && (!lastFailure || relayOpened)) lastFailure = offlineMessage(client.host, relayOpened);
    panel.querySelector("p").textContent = {
      connecting: client.host.emqx || client.host.endpoints.filter(hostedRoute).length > 1
        ? "正在选择可用的中继线路…" : "正在安全连接电脑…",
      verifying: "已连到中继，正在验证电脑…",
      retrying: lastFailure || "正在恢复连接…",
      offline: lastFailure,
      unverified: "暂时无法确认电脑授权，正在自动重试。如果电脑已撤销授权，请点「切换电脑」后重新扫码。",
      expired: client.enrolling
        ? "配对邀请已失效或已使用，请在电脑上生成新码后重新扫码。"
        : "电脑已撤销此设备的授权，请返回电脑列表重新扫码。",
      storage: "无法保存设备凭据，请返回后再试。",
    }[state];
    panel.querySelector(".primary").hidden = ["connecting", "verifying", "retrying", "storage", "expired"].includes(state);
    showRetry();
  });
  client.workspaceReady = () => {
    if (client.connection) workspace = client.host.id;
  };
  const lifetime = new AbortController();
  const options = { signal: lifetime.signal };
  client.onStop = () => { lifetime.abort(); lock(true); };
  window.addEventListener("ade-monitor-suspend", () => client.suspend(), options);
  window.addEventListener("ade-monitor-resume", () => client.resume(), options);
  const probeOnResume = () => {
    const age = Date.now() - client.lastSeen;
    if (client.connection && (age < 0 || age > 30000)) {
      lastReconnectReason = "主机回复已超时，正在确认连接";
      client.wake(1800);
    } else client.wake();
  };
  window.addEventListener("ade-foreground", probeOnResume, options);
  window.addEventListener("ade-relay-error", (/** @type {any} */ { detail }) => {
    const message = relayReasons.get(detail);
    if (!message || (!panel && !strip) || !["connecting", "retrying", "offline"].includes(phase) ||
        !(client.host?.emqx || client.host?.endpoints.some(hostedRoute))) return;
    if (strip) {
      lastReconnectReason = shortReason = shortRelayReasons.get(detail);
      renderReason();
    } else panel.querySelector("p").textContent = lastFailure = message + " 正在自动重试。";
  }, options);
  window.addEventListener("online", () => { shortReason = undefined; renderReason(); client.wake(); }, options);
  const networkChanged = () => {
    lastReconnectReason = "网络已切换，正在快速重连";
    shortReason = undefined;
    renderReason();
    client.wake(1800);
  };
  window.addEventListener("ade-network-change", networkChanged, options);
  /** @type {any} */ (globalThis.navigator)?.connection?.addEventListener?.("change", networkChanged, options);
  window.addEventListener("offline", () => {
    lastReconnectReason = "网络离线";
    renderReason();
    if (client.connection) client.wake();
  }, options);
  const wakeVisible = () => {
    if (!document.hidden) probeOnResume();
  };
  document.addEventListener("visibilitychange", wakeVisible, options);
  document.addEventListener("resume", wakeVisible, options);
  window.addEventListener("pageshow", event => { if (event.persisted) wakeVisible(); }, options);
  return client;
}
