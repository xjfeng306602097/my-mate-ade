import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { ADEClient, UncertainDeliveryError } from "../dist/sdk.js";
import { createCore } from "../dist/core.js";
import { PhoneHost } from "../dist/phone/index.js";
import { PlaybookStore, validatePlaybook } from "../dist/playbooks.js";
import { bundlePlaybook, previewBundle, installBundle } from "../dist/playbook-bundle.js";

const original = {
  schema_version:1,id:"audit-ready",name:"Review template",description:"Two-step review",reviewPolicy:"key",default_mode:"strict",
  nodes:[
    {id:"audit",name:"Read",kind:"inspect",agent:"codex",depends_on:[],instruction:"Review the resource.",review_after:true},
    {id:"checks",name:"Verify",kind:"inspect",agent:"codex",depends_on:["audit"],instruction:"List the verification status."},
  ]
};
const publication = {version:"1.2.0",author:"ADE example",tags:["review","验证"]};
function dir(t) {
  const base=mkdtempSync(join(tmpdir(),"ade-template-"));
  t.after(()=>rmSync(base,{recursive:true,force:true,maxRetries:5}));
  return base;
}
async function fixture(t,level="shell") {
  const base=dir(t);
  const project=join(base,"project"), calls=[], gates=new Map();
  mkdirSync(project);
  const git=(...args)=>execFileSync("git",args,{cwd:project,windowsHide:true,stdio:"pipe"});
  git("init","-q");
  writeFileSync(join(project,"readme.md"),"sample\n");
  git("add","readme.md");
  git("-c","user.name=ADE local","-c","user.email=test@example.invalid","-c","commit.gpgsign=false","commit","-qm","fixture");
  const core=createCore(join(base,"private"),async turn=>{
    calls.push({prompt:turn.prompt,nodeId:turn.nodeId});
    if (turn.prompt==="ask") await turn.askPermission({kind:"execute",title:"npm test"},turn.signal);
    const latch=gates.get(turn.prompt);
    if(latch) {
      turn.onEvent({kind:"text",text:"first segment"});
      const stopped=()=>latch.reject(Error("cancelled"));
      turn.signal.addEventListener("abort",stopped,{once:true});
      try { await latch.promise; } finally { turn.signal.removeEventListener("abort",stopped); }
    }
    return {threadId:turn.threadId || randomUUID(),text:turn.nodeId?"Task complete":"first segment · done",inputTokens:2,outputTokens:3};
  },async()=>["codex","antigravity"].map(id=>({id,available:true,status:"signed_in"})),async()=>({models:[],source:"none"}),undefined,undefined,{triggerScheduler:false});
  const workspaceId=core.workspaces.add(project,"sample").id;
  await core.scan();
  const hooks={};
  const phone = new PhoneHost({assets:".",port:0,dispatch:async(method,body,id)=>{
    const response=await core.dispatch(method,body,{clientId:"browser:"+id,maxAccessLevel:level,
      projectLevel:()=>({level,remembered:false})});
    await hooks.after?.(method,body,response);
    return response;
  }});
  t.after(async()=>{
    for(const gate of gates.values()) gate.resolve();
    await phone.stop();
    core.stop();
  });
  const {origin}=await phone.start("");
  const client=new ADEClient({origin});
  await client.pair(phone.issue().code);
  return {client,phone,workspaceId,origin,base,project,hooks,gates,calls};
}
test("portable template detects tampering, explains writes/tools, checks prior contents and survives reloading the store",t=>{
  const base=dir(t), store=new PlaybookStore(base);
  const value=structuredClone(original);
  Object.assign(value.nodes[1],{kind:"write",write_scope:["src/"],mcp_servers:["docs"],skills:["review"]});
  const file=bundlePlaybook(validatePlaybook(value),publication);
  const preview=previewBundle(store,JSON.parse(JSON.stringify(file)));
  assert.equal(preview.action,"add");
  assert.deepEqual(preview.writes,[{node:"checks",paths:["src/"]}]);
  assert.deepEqual(preview.skills,["review"]);
  assert.deepEqual(preview.mcp_servers,["docs"]);
  assert.equal(previewBundle(store,original).packaged,false);
  assert.equal(store.list().some(p=>p.id===original.id),false);
  assert.throws(()=>installBundle(store,{file,sha256:"bad"}),{status:409});
  const bad=structuredClone(file);bad.playbook.nodes[0].instruction="Changed";
  assert.throws(()=>previewBundle(store,bad),/校验/);
  assert.throws(()=>previewBundle(store,{...file,command:"run"}),/校验/);
  assert.throws(()=>previewBundle(store,{...original,schema_version:2}),/版本/);
  assert.throws(()=>previewBundle(store,{...original,name:"C:\\Users\\fake\\file"}),/个人目录/);
  const unsafe=structuredClone(value);unsafe.nodes[1].write_scope=["../escape"];
  assert.throws(()=>previewBundle(store,unsafe),/相对路径/);
  const accepted=installBundle(store,{file,sha256:file.sha256});
  assert.equal(accepted.installed,true);
  assert.equal(previewBundle(new PlaybookStore(base),file).action,"unchanged");
  assert.deepEqual(bundlePlaybook(store.list().find(p=>p.id===original.id)),file);
  const newer=bundlePlaybook(validatePlaybook(value),{...publication,version:"1.3.0"});
  const update=previewBundle(store,newer);
  assert.equal(update.action,"replace");
  store.save({...original,description:"local changes"});
  assert.throws(()=>installBundle(store,{file:newer,sha256:newer.sha256,previous:update.previous}),{status:409});
  installBundle(store,{file:newer,sha256:newer.sha256,previous:previewBundle(store,newer).previous});
  assert.throws(()=>installBundle(store,{file,sha256:file.sha256,previous:newer.sha256}),/更高版本/);
  const legacy=previewBundle(store,original);
  assert.equal(legacy.packaged,false);
  assert.equal(legacy.action,"downgrade");
  assert.throws(()=>installBundle(store,{file:original,sha256:legacy.bundle.sha256,previous:legacy.previous}),/更高版本/);
  assert.equal(previewBundle(store,newer).action,"unchanged");
  const rawFile=join(base,"legacy.json");
  writeFileSync(rawFile,JSON.stringify(original));
  assert.throws(()=>execFileSync(process.execPath,["scripts/ade-cli.mjs","playbooks","import",rawFile,"--store",base],
    {windowsHide:true,stdio:"pipe"}),err=>/playbooks preview/.test(String(err.stderr)));
  assert.equal(previewBundle(store,newer).action,"unchanged");
  assert.deepEqual(readdirSync(join(base,"playbooks")),["audit-ready.json"]);
});

