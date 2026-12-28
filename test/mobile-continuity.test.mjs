import { test } from "node:test";
import assert from "node:assert/strict";
import { projectMessages, readCopy, encodeCopy, monitorTasks, createContinuity } from "../web/mobile-continuity.js";

const id = "ade_" + "a".repeat(64);
const detail = {session_id:id,title:"示例",revision:1,events:[
  {kind:"user",text:"hello",provider:"private"},
  {kind:"tool",text:"private"},
  {kind:"assistant",text:"private",incomplete:true},
  {kind:"assistant",text:"reply",tool:{token:"private"}},
  {kind:"assistant",text:"ok",invitation:"private"}
]};

test("offline snapshots only project complete visible text and reject stale/invalid drafts", () => {
  const record = projectMessages(detail);
  assert.deepEqual(record.lines,[{kind:"user",text:"hello"},{kind:"assistant",text:"ok"}]);
  const v = readCopy(JSON.stringify({v:1,records:[record,{...record,at:0}],drafts:[
    {id:"new:single",at:Date.now(),value:"draft"},{id,at:0,value:"private"},
    {id:"approval",at:Date.now(),value:"private"}]}));
  assert.equal(v.records.size,1);
  assert.equal(v.drafts.size,1);
  assert.equal(v.drafts.get("new:single").value,"draft");
  assert.doesNotMatch(encodeCopy(v),/private/);
  for (const corrupt of [null,"bad","{}","x".repeat(262145)]) assert.equal(readCopy(corrupt).records.size,0);
  const many = Array.from({length:20},(_,i)=>[i,{...record,lines:[{kind:"assistant",text:"\u0000".repeat(15000)}]}]);
  const encoded = encodeCopy({records:new Map(many),drafts:v.drafts});
  assert.ok(encoded.length<=262144);
  assert.equal(readCopy(encoded).drafts.size,1);
});

test("background monitor reads only overview and notifies once for verified transitions", async () => {
  const calls = [],alerts = [];
  const row = {session_id:id, revision:1, status:"running", title:"private"};
  const board = {sessions:[row],permissions:[]};
  const p = {finished:true,attention:true,reviewAlerts:true};
  const client = {connection:{},rpc:async method=>{ calls.push(method); return board; }};
  const watch = monitorTasks(client,{taskAlert:(...msg)=>alerts.push(msg),pendingReviewEvents:msg=>alerts.push(JSON.parse(msg))},()=>p,true);
  await watch.refresh();
  row.revision++;
  row.status="idle";
  await watch.refresh();
  await watch.refresh();
  row.team_phase="awaiting_review";
  row.revision++;
  await watch.refresh();
  row.team_phase="ready";
  row.revision++;
  await watch.refresh();
  board.permissions.push({owner_id:id,token:"private"});
  await watch.refresh();
  assert.deepEqual(alerts,[[],[id,"complete",id+":2:complete"],[[id,3]],[id,"review",id+":4:review"],[],[id,"approval",id+":4:approval"]]);
  p.reviewAlerts=false;
  await watch.refresh();
  assert.deepEqual(calls,Array(6).fill("overview"));
});

test("older count bridges reuse the attempt key on reconnect and older hosts retain revision fallback", ()=>{
  const alerts=[], counts=[];
  const watch = monitorTasks({}, {
    taskAlert:(...args)=>alerts.push(args), pendingReviewAt:(...args)=>counts.push(args)
  },()=>({attention:true,reviewAlerts:true}), true);
  const pending = (revision, team_review_revision) => ({
    sessions:[{session_id:id,revision,team_review_revision,team_phase:"awaiting_review"}]
  });
  watch.reconcile(pending(7,5));
  watch.observe(pending(8,5));
  watch.reconcile(pending(9,5));
  watch.reconcile(pending(11,10));
  watch.reconcile(pending(12));
  watch.reconcile(pending(13,999));
  assert.deepEqual(alerts,[5,10,12,13].map(key=>[id,"review",id+":"+key+":review"]));
  assert.deepEqual(counts,Array(4).fill([1,id]));
});

