// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { choices, defaults, validPreferences } from "./preferences.js";
import { mountWebPush } from "./web-push.js";
import { reviewKey, syncPendingReviews } from "./mobile-continuity.js";
export { validPreferences };
import { desktop, mobile, rpc } from "./client.js";
import { icon, agents, mark } from "./icons.js";
import { esc, modelTarget, providerLabel, busy } from "./views.js";

const storeKey = "ade.device.v1";
let values = { ...defaults };
export const prefs = () => values;
let storage = "browser";

// Device preferences are local. In particular a phone never reads or writes
// the connected computer's preferences, even when reconnecting to it.
async function persist(next, key) {
  if (storage === "unavailable") throw Error("配置数据库不可用。");
  if (storage === "desktop") {
    await rpc("preferences.update",{patch:key ? {[key]:next[key]} : next});
  } else if (storage === "android") {
    if (!window.AdePhone.writePreferences(JSON.stringify(next))) throw Error("无法写入手机配置。");
  } else localStorage.setItem(storeKey,JSON.stringify(next));
}

export async function savePreferredModel(profile) {
  const next = validPreferences({ ...values, profile });
  if (profile && !next.profile) return false;
  try { await persist(next,"profile"); }
  catch { return false; }
  values = {...values,profile:next.profile};
  return true;
}
export async function setCompactPreference(compact) {
  const next = validPreferences({ ...values, compact: Boolean(compact) });
  values = next;
  apply();
  try { await persist(next, "compact"); } catch { /* local fallback */ }
  return values.compact;
}
function apply() {
  const root = document.documentElement;
  const systemDark = matchMedia("(prefers-color-scheme: dark)").matches;
  root.dataset.theme = values.theme === "system" ? systemDark ? "dark" : "light" : values.theme;
  if (desktop) void rpc("appearance.theme",{theme:root.dataset.theme}).catch(() => {});
  root.dataset.chatSize = values.size;
  for (const name of ["compact","motion","wide"]) root.dataset[name] = String(values[name]);
}
export async function initPreferences() {
  let old;
  try { old = localStorage.getItem(storeKey); } catch { /* private storage */ }
  try { values = validPreferences(JSON.parse(old || "null")); } catch { values = {...defaults}; }
  storage = desktop ? "desktop" : mobile && window.AdePhone?.readPreferences ? "android" : "browser";
  if (storage !== "browser") {
    try {
      const saved = storage === "desktop" ? await rpc("preferences.init",{legacy:values}) :
        JSON.parse(window.AdePhone.readPreferences(JSON.stringify(values)));
      if (!saved || typeof saved !== "object" || Array.isArray(saved)) throw Error("无效的偏好记录。");
      values = validPreferences(saved);
      if (old != null) {
        try { localStorage.removeItem(storeKey); } catch { /* DB already owns the record */ }
      }
    } catch {
      // Never overwrite a database we could not load with stale local defaults.
      storage = "unavailable";
    }
  }
  apply();
  if (desktop && !values.rail) document.body.classList.add("compact");
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", apply);
}
// Older clients receive counts. New clients use an opaque ID for returning
// to the matching task without exposing its title or instructions.
const reviews = new Map();
const reviewVersions = new Map();
// A new Activity can replace the read-only monitor after it posted a review.
// Even an empty first board must then clear a now-resolved notification.
let resyncReviews = Boolean(mobile && window.AdePhone?.pendingReviewEvents);
if (mobile) window.addEventListener("ade-monitor-resume", () => { resyncReviews = true; });
export function syncReviewAlerts(rows, event) {
  if (!mobile || !(window.AdePhone?.pendingReviews || window.AdePhone?.pendingReviewAt || window.AdePhone?.pendingReviewEvents)) return;
  if (!values.reviewAlerts) {
    if (reviews.size) syncPendingReviews(window.AdePhone, new Map());
    reviews.clear();
    reviewVersions.clear();
    return;
  }
  const prior = JSON.stringify([...reviews]);
  if (rows) {
    const present = new Set(rows.map(s => s.session_id));
    for (const id of reviewVersions.keys()) if (!present.has(id)) reviewVersions.delete(id);
    for (const id of reviews.keys()) if (!present.has(id)) reviews.delete(id);
    for (const s of rows) {
      if (!s.session_id || s.revision < reviewVersions.get(s.session_id)) continue;
      reviewVersions.set(s.session_id, s.revision);
      if (!s.archived && s.team_phase === "awaiting_review") reviews.set(s.session_id, reviewKey(s.revision, s.team_review_revision));
      else reviews.delete(s.session_id);
    }
  } else if (event?.id && !(event.revision < reviewVersions.get(event.id))) {
    reviewVersions.set(event.id, event.revision);
    if (event.reviewPending) reviews.set(event.id, reviewKey(event.revision, event.reviewRevision));
    else reviews.delete(event.id);
  }
  if ((rows && resyncReviews) || prior !== JSON.stringify([...reviews])) {
    if (rows) resyncReviews = false;
    syncPendingReviews(window.AdePhone, reviews);
  }
}
export function notifyStatus(before, after, show) {
  if (!before.length || document.querySelector("dialog[open]")) return;
  const previous = new Map(before.map(row => [row.session_id || row.id,row]));
  for (const item of after) {
    const old = previous.get(item.session_id || item.id);
    if (!old || item.archived) continue;
    const label = item.team_phase === "awaiting_review" ?
      (values.attention && old.team_phase !== item.team_phase ? "等待你审核任务" : "") :
      values.attention && item.approval && !old.approval ? "等待授权" :
      values.attention && item.status === "failed" && old.status !== "failed" ? "执行失败" :
      values.finished && busy(old) && ["idle","completed"].includes(item.status) ? "处理完成" : "";
    if (label) { show(label+" · "+item.title); break; }
  }
}
export const SETTINGS_GROUPS = {
  device: [
    ["general", "通用", "settings"],
    ["host", "主机", "monitor"],
    ["appearance", "外观", "palette"],
    ["sidebar", "侧边栏", "side"],
    ["keys", "聊天与面板", "chats"],
    ["alerts", "通知", "bell"],
    ["about", "关于", "info"],
  ],
  host: [
    ["providers", "Providers", "robot"],
    ["profile", "智能体配置文件", "layers"],
    ["tools", "工具与提示词", "spark"],
    ["projects", "项目", "folder"],
    ["workspaces", "Workspaces & 权限", "shield"],
    ["usage", "使用情况", "gauge"],
    ["automation", "自动化与通知", "calendarClock"],
    ["plugins", "插件", "plugin"],
    ["devices", "设备", "phone"],
    ["daemon", "守护进程", "server"],
  ],
};
const sections = [...SETTINGS_GROUPS.device, ...SETTINGS_GROUPS.host];
const SECTION_ALIASES = {
  rail: "sidebar",
  chat: "keys",
  prompts: "tools",
  service: "daemon",
  terminals: "workspaces",
};
const resolveSection = (id) => (id === "guide" ? "guide" : SECTION_ALIASES[id] || (sections.some((x) => x[0] === id) ? id : "appearance"));
export function settingsNavMarkup(hostLabel, online = true, activeId = "") {
  const itemBtn = ([id, name, glyph]) =>
    '<button type="button" data-section="' + id + '" aria-current="' + String(id === activeId) + '">' +
    icon(glyph, 17) + '<span>' + esc(name) + '</span></button>';
  return '<div class="sg-scope-label">此设备</div>' +
    '<div class="sg-card">' + SETTINGS_GROUPS.device.map(itemBtn).join("") + '</div>' +
    '<div class="sg-scope-label">主机</div>' +
    '<div class="sg-card">' +
      '<button type="button" class="sg-host-header" data-setting-action="hosts-sheet">' +
        '<span class="sg-host-ico">' + icon("server", 18) + '<b class="sg-host-dot' + (online ? " online" : "") + '" aria-hidden="true"></b></span>' +
        '<strong>' + esc(hostLabel) + '</strong>' +
        icon("drop", 15) +
      '</button>' +
      SETTINGS_GROUPS.host.map(itemBtn).join("") +
    '</div>';
}
const desktopPlatformLabel = () => {
  const p = /** @type {any} */ (globalThis.window)?.mate?.platform;
  return p === "darwin" ? "macOS 桌面版" : p === "linux" ? "Linux 桌面版" : "桌面版";
};
const action = (name,label,glyph="") => '<button type="button" class="soft" data-setting-action="'+name+'">'+
  (glyph ? icon(glyph,15) : "") + esc(label) + '</button>';
