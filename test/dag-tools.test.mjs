import {test} from "node:test";
import assert from "node:assert/strict";
globalThis.window={mate:{}};
const {canRevise,editable,templateOutline,timeline,versions,readBudget,inputSummary,queueReason}=await import("../web/dag-tools.js");

const draft={orchestration:"dag",phase:"awaiting_review",round:1,steps:[
 {round:1,id:"p",kind:"plan",status:"completed"},
 {round:1,id:"a",kind:"inspect",status:"completed",title:"<a>",depends_on:["p"],review_after:true,attempts:[{}]},
 {round:1,id:"b",kind:"write",status:"pending",title:"页面",depends_on:["a"],mode:"full",instruction:"old secret",model:"old model"},
]};
test("in-flight edits lock previous receipts, untouched tasks become editable at checkpoints",()=>{
  assert.equal(canRevise({...draft,phase:"implementing"}),false);
  assert.equal(editable(draft,draft.steps[1]),false);
  assert.equal(editable(draft,draft.steps[2]),true);
  assert.equal(editable(draft,{...draft.steps[2],attempts:[{}]}),false);
});
test("queue labels explain serial fallback separately from capacity, gates and waiting on a parent",()=>{
  const task=draft.steps[2];
  const running={...task,status:"running",id:"other",serialFallback:true,serialReason:"隔离失败"};
  const t={...draft,phase:"implementing",steps:[...draft.steps,running]};
  assert.match(queueReason(t,task),/隔离失败.*串行/);
  assert.equal(queueReason(t,{...task,depends_on:["other"]}),"");
  assert.equal(queueReason({...t,reviewId:"a"},task),"");
  running.serialFallback=false;running.isolated=true;
  assert.match(queueReason(t,task),/等待这批任务合并/);
  assert.match(queueReason({...t,parallelism:1},task),/上限为 1/);
});
test("reuse only accepted graph structure in the current workspace",()=>{
  const session={workspace_id:"a",team:{...draft,phase:"accepted"}};
  const outline=templateOutline(session,"a");
  assert.match(outline,/依赖 1/);
  assert.match(outline,/人工审核/);
  assert.doesNotMatch(outline,/full|old secret|old model/);
  assert.throws(()=>templateOutline(session,"b"));
  assert.throws(()=>templateOutline({...session,team:draft},"a"));
});
test("running timelines remain stable during polling, showing overlapping spans",()=>{
  const start=Date.parse("2026-01-01T12:00:00Z");
  const t={round:1,steps:[0,1,2].map(i=>({round:1,title:"<script>",id:"t"+i,
    attempts:[{started_at:new Date(start+i*1000).toISOString(),status:i===2?"running":"completed",duration_ms:i===2?undefined:3000}]}))};
  const html=timeline(t);
  assert.match(html,/left:25%;width:75%/);
  assert.match(html,/left:50%;width:50%/);
  assert.match(html,/执行中/);
  assert.doesNotMatch(html,/<script>/);
});
test("inputs and versions escape task labels and flag shortened upstream evidence",()=>{
  const t={...draft,goal:"<script>",versions:[{version:1,round:1,nodes:draft.steps,at:Date.now()}]};
  const html=inputSummary(t,{id:"t",attempts:[{attempt:1,inputs:{
    upstream:["a"],approved:["a"],shortened:["a"],contextChars:12,criteria:2,amendments:1}}]});
  assert.match(html,/&lt;a&gt;（节选）（已审核）/);
  assert.doesNotMatch(html+versions(t),/<script>|<a>/);
});
test("budget inputs allow unbounded entries and reject invalid numbers",()=>{
  const read=(value,badInput=false)=>readBudget({querySelector:q=>q.includes("seconds")?{value,validity:{valid:true,badInput}}:null});
  assert.deepEqual(read(""),{});
  assert.deepEqual(read("20"),{seconds:20});
  for(const v of ["0","1.1","2147484"])assert.throws(()=>read(v));
  assert.throws(()=>read("",true));
});
