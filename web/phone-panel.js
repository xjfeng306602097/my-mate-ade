// @ts-check
// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { icon } from "./icons.js";
import { btn, esc } from "./views.js";

const phoneModes = { lan: "同一 Wi-Fi", relay: "固定中继", quick: "临时跨网", custom: "固定域名" };
/** @param {string | number} value */
const phoneTime = (value) =>
  new Date(value).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });

/** @type {((op: string, key?: string) => Promise<void>) | null} */
let phoneCommand = null;
/** @type {any} */
let appInvite = null;
/** @type {any} */
let pair = null;
let inviteRevision = 0;

/** @param {boolean} upgrade */
function remoteSetup(upgrade) {
  return `<div class="phone-pairing">
    <div><strong>扫码远程</strong><small>支持 4G/5G 与 Wi-Fi · 端到端加密</small></div>
    ${btn("phone-remote", upgrade ? "切换到扫码远程" : "开启并生成二维码", "phone", "primary")}
  </div>`;
}

/**
 * @param {string} mode
 * @param {boolean} available
 * @param {string} address
 * @param {string} relayHost
 * @param {boolean} hosted
 * @param {boolean | undefined} expanded
 */
function mobileSetup(mode, available, address, relayHost, hosted, expanded) {
  const quick = mode === "quick";
  const disabled = (quick && !available) || (mode === "relay" && !relayHost);
  const options = Object.entries(phoneModes)
    .filter(([key]) => !hosted || key !== "relay")
    .map(([key, name]) => btn("phone-mode", name, "", "", `data-id="${key}" aria-pressed="${key === mode}"`))
    .join("");
  /** @type {Record<string, string>} */
  const hints = {
    lan: "仅限局域网或 USB，手机流量无法使用此码。手机须能访问电脑的 TCP 6386 端口。",
    relay: "电脑和手机主动连接同一个固定中继，无需开放电脑的公网端口。中继能看到连接元数据，任务内容在设备之间加密。开启后会随桌面端恢复。",
    quick:
      "开启后，Cloudflare 临时隧道仅转发端到端加密的 App 数据。退出桌面端或关闭连接后地址失效，下次需手动开启并重新扫码。",
    custom:
      "请将 HTTPS 域名反向代理至 127.0.0.1:6386 并开启 WebSocket 支持。下次启动桌面端会恢复连接，可随时关闭。",
  };
  const hint = hints[mode] || "";
  const manual = `<div class="phone-modes" role="group" aria-label="选择连接方式">${options}</div>
    <p>${hint}</p>
    ${mode === "relay" ? (relayHost ? `<p class="phone-route">中继服务器 · ${esc(relayHost)}</p>` : '<p class="phone-info">当前未启用托管公网中继（可能是系统密钥服务不可用或已覆盖配置）。可选「同一 Wi-Fi」或「临时跨网」，也可用 <code>ade relay set https://relay.example.com</code> 绑定自建 Worker。使用固定令牌的中继需同时配置 MY_MATE_ADE_RELAY_URL 和 MY_MATE_ADE_RELAY_TOKEN。</p>') : ""}
    ${mode === "custom" ? `<label for="app-origin">HTTPS 地址</label><input type="url" class="field" id="app-origin" value="${esc(address)}" placeholder="https://ade.example.com" autocomplete="off">` : ""}
    ${quick && !available ? '<p class="phone-info">缺少 cloudflared 组件，请在 ADE 项目目录运行 <code>npm run setup:tunnel</code>。安装后会自动检测。</p>' : ""}
    ${hosted ? "" : `<p class="phone-permission">${icon("shield", 16)}配对的手机能查看会话、使用已授权的项目目录和模型额度。请只连接自己的设备。</p>`}
    <div class="phone-buttons">${btn(mode === "lan" ? "phone-local" : "phone-connect", mode === "lan" ? "仅生成局域网码" : quick ? "开启临时隧道并生成二维码" : "开启并生成二维码", "phone", hosted ? "soft" : "primary", disabled ? "disabled" : "")}</div>`;
  if (!hosted) return manual;
  return `${remoteSetup(false)}
    <details id="phone-advanced" ${expanded ? "open" : ""}>
      <summary>高级连接方式</summary>${manual}
    </details>`;
}

/**
 * @param {any} mobile
 * @param {any} invite
 * @param {string} hint
 * @param {boolean} pending
 */
