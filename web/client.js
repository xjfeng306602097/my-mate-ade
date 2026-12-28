// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { withPromptProof } from "./limits.js";
import { agents } from "./icons.js";
import { nativeClient } from "./remote.js";
import { createBrowserBridge, createBrowserVault, extractPairInvite, isBrowserVaultAvailable } from "./browser-vault.js";
import { eventIndex } from "./history.js";

export const desktop = Boolean(window.mate);
export let mobile = !desktop && window.AdePhone ? nativeClient(window.AdePhone) : null;
export const android = !desktop && navigator.userAgent.includes("MyMateADE/5");
let browserVault;
function vault() {
  if (!browserVault && isBrowserVaultAvailable()) browserVault = createBrowserVault();
  return browserVault;
}
export const browserE2EEAvailable = () => !desktop && !window.AdePhone && isBrowserVaultAvailable();
export async function listBrowserHosts() {
  const v = vault();
  return v ? v.listHosts() : [];
}
export async function forgetBrowserHost(id) {
  const v = vault();
  if (v) await v.forgetHost(id);
}
export async function connectBrowserE2EE({ invite = "", hostId = "" } = {}) {
  const v = vault();
  if (!v) throw Error("当前浏览器不支持 Web Crypto 加密存储，请使用 HTTPS 或现代浏览器。");
  let payload;
  if (invite) {
    const clean = extractPairInvite(invite);
    if (!clean) throw Error("无效的配对链接，请粘贴完整的 mymate://pair#... 链接。");
    payload = { invite: clean };
  } else {
    const targetId = hostId || v.lastHostId();
    const host = targetId ? await v.getHost(targetId) : null;
    if (!host) throw Error("未找到已保存的电脑连接信息，请重新配对。");
    v.setLastHostId(host.id);
    payload = { host };
  }
  mobile?.stop();
  const bridge = createBrowserBridge(v, payload, () => {
    try { v.setLastHostId(""); } catch { /* ignore */ }
    mobile = null;
    page = "pairing";
    document.body.classList.remove("mobile-app");
    window.dispatchEvent(new Event("ade-unpaired"));
  });
  mobile = nativeClient(bridge);
  try {
    await mobile.start();
    revoked = false;
    page = "sessions";
  } catch (err) {
    mobile?.stop();
    mobile = null;
    throw err;
  }
}
let identity,
  page = "pairing",
  revoked = false;
