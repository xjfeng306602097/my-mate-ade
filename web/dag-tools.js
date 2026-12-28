// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import {esc} from "./views.js";
import {agents} from "./icons.js";
import {patchLines} from "./delivery.js";

const fmt = ms => {
  const seconds=Math.ceil(ms/1000);
  return seconds<60 ? seconds+"s" : Math.floor(seconds/60)+"m "+seconds%60+"s";
};
const names = {calls:"模型调用",seconds:"运行时间",tokens:"Token"};
const toolbarButton=(op,label)=>'<button type="button" data-diagram="'+op+'">'+label+'</button>';

export function canRevise(t) {
  if (t.orchestration!=="dag") return false;
  if (t.phase==="planned") return true;
  const steps=t.steps.filter(s=>s.round===t.round);
  return ["paused","awaiting_review"].includes(t.phase) &&
    steps.some(s=>s.kind==="plan" && s.status==="completed") &&
    !steps.some(s=>!["write","inspect","plan"].includes(s.kind) && s.attempts?.length);
}
export function editable(t,s) {
  return canRevise(t) && (t.phase==="planned" || s.status==="pending" && !s.attempts?.length && !s.messages?.length);
}
export function queueReason(t,s) {
  if(s.status!=="pending" || s.round!==t.round)return "";
  if(s.waitReason)return s.waitReason;
  if(s.kind!=="write" || s.review_after)return "";
  const parents=(s.depends_on||[]).map(id=>t.steps.find(n=>n.id===id));
  if(parents.some(p=>!p || p.id===t.reviewId))return "";
  const active=parents.filter(p=>p.status!=="skipped" || p.userSkipped);
  const satisfied=p=>p.status==="completed" || (p.status==="skipped" && p.userSkipped);
  if(parents.length && !active.length)return "";
  if(s.join_policy==="any" || s.join_policy==="quorum"){
    if(active.some(p=>p.review_after && !p.userSkipped && p.status!=="failed" && p.attempts?.at(-1)?.decision?.action!=="approve_step"))return "";
    if(active.filter(satisfied).length<(s.join_policy==="any"?1:s.join_quorum))return "";
  }else{
    if(s.when && !active.some(p=>p.id===s.when.node_id && p.status===s.when.outcome))return "";
    if(active.some(p=>!satisfied(p) && !(p.id===s.when?.node_id && p.status==="failed")))return "";
  }
  const running=t.steps.filter(n=>n.round===t.round && n.status==="running");
  if(!running.length)return "";
  if(running.some(n=>n.review_after))return "当前是独立审核节点，需审核通过后再继续。";
  const writer=running.find(n=>n.kind==="write" && !n.isolated);
  if(writer?.serialFallback)return (writer.serialReason || "当前项目无法建立隔离副本。")+" 本批已转为串行，等待「"+writer.title+"」完成。";
  if(t.parallelism===1)return "本轮并发上限为 1，等待当前任务完成。";
  if(writer)return "本轮使用共享项目目录，实施任务逐个执行。";
  if(running.some(n=>n.kind==="inspect")){
    if(running.length>=(t.parallelism || 3))return "并发名额已用满，等待其他节点完成。";
    if(t.parallelWrites && !s.attempts?.length)return "正在准备隔离工作区，合并前会等待只读检查完成。";
    return "正在只读检查，检查完成后开始写入。";
  }
  if(running.some(n=>n.kind==="write"))return "正在隔离实施，等待这批任务合并后再派发。";
  return "";
}
export function budgetFields(b={}) {
  return '<div class="dag-budget">'+Object.entries(names).map(([id,name])=>
    '<label>'+name+(id==="seconds"?"（秒）":"")+'<input type="number" inputmode="numeric" min="1" step="1" name="cap-'+id+
    '" value="'+esc(b[id]??"")+'" placeholder="不限"></label>').join("")+
    '</div><p class="tm-note">只统计实际运行时间。设置 Token 上限后，先逐项执行，再按模型回报的平均用量调整并发。达到上限后停止派发，已发出的请求可能超出上限。</p>';
}
export function readBudget(root) {
  const out={};
  for (const id of Object.keys(names)) {
    const field=root.querySelector('[name="cap-'+id+'"]');
    if (!field) continue;
    if (field.validity.badInput || !field.validity.valid || field.value && (!Number.isSafeInteger(+field.value) ||
        +field.value<1 || id==="seconds" && +field.value>2147483)) throw Error(names[id]+"上限请填写有效正整数。");
    if(field.value) out[id]=+field.value;
  }
  return out;
}
export function consumption(t) {
  const used=t.spent??{}, cap=t.budget??{};
  const values={calls:used.calls||0,seconds:fmt(used.ms||0),tokens:(used.tokens||0).toLocaleString()};
  const display=Object.entries(names).map(([id,n])=>'<span>'+n+' <b>'+values[id]+
    (cap[id]?' / '+(id==="seconds"?fmt(cap[id]*1000):cap[id].toLocaleString()):"")+'</b></span>').join("");
  const edit=!["accepted","cancelled","analyzing","implementing","testing","reviewing"].includes(t.phase);
  return '<div class="dag-usage">'+display+(edit?'<button type="button" class="tm-link" data-team-op="budget">调整预算</button>':"")+'</div>'+
    (used.unknown?'<p class="tm-note">另有 '+Number(used.unknown)+' 次调用未报告完整用量。</p>':"")+
    (t.budgetStop ? '<p class="tm-caution">'+esc(names[t.budgetStop])+'达到上限。调整预算后可手动继续。</p>':"");
}
function describe(n, nodes) {
  const parent=id=>nodes.find(p=>p.id===id)?.title||id;
  return [n.title,n.instruction,agents[n.provider]||n.provider,n.model||"默认模型",n.effort,n.kind==="inspect"?"只读":n.mode||"继承",
    n.review_after?"需审核":"",n.depends_on?.map(parent).join("、"),n.join_policy,n.join_quorum,n.when&&parent(n.when.node_id)+" "+n.when.outcome].filter(Boolean).join(" · ");
}
export function versions(t) {
  const list=t.versions||[];
  if (!list.length) return "";
  const rows=list.map((v,i)=>{
    const before=list[i-1], changes=v.changes||{};
    const delta=Object.entries({added:"新增",removed:"删除",changed:"修改"}).flatMap(([key,title])=>
      (changes[key]||[]).map(id=>{
        const old=before?.nodes.find(n=>n.id===id), next=v.nodes.find(n=>n.id===id);
        return '<li><b>'+title+' · '+esc(next?.title||old?.title||id)+'</b>'+
          (old?'<del>'+esc(describe(old,before.nodes))+'</del>':"")+
          (next?'<ins>'+esc(describe(next,v.nodes))+'</ins>':"")+'</li>';
      }));
    return '<details><summary>v'+Number(v.version)+' · 第 '+Number(v.round)+' 轮 · '+esc(new Date(v.at).toLocaleString())+'</summary>'+
      '<p>验收 · '+esc([agents[v.reviewer?.provider],v.reviewer?.model].filter(Boolean).join(" · "))+'</p>'+
      '<ul>'+(delta.join("")||v.nodes.map(n=>'<li>'+esc(describe(n,v.nodes))+'</li>').join(""))+'</ul></details>';
  });
  return '<details class="dag-versions"><summary>计划版本 · '+list.length+'</summary>'+rows.reverse().join("")+'</details>';
}
// Reuse graph shape across accepted sessions in one project, without carrying
// over previous instructions, permissions, native thread IDs or output.
export function templateOutline(session, workspace) {
  const t=session?.team;
  if(!workspace || session?.workspace_id!==workspace || session.archived ||
      t?.phase!=="accepted" || t.orchestration!=="dag") throw Error("请选择本项目已验收的协作。");
  const tasks=t.steps.filter(n=>n.round===(t.workflowRound ?? t.round) && ["write","inspect"].includes(n.kind));
  if(!tasks.length)throw Error("这轮协作没有可复用的任务。");
  return playbookOutline({ nodes: tasks, _reuse: true }, false);
}

