// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { taskLimit } from "./limits.js";
// @ts-check
import { openCooperation } from "./host-cooperation.js";
import {
  createRemoteDraftController,
  formatRemoteSessionEvents,
  globalMonitor,
  mergeMonitorRows,
  monitorBucket,
} from "./attention.js";

/** @typedef {import("./types.d.ts").OpsPanelContext} OpsPanelContext */
/** @typedef {import("./types.d.ts").HostSummary} HostSummary */
/** @typedef {import("./types.d.ts").RewindPreviewResponse} RewindPreviewResponse */

const TOOLBOX_ITEMS = [
  {
    action: "global-monitor",
    title: "全局监控中心",
    desc: "跨主机与项目查看运行中任务、审核与 Token 消耗",
  },
  {
    action: "hosts-panel",
    title: "多主机管理",
    desc: "配对远端电脑、进入远端会话、发消息与中止任务",
  },
  {
    action: "triggers-panel",
    title: "自动化触发器",
    desc: "管理本机定时巡检、Heartbeat 与入站 Webhook",
  },
  {
    action: "ecosystem",
    title: "扩展生态",
    desc: "DAG 蓝图、受控 MCP、通知 Hooks、扩展 Agent 与插件包",
  },
  {
    action: "diagnose-perm",
    title: "权限诊断",
    desc: "核查执行、改派、验收、预览与终端 5 类授权来源",
  },
  {
    action: "attention-settings",
    title: "通知设置",
    desc: "审核与异常提醒开关及 Android 后台通知自检",
  },
];

/**
 * Renders the clean secondary Workspace Toolbox hub markup (shared by Desktop & Android).
 * Keeps primary Inbox / Chat screens focused on Conversations, DAG, Reviews & Rewind.
 * @param {(v: any) => string} esc
 */
export function toolboxMarkup(esc) {
  return '<div class="toolbox-grid">' +
    TOOLBOX_ITEMS.map(item =>
      '<button type="button" class="toolbox-card" data-do="' + esc(item.action) + '">' +
      '<strong>' + esc(item.title) + '</strong>' +
      '<small>' + esc(item.desc) + '</small>' +
      '</button>'
    ).join("") +
    '</div>';
}

/**
 * @param {OpsPanelContext} ctx
 */
export function openToolboxPanel(ctx) {
  ctx.dialog("工作台工具箱", toolboxMarkup(ctx.esc));
}

let remoteSessionGen = 0;
let disposeRemoteDraft = () => {};

const taskGroups = [["permission", "待授权"], ["review", "待审核"], ["running", "运行中"], ["issue", "异常"], ["resume", "待恢复"]];
const validId = id => typeof id === "string" && !!id && id === id.trim();

// host.list is a local snapshot. A previously successful route does not mean
// the worker is still online, and failed probes can update last_seen.
export function hostTaskState(host, now = Date.now()) {
  if (!host || !validId(host.id) || host.revoked || host.connection_state === "revoked") return "revoked";
  if (host.id === "local") return "live";
  if (host.authenticated !== true || host.connection_state === "unpaired") return "unpaired";
  if (!host.online || host.connection_state === "offline") return "offline";
  const age = now - Date.parse(host.last_heartbeat_at);
  return Number.isFinite(age) && age >= -30_000 && age < 120_000 ? "live" : "stale";
}

export function hostTaskSnapshot(hosts, localRows = [], now = Date.now()) {
  const active = [], unavailable = [];
  for (const host of hosts) {
    const state = hostTaskState(host, now);
    if (state === "revoked" || state === "unpaired") continue;
    if (state !== "live") {
      unavailable.push({ host, state });
      continue;
    }
    const owners = new Set((host.permissions || []).filter(p => p?.host_id === host.id && validId(p.id)).map(p => p.owner_id));
    const sessions = (host.sessions || []).filter(s => s?.host_id === host.id && validId(s.session_id) && !s.archived)
      .map(s => ({ ...s, approval: host.permissions ? owners.has(s.session_id) : s.approval }));
    active.push({ ...host, sessions });
  }
  const local = active.find(h => h.id === "local");
  const localById = new Map((local?.sessions || []).map(row => [row.session_id, row]));
  const localTasks = localRows.filter(r => r && (!r.host_id || r.host_id === "local")).map(r => {
    const current = localById.get(r.session_id || r.id);
    return current ? { ...r, ...current } : r;
  });
  const rows = mergeMonitorRows([...localTasks, ...(local?.sessions || [])], active).filter(r => !r.archived);
  const counts = Object.fromEntries(taskGroups.map(([group]) => [group, rows.filter(r => monitorBucket(r) === group).length]));
  return { active, unavailable, rows, counts };
}

function taskSummary(snapshot, esc, selected = "") {
  const unavailable = snapshot.unavailable.map(({ host, state }) =>
    '<p class="tm-note">' + esc(host.name) + (state === "offline" ? " · 离线" : " · 状态过期") +
    " · 未计入任务" + (host.last_heartbeat_at ? " · 上次同步 " + esc(new Date(host.last_heartbeat_at).toLocaleString()) : "") + "</p>"
  ).join("");
  return '<section class="host-task-summary" aria-label="跨主机任务">' +
    '<div class="tm-row-head"><strong>跨主机任务</strong><button class="soft" type="button" id="sync-host-tasks">刷新已配对主机</button></div>' +
    '<div class="attention-groups">' + taskGroups.map(([group, label]) =>
      '<button type="button" data-task-group="' + group + '" aria-pressed="' + (selected === group) + '">' +
      label + " <b>" + snapshot.counts[group] + "</b></button>").join("") + '</div>' +
    unavailable + '<p class="tm-note">远端显示最近同步的状态。超过 2 分钟未同步的主机需刷新后再操作。</p></section>';
}

/** @param {OpsPanelContext} ctx */
function bindTaskSummary(ctx, hosts, choose, redraw, expire = undefined) {
  const { modal, $, rpc, notify } = ctx;
  for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (modal.querySelectorAll("[data-task-group]"))) {
    b.onclick = () => choose(b.dataset.taskGroup);
  }
  const sync = $("sync-host-tasks");
  const deadlines = hosts.filter(h => h.id !== "local" && hostTaskState(h) === "live")
    .map(h => Date.parse(h.last_heartbeat_at) + 120_000);
  if (deadlines.length) {
    // Expire the local snapshot without probing a remote machine or erasing
    // the pairing form / unsent prompts in the host management dialog.
    const cancel = () => clearTimeout(timer);
    const timer = setTimeout(() => {
      modal.removeEventListener("close", cancel);
      if (!sync.isConnected || !modal.open) return;
      if (expire) return expire();
      const snapshot = hostTaskSnapshot(hosts, ctx.s.rows);
      const active = new Set(snapshot.active.map(h => h.id));
      for (const pill of /** @type {NodeListOf<HTMLElement>} */ (modal.querySelectorAll("[data-host-online]"))) {
        if (!active.has(pill.dataset.hostOnline)) {
          pill.classList.remove("completed");
          pill.textContent = "状态过期";
        }
      }
      const buttons = /** @type {NodeListOf<HTMLButtonElement>} */ (modal.querySelectorAll(
        "[data-host-open-session],[data-host-interrupt-session],[data-host-create-session]"));
      for (const b of buttons) {
        if (!active.has(b.dataset.hostId || b.dataset.hostCreateSession)) {
          b.disabled = true;
          b.textContent = "请先刷新";
        }
      }
      sync.closest(".host-task-summary").outerHTML = taskSummary(snapshot, ctx.esc);
      bindTaskSummary(ctx, hosts, choose, redraw);
    }, Math.max(0, Math.min(...deadlines) - Date.now()) + 10);
    modal.addEventListener("close", cancel, { once: true });
  }
  sync.onclick = async () => {
    sync.disabled = true;
    try {
      const targets = hosts.filter(h => h.id !== "local" && ["live", "stale", "offline"].includes(hostTaskState(h)));
      const result = await Promise.allSettled(targets.map(h => rpc("host.probe", { id: h.id })));
      if (!sync.isConnected || !modal.open) return;
      if (result.some(r => r.status === "rejected" || !r.value?.online)) notify("部分主机未能同步，已保留各自的缓存。");
      await redraw();
    } catch (error) { notify(error.message || "刷新主机失败。"); }
    finally { sync.disabled = false; }
  };
}

