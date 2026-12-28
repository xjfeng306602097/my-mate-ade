// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
// Test and terminal output are untrusted text. Resolve only project-relative
// source references. Opening any link still goes through project.read.
export function issueLocations(text, root = "") {
  const found = [];
  const base = String(root || "").replaceAll("\\","/").replace(/\/+$/,"");
  let clean = String(text || "").slice(-24000).replace(/\x1b\[[0-9;]*m/g,"").replaceAll("\\","/");
  if (base) {
    const prefix = base + "/";
    clean = clean.replaceAll("file:///" + prefix.replace(/^\/+/,""),"").replaceAll(prefix,"");
  }
  const locations = /(?:^|[\s("'[])(?:\.\/)?([\p{L}\p{N}_@+-][\p{L}\p{N}_@+./-]{0,400}\.[\w]{1,12})(?::|#L|\(|["'], line )([1-9]\d{0,6})(?=$|[\s,():\]])/gmu;
  for (const m of clean.matchAll(locations)) {
    const path = m[1], line = Number(m[2]);
    if (path.split("/").some(p=>!p || p.startsWith(".") || /^(?:node_modules|vendor)$/i.test(p)) ||
        found.some(f=>f.path===path && f.line===line)) continue;
    found.push({path,line});
    if (found.length>=10) break;
  }
  return found;
}

// Older hosts have no checkout identifier. Preserve their workspace key.
export function editorContext(scope, checkout) {
  return typeof checkout==="string" && /^[0-9a-f]{64}$/.test(checkout)
    ? {scope:JSON.stringify([scope,checkout]),guard:{checkout}}
    : {scope,guard:{}};
}

export function servicePort(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol!=="http:" || u.hostname!=="127.0.0.1" || u.username || u.password ||
        u.pathname!=="/" || u.search || u.hash || Number(u.port)<1024) return 0;
    return Number(u.port);
  } catch { return 0; }
}

const labels = {running:"测试中", cancelled:"已取消", passed:"上次通过", failed:"测试失败", stale:"结果已过期", unverified:"未验证"};
export function mountChecks(root,{request,workspace,valid,openFile,hasDrafts,onCiRework=undefined,getDagSession=undefined}) {
  let result, plan, timer, stopped=false, expanded=false, version=0, busy=false, error="";
  let reworkPlan=null, reworkInfo="";
  const current=()=>!stopped && valid() && root.isConnected;
  function button(text,action,kind="quiet") {
    const el=document.createElement("button");
    el.type="button";
    el.className=kind;
    el.textContent=text;
    el.disabled=busy;
    el.onclick=()=>{ if (current() && !busy) action(); };
    return el;
  }
  function draw() {
    if (!current()) return;
    const row=document.createElement("div");
    row.className="wb-check-bar";
    const summary=document.createElement("span");
    summary.setAttribute("role","status");
    summary.textContent=busy?"正在核对…":error?"结果待核对":result?labels[result.status]:"项目测试";
    summary.dataset.state=error?"unverified":result?.status || "";
    row.append(summary);
    if (result && !error) {
      const detail=document.createElement("span");
      detail.className="wb-check-branch";
      detail.textContent=[result.branch,result.runner,new Date(result.finished_at||result.started_at).toLocaleTimeString()].filter(Boolean).join(" · ");
      detail.title=detail.textContent;
      row.append(detail);
    }
    if (result || error || plan) {
      const toggle=button(expanded?"收起":"详情",()=>{
        expanded=!expanded;
        if (!expanded) plan=null;
        if (expanded && result && !error) void refresh();
        else draw();
      });
      toggle.setAttribute("aria-expanded",String(expanded));
      row.append(toggle);
    }
    if (error) row.append(button("刷新",()=>refresh()));
    if (result?.status==="running" && !error) row.append(button("取消测试",()=>call("cancel",{id:result.id})));
    else if (!plan) row.append(button(result?"重新测试":"运行测试",()=>{expanded=true; void call("plan");},"soft"));
    root.replaceChildren(row);
    if (!expanded) return;
    const detail=document.createElement("div");
    detail.className="wb-check-detail";
    const say=text=>{
      const line=document.createElement("p");
      line.textContent=text;
      detail.append(line);
    };
    if (error) say(error);
    else if (plan) {
      say([workspace.name,plan.branch,plan.head?.slice(0,8)].filter(Boolean).join(" · "));
      say("请在电脑上确认运行。仅检查磁盘上的文件。" + (hasDrafts()?"当前项目还有未保存的编辑，请先保存。":""));
      for (const item of plan.runners) detail.append(button(item.command,()=>{
        if (hasDrafts()) { draw(); return; }
        void call("run",{id:plan.id,runner:item.runner,confirmed:true});
      },"primary"));
      detail.append(button("取消",()=>{ plan=null; expanded=false; draw(); }));
    } else if (result) {
      if (result.status==="running") say("等待电脑确认或测试完成。切换面板后可以继续查看。");
      if (result.status==="stale") say("项目或分支有变化。以下是历史输出，请重新测试。");
      if (result.output) {
        const matches=issueLocations(result.output);
        for (const {path,line} of matches) detail.append(button(path+" · "+line,()=>{
          expanded=false; draw(); openFile(path,line);
        },"soft"));
        const dagSid = result.status==="failed" && onCiRework ? getDagSession?.() : "";
        if (dagSid) {
          detail.append(button("分析失败并定向返工",async ()=>{
            if (!current() || busy) return;
            const targetRunId = result.id;
            const sha = result.head || "local-worktree";
            const req = {
              session_id: dagSid,
              check_name: "本地测试 (" + result.runner + ")",
              check_sha: sha,
              head_sha: sha,
              raw_log: result.output,
            };
            busy = true; reworkPlan = null; reworkInfo = ""; draw();
            try {
              const analysis = await onCiRework("analyze", req);
              if (!current() || result?.id !== targetRunId) return;
              if (analysis?.can_rework && analysis.responsible_nodes?.length && Number.isSafeInteger(analysis.revision)) {
                reworkPlan = {
                  ...req,
                  revision: analysis.revision,
                  node_ids: analysis.responsible_nodes.map(n => n.id),
                };
                reworkInfo = "责任节点：" + analysis.responsible_nodes.map(n => n.title).join("、") +
                  " · 将重跑：" + (analysis.rework_scope || []).map(n => n.title).join("、");
              } else {
                reworkInfo = analysis?.reason || "未从失败输出中匹配到当前轮次的写入节点。";
              }
            } catch (err) {
              reworkInfo = err?.message || "定向返工归因失败。";
            } finally {
              busy = false; draw();
            }
          },"soft"));
          if (reworkInfo) say(reworkInfo);
          if (reworkPlan && reworkPlan.session_id === dagSid) {
            detail.append(button("确认定向返工",async ()=>{
              if (!current() || busy || !reworkPlan) return;
              const approved = reworkPlan;
              busy = true; draw();
              try {
                await onCiRework("rework", approved);
                reworkPlan = null;
                reworkInfo = "已触发责任节点定向返工，可在协作面板查看进度。";
              } catch (err) {
                reworkInfo = err?.message || "触发定向返工失败。";
              } finally {
                busy = false; draw();
              }
            },"primary"));
          }
        }
        const log=document.createElement("pre");
        log.tabIndex=0;
        log.textContent=result.output;
        detail.append(log);
      }
      if (result.status!=="running") detail.append(button("核对文件状态",()=>refresh()));
    }
    root.append(detail);
  }
  async function call(operation,body={}) {
    if (!current() || busy) return;
    const ticket=++version;
    clearTimeout(timer);
    busy=operation!=="status";
    if (busy) draw();
    try {
      const data=await request("workbench.check",{workspace_id:workspace.id,operation,...body});
      if (ticket!==version || !current()) return;
      error="";
      if (operation==="plan") plan=data;
      else {
        plan=null;
        if (data.result?.id !== result?.id || data.result?.status !== result?.status) {
          reworkPlan=null;
          reworkInfo="";
        }
        result=data.result;
      }
    } catch (e) {
      if (ticket!==version || !current()) return;
      error=e.message || "无法核对测试状态，请重新连接。";
      plan=null;
      expanded=true;
    } finally {
      if (ticket===version && current()) {
        busy=false;
        draw();
        if (!error && !plan && result?.status==="running") timer=setTimeout(refresh,1000);
      }
    }
  }
  function refresh(){return call("status");}
  function refocus(){ if (!plan && result && document.visibilityState==="visible") void refresh(); }
  function saved(){
    plan=null;
    reworkPlan=null;
    reworkInfo="";
    if (result && result.status!=="running") result={...result,status:"stale"};
    draw();
    void refresh();
  }
  root.hidden=false;
  draw();
  document.addEventListener("visibilitychange",refocus);
  void refresh();
  return { refresh, saved, dispose(){
    stopped=true;
    clearTimeout(timer);
    document.removeEventListener("visibilitychange",refocus);
    root.replaceChildren();
    root.hidden=true;
  }};
}