function runningMobile(mobile, invite, hint, pending) {
  const modules = invite?.qrModules;
  const scale = window.devicePixelRatio || 1;
  const side = modules ? (modules * Math.max(1, Math.round((310 * scale) / modules))) / scale : 284;
  const routes = mobile.endpoints.map((/** @type {string} */ value) => new URL(value));
  const remote = routes.find((/** @type {URL} */ u) => u.protocol === "wss:");
  const local = routes.filter((/** @type {URL} */ u) => u.protocol === "ws:" && u.hostname !== "127.0.0.1");
  const hosted = mobile.mode === "relay" && mobile.relayHosted;
  const modeLabel = /** @type {Record<string, string>} */ (phoneModes)[mobile.mode] || "";
  const title = hosted ? "扫码远程" : remote ? modeLabel : local.length ? phoneModes.lan : "仅本机";
  const waiting = mobile.mode === "relay" && !mobile.relayOnline;
  const direct = mobile.mode === "lan" && mobile.relayHosted;
  const lines = hosted && mobile.relayRoutes?.length ? `<div class="relay-lines" aria-label="中继状态">
    ${mobile.relayRoutes.map((/** @type {any} */ r, /** @type {number} */ index) => {
      const tag = r.emqx ? "EMQX" : (/\.workers\.dev$/i.test(String(r.host || "")) ? "CF-" + (index + 1) : "WSS-" + (index + 1));
      return `<span class="${r.online ? "ready" : ""}" title="${esc(r.problem || r.host)}">● ${tag} ${r.online ? "在线" : "重连中"}</span>`;
    }).join("")}</div>` : "";
  const heading = `<div class="phone-line">
    <strong class="${waiting ? "warn" : "phone-online"}">${esc(title)} · ${waiting ? "等待中继连接" : mobile.mode === "relay" ? "已连接中继" : "已开启"}</strong>
    ${btn("phone-disconnect", "关闭 App 连接", "", "soft")}</div>${lines}`;
  if (mobile.legacyLan)
    return `${heading}
      <p class="phone-info">当前仅支持局域网或 USB。使用手机流量时，请切换到扫码远程。</p>
      ${remoteSetup(true)}
      <details><summary>高级选项</summary>
        <p>保留原来的直连方式。局域网码无法通过手机流量连接。</p>
        ${btn("phone-local", "仅生成局域网码", "phone", "soft")}
      </details>`;
  if (hosted && waiting && !invite?.allowLocal)
    return `${heading}<p class="phone-info" role="status">正在连接 My Mate 中继，电脑会自动重试。${pending || invite ? "连上后会自动显示二维码。" : ""}</p>
      ${pending || invite ? "" : btn("phone-invite", "连接后生成二维码", "phone", "primary")}
      ${btn("phone-mixed", "生成含局域网地址的兼容码", "phone", "soft")}`;
  const route = hosted ? (mobile.relayRoutes?.some((/** @type {any} */ r) => r.emqx) ? "私有 EMQX + Cloudflare · 端到端加密" : "My Mate 免费公测中继（不保证 SLA，建议自建；国内网络可按手册自建私有 EMQX）· 端到端加密") : remote
    ? (mobile.mode === "quick" ? "临时地址在关闭后失效" : mobile.mode === "relay" ? "固定中继" : "固定域名") +
      " · " +
      remote.host
    : local.length
      ? "局域网 · " + local.map((/** @type {URL} */ u) => u.host).join(" · ")
      : "未检测到局域网地址。请检查电脑网络，或使用 USB 调试并执行 adb reverse tcp:6386 tcp:6386。";
  const actions = invite
    ? btn("phone-copy", "复制配对链接", "copy", "soft") + btn("phone-invite", "换码", "retry", "quiet")
    : btn("phone-invite", direct ? "生成局域网码" : "生成配对二维码", "phone", direct ? "soft" : "primary");
  return `${heading}
    ${waiting ? `<p class="phone-info">电脑会自动重试。${hosted ? "可用兼容码尝试同一 Wi-Fi 或 USB 连接。" : "请检查中继地址、服务状态和主机令牌。"}</p>` : ""}
    ${direct ? `<div class="phone-line"><p>此模式仅支持局域网或 USB，手机流量不可用。</p>${btn("phone-remote", "切换到扫码远程", "phone", "primary")}</div>` : ""}
    ${
      invite
        ? `<div class="phone-scan">
      <img style="width:${side}px;height:${side}px" src="${esc(invite.qr)}" alt="一次性手机配对二维码">
      <div><strong>${invite.allowLocal ? "兼容码 · 中继 + 局域网" : "使用 My Mate ADE 扫码配对"}</strong>
      <small>一次性有效 · ${phoneTime(invite.expires_at)} 过期</small>
      <div class="phone-buttons">${actions}</div>
      <span id="copy-result" role="status"></span>
      <input id="invite-link" class="field" aria-label="手动复制配对链接" readonly hidden></div>
    </div>`
        : `<div class="phone-line"><p>${esc(hint || "已配对手机可直接重连")}</p>${actions}</div>`
    }
    <details class="relay-fallback"><summary>? 线路与排障说明</summary>
      <p>${esc(route)}</p>
      ${hosted && invite && !invite.allowLocal ? `<p>若跨网中继受阻，同一 Wi-Fi 下可换用含局域网地址的兼容码。</p>${btn("phone-mixed", "换成兼容码", "phone", "soft")}` : ""}
    </details>`;
}