// Retrieve the full live command from the selected host. Cached permissions
// may lack a title and expiry, so are never sufficient to authorize a tool.
export function remotePermissions(board, hostId, sessionId, now = Date.now()) {
  if (!validId(hostId) || hostId === "local" || !validId(sessionId) || (board?.host_id && board.host_id !== hostId)) return [];
  if (!Array.isArray(board?.permissions)) return [];
  const seen = new Set(), duplicates = new Set();
  for (const p of board.permissions) {
    if (seen.has(p?.id)) duplicates.add(p?.id);
    seen.add(p?.id);
  }
  return board.permissions.filter(p => p && !duplicates.has(p.id) && validId(p.id) && p.owner_id === sessionId &&
    (!p.host_id || p.host_id === hostId) && validId(p.kind) && typeof p.title === "string" && p.title.trim() &&
    p.title.length <= 8000 && !/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(p.title) && Date.parse(p.expires_at) > now)
    .map(p => ({ ...p, host_id: hostId }));
}

export async function decideRemotePermission(rpc, hostId, sessionId, target, allow, current) {
  if (!current() || !validId(hostId) || hostId === "local" || target.host_id !== hostId ||
      target.owner_id !== sessionId || typeof allow !== "boolean") throw Error("审批来源已变化，请重新打开会话。");
  const board = await rpc("host.dispatch", { host_id: hostId, method: "overview", body: {} });
  const live = remotePermissions(board, hostId, sessionId).find(p => p.id === target.id);
  if (!current() || !live || ["title", "kind", "node_id", "provider", "expires_at", "workspace_id"].some(k => live[k] !== target[k])) {
    throw Error("请求已变化、过期或已处理，请刷新核对。");
  }
  return rpc("host.approve", { host_id: hostId, kind: "permission", permission_id: live.id, allow, remember: false });
}

/**
 * @param {OpsPanelContext} ctx
 * @param {string} hostId
 * @param {string} hostName
 * @param {string} sessionId
 * @param {(() => Promise<void>) | undefined} [onBack]
 */
