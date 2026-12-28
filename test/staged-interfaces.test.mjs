import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { taskClient, taskOrigin } from "../dist/task-client.js";
import { waitExit } from "../dist/task-cli.js";
import { composerViewport } from "../web/mobile-continuity.js";
import { decisionReceipts } from "../web/send-receipts.js";

globalThis.window = {mate:{},innerWidth:1440};
const {taskInventoryMarkup,taskChangeScope,readTaskInventory} = await import("../web/workbench.js");
const {start,providerLabel,turnProgress,recoveryCard,message,syncFirstRewind} = await import("../web/views.js");

const id="ade_"+"4".repeat(64);
test("CLI wait distinguishes active queues, paused approvals, cancelled teams and failed turns",()=>{
  assert.equal(waitExit({status:"idle"}),0);
  assert.equal(waitExit({status:"idle",queued:1}),undefined);
  assert.equal(waitExit({status:"idle",queued:1,queue_paused:true}),3);
  assert.equal(waitExit({status:"running"}),undefined);
  assert.equal(waitExit({status:"reviewing"}),undefined);
  assert.equal(waitExit({status:"running"},1),3);
  assert.equal(waitExit({status:"interrupted",team_phase:"paused"}),3);
  assert.equal(waitExit({status:"idle",team_phase:"awaiting_review"}),3);
  assert.equal(waitExit({status:"idle",team_phase:"cancelled"}),2);
  assert.equal(waitExit({status:"interrupted"}),2);
  assert.equal(waitExit({status:"failed"}),2);
});
function db() {
  const map=new Map();
  return {
    get length(){return map.size;},
    key:i=>Array.from(map.keys())[i],getItem:k=>map.get(k),setItem:(k,v)=>map.set(k,v),removeItem:k=>map.delete(k),
  };
}

test("viewport calculation only compensates an overlaid, unzoomed keyboard and restores on blur",()=>{
  const view = {scale:1,height:450,offsetTop:0};
  assert.deepEqual(composerViewport(792,view,true,true),{height:450,overlay:true,short:true,top:0});
  assert.deepEqual(composerViewport(450,view,true,true),{height:450,overlay:false,short:true,top:0});
  assert.deepEqual(composerViewport(320,null,true,true),{height:320,overlay:false,short:true,top:0});
  assert.deepEqual(composerViewport(620,{...view,height:320.4,offsetTop:17.8},true,true),{height:320,overlay:true,short:true,top:18});
  assert.equal(composerViewport(792,{...view,scale:1.4},true,true),undefined);
  assert.equal(composerViewport(792,{...view,height:0},true,true),undefined);
  assert.equal(composerViewport(792,view,true,false),undefined);
  assert.equal(composerViewport(792,view,false,true),undefined);
  assert.equal(composerViewport(792,{...view,height:765},true,true).overlay,false);
});

test("task options require advertised support, stay outside the toolbar, escape branch labels, and are absent in DAG mode",()=>{
  const state={page:"new",mode:"single",agents:[{id:"codex",available:true}],workspaces:[{id:"ws",name:"Demo"}],
    workspaceId:"ws",project:"Demo",agent:"codex",draft:"帮我",models:{},rows:[],quickMode:true};
  assert.doesNotMatch(start(state),/data-do="task-options"/);
  state.branchTask=true;
  const html=start(state);
  assert.match(html,/独立分支与任务选项/);
  assert.ok(html.indexOf('data-do="task-options"')>html.indexOf('class="quick-start"'));
  assert.ok(html.indexOf('data-do="send"')<html.indexOf('data-do="task-options"'));
  state.taskOptions={branch:{name:'<bad>'},head:'abcdef01',temporary:true};
  assert.doesNotMatch(start(state),/<bad>/);
  assert.match(start(state),/临时配置/);
  assert.doesNotMatch(start({...state,mode:"team"}),/data-do="task-options"/);
  assert.equal(providerLabel({extension:true,available:false,reason:"鉴权被拒绝"}),"鉴权被拒绝");
});

test("recovery and progress controls distinguish queueing, retry, retained thread and partial output, never offer offline execution",()=>{
  const detail={session_id:id,status:"running",events:[{lifecycle:{slot_wait:true}}],actions:["send"]};
  assert.match(turnProgress({detail}).phase,/名额/);
  detail.events[0].lifecycle={retry_wait:true};
  assert.match(turnProgress({detail}).phase,/重试一次/);
  detail.status="failed";
  detail.recovery={diagnostic:{category:"resource",next_action:"check <omitted>"},auto_retries:1,thread_retained:true,
    tool_count:2,partial_reply:true,had_attachments:true};
  const card=recoveryCard(detail,true);
  assert.match(card,/资源不足/);
  assert.match(card,/原生会话已保留/);
  assert.match(card,/2 次工具调用/);
  assert.match(card,/部分回复已保留/);
  assert.match(card,/不会重发附件/);
  assert.match(card,/data-do="recover-chat" disabled/);
  assert.doesNotMatch(card,/<omitted>/);
  assert.equal(recoveryCard({...detail,archived:true}),"");
  assert.equal(recoveryCard({...detail,status:"idle"}),"");
});

