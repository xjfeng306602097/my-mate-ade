// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { desktop, rpc } from "./client.js";
import { esc } from "./views.js";
import { gitHubReview } from "./github-review.js";

const labels={files:"提交",trees:"工作树",points:"检查点",pulls:"PR 与 CI",issues:"Issues"};
const hint=s=>'<p class="gd-hint">'+esc(s)+'</p>';
const btn=(op,name,key="",kind="soft",disabled=false)=>'<button type="button" class="'+kind+'" data-git="'+op+
  '" data-key="'+esc(key)+'"'+(disabled?" disabled":"")+'>'+esc(name)+'</button>';
const item=(caption,detail,actions)=>'<div class="gd-row"><div><strong>'+esc(caption)+'</strong><small>'+esc(detail)+'</small></div>'+actions+'</div>';
const section=(title,body)=>'<section class="gd-block"><h4>'+esc(title)+'</h4>'+body+'</section>';
const field=(label,key,value="",long=false)=>'<label>'+esc(label)+(long?
  '<textarea rows="3" maxlength="'+(key==="ciLog"?24000:4000)+'" name="'+key+'">'+esc(value)+'</textarea>':
  '<input type="text" name="'+key+'" autocomplete="off" spellcheck="false" value="'+esc(value)+'">')+'</label>';
const options=(label,key,rows)=>'<label>'+esc(label)+'<select name="'+key+'">'+rows.map(([v,n])=>
  '<option value="'+esc(v)+'">'+esc(n)+'</option>').join("")+'</select></label>';
