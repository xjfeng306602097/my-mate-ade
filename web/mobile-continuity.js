// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { taskLimit } from "./limits.js";
// The offline projection contains only short plain-text transcripts and unsent
// text. It never becomes the source of truth for a live session or a permission.
const session = /^ade_[a-f0-9]{64}$/;
const workflow = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const valid = id => typeof id === "string" && (session.test(id) || workflow.test(id));
const draftId = id => valid(id) || id === "new:team" || id === "new:single";
const draftSlot = (id,workspace="") => workspace ? JSON.stringify([workspace,id]) : id;
const age = 7 * 86400000;
const recent = date => Number.isSafeInteger(date) && date <= Date.now() && Date.now() - date <= age;
const text = (value,limit) => typeof value === "string" ? value.slice(0,limit) : "";

// Some keyboards shrink the layout viewport, others only the visual one.
// Never subtract a keyboard twice or counteract the user's pinch zoom.
export function composerViewport(layout, view, compact, focused) {
  if (!compact || !focused || !Number.isFinite(layout) || layout < 160 ||
      (view && (Math.abs(view.scale - 1) > 0.02 || !Number.isFinite(view.height) || view.height < 160))) return;
  const overlay = !!view && layout - view.height >= 80;
  const height = Math.floor(overlay ? view.height : layout);
  const top = overlay ? Math.max(0, Math.min(layout - height, Math.round(view.offsetTop || 0))) : 0;
  return {height, top, overlay, short:height <= 500};
}

export function watchComposerViewport(compact) {
  let pending = 0;
  const adjust = () => {
    pending = 0;
    const input = document.getElementById("prompt");
    const frame = composerViewport(window.innerHeight, window.visualViewport, compact(), input && document.activeElement === input);
    const body = document.body;
    body.classList.toggle("ime-overlay", !!frame?.overlay);
    body.classList.toggle("ime-short", !!frame?.short);
    if (!frame) {
      body.style.removeProperty("--ime-height");
      body.style.removeProperty("--ime-top");
      return;
    }
    body.style.setProperty("--ime-height",frame.height + "px");
    body.style.setProperty("--ime-top",frame.top + "px");
    if (!frame.short && !frame.overlay) return;
    const page = input.closest("#page.new");
    const button = page?.querySelector(".composer .submit");
    if (button) {
      const bottom = Math.min(frame.top + frame.height, page.getBoundingClientRect().bottom);
      const overflow = button.getBoundingClientRect().bottom + 6 - bottom;
      if (overflow > 0) page.scrollTop += Math.ceil(overflow);
    }
  };
  const schedule = () => { if (!pending) pending = requestAnimationFrame(adjust); };
  for (const type of ["focusin","focusout"]) document.addEventListener(type,schedule);
  window.addEventListener("resize",schedule);
  window.visualViewport?.addEventListener("resize",schedule);
  window.visualViewport?.addEventListener("scroll",schedule);
  return schedule;
}

export function projectMessages(record, at = Date.now()) {
  if (!session.test(record?.session_id) || !Array.isArray(record.events)) return null;
  const lines = [];
  let budget = 16000;
  for (let i = record.events.length - 1; i >= 0 && lines.length < 16 && budget > 0; i--) {
    const event = record.events[i];
    if (!["user","assistant"].includes(event?.kind) || event.incomplete || event.tool) continue;
    let body = text(event.text, Math.min(budget, 8000));
    if (!body) continue;
    if (body.length < event.text.length) body += "…";
    lines.unshift({kind:event.kind,text:body});
    budget -= body.length;
  }
  if (!lines.length) return null;
  return {id:record.session_id, title:text(record.title,100), at, lines};
}

export function readCopy(encoded) {
  const result = {records:new Map(), drafts:new Map(), focus:undefined};
  try {
    if (!encoded || encoded.length > 262144) return result;
    const data = JSON.parse(encoded);
    if (data?.v !== 1 || !Array.isArray(data.records) || !Array.isArray(data.drafts)) return result;
    const focus=data.focus;
    if (draftId(focus?.id) && recent(focus.at) && typeof focus.workspace==="string" &&
        /^[a-zA-Z0-9_-]{0,128}$/.test(focus.workspace)) result.focus={workspace:focus.workspace,id:focus.id,at:focus.at};
    for (const record of data.records.slice(-8)) {
      if (!recent(record?.at)) continue;
      const clean = projectMessages({session_id:record.id, title:record.title, events:record.lines},record.at);
      if (clean) result.records.set(clean.id,clean);
    }
    for (const d of data.drafts.slice(-8)) {
      if (!recent(d?.at) || !draftId(d.id) || typeof d.value !== "string" || d.value.length > taskLimit*4) continue;
      if (d.workspace !== undefined && (typeof d.workspace !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(d.workspace))) continue;
      result.drafts.set(draftSlot(d.id,d.workspace),{id:d.id,value:d.value,at:d.at,...(d.workspace && {workspace:d.workspace}),...(d.team === true && session.test(d.id) && {team:true})});
    }
  } catch { /* An unreadable cache can never block the live connection. */ }
  return result;
}

