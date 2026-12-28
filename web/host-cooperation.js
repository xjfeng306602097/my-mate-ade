// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
// The hub only submits explicitly confirmed plans. Reopening a recorded group
// uses read-only receipt checks and never replays assignment prompts.
const labels = {waiting:"待调度",blocked:"未启动",error:"失败",idle:"已完成",running:"执行中",reviewing:"复核中",failed:"失败",interrupted:"已中断",capturing:"保存快照中"};
export function selectionForReview(changes, values) {
  const selection = [];
  for (const [n,row] of changes.entries()) {
    const value = values[n];
    if (value === "skip") continue;
    const index = Number(value);
    if (typeof value!=="string" || value==="" || String(index)!==value || !row.choices[index]) throw Error("请选择每处冲突的来源，或选择跳过。");
    const {host_id,node_id}=row.choices[index];
    selection.push({path:row.path,host_id,...(node_id && {node_id})});
  }
  if (!selection.length) throw Error("请至少选择一份文件修改。");
  return selection;
}

export function openCooperation(ctx, hosts, back) {
  const {dialog,modal,rpc,esc,notify,schedule} = ctx;
  const name = id => esc(hosts.find(h=>h.id===id)?.name || id);
  const project = job => esc(hosts.find(h=>h.id===job.host_id)?.workspaces?.find(w=>w.workspace_id===job.workspace_id)?.name || job.workspace_id);
  const candidates = hosts.filter(h=>h.online && !h.revoked && h.workspaces?.length);
  const environments={checkout:"仅创建独立工作树",start:"就绪后启动任务",install:"安装锁定依赖并等待服务"};
  const section = job => `<strong>${job.node_id ? esc(job.node_id)+" · ":""}${name(job.host_id)} · ${project(job)}</strong>
    <small>${esc(job.provider)} · ${esc(job.model||"默认模型")} · ${esc(job.branch)}</small>
    ${job.node_id ? `<small>${esc(environments[job.environment])} · ${job.needs?.length?"等待 "+esc(job.needs.join("、")):"无前置"}</small>` : ""}`;
  const origin = choice => (choice.node_id?esc(choice.node_id)+" · ":"")+name(choice.host_id);
  const actions = content => '<div class="tm-actions">'+content+'</div>';
  const button = (id,label,primary=false) => `<button type="button" class="${primary?"primary":"soft"}" data-coop="${id}">${label}</button>`;
  const backButton = button("back","返回多主机管理");
  const projects = host => host.workspaces.map(w=>`<option value="${esc(w.workspace_id)}">${esc(w.name)}</option>`).join("");
  const card = (host,i) => `<fieldset class="tm-form coop-card" data-job="N${i}">
    <legend>节点 N${i}${i===1?" · 本机集成":""}</legend>
    <div class="tm-row-2">
      <label class="tm-input">执行主机<select name="host" ${i===1?"disabled":""}>
        ${candidates.map(h=>`<option value="${esc(h.id)}" ${host.id===h.id?"selected":""}>${name(h.id)}</option>`).join("")}</select></label>
      <label class="tm-input">已授权项目<select name="project">${projects(host)}</select></label>
    </div>
    <div class="tm-row-2">
      <label class="tm-input">Agent ID<input name="provider" list="coop-providers" value="codex" autocomplete="off"></label>
      <label class="tm-input">模型 ID<input name="model" placeholder="主机默认模型" autocomplete="off"></label>
    </div>
    <label class="tm-input">任务前准备<select name="environment"><option value="">仅创建独立工作树</option>
      <option value="start">启动服务并等待就绪</option><option value="install">安装锁定依赖并启动服务</option></select></label>
    ${i>1?`<div class="coop-needs">等待前置节点${Array.from({length:i-1},(_,j)=>`<label><input type="checkbox" name="needs" value="N${j+1}">N${j+1}</label>`).join("")}</div>`:""}
    <label class="tm-input">节点分工<textarea name="assignment" rows="2" placeholder="仅发送给该节点的执行主机"></textarea></label>
  </fieldset>`;
  const local=candidates.find(h=>h.id==="local"), remote=candidates.find(h=>h.id!=="local");
  const ready = candidates.some(h=>h.id==="local") && candidates.some(h=>h.id!=="local");
  dialog("跨主机分工与集成",`<div class="ops-modal coop">
    ${actions(backButton+button("history","最近的分工"))}
    <div data-entry class="tm-form">
      <p class="tm-note">2–6 个节点可分配给本机和 1–2 台已授权主机。每个节点签出同一提交，前置节点的结果核对通过才会继续。文件只在本机集成，节点之间不共享改动、账号或指令。</p>
      ${ready ? `<label class="tm-input">共同目标<textarea name="goal" rows="3" placeholder="发送给所有参与主机"></textarea></label>
      <datalist id="coop-providers"><option value="codex"><option value="claude"><option value="gemini"><option value="antigravity"></datalist>
      <div data-jobs>${card(local,1)}${card(remote,2)}</div>
      <p class="tm-note">启动项目脚本需在本机确认。远端需要终端权限，运行服务还需执行主机为该提交开启 --cooperation-env。服务随任务结束回收。</p>
      ${actions(button("add","添加节点")+button("remove","移除末节点")+button("plan","核对提交与分工",true))}`
      : '<p>请先在多主机管理中连接执行主机，确认双方均有已授权项目。</p>'}
    </div>
    <div data-result></div><p data-status role="status"></p></div>`);
  const pane = modal.querySelector(".coop");
  const form = pane.querySelector("[data-entry]"), output = pane.querySelector("[data-result]");
  const status = pane.querySelector("[data-status]");
  const valid = () => modal.open && pane.isConnected;
  let pending = false, approvedPlan, report;
  form.onchange=event=>{
    const field=event.target;
    if (field.name!=="host") return;
    const row=field.closest("[data-job]");
    row.querySelector("[name=project]").innerHTML=projects(candidates.find(h=>h.id===field.value));
    row.querySelector("[name=environment]").value="";
  };
  function syncControls() {
    const n=form.querySelectorAll("[data-job]").length;
    const remove=form.querySelector('[data-coop="remove"]'),add=form.querySelector('[data-coop="add"]');
    if (remove) remove.disabled=n<=2;
    if (add) add.disabled=n>=6;
  }
  syncControls();
  function show(html) {
    form.hidden = !!html;
    output.innerHTML = html ? actions(button("edit","返回分工表")) + html : "";
    modal.scrollTop = 0;
  }
  function acceptance(group) {
    const check=group.check;
    if (!check) return '<p>尚未复测。将在电脑上确认测试命令，必要时额外运行约定提交中的原始测试。</p>';
    const states={passed:"通过",failed:"失败",unverified:"未验证",stale:"已过期"};
    return `<div class="coop-card"><strong>集成验收 · ${esc(states[check.status])}</strong>
      <small>${esc(new Date(check.at).toLocaleString())} · ${check.status==="stale"?"项目已变化，以下为历史记录":"仅覆盖所选文件的集成结果"}</small>
      ${[["原始测试",check.original],["当前测试",check.current]].map(([title,item])=>`<details><summary>${title} · ${esc(states[item?.status]||"未运行")}</summary><pre>${esc(item?.output||"")}</pre></details>`).join("")}
      ${group.failures?.length ? `<strong>失败输出关联的节点</strong>${group.failures.map(f=>`<small>${origin(f)} · ${esc(f.path)}${f.line?" · 行 "+esc(f.line):""}</small>`).join("")}
      <small>按文件路径匹配，需人工确认原因。</small>`:check.status==="failed"?"<small>没有匹配到已采纳的文件，请查看失败输出。</small>":""}
    </div>`;
  }
  function viewGroup(group) {
    approvedPlan = report = undefined;
    const paused=group.pending?.length && !group.scheduling;
    show(`<h3>分工 ${esc(group.id.slice(0,8))} · ${esc(group.head.slice(0,12))}</h3>
      ${group.jobs.map(job=>`<div class="coop-card">${section(job)}
        <p>${job.approval ? "等待审批" : labels[job.status] || "结果待确认"} ${esc(job.notice||"")}</p></div>`).join("")}
      ${group.integrated ? `<p>已生成工作树「${esc(group.integrated.name)}」，原项目保持不变。</p>
        ${acceptance(group)}${actions(button("status","核对状态")+button("verify","复测集成工作树",true))}` :
      actions(button("status","核对任务回执")+(group.scheduling?button("pause","暂停后续派发"):"")+
        (group.jobs.every(j=>j.status==="idle" && !j.approval)?button("review","收集并比较文件",true):"")) +
      (paused ? `<details class="coop-card"><summary>继续待启动节点</summary>
        <p>主机不留存分工正文。请补入原内容，仅恢复未接单节点。已接单任务不会重复派发。</p>
        <label class="tm-input">原共同目标<textarea name="resume-goal"></textarea></label>
        ${group.pending.map(n=>`<label class="tm-input">${esc(n)} 的原分工<textarea data-resume="${esc(n)}"></textarea></label>`).join("")}
        ${actions(button("resume","确认并继续",true))}</details>` : "")+
      '<p class="tm-note">暂停不影响已接单任务。可到多主机管理查看各个会话。每份回传需快照完整且无外部改动，最多 32 份普通 UTF-8 文件、共 512 KiB。</p>'}`);
    output.dataset.group = group.id;
  }
  function viewReview(result) {
    report = result;
    const listing = result.changes.map((row,i)=>`<div class="coop-card">
      <strong>${esc(row.path)}${row.conflict ? ' · 需要选择' : ''}</strong>
      <details><summary>比较内容</summary><small>基线</small>
        <pre>${row.before===null ? "原文件不存在" : esc(row.before)}</pre>
        ${row.choices.map(c=>`<small>${origin(c)}</small><pre>${c.content===null ? "删除文件" : esc(c.content)}</pre>`).join("")}
      </details>
      <label class="tm-input">采用来源<select data-source="${i}">
        ${row.conflict?'<option value="">请选择冲突来源</option>':""}
        ${row.choices.map((c,n)=>`<option value="${n}">${origin(c)} · ${c.content===null?"删除":row.before===null?"新增":"修改"}</option>`).join("")}
        <option value="skip">跳过，保留基线</option></select></label>
      </div>`).join("");
    show(`<h3>集成预览 · ${result.changes.length} 个文件</h3>
      <p class="tm-note">在本机新建 ${esc(result.branch)} 工作树。请把其他主机的代码当作未经信任的输入，先审阅再运行。不会自动安装依赖、测试、提交或推送。</p>
      ${listing || "<p>没有需要集成的变更。</p>"}
      ${actions(button("status","返回进度") + (listing ? button("integrate","确认选择并创建集成工作树",true) : ""))}`);
  }
  pane.onclick = async event => {
    const cmd = event.target.closest("[data-coop]")?.dataset.coop;
    if (!cmd || !valid() || pending) return;
    const call = (operation,body={}) => rpc("host.cooperate",{operation,...body});
    pending = true;
    pane.setAttribute("aria-busy","true");
    status.textContent = "正在处理…";
    try {
      if (cmd==="back") return await back();
      if (cmd==="edit") { show(""); approvedPlan = report = undefined; }
      if (cmd==="add" || cmd==="remove") {
        const jobs=form.querySelector("[data-jobs]"), count=jobs.children.length;
        if (cmd==="add" && count<6) jobs.insertAdjacentHTML("beforeend",card(candidates.filter(h=>h!==local)[count-1] || local,count+1));
        if (cmd==="remove" && count>2) jobs.lastElementChild.remove();
        syncControls();
      }
      if (cmd==="history") {
        const {items}=await call("list");
        if (valid()) show(items.map(g=>actions(button("group-"+g.id,
          esc(new Date(g.started).toLocaleString()+" · "+g.id.slice(0,8)+(g.integrated?" · 已集成":" · 查看进度"))))).join("") || "<p>暂无分工记录。</p>");
      }
      if (cmd==="plan") {
        const jobs=[];
        for (const row of form.querySelectorAll("[data-job]")) {
          const field = name => row.querySelector('[name="'+name+'"]');
          const needs=Array.from(row.querySelectorAll("[name=needs]:checked"),element=>element.value);
          const environment=field("environment").value;
          const model = field("model").value.trim();
          jobs.push({node_id:row.dataset.job,needs,...(environment && {environment}),host_id:field("host").value,workspace_id:field("project").value,
            provider:field("provider").value.trim(),...(model?{model}:{}),instruction:field("assignment").value});
        }
        const goal = form.querySelector("[name=goal]").value;
        if (jobs.length<2 || jobs.length>6 || !jobs.some(j=>j.host_id!=="local")) throw Error("请选择 1 至 2 台远端主机。");
        if (!goal.trim() || goal.length>3200 || jobs.some(j=>!j.instruction.trim() || j.instruction.length>3200))
          throw Error("共同目标和每份分工各需填写 1 至 3200 字，内容未截断。");
        form.inert = true;
        approvedPlan = await call("plan",{jobs,goal});
        if (valid()) show(`<h3>共同提交 ${esc(approvedPlan.head.slice(0,12))}</h3>
          <p class="tm-note">确认后将按下列分工创建独立工作树并启动 Agent。可能触发仓库的 Git 钩子和模型费用，请核对接收方与任务内容。</p>
          ${approvedPlan.jobs.map(j=>`<div class="coop-card">${section(j)}
            ${j.dirty?"<small>原项目有未提交改动，不包含在新工作树中。</small>":""}<pre>${esc(j.prompt)}</pre></div>`).join("")}
          ${actions(button("start","确认并启动分工",true))}`);
      }
      if (cmd==="start" && approvedPlan) {
        const group=await call("start",{id:approvedPlan.id,confirmed:true});
        if (valid()) { viewGroup(group); form.querySelector("[name=goal]").value=""; for (const field of form.querySelectorAll("[name=assignment]")) field.value=""; }
        schedule(0);
      }
      if (cmd==="status" || cmd.startsWith("group-")) {
        const group=await call("status",{id:cmd==="status"?output.dataset.group:cmd.slice(6)});
        if (valid()) viewGroup(group);
      }
      if (cmd==="verify" || cmd==="pause" || cmd==="resume") {
        const params=cmd==="resume"?{goal:output.querySelector("[name=resume-goal]").value,
          jobs:Array.from(output.querySelectorAll("[data-resume]"),el=>({node_id:el.dataset.resume,instruction:el.value}))}:{};
        if (cmd==="verify") status.textContent="请在电脑上确认复测。原测试与当前测试不同时需分别确认。";
        const group=await call(cmd,{...params,id:output.dataset.group,confirmed:true});
        if (valid()) viewGroup(group);
        schedule(0);
      }
      if (cmd==="review") {
        const result=await call("review",{id:output.dataset.group});
        if (valid()) viewReview(result);
      }
      if (cmd==="integrate" && report) {
        const selection=selectionForReview(report.changes,Array.from(output.querySelectorAll("[data-source]"),s=>s.value));
        const result=await call("integrate",{id:report.id,digest:report.digest,selection,confirmed:true});
        schedule(0);
        if (valid()) viewGroup(await call("status",{id:result.id}));
      }
      status.textContent="";
    } catch (error) {
      if (valid()) { status.textContent=error.message; notify(error.message); }
    } finally {
      form.inert = false;
      pending = false;
      pane.removeAttribute("aria-busy");
    }
  };
}