export async function openRemoteSession(ctx, hostId, hostName, sessionId, onBack) {
  const { rpc, dialog, modal, $, esc, notify } = ctx;
  if (!validId(hostId) || hostId === "local" || !validId(sessionId)) throw Error("请选择有效的远端主机和会话。");
  const myGen = ++remoteSessionGen;
  disposeRemoteDraft();
  /** @param {string | undefined} st */
  const statusLabel = (st) => ({
    running: "运行中",
    generating: "执行中",
    reviewing: "验收中",
    idle: "空闲",
    error: "异常",
    failed: "失败",
    paused: "已暂停",
    completed: "已完成",
    interrupted: "已中止",
  }[st || ""] || st || "空闲");
  /** @param {string | undefined} st */
  const isRunning = (st) => ["running", "generating", "reviewing"].includes(String(st || ""));

  const draftCtrl = createRemoteDraftController({
    debounceMs: 250,
    save: (text) => rpc("host.draft", { host_id: hostId, session_id: sessionId, text }),
  });
  let renderSeq = 0;
  let sending = false;
  const cleanup = () => {
    draftCtrl.dispose();
    if (myGen === remoteSessionGen) remoteSessionGen++;
    modal.removeEventListener("close", cleanup);
  };
  disposeRemoteDraft = cleanup;
  modal.addEventListener("close", cleanup, { once: true });

  /** @param {string | null} [preserveText] */
  const renderRemote = async (preserveText = null) => {
    const myRender = ++renderSeq;
    const editsAtStart = draftCtrl.seq;
    const [detail, draftRes, board] = await Promise.all([
      rpc("host.dispatch", {
        host_id: hostId,
        method: "session.get",
        body: { id: sessionId, tail_turns: 8 },
      }),
      preserveText !== null
        ? Promise.resolve({ text: preserveText })
        : rpc("host.draft", { host_id: hostId, session_id: sessionId }).catch(() => ({ text: "" })),
      rpc("host.dispatch", { host_id: hostId, method: "overview", body: {} }).catch(() => null),
    ]);
    if (myGen !== remoteSessionGen || myRender !== renderSeq) return;
    const sess = detail?.session;
    if (!sess || (sess.session_id || sess.id) !== sessionId || (sess.host_id && sess.host_id !== hostId) ||
        (detail.host_id && detail.host_id !== hostId)) throw new Error("远端会话来源不一致，请刷新主机列表。");
    const pending = remotePermissions(board, hostId, sessionId);
    const permissionHtml = !board ? '<p class="tm-note">暂时无法核对远端授权请求，请刷新会话。</p>' :
      pending.map((p, index) => '<section class="tm-perm-row" data-host-permission>' +
      '<div class="tm-row-head"><strong>请求授权 · ' + esc(p.kind) + '</strong><small>有效至 ' +
      esc(new Date(p.expires_at).toLocaleTimeString()) + '</small></div>' +
      '<pre class="host-command">' + esc(p.title) + '</pre>' +
      '<div class="tm-actions"><button type="button" class="primary" data-remote-permission="' + index +
      '" data-decision="allow">仅允许这一次</button><button type="button" class="soft" data-remote-permission="' +
      index + '" data-decision="deny">拒绝</button></div></section>').join("");
    /** @type {HTMLTextAreaElement | null} */
    const existingInput = $("remote-session-prompt");
    const sameSession = existingInput?.dataset.source === String(myGen);
    const draftText = sameSession && draftCtrl.seq !== editsAtStart ? existingInput.value :
      preserveText ?? (sameSession ? existingInput.value : (draftRes?.text || ""));
    const { html: logHtml } = formatRemoteSessionEvents(sess.events, esc);
    const active = isRunning(sess.status);
    const reviewStep = sess.team?.phase === "awaiting_review" && sess.team?.reviewId
      ? (sess.team.steps || []).find((st) => st.id === sess.team.reviewId)
      : null;
    const reviewGateHtml = reviewStep
      ? '<div class="tm-perm-row" data-remote-review-gate>' +
        '<div class="tm-row-head"><strong>等待审核 · ' + esc(reviewStep.title || reviewStep.id) + '</strong>' +
        '<span class="pill">跨主机去重审批</span></div>' +
        '<small>' + esc((reviewStep.summary || "").slice(0, 220)) + '</small>' +
        '<div class="tm-actions">' +
        '<button type="button" id="remote-review-approve" class="primary">通过并继续</button>' +
        '<button type="button" id="remote-review-return" class="soft">退回修改</button>' +
        '</div></div>'
      : "";
    dialog("远端会话 · " + esc(hostName || hostId),
      '<div class="ops-modal">' +
      '<div class="tm-perm-row">' +
      '<div class="tm-row-head"><strong>' + esc(sess.title || sess.session_id || sess.id) + '</strong>' +
      '<span class="pill ' + (active ? "running" : "") + '">' + esc(statusLabel(sess.status)) + '</span></div>' +
      '<small>' + esc(hostName && hostName !== hostId ? hostName + " (" + hostId + ")" : hostId) + ' · ' + esc(sess.provider || "agent") +
      (sess.project ? " · " + esc(sess.project) : "") + '</small>' +
      '</div>' +
      permissionHtml + reviewGateHtml +
      '<div class="tm-list tm-log-box" id="remote-session-log">' + logHtml + '</div>' +
      '<div class="tm-form">' +
      '<label class="tm-input">发送消息' +
      '<textarea id="remote-session-prompt" rows="3" placeholder="输入给远端 Agent 的指令或追问…">' + esc(draftText) + '</textarea></label>' +
      '<div class="tm-actions">' +
      '<button type="button" id="remote-session-send" class="primary">发送</button>' +
      (active ? '<button type="button" id="remote-session-interrupt" class="danger">中止任务</button>' : "") +
      '<button type="button" id="remote-session-refresh" class="soft">刷新</button>' +
      (typeof onBack === "function" ? '<button type="button" id="remote-session-back" class="soft">‹ 返回主机列表</button>' : "") +
      '</div></div></div>');

    const logEl = $("remote-session-log");
    if (logEl) logEl.scrollTop = logEl.scrollHeight;

    /** @type {HTMLTextAreaElement | null} */
    const promptEl = $("remote-session-prompt");
    if (promptEl) {
      promptEl.dataset.source = String(myGen);
      promptEl.oninput = () => {
        if (promptEl.value.length > taskLimit) notify("超过 24,000 字的草稿仅保留在当前输入框，请缩短后再发送。");
        draftCtrl.onInput(promptEl.value);
      };
      promptEl.onblur = () => {
        if (!sending) void draftCtrl.flush(promptEl.value);
      };
    }

    const current = () => myGen === remoteSessionGen && myRender === renderSeq && modal.open &&
      Boolean(promptEl?.isConnected);
    const decisions = /** @type {NodeListOf<HTMLButtonElement>} */ (modal.querySelectorAll("[data-remote-permission]"));
    for (const b of decisions) {
      b.onclick = async () => {
        if (!current() || b.disabled) return;
        for (const btn of decisions) btn.disabled = true;
        try {
          const answer = await decideRemotePermission(rpc, hostId, sessionId, pending[Number(b.dataset.remotePermission)],
            b.dataset.decision === "allow", current);
          if (!current()) return;
          notify(answer?.duplicate ? "该请求已处理，没有重复审批。" : "远端授权决定已提交。");
          await rpc("host.probe", { id: hostId }).catch(() => {});
          if (current()) await renderRemote(promptEl.value);
        } catch (err) {
          if (myGen === remoteSessionGen) notify(err.message || "无法确认审批结果，请刷新会话。");
        } finally {
          for (const btn of decisions) btn.disabled = false;
        }
      };
    }

    $("remote-session-send").onclick = async () => {
      if (sending || !current()) return;
      const text = promptEl ? promptEl.value.trim() : "";
      if (!text) return notify("请输入要发送给远端 Agent 的消息。");
      if (text.length > taskLimit) return notify("超过 24,000 字，内容未发送。");
      sending = true;
      const token = draftCtrl.beginSend();
      const button = $("remote-session-send");
      button.disabled = true;
      button.textContent = "核对并发送中…";
      try {
        await ctx.sendRemote(hostId, {
          id:sessionId, action:"send", prompt:text, revision:Number(sess.revision || 0),
        }, () => current() && token.stillAtSendSeq(), detail.host_binding);
        if (token.stillAtSendSeq()) promptEl.value = "";
        await token.finishClear();
        if (myGen !== remoteSessionGen) return;
        const newerTyping = promptEl && !token.stillAtSendSeq() ? promptEl.value : "";
        notify("已发送消息到远端 Agent");
        await renderRemote(newerTyping).catch(() => notify("消息已接收，未能刷新远端会话。"));
      } catch (err) {
        if (promptEl && token.stillAtSendSeq()) draftCtrl.onInput(promptEl.value);
        notify(/** @type {any} */ (err)?.message || "发送远端消息失败。");
      } finally {
        button.disabled = false;
        button.textContent = "发送";
        sending = false;
      }
    };

    const approveBtn = $("remote-review-approve");
    if (approveBtn && reviewStep) {
      approveBtn.onclick = async () => {
        approveBtn.disabled = true;
        try {
          const res = await rpc("host.approve", {
            host_id: hostId,
            kind: "team_review",
            session_id: sessionId,
            node_id: reviewStep.id,
            operation: "approve_step",
            revision: Number(sess.revision || 0),
            review_revision: Number(sess.team_review_revision ?? sess.revision ?? 0),
          });
          notify(res?.duplicate ? "该审核已去重，未重复提交" : "已通过远端审核并继续执行");
          await renderRemote();
        } catch (err) {
          notify(/** @type {any} */ (err)?.message || "远端审核失败。");
          approveBtn.disabled = false;
        }
      };
    }
    const returnBtn = $("remote-review-return");
    if (returnBtn && reviewStep) {
      returnBtn.onclick = async () => {
        const feedback = (promptEl?.value || "").trim() || "请补充检查后再提交审核";
        returnBtn.disabled = true;
        try {
          const res = await rpc("host.approve", {
            host_id: hostId,
            kind: "team_review",
            session_id: sessionId,
            node_id: reviewStep.id,
            operation: "return_step",
            revision: Number(sess.revision || 0),
            review_revision: Number(sess.team_review_revision ?? sess.revision ?? 0),
            prompt: feedback,
          });
          notify(res?.duplicate ? "该退回决定已去重，未重复提交" : "已退回远端节点修改");
          await renderRemote("");
        } catch (err) {
          notify(/** @type {any} */ (err)?.message || "退回远端节点失败。");
          returnBtn.disabled = false;
        }
      };
    }
    const interruptBtn = $("remote-session-interrupt");
    if (interruptBtn) {
      interruptBtn.onclick = async () => {
        const keepDraft = promptEl ? promptEl.value : "";
        try {
          await rpc("host.dispatch", {
            host_id: hostId,
            method: "session.command",
            body: {
              id: sessionId,
              action: "interrupt",
              revision: Number(sess.revision || 0),
              request_id: crypto.randomUUID(),
            },
          });
          notify("已中止远端主机上的任务");
          await renderRemote(keepDraft);
        } catch (err) {
          notify(/** @type {any} */ (err)?.message || "中止远端任务失败。");
        }
      };
    }

    $("remote-session-refresh").onclick = async () => {
      const keepDraft = promptEl ? promptEl.value : "";
      try { await renderRemote(keepDraft); } catch (err) { notify(/** @type {any} */ (err)?.message || "刷新远端会话失败。"); }
    };
    const backBtn = $("remote-session-back");
    if (backBtn && typeof onBack === "function") {
      backBtn.onclick = async () => {
        if (promptEl && !sending) await draftCtrl.flush(promptEl.value);
        cleanup();
        try { await onBack(); } catch (err) { notify(/** @type {any} */ (err)?.message || "返回主机列表失败。"); }
      };
    }
  };
  await renderRemote();
}

/**
 * @param {OpsPanelContext} ctx
 * @param {{host?: string, project?: string, agent?: string, status?: string}} [initial]
 */
