// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
// Task state is authoritative. There are no separate "dismissed" approvals
// that could hide a real request from the other device.
export function category(row) {
  if (row.approval) return "permission";
  if (row.team_phase === "needs_fix" || row.status === "failed" || row.status === "error") return "issue";
  if (row.queue_paused || ["paused","interrupted"].includes(row.status)) return "resume";
  if (["planned","awaiting_review","ready"].includes(row.team_phase) || row.status === "review_ready") return "review";
}

export function inbox(s, renderRows, query, escape) {
  const tasks = s.rows.filter(r => !r.archived && category(r));
  const group = s.inboxGroup || "all";
  const project = s.inboxProject || "";
  const byProject = tasks.filter(t=>!project || t.workspace_id === project);
  const types = {all:"全部",permission:"授权",review:"审核",issue:"异常",resume:"待恢复"};
  const counts = Object.entries(types).map(([key,label]) => {
    const n = key==="all" ? byProject.length : byProject.filter(t=>category(t)===key).length;
    return '<button data-do="attention-filter" data-value="'+key+'" aria-pressed="'+(group===key)+'">'+label+' <b>'+n+'</b></button>';
  }).join("");
  const items = byProject.filter(t=>group==="all" || category(t)===group).map(t=>{
    const req = s.permissions?.find(p=>p.owner_id===(t.session_id||t.id));
    const reason = req ? "等待授权 · "+(req.title||req.kind) :
      t.queue_paused ? "队列已暂停 · "+t.queued+" 条待发送" :
      ({planned:"确认任务分工",awaiting_review:"审核节点交付",ready:"确认验收结果",needs_fix:"处理未通过的验收项"})[t.team_phase] ||
      ({failed:"查看失败原因并重试",paused:"继续任务",interrupted:"检查中断位置",review_ready:"确认计划"})[t.status];
    return {...t,reason};
  });
  const options = (s.workspaces||[]).map(w=>'<option value="'+escape(w.id)+'" '+(w.id===project?"selected":"")+'>'+escape(w.name)+'</option>').join("");
  return '<div class="attention-tools">' +
    '<div class="attention-filter-bar"><select id="attention-project" aria-label="筛选项目"><option value="">全部项目</option>'+options+'</select>'+
    '<button type="button" data-do="toolbox-panel" class="soft attention-toolbox-btn">工具箱</button>'+
    '<button type="button" data-do="attention-settings" class="soft attention-notif-btn">通知</button>'+
    '</div></div>'+
    '<div class="attention-groups">'+counts+'</div>'+
    (items.length ? renderRows({...s,rows:items},query) :
      '<div class="empty"><h3>当前没有待处理事项</h3><p>授权、节点审核、暂停和失败任务会自动出现在这里。</p></div>');
}

// Queued follow-ups sit above the input as one collapsible strip. Expanding it
// lists every pending message; each can be edited in place until it is sent.
export function queueMarkup(detail, escape, ui = {}) {
  const list = detail.queue || [];
  const action = (op,title,id="",cls="")=>'<button type="button" data-do="queue" data-value="'+op+'" data-item="'+escape(id)+'"'+
    (cls ? ' class="'+cls+'"' : "")+'>'+title+'</button>';
  if (!list.length) return '<div class="turn-queue" hidden></div>';
  const busy = detail.status==="running", open = !!ui.open;
  const edit = list.some(m=>m.id===ui.edit?.id && !m.steering) ? ui.edit : null;
  const attPills = (m) => {
    const atts = Array.isArray(m.attachments) ? m.attachments : [];
    if (!atts.length) return "";
    return '<div class="queue-atts">' + atts.map((a) =>
      '<button type="button" class="queue-att-pill" data-do="preview-attachment" data-att-id="' + escape(a.id || "") +
      '" data-queue-item="' + escape(m.id || "") + '" data-name="' + escape(a.name || "附件") +
      '" title="预览附件 · ' + escape(a.name || "附件") + '">' + (a.is_image ? "🖼 " : "📎 ") + escape(a.name || "附件") + '</button>'
    ).join("") + '</div>';
  };
  const line = (m,i)=>edit?.id===m.id
    ? '<div class="queue-line editing"><textarea class="queue-edit" data-item="'+escape(m.id)+'" rows="2" aria-label="编辑第 '+(i+1)+' 条排队消息">'+
      escape(edit.text)+'</textarea>' +
      (m.attachments?.length ? '<div class="queue-edit-note">保留 ' + m.attachments.length + ' 个附件：' + escape(m.attachments.map(a => a.name).join("、")) + '</div>' : "") +
      '<div class="queue-edit-actions"><button type="button" data-do="queue-cancel">取消</button>'+
      action("edit","保存",m.id,"primary")+'</div></div>'
    : '<div class="queue-line"><div class="queue-body"><span class="queue-text" title="'+escape(m.text)+'">'+(i+1)+'. '+escape(m.text)+'</span>'+attPills(m)+'</div>'+
      (m.steering ? '<small>等待本轮确认</small>' :
      (i ? action("up","上移",m.id) : "")+
      '<button type="button" data-do="queue-edit" data-item="'+escape(m.id)+'">编辑</button>'+action("remove","撤回",m.id))+'</div>';
  const peek = (m) => {
    const t = String(m?.text || "");
    if (m?.attachments?.length && !t.includes("📎 ")) return t + " · 📎" + m.attachments.length;
    return t;
  };
  return '<div class="turn-queue'+(open ? " open" : "")+(detail.queue_paused ? " paused" : "")+'"><div class="queue-title">'+
    '<button type="button" class="queue-toggle" data-do="queue-toggle" aria-expanded="'+open+'">'+
    '<span>'+(detail.queue_paused ? "队列已暂停" : busy ? "排队中" : "待发送")+' · '+list.length+' 条</span>'+
    '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path d="m6 9 6 6 6-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>'+
    (open ? "" : '<em class="queue-peek">'+escape(peek(list[0]))+'</em>')+'</button>'+
    (!busy ? action("resume","继续发送") : "")+'</div>'+
    (open ? '<div class="queue-list">'+list.map(line).join("")+'</div>' : "")+'</div>';
}