// History may contain one-off instructions even in node titles. Send only
// structural hints for new goals. Authored blueprints can describe their steps.
export function playbookOutline(pb, withRoles = true) {
  const index = new Map(pb.nodes.map((n, i) => [n.id, i + 1]));
  const rows = pb.nodes.map((n, i) => {
    const parents = (n.depends_on || []).map(id => index.get(id)).filter(Boolean);
    const meta = [
      (i + 1) + "." + (pb._reuse ? "" : " " + JSON.stringify(n.name)),
      n.kind === "write" ? "实施" : "只读",
      withRoles && n.agent ? "建议 " + n.agent + (n.model ? "/" + n.model : "") : "",
      parents.length ? "依赖 " + parents.join(",") : "起点",
      n.when && index.has(n.when.node_id) ? "仅当 " + index.get(n.when.node_id) + (n.when.outcome === "failed" ? " 失败" : " 成功") : "",
      n.join_policy === "quorum" ? "至少 " + n.join_quorum + " 项通过" : n.join_policy === "any" ? "任一通过" : "",
      n.review_after ? "完成后人工审核" : "",
      !pb._reuse && n.skills?.length ? "挂载技能 " + n.skills.join(",") : "",
    ].filter(Boolean).join(" · ");
    return pb._reuse ? meta : meta + "\n   说明：" + n.instruction;
  });
  const intro = pb._reuse ? "仅参考以下流程结构，按本次目标重新编写任务指令和验收标准。" :
    "参考协作蓝图「" + pb.name + "」的阶段、依赖、模型与审核点组织任务。";
  return intro + "\n" + rows.join("\n");
}
export function inputSummary(t,n) {
  const entries=(n.attempts||[]).filter(a=>a.inputs);
  if(!entries.length)return "";
  return '<details data-input-history="'+esc(n.id)+'"><summary>实际输入 · '+entries.length+' 次</summary>'+
    '<p>'+esc(t.goal)+'</p>'+entries.slice().reverse().map(({attempt,inputs:i})=>{
      const upstream=i.upstream.map(id=>esc(t.steps.find(s=>s.id===id)?.title||id)+
        (i.shortened.includes(id)?"（节选）":"")+(i.approved.includes(id)?"（已审核）":""));
      const omitted=(i.omitted||[]).map(id=>esc(t.steps.find(s=>s.id===id)?.title||id));
      const budget = i.budget_bytes ? " · 交接预算 " + Math.round((i.used_bytes || 0) / 1024) + "/" + Math.round(i.budget_bytes / 1024) + " KiB" : "";
      const decisions = i.decisions?.length ? "<br>已定决策 · " + i.decisions.map(esc).join("；") : "";
      const questions = i.open_questions?.length ? "<br>未决问题 · " + i.open_questions.map(esc).join("；") : "";
      const artifacts = i.artifacts?.length ? "<br>上游产物 · " + i.artifacts.map(esc).join("、") : "";
      const omittedText = omitted.length ? "<br>已省略节点 · " + omitted.join("、") : "";
      return "<p>第 "+Number(attempt)+" 次 · 会话上下文 "+Number(i.contextChars)+" 字"+(i.shortenedContext?"（节选）":"")+
        " · "+Number(i.criteria)+" 项验收条件 · "+Number(i.amendments)+" 条追加需求"+(i.test?" · 含测试结果":"")+budget+
        "<br>交接资料 · "+(upstream.join("、")||"无")+decisions+questions+artifacts+omittedText+"</p>";
    }).join("")+"</details>";
}
export function timeline(t) {
  const spans=t.steps.filter(n=>n.round===t.round).flatMap(n=>(n.attempts||[]).map(a=>{
    const start=Date.parse(a.started_at);
    const end=Date.parse(a.finished_at) || (a.duration_ms!=null?start+a.duration_ms:start);
    return {start,end:Math.max(start,end),n,a};
  })).filter(r=>Number.isFinite(r.start));
  if(!spans.length)return "";
  // Anchor open intervals to the last recorded event. Idle polling should not
  // replace the chart while someone is dragging or reading it.
  const min=Math.min(...spans.map(s=>s.start)),total=Math.max(1,...spans.map(s=>s.end-min));
  const live=spans.some(r=>r.a.status==="running");
  for (const r of spans) if(r.a.status==="running") r.end=min+total;
  return '<details class="dag-time"><summary>执行时间轴 · '+(live?"截至最近节点事件 · ":"")+fmt(total)+'</summary>'+
    spans.map(({start,end,n,a})=>{
      const workMs = typeof a.work_duration_ms === "number" && a.work_duration_ms >= 0 ? a.work_duration_ms : null;
      const waitMs = workMs !== null && end - start > workMs + 1000 ? (end - start) - workMs : 0;
      const label = a.status==="running" ? "执行中" : waitMs ? fmt(workMs) + " + 等合并 " + fmt(waitMs) : fmt(end-start);
      return '<button type="button" data-team-op="node-chat" data-task="'+esc(n.id)+'">'+
        '<span>'+esc(n.title)+' · '+esc(a.attempt||1)+'</span><small>+'+fmt(start-min)+' / '+label+'</small>'+
        '<i><b class="'+esc(a.status)+'" style="left:'+100*(start-min)/total+'%;width:'+100*(end-start)/total+'%"></b></i></button>';
    }).join("")+'</details>';
}