export async function openGlobalMonitor(ctx, initial = {}) {
  const { s, rpc, dialog, $, esc } = ctx;
  /** @type {HostSummary[]} */
  let hosts = [];
  let unavailable = false;
  try { hosts = (await rpc("host.list")).hosts || []; } catch { unavailable = true; }
  const filterState = { host: "", project: "", agent: "", status: "all", ...initial };
  /** @type {Map<string, string>} */
  const projMap = new Map();
  for (const w of s.workspaces || []) projMap.set(w.id, w.name);
  for (const h of hosts) {
    if (hostTaskState(h) !== "live" || h.id === "local") continue;
    for (const w of h.workspaces || []) {
      if (w?.workspace_id && !projMap.has(w.workspace_id)) {
        projMap.set(w.workspace_id, w.display_name || (h.name + " · " + w.name));
      }
    }
  }
  const drawMonitor = () => {
    const snapshot = hostTaskSnapshot(hosts, s.rows);
    if (filterState.host && !snapshot.active.some(h => h.id === filterState.host)) filterState.host = "";
    const res = globalMonitor({
      hosts: snapshot.active, rows: snapshot.rows,
      filterHost: filterState.host, filterProject: filterState.project,
      filterAgent: filterState.agent, filterStatus: filterState.status,
    }, esc);
    const hostOpts = '<option value="">全部主机</option>' + snapshot.active.map(h =>
      '<option value="' + esc(h.id) + '"' + (filterState.host === h.id ? " selected" : "") + '>' + esc(h.name) + '</option>').join("");
    const projOpts = '<option value="">全部项目</option>' + [...projMap.entries()].map(([id, label]) =>
      '<option value="' + esc(id) + '"' + (filterState.project === id ? " selected" : "") + '>' + esc(label) + '</option>').join("");
    const agentOpts = [["", "全部 Agent"], ["codex", "Codex"], ["claude", "Claude Code"], ["antigravity", "Antigravity"], ["gemini", "Gemini CLI"]].map(([v, l]) =>
      '<option value="' + v + '"' + (filterState.agent === v ? " selected" : "") + '>' + l + '</option>').join("");
    const statusOpts = [["all", "全部状态"], ["running", "运行中"], ["review", "待审核"], ["permission", "待授权"], ["issue", "异常"], ["resume", "待恢复"], ["queued", "排队"]].map(([v, l]) =>
      '<option value="' + v + '"' + (filterState.status === v ? " selected" : "") + '>' + l + '</option>').join("");
    dialog("全局任务监控",
      '<div class="ops-modal ops-wide">' +
      (unavailable ? '<p class="tm-note">无法读取主机列表，仅显示本机任务。</p>' : "") +
      taskSummary(snapshot, esc, filterState.status) +
      '<div class="monitor-filters">' +
      '<select id="mon-host" aria-label="主机">' + hostOpts + '</select>' +
      '<select id="mon-proj" aria-label="项目">' + projOpts + '</select>' +
      '<select id="mon-agent" aria-label="Agent">' + agentOpts + '</select>' +
      '<select id="mon-status" aria-label="状态">' + statusOpts + '</select></div>' +
      res.html + '</div>');
    bindTaskSummary(ctx, hosts, group => {
      filterState.status = filterState.status === group ? "all" : group;
      filterState.host = filterState.project = filterState.agent = "";
      drawMonitor();
    }, () => openGlobalMonitor(ctx, filterState), drawMonitor);
    $("mon-host").onchange = (/** @type {any} */ e) => { filterState.host = e.target.value; drawMonitor(); };
    $("mon-proj").onchange = (/** @type {any} */ e) => { filterState.project = e.target.value; drawMonitor(); };
    $("mon-agent").onchange = (/** @type {any} */ e) => { filterState.agent = e.target.value; drawMonitor(); };
    $("mon-status").onchange = (/** @type {any} */ e) => { filterState.status = e.target.value; drawMonitor(); };
  };
  drawMonitor();
}

/**
 * @param {OpsPanelContext} ctx
 */
