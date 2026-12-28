// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { agents, mark } from "./icons.js";
import { esc, btn, providerLabel } from "./views.js";

const number = (n) => Number(n).toLocaleString("zh-CN");
const time = (at) =>
  new Date(at).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
const span = [
  [1, "今天"],
  [7, "近 7 天"],
  [30, "近 30 天"],
  [0, "全部"],
];

import { agentSetupHints as AGENT_SETUP_HINTS } from "./first-task.js";

function setupGuidance(id, agent) {
  const guide = AGENT_SETUP_HINTS[id];
  if (agent?.available) return "正在查询额度…";
  if (!guide) return agent?.hint ? `<small>${esc(agent.hint)}</small>` : "";
  if (agent?.status === "needs_sign_in") {
    return `<div class="agent-guide"><span>已安装 CLI，需先在本机终端完成登录：<code>${esc(guide.login)}</code></span>` +
      `${btn("copy-link", "复制登录命令", "copy", "quiet", `data-url="${esc(guide.login)}"`)}</div>`;
  }
  const canCopy = /^npm |^pip|^uv /.test(guide.install);
  return `<div class="agent-guide"><span>安装指引：<code>${esc(guide.install)}</code> · 首次登录：<code>${esc(guide.login)}</code></span>` +
    (canCopy ? btn("copy-link", "复制安装命令", "copy", "quiet", `data-url="${esc(guide.install)}"`) : "") + `</div>`;
}

export function usagePanel(s, days, tab) {
  const tabs = [
    ["quota", "账户额度与诊断"],
    ["local", "ADE 用量"],
    ...(s.accountProfiles ? [["profiles","独立账号"]] : []),
  ]
    .map(([id, label]) => btn("usage-tab", label, "", "", `aria-pressed="${tab === id}" data-value="${id}"`))
    .join("");
  return `<div id="usage-panel">
    <div class="usage-toolbar"><div class="usage-tabs">${tabs}</div>${btn("usage-refresh", "刷新", "retry", "quiet")}</div>
    <section id="usage-quota" ${tab !== "quota" ? "hidden" : ""}>
    ${Object.entries(agents)
      .map(([id, name]) => {
        const agent = s.agents.find((a) => a.id === id);
        return `<section class="account">
        <div class="account-name">${mark(id, 21)}<strong>${esc(name)}</strong><small>${esc(providerLabel(agent))}</small></div>
        <div class="quota-body" id="quota-${esc(id)}">${setupGuidance(id, agent)}</div>
      </section>`;
      })
      .join("")}
    <p class="usage-note">额度周期由服务商决定，可能包含其他客户端的使用量。查询不会发送对话或消耗模型调用。</p>
    <div class="actions">${btn("scan", s.scanning ? "正在检测…" : "重新检测本机 Agent", "monitor", "soft", s.scanning ? "disabled" : "")}${btn("ecosystem", "接入更多 ACP / API Agent", "robot", "soft", 'data-tab="adapters"')}</div>
    </section>
    <section id="usage-profiles" ${tab !== "profiles" ? "hidden" : ""}>正在读取账号…</section>
    <section id="usage-local" ${tab !== "local" ? "hidden" : ""}>
      <div class="usage-periods">${span.map(([n, label]) => btn("usage-days", label, "", "", `aria-pressed="${days === n}" data-value="${n}"`)).join("")}</div>
      <div id="usage-report">正在读取用量…</div>
      <p class="usage-note">按电脑本地日期统计 ADE 收到的回复。每次会话回复、复核、规划和节点执行各计一次。仅累加同时提供输入和输出的记录，未上报的用量不按零计算。旧版仅能还原有记录的会话与复核。</p>
    </section></div>`;
}

export function quotaDetails(result) {
  const pause = result.paused_until ? '<p class="warn">该账号已暂停派发，预计 '+time(result.paused_until)+' 后继续。其他账号可用。</p>' : "";
  return pause + renderQuota(result);
}