/**
 * Stale-notification guard (P1-10):
 * An older notification must NEVER directly approve a newer round or different revision.
 */
export function canExecuteAlertAction(notification, liveTask) {
  if (!notification || !liveTask) return false;
  if (notification.host_id && liveTask.host_id && notification.host_id !== liveTask.host_id) return false;
  if (notification.session_id !== (liveTask.session_id || liveTask.id)) return false;
  if (notification.revision !== liveTask.revision) return false;
  if (notification.round !== undefined && liveTask.round !== undefined && notification.round !== liveTask.round) return false;
  return true;
}

export function monitorBucket(row) {
  const cat = category(row);
  if (cat) return cat;
  if (["running", "reviewing", "generating"].includes(row.status)) return "running";
  if (row.queued) return "queued";
  return "";
}

export function mergeMonitorRows(localRows = [], hosts = []) {
  const seen = new Set();
  const merged = [];
  const push = (row, fallbackHostId = "local") => {
    if (!row) return;
    const hostId = row.host_id || fallbackHostId;
    const sid = row.session_id || row.id || "";
    if (!sid) return;
    const key = hostId + "::" + sid;
    if (seen.has(key)) return;
    seen.add(key);
    merged.push({ ...row, host_id: hostId, session_id: sid });
  };
  for (const r of localRows || []) push(r, "local");
  for (const h of hosts || []) {
    if (!h || h.revoked || h.id === "local") continue;
    for (const s of h.sessions || []) {
      push({ ...s, host_id: h.id, host_name: h.name }, h.id);
    }
  }
  return merged;
}

/**
 * Formats real session.get events ({ kind, text, created_at }) as well as legacy { role, at } entries.
 */
export function formatRemoteSessionEvents(events, escape) {
  const roleLabel = (kind) => ({
    user: "我",
    assistant: "远端 Agent",
    supervisor: "系统",
    error: "错误",
    tool: "工具",
  }[kind] || kind || "消息");
  const steerPrefix = "本轮已接收纠偏指令 · ";
  const visible = (Array.isArray(events) ? events : [])
    .map(e => {
      if (!e || typeof e.text !== "string" || !e.text.trim()) return null;
      const rawKind = e.kind || e.role || "";
      const isSteer = rawKind === "activity" && !e.tool && !e.public_summary &&
        (e.steering === true || e.text.startsWith(steerPrefix));
      const kind = isSteer ? "user" : rawKind === "message" ? (e.role || "assistant") : rawKind;
      if (!["user", "assistant", "supervisor", "error"].includes(kind)) return null;
      const ts = e.created_at || e.at || "";
      const text = isSteer && e.text.startsWith(steerPrefix) ? e.text.slice(steerPrefix.length) : e.text;
      return { kind, text, ts };
    })
    .filter(Boolean)
    .slice(-16);
  if (!visible.length) {
    return { count: 0, html: '<p class="tm-note">暂无可见对话记录。</p>' };
  }
  const formatTime = (ts) => {
    if (!ts) return "";
    const d = new Date(ts);
    return Number.isNaN(d.getTime()) ? String(ts) : d.toLocaleTimeString();
  };
  return {
    count: visible.length,
    html: visible.map(e => {
      const timeStr = formatTime(e.ts);
      return '<div class="tm-perm-row" style="padding:7px 9px;">' +
        '<small><strong>' + escape(roleLabel(e.kind)) + '</strong>' + (timeStr ? " · " + escape(timeStr) : "") + '</small>' +
        '<div class="tm-quote" style="margin-top:3px;max-height:180px;overflow:auto;">' + escape(e.text) + '</div>' +
        '</div>';
    }).join(""),
  };
}