// Each chart owns its toolbar and scroll state. Entering full screen never
// reparents the chart, keeping modal focus and Android back handling intact.
export function mountDiagram(port,previous) {
  if(!port || port.dataset.chart)return;
  const board=port.querySelector(".tm-flow-board,.graph-surface");
  if(!board)return;
  port.dataset.chart="true";
  const wrapper=document.createElement("section"), bar=document.createElement("div");
  wrapper.className="dag-viewport";
  bar.className="dag-zoom";
  bar.innerHTML=toolbarButton("out","−")+'<output></output>'+toolbarButton("in","＋")+
    toolbarButton("fit","适应")+toolbarButton("focus","定位")+toolbarButton("expand","全屏");
  bar.querySelector('[data-diagram="out"]').setAttribute("aria-label","缩小");
  bar.querySelector('[data-diagram="in"]').setAttribute("aria-label","放大");
  port.before(wrapper);
  wrapper.append(bar,port);
  const setZoom=z=>{
    const value=Math.min(2,Math.max(.15,z));
    board.style.zoom=value;
    bar.querySelector("output").textContent=Math.round(value*100)+"%";
    wrapper.dataset.zoom=String(value);
  };
  const expand=on=>{
    wrapper.classList.toggle("dag-max",on);
    bar.querySelector('[data-diagram="expand"]').textContent=on?"退出":"全屏";
  };
  setZoom(previous?.zoom||1);
  expand(!!previous?.expanded);
  if(previous)port.scrollTo(previous.x,previous.y);
  const locate=()=>{
    const target=board.querySelector('[data-current="true"],.step.running') ||
      board.querySelector('.step[aria-pressed="true"],.tm-box');
    target?.scrollIntoView({block:"center",inline:"center"});
  };
  bar.onclick=e=>{
    const op=/** @type {HTMLElement | null} */ (/** @type {Element} */ (e.target).closest("[data-diagram]"))?.dataset.diagram;
    if(!op)return;
    if(op==="focus") return locate();
    if(op==="expand") {expand(!wrapper.classList.contains("dag-max"));return locate();}
    const old=+wrapper.dataset.zoom;
    const x=(port.scrollLeft+port.clientWidth/2)/old,y=(port.scrollTop+port.clientHeight/2)/old;
    setZoom(op==="fit" ? Math.min(1,(port.clientWidth-8)/board.offsetWidth,(port.clientHeight-12)/board.offsetHeight)
      :old+(op==="in"?.15:-.15));
    const scale=+wrapper.dataset.zoom;
    port.scrollTo(x*scale-port.clientWidth/2,y*scale-port.clientHeight/2);
  };
  let drag;
  port.addEventListener("pointerdown",e=>{
    if(e.pointerType!=="mouse" || e.button!==0 || /** @type {Element} */ (e.target).closest("button"))return;
    drag={x:e.clientX+port.scrollLeft,y:e.clientY+port.scrollTop};
    port.setPointerCapture(e.pointerId);
  });
  port.addEventListener("pointermove",e=>{if(drag)port.scrollTo(drag.x-e.clientX,drag.y-e.clientY);});
  port.addEventListener("lostpointercapture",()=>{drag=null;});
  port.addEventListener("click",e=>{if(/** @type {Element} */ (e.target).closest("button"))expand(false);},true);
}
export function chartState(container) {
  const wrapper=container?.querySelector(".dag-viewport");
  const port=wrapper?.querySelector("[data-chart]");
  return port && {zoom:Number(wrapper.dataset.zoom),expanded:wrapper.classList.contains("dag-max"),x:port.scrollLeft,y:port.scrollTop};
}
export function exitChart() {
  const exit=/** @type {HTMLElement | null} */ (document.querySelector('.dag-max [data-diagram="expand"]'));
  if(!exit)return false;
  exit.click();return true;
}