function renderQuota(result) {
  if (result.status === "unsupported")
    return "当前 CLI 未提供直接查询接口。可在 Gemini CLI 交互界面输入 /stats model 查看。";
  if (result.status === "awaiting")
    return "近 15 分钟未收到额度比例。Claude Code 在对话中上报后会显示在这里。";
  if (result.status === "empty") return "当前账户未返回额度。";
  if (result.status !== "ok")
    return '<span class="warn">暂时无法读取额度，请检查本机登录和网络后刷新。</span>';
  return (
    result.windows
      .map((w) => {
        const f = result.forecasts?.find(item => item.label === w.label);
        const forecast = f ? [
          f.warning && "剩余 " + f.remaining_percent + "%",
          f.percent_per_hour && "每小时约消耗 " + f.percent_per_hour + "%",
          f.exhausts_at && "预计 " + time(f.exhausts_at) + " 耗尽"
        ].filter(Boolean).join(" · ") : "";
        const percent = Math.round(w.usedPercent * 100) / 100;
        return `<div class="quota-window">
      <strong>${esc(w.label)}</strong>
      <progress aria-label="${esc(w.label)}已用" value="${percent}" max="100" class="${percent >= 90 ? "high" : ""}"></progress>
      <span>已用 ${percent}%</span><time>${w.resetsAt ? time(w.resetsAt) + " 重置" : "未提供重置时间"}</time>
    </div>${forecast ? `<small class="${f.warning?"warn":"quota-at"}">${esc(forecast)}</small>` : ""}`;
      })
      .join("") +
    `<small class="quota-at">${result.passive ? "来自近 15 分钟的对话上报" : time(result.at) + " 更新"}</small>`
  );
}


// This panel edits host-owned metadata only. Authentication stays with the
// provider's interactive CLI on the host.
export async function accountPanel(area, {rpc, state, notify, refresh, valid}) {
  const {accounts} = await rpc("account.list");
  const current=()=>area.isConnected && valid();
  if (!current()) return;
  const status = {signed_in:"已登录",configured:"已配置",needs_sign_in:"需要登录",unverified:"待检测",not_installed:"未安装"};
  const control=(op,label)=>`<button type="button" data-account-op="${op}" class="soft">${label}</button>`;
  area.innerHTML = '<p class="usage-note">为每个账号创建独立 CLI 目录。用电脑终端执行对应登录命令，再点检测。请勿在此粘贴密钥。仅允许在选定项目或仅对话模式中使用，不自动切换账号。</p>' +
    '<div class="actions">' + control("add","添加账号") + '</div><div data-account-editor></div>' +
    accounts.map((a,index)=>`<section class="account" data-account-index="${index}">
      <div class="account-name">${mark(a.provider,19)}<strong>${esc(a.name)}</strong><small>${esc(agents[a.provider])} · ${a.enabled ? status[a.status] || "待检测" : "已停用"}</small></div>
      <p class="usage-note">${a.workspace_ids.length} 个项目${a.allow_chat ? " · 允许仅对话" : ""}${a.paused_until ? " · 限流至 "+time(a.paused_until) : ""}</p>
      <div class="quota-body"></div>
      <div class="tm-actions">${control("edit","项目与状态")}${a.enabled ? control("probe","检测登录")+control("quota","查额度")+control("login","登录命令") : ""}</div>
    </section>`).join("");
  function edit(account) {
    const host = area.querySelector("[data-account-editor]");
    host.innerHTML=`<section class="account">
      <label class="tm-input">账号名称<input name="name" maxlength="40" value="${esc(account?.name)}" placeholder="例如 工作账号"></label>
      <label class="tm-input">Agent<select name="agent" ${account?"disabled":""}>${["codex","claude","gemini","antigravity"].map(id=>
        `<option value="${id}" ${id===account?.provider?"selected":""}>${esc(agents[id])}</option>`).join("")}</select></label>
      <label class="remember-grant"><input type="checkbox" name="enabled" ${account?.enabled===false?"":"checked"}>启用本账号</label>
      <label class="remember-grant"><input type="checkbox" name="chat" ${account?.allow_chat?"checked":""}>允许仅对话</label>
      <details open><summary>允许访问的项目</summary>${state.workspaces.map(ws=>
        `<label class="remember-grant"><input type="checkbox" name="ws" value="${esc(ws.id)}" ${account?.workspace_ids.includes(ws.id)?"checked":""}>${esc(ws.name)}</label>`).join("") || "暂无项目"}</details>
      <div class="tm-actions">${control("cancel","取消")}${control("save","保存账号")}</div></section>`;
    host.querySelector('[name="name"]').focus();
    host.querySelector('[data-account-op="cancel"]').onclick=()=>{host.innerHTML=""};
    const save=host.querySelector('[data-account-op="save"]');
    save.onclick=async()=>{
      if (!current() || !save.isConnected) return;
      save.disabled=true;
      try {
        const input=name=>host.querySelector('[name="'+name+'"]');
        await rpc("account.save",{...(account && {id:account.id}),name:input("name").value.trim(),
          provider:input("agent").value,enabled:input("enabled").checked,allow_chat:input("chat").checked,
          workspace_ids:Array.from(host.querySelectorAll('[name="ws"]:checked'),el=>el.value)});
        if (current()) refresh();
      } catch (e) { if (current()) notify(e.message); }
      finally { save.disabled=false; }
    };
  }
  for (const button of area.querySelectorAll("[data-account-op]")) button.onclick=async()=>{
    if (!current()) return;
    const row=button.closest("[data-account-index]");
    if (!row) return edit(null);
    const account=accounts[Number(row.dataset.accountIndex)];
    const op=button.dataset.accountOp;
    if (op==="edit") return edit(account);
    const info=row.querySelector(".quota-body");
    if (op==="login") {
      info.textContent="在主机终端运行 ade account login "+account.id+"（自定义数据目录需加 --store）。登录完成后重新检测。";
      return;
    }
    button.disabled=true;
    try {
      if (op==="probe") {
        await rpc("account.probe",{id:account.id});
        if (current()) refresh();
      } else {
        const result=await rpc("usage.quota",{provider:account.provider,account_id:account.id});
        if (current()) info.innerHTML=quotaDetails(result);
      }
    } catch(e) { if (current()) notify(e.message); }
    finally { button.disabled=false; }
  };
}