/** @param {any} mobile */
function androidInstall(mobile) {
  const { apkInfo: info, apkDownload: download } = mobile;
  if (!info && !download) return "";
  const name = download?.filename || info?.filename || "";
  const debug = name.endsWith("-debug.apk");
  const label = info?.issue ? "安装包校验未通过" : download ? "同一 Wi-Fi 扫码下载" : name ? "已带安装包" : "获取安装包";
  const details = info?.issue ? `<p class="warn">${esc(info.issue)} 请放入当前桌面构建配套的 APK 和同名 .sha256 校验文件。现有配对不受影响。</p>` : download
    ? `<div class="phone-scan">
        <img style="width:148px;height:148px" src="${esc(download.qr)}" alt="Android APK 局域网直下二维码">
        <div><strong>${esc(name)}</strong>
        <small>在可信 Wi-Fi 下用手机系统相机扫码下载 APK，避免微信追加 .apk.1 后缀。安装后打开 ADE 扫上方配对码。</small>
        <p><code>${esc(download.url)}</code></p></div>
      </div>`
    : name
      ? `<p>${esc(name)} 已就绪。${mobile.enabled ? "未检测到局域网地址，请将手机与电脑接入同一 Wi-Fi。" : "将手机与电脑接入同一 Wi-Fi，开启上方连接后即可扫码下载。"}</p>`
      : `<p>未找到 v${esc(info.version)} 的 APK。请从桌面版的同一发布渠道获取 <code>My-Mate-ADE-${esc(info.version)}-release.apk</code>，核对发布方的 SHA-256 后直接在手机安装。</p>
        <p>也可将配套 APK 和同名 .sha256 文件放到 Windows 或 Linux 桌面程序旁边，保留原文件名，开启连接后扫码下载。若发布方未提供 APK，可使用下方「浏览器与 USB 配对」。</p>`;
  return `<details class="relay-fallback"><summary>安装 Android 客户端 · ${label}</summary>
    ${details}${info?.source_fingerprint ? '<p>Android 构建 <code>' + esc(info.source_fingerprint.slice(0, 12)) + '</code> · 已与主机核对</p>' : ""}${debug ? '<p class="warn">这是调试版，请仅安装来自可信发布方、签名与原版本一致的 APK。</p>' : ""}
  </details>`;
}

/**
 * @param {any[]} devices
 * @param {boolean} app
 */
function phoneDevices(devices, app) {
  return devices
    .map(
      (d) => `<div class="phone-line">
    <div class="phone-device">${icon("phone", 16)}
      <span>${esc(d.name)}</span>
      ${app ? `<small class="${d.online ? "phone-online" : ""}">${d.online ? "在线" : "离线"}</small>` : ""}
    </div>
    ${btn(app ? "phone-forget" : "phone-revoke", "撤销", "", "danger", `data-id="${esc(d.id)}" aria-label="撤销 ${esc(d.name)} 的授权"`)}
  </div>`
    )
    .join("");
}

/** @param {any} p */
function browserSetup(p) {
  if (!p.enabled)
    return `<p>浏览器入口仅监听 127.0.0.1:6385。USB 调试可留空，跨网需自行配置保留 Host 的 HTTPS 代理。</p>
    <label for="origin">HTTPS 代理地址（可选）</label>
    <input id="origin" class="field" placeholder="https://ade.example.com" autocomplete="off">
    ${btn("phone-start", "开启浏览器访问", "phone", "soft")}`;
  return `<p>浏览器中打开 <code>${esc(p.url)}</code> 并输入配对码。关闭此入口或退出桌面端后浏览器配对失效。</p>
    ${p.origin.startsWith("http:") ? "<p>USB 调试需执行 <code>adb reverse tcp:6385 tcp:6385</code></p>" : ""}
    ${pair ? `<strong class="code">${esc(pair.code)}</strong><small>仅限一次 · ${phoneTime(pair.expires_at)} 过期</small>` : ""}
    <div class="phone-buttons">${btn("phone-issue", pair ? "更换配对码" : "生成配对码", "retry", "soft")}
    ${btn("phone-stop", "关闭浏览器访问", "", "soft")}</div>
    ${phoneDevices(p.devices, false)}`;
}