const diagCategories = {
  auth: "登录认证", quota: "用量与限流", model_route: "模型路由", idle_timeout: "空闲超时",
  permission: "权限与授权", connection: "网络连接", isolation: "工作区隔离", merge_conflict: "合并冲突",
  budget: "运行预算", validation: "输出校验", execution: "执行异常", unknown: "未知故障",
};
const diagStages = {
  plan: "规划", dispatch: "派发", execute: "执行", isolate: "隔离准备",
  merge: "文件合并", review: "独立验收", test: "项目测试", connect: "连接", recovery: "中断恢复",
};
const backendLabels = {
  verified: "已核实", proxy_unknown: "代理转发（实际后端未知）", unknown: "未知",
};
const modelStatusLabels = {
  confirmed: "已确认",
  mismatch: "与所选不符",
  unconfirmed: "未确认",
  switch_rejected: "切换被拒（未确认）",
};
export function routeSummary(route) {
  if (!route) return "";
  const parts = [];
  if (route.alias) parts.push("别名 · " + route.alias);
  const selected = route.selected_model || route.requested;
  parts.push("所选模型 · " + (selected || "跟随本机配置"));
  if (route.requested_model && route.requested_model !== selected) {
    parts.push("请求模型 · " + route.requested_model);
  }
  const confirmed = route.confirmed_model || route.cli_reported;
  const statusTag = route.model_status && modelStatusLabels[route.model_status] ? "（" + modelStatusLabels[route.model_status] + "）" : "";
  parts.push("CLI 回报 · " + (confirmed ? confirmed + statusTag : "未确认"));
  parts.push("实际后端 · " + (backendLabels[route.actual_backend] || "未知"));
  if (route.model_note) parts.push(route.model_note);
  return parts.join(" · ");
}
export function diagnosticCard(t, diag) {
  if (!diag) return "";
  const cat = diagCategories[diag.category] || diagCategories.unknown;
  const stage = diagStages[diag.stage] || diag.stage || "";
  const retryText = diag.retryable ? "可重试" : "需先处理";
  const affected = (diag.affected_nodes || []).map(id => t?.steps?.find(s => s.id === id)?.title || id);
  return '<div class="tm-caution tm-diag" role="status"><div>' +
    '<strong>' + esc(cat) + (stage ? " · " + esc(stage) : "") + ' · ' + esc(retryText) + '</strong>' +
    '<p>' + esc(diag.summary || "") + '</p>' +
    (diag.next_action ? '<p class="tm-note">建议操作 · ' + esc(diag.next_action) + '</p>' : "") +
    (diag.route ? '<p class="tm-note">' + esc(routeSummary(diag.route)) + '</p>' : "") +
    (affected.length ? '<p class="tm-note">重试将影响 · ' + esc(affected.join("、")) + '</p>' : "") +
    '</div></div>';
}