export function encodeCopy(data) {
  const records = [...data.records.values()].filter(r=>recent(r.at)).slice(-8);
  const drafts = [...data.drafts.values()].filter(d=>recent(d.at)).slice(-8);
  // Stay below Android's bridge and SQLite cursor bounds even for escaped text.
  for (;;) {
    const result = JSON.stringify({v:1,records,drafts,...(recent(data.focus?.at) && {focus:data.focus})});
    if (result.length <= 262144) return result;
    if (records.length) records.shift();
    else if (drafts.length) drafts.shift();
    else throw Error("缓存超出容量。");
  }
}

// Older hosts sent only the live session revision. New hosts keep a separate
// revision for each reviewed attempt, including across offline metadata edits.
export function reviewKey(revision, opened) {
  return Number.isSafeInteger(opened) && opened >= 0 && opened <= revision ? opened : revision;
}

// Keep the existing Android [record ID, number] format in both renderers.
export function syncPendingReviews(bridge, reviews) {
  if (bridge.pendingReviewEvents) {
    const entries = [...reviews].filter(([id, revision]) =>
      valid(id) && Number.isSafeInteger(revision) && revision >= 0);
    bridge.pendingReviewEvents(JSON.stringify(entries));
  } else if (bridge.pendingReviewAt) bridge.pendingReviewAt(reviews.size, reviews.keys().next().value || "");
  else bridge.pendingReviews?.(reviews.size);
}

export function createApprovalDedup(limit = 256) {
  const settled = new Map();
  const inFlight = new Set();
  const makeKey = (hostId, approvalKey) => `${String(hostId || "local")}:${String(approvalKey || "")}`;
  return {
    claim(hostId, approvalKey) {
      const k = makeKey(hostId, approvalKey);
      if (settled.has(k) || inFlight.has(k)) return { allowed: false, duplicate: true, previous: settled.get(k) };
      inFlight.add(k);
      return { allowed: true, duplicate: false };
    },
    settle(hostId, approvalKey, decision) {
      const k = makeKey(hostId, approvalKey);
      inFlight.delete(k);
      settled.set(k, { decision: String(decision || "approved"), at: Date.now() });
      while (settled.size > limit) settled.delete(settled.keys().next().value);
    },
    release(hostId, approvalKey) {
      inFlight.delete(makeKey(hostId, approvalKey));
    },
    has(hostId, approvalKey) {
      return settled.has(makeKey(hostId, approvalKey));
    },
    size: () => settled.size,
  };
}