/**
 * @param {{ desktop: boolean, rpc: (m: string, b?: any) => Promise<any>, dialog: (t: string, h: string) => void, modal: HTMLDialogElement, $: (id: string) => any, notify: (m: string) => void }} ctx
 * @param {string} [command]
 * @param {string} [id]
 */
export async function openPhoneDialog(ctx, command = "status", id) {
  const { desktop, rpc, dialog, modal, $, notify } = ctx;
  if (!desktop) return;
  if (command !== "status") return phoneCommand?.(command, id);
  dialog(
    "手机连接",
    `<div id="phone-panel">
    <div id="phone-app">正在读取连接状态…</div>
    <div id="phone-installer"></div>
    <p id="phone-error" class="warn" role="alert"></p>
    <section id="phone-devices"></section>
    <div class="phone-buttons">${btn("desk", "项目工作台与手机权限", "layers", "soft", 'data-tab="devices"')}${btn("background", "关闭窗口，后台运行", "monitor", "quiet")}</div>
    <details><summary>浏览器与 USB 配对 <small id="browser-state"></small></summary>
      <div id="phone-browser"></div></details>
  </div>`
  );
  const panel = $("phone-panel");
  const current = () => panel.isConnected && modal.open;
  /** @type {any} */
  let status;
  let mode = "lan",
    address = "",
    hint = "",
    issueOnReady = false,
    busy = "",
    version = 0;
  const previous = new Map();
  /**
   * @param {string} name
   * @param {any[]} fields
   * @param {() => string} html
   */
  function section(name, fields, html) {
    const key = JSON.stringify(fields);
    if (previous.get(name) === key) return;
    $(name).innerHTML = html();
    previous.set(name, key);
  }
  function paint() {
    const { mobile: m } = status;
    if (m) {
      if (
        appInvite &&
        (!m.enabled ||
          Date.parse(m.expires_at) !== Date.parse(appInvite.expires_at) ||
          Date.parse(appInvite.expires_at) <= Date.now())
      ) {
        hint = Date.parse(appInvite.expires_at) <= Date.now() ? "配对码已过期。" : "此配对码已使用或失效。";
        appInvite = null;
      }
      const starting = m.starting || busy === "connect" || busy === "upgrade";
      section(
        "phone-app",
        [
          m.enabled,
          starting,
          m.mode,
          mode,
          mode === "quick" && m.tunnelAvailable,
          m.relayHost,
          m.relayHosted,
          m.relayOnline,
          m.relayRoutes,
          m.legacyLan,
          issueOnReady,
          m.endpoints,
          appInvite?.expires_at,
          inviteRevision,
          hint,
        ],
        () => {
          address = $("app-origin")?.value ?? address;
          if (busy === "upgrade")
            return '<p role="status">正在开启中继，现有局域网连接会保留。</p>';
          if (starting)
            return `<div class="phone-line"><p>正在建立连接，请稍候…</p>${btn("phone-disconnect", "取消连接", "", "soft")}</div>`;
          return m.enabled
            ? runningMobile(m, appInvite, hint, issueOnReady)
            : mobileSetup(mode, m.tunnelAvailable, address, m.relayHost, m.relayHosted, $("phone-advanced")?.open);
        }
      );
      section("phone-installer", [m.enabled, m.apkInfo, m.apkDownload?.url], () => androidInstall(m));
      section("phone-devices", [m.devices], () =>
        m.devices.length
          ? `<strong>已授权的 App 设备 · ${m.devices.length}</strong><small>关闭连接会保留授权，撤销后需重新扫码。</small>${phoneDevices(m.devices, true)}`
          : ""
      );
    } else $("phone-app").textContent = "请重启新版桌面端以使用 App 配对。";
    if (
      !status.enabled ||
      (pair &&
        (Date.parse(pair.expires_at) <= Date.now() || status.devices.some((/** @type {any} */ d) => !pair.before.has(d.id))))
    )
      pair = null;
    section("phone-browser", [status.enabled, status.url, status.devices, pair?.expires_at], () => {
      $("browser-state").textContent = status.enabled ? "已开启" : "";
      return browserSetup(status);
    });
  }
  async function refresh() {
    const ticket = ++version;
    try {
      const next = await rpc("phone.status");
      if (!current() || ticket !== version) return;
      if (next.mobile?.error !== status?.mobile?.error)
        $("phone-error").textContent = next.mobile?.error || "";
      status = next;
      const m = next.mobile;
      if (!m?.enabled || !m.relayHosted || m.mode !== "relay") issueOnReady = false;
      if (issueOnReady && m?.relayOnline && !m.starting && !busy) {
        issueOnReady = false;
        await phoneCommand?.("invite");
        return;
      }
      paint();
    } catch (error) {
      if (current() && ticket === version) $("phone-error").textContent = /** @type {any} */ (error)?.message;
    }
  }
  phoneCommand = async (op, key) => {
    if (!current() || !status || (busy && !(busy === "connect" && op === "disconnect"))) return;
    $("phone-error").textContent = "";
    if (op === "mode" && key && Object.hasOwn(phoneModes, key)) {
      mode = key;
      paint();
      return;
    }
    if (op === "copy" && appInvite && $("copy-result")) {
      const invite = appInvite;
      try {
        await navigator.clipboard.writeText(invite.link);
        if (current() && invite === appInvite && $("copy-result")) $("copy-result").textContent = "已复制，请妥善保管。";
      } catch {
        if (current() && invite === appInvite && $("invite-link")) {
          const field = $("invite-link");
          field.value = invite.link;
          field.hidden = false;
          field.select();
          $("copy-result").textContent = "请按 Ctrl+C 复制。";
        }
      }
      return;
    }
    const origin = $("app-origin")?.value.trim();
    const selected = op === "remote" ? "relay" : op === "local" ? "lan" : op === "connect" ? mode : null;
    if (selected === "custom" && !origin) return notify("请先填写 HTTPS 地址。");
    const ticket = ++version;
    busy = selected && !status.mobile?.enabled ? "connect" : op === "remote" ? "upgrade" : op;
    paint();
    try {
      if (selected) {
        await rpc("phone.mobileStart", { mode: selected, origin: selected === "custom" ? origin : undefined });
        if (ticket !== version || !current()) return;
        appInvite = null;
        hint = "";
        issueOnReady = selected === "relay" && !!status.mobile?.relayHosted;
      }
      if (op === "disconnect") {
        issueOnReady = false;
        await rpc("phone.mobileStop");
        appInvite = null;
        hint = "";
        mode = "lan";
      }
      if (op === "invite" && status.mobile?.mode === "relay" && status.mobile.relayHosted && !status.mobile.relayOnline)
        issueOnReady = true;
      if (op === "mixed") issueOnReady = false;
      if ((selected || op === "invite" || op === "mixed") && !issueOnReady && ticket === version && current()) {
        const invite = await rpc("phone.mobileIssue", { allowLocal: op === "mixed" });
        if (ticket === version && current()) {
          appInvite = invite;
          inviteRevision++;
          hint = "";
        }
      }
      if (op === "forget") await rpc("phone.mobileRevoke", { id: key });
      if (op === "start") await rpc("phone.start", { origin: $("origin").value });
      if (op === "issue")
        pair = { ...(await rpc("phone.issue")), before: new Set(status.devices.map((/** @type {any} */ d) => d.id)) };
      if (op === "revoke") await rpc("phone.revoke", { id: key });
      if (op === "stop") await rpc("phone.stop");
    } catch (error) {
      if (ticket === version && current()) $("phone-error").textContent = /** @type {any} */ (error)?.message;
    } finally {
      if (ticket === version) {
        busy = "";
        if (current()) await refresh();
      }
    }
  };
  panel.addEventListener("keydown", (/** @type {KeyboardEvent} */ event) => {
    const target = /** @type {HTMLElement | null} */ (event.target);
    if (event.key !== "Enter" || !target?.matches("input")) return;
    event.stopPropagation();
    event.preventDefault();
    if (target.id === "origin") /** @type {HTMLElement | null} */ (panel.querySelector('[data-do="phone-start"]'))?.click();
    if (target.id === "app-origin") /** @type {HTMLElement | null} */ (panel.querySelector('[data-do="phone-connect"]'))?.click();
  });
  const timer = setInterval(() => {
    if (!current()) clearInterval(timer);
    else if (!busy && !document.hidden) void refresh();
  }, 2000);
  modal.addEventListener(
    "close",
    () => {
      clearInterval(timer);
      if (panel.isConnected && !modal.open) {
        phoneCommand = null;
        panel.replaceChildren();
      }
    },
    { once: true }
  );
  await refresh();
}