test("workbench task file view stays bound to the session and labels manual edits and Git-only line diffs",()=>{
  const detail={session_id:id,workspace_id:"w",revision:8,status:"idle",initial_rewind:true};
  const state={sessionChanges:true,detail};
  assert.deepEqual(taskChangeScope(state,"w"),{id,revision:8,workspace_id:"w"});
  for (const override of [{team:{}},{archived:true},{initial_rewind:false},{status:"running"}])
    assert.equal(taskChangeScope({...state,detail:{...detail,...override}},"w"),null);
  assert.equal(taskChangeScope(state,"other"),null);
  assert.equal(taskChangeScope({...state,offline:true},"w"),null);
  const html=taskInventoryMarkup({entries:[
    {path:'img/<unsafe>.png',status:"added_since",external:true},
    {path:"gone.txt",status:"deleted_since"},
  ],total:2,external_count:1},{entries:[{path:"gone.txt"}]});
  assert.doesNotMatch(html,/<unsafe>|data-wb-view="gone.txt"/);
  assert.match(html,/快照后有改动/);
  assert.match(html,/data-path="gone.txt"/);
  assert.match(html,/首轮回退预览/);
});

test("first-turn controls survive incremental completion without replacing the original message or duplicating controls",()=>{
  const first={kind:"user",sequence:1,text:"start",created_at:new Date().toISOString()};
  const second={...first,sequence:4,text:"next"};
  const t={session_id:id,events:[first,second],status:"running",initial_rewind:true};
  const calls=[];
  const header={querySelector:key=>key.includes("copy-message") ? {
    insertAdjacentHTML:(where,markup)=>calls.push({where,markup}),
  } : calls[0]};
  const messages={querySelector:key=>{assert.match(key,/\.user\[data-seq="1"\] > header/);return header;}};
  assert.doesNotMatch(message(t,first),/回到首轮执行前/);
  syncFirstRewind(t,messages);
  assert.equal(calls.length,0);
  t.status="idle";
  for(const hidden of [{team:{}},{archived:true},{event_offset:3},{initial_rewind:false},{events:[]}])
    syncFirstRewind({...t,...hidden},messages);
  assert.equal(calls.length,0);
  syncFirstRewind(t,messages);
  syncFirstRewind(t,messages);
  assert.equal(calls.length,1);
  assert.equal(calls[0].where,"beforebegin");
  assert.match(calls[0].markup,/data-do="rewind-session".*data-seq="0"/);
  assert.ok(message(t,first).includes(calls[0].markup));
  assert.doesNotMatch(message(t,second),/回到首轮执行前/);
});

test("compact project desk binds first-turn comparison to the same workspace, session and revision even without Git", async()=>{
  const scope={id,workspace_id:"w",revision:8};
  const snapshot={session_id:id,workspace_id:"w",revision:8,total:2,
    entries:[{path:'a"<tag>.txt',status:"added_since"},{path:"old.txt",status:"deleted_since"}]};
  const run=(record,git)=>readTaskInventory(scope,async(method,body)=>{
    if(method==="session.changes"){assert.deepEqual(body,scope);return record;}
    assert.equal(method,"project.changes");
    assert.deepEqual(body,{workspace_id:"w",scope:"all"});
    if(!git)throw Error("not a Git repository");
    return git;
  });
  for(const stale of [{session_id:"other"},{workspace_id:"other"},{revision:9}])
    await assert.rejects(run({...snapshot,...stale}),/会话或项目已变化/);
  const {inventory,git}=await run(snapshot);
  assert.equal(git,null);
  const compact=taskInventoryMarkup(inventory,git,true);
  assert.match(compact,/data-act="task-rewind"/);
  assert.match(compact,/data-act="task-changes"/);
  assert.match(compact,/data-act="tab" data-key="git"/);
  assert.match(compact,/data-act="preview" data-key="a&quot;&lt;tag&gt;.txt"/);
  assert.doesNotMatch(compact,/data-act="diff"|<tag>|data-act="preview" data-key="old.txt"/);
  const result=await run(snapshot,{entries:[{path:"old.txt"}]});
  assert.match(taskInventoryMarkup(result.inventory,result.git,true),/data-act="diff" data-key="old.txt"/);
  assert.doesNotMatch(taskInventoryMarkup(result.inventory,result.git),/data-act=/);
});