test("queued turns do not announce completion and a paused queue raises one alert", ()=>{
  const alerts=[];
  const watch=monitorTasks({}, {taskAlert:(...args)=>alerts.push(args)},
    ()=>({attention:true,finished:true,reviewAlerts:true}));
  const row={session_id:id,status:"running",revision:1,queued:2};
  const observe=()=>watch.observe({sessions:[{...row,revision:++row.revision}]});
  observe();
  row.status="idle"; observe();
  row.status="running"; observe();
  row.queue_paused=true; row.status="idle"; observe(); observe();
  assert.deepEqual(alerts,[[id,"resume",id+":5:resume"]]);
});

test("a replacement socket does not await or accept stale review state and a failed reconnect backfills on the next pulse", async () => {
  let release, calls = 0;
  const summaries = [], alerts = [];
  const client = {connection:{},lastSeen:Date.now(),rpc:async method=>{
    assert.equal(method,"overview");
    if (++calls === 1) return new Promise(resolve=>{ release=resolve; });
    if (calls === 2) throw Error("network handoff");
    return {sessions:[{session_id:id,revision:9,team_phase:"awaiting_review"}]};
  }};
  const watch = monitorTasks(client, {
    pendingReviewEvents:value=>summaries.push(JSON.parse(value)), taskAlert:(...args)=>alerts.push(args)
  },()=>({attention:true,reviewAlerts:true}),true);
  const stale = watch.refresh(true);
  client.connection = {};
  await watch.refresh(true);
  watch.pulse();
  await new Promise(r=>setImmediate(r));
  release({sessions:[]});
  await stale;
  await watch.refresh(true);
  assert.deepEqual(summaries,[[[id,9]]]);
  assert.deepEqual(alerts,[]);
});

test("Android restart restores only saved drafts and revocation clears cached content", t=>{
  const original = [globalThis.window,globalThis.document];
  globalThis.window = new EventTarget();
  globalThis.document = new EventTarget();
  t.after(()=>{[globalThis.window,globalThis.document]=original;});
  let offline = null;
  const bridge = {readOffline:()=>offline,saveOffline:copy=>{ offline=copy;return true; },
    clearOffline:()=>{offline=null;},linkState(){},takeRoute(){}};
  const opts = {client:{connection:{}}, prefs:()=>({mobileCache:true}), bridge, drafts:new Map()};
  const initial = createContinuity(opts);
  initial.record(detail);
  initial.saveDraft(id,"unsent");
  window.dispatchEvent(new Event("pagehide"));
  assert.equal(readCopy(offline).records.size,1);
  const restart = createContinuity(opts);
  restart.restore();
  assert.equal(opts.drafts.get(id),"unsent");
  restart.onBoard({sessions:[], workflows:[]});
  assert.equal(opts.drafts.has(id),false);
  assert.equal(readCopy(offline).records.size,0);
  restart.saveDraft("new:single","will be cleared");
  window.dispatchEvent(new Event("ade-locked"));
  window.dispatchEvent(new Event("pagehide"));
  assert.equal(offline,null);
});

test("offline team drafts require an explicit recipient after restart and do not cache an address", t => {
  const original = [globalThis.window, globalThis.document];
  globalThis.window = new EventTarget();
  globalThis.document = new EventTarget();
  t.after(() => { [globalThis.window, globalThis.document] = original; });
  let offline;
  const bridge = { readOffline: () => offline, saveOffline: copy => { offline = copy; return true; } };
  const opts = { client: {}, prefs: () => ({ mobileCache: true }), bridge, drafts: new Map(),
    state: { teamDraftTargets: new Map([[id, { token: "private-attempt", title: "private-title" }]]) } };
  const initial = createContinuity(opts);
  initial.saveDraft(id, "only for task B");
  initial.flush();
  assert.doesNotMatch(offline, /private-attempt|private-title/);
  opts.state.teamDraftTargets.clear();
  const restart = createContinuity(opts);
  restart.restore();
  assert.equal(opts.drafts.get(id), "only for task B");
  assert.deepEqual(opts.state.teamDraftTargets.get(id), { token: "" });
  opts.state.teamDraftTargets.delete(id);
  restart.saveDraft(id, opts.drafts.get(id));
  restart.flush();
  assert.equal(readCopy(offline).drafts.get(id).team, undefined, "explicit conversion must also persist with unchanged text");
});

