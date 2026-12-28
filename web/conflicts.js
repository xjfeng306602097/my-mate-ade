// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
// Conflict receipts are only available after node.changes has authorized
// project reads. Fetch the current file separately to obtain its live version.
export function conflictSpan(base,text) {
  const left=(base??"").split("\n"), right=(text??"").split("\n");
  let head=0, tail=0;
  while(head<Math.min(left.length,right.length) && left[head]===right[head]) head++;
  while(tail<Math.min(left.length,right.length)-head && left.at(-tail-1)===right.at(-tail-1)) tail++;
  return {head,tail,removed:left.length-head-tail,added:right.length-head-tail};
}

export function saveResolution(rpc,workspace,path,file,content,conflict) {
  if(!file?.editable || file.path!==path || !file.version || file.encoding!=="utf8")
    throw Error("当前版本不可编辑，请重新读取文件。");
  if(!conflict?.id || !conflict.node_id || !Number.isSafeInteger(conflict.revision))
    throw Error("任务版本不可用，请重新打开节点。");
  return rpc("project.save",{workspace_id:workspace,path,version:file.version,content,conflict});
}

function versionPane(label,text,base,el) {
  const panel=el("section");
  panel.append(el("strong","",label));
  if(text===null) {
    panel.append(el("small","","无此文件"));
    return panel;
  }
  const view=el("pre");
  if(base===undefined || text===base) view.textContent=text || "（空文件）";
  else {
    const {head,tail,added,removed}=conflictSpan(base,text);
    const lines=text.split("\n");
    const middle=lines.slice(head,lines.length-tail).join("\n");
    panel.append(el("small","","变化区段从第 "+(head+1)+" 行开始 · "+removed+" 行 → "+added+" 行"));
    view.append(head?lines.slice(0,head).join("\n")+"\n":"",
      el("mark","",middle || (added?"（空行）":"（已删除）")),
      tail?"\n"+lines.slice(-tail).join("\n"):"");
  }
  panel.append(view);
  return panel;
}

export function mountConflicts({ui,changes,workspace,rpc,copy,el,control,readOnly,conflict}) {
  const {body}=ui;
  body.append(el("p","desk-hint","本批改动尚未写入项目。可保留当前文件，或核对候选后手动合并。保存不会通过审核或启动其他任务。"));
  for(const [index,item] of (changes.conflicts??[]).entries()) {
    const {path,base,candidate,peers}=item;
    const box=el("details","delivery-patch");
    box.append(el("summary","",path+" · "+(item.local?"本地已有改动":"多节点冲突")));
    const text=el("small","","正在读取当前项目版本…");
    text.setAttribute("role","status");
    const grid=el("div","conflict-grid");
    const current=el("section");
    grid.append(versionPane("执行前",base,undefined,el),current,versionPane("当前节点候选",candidate,base,el));
    box.append(grid);
    for(const peer of peers) {
      const panel=el("details","conflict-peer");
      panel.append(el("summary","","对照其他候选 · "+(peer.title || "节点 "+(peer.index+1))),
        versionPane("其他节点候选",peer.candidate,base,el));
      box.append(panel);
    }
    const actions=el("div","node-delivery");
    if(candidate!==null) actions.append(control("复制候选",async()=>{
      try {await copy(candidate);text.textContent="已复制当前节点候选。";}
      catch(error) {text.textContent=error.message;}
    }));
    const editor=el("div","conflict-editor");
    const load=async()=>{
      try {
        const file=await rpc("project.read",{workspace_id:workspace,path});
        if(!box.isConnected) return;
        if(file.encoding!=="utf8" || typeof file.content!=="string") throw Error("当前文件已无法按文本读取。");
        current.replaceChildren(versionPane("项目当前",file.content,base,el));
        text.textContent=file.content===base?"当前文件与执行前一致。":"当前文件与执行前不同，请保留需要的本地修改。";
        if(!file.editable || readOnly || candidate===null || file.content===candidate) return;
        const edit=control("手动合并",()=>{
          const area=el("textarea","field");
          area.setAttribute("aria-label","手动合并 "+path);
          area.rows=9;area.value=file.content;
          const controls=el("div","node-delivery");
          const use=control("用候选填入草稿",()=>{area.value=candidate;reset();});
          const cancel=control("保留当前版本",()=>{editor.replaceChildren();edit.disabled=false;});
          let confirmed;
          function reset() {
            confirmed=undefined;
            save.textContent="检查并保存";
            save.disabled=area.value===file.content.replace(/\r\n?/g,"\n");
          }
          const save=control("",async()=>{
            if(ui.busy) return;
            if(confirmed!==area.value){
              confirmed=area.value;
              text.textContent="将用下方全文替换「"+path+"」。确认已保留所需的本地修改后再保存。";
              save.textContent="确认保存到项目";
              return;
            }
            ui.busy=true;
            area.disabled=save.disabled=use.disabled=cancel.disabled=true;
            try {
              const updated=await saveResolution(rpc,workspace,path,file,confirmed,conflict);
              current.replaceChildren(versionPane("项目当前",updated.content,base,el));
              text.textContent="已保存这一份文件。请核对其余冲突后再决定是否重试。";
              editor.replaceChildren();
            } catch(error) {
              text.textContent=error.message+" 可复制草稿，重新打开节点变更后再合并。";
              area.disabled=cancel.disabled=false;
              area.readOnly=true;
            } finally {ui.busy=false;}
          },"primary");
          area.oninput=reset;
          controls.append(use,cancel,save);
          editor.replaceChildren(area,controls);
          edit.disabled=true;
          reset();
          area.focus();
        });
        actions.append(edit);
      } catch(error) {
        current.textContent="项目当前 · 未读取";
        text.textContent=error.message+" 新增、删除或不可访问的文件请在项目中手动核对。";
      }
    };
    box.append(actions,text,editor);
    body.append(box);
    let loaded=false;
    box.ontoggle=()=>{if(box.open && !loaded){loaded=true;void load();}};
    box.open=index===0;
  }
}