test("decisions recover an acknowledged but lost approval response without resending it",async()=>{
  const store=db(),calls=[];
  const receipts=decisionReceipts({scope:()=>"host-A",storage:()=>store,rpc:async(method,body)=>{
    calls.push(method);
    if (method==="session.command") throw new Error("lost reply");
    if (method==="session.receipt") return {accepted:true,session_id:id};
    return {session:{session_id:body.id,revision:44}};
  }});
  const result=await receipts.send({id,action:"team",operation:"approve_step",node_id:"qa",revision:42,request_id:randomUUID()});
  assert.equal(result.session.revision,44);
  assert.deepEqual(calls,["session.command","session.receipt","session.get"]);
  assert.equal(store.length,0);
});

test("reconnection checks only the original host and never stores or replays approval payloads",async()=>{
  const store=db(),request_id=randomUUID();
  const offline=decisionReceipts({scope:()=>"A",storage:()=>store,rpc:async()=>{throw Error("offline");}});
  await assert.rejects(offline.send({id,revision:1,request_id,action:"team",operation:"return_step",confirm_full:true,prompt:"PRIVATE_DATA"}),/offline/);
  assert.equal(store.length,1);
  const raw=store.getItem(store.key(0));
  assert.doesNotMatch(raw,/return_step|confirm_full|PRIVATE_DATA|prompt/);
  let host="B";
  const calls=[], notifications=[];
  const next = decisionReceipts({scope:()=>host,storage:()=>store,rpc:async(method,body)=>{
    calls.push({method,body});
    return {accepted:true,session_id:id};
  }});
  await next.reconcile([],()=>assert.fail("wrong host"));
  assert.equal(calls.length,0);
  host="A";
  const lookup=()=>next.reconcile([{session_id:id,revision:2}],(...args)=>notifications.push(args));
  await Promise.all([lookup(),lookup()]);
  assert.deepEqual(calls,[{method:"session.receipt",body:{id,request_id}}]);
  assert.deepEqual(notifications,[[id,true]]);
  assert.equal(store.length,0);
});

test("paired CLI rejects cleartext remote URLs, redirects and permissive credentials",async t=>{
  assert.equal(taskOrigin("http://localhost:8000/"),"http://localhost:8000");
  assert.equal(taskOrigin("https://host.invalid"),"https://host.invalid");
  for(const url of ["http://10.0.0.1","http://localhost.test","https://user:pass@host.invalid","https://host.invalid/x","file:///tmp","https://example.invalid?q=1"])
    assert.throws(()=>taskOrigin(url));
  const dir=mkdtempSync(join(tmpdir(),"ade-task-cli-"));
  let followed=false, redirect=true;
  const token="7".repeat(43);
  const server=createServer((req,res)=>{
    if (req.url==="/remote/pair") {
      if (redirect) {res.writeHead(307,{location:"/should-not-follow"});res.end();return;}
      res.setHeader("Set-Cookie","ade_phone="+token+"; HttpOnly; SameSite=Strict");
      res.end(JSON.stringify({csrf:"5".repeat(43),device:{id:"paired"}}));return;
    }
    followed=true; res.end("{}");
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));rmSync(dir,{recursive:true,force:true});});
  const origin="http://127.0.0.1:"+server.address().port;
  const api=taskClient(dir,origin);
  await assert.rejects(api.pair("00123456"),/无法连接/);
  assert.equal(followed,false);
  redirect=false;
  const proof=await api.pair("00123456");
  assert.equal(proof.paired,true);
  assert.doesNotMatch(JSON.stringify(proof),/ade_phone|csrf|777777/);
  const folder=join(dir,"cli-sessions");
  const file=join(folder,readdirSync(folder)[0]);
  if(process.platform==="win32") assert.ok(!readFileSync(file,"utf8").includes(token));
  else {
    const {chmodSync,statSync}=await import("node:fs");
    assert.equal(statSync(file).mode & 0o777,0o600);
    chmodSync(file,0o644);
    await assert.rejects(api.connect(),/权限不安全/);
  }
  await assert.rejects(taskClient(dir,"http://localhost:"+server.address().port).connect(),/尚未连接/);
  assert.equal(followed,false);
});

test("ade wait never converts a manual adoption or a historical test pass into a successful delivery",()=>{
  const run=winnerTest=>waitExit({status:"idle",team_phase:"accepted",team:{tournament:true,phase:"accepted",winnerTest}});
  const passed={status:"passed"};
  const delivered={...passed,current:passed,original:passed,deliveredAt:"2026-12-22"};
  assert.equal(run(undefined),3);
  assert.equal(run({status:"failed"}),2);
  assert.equal(run({...delivered,status:"stale"}),3);
  assert.equal(run({...delivered,original:undefined}),3);
  assert.equal(run({...delivered,deliveredAt:undefined}),3);
  assert.equal(run(delivered),0);
  assert.equal(waitExit({status:"idle",team:{phase:"ready",tournament:true}}),3);
});