export function monitorTasks(client, bridge, prefs, headless = false, syncReviews) {
  const busy = row => ["running","generating","reviewing"].includes(row?.status);
  let activeHost = "";
  const priorsByHost = new Map();
  const pendingByHost = new Map();
  let reading, again = false, backfill = false, at = 0, timer;
  const seenEvents = new Set();
  const resolveHost = (hostId) => String(hostId ?? activeHost ?? "");
  const markEvent = (hostId, id, keyPart, kind) => {
    const scope = hostId && hostId !== "local" ? hostId + ":" : "";
    const key = scope + id + ":" + String(keyPart ?? 0) + ":" + kind;
    if (seenEvents.has(key)) return false;
    seenEvents.add(key);
    if (seenEvents.size > 512) seenEvents.delete(seenEvents.values().next().value);
    return key;
  };
  function emitAlert(hostId, id, keyPart, kind) {
    const eventKey = markEvent(hostId, id, keyPart, kind);
    if (!eventKey || !bridge.taskAlert) return false;
    bridge.taskAlert(id, kind, eventKey);
    return true;
  }
  function switchHost(nextHostId) {
    activeHost = String(nextHostId || "local");
    at = 0;
  }
  function observe(board, alert = true, compensate = false, hostId) {
    const hid = resolveHost(hostId);
    activeHost = hid;
    const prior = priorsByHost.get(hid) ?? new Map();
    const p = prefs(), approvals = new Set((board.permissions || []).map(item=>item.owner_id));
    const rows = new Map(), reviews = new Map(), states = [];
    for (const row of [...(board.sessions||[]), ...(board.workflows||[])]) {
      const id = row.session_id || row.id;
      if (!valid(id) || row.archived) continue;
      const old = prior.get(id);
      const entry = old?.revision > row.revision ? old :
        {revision:row.revision, review:reviewKey(row.revision, row.team_review_revision),
          status:row.status, phase:row.team_phase, approval:approvals.has(id),
          queued:!!row.queued, paused:!!row.queue_paused || ["interrupted","paused"].includes(row.status)};
      rows.set(id,entry);
      if (entry.phase === "awaiting_review") reviews.set(id, entry.review);
      const completed=["idle","completed"].includes(entry.status) && (!entry.phase || entry.phase==="accepted") &&
        !entry.queued && !entry.paused && !entry.approval;
      if (p.reviewAlerts && bridge.taskStates && Number.isSafeInteger(entry.revision) && entry.revision>=0)
        states.push([id,entry.revision,completed?2:(busy(entry) || (entry.queued && !entry.paused))?1:0]);
      if (!alert || !p.reviewAlerts) continue;
      let kind;
      if (p.attention && entry.approval && (compensate || !old?.approval)) kind = "approval";
      // The current bridge delivers these via the revisioned summary only.
      // Older headless bridges still get a count and a keyed fallback alert.
      else if (p.attention && !bridge.pendingReviewEvents && entry.phase === "awaiting_review" &&
          (compensate || old?.phase !== entry.phase || old?.review !== entry.review)) kind = "review";
      else if (p.attention && ["planned","ready"].includes(entry.phase) && (compensate || old?.phase !== entry.phase)) kind = "review";
      else if (p.attention && entry.status === "review_ready" && (compensate || old?.status !== entry.status)) kind = "review";
      else if (p.attention && ["needs_fix","blocked"].includes(entry.phase) && (compensate || old?.phase !== entry.phase)) kind = "failed";
      else if (p.attention && entry.paused && (compensate || (old && !old.paused))) kind = "resume";
      else if (p.attention && entry.status === "failed" && (compensate || (old && old.status !== "failed"))) kind = "failed";
      else if (!bridge.taskStates && p.finished && busy(old) && completed) kind = "complete";
      if (kind) emitAlert(hid, id, kind === "review" && entry.phase === "awaiting_review" ? entry.review : entry.revision, kind);
    }
    if (p.reviewAlerts && bridge.taskStates && states.length) {
      for (let i=0;i<states.length;i+=512)
        bridge.taskStates(JSON.stringify(states.slice(i,i+512)),!!(alert && p.finished));
    }
    const signature = JSON.stringify([...reviews]);
    if (headless && p.reviewAlerts && pendingByHost.get(hid) !== signature) {
      syncPendingReviews(bridge, reviews);
      pendingByHost.set(hid, signature);
    }
    priorsByHost.set(hid, rows);
  }
  function reconcile(board, hostId) {
    // Reconnect / route-switch / host-switch compensation: backfill any pending review/approval without duplicates.
    observe(board, true, true, hostId);
  }
  async function refresh(compensate = false) {
    if (!client.connection || !prefs().reviewAlerts || (!headless && !document.hidden && !compensate)) return;
    const link = client.connection;
    backfill ||= compensate;
    if (reading === link) { again = true; return; }
    // A stale socket may still be awaiting its RPC timeout. Do not block the
    // replacement link, and never let the old response update its state.
    reading = link;
    const compensateNow = backfill;
    backfill = false;
    try {
      const board = await client.rpc("overview");
      if (client.connection === link && prefs().reviewAlerts && (headless || document.hidden)) {
        observe(board, true, compensateNow);
        syncReviews?.(board.sessions);
        at = Date.now();
      }
    } catch {
      if (client.connection === link) { backfill ||= compensateNow; at = 0; }
    }
    finally {
      if (reading === link) {
        reading = null;
        if (again) { again = false; schedule(); }
      }
    }
  }
  function schedule() {
    if (timer || !prefs().reviewAlerts || (!headless && !document.hidden)) return;
    timer = setTimeout(() => { timer = null; void refresh(); },300);
  }
  function pulse() {
    if (!client.connection) return;
    const age = Date.now() - client.lastSeen;
    if (age >= 0 && age <= 30000) {
      if (bridge.heartbeat) bridge.heartbeat(age);
      else bridge.linkState?.(true);
    }
    if (age < 0 || age > 30000) client.wake(1800);
    else if (age > 14000) client.wake();
    if (!headless && !document.hidden) return;
    if (Date.now() - at > 45000) void refresh();
  }
  return {observe, reconcile, switchHost, pulse, refresh, seenCount: () => seenEvents.size, activeHost: () => activeHost, event(packet) {
    if (packet?.done || packet?.permissionsChanged || packet?.entry?.kind === "user") schedule();
  }};
}