export async function openHostsPanel(ctx) {
  const { rpc, dialog, modal, $, esc, notify } = ctx;
  const renderHosts = async () => {
    /** @type {{ hosts?: HostSummary[], cooperation?: boolean }} */
    const { hosts = [], cooperation } = await rpc("host.list");
    /** @param {HostSummary} h */
    const stateLabel = (h) => ({ revoked: "已撤销", unpaired: "未配对", live: "在线", stale: "状态过期", offline: "离线" })[hostTaskState(h)];
    /** @param {HostSummary} h */
    const statePill = (h) => h.revoked ? "failed" : hostTaskState(h) === "live" ? "completed" : "";
    /** @param {string | undefined} st */
    const statusText = (st) => ({
      running: "运行中",
      generating: "执行中",
      reviewing: "验收中",
      idle: "空闲",
      error: "异常",
      failed: "失败",
      paused: "已暂停",
      completed: "已完成",
      interrupted: "已中止",
    }[st || ""] || st || "空闲");
    /** @param {string | undefined} st */
    const isActiveStatus = (st) => ["running", "generating", "reviewing"].includes(String(st || ""));
    const snapshot = hostTaskSnapshot(hosts, ctx.s.rows);
    const hasRemote = hosts.some(h => h.id !== "local" && !["revoked", "unpaired"].includes(hostTaskState(h)));
    const rows = hosts.map(h => {
      const isRemote = h.id !== "local";
      const liveHost = snapshot.active.find(host => host.id === h.id);
      const sessList = liveHost?.sessions || [];
      const wsList = Array.isArray(h.workspaces) ? h.workspaces : [];
      const sessionsHtml = isRemote && liveHost
        ? (sessList.length
            ? '<div class="tm-list">' + sessList.slice(0, 12).map(sess =>
                '<div class="tm-perm-row">' +
                '<div class="tm-row-head"><strong>' + esc(sess.title || sess.session_id) + '</strong>' +
                '<span class="pill ' + (isActiveStatus(sess.status) ? "running" : "") + '">' + esc(statusText(sess.status)) + '</span></div>' +
                '<small>' + esc(sess.provider || "agent") + (sess.project ? " · " + esc(sess.project) : "") + '</small>' +
                '<div class="tm-actions">' +
                '<button type="button" class="primary" data-host-open-session="' + esc(sess.session_id) + '" data-host-id="' + esc(h.id) + '" data-host-name="' + esc(h.name) + '">进入会话</button>' +
                (isActiveStatus(sess.status)
                  ? '<button type="button" class="danger" data-host-interrupt-session="' + esc(sess.session_id) + '" data-host-id="' + esc(h.id) + '" data-session-rev="' + Number(sess.revision || 0) + '">中止</button>'
                  : "") +
                '</div></div>'
              ).join("") + '</div>'
            : '<small>暂无远端会话</small>')
        : "";
      const createHtml = isRemote && liveHost
        ? '<details class="tm-section"><summary>＋ 新建远端会话</summary><div class="tm-form">' +
          '<div class="tm-row-2">' +
          '<label class="tm-input">远端项目<select data-remote-new-ws="' + esc(h.id) + '">' +
          '<option value="">仅对话</option>' +
          wsList.map(w => '<option value="' + esc(w.workspace_id) + '">' + esc(w.display_name || w.name) + '</option>').join("") +
          '</select></label>' +
          '<label class="tm-input">Agent<select data-remote-new-provider="' + esc(h.id) + '">' +
          '<option value="codex">Codex</option><option value="claude">Claude Code</option><option value="antigravity">Antigravity</option><option value="gemini">Gemini CLI</option>' +
          '</select></label></div>' +
          '<label class="tm-input">首条指令<textarea rows="2" data-remote-new-prompt="' + esc(h.id) + '" placeholder="向远端 Agent 下发任务指令…"></textarea></label>' +
          '<div class="tm-actions"><button type="button" class="primary" data-host-create-session="' + esc(h.id) + '" data-host-name="' + esc(h.name) + '">创建并发送</button></div></div></details>'
        : "";
      return '<div class="tm-perm-row">' +
        '<div class="tm-row-head"><strong>' + esc(h.name) + '</strong>' +
        '<span class="pill ' + statePill(h) + '"' + (liveHost ? ' data-host-online="' + esc(h.id) + '"' : "") + '>' + stateLabel(h) + '</span></div>' +
        '<small>' + (h.active_route ? esc(h.active_route) + " · " : "") +
        '项目 ' + wsList.length + (liveHost ? ' · 会话 ' + sessList.length : " · 会话暂不可用") +
        (wsList.length ? '（' + esc(wsList.map(w => w.display_name || w.name).join("、")) + '）' : "") + '</small>' +
        (!["revoked", "unpaired"].includes(hostTaskState(h)) && isRemote
          ? '<div class="tm-actions">' +
            (!h.online ? '<button type="button" class="primary" data-host-reconnect="' + esc(h.id) + '">自动重连</button>' : "") +
            '<button type="button" class="soft" data-host-switch="' + esc(h.id) + '">切换当前</button>' +
            '<button type="button" class="soft" data-host-probe="' + esc(h.id) + '">探测状态</button>' +
            '<button type="button" class="danger" data-host-revoke="' + esc(h.id) + '">撤销授权</button></div>'
          : "") +
        sessionsHtml +
        createHtml +
        '</div>';
    }).join("") || '<p class="tm-note">暂无已注册主机。</p>';
    dialog("多主机管理",
      '<div class="ops-modal">' + taskSummary(snapshot, esc) +
      (cooperation ? '<div class="tm-actions"><button type="button" class="primary" id="cooperate">跨主机分工与集成</button></div>' : '') + rows +
      '<details class="tm-section"' + (!hasRemote ? " open" : "") + '><summary>＋ 配对连接远端主机</summary>' +
      '<div class="tm-form">' +
      '<div class="tm-row-2">' +
      '<label class="tm-input">主机名称<input id="conn-host-name" type="text" placeholder="如：公司台式机" maxlength="64"></label>' +
      '<label class="tm-input">配对码<input id="conn-host-code" type="text" placeholder="远端显示的配对码" maxlength="64"></label>' +
      '</div>' +
      '<label class="tm-input">主机地址<input id="conn-host-origin" type="text" placeholder="https://remote-ade.example.com 或 http://127.0.0.1:6385" maxlength="200"></label>' +
      '<div class="tm-actions"><button type="button" id="conn-host-btn" class="primary">配对并连接</button>' +
      '</div></div></details></div>');
    bindTaskSummary(ctx, hosts, group => openGlobalMonitor(ctx, { status: group }).catch(err => notify(err.message)), renderHosts);
    if (cooperation) $("cooperate").onclick = () => openCooperation(ctx,hosts,renderHosts);
    $("conn-host-btn").onclick = async () => {
      const name = $("conn-host-name").value.trim();
      const origin = $("conn-host-origin").value.trim();
      const code = $("conn-host-code").value.trim();
      if (!origin || !code) return notify("请填写远端主机地址和配对码。");
      try {
        await rpc("host.connect", { id: "host-" + crypto.randomUUID().slice(0, 8), name: name || origin, origin, code });
        notify("已认证并连接远端主机 · " + (name || origin));
        await renderHosts();
      } catch (err) { notify(/** @type {any} */ (err)?.message); }
    };
    for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (modal.querySelectorAll("[data-host-reconnect]"))) {
      b.onclick = async () => {
        b.disabled = true;
        try {
          const r = await rpc("host.reconnect", { id: b.dataset.hostReconnect });
          notify(r.online ? "远端主机已重连并同步最新状态" : "仍无法连到远端主机，草稿与状态已保留");
          await renderHosts();
        } catch (err) { notify(/** @type {any} */ (err)?.message); b.disabled = false; }
      };
    }
    for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (modal.querySelectorAll("[data-host-switch]"))) {
      b.onclick = async () => {
        try {
          const r = await rpc("host.switch", { id: b.dataset.hostSwitch });
          notify("已切换当前关注主机 · " + (r?.host?.name || b.dataset.hostSwitch));
          await renderHosts();
        } catch (err) { notify(/** @type {any} */ (err)?.message); }
      };
    }
    for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (modal.querySelectorAll("[data-host-probe]"))) {
      b.onclick = async () => {
        try {
          const r = await rpc("host.probe", { id: b.dataset.hostProbe });
          notify(r.online ? "主机在线且已同步任务状态" : "主机当前离线");
          await renderHosts();
        } catch (err) { notify(/** @type {any} */ (err)?.message); }
      };
    }
    for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (modal.querySelectorAll("[data-host-revoke]"))) {
      b.onclick = async () => {
        try {
          await rpc("host.revoke", { id: b.dataset.hostRevoke });
          notify("已撤销主机授权并阻断全部线路");
          await renderHosts();
        } catch (err) { notify(/** @type {any} */ (err)?.message); }
      };
    }
    for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (modal.querySelectorAll("[data-host-open-session]"))) {
      b.onclick = async () => {
        try {
          const hid = b.dataset.hostId || "";
          await openRemoteSession(ctx, hid, b.dataset.hostName || hid, b.dataset.hostOpenSession || "", renderHosts);
        } catch (err) { notify(/** @type {any} */ (err)?.message || "无法进入远端会话。"); }
      };
    }
    for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (modal.querySelectorAll("[data-host-interrupt-session]"))) {
      b.onclick = async () => {
        try {
          await rpc("host.dispatch", {
            host_id: b.dataset.hostId,
            method: "session.command",
            body: {
              id: b.dataset.hostInterruptSession,
              action: "interrupt",
              revision: Number(b.dataset.sessionRev || 0),
              request_id: crypto.randomUUID(),
            },
          });
          notify("已向远端主机发送中止指令");
          await rpc("host.probe", { id: b.dataset.hostId }).catch(() => {});
          await renderHosts();
        } catch (err) { notify(/** @type {any} */ (err)?.message || "中止远端任务失败。"); }
      };
    }
    for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (modal.querySelectorAll("[data-host-create-session]"))) {
      b.onclick = async () => {
        if (b.disabled || !b.isConnected || !modal.open) return;
        const hid = b.dataset.hostCreateSession || "";
        const hname = b.dataset.hostName || hid;
        /** @type {HTMLSelectElement | null} */
        const wsSel = modal.querySelector('[data-remote-new-ws="' + hid + '"]');
        /** @type {HTMLSelectElement | null} */
        const provSel = modal.querySelector('[data-remote-new-provider="' + hid + '"]');
        /** @type {HTMLTextAreaElement | null} */
        const promptEl = modal.querySelector('[data-remote-new-prompt="' + hid + '"]');
        const prompt = promptEl ? promptEl.value.trim() : "";
        if (!prompt) return notify("请输入发送给远端 Agent 的首条指令。");
        /** @type {Record<string, any>} */
        const body = {
          provider: provSel ? provSel.value : "codex",
          prompt,
        };
        if (wsSel && wsSel.value) body.workspace_id = wsSel.value;
        const current = () => b.isConnected && modal.open && promptEl.value.trim() === prompt &&
          provSel?.value === body.provider && (wsSel?.value || "") === (body.workspace_id || "");
        b.disabled = true;
        b.textContent = "核对并发送中…";
        try {
          const created = await ctx.sendRemote(hid, body, current, hosts.find(h=>h.id===hid)?.host_binding);
          const newSid = created.session.session_id;
          notify("远端主机已接收任务。");
          if (!current()) return;
          promptEl.value = "";
          await rpc("host.probe", { id: hid }).catch(() => {});
          if (b.isConnected && modal.open && !promptEl.value)
            await openRemoteSession(ctx, hid, hname, newSid, renderHosts)
              .catch(() => notify("任务已接收，请从远端列表打开会话。"));
        } catch (err) { notify(/** @type {any} */ (err)?.message || "创建远端会话失败。"); }
        finally { b.disabled = false; b.textContent = "创建并发送"; }
      };
    }
  };
  await renderHosts();
}