function patch({diff,truncated}) {
  return (truncated?hint("差异已截断，请在电脑上核对完整文件。"):"")+'<pre class="gd-diff">'+
    diff.split("\n").map(line=>'<span class="'+(line.startsWith("+")?"ins":line.startsWith("-")?"del":line.startsWith("@@")?"hunk":"")+'">'+esc(line)+'</span>').join("\n")+
    '</pre>';
}
export async function openGitDesk(content,workspace,access,valid,jump,opts={}) {
  if(access.level!=="shell") {
    content.innerHTML=hint("Git 交付可执行本机 Git 钩子，提交代码并操作远端。需要先在电脑上为该项目单独授权「编辑与终端」。")+
      '<button type="button" class="soft" data-act="tab" data-key="devices">查看权限</button>';
    return;
  }
  const pane=document.createElement("section");
  pane.className="git-desk";
  content.replaceChildren(pane);
  const active=()=>valid()&&pane.isConnected;
  let board,tab="files",point,pull,issueList=[],pending,locked=false,commit="",returnView;
  let ciSelection, ciApproval, ciCandidates=[];
  function clearAnalysis() {
    ciApproval=null;
    ciCandidates=[];
    pane.querySelector("#ci-analysis")?.replaceChildren();
  }
  const call=async(operation,params={})=>{
    const result=await rpc("git.request",{workspace_id:workspace.id,revision:board?.revision,target:board?.remote,operation,...params});
    if(!active()) throw Error("项目已切换。");
    return result;
  };
  const read=name=>/** @type {HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null} */ (pane.querySelector('[name="'+name+'"]'))?.value.trim()||"";
  function note(message,error=false) {
    const status=/** @type {HTMLElement | null} */ (pane.querySelector(".gd-status"));
    if(!status) return;
    status.textContent=message; status.hidden=!message;
    status.classList.toggle("error",error);
  }
  function show(html,back=false) {
    if(!active()) return;
    pane.innerHTML='<div class="gd-top"><strong>'+esc(board.branch)+'</strong><code>'+esc(board.head.slice(0,8)||"尚无提交")+
      '</code>'+btn("refresh","刷新","","quiet")+'</div><div class="gd-tabs">'+Object.entries(labels).map(([id,name])=>
      '<button type="button" data-git="tab" data-key="'+id+'" aria-pressed="'+(tab===id)+'">'+name+'</button>').join("")+
      '</div><p class="gd-status" role="status" hidden></p>'+(back?btn("back","‹ 返回","","quiet"):"")+html;
    content.scrollTop=0;
  }
  function files() {
    const entries=board.entries;
    const staged=entries.filter(f=>f.staged);
    function changes(staged) {
      return entries.filter(f=>staged?f.staged:f.unstaged).map(f=>item(f.path,
        f.conflict?"合并冲突":f.status==="??"?"未跟踪":f.staged&&f.unstaged?"部分暂存":f.status,
        btn(staged?"indexDiff":"diff","差异",f.path,"quiet")+
        (opts.onEdit && !/D/.test(f.status) ? btn("editFile","编辑",f.path,"quiet"):"")+
        (opts.onDiff && !staged ? btn("reviewFile","逐行",f.path,"quiet"):"")+
        btn(staged?"unstage":"stage",staged?"取消暂存":"暂存",f.path,"soft",f.conflict))).join("");
    }
    const options=board.blocked?hint("有未显示的暂存项，请先在电脑上核对。"):board.omitted?hint("已隐藏 "+board.omitted+" 项受限文件或超出上限的条目。"):"";
    return options+section("暂存区 · "+staged.length,(changes(true)||hint("逐个暂存要提交的文件。"))+
      field("提交说明","message",commit,true)+'<div class="gd-actions">'+
      btn("commit","提交暂存内容","","primary",!staged.length||board.blocked)+'</div>')+
      section("工作区 · "+entries.filter(f=>f.unstaged).length,changes(false)||hint("没有待暂存的变更。"))+
      section("推送到 origin",board.remote?item(board.remote,board.branch,btn("push","推送当前分支","","soft",!board.head)):hint("请在电脑配置一个支持的 origin 地址。"));
  }
  let environmentPlan;
  const envCall = (method,params={})=>rpc("environment."+method,{workspace_id:workspace.id,...params});
  async function showEnvironment() {
    const status=await envCall("status");
    if (!active()) return;
    const refresh=btn("environment","刷新环境状态");
    if (["confirming","preparing","starting","ready","stopping"].includes(status.state)) {
      const labels={confirming:"等待本机授权",preparing:"正在准备依赖",starting:"正在检查服务",ready:"运行中",stopping:"正在停止"};
      return show(section("开发环境 · "+labels[status.state],
        (status.services || []).map(service=>item(service.name,service.url,opts.onPreview && status.state==="ready" ? btn("previewService","预览",service.url) : "")).join("") +
        hint((status.auto_stop?"绑定的任务结束后停止。":"手动停止。")+
          (status.expires_at?" 最迟 "+new Date(status.expires_at).toLocaleString()+" 回收。":""))+
        '<div class="gd-actions">'+refresh+btn("envStop","停止本组服务",status.id,"soft",status.state==="stopping")+"</div>"),true);
    }
    const {plan}=await envCall("plan");
    if (!active()) return;
    environmentPlan=plan;
    const label=s=>s.entry?"node "+s.entry:plan.manager+" run "+s.script;
    show(section("开发环境 · "+(plan.configured?"ade.json":"自动识别"),(status.message?hint(status.message):"")+
      plan.services.map(service=>item(service.name,label(service)+" · GET "+service.health_path,"")).join("")+
      hint("每个服务使用独立端口。使用 HOST、PORT、ADE_PORT_服务名（大写）和 ADE_DATA_DIR。项目脚本有本机权限，请只启动可信项目。")+
      (plan.install_available?'<label class="gd-check"><input type="checkbox" name="envPrepare">先按锁文件准备依赖（'+
        esc(plan.manager+" "+plan.install_command.join(" "))+'）</label>':hint("没有匹配的锁文件，跳过准备依赖。"))+
      (plan.install_recommended?hint("项目建议先准备依赖，请核对后自行勾选。"):"")+
      '<label class="gd-check"><input type="checkbox" name="envAuto" checked>下一次单 Agent 任务结束时自动停止</label>'+
      '<div class="gd-actions">'+btn("envStart","核对并启动","","primary")+refresh+'</div>'),true);
  }
  function trees() {
    const branches=board.branches.filter(b=>b!==board.branch);
    return (desktop && board.linked_worktree ? section("当前工作树",btn("environment","管理开发环境","","primary")) : "") +
      section("已注册工作树",board.trees.map(t=>item(t.name,t.branch,t.id===workspace.id?'<small>当前</small>':btn("jump","打开",t.id))).join("")||
        hint("未找到其他已注册工作树。"))+
      section("从当前提交创建",field("新分支名称","branch")+hint("独立工作树将创建在原始仓库旁，保留为新项目。仅复制已提交的版本，手机需单独授权。")+
        '<div class="gd-actions">'+btn("worktree","新建独立工作树","","primary",!board.head)+btn("newBranch","在本目录新建分支","","soft",!board.head)+'</div>')+
      (branches.length?section("切换本地分支",options("目标分支","selectBranch",branches.map(b=>[b,b]))+btn("switch","切换分支")):"");
  }
  function points() {
    return section("保存工作区版本",field("检查点名称","pointTitle",board.branch+" · "+new Date().toLocaleString())+
      hint("保存当前提交和可读取的文本变更，包含未跟踪文件。单文件 1 MiB，变更共 8 MiB。隐藏、敏感、二进制及链接文件会跳过。每个项目最多 16 份，保存在本机。")+
      btn("checkpoint","保存检查点","","primary"))+
      section("检查点 · "+board.points.length,board.points.map(p=>item(p.title,p.branch+" · "+new Date(p.at).toLocaleString()+
      " · "+p.count+" 项"+(p.skipped?" · 跳过 "+p.skipped+" 项":""),btn("point","对比",p.id)+btn("dropPoint","移除",p.id,"quiet"))).join("")||hint("尚未保存检查点。"));
  }
  async function issuesView() {
    const hostLabel = board.host_provider === "gitlab" ? "GitLab" : board.host_provider === "gitee" ? "Gitee" : "GitHub";
    const quickBox = section("工单 / PR 链接一键起隔离工作树",
      field(`粘贴 Linear / Jira / ${hostLabel} 链接或编号（如 linear:ENG-12、jira:PROJ-8、#123）`,"taskUrl","")+
      '<div class="gd-actions">'+btn("urlWorktree","创建隔离工作树并起任务","","primary",!board.head)+'</div>');
    if(!board.repo) {
      return quickBox + hint("开放 Issues 列表需要配置 GitHub / GitLab / Gitee origin；上方可直接粘贴 Linear 或 Jira 工单链接创建隔离工作树。");
    }
    const {issues=[]}=await call("issues");
    issueList=issues;
    return quickBox+section(`${hostLabel} · ${board.repo} · 开放 Issues (${issues.length})`,
      issues.map(it=>item("#"+it.number+" "+it.title,
        [it.author,it.labels?.length?it.labels.join(", "):""].filter(Boolean).join(" · "),
        '<div class="gd-actions">'+
        (board.head ? btn("issueWorktree","隔离工作树",String(it.number),"primary") : "")+
        (opts.onDraft ? btn("issueToTask","填入当前",String(it.number),"soft") : "")+
        '</div>')).join("") || hint(`暂无开放的 ${hostLabel} Issue。`));
  }
  async function pulls() {
    if(!board.repo) return hint("需要拉取与推送地址一致的 GitHub / GitLab / Gitee origin（以及对应的 gh / glab CLI 或 GITEE_TOKEN）。");
    const hostLabel = board.host_provider === "gitlab" ? "GitLab MR" : board.host_provider === "gitee" ? "Gitee PR" : "GitHub PR";
    const {pulls}=await call("prs");
    return section(`${hostLabel} · ${board.repo}`,item("开放的请求 · "+pulls.length,"最多显示 40 条",btn("composePr","新建 PR / MR","","primary"))+
      pulls.map(p=>item("#"+p.number+" "+p.title,p.head+" → "+p.base+" · "+p.author+" · "+(p.draft?"草稿":p.decision||"待审核"),
      '<div class="gd-actions">'+btn("prWorktree","检出工作树",String(p.number),"soft")+btn("pr","审核",p.number)+'</div>')).join(""));
  }
  const github = gitHubReview({call, show, confirm, btn, section, hint, field, read, getPull:()=>pull, getRepo:()=>board.repo});
  function prDetails(p) {
    return section("#"+p.number+" "+p.title,item(p.head+" → "+p.base,p.sha.slice(0,8)+" · "+p.author+" · "+(p.decision||p.merge||p.state),
      '<div class="gd-actions">'+btn("pr","刷新 CI",p.number)+btn("prDiff","查看差异")+'</div>')+
      (board.host_provider==="github"?'<div class="gd-actions">'+btn("gh-lines","逐行审阅","","primary")+btn("gh-threads","讨论线程")+'</div>':"")+
      hint(p.description))+
      section("CI · "+p.ci.length,p.ci.map((c,i)=>item(c.name,c.state+(c.run_id?" · #"+c.run_id+(c.job_id?" / "+c.job_id:""):""),
        opts.onCiRework && /fail|error|timed_out|cancel/i.test(c.state||"") ? btn("ciRework","分析并返工",String(i),"soft") : "")).join("")||hint("暂无检查结果。"))+
      section("审核和评论",p.replies.map(c=>item(c.author+" "+c.state,c.body,"")).join("")||hint("还没有审核或评论。"))+
      (p.state!=="OPEN"?"":section("提交审核",options("审核结论","event",[["COMMENT","评论"],["REQUEST_CHANGES","要求修改"],["APPROVE","批准"]])+
        field("审核意见","feedback","",true)+btn("review","核对并提交审核","","primary")));
  }
  function composePr() {
    const base=board.branches.find(b=>b==="main"||b==="master")||"main";
    const hostLabel = board.host_provider === "gitlab" ? "GitLab" : board.host_provider === "gitee" ? "Gitee" : "GitHub";
    const baseOptions = (board.branches || []).filter((b) => b !== board.branch).slice(0, 30);
    const basePicker = baseOptions.length > 1
      ? options("目标分支（支持堆叠 PR / 选择任意基础分支）", "base", baseOptions.map((b) => [b, b]))
      : field("目标分支", "base", base);
    return section(`创建到 ${hostLabel} · ${board.repo}`,hint(`先推送分支 ${board.branch}。提交后将使用本机 ${hostLabel} 凭证创建合并请求。`)+
      basePicker+field("标题","title")+field("描述","description","",true)+
      '<label class="gd-check"><input type="checkbox" name="draft" checked>以草稿创建</label>'+btn("createPr","核对并创建","","primary"));
  }
  async function render(refresh=false) {
    pending=null; returnView=null;
    if(refresh||!board) board=await call("status");
    if(tab==="pulls"||tab==="issues") show(hint("正在读取 GitHub…"));
    show(tab==="files"?files():tab==="trees"?trees():tab==="points"?points():tab==="issues"?await issuesView():await pulls());
  }
  function confirm(op,caption,detail,params={}) {
    pending={op,params};
    const box=document.createElement("div");
    box.className="gd-confirm";
    box.innerHTML=section(caption,hint(detail)+'<div class="gd-actions">'+btn("cancel","取消")+btn("run","确认"+caption,"","primary")+'</div>');
    pane.querySelector(".gd-status").after(box);
    content.scrollTop=0;
    box.querySelector("button").focus({preventScroll:true});
  }
  async function execute(op,params) {
    const result=await call(op,params);
    if (["prLineComment","prReply","prResolve"].includes(op)) {
      try { await github.reload(); note(result.message); }
      catch { show(prDetails(pull),true); note(result.message + " 讨论刷新失败，请核对最新提交。",true); }
      return;
    }
    if(op==="commit") commit="";
    if(result.workspace) {
      if (result.task && opts.onTaskWorktree) {
        opts.onTaskWorktree(result.workspace, result.task);
        return;
      }
      show(section("新工作树已就绪",hint(result.message)+item(result.workspace.name,"新项目权限独立，切换后可在「会话」发起任务。",btn("jump","打开工作树",result.workspace.id))),true);
      return;
    }
    try {
      await render(true);
      note(result.message);
    } catch(error) {
      if(active()) note(result.message+" 刷新未完成。"+error.message,true);
    }
  }
  async function selectPoint(id) {
    point=id;
    const {files,skipped}=await call("point",{point});
    show(section("逐文件回退",field("项目内文件路径","path")+btn("compare","查看对比")+
      hint("列出当前和检查点相关的变更，最多显示 500 项。已跳过 "+skipped+" 项。")+
      files.map(path=>item(path,"",btn("compare","对比",path))).join("")),true);
  }
  async function perform(op,key) {
    if(pending) {
      if(op==="cancel") {pending=null; pane.querySelector(".gd-confirm")?.remove(); return;}
      if(op!=="run"&&op!=="refresh") {note("请先确认或取消当前操作。");content.scrollTop=0;return;}
      if(op==="run") {
        const {op:method,params}=pending;
        pending=null;pane.querySelector(".gd-confirm")?.remove();
        await execute(method,{...params,confirmed:true}); if (active()) await opts.onChanged?.(); return;
      }
    }
    if (op.startsWith("gh-") && board.host_provider === "github") {
      returnView = () => show(prDetails(pull),true);
      return github.perform(op,key);
    }
    switch(op) {
      case "editFile": if (active()) opts.onEdit?.(key); return;
      case "reviewFile": if (active()) opts.onDiff?.(key); return;
      case "previewService": if (active()) opts.onPreview?.(key); return;
      case "environment": return showEnvironment();
      case "envStop": await envCall("stop",{id:key}); return showEnvironment();
      case "envStart": {
        const checked=name=>!!/** @type {HTMLInputElement} */ (pane.querySelector('[name="'+name+'"]'))?.checked;
        if (!environmentPlan) throw Error("请重新读取环境方案。");
        note("请在本机确认。正在等待环境就绪，可重新打开工作树页查看或取消。");
        await envCall("start",{revision:environmentPlan.revision,confirmed:true,prepare:checked("envPrepare"),auto_stop:checked("envAuto")});
        if (active()) return showEnvironment();
        return;
      }
      case "refresh": return render(true);
      case "tab":tab=key;return render(true);
      case "back":if(returnView){ const fn=returnView;returnView=null;return fn(); }return render();
      case "stage":case "unstage":return execute(op,{path:key});
      case "indexDiff":case "diff":
        return show(section(key,patch(await call("diff",{path:key,staged:op==="indexDiff"}))),true);
      case "commit":
        if(!read("message")) throw Error("请填写提交说明。");
        return confirm(op,"提交",board.branch+" · "+read("message")+"\n"+board.entries.filter(f=>f.staged).map(f=>f.path).join("\n")+
          "\n将执行本机配置的提交钩子。",{message:read("message")});
      case "push":return confirm(op,"推送",board.head.slice(0,8)+" → "+board.remote+" · "+board.branch+"\n将发送此分支尚未推送的提交，并执行推送钩子。");
      case "jump":return jump(key);
      case "worktree":case "switch":case "newBranch":{
        const name=read(op==="switch"?"selectBranch":"branch");
        if(!name) throw Error("请先填写有效分支名。");
        return confirm(op==="newBranch"?"switch":op,op==="worktree"?"创建工作树":"切换分支",board.branch+" → "+name+
          (op==="worktree"?"\n会新建独立项目，不会复制原项目的手机权限。":"\n请确认没有运行中的 Agent 正在使用当前目录。"),
          {branch:name,create:op==="newBranch"});
      }
      case "checkpoint":return execute(op,{title:read("pointTitle")});
      case "dropPoint":return confirm(op,"移除检查点",board.points.find(p=>p.id===key).title+"\n仅删除此检查点，无法撤销。",{point:key});
      case "point":return selectPoint(key);
      case "compare":{
        const path=key||read("path");
        const data=await call("compare",{point,path});
        const preview=value=>value===null?hint("文件不存在"):'<pre class="gd-diff">'+esc(value)+'</pre>';
        returnView=()=>selectPoint(point);
        show(section(path,hint(data.same?"内容一致。":data.truncated?"仅显示部分内容。":"仅回退工作区，暂存区不变。")+
          (data.same?"":btn("restore","回退此文件","","primary")))+section("检查点",preview(data.before))+section("当前工作区",preview(data.current)),true);
        pane.querySelector('[data-git="restore"]')?.addEventListener("click",event=>{
          event.stopPropagation();
          if(!pending&&!locked&&active()) confirm("restore","回退",path+"\n"+(data.before===null?"检查点中此文件已删除，将移除工作区文件。":"将覆盖当前工作区文件。")+
            "操作前会创建单文件恢复点。",{point,path,version:data.version});
        });
        return;
      }
      case "composePr":return show(composePr(),true);
      case "pr":pull=(await call("pr",{number:Number(key)})).pull;return show(prDetails(pull),true);
      case "prDiff":{
        const data=await call("prDiff",{number:pull.number,sha:pull.sha});
        returnView=()=>show(prDetails(pull),true);
        return show(section("PR #"+pull.number,patch(data)),true);
      }
      case "createPr":{
        const params={title:read("title"),description:read("description"),base:read("base"),draft:/** @type {HTMLInputElement} */ (pane.querySelector('[name="draft"]')).checked};
        if(!params.title||!params.base) throw Error("请填写目标分支和标题。");
        return confirm(op,"创建 PR",board.repo+" · "+board.branch+" → "+params.base+(params.draft?"（草稿）":"")+"\n"+params.title+"\n"+params.description,params);
      }
      case "review":{
        const event=read("event"),feedback=read("feedback");
        if(!feedback&&event!=="APPROVE") throw Error("请填写审核意见。");
        return confirm(op,"提交审核",board.repo+" #"+pull.number+" · "+pull.sha.slice(0,8)+"\n"+
          ({APPROVE:"批准",REQUEST_CHANGES:"要求修改",COMMENT:"评论"})[event]+"\n"+feedback,{number:pull.number,sha:pull.sha,event,feedback});
      }
      case "issueToTask":{
        const it=issueList.find(x=>String(x.number)===String(key));
        if(!it||!opts.onDraft) return;
        const hostLabel = board.host_provider === "gitlab" ? "GitLab Issue" : board.host_provider === "gitee" ? "Gitee Issue" : "GitHub Issue";
        const prompt="请处理 "+hostLabel+" #"+it.number+"："+it.title+
          (it.labels?.length?"\n标签："+it.labels.join(", "):"")+
          (it.body?"\n\nIssue 描述：\n"+it.body.slice(0,2200):"")+
          "\n\n请先分析根因与影响范围，再制定修改和验证方案。";
        opts.onDraft(prompt);
        return;
      }
      case "issueWorktree": {
        const isNum = /^[1-9]\d{0,8}$/.test(String(key));
        return confirm(
          "taskWorktree",
          "创建 Issue 隔离工作树",
          board.repo + " · Issue #" + key + "\n将在仓库旁创建独立 Git worktree 并带入 Issue 上下文。",
          isNum ? { kind: "issue", number: Number(key) } : { kind: "issue", issue_key: String(key) }
        );
      }
      case "prWorktree":
        return confirm("taskWorktree","检出 PR 隔离工作树",board.repo+" · PR #"+key+"\n将拉取 PR 分支创建独立 Git worktree 并带入 PR 上下文。",{kind:"pr",number:Number(key)});
      case "urlWorktree":{
        const rawUrl=read("taskUrl");
        if(!rawUrl) throw Error("请粘贴 Linear / Jira / GitHub / GitLab / Gitee 工单或 PR 链接。");
        return confirm("taskWorktree","创建隔离工作树",(board.repo||board.branch)+" · "+rawUrl+"\n将自动解析任务详情、创建独立 Git worktree 并切入新会话。",{url:rawUrl});
      }
      case "ciRework":{
        const dagSessions=(opts.sessions||[]).filter(s=>s.workspace_id===workspace.id && !s.archived && s.team_phase && !["accepted","cancelled"].includes(s.team_phase));
        if(!dagSessions.length) throw Error("当前项目没有可返工的协作会话，请先在项目内创建或打开协作任务。");
        returnView=()=>show(prDetails(pull),true);
        const sessionChoices=dagSessions.map(s=>[s.session_id,s.title+" ("+s.team_phase+")"]);
        const ciItem=pull.ci[Number(key)];
        if(!ciItem) throw Error("检查项目已变化，请刷新。");
        clearAnalysis();
        ciSelection={number:pull.number,sha:pull.sha,check_name:ciItem.name,run_id:ciItem.run_id,job_id:ciItem.job_id};
        show(section("CI 失败分析与定向返工 · "+ciItem.name,
          hint("系统会脱敏日志，校验提交 SHA 与重试上限。确认后重跑受影响分支，并继续本轮协作。推送或评论 PR 仍需单独授权。")+
          options("目标协作会话","ciSession",sessionChoices)+
          (ciItem.run_id?'<div class="gd-actions">'+btn("ciFetchLog","拉取失败日志 · #"+ciItem.run_id,"","soft")+'</div>':hint("此检查没有可验证的 Actions 链接，请手动粘贴日志。"))+
          field("CI 工作目录（选填，相对仓库根目录，如 packages/checkout，根目录填 .）","ciDirectory","")+
          field("失败日志片段（会自动脱敏凭据）","ciLog","",true)+
          '<div class="gd-actions">'+btn("ciAnalyze","先分析归因",key,"primary")+'</div><div id="ci-analysis"></div>'),true);
        return;
      }
      case "ciFetchLog":{
        clearAnalysis();
        const res=await call("prCiLog",ciSelection);
        ciSelection.run_attempt=res.run_attempt;
        if(res.job_id) ciSelection.job_id=res.job_id;
        const area=/** @type {HTMLTextAreaElement | null} */ (pane.querySelector('[name="ciLog"]'));
        if(area) area.value=res.log||"";
        const ciSourceLabel = board.host_provider === "gitlab" ? "GitLab Pipeline #" : "GitHub Actions Run #";
        note("已从 "+ciSourceLabel+res.run_id+" 拉取失败日志"+(res.truncated?"（已优先保留错误信息，最多 24,000 个字符）":"")+"，请点击「先分析归因」。");
        return;
      }
      case "ciResolve":
      case "ciAnalyze":{
        const sid=read("ciSession"), rawLog=read("ciLog"), directory=read("ciDirectory").trim();
        if(!sid || !rawLog) throw Error("请选择协作会话并粘贴失败日志。");
        const path_choices=op==="ciResolve"?ciCandidates.map(({file},i)=>({file,path:read("ciPath"+i)})):undefined;
        if(path_choices && (!path_choices.length || path_choices.some(c=>!c.path)))
          throw Error("请为每个同名文件选择一条完整路径。");
        clearAnalysis();
        const request={session_id:sid,check_name:ciSelection.check_name,check_sha:pull.sha,head_sha:board.head,raw_log:rawLog,
          ...(directory && {working_directory:directory}),
          ...(path_choices && {path_choices})};
        const analysis=await opts.onCiRework("analyze",request);
        if(directory!==read("ciDirectory").trim() || sid!==read("ciSession") || rawLog!==read("ciLog")) throw Error("会话或日志已变化，请重新分析。");
        const box=pane.querySelector("#ci-analysis");
        if(!box) return;
        ciCandidates=analysis.ambiguous_files||[];
        const source={change:"实际变更",scope:"声明的写入范围",choice:"手动选定的变更文件"};
        const nodes=(analysis.responsible_nodes||[]).map(n=>item(n.title,
          (source[n.source]||"匹配文件")+" · "+n.matched_by,"")).join("");
        const node_ids=(analysis.responsible_nodes||[]).map(n=>n.id);
        if(analysis.can_rework && !ciCandidates.length && Number.isSafeInteger(analysis.revision) && node_ids.length)
          ciApproval={...request,revision:analysis.revision,node_ids};
        box.innerHTML=section(ciCandidates.length?"请确认失败文件":nodes?"责任节点和匹配依据":"暂时无法定向返工",
          nodes+
          (analysis.can_rework ? hint("将重跑："+analysis.rework_scope.map(n=>n.title).join("、"))+
            (analysis.resume_nodes?.length ? hint("将恢复中断任务："+analysis.resume_nodes.map(n=>n.title).join("、")) : "")+
            hint("保留已完成节点："+(analysis.preserved_nodes.map(n=>n.title).join("、")||"无")) : "")+
          (analysis.reason ? hint(analysis.reason) : "")+
          '<pre class="gd-diff">'+esc(analysis.sanitized_log||"")+'</pre>'+
          (ciCandidates.length ? ciCandidates.map(({file,paths},i)=>options("日志中的 "+file,"ciPath"+i,
            [["","请选择变更文件"],...paths.map(path=>[path,path])])).join("")+
            '<div class="gd-actions">'+btn("ciResolve","按所选路径重新分析",key,"primary")+'</div>' : "")+
          (ciApproval ? '<div class="gd-actions">'+btn("ciRun","确认定向返工",key,"primary")+'</div>' :
            analysis.can_rework ? hint("主机未提供会话版本或责任节点，请更新主机后重新分析。") : ""));
        return;
      }
      case "ciRun":{
        const approved=ciApproval;
        if(!approved || (approved.working_directory||"")!==read("ciDirectory").trim() || approved.session_id!==read("ciSession") || approved.raw_log!==read("ciLog"))
          throw Error("会话或日志已变化，请重新分析。");
        // Recheck origin, HEAD and failed run after the user has reviewed the attribution.
        if(ciSelection.run_attempt) await call("prCiLog",ciSelection);
        else {
          const latest=(await call("pr",{number:pull.number})).pull;
          if(latest.sha!==pull.sha || !latest.ci.some(c=>c.name===ciSelection.check_name &&
            c.run_id===ciSelection.run_id && c.job_id===ciSelection.job_id && /fail|error|timed_out|cancel/i.test(c.state||"")))
            throw Error("PR 或检查项目已变化，请刷新后重新分析。");
        }
        if(approved!==ciApproval) throw Error("会话或日志已变化，请重新分析。");
        await opts.onCiRework("rework",approved);
        clearAnalysis();
        note("已触发定向返工，请在协作会话中查看进度。");
        return;
      }
    }
  }
  pane.oninput=event=>{
    const t=/** @type {HTMLInputElement | HTMLTextAreaElement} */ (event.target);
    if(t.name==="message")commit=t.value;
    if(t.name==="ciSession" || t.name==="ciDirectory" || t.name==="ciLog") clearAnalysis();
  };
  pane.onclick=async event=>{
    const b=/** @type {HTMLElement | null} */ (/** @type {Element} */ (event.target).closest("[data-git]"));
    if(!b||locked||!active()) return;
    locked=true;pane.setAttribute("aria-busy","true");note("");
    try {await perform(b.dataset.git,b.dataset.key);}
    catch(error) {if(active()) {note(error.message,true);content.scrollTop=0;}}
    finally {locked=false;pane.removeAttribute("aria-busy");}
  };
  await render(true);
}