export function createContinuity({client,bridge,prefs,drafts,open,notify,state,reviews}) {
  if (!bridge?.readOffline || !client) return null;
  const watch = monitorTasks(client,bridge,prefs,false,reviews);
  let data = readCopy(prefs().mobileCache ? bridge.readOffline() : null);
  let box, timer, blocked = false, modified = false, lastVersion, warned = false, target;
  let routed = false;
  const enabled = () => prefs().mobileCache && !blocked && !client.stopped;
  function flush() {
    clearTimeout(timer);
    if (!enabled() || !modified) return;
    try {
      if (bridge.saveOffline(encodeCopy(data))) { modified = false; warned = false; return; }
    } catch {}
    if (!warned) notify("手机暂时无法保存离线副本，草稿仅在当前页面保留。");
    warned = true;
  }
  function dirty(urgent = false) {
    modified = true;
    clearTimeout(timer);
    if (urgent) flush();
    else timer = setTimeout(flush, 350);
  }
  // The bridge already scopes its encrypted file by paired host. Separate
  // projects within that file, including new conversations without an ID.
  const localDrafts = new Map(data.drafts);
  function saveDraft(id, value, workspace = "") {
    if (!draftId(id) || blocked) return;
    const slot=draftSlot(id,workspace);
    const previous = data.drafts.get(slot);
    const team = Boolean(state?.teamDraftTargets?.has(id));
    const item = {id,value,at:Date.now(),...(workspace && {workspace}),...(team && {team:true})};
    if (value) localDrafts.set(slot,item); else localDrafts.delete(slot);
    if (!enabled() || value === previous?.value && team === !!previous?.team) return;
    if (value && (value.length > taskLimit*4 || JSON.stringify(item).length>256000)) {
      if (!warned) notify("草稿超出手机加密缓存容量，请先复制文字再离开。");
      warned=true;
      return;
    }
    const removed = data.drafts.delete(slot);
    if (value) {
      data.drafts.set(slot,item);
      if (data.drafts.size > 8) data.drafts.delete(data.drafts.keys().next().value);
    } else if (!removed) return;
    dirty(!value);
  }
  function record(item) {
    if (!enabled() || !client.connection || !item?.session_id) return;
    const key = item.session_id + "/" + item.revision + "/" + item.status;
    if (lastVersion === key) return;
    const snapshot = projectMessages(item);
    if (!snapshot) return;
    lastVersion = key;
    data.records.delete(snapshot.id);
    data.records.set(snapshot.id,snapshot);
    if (data.records.size > 8) data.records.delete(data.records.keys().next().value);
    dirty();
  }
  function forget(id) {
    let removed = data.records.delete(id);
    if (data.focus?.id===id) {data.focus=undefined; removed=true;}
    for (const [slot,item] of localDrafts) if (item.id===id) localDrafts.delete(slot);
    for (const [slot,item] of data.drafts) if (item.id===id) removed=data.drafts.delete(slot) || removed;
    if (removed) dirty(true);
  }
  function closeReader() {
    if (!box) return false;
    box.remove();
    box = null;
    return true;
  }
  function clear() {
    closeReader();
    clearTimeout(timer);
    data = readCopy(null);
    localDrafts.clear();
    lastVersion = target = null;
    modified = false;
    bridge.clearOffline();
  }
  function offer(panel) {
    if (!enabled() || !data.records.size && !data.drafts.size || panel.querySelector(".read-copy")) return;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "read-copy soft";
    button.textContent = "阅读离线会话与草稿";
    button.onclick = () => {
      if (!enabled() || client.connection || box) return;
      box = document.createElement("section");
      box.className = "mobile-reader";
      const add = (tag, value) => {
        const node = document.createElement(tag);
        node.textContent = value;
        box.append(node);
        return node;
      };
      add("button","返回连接").onclick = closeReader;
      add("h2","离线副本");
      add("p","仅供阅读。电脑正在重连，以下内容可能已变化。");
      const records = [...data.records.values()].reverse();
      for (const draft of data.drafts.values())
        if (!data.records.has(draft.id)) records.push({id:draft.id,title:"未发送的草稿",at:draft.at,lines:[]});
      for (const r of records) {
        if (!recent(r.at)) continue;
        const group = add("details","");
        const label = document.createElement("summary");
        label.textContent = (r.title || "会话") + " · " + new Date(r.at).toLocaleString();
        group.append(label);
        const notes = [...r.lines];
        for (const draft of data.drafts.values())
          if (draft.id===r.id && recent(draft.at)) notes.push({kind:"draft",text:draft.value});
        for (const line of notes) {
          const who = document.createElement("strong"), value = document.createElement("p");
          who.textContent = ({user:"我",assistant:"Agent",draft:"未发送的草稿"})[line.kind];
          value.textContent = line.text;
          group.append(who, value);
        }
        group.ontoggle = () => { if (group.open && valid(r.id)) target = r.id; };
      }
      document.body.append(box);
    };
    panel.querySelector("section").append(button);
  }
  function pullRoute() {
    const r = bridge.takeRoute?.();
    if (valid(r)) target = r;
    return target;
  }
  function onBoard(board) {
    watch.observe(board,document.hidden);
    const ids = new Set([...board.sessions,...board.workflows].map(row=>row.session_id || row.id));
    if (enabled()) {
      for (const id of new Set([...data.records.keys(),...[...data.drafts.values()].map(item=>item.id)]))
        if (valid(id) && !ids.has(id)) { forget(id); drafts.delete(id); state?.teamDraftTargets?.delete(id); }
    }
    const next = pullRoute();
    if (!valid(next)) return;
    if (!ids.has(next)) { target = null; notify("此任务已移除。"); return; }
    routed=true;
    // Let the current sync finish before changing the active generation.
    // Keep target until open(next) lands so a concurrent generation bump never drops the tap.
    setTimeout(() => {
      if (!client.connection || blocked) return;
      if (state?.id === next && state?.page !== "new") { target = null; return; }
      void open(next).then(() => {
        if (!state || state.id === next) target = null;
      }, error => {
        target = null;
        notify(error.message);
      });
    },0);
  }
  function settings() {
    const p = prefs();
    bridge.background(p.mobileBackground, false);
    if (!p.mobileCache) clear();
    else {
      record(state.detail);
      for (const [id,value] of drafts) {
        const workspace = id.startsWith("new:") ? state.workspaceId : state.rows?.find(s=>s.session_id===id)?.workspace_id;
        saveDraft(id,value,workspace);
      }
    }
  }
  window.addEventListener("ade-open-task", pullRoute);
  window.addEventListener("ade-monitor",watch.pulse);
  window.addEventListener("ade-locked",() => { blocked = true; clear(); bridge.linkState(false); });
  window.addEventListener("ade-background-stop",() => { prefs().mobileBackground = false; });
  document.addEventListener("visibilitychange",() => { if (document.hidden) { flush(); void watch.refresh(); } });
  window.addEventListener("pagehide",flush);
  window.addEventListener("ade-background",flush);
  window.addEventListener("ade-monitor-suspend",flush);
  return {saveDraft,record,forget,clear,settings,onBoard,offer,closeReader,watch,flush,
    position:()=>enabled() && !routed && data.focus,
    routed:()=>routed,
    rememberPosition(workspace,id) {
      if (!enabled() || !draftId(id) || typeof workspace!=="string" || !/^[a-zA-Z0-9_-]{0,128}$/.test(workspace)) return;
      if (data.focus?.id===id && data.focus?.workspace===workspace) return;
      data.focus={id,workspace,at:Date.now()};
      dirty();
    },
    draftVault: {
      read: (workspace,id) => localDrafts.get(draftSlot(id,workspace)),
      save: (workspace,id,value) => saveDraft(id,value,workspace),
      flush,forget,close:flush,
    },
    restore() {
      if (enabled()) for (const [id,draft] of data.drafts) if (!draft.workspace && !drafts.has(id)) {
        drafts.set(id,draft.value);
        // The cached text must never authorize sending to a task or to the
        // regular conversation if the collaboration ended while offline.
        if (draft.team) state?.teamDraftTargets?.set(id, {token:""});
      }
    },
    connection(online) {
      bridge.linkState(online);
      if (online) {
        blocked = false;
        closeReader();
        bridge.background(prefs().mobileBackground, false);
        if (document.hidden) void watch.refresh(true);
      }
    }
  };
}