function values(row) {
  return `<span>${number(row.calls)}</span><span>${row.reported ? number(row.input) : "—"}</span><span>${row.reported ? number(row.output) : "—"}</span>`;
}
export function usageReport({ total, agents: rows }) {
  const recorded = total.reported;
  const info = !total.calls
    ? "所选时段暂无调用"
    : recorded === total.calls
      ? "所有调用均有 token 记录"
      : `${number(total.calls)} 次调用中，${number(recorded)} 次提供了完整 token 数据`;
  return `<div class="usage-total"><div><small>已记录的 tokens</small><strong>${recorded ? number(total.input + total.output) : "—"}</strong></div>
    <div><small>输入</small><b>${recorded ? number(total.input) : "—"}</b></div>
    <div><small>输出</small><b>${recorded ? number(total.output) : "—"}</b></div></div>
    <div class="usage-coverage">${info}</div>
    <div class="usage-grid usage-head"><span>Agent / 模型</span><span>调用</span><span>输入</span><span>输出</span></div>
    ${rows
      .map((r) => {
        const head = `<span class="account-name">${mark(r.provider, 18)}${agents[r.provider]}</span>${values(r)}`;
        if (!r.calls) return `<div class="usage-grid usage-empty">${head}</div>`;
        return `<details class="usage-record"><summary class="usage-grid">${head}</summary>
        <div class="usage-distribution">会话 ${r.chat} · 复核 ${r.review} · 规划 ${r.plan} · 节点 ${r.node}${r.reported < r.calls ? " · " + (r.calls - r.reported) + " 次未上报" : ""}</div>
        ${r.models.map((m) => `<div class="usage-grid usage-model"><span>${esc(m.model || "CLI 默认模型")}</span>${values(m)}</div>`).join("")}
      </details>`;
      })
      .join("")}`;
}
