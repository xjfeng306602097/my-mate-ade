// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { mountConflicts } from "./conflicts.js";
let active;
export function nodeDelivery(node){
  const point=node.attempts?.at(-1)?.checkpoint;
  const stage=({started:"开始执行",active:"执行中",merging:"待合并",completed:"已完成",failed:"执行失败",interrupted:"已中断",cancelled:"已取消"})[point?.stage];
  const reason=({timeout:"长时间无进度",pause:"已暂停",restart:"主机重启",shutdown:"主机关闭",conflict:"合并冲突",cancel:"用户取消",error:"执行出错"})[point?.reason];
  const stamp=point&&new Date(point.at);
  const info=stage?'<small>检查点 · '+[stage,reason,stamp&&!isNaN(stamp.getTime())&&stamp.toLocaleTimeString()].filter(Boolean).join(" · ")+'</small>':"";
  const changes=node.changes;
  const key=String(node.id).replaceAll("&","&amp;").replaceAll('"',"&quot;").replaceAll("<","&lt;");
  const link=changes?'<button type="button" class="soft" data-do="node-changes" data-node="'+key+'">节点变更 · '+
    Number(changes.count||0)+' 文件　+'+Number(changes.added||0)+' −'+Number(changes.removed||0)+'</button>':"";
  const warning=node.serialFallback?"<small>已转串行 · "+String(node.serialReason||"无法创建独立工作区，当前节点在原项目执行。").replaceAll("&","&amp;").replaceAll("<","&lt;")+"</small>":
    node.excludedFolders?"<small>已隔离 · 跳过 "+Number(node.excludedFolders)+" 个浏览器资料或依赖目录</small>":"";
  const review=changes?'<button type="button" class="soft" data-do="versions">产物与版本</button>':"";
  const delivery=changes?.unmerged?link.replace("节点变更",changes.conflicts?"查看冲突":"查看未合并变更"):link;
  return info||link||warning?'<div class="node-delivery">'+info+delivery+review+warning+'</div>':"";
}
const el=(tag,cls="",text="")=>{
  const element=document.createElement(tag);
  if(cls) element.className=cls;
  element.textContent=text;
  return element;
};
function control(text,click,cls="soft") {
  const b=el("button",cls,text);
  b.type="button";
  b.onclick=click;
  return b;
}
export function deliveryBack(force=false) {
  if(!active) return false;
  if(force||!active.busy) active.dialog.close();
  return true;
}
function panel(title,subtitle){
  deliveryBack(true);
  const dialog=el("dialog","delivery-modal");
  dialog.setAttribute("aria-label",title);
  const ui=active={dialog,busy:false};
  const header=el("header");
  const group=el("div");
  group.append(el("h2","",title),el("small","",subtitle));
  const close=control("×",()=>deliveryBack(),"square");
  close.setAttribute("aria-label","关闭");
  header.append(group,close);
  const body=el("div","delivery-body");
  const status=el("p","delivery-info","正在读取…");
  status.setAttribute("role","status");
  const footer=el("footer");
  dialog.append(header,status,body,footer);
  dialog.onclose=()=>{if(active===ui) active=undefined;dialog.remove();};
  dialog.oncancel=e=>{if(ui.busy)e.preventDefault();};
  document.body.append(dialog);
  dialog.showModal();
  return Object.assign(ui,{body,footer,status});
}
function projectLink(label,tab,workspace){
  const b=control(label,()=>deliveryBack());
  Object.assign(b.dataset,{do:"desk",tab,workspace});
  return b;
}
function reviewOverview(detail){
  const box=el("section","delivery-overview");
  const nodes=(detail.team?.steps??detail.nodes??[]).filter(node=>node.changes);
  if(nodes.length){
    const area=el("details","delivery-file");
    area.append(el("summary","",(detail.team?"本次协作":"本次工作流")+" · "+nodes.length+" 个节点的变更"));
    for(const node of nodes){
      const button=control("",null,"delivery-version");
      Object.assign(button.dataset,{do:"node-changes",node:node.id});
      const {count,added,removed}=node.changes;
      button.append(el("span","",node.title||node.name),el("span","",count+" 文件　+"+added+" −"+removed));
      area.append(button);
    }
    box.append(area);
  }
  const tools=el("div","node-delivery");
  tools.append(projectLink("整个项目变更","git",detail.workspace_id),projectLink("运行预览","live",detail.workspace_id),
    projectLink("权限中心","devices",detail.workspace_id));
  box.append(tools);
  return box;
}
export async function showArtifacts({id,title,rpc,openPreview,detail}){
  const ui=panel("产物与版本",title);
  const {body,footer,status}=ui;
  const overview=detail?.workspace_id?reviewOverview(detail):null;
  if(overview) body.append(overview);
  const load=async(refresh)=>{
    save.disabled=true;
    status.textContent="正在读取项目引用…";
    try {
      const {items}=await rpc("artifact.list",{id,refresh});
      if(ui!==active) return;
      body.replaceChildren(...(overview?[overview]:[]));
      const groups=new Map();
      for(const file of items){
        const list=groups.get(file.path)??[];
        list.push(file);
        groups.set(file.path,list);
      }
      status.textContent=groups.size?groups.size+" 个文件 · "+items.length+" 份快照，按保存时间排列。":
        "尚无快照。完成回复后会收录明确引用的项目文件。";
      for(const [path,versions] of groups){
        const section=el("section","delivery-file");
        const first=versions[0];
        section.append(el("strong","",first.name),el("small","",path));
        const more=el("details");
        more.append(el("summary","", "早期版本 · "+(versions.length-1)));
        for(const [idx,file] of versions.entries()){
          const button=control("",()=>openPreview(file.name,()=>rpc("artifact.preview",{id,version:file.version})),"delivery-version");
          const meta=el("span");
          meta.append(el("span","",file.title),el("small","",new Date(file.saved).toLocaleString()+" · "+Math.ceil(file.size/1024)+" KB · "+file.digest));
          button.append(meta,el("span","",idx?"预览":"查看最新"));
          (idx?more:section).append(button);
        }
        if(versions.length>1) section.append(more);
        body.append(section);
      }
    } catch(error) {status.textContent=error.message;}
    finally {save.disabled=false;}
  };
  const save=control("保存当前版本",()=>load(true));
  footer.append(el("small","","只收录引用的项目文件。首次补录按当时磁盘内容保存。"),save);
  await load(false);
}