/**
 * Race-safe remote draft sync controller:
 * - Cancels pending debounced saves immediately on send / dispose / switch.
 * - Tracks monotonic local edit sequence so a late clear or stale response never overwrites newer user input,
 *   and an old debounce timer never resurrects already-sent text.
 */
export function createRemoteDraftController({ save, debounceMs = 250 }) {
  let seq = 0;
  let timer = null;
  let disposed = false;
  let writeChain = Promise.resolve();

  const enqueueWrite = (targetSeq, text) => {
    writeChain = writeChain.then(async () => {
      if (disposed || targetSeq !== seq) return;
      await save(text);
    }).catch(() => {});
    return writeChain;
  };

  return {
    get seq() { return seq; },
    onInput(text) {
      if (disposed) return seq;
      const mySeq = ++seq;
      if (timer) { clearTimeout(timer); timer = null; }
      timer = setTimeout(() => {
        timer = null;
        if (disposed || mySeq !== seq) return;
        void enqueueWrite(mySeq, text);
      }, debounceMs);
      return mySeq;
    },
    flush(text) {
      if (disposed) return Promise.resolve();
      if (timer) { clearTimeout(timer); timer = null; }
      const mySeq = seq;
      return enqueueWrite(mySeq, text);
    },
    beginSend() {
      if (timer) { clearTimeout(timer); timer = null; }
      const sendSeq = ++seq;
      return {
        sendSeq,
        finishClear: async () => {
          // Only clear timer/server if user has NOT typed newer text while send was in-flight!
          if (disposed || seq !== sendSeq) return false;
          if (timer) { clearTimeout(timer); timer = null; }
          await enqueueWrite(sendSeq, "");
          return true;
        },
        stillAtSendSeq: () => !disposed && seq === sendSeq,
      };
    },
    dispose() {
      disposed = true;
      seq += 1;
      if (timer) { clearTimeout(timer); timer = null; }
    },
  };
}

/**
 * Global Task Monitor Center (P1-10):
 * Filters across host, project, agent and status (running, review, issue, queued, resume, permission),
 * shows resource usage, host offline badges, and direct node deep-links for both Desktop and Android.
 */
export function globalMonitor(state, escape) {
  const hosts = state.hosts || [];
  const hostMap = new Map(hosts.map(h => [h.id, h]));
  const combined = mergeMonitorRows(state.rows || [], hosts);
  const rows = combined.filter(r => !r.archived && monitorBucket(r));
  const fHost = state.filterHost || "";
  const fProject = state.filterProject || "";
  const fAgent = state.filterAgent || "";
  const fStatus = state.filterStatus || "all";

  const filtered = rows.filter(r =>
    (!fHost || r.host_id === fHost) &&
    (!fProject || r.workspace_id === fProject) &&
    (!fAgent || r.provider === fAgent) &&
    (fStatus === "all" || monitorBucket(r) === fStatus)
  );
  const unread = filtered.filter(r => category(r)).length;
  const offlineHosts = hosts.filter(h => !h.online && !h.revoked);
  const cards = filtered.map(r => {
    const host = r.host_id ? hostMap.get(r.host_id) : undefined;
    const offline = host && !host.online;
    const bucket = monitorBucket(r);
    const usage = (r.spent_calls || r.spent_tokens)
      ? ' · 调用 ' + Number(r.spent_calls || 0) + ' / Token ' + Number(r.spent_tokens || 0) : "";
    return '<button type="button" class="monitor-item" data-do="open-monitor-node"' +
      ' data-host="' + escape(r.host_id || "local") + '"' +
      ' data-host-name="' + escape(host?.name || r.host_name || r.host_id || "local") + '"' +
      ' data-session="' + escape(r.session_id || r.id) + '"' +
      ' data-node="' + escape(r.active_node_id || "") + '"' +
      ' data-revision="' + Number(r.revision || 0) + '">' +
      '<strong>' + escape(r.title || r.session_id) + '</strong>' +
      '<small>' + escape([host?.name || r.host_name, r.project, r.provider, bucket, offline ? "主机离线" : ""].filter(Boolean).join(" · ")) + usage + '</small>' +
      '</button>';
  }).join("");
  return {
    unread,
    total: filtered.length,
    offlineCount: offlineHosts.length,
    html: '<section class="global-monitor" aria-label="全局任务监控中心">' +
      '<div class="monitor-summary">监控任务 ' + filtered.length + ' 项 · 待处理 ' + unread + ' 项' +
      (offlineHosts.length ? ' · 离线主机 ' + offlineHosts.length + ' 台' : "") + '</div>' +
      (cards || '<div class="empty">当前筛选条件下没有运行或待处理任务。</div>') +
      '</section>',
  };
}