const sourceLabels = {
  desktop_local: "本机桌面权限", remembered: "已记住授权", temporary: "临时授权",
  inherited: "主会话继承", read_only_recheck: "只读复验免提权", paired_artifact: "已配对产物访问", none: "未授权",
};
const expiryLabels = {
  persistent: "持久化（撤销后失效）", service_exit: "本次服务运行期间", turn_end: "仅本轮有效", none: "无",
};
export function permissionReportCard(report) {
  if (!report) return "";
  const rows = (report.entries || []).map(e =>
    '<div class="tm-perm-row"><strong>' + esc(e.label) + ' · ' + (e.allowed ? "允许" : "受限") + '</strong>' +
    '<small>来源：' + esc(sourceLabels[e.source] || e.source) + ' · 有效期：' + esc(expiryLabels[e.expires] || e.expires) + ' · 范围：' + esc(e.scope) + '</small>' +
    (e.denial_reason ? '<p class="tm-note">原因：' + esc(e.denial_reason) + (e.remediation ? " " + esc(e.remediation) : "") + '</p>' : "") +
    '</div>'
  ).join("");
  const teamNote = report.team_inheritance ? '<p class="tm-note">' + esc(report.team_inheritance.note) + '</p>' : "";
  return '<section class="tm-perm-report" aria-label="权限诊断">' +
    '<h4>' + esc(report.device?.label || "当前设备") + (report.workspace ? ' · ' + esc(report.workspace.name) : "") + '</h4>' +
    teamNote + rows + '</section>';
}