test("visible app and background handoff share a minimal native progress record without double notifications",()=>{
  const batches=[],events=[];
  const prefs={finished:true,attention:true,reviewAlerts:true};
  const bridge={taskStates:(text,notify)=>batches.push([JSON.parse(text),notify]),
    taskAlert:(...args)=>events.push(args),pendingReviewEvents(){}};
  const app=monitorTasks({},bridge,()=>prefs);
  const row={session_id:id,revision:4,status:"running",title:"private",prompt:"sensitive content",provider:"codex"};
  app.observe({sessions:[row]},false);
  const service=monitorTasks({},bridge,()=>prefs,true);
  service.reconcile({sessions:[{...row,status:"idle",revision:5}]});
  assert.deepEqual(batches,[[[[id,4,1]],false],[[[id,5,2]],true]]);
  service.observe({sessions:[{...row,status:"idle",revision:6,team_phase:"blocked"}]});
  assert.equal(events.at(-1)[1],"failed");
  assert.deepEqual(batches.at(-1),[[[id,6,0]],true]);
  service.observe({sessions:[{...row,revision:7}]});
  service.observe({sessions:[{...row,status:"idle",revision:8,team_phase:"accepted"}]});
  assert.deepEqual(batches.at(-1),[[[id,8,2]],true]);
  assert.equal(events.filter(([,kind])=>kind==="complete").length,0);
  prefs.finished=false;
  service.observe({sessions:[{...row,status:"idle",revision:9}]});
  assert.equal(batches.at(-1)[1],false);
  assert.doesNotMatch(JSON.stringify(batches),/private|sensitive|codex/);
});

test("a native renderer recycle recovers the last project and separate drafts only after opt-in; notification target takes precedence",async t=>{
  const original=[globalThis.window,globalThis.document];
  globalThis.window=new EventTarget();
  globalThis.document=new EventTarget();
  t.after(()=>{[globalThis.window,globalThis.document]=original;});
  let offline=null, target, saved=0, opened=[], enabled=false;
  const options={client:{connection:{}},prefs:()=>({mobileCache:enabled}),state:{},drafts:new Map(),
    bridge:{readOffline:()=>offline,saveOffline:data=>{saved++; offline=data; return true;},clearOffline:()=>{offline=null;},
      linkState(){},takeRoute:()=>target,background(){}},open:async id=>opened.push(id)};
  const first=createContinuity(options);
  first.rememberPosition("project",id);
  first.draftVault.save("project",id,"opted out");
  window.dispatchEvent(new Event("ade-background"));
  assert.equal(saved,0);
  enabled=true;
  first.rememberPosition("project",id);
  first.draftVault.save("project",id,"长".repeat(24001));
  first.draftVault.save("project","new:single","one");
  first.draftVault.save("other","new:single","two");
  window.dispatchEvent(new Event("ade-background"));
  assert.equal(saved,1);
  const second=createContinuity(options);
  assert.equal(second.position().workspace,"project");
  assert.equal(second.position().id,id);
  assert.equal(second.draftVault.read("project",id).value.length,24001);
  assert.equal(second.draftVault.read("project","new:single").value,"one");
  assert.equal(second.draftVault.read("other","new:single").value,"two");
  target="ade_"+"b".repeat(64);
  second.onBoard({sessions:[{session_id:id},{session_id:target}],workflows:[]});
  assert.equal(second.routed(),true);
  await new Promise(resolve=>setTimeout(resolve,10));
  assert.deepEqual(opened,[target]);
  enabled=false;
  second.settings();
  assert.equal(offline,null);
  assert.equal(second.draftVault.read("project",id),undefined);
});