/**
 * @param {OpsPanelContext} ctx
 */
export async function openTriggersPanel(ctx) {
  const { s, rpc, dialog, modal, $, esc, notify, workspaceSelection } = ctx;
  const PRESETS = [
    [900, 15, 60, "15 分钟"],
    [3600, 1, 3600, "1 小时"],
    [21600, 6, 3600, "6 小时"],
    [86400, 1, 86400, "每天"],
  ];
  /** @param {number | undefined} sec */
  const fmtInterval = (sec) => {
    if (!sec) return "事件触发";
    if (sec % 86400 === 0) return sec === 86400 ? "每天" : "每 " + (sec / 86400) + " 天";
    if (sec % 3600 === 0) return "每 " + (sec / 3600) + " 小时";
    if (sec % 60 === 0) return "每 " + (sec / 60) + " 分钟";
    return "每 " + sec + " 秒";
  };
  /** @param {string | undefined} iso */
  const fmtTs = (iso) => {
    if (!iso) return "—";
    try {
      return new Date(iso).toLocaleString([], { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
    } catch { return iso; }
  };
  /** @type {Record<string, string>} */
  const kindLabel = { schedule: "定时", heartbeat: "心跳", webhook: "Webhook" };
  /** @type {Record<string, string>} */
  const createLabel = { schedule: "创建定时器", heartbeat: "创建会话心跳", webhook: "创建 Webhook" };
  /** @type {Record<string, string>} */
  const statusText = {
    claimed: "执行中",
    triggered: "已执行",
    duplicate: "已去重",
    disabled: "已暂停",
    gated: "已拦截",
    misfire_skipped: "错过跳过",
    error: "失败",
  };
  let activeKind = "schedule";

  const renderTriggers = async () => {
    const { items: triggers = [] } = await rpc("trigger.list");
    const activeWs = workspaceSelection(s).id || s.workspaces?.[0]?.id || "";
    const wsMap = new Map((s.workspaces || []).map((/** @type {any} */ w) => [w.id, w.name]));
    const wsChoices = '<option value="">不绑定项目</option>' + (s.workspaces || []).map((/** @type {any} */ w) =>
      '<option value="' + esc(w.id) + '"' + (w.id === activeWs ? " selected" : "") + '>' + esc(w.name) + '</option>'
    ).join("");
    const sessions = (s.rows || []).filter((/** @type {any} */ r) => r.session_id && !r.archived);
    const activeSid = s.detail?.session_id || (sessions.some((/** @type {any} */ r) => r.session_id === s.id) ? s.id : sessions[0]?.session_id || "");
    const sessChoices = sessions.length
      ? sessions.map((/** @type {any} */ r) =>
          '<option value="' + esc(r.session_id) + '"' + (r.session_id === activeSid ? " selected" : "") + '>' +
          esc(r.title || r.session_id) + '</option>'
        ).join("")
      : '<option value="">暂无可用会话（请先新建对话）</option>';
    const sessMap = new Map(sessions.map((/** @type {any} */ r) => [r.session_id, r.title || r.session_id]));

    const rows = triggers.map((/** @type {any} */ tr) => {
      const last = tr.runs?.length ? tr.runs[tr.runs.length - 1] : null;
      const scopeName = tr.session_id ? (sessMap.get(tr.session_id) || "已绑定会话") : tr.workspace_id ? (wsMap.get(tr.workspace_id) || "") : "";
      const nextPart = tr.enabled && tr.kind !== "webhook" ? "下次 " + fmtTs(tr.next_run_at) + " · " : "";
      const lastPart = last ? "上次 " + (statusText[last.status] || last.status) + " (" + fmtTs(last.at) + ")" : "尚未执行";
      const reasonDesc = last?.reason || tr.last_reason || "";
      const promptPreview = tr.prompt ? (tr.prompt.length > 88 ? tr.prompt.slice(0, 88) + "…" : tr.prompt) : "";
      return '<div class="tm-perm-row">' +
        '<div class="tm-row-head"><strong>' + esc(tr.name) + '</strong>' +
        '<span class="tm-badges">' +
        '<span class="pill">' + esc(kindLabel[tr.kind] || tr.kind) + (tr.interval_seconds ? " · " + esc(fmtInterval(tr.interval_seconds)) : "") + '</span>' +
        '<span class="pill ' + (tr.enabled ? "completed" : "") + '">' + (tr.enabled ? "启用中" : "已暂停") + '</span>' +
        '</span></div>' +
        (promptPreview ? '<small>' + esc(promptPreview) + '</small>' : "") +
        '<small>' + esc(nextPart + lastPart + (scopeName ? " · " + scopeName : "")) +
        (reasonDesc ? " · " + esc(reasonDesc) : "") + '</small>' +
        '<div class="tm-actions">' +
        '<button type="button" class="soft" data-trig-fire="' + esc(tr.id) + '">立即试跑</button>' +
        '<button type="button" class="soft" data-trig-toggle="' + esc(tr.id) + '" data-enabled="' + (!tr.enabled) + '">' + (tr.enabled ? "暂停" : "启用") + '</button>' +
        '<button type="button" class="danger" data-trig-del="' + esc(tr.id) + '">删除</button></div></div>';
    }).join("");

    const formInner =
      '<div class="tm-seg" role="tablist" aria-label="触发方式">' +
      '<button type="button" data-tr-kind="schedule" aria-selected="true">定时执行</button>' +
      '<button type="button" data-tr-kind="heartbeat" aria-selected="false">会话心跳</button>' +
      '<button type="button" data-tr-kind="webhook" aria-selected="false">本地 Webhook</button>' +
      '</div>' +
      '<div class="tm-input" id="tr-cycle-box"><span>执行频率</span>' +
      '<div class="tm-chips">' +
      PRESETS.map(([sec, , , label]) =>
        '<button type="button" class="tm-chip" data-tr-preset="' + sec + '" aria-pressed="' + (sec === 3600) + '">' + label + '</button>'
      ).join("") +
      '</div>' +
      '<div class="tm-inline-pair">' +
      '<input id="tr-amount" type="number" min="1" step="1" value="1" aria-label="间隔数值">' +
      '<select id="tr-unit" aria-label="时间单位">' +
      '<option value="60">分钟</option><option value="3600" selected>小时</option><option value="86400">天</option><option value="1">秒</option>' +
      '</select></div></div>' +
      '<div class="tm-row-2">' +
      '<label class="tm-input" id="tr-ws-box">目标项目<select id="tr-ws">' + wsChoices + '</select></label>' +
      '<label class="tm-input" id="tr-sess-box" hidden>绑定会话<select id="tr-session"' + (sessions.length ? "" : " disabled") + '>' + sessChoices + '</select></label>' +
      '<label class="tm-input" id="tr-misfire-box">休眠错过时<select id="tr-misfire"><option value="skip">跳过本次</option><option value="run_once">唤醒后补跑一次</option></select></label>' +
      '<label class="tm-input" id="tr-source-box" hidden>事件标识（可选）<input id="tr-source" type="text" placeholder="如：git.post-commit" maxlength="120"></label>' +
      '</div>' +
      '<label class="tm-input"><span id="tr-prompt-label">执行指令</span>' +
      '<textarea id="tr-prompt" rows="3" maxlength="4000" placeholder="到点后交给 Agent 执行的任务，例如：运行测试套件并汇总失败项…"></textarea></label>' +
      '<label class="tm-input">名称（可选）<input id="tr-name" type="text" placeholder="如：每日构建巡检（留空自动命名）" maxlength="80"></label>' +
      '<div class="tm-actions"><button type="button" id="tr-create" class="primary">创建定时器</button></div>';

    const formBlock = triggers.length
      ? '<details class="tm-section"><summary>＋ 新建定时器 / 触发器</summary><div class="tm-form">' + formInner + '</div></details>'
      : '<div class="tm-card-form">' + formInner + '</div>';

    const flowBanner =
      '<div class="tm-perm-row"><div class="tm-row-head">' +
      '<strong>⏰ 定时 / 飞书·钉钉·企微入站 ──▶ 🤖 Agent 任务 ──▶ 🔔 飞书 / 企微 / 钉钉</strong>' +
      '<button type="button" class="soft" data-do="ecosystem" data-tab="hooks">出站通知 →</button>' +
      '</div><small>无头服务（ade serve）支持双向回调 <code>POST /webhook/feishu|dingtalk|wecom/&lt;trigger_id&gt;</code>，与应用内审批共用业务处理（已完成本地验签、状态/通过/带意见驳回与重复投递去重验证；实连真实企业群前建议保留应用内审批）。</small></div>';

    dialog("自动化", '<div class="ops-modal">' + flowBanner + rows + formBlock + '</div>');

    const syncPresetChips = () => {
      const sec = Math.round((Number($("tr-amount")?.value) || 0) * (Number($("tr-unit")?.value) || 0));
      for (const chip of /** @type {NodeListOf<HTMLButtonElement>} */ (modal.querySelectorAll("[data-tr-preset]"))) {
        chip.setAttribute("aria-pressed", String(Number(chip.dataset.trPreset) === sec));
      }
    };

    /** @param {string} kind */
    const applyKind = (kind) => {
      activeKind = kind;
      const timed = kind === "schedule" || kind === "heartbeat";
      for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (modal.querySelectorAll("[data-tr-kind]"))) {
        b.setAttribute("aria-selected", String(b.dataset.trKind === kind));
      }
      $("tr-cycle-box").hidden = !timed;
      $("tr-misfire-box").hidden = !timed;
      $("tr-ws-box").hidden = kind === "heartbeat";
      $("tr-sess-box").hidden = kind !== "heartbeat";
      $("tr-source-box").hidden = kind !== "webhook";
      $("tr-prompt-label").textContent = kind === "heartbeat" ? "巡检指令" : kind === "webhook" ? "触发后执行指令" : "执行指令";
      $("tr-create").textContent = createLabel[kind] || "创建触发器";
    };
    applyKind(activeKind);

    for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (modal.querySelectorAll("[data-tr-kind]"))) {
      b.onclick = () => applyKind(b.dataset.trKind || "schedule");
    }
    for (const chip of /** @type {NodeListOf<HTMLButtonElement>} */ (modal.querySelectorAll("[data-tr-preset]"))) {
      chip.onclick = () => {
        const hit = PRESETS.find(([sec]) => sec === Number(chip.dataset.trPreset));
        if (!hit) return;
        $("tr-amount").value = String(hit[1]);
        $("tr-unit").value = String(hit[2]);
        syncPresetChips();
      };
    }
    $("tr-amount").oninput = syncPresetChips;
    $("tr-unit").onchange = syncPresetChips;

    $("tr-create").onclick = async () => {
      const prompt = $("tr-prompt").value.trim();
      if (!prompt) return notify("请填写触发后要执行的指令。");
      const rawName = $("tr-name").value.trim();
      const name = rawName || prompt.replace(/\s+/g, " ").slice(0, 28);
      const kind = activeKind;
      const timed = kind === "schedule" || kind === "heartbeat";
      const interval_seconds = Math.round((Number($("tr-amount")?.value) || 0) * (Number($("tr-unit")?.value) || 60));
      if (timed && (!Number.isSafeInteger(interval_seconds) || interval_seconds < 10)) {
        return notify("定时间隔至少为 10 秒。");
      }
      const session_id = $("tr-session")?.value || "";
      if (kind === "heartbeat" && !session_id) {
        return notify("请先新建并选择一条要绑定心跳的会话。");
      }
      const wsId = $("tr-ws")?.value || "";
      const event_source = $("tr-source")?.value.trim() || "";
      const misfire_policy = $("tr-misfire")?.value === "run_once" ? "run_once" : "skip";
      try {
        await rpc("trigger.create", {
          name, kind, prompt, misfire_policy,
          ...(kind === "heartbeat" ? { session_id } : wsId ? { workspace_id: wsId } : {}),
          ...(timed ? { interval_seconds } : {}),
          ...(kind === "webhook" && event_source ? { event_source } : {}),
          public_endpoint: false,
        });
        notify("已创建 · " + name);
        await renderTriggers();
      } catch (err) { notify(/** @type {any} */ (err)?.message); }
    };
    for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (modal.querySelectorAll("[data-trig-toggle]"))) {
      b.onclick = async () => {
        try {
          await rpc("trigger.toggle", { id: b.dataset.trigToggle, enabled: b.dataset.enabled === "true" });
          await renderTriggers();
        } catch (err) { notify(/** @type {any} */ (err)?.message); }
      };
    }
    for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (modal.querySelectorAll("[data-trig-fire]"))) {
      b.onclick = async () => {
        try {
          const res = await rpc("trigger.fire", { id: b.dataset.trigFire, delivery_id: "manual-" + crypto.randomUUID() });
          const st = res.run?.status || res.status || "unknown";
          notify(st === "triggered" ? "已触发执行" : "触发结果：" + (res.run?.reason || statusText[st] || st));
          await renderTriggers();
        } catch (err) { notify(/** @type {any} */ (err)?.message); }
      };
    }
    for (const b of /** @type {NodeListOf<HTMLButtonElement>} */ (modal.querySelectorAll("[data-trig-del]"))) {
      b.onclick = async () => {
        try {
          await rpc("trigger.delete", { id: b.dataset.trigDel });
          await renderTriggers();
        } catch (err) { notify(/** @type {any} */ (err)?.message); }
      };
    }
  };
  await renderTriggers();
}