const row = (name,note,control = "") =>
  '<div class="setting-row"><div><strong>'+esc(name)+'</strong>'+(note ? '<p>'+esc(note)+'</p>' : "")+'</div>'+control+'</div>';
export function buildRows(s, client = globalThis.window?.adeClientBuild) {
  const host = s.build;
  const short = value => typeof value === "string" ? value.slice(0, 12) : "未标记";
  const advice = {
    restart: "主机已换包，完成当前任务后重启主机以加载新版本。",
    rebuild: "主机源码已更新，请重新构建后重启。",
    incomplete: "主机文件缺失或与构建记录不一致，请重新构建或安装完整包。",
    current: "主机文件与构建记录一致。",
  }[host?.status] || "主机未提供有效的构建记录，无法确认是否为最新版本。";
  const mismatch = client?.source_fingerprint && host?.source_fingerprint &&
    client.source_fingerprint !== host.source_fingerprint;
  return row("主机构建", [short(host?.source_fingerprint), host?.built_at && new Date(host.built_at).toLocaleString(), advice].filter(Boolean).join(" · ")) +
    (host?.pending_fingerprint ? row("待重启构建", [host.pending_version, short(host.pending_fingerprint)].filter(Boolean).join(" · ")) : "") +
    row("客户端构建", [client?.version, short(client?.source_fingerprint), mismatch &&
      (mobile && globalThis.window?.AdePhone ? "与主机来源不同，请核对两端版本并安装配套 APK。" : "与主机来源不同，请核对主机版本并重新加载客户端。")].filter(Boolean).join(" · ")) +
    row("主机能力", s.capabilityLabels?.join("、") || "等待主机报告") +
    (s.agentSlots ? row("Agent 并发", `运行 ${s.agentSlots.running} / ${s.agentSlots.limit} · 等待 ${s.agentSlots.waiting}` +
      (s.agentSlots.limit < s.agentSlots.configured ? " · 资源紧张，已暂时降低并发" : "")) : "");
}
export function backgroundCheck(info) {
  const notifications = info.notifications_enabled;
  const channelOff = info.task_channel_enabled === false || info.service_channel_enabled === false;
  const age = info.heartbeat_age_ms;
  const fresh = Number.isFinite(age) && age >= 0;
  const heartbeat = !info.service_running ? "后台服务尚未运行" :
    !fresh ? "等待主机首次回复" :
    (info.connected && age < 40000 ? "在线" : "等待恢复") + " · 上次主机回复在 " + Math.floor(age / 1000) + " 秒前";
  const gap = info.recent_gap_ms >= 45000 ?
    "近 30 分钟内有一次 " + Math.round(info.recent_gap_ms / 1000) + " 秒的调度间隔，可能由休眠或系统限制引起。" : "";
  const advice = {
    coloros: "一加、OPPO、realme 请在应用耗电管理中选择「完全允许后台行为」，智能优化仍可能冻结连接。",
    hyperos: "小米、Redmi 请在应用省电策略中选「无限制」，并检查后台自启动。",
    emui: "华为、荣耀请在应用启动管理中允许后台活动和自启动。",
    originos: "vivo、iQOO 请在后台耗电管理中允许高耗电并检查自启动。",
  }[info.rom_family] || "在应用电池设置中检查后台活动权限。";
  const flags = [info.background_restricted && "系统已限制后台活动", info.power_save && "正在省电",
    info.battery_exempt ? "已豁免系统电池优化，仍可能被厂商限制" : "锁屏后后台连接可能受省电休眠影响"].filter(Boolean);
  return row("Android 通知权限自检", notifications == null ? "无法读取通知权限" : !notifications ? "系统通知已关闭" :
      info.task_channel_enabled === false ? "任务与协作审核通知通道已关闭" :
      channelOff ? "后台连接通知通道已关闭" : "系统通知已开启",
      notifications && !channelOff ? "" : '<button type="button" class="soft" data-do="android-open-notif">去开启通知</button>') +
    (info.service_running !== undefined ? row("后台心跳", [heartbeat, gap].filter(Boolean).join("。")) : "") +
    row("Android 电池优化自检", flags.join(" · ") + "。" + advice,
      (info.battery_exempt ? "" : '<button type="button" class="soft" data-do="android-open-battery">去豁免省电</button>') +
      (globalThis.window?.AdePhone?.openBackgroundSettings ? '<button type="button" class="soft" data-do="android-open-background">后台设置</button>' : ""));
}
function setting(key,name,note) {
  const label = esc(name);
  const select = choices[key];
  return row(name,note, select ?
    '<select data-pref="'+key+'" aria-label="'+label+'">'+Object.entries(select).map(([value,text])=>
      '<option value="'+value+'" '+(values[key]===value?"selected":"")+'>'+text+'</option>').join("")+'</select>' :
    '<input role="switch" type="checkbox" aria-label="'+label+'" data-pref="'+key+'" '+(values[key]?"checked":"")+'>');
}
const keycap = value => "<kbd>"+esc(value)+"</kbd>";
function panel(id,s) {
  const selected = modelTarget(s);
  const host = desktop ? "这台电脑" : document.body.dataset.computer || "已配对的电脑";
  const link = desktop ? action("phone","手机配对","phone") : mobile ? action("connection-info","连接详情") : action("logout","断开配对");
  const profile = values.profile;
  const here = s.page === "session" || (s.page === "new" && s.mode !== "team");
  switch (id) {
    case "general":
      return setting("links","外部网页链接","仅允许 HTTP / HTTPS") +
        row("快速上手模式", s.quickMode ? "当前隐藏高级编排参数，适合新手快速开聊" : "当前显示完整 DAG 与权限档位控制",
          action("toggle-quick", s.quickMode ? "切回完整模式" : "切换快速模式")) +
        row("快速上手指南", "3 分钟了解单会话、工作台与多 Agent 协作", action("guide","查看")) +
        row("恢复默认偏好","仅重置本机界面偏好，保留会话与配对",action("reset","重置"));
    case "appearance":
      return setting("theme","主题","") +
        setting("size","正文字号","") +
        setting("wide","加宽阅读区","") +
        setting("motion","执行呼吸灯动画","");
    case "sidebar":
      return (desktop ? setting("rail","启动时展开侧栏","") : "") +
        setting("compact","紧凑会话列表","缩小侧边栏会话行距，展示更多工作区") +
        row("工作区显示与排序", "按项目/状态分组、创建时间排序、筛选项目与已归档", action("display-sheet","显示选项","filter"));
    case "providers": {
      const providerRows = (s.agents || []).map(a => row(agents[a.id] || a.id, providerLabel(a), mark(a.id, 22))).join("");
      return row("本机已接入 Agent", `共 ${(s.agents || []).filter(a => a.available).length} 个可用`,
          `<div class="setting-actions">${desktop ? action("scan","重新检测") : ""}${action("ecosystem-adapters","ACP / 扩展 Agent","robot")}</div>`) +
        providerRows +
        row("官方 ACP 目录与兼容矩阵", "同步 40+ 官方 ACP Agent、一键下载二进制或探测前 5 高频兼容状态", action("ecosystem-adapters","打开目录"));
    }
    case "profile": {
      const def = s.agentDefaults || { lock_in_dag: true, models: {} };
      const models = def.models || {};
      const agentList = ["codex", "claude", "antigravity", "gemini"];
      const agentRows = agentList.map(pid => {
        const has = Object.hasOwn(models, pid);
        const val = models[pid];
        const desc = !has ? "自动挑选" : val === "" ? "CLI 默认模型" : val;
        return row(
          agents[pid],
          desc,
          `<div class="setting-actions"><button type="button" class="soft" data-setting-action="pick-agent-default" data-provider="${pid}">选择模型</button>` +
          (has ? `<button type="button" class="quiet" data-setting-action="clear-agent-default" data-provider="${pid}">清除</button>` : "") +
          `</div>`
        );
      }).join("");
      return row("新会话首选模型", profile ? (agents[profile.provider] || profile.provider) + " · " + (profile.model || "默认模型") : "自动选择本机可用 Agent",
          `<div class="setting-actions">${here && selected.provider ? action("save-profile","存当前为首选") : ""}${profile ? action("clear-profile","清除") : ""}</div>`) +
        `<div class="setting-row"><div class="setting-text"><strong>DAG 协作锁定各 Agent 全局默认模型（控 Token）</strong><small>开启后自动分工固定使用下方所选模型，单节点仍可手动覆盖。</small></div>` +
        `<label class="switch"><input type="checkbox" data-agent-defaults-lock ${def.lock_in_dag !== false ? "checked" : ""}><span></span></label></div>` +
        agentRows;
    }
    case "tools":
      return row("DAG 协作蓝图", "内置严格蓝图、自定义与项目 .ade/playbooks 模板", action("ecosystem-playbooks","管理蓝图","dag")) +
        row("受控 MCP Server", "按项目白名单放行外部只读/读写工具", action("ecosystem-mcp","配置 MCP","layers")) +
        row("对话内 @ 与 / 提示词", "输入 @ 引用项目文件，输入 / 调起命令与技能", action("go-keys","输入设置"));
    case "projects":
      return row("已授权项目目录", `当前共 ${s.workspaces.length} 个项目目录`,
          `<div class="setting-actions">${desktop ? action("manage-projects","添加或管理","folder") : action("manage-projects","切换项目","folder")}</div>`) +
        (s.workspaces || []).map(w => row(w.name, w.path || "已授权项目目录", action("manage-projects", "管理"))).join("");
    case "workspaces":
      return (desktop || mobile || s.workbenchSupported ? row("设备与项目权限中心", "按设备、按项目分级授权文件只读 / 读写与终端", action("devices","权限中心","shield")) : "") +
        row("统一权限诊断", "一键排查执行、改派、验收、预览与终端 5 类授权来源", action("diagnose-perm","开始诊断","shield")) +
        row("全局任务监控", "跨主机与项目查看运行中任务、审核与 Token 消耗", action("global-monitor","打开监控","monitor"));
    case "usage":
      return row("Token 用量与账号额度", "查看今日/近 30 天用量趋势与各 Agent 额度窗口", action("agents","查看用量","gauge"));
    case "automation":
      return row("定时任务与入站 Webhook", "管理本机定时巡检、Heartbeat 与飞书/钉钉/企微群聊审批", action("triggers-panel","触发器与入站","calendarClock")) +
        row("通知 Hooks 推送", "配置审核等待、执行受阻与验收就绪的群机器人提醒", action("ecosystem-hooks","管理 Hooks","bell"));
    case "plugins":
      return row("声明式插件包", "零脚本安全安装技能、蓝图、MCP 与 Hook 模板包", action("ecosystem-plugins","插件目录","plugin"));
    case "devices":
      return row("手机与远程配对", desktop ? "通过本机/局域网/中继或 EMQX 生成扫码配对" : (document.body.dataset.link || "已配对连接"), link) +
        (desktop || mobile || s.workbenchSupported ? row("设备分级权限", "为每台已配对设备单独控制项目读写与终端权限", action("devices","管理权限","shield")) : "");
    case "host":
      return row(host, s.offline ? "正在重连…" : desktop ? `已授权 ${s.workspaces.length} 个项目目录` : document.body.dataset.link || "远程连接中",
          `<div class="setting-actions">${action("hosts-panel","多主机管理","server")}${link}</div>`) +
        (mobile ? row("切换主机", "返回已配对主机列表", action("switch","切换电脑")) : "");
    case "daemon":
      return (desktop
        ? row("后台驻留", "关闭窗口后保留任务、触发器与手机连接", action("background","转到后台")) +
          row("登录系统时后台启动", "", '<input type="checkbox" role="switch" data-login disabled aria-label="登录系统时后台启动">')
        : row("当前主机状态", s.offline ? "连接中断，正在重连…" : "主机守护进程在线", action("hosts-sheet","查看主机"))) +
        row("无头 Web / PWA 服务", "在 macOS / Linux / 服务器执行 `ade serve --e2ee` 或 `ade service --install` 后台常驻", action("guide","查看说明"));
    case "alerts": {
      let androidCheck = "";
      if (mobile && window.AdePhone?.systemRestrictions) {
        try {
          const info = JSON.parse(window.AdePhone.systemRestrictions());
          androidCheck = '<div data-android-health>' + backgroundCheck(info) + '</div>';
        } catch { /* ignore unavailable bridge */ }
      }
      return setting("attention","待处理提醒","待审核、待授权与失败提示") +
        (desktop ? setting("desktopAlerts","桌面系统通知","后台接收审核与任务提醒") : "") +
        (mobile && window.AdePhone?.enableReviewAlerts ? setting("reviewAlerts","Android 任务通知","按下方设置提醒待审核、待授权、失败和完成的任务") : "") +
        (!desktop && !window.AdePhone ? (mobile ?
          '<div data-browser-push>'+row("主屏幕网页推送","",'<button type="button" class="soft" data-push-toggle hidden disabled>启用推送</button>')+
          '<p class="note" data-push-info role="status">正在读取订阅状态…</p></div>' :
          row("主屏幕网页推送","请通过加密配对连接主机。iPhone 请先添加到主屏幕。","")) : "") +
        setting("finished","任务完成提示","") +
        row("定时与通知自动化", "定时任务、Webhook 入站与飞书/企微/钉钉通知", action("triggers-panel","打开自动化")) +
        (mobile?.continuity ?
          (window.AdePhone?.monitoring ? setting("mobileBackground","后台保持连接", window.AdePhone.monitoring() ? "服务运行中" : values.mobileBackground ? "等待服务启动，请检查通知和后台权限" : "关闭后仅在使用时连接") : "") +
          androidCheck +
          setting("mobileCache","加密离线副本","保留近期 8 段会话供离线阅读") +
          (values.mobileCache ? row("清除离线副本","",action("clear-offline","清除")) : "") : "");
    }
    case "keys":
      return setting("suggest","@ 文件与 / 命令输入联想","") +
        setting("submit","发送按键","") +
        setting("shortcuts","键盘导航快捷键","") +
        row("新建会话","",keycap("Ctrl + N")) +
        row("命令面板 / 搜索","",keycap("Ctrl + K")) +
        row("切换右侧上下文坞","",keycap("Ctrl + \\")) +
        row("聚焦输入框","",keycap("Ctrl + L")) +
        row("上一条 / 下一条提示词","",keycap("↑ / ↓")) +
        row("打开设置","",keycap("Ctrl + ,")) +
        row("选择补全项","",keycap("Tab / Enter"));
    case "about": {
      const ch = localStorage.getItem("ade.updateChannel") === "beta" ? "beta" : "stable";
      const updateControls =
        `<span class="setting-version-controls">` +
        `<select id="setting-update-channel" aria-label="更新通道" style="padding:5px 8px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--ink);font-size:12px">` +
        `<option value="stable"${ch === "stable" ? " selected" : ""}>稳定版</option>` +
        `<option value="beta"${ch === "beta" ? " selected" : ""}>测试版 Beta</option>` +
        `</select>` +
        `<button type="button" class="soft" data-setting-action="check-update">检查更新</button></span>`;
      return (mobile && window.AdePhone
        ? row("My Mate ADE · Android", `客户端 ${window.AdePhone.appVersion?.() || ""} · 主机 ${s.version || "—"}`, updateControls)
        : row("My Mate ADE", `v${s.version || "—"} · ${desktop ? desktopPlatformLabel() : mobile ? "Web / PWA (E2EE)" : "Web / PWA 客户端"}`, updateControls)) +
        '<div id="setting-update-box"></div>' +
        (desktop ? '<div data-auto-update role="status"></div>' : "") +
        buildRows(s) +
        row("快速上手指南","",action("guide","查看")) +
        row("本地存储与许可", `${storage === "browser" ? "浏览器存储" : "SQLite"} · Apache-2.0 License`);
    }
    case "guide":
      return row("1 · 选择项目","授权项目目录后即可读写文件、审阅变更与使用终端。") +
        row("2 · 输入或点选上下文","支持拖拽大文件、网页点选元素、Diff 行批注作为上方芯片。") +
        row("3 · 多 Agent 协作","点击「协作」或首页场景模板卡，按 DAG 并行实施并独立验收。") +
        row("4 · 手机与多端连接","扫码配对手机，或在任意终端运行 ade serve 浏览器直连。",link);
  }
}
export function settingsBack() {
  const settings = document.getElementById("settings-page");
  const modal = /** @type {HTMLDialogElement | null} */ (document.getElementById("modal"));
  if (!settings || !modal?.open || !settings.classList.contains("in-section") || innerWidth > 680) return false;
  settings.classList.remove("in-section");
  return true;
}
/** @param {Record<string, any>} opts */
export function openSettings({s, invoke, notify, render, dialog, controls, chooseModel, section = ""}) {
  const modal = /** @type {HTMLDialogElement} */ (document.getElementById("modal"));
  dialog("设置",'<div id="settings-page" class="settings-page"><nav aria-label="设置分类"></nav><section></section></div>');
  const root = document.getElementById("settings-page");
  const nav = root.querySelector("nav"), area = root.querySelector("section");
  let active = "appearance";
  async function refreshUpdates(enabled = undefined) {
    const node = area.querySelector("[data-auto-update]");
    if (!node || !desktop || !root.isConnected) return;
    try {
      const state = await rpc("update.automatic",enabled === undefined ? {} : {enabled});
      if (!node.isConnected || !state?.message) return;
      node.innerHTML = row("自动更新稳定版",state.message,state.supported ?
        '<button type="button" class="soft" data-setting-action="auto-update" aria-pressed="'+String(state.enabled)+'">'+
        (state.enabled ? "关闭并取消" : "开启")+'</button>' : "");
    } catch (error) {
      if (enabled !== undefined) notify(error.message || "无法更改自动更新设置。");
      if (node.isConnected) node.textContent = "当前主机暂不支持自动更新。";
    }
  }
  if (desktop && typeof modal.addEventListener === "function") {
    const tick = setInterval(() => {
      if (!root.isConnected || !modal.open) { clearInterval(tick); return; }
      const node=area.querySelector("[data-auto-update]");
      if (node && !node.contains(document.activeElement) && !document.hidden) void refreshUpdates();
    },5000);
    modal.addEventListener("close",()=>clearInterval(tick),{once:true});
  }
  const draw = (rawId, select=true) => {
    const id = resolveSection(rawId);
    active = id;
    if (select) root.classList.add("in-section");
    for (const b of nav.querySelectorAll("button")) b.setAttribute("aria-current",String(b.dataset.section === id));
    area.innerHTML = '<header><button class="square" data-setting-action="back" aria-label="返回设置目录">'+icon("back",18)+'</button><h3>'+
      (sections.find(item => item[0] === id)?.[1] || "快速上手指南")+'</h3></header><div class="setting-group">'+panel(id,s)+'</div><p role="status"></p>';
    area.scrollTop = 0;
    if (id === "about") void refreshUpdates();
    const pushArea=area.querySelector("[data-browser-push]");
    if (pushArea && mobile) mountWebPush(pushArea,mobile);
    const login=/** @type {HTMLInputElement | null} */ (area.querySelector("[data-login]"));
    if(login) void rpc("host.login").then(data=>{
      login.disabled=!data.supported;login.checked=!!data.enabled;
    }).catch(()=>{});
  };
  if (mobile && window.AdePhone?.systemRestrictions) {
    const refresh = () => {
      if (!root.isConnected || !modal.open) { clearInterval(tick); return; }
      const node = area.querySelector("[data-android-health]");
      if (!node || document.hidden || node.contains(document.activeElement)) return;
      try {
        const next = backgroundCheck(JSON.parse(window.AdePhone.systemRestrictions()));
        if (node.innerHTML !== next) node.innerHTML = next;
      } catch { /* Some older clients do not report diagnostics. */ }
    };
    const tick = setInterval(refresh, 5000);
    modal.addEventListener("close", () => clearInterval(tick), {once:true});
  }
  const hostLabel = desktop ? "本机" : (document.body.dataset.computer || "已配对主机");
  nav.innerHTML = settingsNavMarkup(hostLabel, !s.offline, active);
  async function save(next, key) {
    values = validPreferences(next);
    apply();
    const status = area.querySelector('[role="status"]');
    try { await persist(values,key); status.textContent="已保存到此设备"; return true; }
    catch { status.textContent="本机存储不可用，更改仅本次有效。"; return false; }
  }
  root.onchange = async e => {
    const target = /** @type {HTMLInputElement} */ (e.target);
    if (target.hasAttribute("data-agent-defaults-lock")) {
      const input = target, lock = input.checked;
      input.disabled = true;
      try {
        const res = await rpc("agent.defaults.set", { lock_in_dag: lock });
        s.agentDefaults = res.defaults;
        const status = area.querySelector('[role="status"]');
        if (status) status.textContent = lock ? "已开启 DAG 默认模型锁定（省 Token）" : "已关闭锁定（默认模型仍作为优先推荐）";
      } catch (err) {
        input.checked = !lock;
        notify(err.message || "保存默认模型锁定状态失败。");
      } finally { input.disabled = false; }
      return;
    }
    if(target.hasAttribute("data-login")){
      const input=target, enabled=input.checked;
      input.disabled=true;
      try {
        const next=await rpc("host.login",{enabled});
        input.checked=!!next.enabled;
        if(next.enabled!==enabled) notify("Windows 未应用此设置，请检查启动应用权限。");
      } catch(error) {input.checked=!enabled;notify(error.message);}
      finally {input.disabled=false;}
      return;
    }
    const key = target.dataset.pref;
    if (!key || !Object.hasOwn(defaults,key)) return;
    if (mobile?.continuity && (key === "mobileBackground" || key === "mobileCache")) {
      const previous = values[key], checked = target.checked;
      if (!await save({...values,[key]:checked},key)) {
        values[key] = previous;
        target.checked = previous;
        return;
      }
      if (key === "mobileBackground") window.AdePhone?.background?.(checked,checked);
      else mobile.continuity.settings();
      draw("alerts");
      return;
    }
    void save({...values,[key]:target.type === "checkbox" ? target.checked : target.value},key);
    if (key === "rail") document.body.classList.toggle("compact", !values.rail);
    if (key === "reviewAlerts") {
      window.AdePhone?.enableReviewAlerts?.(values.reviewAlerts);
      syncReviewAlerts(s.rows);
    }
  };
  root.onclick = async e => {
    const button = /** @type {HTMLButtonElement | null} */ (/** @type {Element} */ (e.target).closest("button"));
    if (!button) return;
    if (button.dataset.section) return draw(button.dataset.section);
    const op = button.dataset.settingAction;
    if (op === "clear-offline" && mobile?.continuity) {
      if (!button.dataset.confirm) { button.dataset.confirm="yes"; button.textContent="确认清除"; return; }
      if (!await save({...values,mobileCache:false},"mobileCache")) return;
      mobile.continuity.clear();
      draw("alerts");
      return;
    }
    if (op === "back") return settingsBack();
    if (op === "guide" || op?.startsWith("go-")) return draw(op === "guide" ? op : op.slice(3));
    if (op === "reset" || op === "switch") {
      if (!button.dataset.confirm) { button.dataset.confirm="yes"; button.textContent=op==="reset"?"确认重置":"确认离开"; return; }
      if (op === "reset") {
        if (!await save(defaults)) return;
        mobile?.continuity?.settings();
        window.AdePhone?.enableReviewAlerts?.(false);
        syncReviewAlerts(s.rows);
        if (desktop) document.body.classList.remove("compact");
        delete s.models.new;
        controls.reset("");
        draw("general");
        render();
        return;
      }
    }
    if (op === "pick-agent-default" && button.dataset.provider && chooseModel) {
      const pid = button.dataset.provider;
      const current = s.agentDefaults?.models?.[pid] || "";
      chooseModel({
        title: "设置 " + (agents[pid] || pid) + " 全局默认模型",
        providers: [pid],
        selected: { provider: pid, model: current },
        apply: async (_id, model) => {
          try {
            const res = await rpc("agent.defaults.set", { models: { [pid]: model || "" } });
            s.agentDefaults = res.defaults;
            notify("已保存 " + (agents[pid] || pid) + " 全局默认模型 · " + (model || "CLI 默认模型"));
            openSettings({ s, invoke, notify, render, dialog, controls, chooseModel, section: "profile" });
          } catch (err) { notify(err.message || "保存默认模型失败。"); }
        },
      });
      return;
    }
    if (op === "clear-agent-default" && button.dataset.provider) {
      const pid = button.dataset.provider;
      try {
        const res = await rpc("agent.defaults.set", { models: { [pid]: null } });
        s.agentDefaults = res.defaults;
        notify("已清除 " + (agents[pid] || pid) + " 全局默认模型，恢复自动挑选");
        draw("profile");
      } catch (err) { notify(err.message || "清除默认模型失败。"); }
      return;
    }
    if (op === "auto-update") {
      button.disabled = true;
      try { await refreshUpdates(button.getAttribute("aria-pressed") !== "true"); }
      finally { button.disabled = false; }
      return;
    }
    if (op === "check-update") {
      button.disabled = true;
      button.textContent = "检查中…";
      try {
        const chSel = /** @type {HTMLSelectElement | null} */ (document.getElementById("setting-update-channel"));
        const channel = chSel?.value === "beta" ? "beta" : "stable";
        try { localStorage.setItem("ade.updateChannel", channel); } catch {}
        const res = await rpc("update.check", { channel });
        const box = document.getElementById("setting-update-box");
        if (box) {
          const recFile = typeof res.downloads?.recommended_filename === "string" ? res.downloads.recommended_filename.trim() : "";
          const dlBtn = desktop && res.has_update && res.latest && res.downloads?.recommended_available !== false && (res.downloads?.recommended_filename == null || Boolean(recFile))
            ? `<button type="button" class="primary" data-setting-action="download-update" data-version="${esc(res.latest)}" data-channel="${esc(channel)}"${recFile ? ` data-filename="${esc(recFile)}"` : ""}>下载并校验 v${esc(res.latest)}</button>`
            : "";
          const releaseBtn = res.releases_url
            ? `<button type="button" class="${!dlBtn && res.has_update ? "primary" : "soft"}" data-setting-action="open-release-url" data-url="${esc(res.releases_url)}">${!dlBtn && res.has_update ? "下载 v" + esc(res.latest) : "查看 Releases"}</button>`
            : "";
          const actionsHtml = dlBtn || releaseBtn ? `<div class="setting-actions">${dlBtn}${releaseBtn}</div>` : "";
          box.innerHTML = row(res.message || `当前版本 v${res.current}`, res.notes ? res.notes.slice(0, 160) : "", actionsHtml);
        }
      } catch (err) {
        notify(err.message || "检查更新失败。");
      } finally {
        button.disabled = false;
        button.textContent = "检查更新";
      }
      return;
    }
    if (op === "download-update") {
      const version = button.dataset.version || "";
      const channel = button.dataset.channel === "beta" ? "beta" : "stable";
      const filename = (button.dataset.filename || "").trim();
      button.disabled = true;
      button.textContent = "下载校验中…";
      try {
        const res = await rpc("update.download", filename ? { version, channel, filename } : { version, channel });
        const box = document.getElementById("setting-update-box");
        const mb = typeof res.size === "number" ? (res.size / 1024 / 1024).toFixed(1) + " MB" : "";
        const revealBtn = res.path
          ? `<button type="button" class="primary" data-setting-action="reveal-update" data-path="${esc(res.path)}">打开安装包目录</button>`
          : "";
        if (box) {
          box.innerHTML = row(
            res.message || `v${res.version} 已完成 SHA-256 校验`,
            `${esc(res.filename || "")}${mb ? " · " + mb : ""} · SHA-256 ${esc((res.sha256 || "").slice(0, 16))}…`,
            revealBtn
          );
        }
        notify("更新包已通过 SHA-256 完整性校验。");
      } catch (err) {
        notify(err.message || "下载或校验更新包失败。");
        button.disabled = false;
        button.textContent = version ? "重试下载 v" + version : "重试下载";
      }
      return;
    }
    if (op === "reveal-update") {
      const targetPath = button.dataset.path || "";
      if (!targetPath || !desktop) return;
      rpc("update.reveal", { path: targetPath }).catch((err) => notify(err.message || "无法打开更新目录。"));
      return;
    }
    if (op === "open-release-url") {
      const url = button.dataset.url || "";
      if (!url) return;
      if (desktop) {
        rpc("browser.open", { url }).catch((err) => notify(err.message || "无法打开链接。"));
      } else {
        window.open(url, "_blank", "noopener,noreferrer");
      }
      return;
    }
    if (op === "save-profile" || op === "clear-profile") {
      const profile = op === "save-profile" ? modelTarget(s) : null;
      if (!await save({...values, profile},"profile")) return;
      if (profile) s.models.new = { ...profile };
      else delete s.models.new;
      controls.reset("");
      draw(active);
      render();
      return;
    }
    modal.close();
    if (op?.startsWith("ecosystem-")) return invoke("ecosystem", op.slice("ecosystem-".length));
    if (["commands","skills","file"].includes(op)) return controls.insert(op);
    if (["terminal","devices","git"].includes(op)) return invoke("desk",op);
    return invoke(op === "switch" ? "logout" : op);
  };
  draw(section || active, Boolean(section));
}