// A line in a deletion belongs to the old blob. Keep both counters across
// context lines and reset them at each hunk; never annotate a diff header.
export function patchLines(diff){
  let left,right;
  return diff.split("\n").map(text=>{
    const hunk=/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if(hunk){left=+hunk[1];right=+hunk[2];}
    if(left==null||!/^[-+ ]/.test(text)) return {text,kind:"meta"};
    const del=text[0]==="-", add=text[0]==="+";
    const row={text,kind:del?"del":add?"add":"same",number:del?left:right,side:del?"原文件":"新文件"};
    if(!del) right++;
    if(!add) left++;
    return row;
  });
}
export function correction(detail,node){
  if(detail.archived||node.status!=="completed") return "";
  if(!detail.session_id) return detail.actions.includes("followup")?"followup":"";
  const t=detail.team;
  if(!t||node.round!==t.round) return "";
  if(t.phase==="awaiting_review"&&t.reviewId===node.id) return "return_step";
  return ["ready","needs_fix"].includes(t.phase)?"followup":"";
}
export function reviewMessage(notes,extra=""){
  return ["请处理以下代码批注，核对当前文件后再修改。",...notes.map(n=>n.path+"（"+n.side+" 第 "+n.number+" 行） "+n.note), extra.trim()].filter(Boolean).join("\n");
}
export async function showChanges({id,detail,node,rpc,send,copy}){
  const ui=panel("节点变更",node.title||node.name);
  const {body,footer,status}=ui;
  try {
    const conflict={id,node_id:node.id,revision:detail.revision};
    const {changes}=await rpc("node.changes",conflict);
    if(active!==ui) return;
    const {entries,branch,baseline,source}=changes;
    const origin=({worktree:"独立工作树",workspace:"原目录",copy:"独立副本"})[source]||"节点快照";
    status.textContent=[origin,branch,baseline?.slice(0,9),entries.length+" 个文件",changes.truncated?"部分差异已截断":""].filter(Boolean).join(" · ");
    if(changes.unmerged) mountConflicts({ui,changes,workspace:detail.workspace_id,rpc,copy,el,control,conflict,
      readOnly:!!detail.archived || detail.status!=="failed"});
    if(!entries.length) {body.append(el("p","desk-hint","本次执行没有记录到可展示的文件变更。"));return;}
    const comments=new Map();
    const operation=correction(detail,node);
    const note=el("textarea","field");
    note.rows=2;note.maxLength=2000;note.placeholder="补充修改要求（可选）";
    note.setAttribute("aria-label","补充修改要求");
    const label=el("small");
    const sendButton=control("",async()=>{
      if(ui.busy) return;
      const prompt=reviewMessage([...comments.values()],note.value);
      if(prompt.length>4000){label.textContent="批注超过 4000 字，请缩短。";return;}
      ui.busy=sendButton.disabled=true;
      try{
        if(!operation){await copy(prompt);label.textContent="已复制，可粘贴到会话中。";}
        else if(await send(operation,prompt)) ui.dialog.close();
      } catch(error){label.textContent=error.message;}
      finally {ui.busy=sendButton.disabled=false;}
    },"primary");
    const sync=()=>{
      label.textContent=operation?(operation==="return_step"?"将退回当前节点，完成后再次交你审核。":"将重跑此节点及受影响的下游。"):"当前阶段只读，可复制批注。";
      sendButton.textContent=(operation?"发送并返工":"复制批注")+(comments.size?" · "+comments.size:"");
      sendButton.disabled=ui.busy||(!comments.size&&!note.value.trim());
    };
    note.oninput=sync;
    const bottom=el("div","delivery-submit");
    bottom.append(label,sendButton);
    footer.classList.add("with-notes");
    footer.append(note,bottom);
    sync();
    for(const [i,file] of entries.entries()){
      const box=el("details","delivery-patch");
      box.open=i===0&&!changes.conflicts?.length;
      box.append(el("summary","",file.status+"　"+file.path+"　+"+file.added+" −"+file.removed));
      const lines=el("div","delivery-lines");
      if(file.binary||!file.diff) lines.append(el("p","desk-hint",file.binary?"二进制文件":"没有文本差异"));
      else for(const row of patchLines(file.diff)){
        if(!row.number){lines.append(el("div","patch-meta",row.text));continue;}
        let editor;
        const button=control("",()=>{
          if(editor){editor.remove();editor=null;button.setAttribute("aria-expanded","false");return;}
          editor=el("div","delivery-comment");
          const text=el("textarea","field");
          text.placeholder="给执行此节点的 Agent 留下意见…";
          text.maxLength=1000;text.rows=2;text.value=comments.get(button)?.note||"";
          text.setAttribute("aria-label",file.path+" 第 "+row.number+" 行批注");
          text.oninput=()=>{
            if(text.value.trim())comments.set(button,{path:file.path,side:row.side,number:row.number,note:text.value.trim()});
            else comments.delete(button);
            button.classList.toggle("annotated",comments.has(button));sync();
          };
          editor.append(text);
          button.after(editor);
          button.setAttribute("aria-expanded","true");
          text.focus();
        },"patch-line "+row.kind);
        button.setAttribute("aria-expanded","false");
        button.title="添加行批注";
        button.append(el("span","",String(row.number)),el("code","",row.text||" "),el("span","","＋"));
        lines.append(button);
      }
      if(file.truncated) lines.append(el("small","","此文件的部分内容已截断"));
      box.append(lines);body.append(box);
    }
  }catch(error){
    status.textContent=error.message;
    if(detail.workspace_id) body.append(projectLink("查看项目权限","devices",detail.workspace_id));
  }
}
