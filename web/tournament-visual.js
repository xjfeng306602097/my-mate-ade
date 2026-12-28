// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { esc } from "./views.js";
import { candidateEvidence } from "./dag-tools.js";

export function reviewChecks(team,verdict) {
  if (!verdict?.checks?.length) return "";
  const names = new Map([["goal","用户原始需求"],...(team.criteria || []).map((c,i)=>["c"+(i+1),c.title])]);
  const state={passed:"满足",failed:"未满足",unverified:"待核实"};
  return '<details class="tm-review-checks"><summary>逐项评审 · '+
    verdict.checks.filter(c=>c.status==="passed").length+" / "+verdict.checks.length+" 满足</summary>"+
    verdict.checks.map(c=>'<p><strong>'+esc(c.title || names.get(c.id) || c.id)+" · "+esc(state[c.status] || "待核实")+
      '</strong><br>'+esc(c.evidence)+'</p>').join("")+'</details>';
}

export function visualAdvice(rows) {
  const batch=rows[0]?.step?.candidateTest;
  if (!batch?.batch || !batch.runner || rows.some(({step})=>step.candidateTest?.batch!==batch.batch ||
      step.candidateTest?.runner!==batch.runner || !["passed","failed"].includes(step.candidateTest?.status)))
    return "项目测试缺失或批次不同。请先核对各自的测试和页面。";
  if (rows.some(({step})=>step.patchGroup && rows.some(r=>r.step.patchGroup===step.patchGroup &&
      r.step.candidateTest.status!==step.candidateTest.status)))
    return "相同补丁的测试结果不一致，请先复测。";
  const passed=rows.filter(({report,step,verdict})=>report.frames.length===3 && report.frames.every(f=>f.result==="clear") &&
    step.candidateTest.status==="passed" && step.changes?.count>0 && !verdict?.checks?.some(row=>row.status==="failed"));
  if (!passed.length) return "没有方案同时满足本批测试和三种尺寸的页面检查，建议先处理标记的问题。";
  if (passed.length===1) return "优先复核「"+passed[0].step.title+"」。本次所选方案中仅它通过同批测试且三种尺寸均未发现页面问题。";
  if (passed.some(row=>!Number.isInteger(row.verdict?.score))) return "多份方案通过。可继续对照文件改动和实际需求，暂不按匿名评审排序。";
  const ordered=[...passed].sort((a,b)=>b.verdict.score-a.verdict.score);
  if (ordered[0].verdict.score===ordered[1].verdict.score) return "多份通过方案的最高匿名评分相同，请逐项复核后选择。";
  return "优先复核「"+ordered[0].step.title+"」。它在同时通过项目测试和页面检查的方案中匿名评分最高。";
}

export function visualMarkup(team,work,result,index=0) {
  const rows=result.reports.map(report=>{
    const step=work.find(s=>s.id===report.node_id);
    if (!step || !step.snapshotDigest || step.snapshotDigest!==report.snapshot_digest) throw Error("方案已变更，请重新验收。");
    return {report,step,verdict:team.blindVerdict?.scores?.find(score=>score.node===step.id)};
  });
  const labels={clear:"未发现问题",partial:"检查不完整",issues:"需复核"};
  const tabs=result.reports[0].frames.map((v,i)=>'<button type="button" class="soft" data-visual-size="'+i+
    '" aria-pressed="'+(i===index)+'">'+v.width+" × "+v.height+"</button>").join("");
  const cards=rows.map(({step,report,verdict})=>{
    const frame=report.frames[index];
    if (!frame || !/^[a-z0-9+/]+=*$/i.test(frame.jpeg)) throw Error("截图不可用。");
    const totals=report.frames.filter(f=>f.result==="clear").length;
    const details=["横向溢出 "+frame.overflow+" px","可见控件 "+frame.controls,"裁剪 "+frame.clipped,"中心被遮挡 "+frame.obscured,
      "控制台错误 "+frame.console_errors,"资源错误 "+frame.http_errors,"已拦截 "+frame.blocked,
      ...(frame.empty?["疑似空白"]:[]),...(frame.truncated?["仅检查前 400 个控件"]:[])];
    return '<section class="tm-visual-card"><h4>'+esc(step.title)+" · "+esc(step.provider)+'</h4><p data-result="'+esc(frame.result)+'">'+
      esc(labels[frame.result] || "待核对")+" · "+totals+"/3 个尺寸未发现问题</p>"+
      '<details><summary>查看大图</summary><img alt="'+esc(step.title)+' 的页面截图" src="data:image/jpeg;base64,'+frame.jpeg+'"></details>'+
      '<img alt="'+esc(step.title)+' 的页面缩略图" src="data:image/jpeg;base64,'+frame.jpeg+'">'+
      '<p>'+esc(details.join(" · "))+'</p>'+candidateEvidence(step)+
      (verdict?'<p>匿名评审 '+Number(verdict.score)+'/100 · '+esc(verdict.reason)+'</p>'+reviewChecks(team,verdict):"")+
      (report.shared_with?'<small>静态文件内容相同，共用本次截图。</small>':"")+'</section>';
  }).join("");
  return '<p class="tm-note">'+esc(visualAdvice(rows))+'</p><div class="tm-actions">'+tabs+'</div>'+
    '<div class="tm-visual-grid">'+cards+'</div><p class="tm-note">'+esc(result.entry)+" · "+esc(new Date(result.at).toLocaleString())+
    ' · 仅检查当前首屏，无法证明全部交互可用。截图仅本次查看，不会自动采纳。</p>';
}