export function mailboxView(t, nodeId) {
  const list = (t?.mailbox || []).filter(m => !nodeId || m.from_node === nodeId || m.to_node === nodeId);
  if (!list.length) return "";
  const titleOf = id => t.steps?.find(s => s.id === id)?.title || id;
  const stateLabel = {
    requested: "已发起",
    delivered: "已投递",
    replied: "已答复",
    timed_out: "已超时",
    cancelled: "已取消",
  };
  return '<details class="tm-mailbox"><summary>Agent 通信记录 · ' + list.length + '</summary>' +
    list.map(m =>
      '<div class="tm-mail-item"><strong>' + esc(titleOf(m.from_node)) + ' → ' + esc(titleOf(m.to_node)) + '</strong>' +
      '<small> · ' + (m.kind === "reply" ? "答复" : "请求") +
      ' · ' + esc(stateLabel[m.status] || (m.receipt ? "已投递" : "待投递")) +
      (m.receipt ? "（第 " + Number(m.receipt.delivered_attempt) + " 次）" : "") + '</small>' +
      '<p>' + esc(m.body) + '</p>' +
      (m.reply_body ? '<p class="tm-note">答复内容：' + esc(m.reply_body) + '</p>' : "") +
      '</div>'
    ).join("") + '</details>';
}

export function replanProposalsView(t) {
  const pending = (t?.replans || []).filter(p => p.status === "pending" && (p.round == null || p.round === t.round));
  if (!pending.length) return "";
  const draining = ["analyzing", "implementing", "testing", "reviewing"].includes(t.phase);
  const titleOf = id => t.steps?.find(s => s.id === id)?.title || id;
  return pending.map(p => {
    const resume = (t.steps || []).filter(s => s.round === t.round && s.status === "interrupted" &&
      !p.impact?.affected_nodes?.includes(s.id));
    const depChanges = (p.impact?.dependency_changes || [])
      .map(d => titleOf(d.node_id) + " ← +" + d.add_depends_on.map(titleOf).join("、"))
      .join("；");
    return '<section class="tm-caution tm-replan" role="status"><div>' +
      '<strong>动态重规划提议 · 来自「' + esc(titleOf(p.proposed_by)) + '」' +
      (p.baseline_plan_version ? '（基线计划 v' + Number(p.baseline_plan_version) + '）' : '') + '</strong>' +
      '<p>' + esc(p.reason) + '</p>' +
      '<p class="tm-note">新增节点：' + esc(p.add_nodes.map(n => n.name + "(" + n.kind + ")").join("、")) +
      (depChanges ? ' · 依赖变化：' + esc(depChanges) : '') +
      (p.impact?.affected_nodes?.length ? ' · 失效/重跑分支：' + esc(p.impact.affected_nodes.map(titleOf).join("、")) : "") +
      (p.impact?.preserved_branches?.length ? ' · 保留分支：' + esc(p.impact.preserved_branches.map(titleOf).join("、")) : "") +
      ' · 预计额外调用 ' + Number(p.impact?.estimated_extra_calls || 0) + ' 次' +
      (p.impact?.budget_ok === false ? '（超出当前预算，无法直接批准）' : "") +
      (p.impact?.permission_impact ? ' · 权限影响：' + esc(p.impact.permission_impact) : '') + '</p>' +
      (draining ? '<p class="tm-note">当前任务结束后可处理提议，也可以先暂停协作。</p>' : '') +
      (["paused", "blocked", "ready", "needs_fix"].includes(t.phase) ? '<p class="tm-note">' + (pending.length > 1
        ? '批准后仍需处理其他重规划提议。'
        : '批准后继续本轮协作。' + (resume.length ? '将恢复中断任务：' + esc(resume.map(s => s.title).join("、")) : '')) + '</p>' : '') +
      '<div class="tm-actions">' +
      '<button type="button" class="primary" data-team-op="approve-replan" data-proposal="' + esc(p.id) + '"' +
      (draining || p.impact?.budget_ok === false ? ' disabled' : '') + '>批准重规划</button>' +
      '<button type="button" class="soft" data-team-op="reject-replan" data-proposal="' + esc(p.id) + '"' + (draining ? ' disabled' : '') + '>拒绝</button>' +
      '</div></div></section>';
  }).join("");
}

/**
 * Multi-Agent Split & Compare controller (P1-05).
 * Preserves per-node scroll position & draft across switches, and strictly binds
 * outbound messages to the explicitly focused node so messages never cross targets.
 */