/**
 * @param {OpsPanelContext} ctx
 * @param {string} sessionId
 * @param {number} [to_sequence]
 */
export async function openRewindRecoveryDialog(ctx, sessionId, to_sequence) {
  const { s, rpc, dialog, modal, $, esc, notify, change, schedule } = ctx;
  const revision = s.detail?.revision;
  const sameSession = () => s.id === sessionId && s.detail?.session_id === sessionId;
  if (!sameSession()) return;
  dialog("对话与文件回退预览",
    '<p id="rewind-wait" class="tm-note" role="status" aria-live="polite">正在核对会话和项目文件。大型项目可能需要几秒钟。</p>' +
    '<div class="actions"><button type="button" class="soft" data-do="close">取消等待</button></div>');
  // Closing or replacing the dialog withdraws this request's right to update
  // the screen. A newer preview in the same session has a different element.
  const waiting = $("rewind-wait");
  const current = () => modal.open && waiting && $("rewind-wait") === waiting;
  /** @type {RewindPreviewResponse} */
  let preview;
  try {
    preview = await rpc("session.command", {
      id: sessionId, action: "rewind_preview", revision,
      ...(Number.isSafeInteger(to_sequence) ? { to_sequence } : {}),
    });
  } catch (error) {
    if (!current()) return;
    modal.close();
    if (sameSession()) throw error;
    return;
  }
  if (!current()) return;
  if (!sameSession() || s.detail.revision !== revision) {
    modal.close();
    if (sameSession()) notify("会话已更新，请重新预览。");
    return;
  }
  const pending = preview.pending_recovery;
  if (pending) {
    const affected = (pending.unrecovered_paths?.length ? pending.unrecovered_paths : pending.applied_paths) || [];
    const diskChanges = pending.disk_changes || [];
    const hasManualConflict = diskChanges.some(d => d.manual_edit_detected);
    const listHtml = affected.map(p => {
      const info = diskChanges.find(d => d.path === p);
      return '<div><code>' + esc(p) + '</code><span class="pill ' + (info?.manual_edit_detected ? "paused" : "") + '">' +
        (info?.manual_edit_detected ? "手工修改 · 默认保留" : "待恢复备份") + '</span></div>';
    }).join("");
    dialog("文件回退异常恢复",
      '<div class="ops-modal">' +
      '<p class="tm-caution">上次联合文件回退未完成（编号 <code>' + esc(pending.op_id || "-") + '</code>），会话已暂锁以保护磁盘文件。</p>' +
      (pending.last_error ? '<p class="tm-note">原因：' + esc(pending.last_error) + '</p>' : "") +
      '<div class="rewind-diffs">' + (listHtml || "<div><span>无待恢复项</span></div>") + '</div>' +
      '<div class="tm-actions">' +
      '<button type="button" id="rewind-recover-safe" class="primary">恢复备份（保留手工修改）</button>' +
      (hasManualConflict
        ? '<button type="button" id="rewind-recover-keep" class="soft">保留当前文件并解锁</button>' +
          '<button type="button" id="rewind-recover-force" class="danger">用备份覆盖手工修改</button>'
        : "") +
      '</div></div>');
    /** @param {Record<string, any>} [opts] */
    const runRecover = async (opts = {}) => {
      const owner = $("rewind-recover-safe");
      if (!sameSession() || !owner) return;
      try {
        const res = await rpc("session.command", {
          id: sessionId,
          action: "rewind_recover",
          op_id: pending.op_id,
          ...opts,
        });
        if (!sameSession() || !modal.open || $("rewind-recover-safe") !== owner) return;
        if (res.manual_conflicts?.length) {
          notify("检测到手工修改冲突，已保留您的修改：" + res.manual_conflicts.map((/** @type {any} */ c) => c.path).join("、"));
          await openRewindRecoveryDialog(ctx, sessionId, to_sequence);
          return;
        }
        if (res.still_unrecovered?.length) {
          notify("仍有文件未能恢复：" + res.still_unrecovered.join("、"));
          await openRewindRecoveryDialog(ctx, sessionId, to_sequence);
          return;
        }
        modal.close();
        notify("已完成异常恢复，会话已解除锁定，可继续对话");
        schedule(50);
      } catch (err) {
        notify(/** @type {any} */ (err)?.message || "执行异常恢复失败。");
      }
    };
    $("rewind-recover-safe").onclick = () => void runRecover({});
    if ($("rewind-recover-keep")) $("rewind-recover-keep").onclick = () => void runRecover({ keep_manual: true });
    if ($("rewind-recover-force")) $("rewind-recover-force").onclick = () => void runRecover({ force: true });
    return;
  }
  const diffCount = preview.file_diffs?.length || 0;
  const diffs = (preview.file_diffs || []).map(d =>
    '<div><code>' + esc(d.path) + '</code><span class="pill">' +
    ({ modified: "恢复修改", added_since: "移除新增", deleted_since: "找回已删" }[d.status] || esc(d.status)) +
    '</span></div>'
  ).join("");
  const manualWarn = preview.manual_edits?.length
    ? '<p class="tm-caution">检测到外部手工修改：' + esc(preview.manual_edits.join("、")) + '</p>'
    : "";
  const canRestoreFiles = Boolean(preview.checkpoint_complete && preview.preview_token);
  const turns = Number(preview.removed_turns || 0);
  dialog(to_sequence === 0 ? "回到首轮执行前" : "回退到此轮",
    '<div class="ops-modal">' +
    (preview.degrade_reason ? '<p class="tm-caution">' + esc(preview.degrade_reason) + '</p>' : "") +
    (preview.notice ? '<p class="tm-note">' + esc(preview.notice) + '</p>' : "") +
    manualWarn +
    (diffs ? '<div class="rewind-diffs">' + diffs + '</div>' : "") +
    '<div class="rewind-cards">' +
    (canRestoreFiles
      ? '<button type="button" id="rewind-with-files" class="rewind-card is-primary">' +
        '<strong>对话 + 文件联合回退</strong>' +
        '<small>撤回后 ' + turns + ' 轮对话 · ' + (diffCount ? '恢复 ' + diffCount + ' 个文件至该轮快照' : '文件已与快照一致') + '</small>' +
        '<b>回退全部 ›</b></button>'
      : "") +
    '<button type="button" id="rewind-session-only" class="rewind-card">' +
    '<strong>仅撤回对话</strong>' +
    '<small>撤回后 ' + turns + ' 轮对话 · 磁盘文件保持当前不动</small>' +
    '<b>仅对话 ›</b></button>' +
    (to_sequence === 0 ? "" : '<button type="button" id="rewind-fork" class="rewind-card">' +
    '<strong>从此处分叉新会话</strong>' +
    '<small>原会话与磁盘文件均不改动 · 新开分支继续探索</small>' +
    '<b>分叉 ›</b></button>') +
    '</div></div>');
  if ($("rewind-fork")) $("rewind-fork").onclick = async () => {
    const button = $("rewind-fork");
    if (!sameSession() || !button) return;
    button.disabled = true;
    try {
      const res = await rpc("session.command", {
        id: sessionId, action: "fork", revision,
        ...(Number.isSafeInteger(to_sequence) ? { at_sequence: to_sequence } : {}),
        request_id: crypto.randomUUID(),
      });
      if (!sameSession() || !modal.open || $("rewind-fork") !== button) return;
      modal.close();
      if (res.session) { notify("已创建分支会话，原会话与磁盘文件未变动"); change("session", res.session); schedule(50); }
    } catch (err) { notify(/** @type {any} */ (err)?.message || "分叉失败。"); button.disabled = false; }
  };
  /**
   * @param {"session_only" | "session_and_files"} rewind_mode
   * @param {HTMLButtonElement} btnEl
   */
  const runRewind = async (rewind_mode, btnEl) => {
    if (!sameSession()) return;
    btnEl.disabled = true;
    try {
      const res = await rpc("session.command", {
        id: sessionId, action: "rewind", rewind_mode,
        ...(Number.isSafeInteger(to_sequence) ? { to_sequence } : {}),
        ...(rewind_mode === "session_and_files" ? { preview_token: preview.preview_token } : {}),
        revision, request_id: crypto.randomUUID(),
      });
      if (!sameSession() || !modal.open || !modal.contains(btnEl)) return;
      modal.close();
      if (res.session) {
        notify(rewind_mode === "session_and_files" ? "已完成会话与项目文件联合回退" : "已完成会话回退，磁盘文件保持不变");
        change("session", res.session);
        schedule(50);
      }
    } catch (err) {
      if (!sameSession() || !modal.open || !modal.contains(btnEl)) return;
      notify(/** @type {any} */ (err)?.message || "回退失败。");
      btnEl.disabled = false;
      if (String(/** @type {any} */ (err)?.message || "").includes("未完整")) {
        await openRewindRecoveryDialog(ctx, sessionId, to_sequence).catch(() => {});
      }
    }
  };
  $("rewind-session-only").onclick = () => void runRewind("session_only", $("rewind-session-only"));
  if (canRestoreFiles) $("rewind-with-files").onclick = () => void runRewind("session_and_files", $("rewind-with-files"));
}