export const receiptScope = () => desktop ? "desktop" : mobile?.host?.id || identity?.device?.id || "";
function unpair() {
  identity = undefined;
  revoked = true;
  page = "pairing";
  try { vault()?.setLastHostId(""); } catch { /* ignore */ }
  if (android) window.dispatchEvent(new Event("ade-unpaired"));
  else location.reload();
}
async function http(path, body) {
  /** @type {RequestInit} */
  const options = { cache: "no-store", credentials: "same-origin", signal: AbortSignal.timeout(18000) };
  if (body)
    Object.assign(options, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", "X-CSRF-Token": identity?.csrf || "" },
    });
  let response;
  try {
    response = await fetch(path, options);
  } catch {
    throw Error("电脑连接中断，请检查网络后重试。");
  }
  const data = await response.json().catch(() => null);
  if (response.status === 401 && identity) {
    unpair();
  }
  if (!response.ok || !data) throw Object.assign(Error(data?.message || "操作失败，请重新连接电脑。"),
    { hostRejected: !!data?.message && response.status >= 400 && response.status < 500, status: response.status });
  return data;
}
export function setPage(next) {
  page = next;
}
export async function connect(code) {
  if (mobile) return mobile.start();
  if (!desktop) {
    const inviteFromCode = typeof code === "string" ? extractPairInvite(code) : "";
    if (inviteFromCode) return connectBrowserE2EE({ invite: inviteFromCode });
    if (!code && typeof location !== "undefined" && location.hash) {
      let decodedHash = "";
      try { decodedHash = decodeURIComponent(location.hash.replace(/^#(?:pair=)?/, "")); } catch { decodedHash = ""; }
      const hashInvite = extractPairInvite(decodedHash);
      if (hashInvite) {
        try { history.replaceState(null, "", location.pathname + location.search); } catch { /* ignore */ }
        return connectBrowserE2EE({ invite: hashInvite });
      }
    }
    try {
      const browserLabel = android
        ? "My Mate Android"
        : /iPhone|iPad|iPod/i.test(navigator.userAgent || "")
          ? "iOS 浏览器"
          : "手机浏览器";
      identity = code
        ? await http("/remote/pair", { code, name: browserLabel })
        : await http("/remote/session");
    } catch (error) {
      if (!code && browserE2EEAvailable()) {
        const v = vault();
        const savedId = v?.lastHostId();
        if (savedId && (await v.getHost(savedId))) {
          return connectBrowserE2EE({ hostId: savedId });
        }
      }
      if (!code) revoked = true;
      throw error;
    }
  }
  revoked = false;
  page = "sessions";
}
export async function logout() {
  if (mobile) {
    mobile.stop();
    if (window.AdePhone) {
      window.AdePhone.home();
    } else {
      mobile = null;
      page = "pairing";
      document.body.classList.remove("mobile-app");
      window.dispatchEvent(new Event("ade-unpaired"));
    }
    return;
  }
  await http("/remote/logout", {});
  unpair();
}
export async function rpc(method, body = {}) {
  if (["session.create","session.command","workflow.create"].includes(method)) {
    const target = receiptScope();
    body = await withPromptProof(body);
    if (target !== receiptScope()) throw Error("主机已切换，未发送。请在原主机核对任务。");
  }
  if (mobile) return mobile.rpc(method, body);
  if (!desktop) return http("/rpc", { method, body });
  const result = await window.mate.request(method, body);
  if (result.error) throw Object.assign(Error(result.error), { hostRejected: true, ...(result.status ? { status: result.status } : {}) });
  return result.data;
}

// Scoped to this paired page. The host owns the persisted model names and
// invalidation versions. This layer avoids even an RPC on a warm menu open.
export function modelMenus(request = rpc) {
  const entries = new Map();
  let roster = new Map();
  function observe(agents, versions = {}) {
    const next = new Map(agents.filter((a) => a.available).map((a) =>
      [a.id, { version: versions[a.id], status: a.status }]));
    for (const [provider, item] of entries) {
      const state = next.get(provider);
      const old = roster.get(provider);
      // An overview requested before a manual refresh may still describe the
      // last version. The next change, including one from a peer, invalidates it.
        if (!state || state.status !== old?.status ||
            (!item.pending && state.version !== old?.version && state.version !== item.version)) entries.delete(provider);
    }
    roster = next;
  }
  function peek(provider) {
    return entries.get(provider)?.value;
  }
  function get(provider, refresh = false) {
    const state = roster.get(provider);
    if (!state) return Promise.resolve({ models: [], source: "none" });
    let item = entries.get(provider);
    if (item?.pending) return item.pending;
    if (!refresh && item?.value) return Promise.resolve(item.value);
    if (!item) entries.set(provider, item = { version: state.version });
    const previous = item.value;
      const fallback = (error) => {
        if (entries.get(provider) !== item) return { models: [], source: "none" };
        if (roster.get(provider)?.version !== state.version) entries.delete(provider);
        const hint = /不支持此操作/.test(error?.message) ? "请完全退出并重启电脑上的新版 ADE。" :
          /超时|中断|离线|断开/.test(error?.message) ? "电脑未响应，请检查连接后重试。" :
          /登录/.test(error?.message) ? "请在电脑登录后重新检测。" :
          /频繁/.test(error?.message) ? "请求过于频繁，请稍后刷新。" :
          "没有获取到模型清单，请刷新或检查电脑上的 CLI。";
        return { ...(previous || { models: [], source:"none" }), stale:true, hint };
      };
    const pending = request("models.list", { provider, refresh, versioned: true }).then((result) => {
      if (entries.get(provider) !== item) return { models: [], source: "none" };
      if (!result?.models?.length) return fallback();
        // The overview can arrive before this RPC. Keep a matching response,
        // but do not pin an older catalog when another device has refreshed it.
        const current = roster.get(provider)?.version;
        if (current !== state.version && current !== result.version) {
          entries.delete(provider);
          return get(provider);
        }
      item.version = result.version ?? state.version;
      item.value = { models: result.models, source: result.source };
        if (refresh && result.source === "cache" && result.version === state.version) item.value.stale = true;
      return item.value;
    }, fallback).finally(() => {
      if (entries.get(provider) === item) {
        item.pending = null;
        if (!item.value) entries.delete(provider);
      }
    });
    item.pending = pending;
    return pending;
  }
  return { observe, peek, get, clear: () => { entries.clear(); roster.clear(); } };
}

// Subscribe only after pairing. The regular RPC path remains authoritative on
// reconnect, unsupported WebViews, lost events and when a turn has ended.
export function sessionUpdates(receive, connection) {
  if (mobile) return mobile.subscribe(receive, connection);
  if (desktop) {
    if (!window.mate.onSessionUpdate) return;
    const unsubscribe = window.mate.onSessionUpdate(receive);
    connection(true);
    return unsubscribe;
  }
  if (!identity || !window.EventSource) return;
  const device = identity;
  let stream;
  try {
    stream = new window.EventSource("/remote/events");
  } catch {
    connection(false);
    return;
  }
  stream.onopen = () => connection(true);
  stream.onerror = () => connection(false);
  stream.onmessage = (event) => {
    if (device !== identity) return;
    let packet;
    try {
      packet = JSON.parse(event.data);
    } catch {
      connection(false);
      return;
    }
    receive(packet);
  };
  return () => {
    stream.onopen = stream.onerror = stream.onmessage = null;
    stream.close();
  };
}

// A packet contains a redacted entry or its suffix. A suffix only applies
// to a known base. A reconnect or gap requires a full session sync.
export function applyEntry(session, packet) {
  const { id, revision, offset } = packet;
  let { entry } = packet;
  if (!session || session.session_id !== id || !Number.isSafeInteger(revision) || revision < session.revision)
    return "ignore";
  if (revision !== session.revision || packet.done) return "sync";
  if (!["running", "reviewing"].includes(session.status)) return "ignore";
  const n = entry?.sequence;
  if (!Number.isSafeInteger(n) || n < 1 || typeof entry.text !== "string")
    return "sync";
  const index = eventIndex(session, n);
  if (index < 0) return "ignore";
  if (index > session.events.length) return "sync";
  const existing = session.events[index];
  if (offset !== undefined) {
    if ((entry.kind !== "assistant" && !entry.review) || !existing || existing.text.length !== offset)
      return "sync";
    entry = { ...entry, text: existing.text + entry.text };
  }
  if (existing) {
    if (existing.kind !== entry.kind) return "sync";
    if (existing.text === entry.text && !!existing.review === !!entry.review &&
        !!existing.incomplete === !!entry.incomplete &&
          existing.reply_sequence === entry.reply_sequence && existing.reply_offset === entry.reply_offset &&
        JSON.stringify(existing.lifecycle) === JSON.stringify(entry.lifecycle) &&
        JSON.stringify(existing.tool_times) === JSON.stringify(entry.tool_times) &&
        JSON.stringify(existing.tool) === JSON.stringify(entry.tool)) return "ignore";
  }
  session.events[index] = entry;
  return "paint";
}

export function applyPreview(workflow, packet) {
  if (!workflow || packet.id !== workflow.id || packet.revision < workflow.revision) return "ignore";
  if (packet.revision !== workflow.revision) return "sync";
  const node = workflow.nodes.find((n) => n.id === packet.node_id);
  if (node?.status !== "running" || typeof packet.preview !== "string" || node.preview === packet.preview)
    return "ignore";
  node.preview = packet.preview;
  return "paint";
}

// Existing Android preview.5 hosts native lists and calls back for DAG controls.
// Only expose paired activity, never the cookie or CSRF token.
export function androidPort(open) {
  if (!android) return;
  const calls = new Map();
  const active = (id) => !!id && identity?.device?.id === id;
  const readOnly = /^\/remote\/api\/sessions\/([0-9a-f-]{36})\/(inspection|workflow)$/;
  const thread = /^\/remote\/api\/ade\/sessions(?:\/(ade_[0-9a-f]{64}))?$/;
  async function perform(verb, route, data) {
    if (verb === "OPEN") {
      if (route === "logout") return logout();
      await open(route, data);
      return { ok: true };
    }
    const turn = thread.exec(route);
    if (turn && verb === "POST")
      return rpc(turn[1] ? "session.command" : "session.create", { ...data, id: turn[1] });
    if (turn?.[1]) return rpc("session.get", { id: turn[1] });
    const match = readOnly.exec(route);
    if (match) {
      const { workflow } = await rpc("workflow.get", { id: match[1] });
      if (match[2] === "inspection")
        return {
          session_id: workflow.id,
          project: workflow.project,
          actions: [],
          changes: [],
          terminal: [],
          truncated: false,
        };
      return {
        workflow: { ...workflow, nodes: workflow.nodes.map((n) => ({ ...n, agent: agents[n.agent] })) },
      };
    }
    const board = await rpc("overview");
    if (turn)
      return {
        items: board.sessions
          .filter((t) => !t.archived)
          .map((t) => ({
            ...t,
            pending_approvals: board.permissions?.filter((p) => p.owner_id === t.session_id).length || 0,
          })),
        providers: board.agents.filter((a) => a.available).map((a) => a.id),
      };
    return {
      items: board.workflows
        .filter((t) => !t.archived)
        .map((t) => ({
          ...t,
          session_id: t.id,
          workflow_status: t.status,
          agent: "DAG",
          pending_approvals: board.permissions?.filter((p) => p.owner_id === t.id).length || 0,
          changed_files: 0,
        })),
      truncated: false,
    };
  }
  window.myMateWorkbench = Object.freeze({
    state: () => ({
      page,
      id: identity?.device.id || "",
      revoked,
      online: navigator.onLine,
      linked: false,
      mode: location.protocol === "https:" ? "https" : "usb",
    }),
    start(key, id, verb, route, data) {
      if (!active(id) || calls.size >= 8 || calls.has(key)) return false;
      if (
        !(
          (verb === "GET" &&
            (route === "/remote/api/workbench" || thread.test(route) || readOnly.test(route))) ||
          (verb === "POST" && thread.test(route)) ||
          (verb === "OPEN" && ["team", "chat", "workflow", "approvals", "logout", "history"].includes(route))
        )
      )
        return false;
      const call = { id };
      calls.set(key, call);
      perform(verb, route, data).then(
        (result) => (call.value = JSON.stringify({ result })),
        (e) => (call.value = JSON.stringify({ error: e.message }))
      );
      setTimeout(() => calls.delete(key), 90000);
      return true;
    },
    read(key) {
      const call = calls.get(key);
      if (!call || !active(call.id)) return { expired: true };
      if (!call.value) return { waiting: true };
      const chunk = call.value.slice(0, /[\uD800-\uDBFF]/u.test(call.value[31999] || "") ? 31999 : 32000);
      call.value = call.value.slice(chunk.length);
      if (!call.value) calls.delete(key);
      return { chunk, more: !!call.value };
    },
  });
}