export function createCompareController(initialLeft, initialRight, layout = "split") {
  const scrolls = new Map();
  const drafts = new Map();
  let left = initialLeft || "";
  let right = initialRight || "";
  let active = initialLeft || "";
  let mode = layout === "toggle" || layout === "stack" ? layout : "split";
  return {
    state: () => ({ left, right, active, mode }),
    setLayout(next) {
      if (["split", "stack", "toggle"].includes(next)) mode = next;
    },
    selectNodes(a, b) {
      left = a || "";
      right = b || "";
      if (active !== left && active !== right) active = left;
    },
    focus(nodeId) {
      if (nodeId !== left && nodeId !== right) throw Error("目标节点不在当前对比视图中。");
      active = nodeId;
      return { active, scroll: scrolls.get(nodeId) ?? 0, draft: drafts.get(nodeId) ?? "" };
    },
    saveScroll(nodeId, top) {
      if (typeof top === "number" && top >= 0) scrolls.set(nodeId, top);
    },
    getScroll(nodeId) { return scrolls.get(nodeId) ?? 0; },
    setDraft(nodeId, value) {
      drafts.set(nodeId, typeof value === "string" ? value : "");
    },
    getDraft(nodeId) { return drafts.get(nodeId) ?? ""; },
    prepareSend(targetNodeId, consume = true) {
      if (!targetNodeId || targetNodeId !== active || (targetNodeId !== left && targetNodeId !== right))
        throw Error("发送目标与当前焦点节点不匹配，已阻止误发。");
      const text = (drafts.get(targetNodeId) || "").trim();
      if (!text) throw Error("请输入要发送给该节点的消息。");
      if (consume) drafts.set(targetNodeId, "");
      return { targetNodeId, text };
    },
  };
}

/** Only compare completed, host-tested candidates from the same isolated wave. */
export function tournamentAdvice(t) {
  if (!t?.tournament || !t.test) return "";
  const candidates = t.steps.filter(s => s.round === t.round && s.kind === "write");
  const note = text => '<p class="tm-note tm-candidate-advice">' + esc(text) + '</p>';
  if (candidates.some(s => ["pending","running"].includes(s.status)))
    return note("每份候选方案将单独请求电脑确认测试。");
  const first = candidates[0]?.candidateTest;
  if (candidates.length < 2 || !first?.batch || !first.runner || candidates.some(s =>
      s.status !== "completed" || s.candidateTest?.batch !== first.batch || s.candidateTest?.runner !== first.runner ||
      !["passed", "failed"].includes(s.candidateTest?.status)))
    return note("测试记录不完整或来自不同批次，暂不推荐。请核对差异和测试输出。");
  const passed = candidates.filter(s => s.candidateTest.status === "passed");
  if (passed.some(a => a.patchGroup && candidates.some(b => b.patchGroup === a.patchGroup && b.candidateTest.status === "failed")))
    return note("相同补丁的测试结果不一致，暂不推荐。请先排查测试环境或不稳定用例。");
  if (passed.length > 1 && passed[0].patchGroup && passed.every(s => s.patchGroup === passed[0].patchGroup))
    return note("通过测试的方案仅有一份不同补丁。请核对差异后择一采纳。");
  if (!passed.length) return note("本批没有方案通过项目测试，建议先查看失败输出。");
  if (passed.length === 1 && passed[0].changes?.count > 0)
    return note("建议优先复核「" + passed[0].title + "」，它是同批唯一通过项目测试的方案。采纳前请核对改动。");
  return note(passed.length + " 份方案通过测试。请对照文件差异确认需求是否满足。");
}