test("SDK pairs with live HTTP host, streams snapshots, checks revisions, supports receipts after lost response and never replays automatically", async t=>{
  const {client,calls,gates,hooks,base,origin}=await fixture(t);
  assert.equal((await client.overview()).agents[0].id,"codex");
  assert.throws(()=>new ADEClient({origin:"http://example.invalid:6385"}));
  assert.throws(()=>new ADEClient({origin:origin+"/path"}));
  assert.equal(readdirSync(base).includes("cli-sessions"),false);
  const gate=Promise.withResolvers(); gates.set("slow",gate);
  const requestId=randomUUID();
  const {session}=await client.create({provider:"codex",prompt:"slow"},{requestId});
  assert.equal((await client.receipt(requestId)).accepted,true);
  const sentAgain=await client.create({provider:"codex",prompt:"slow"},{requestId});
  assert.equal(sentAgain.session.session_id,session.session_id);
  const snapshots=[];
  for await (const snap of client.watch(session.session_id,{intervalMs:250,timeoutMs:8000})) {
    snapshots.push(snap);
    if (snap.events.some(item=>item.text==="first segment")) gate.resolve();
  }
  assert.ok(snapshots.length>=2);
  assert.equal(snapshots.at(-1).status,"idle");
  assert.equal(calls.length,1);
  const second=await client.send(snapshots.at(-1),{prompt:"测".repeat(24000)});
  const latest=await client.wait(second.session.session_id);
  assert.equal(latest.status,"idle");
  assert.equal(calls.at(-1).prompt.length,24000);
  assert.throws(()=>client.send(latest,{prompt:"a".repeat(24001)}),RangeError);
  await assert.rejects(client.send(snapshots.at(-1),{prompt:"stale"}),{status:409});
  const stopped=new AbortController();
  stopped.abort();
  await assert.rejects(client.wait(latest.session_id,{signal:stopped.signal}),{name:"AbortError"});
  const id=randomUUID(),gate2=Promise.withResolvers(),cancel=new AbortController();
  hooks.after=async(method,body)=>{ if (method==="session.create" && body.request_id===id) { cancel.abort(); await gate2.promise; } };
  try {
    await assert.rejects(client.create({provider:"codex",prompt:"receipt"},{requestId:id,signal:cancel.signal}),
      err=>err instanceof UncertainDeliveryError && err.requestId===id);
    const known=await client.receipt(id);
    assert.ok(known.accepted);
    assert.equal((await client.wait(known.session_id)).status,"idle");
  } finally { gate2.resolve(); }
  assert.equal(calls.length,3);
  await client.unpair();
  await assert.rejects(client.overview(),{status:401});
});