export function visualControls(work,pair) {
  const choices=work.filter(s=>s.status==="completed" && s.snapshotDigest && !pair.includes(s));
  return '<section class="tm-visual"><h4>候选页面验收</h4><div class="tm-visual-select">'+
    '<label class="tm-input">静态入口<input data-visual-entry value="index.html" autocomplete="off" maxlength="240"></label>'+
    (choices.length?'<label class="tm-input">加入第三份方案<select data-visual-third>'+
      choices.map(s=>'<option value="'+esc(s.id)+'">'+esc(s.title)+'</option>').join("")+
      '<option value="">只对比左右两份</option></select></label>':"")+
    '<button type="button" class="soft" data-visual-check>检查三种尺寸</button></div>'+
    '<p class="tm-note">仅运行完整快照中的静态页面。外网、表单和弹窗已禁用，需要桌面确认。</p>'+
    '<div data-visual-result aria-live="polite"></div></section>';
}

export function wireVisual(deps,opened,team,work,pair) {
  const panel=deps.dialog.querySelector(".tm-visual");
  if (!panel) return;
  const button=panel.querySelector("[data-visual-check]");
  const resultEl=panel.querySelector("[data-visual-result]");
  const current=()=>{
    const state=deps.get();
    return state.id===opened.id && state.workspace===opened.workspace && state.revision===opened.revision && state.visual;
  };
  button.onclick=async()=>{
    if (!current()) return deps.notify("会话已变化，请重新打开对比。");
    const entry=panel.querySelector("[data-visual-entry]").value.trim() || "index.html";
    const third=panel.querySelector("[data-visual-third]")?.value;
    const ids=pair.map(s=>s.id);
    if (third) ids.push(third);
    for(const el of panel.querySelectorAll("input,select,button")) el.disabled=true;
    resultEl.textContent="等待桌面确认，正在分尺寸生成隔离截图…";
    try {
      const data=await deps.rpc("tournament.visual",{id:opened.id,revision:opened.revision,node_ids:ids,entry});
      const display=index=>{
        if (!panel.isConnected || !deps.dialog.open) return;
        if (!current()) { resultEl.textContent="会话已变化，已丢弃本次结果。"; return; }
        resultEl.innerHTML=visualMarkup(team,work,data,index);
        for(const tab of resultEl.querySelectorAll("[data-visual-size]")) tab.onclick=()=>display(Number(tab.dataset.visualSize));
      };
      display(0);
    } catch (err) {
      resultEl.textContent=err.message || "未取得页面验收结果。";
    } finally {
      for(const el of panel.querySelectorAll("input,select,button")) el.disabled=false;
    }
  };
}

export async function adoptWithRetest(ctx,payload,retest,{command,get,notify}) {
  const accepted=await command(payload);
  if (!accepted || !retest || payload.action!=="select_winner") return accepted;
  const updated=get();
  if (ctx.id!==updated.id || updated.workspace!==ctx.workspace || updated.revision!==ctx.revision+1 ||
      updated.team?.tournamentWinner!==payload.node_id || !updated.team.tournamentReceipt || !updated.online) {
    notify("已采纳。当前会话或版本已变化，请在原任务中重新验证。");
    return true;
  }
  try {
    const result=await command({action:"verify_winner"});
    if (!result) notify("已采纳，暂未启动复测。请在原任务中重新验证。");
    else if (get().id===ctx.id && get().team?.winnerTest?.status==="failed")
      notify("采纳后复测未通过。请核对测试输出，必要时预览并撤销采纳。");
    else if (get().id===ctx.id && get().team?.winnerTest?.status!=="passed")
      notify("已写入项目，验收尚不完整。请查看原始测试及当前测试记录。");
  } catch (error) {
    notify("已采纳，复测结果待核对。"+(error.message || "请稍后在原任务查看。"));
  }
  return true;
}