export function candidateEvidence(s, showStats = true) {
  const receipt = s.status === "completed" && s.candidateTest;
  const attempt = s.attempts?.at(-1);
  const duration = attempt?.work_duration_ms ?? attempt?.duration_ms;
  const usage = attempt?.usage;
  const stats = [];
  if (Number.isFinite(duration)) stats.push("最近执行 " + (duration / 1000).toFixed(1) + "s");
  if (Number.isFinite(usage?.input) || Number.isFinite(usage?.output))
    stats.push("Token 输入 " + (usage.input ?? "未知") + " / 输出 " + (usage.output ?? "未知"));
  const ch = s.changes;
  if (ch) stats.push((ch.truncated ? "已展示 " : "") + Number(ch.count || 0) + " 文件 · +" +
    Number(ch.added || 0) + " / −" + Number(ch.removed || 0) + (ch.truncated ? "（部分差异已省略）" : ""));
  const info = showStats && stats.length ? '<small class="tm-note">' + esc(stats.join(" · ")) + '</small>' : "";
  if (!receipt) return info;
  const label = ({passed:"测试通过",failed:"测试失败"})[receipt.status] || "未验证";
  const elapsed = receipt.duration_ms > 0 ? " · 含确认 " + fmt(receipt.duration_ms) : "";
  return info + '<details class="tm-candidate-test" data-test="' + esc(s.id) + '" data-result="' + esc(receipt.status) + '">' +
    '<summary>' + label + esc(receipt.runner ? " · " + receipt.runner : "") + elapsed + '</summary>' +
    '<pre>' + esc(receipt.output) + '</pre></details>';
}

// Inputs are authorized node.changes receipts, never model summaries. A missing
// entry in a truncated receipt must not be presented as an unchanged file.
export function compareFilesMarkup(pair, selected = "", layout = "split", activeId = "") {
  const [left, right] = pair.map(s => new Map(s.changes.entries.map(file => [file.path, file])));
  const common = path => left.has(path) && right.has(path);
  const paths = [...new Set([...left.keys(), ...right.keys()])]
    .sort((a,b) => Number(common(b)) - Number(common(a)) || a.localeCompare(b));
  const truncated = pair.some(s => s.changes.truncated);
  if (!paths.length) return '<p class="tm-note">' + (truncated ? "差异记录不完整，没有可展示的文件。" : "两份方案均无文件变更。") + '</p>';
  const path = paths.includes(selected) ? selected : paths[0];
  const options = paths.map(name => '<option value="' + esc(name) + '"' + (path === name ? " selected" : "") + '>' +
    esc((common(name) ? "双方" : left.has(name) ? "左侧" : "右侧") + " · " + name) + "</option>").join("");
  const panes = pair.map((s,i) => {
    if (layout === "toggle" && activeId !== s.id) return "";
    const file = (i ? right : left).get(path);
    const label = !file ? (s.changes.truncated ? "记录不完整，无法判断" : "此文件未修改") :
      ({A:"新增", D:"删除", M:"修改"})[file.status] || "变更";
    const lines = file?.diff && patchLines(file.diff).map(line =>
      '<span class="tm-diff-' + line.kind + '"><b>' + (line.number ?? "") + '</b>' + esc(line.text) + '</span>').join("\n");
    return '<section class="tm-file-version"><strong>' + esc(s.title) + ' · ' + label + '</strong>' +
      (file?.binary ? '<p class="tm-note">二进制文件</p>' : lines ? '<pre>' + lines + '</pre>' : "") +
      (file?.truncated ? '<p class="tm-note">此文件的差异已截断。</p>' : "") + '</section>';
  });
  return '<label class="tm-input">逐行对照各自基线<select data-cmp-path>' + options + '</select></label>' +
    (truncated ? '<p class="tm-note">部分文件未展示，请同时核对采纳预览。</p>' : "") +
    '<div class="tm-compare tm-compare-' + esc(layout) + '">' + panes.join("") + '</div>';
}

export function compareNodesMarkup(t, leftId, rightId, layout = "split", activeId = leftId) {
  const pair = [leftId, rightId].map(id => t?.steps?.find(s => s.id === id)).filter(Boolean);
  if (!pair.length) return "";
  const pane = (s) =>
    '<article class="tm-compare-pane' + (s.id === activeId ? " is-active" : "") + '" data-compare-node="' + esc(s.id) + '">' +
    '<header><strong>' + esc(s.title) + '</strong><small>' + esc(agents[s.provider] || s.provider) + (s.model ? " · " + esc(s.model) : "") + ' · ' + esc(s.status) + '</small></header>' +
    (t.tournament ? candidateEvidence(s) : "") +
    '<div class="tm-compare-body">' + esc(s.summary || "尚无输出摘要。") + '</div>' +
    '<footer><span class="tm-note">发送目标：' + esc(s.title) + '</span></footer></article>';
  return tournamentAdvice(t) + '<section class="tm-compare tm-compare-' + esc(layout) + '" aria-label="多 Agent 对比">' +
    (layout === "toggle" ? pane(pair.find(s => s.id === activeId) || pair[0]) : pair.map(pane).join("")) +
    '</section>';
}