test("SDK wait stops at a pending terminal permission, without exposing or approving the command", async t=>{
  const {client,workspaceId}=await fixture(t);
  const {session}=await client.create({provider:"antigravity",workspaceId,prompt:"ask"});
  const waiting=await client.wait(session.session_id,{intervalMs:250,timeoutMs:5000});
  assert.equal(waiting.status,"running");
  assert.equal(waiting.pending_permissions,1);
  assert.equal(waiting.permissions,undefined);
  await client.interrupt(waiting);
  assert.equal((await client.wait(session.session_id,{intervalMs:250,timeoutMs:5000})).status,"interrupted");
});

test("SDK imports only after approval, creates a strict plan and pauses for explicit human review", async t=>{
  const {client,workspaceId,project}=await fixture(t);
  const preview=await client.preview(original);
  const digest=preview.bundle.sha256;
  assert.ok((await client.install(original,{sha256:digest})).installed);
  const file=await client.bundle(original.id,workspaceId);
  assert.equal(file.sha256,digest);
  assert.ok((await client.templates()).some(item=>item.id===original.id));
  const task={prompt:"Inspect this project",provider:"codex",workspaceId,templateId:original.id,sha256:digest};
  await assert.rejects(client.plan({...task,sha256:"outdated"}),/changed/);
  const {session}=await client.plan(task);
  const planned=await client.wait(session.session_id,{intervalMs:250,timeoutMs:8000});
  assert.equal(planned.team.phase,"planned");
  await client.dispatch(planned);
  const paused=await client.wait(session.session_id,{intervalMs:250,timeoutMs:8000});
  assert.equal(paused.team.phase,"awaiting_review");
  assert.throws(()=>client.review(paused,"another-node",{approve:true}),/not awaiting/);
  for(const decision of [{},{approve:true,changes:"do not approve"},{approve:false},{changes:"   "}]) {
    assert.throws(()=>client.review(paused,paused.team.reviewId,decision),TypeError);
  }
  const approval=await client.review(paused,paused.team.reviewId,{approve:true});
  assert.equal((await client.receipt(approval.requestId,session.session_id)).accepted,true);
  const done=await client.wait(session.session_id,{intervalMs:250,timeoutMs:8000});
  assert.ok(done.team.steps.find(item=>item.title==="Verify" && item.status==="completed"));
  assert.equal(readFileSync(join(project,"readme.md"),"utf8"),"sample\n");
});
test("template installation is unavailable to a paired read-only client",async t=>{
  const {client}=await fixture(t,"read");
  const {bundle}=await client.preview(original);
  await assert.rejects(client.install(original,{sha256:bundle.sha256}),{status:403});
  assert.equal((await client.templates()).some(item=>item.id===original.id),false);
});
