import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createCore } from "../dist/core.js";
import { PhoneHost } from "../dist/phone/index.js";

// Antivirus and indexers on Windows can briefly lock fresh .git/objects files in temp fixtures.
const transientGit=/Permission denied|unable to write file|Resource busy|being used by another process/i;
const git=(cwd,...args)=>{
  for (let attempt=1;;attempt++) {
    try { return execFileSync("git",args,{cwd,windowsHide:true,encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim(); }
    catch (err) {
      if (process.platform!=="win32" || attempt>=5 || !transientGit.test(String(err.stderr||err.message))) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,200*attempt);
    }
  }
};
const commit=dir=>git(dir,"-c","user.name=Test","-c","user.email=test@example.invalid","commit","-qm","base");
const desktop={clientId:"desktop"};
async function fixture(t,options={}) {
  const root=mkdtempSync(join(tmpdir(),"ade-linked-"));
  const projects=[join(root,"first"),join(root,"second")];
  if (options.three) projects.push(join(root,"third"));
  mkdirSync(projects[0]);
  git(projects[0],"init","-q","-b","main");
  git(projects[0],"config","core.autocrlf","false");
  writeFileSync(join(projects[0],"common.md"),"shared base\n");
  writeFileSync(join(projects[0],"remove.txt"),"old\n");
  options.prepare?.(projects[0]);
  git(projects[0],"add",".");
  commit(projects[0]);
  for (const project of projects.slice(1)) {
    git(root,"clone","--config","core.autocrlf=false","--no-local","-q","first",project);
    git(project,"remote","remove","origin");
  }
  writeFileSync(join(projects[0],"local-notes.md"),"private notes");
  const calls=[], requests=[];
  const access={level:"shell", drop:false};
  const names=["local","remote-a","remote-b"];
  const providers=options.three ? ["codex","claude","gemini"] : ["codex","codex"];
  const make=i=>createCore(join(root,"store"+i),async turn=>{
    assert.ok(!projects.includes(turn.workspacePath));
    calls.push({host:i,root:turn.workspacePath,prompt:turn.prompt,provider:turn.provider});
    if (options.run) return options.run(turn,i,calls);
    const role=["front","back","checks"][i];
    writeFileSync(join(turn.workspacePath,role+".js"),"export const role = '"+role+"';\n");
    writeFileSync(join(turn.workspacePath,"common.md"),role+"\n");
    if (!i) unlinkSync(join(turn.workspacePath,"remove.txt"));
    if (options.edit) options.edit(turn.workspacePath,i);
    return {threadId:randomUUID(),text:"done",outputTokens:1,inputTokens:1};
  },async()=>[{id:providers[i],available:true,status:"signed_in"}],async()=>({models:[],source:"none"}),
  undefined,undefined,{triggerScheduler:false});
  let hub=make(0);
  const targets=projects.slice(1).map((_,i)=>make(i+1));
  const hosts=targets.map((target,index)=>new PhoneHost({assets:join(process.cwd(),"web"),port:0,allowSameHostOrigin:true,
    dispatch:async (method,body,device)=>{
      requests.push([method,body,index+1]);
      const reply=await target.dispatch(method,body,{
        cooperationEnvironment:options.allowEnvironment ? key=>key===ids[index+1]?{
          mode:options.allowEnvironment,head:options.badHead || git(projects[index+1],"rev-parse","HEAD")}:undefined : undefined,
        clientId:"mobile:"+device,maxAccessLevel:access.level,
        projectLevel:()=>({level:access.level}),canElevate:()=>access.level==="shell"});
      if (access.drop && method==="session.create") throw Object.assign(Error("response lost"),{status:503});
      return reply;
    }}));
  async function drain(core) {
    for(const w of core.workspaces.list()) await core.waitForSnapshots(w.id);
    core.stop();
  }
  t.after(async()=>{
    for (const host of hosts) await host.stop();
    for (const core of [hub,...targets]) await drain(core);
    rmSync(root,{recursive:true,force:true,maxRetries:5});
  });
  const ids=[hub,...targets].map((c,i)=>c.workspaces.add(projects[i]).id);
  await hub.scan();
  for (const [i,host] of hosts.entries()) {
    await targets[i].scan();
    const {origin}=await host.start("");
    await hub.dispatch("host.connect",{id:names[i+1],origin,code:host.issue().code},desktop);
  }
  const jobs=ids.map((workspace_id,i)=>({workspace_id,host_id:names[i],provider:providers[i],
    instruction:["local-brief","remote-brief","verify-brief"][i]}));
  const invoke=(operation,body={},who=options.desktop || desktop)=>hub.dispatch("host.cooperate",{operation,...body},who);
  const plan=()=>invoke("plan",{jobs,goal:"fixture goal"});
  const finished=async id=>{
    for(let i=0;i<100;i++) {
      const result=await invoke("status",{id});
      if (result.jobs.every(j=>j.status==="idle")) return result;
      if (result.jobs.some(j=>j.status==="unknown"||j.status==="error")) assert.fail(JSON.stringify(result.jobs));
      await delay(50);
    }
    assert.fail("timeout");
  };
  const restart=async()=>{
    await drain(hub);
    hub=make(0);
    await hub.scan();
    for (const id of names.slice(1,projects.length)) await hub.dispatch("host.probe",{id},desktop);
  };
  return {invoke,plan,finished,projects,jobs,access,calls,requests,root,restart,hub:()=>hub,target:targets[0],hosts};
}

test("two paired hosts deliver separate Git worktrees, survive lost acknowledgments and join only reviewed files", {timeout:120000},async t=>{
  const {plan,invoke,finished,projects,calls,requests,access,restart,hub,root}=await fixture(t);
  const p=await plan();
  assert.ok(p.jobs[0].dirty && !p.jobs[1].dirty);
  assert.equal(calls.length,0);
  access.drop=true;
  await assert.rejects(invoke("start",{id:p.id}),{status:400});
  const started=await invoke("start",{id:p.id,confirmed:true});
  assert.ok(started.jobs[1].session_id,JSON.stringify(started));
  await finished(p.id);
  assert.equal(calls.length,2);
  assert.match(calls.find(c=>c.host===0).prompt,/local-brief/);
  assert.match(calls.find(c=>c.host===1).prompt,/remote-brief/);
  assert.doesNotMatch(JSON.stringify(requests),/local-brief|private notes/);
  assert.doesNotMatch(readFileSync(join(root,"store0","host-cooperation",p.id+".json"),"utf8"),/brief|fixture goal|cookie|csrf/);
  await restart();
  const status=await invoke("start",{id:p.id,confirmed:true});
  assert.ok(status.jobs.every(j=>j.status==="idle"),JSON.stringify(status));
  assert.equal(requests.filter(([method])=>method==="session.create").length,1);
  const r=await invoke("review",{id:p.id});
  assert.equal(r.changes.length,4);
  assert.deepEqual(r.changes.filter(row=>row.conflict).map(row=>row.path),["common.md"]);
  const selection=r.changes.map(row=>({path:row.path,host_id:row.choices.at(-1).host_id}));
  const choice={id:p.id,digest:r.digest,selection,confirmed:true};
  await assert.rejects(invoke("integrate",{...choice,digest:"stale"}),{status:409});
  await assert.rejects(invoke("integrate",{...choice,selection:[...selection,selection[0]]}),{status:400});
  const {integrated}=await invoke("integrate",choice);
  const folder=hub().workspaces.resolve(integrated.id);
  assert.equal(readFileSync(join(folder,"common.md"),"utf8"),"back\n");
  assert.ok(existsSync(join(folder,"front.js")) && existsSync(join(folder,"back.js")));
  assert.ok(!existsSync(join(folder,"remove.txt")) && !existsSync(join(folder,"local-notes.md")));
  assert.equal((await invoke("integrate",choice)).integrated.id,integrated.id);
  assert.equal(calls.length,2);
  assert.equal(git(projects[0],"status","--porcelain"),"?? local-notes.md");
  assert.equal(git(projects[1],"status","--porcelain"),"");
  assert.equal(readFileSync(join(projects[0],"common.md"),"utf8"),"shared base\n");
  assert.equal(readFileSync(join(projects[0],"local-notes.md"),"utf8"),"private notes");
});

test("cross-host preparation rejects bad access, mismatched commits, changed approvals and duplicate hosts", {timeout:50000},async t=>{
  const {plan,invoke,projects,jobs,access,calls}=await fixture(t);
  await assert.rejects(invoke("list",{},{clientId:"mobile:abc",maxAccessLevel:"shell"}),{status:403});
  await assert.rejects(invoke("plan",{jobs:[jobs[0],jobs[0]],goal:"hi"}),{status:400});
  access.level="read";
  await assert.rejects(plan(),{status:403});
  access.level="shell";
  const p=await plan();
  writeFileSync(join(projects[1],"head.txt"),"more");
  git(projects[1],"add",".");
  commit(projects[1]);
  await assert.rejects(invoke("start",{id:p.id,confirmed:true}),{status:409});
  await assert.rejects(plan(),/不一致/);
  assert.equal(calls.length,0);
});

test("revocation and a manual edit after remote completion both block collection", {timeout:60000},async t=>{
  const {plan,invoke,calls,finished,hub,access}=await fixture(t);
  const {id}=await plan();
  await invoke("start",{id,confirmed:true});
  await finished(id);
  access.level="read";
  await assert.rejects(invoke("review",{id}),{status:403});
  access.level="shell";
  const target=calls.find(c=>c.host===1).root;
  writeFileSync(join(target,"back.js"),"my edit");
  await assert.rejects(invoke("review",{id}),{status:409});
  await hub().dispatch("host.revoke",{id:"remote-a"},desktop);
  await assert.rejects(invoke("review",{id}),{status:403});
  assert.equal(readFileSync(join(target,"back.js"),"utf8"),"my edit");
});

test("integration requires an explicit conflict source and never maps an empty selector to host zero",async()=>{
  const {selectionForReview}=await import("../web/host-cooperation.js");
  const rows = [{path:"shared.md",choices:[{host_id:"local"},{host_id:"elsewhere"}]},
    {path:"skip.md",choices:[{host_id:"elsewhere"}]}];
  for(const wrong of ["",null,undefined,"-1","2","00"]) {
    assert.throws(()=>selectionForReview(rows,[wrong,"skip"]),/冲突/);
  }
  assert.throws(()=>selectionForReview(rows,["skip","skip"]),/至少/);
  assert.deepEqual(selectionForReview(rows,["1","skip"]),[{path:"shared.md",host_id:"elsewhere"}]);
});

test("three paired workspaces route distinct providers and preserve individual instructions and conflicts", {timeout:120000}, async t=>{
  const {plan,invoke,finished,calls,requests,projects,hub}=await fixture(t,{three:true});
  const {id}=await plan();
  await invoke("start",{id,confirmed:true});
  await finished(id);
  assert.deepEqual(calls.sort((a,b)=>a.host-b.host).map(c=>c.provider),["codex","claude","gemini"]);
  const sent=requests.filter(([method])=>method==="session.create");
  assert.equal(sent.length,2);
  for (const [,body,index] of sent) {
    assert.ok(body.prompt.includes(index===1 ? "remote-brief" : "verify-brief"));
    assert.ok(!body.prompt.includes(index===1 ? "verify-brief" : "remote-brief"));
    assert.doesNotMatch(body.prompt,/local-brief|private notes/);
  }
  const review=await invoke("review",{id});
  assert.equal(review.changes.find(c=>c.path==="common.md").choices.length,3);
  const selection=review.changes.filter(c=>c.path!=="remove.txt").map(c=>({path:c.path,host_id:c.choices.at(-1).host_id}));
  const {integrated}=await invoke("integrate",{id,digest:review.digest,selection,confirmed:true});
  const dir=hub().workspaces.resolve(integrated.id);
  assert.equal(readFileSync(join(dir,"common.md"),"utf8"),"checks\n");
  assert.equal(readFileSync(join(dir,"remove.txt"),"utf8"),"old\n");
  for(const name of ["back.js","front.js","checks.js"]) assert.ok(existsSync(join(dir,name)));
  for(const source of projects) assert.equal(readFileSync(join(source,"common.md"),"utf8"),"shared base\n");
});

test("the host re-reads remote files and rejects a fresh pairing under a reused host name", {timeout:90000},async t=>{
  const {plan,invoke,finished,calls,hub,hosts}=await fixture(t);
  const {id}=await plan();
  await invoke("start",{id,confirmed:true});
  await finished(id);
  const r=await invoke("review",{id});
  const picked={id,digest:r.digest,selection:[{path:"back.js",host_id:"remote-a"}],confirmed:true};
  const changed=join(calls.find(c=>c.host===1).root,"back.js");
  writeFileSync(changed,"manual\n");
  await assert.rejects(invoke("integrate",picked),{status:409});
  assert.equal(hub().workspaces.list().length,2);
  const host=hosts[0], origin=host.status().origin;
  await hub().dispatch("host.connect",{id:"remote-a",origin,code:host.issue().code},desktop);
  await assert.rejects(invoke("review",{id}),{status:403});
  await hub().dispatch("host.revoke",{id:"remote-a"},desktop);
  await assert.rejects(hub().dispatch("host.connect",{id:"remote-a",origin,code:host.issue().code},desktop),{status:403});
  assert.equal(calls.length,2);
});

for (const kind of ["index-mode","mixed","sensitive"]) {
  test("cross-host collection fails closed on "+kind+" changes", {timeout:90000},async t=>{
    const {plan,invoke,finished,hub}=await fixture(t,{edit:(dir,i)=>{
      if (!i) return;
      if (kind==="index-mode") git(dir,"add","--chmod=+x","common.md");
      if (kind==="mixed") {
        git(dir,"add","common.md");
        writeFileSync(join(dir,"common.md"),"changed again\n");
      }
      if (kind==="sensitive") writeFileSync(join(dir,"sensitive.md"),["-----BEGIN","PRIVATE","KEY-----\n"].join(" "));
    }});
    const {id}=await plan();
    await invoke("start",{id,confirmed:true});
    await finished(id);
    await assert.rejects(invoke("review",{id}),error=>[403,409,415].includes(error.status));
    assert.equal(hub().workspaces.list().length,2);
  });
}


async function settled(invoke,id,expect) {
  let last;
  for (let i=0;i<160;i++) {
    last=await invoke("status",{id});
    if (expect(last)) return last;
    await delay(180);
  }
  assert.fail("did not settle "+JSON.stringify(last));
}
const answer=()=>({threadId:randomUUID(),text:"done",outputTokens:1,inputTokens:1});
function testProject(dir) {
  const pkg={name:"service",version:"1.0.0",scripts:{test:"node --test math.test.cjs"}};
  writeFileSync(join(dir,"package.json"),JSON.stringify(pkg));
  writeFileSync(join(dir,"package-lock.json"),JSON.stringify({name:pkg.name,version:pkg.version,lockfileVersion:3,requires:true,
    packages:{"":{name:pkg.name,version:pkg.version}}}));
  writeFileSync(join(dir,".gitignore"),"node_modules/\n");
  writeFileSync(join(dir,"server.cjs"),"require('http').createServer((req,res)=>res.end('ready')).listen(Number(process.env.PORT),process.env.HOST);");
  writeFileSync(join(dir,"ade.json"),JSON.stringify({version:1,environment:{services:[{name:"web",entry:"server.cjs"}]}}));
  writeFileSync(join(dir,"math.cjs"),"module.exports = (a,b)=>a-b;\n");
  writeFileSync(join(dir,"math.test.cjs"),"const test=require('node:test');const sum=require('./math.cjs');\n"+
    "test('pos',()=>require('node:assert').equal(sum(2,4),6));\n"+
    "test('neg',()=>{console.error('math.cjs:1:1');require('node:assert').equal(sum(-6,2),-4)});\n");
}
const graphJobs=jobs=>jobs.map((job,i)=>({...job,node_id:["ui","api","qa"][i]}));
test("graph assigns four nodes to three hosts, gates dependencies and locates a failed original test after integration",
  {timeout:150000}, async t=>{
  const confirmations=[],ports=[];
  const {jobs,requests,invoke,access,calls,hub,restart,projects,root}=await fixture(t,{three:true,prepare:testProject,
    allowEnvironment:"install",desktop:{...desktop,confirmEnvironment:async()=>true,
      confirmTeamTest:async(key,cmd)=>{confirmations.push([key,cmd]);return true;}},
    run:async(turn,i)=>{
      const file=(name,bytes)=>writeFileSync(join(turn.workspacePath,name),bytes);
      if (turn.prompt.includes("last-step")) file("check.md","last\n");
      else if (i===0) file("ui.md","local\n");
      else if (i===1) {
        assert.ok(turn.servicePorts.web);
        ports.push(turn.servicePorts.web);
        assert.equal(await (await fetch("http://127.0.0.1:"+turn.servicePorts.web+"/")).text(),"ready");
        file("math.cjs","module.exports=(a,b)=>Math.abs(a+b);\n");
      } else {
        const path=join(turn.workspacePath,"math.test.cjs");
        file("math.test.cjs",readFileSync(path,"utf8").split("\n").slice(0,2).join("\n")+"\n");
      }
      return answer();
    }});
  const rows=graphJobs(jobs);
  rows[1].environment="install";
  rows[2].needs=["ui","api"];
  rows.push({...rows[0],node_id:"summary",needs:["qa"],instruction:"last-step"});
  const {id}=await invoke("plan",{jobs:rows,goal:"do not copy brief"});
  access.drop=true;
  const started=await invoke("start",{id,confirmed:true});
  assert.deepEqual(started.jobs.slice(2).map(j=>j.status),["waiting","waiting"]);
  const ready=await settled(invoke,id,s=>s.jobs.every(j=>j.status==="idle"));
  assert.equal(ready.scheduling,false);
  assert.equal(calls.length,4);
  assert.equal(new Set(calls.map(c=>c.root)).size,4);
  assert.deepEqual(calls.slice(-2).map(c=>c.host),[2,0]);
  assert.match(calls[3].prompt,/last-step/);
  assert.doesNotMatch(calls[2].prompt,/local-brief|remote-brief|last-step/);
  assert.equal(requests.filter(([m])=>m==="session.create").length,2);
  assert.equal(ports.length,1);
  await assert.rejects(fetch("http://127.0.0.1:"+ports[0]+"/"));
  assert.doesNotMatch(readFileSync(join(root,"store0","host-cooperation",id+".json"),"utf8"),/brief|last-step|cookie|csrf/);
  const review=await invoke("review",{id});
  const {selectionForReview}=await import("../web/host-cooperation.js");
  const selection=selectionForReview(review.changes,review.changes.map(()=>"0"));
  const choice={id,selection,digest:review.digest,confirmed:true};
  await assert.rejects(invoke("integrate",{...choice,selection:selection.map(({path,host_id})=>({path,host_id}))}),{status:400});
  const {integrated}=await invoke("integrate",choice);
  const tree=hub().workspaces.resolve(integrated.id);
  await assert.rejects(invoke("verify",{id}),{status:400});
  const result=await invoke("verify",{id,confirmed:true});
  assert.equal(result.check.current.status,"passed",result.check.current.output);
  assert.equal(result.check.original.status,"failed",result.check.original.output);
  assert.equal(result.check.status,"failed");
  assert.ok(result.failures.some(f=>f.node_id==="api" && f.host_id==="remote-a" && f.path==="math.cjs" && f.line===1),JSON.stringify(result));
  assert.equal(confirmations.length,2);
  await restart();
  assert.equal((await invoke("status",{id})).check.status,"failed");
  writeFileSync(join(tree,"math.cjs"),"module.exports=(a,b)=>a+b;\n");
  const stale=await invoke("status",{id});
  assert.equal(stale.check.status,"stale");
  assert.equal(stale.failures.length,0);
  assert.equal((await invoke("verify",{id,confirmed:true})).check.status,"passed");
  assert.equal(calls.length,4);
  for (const p of projects) assert.match(readFileSync(join(p,"math.cjs"),"utf8"),/a-b/);
});

test("graph blocks cyclic routes, unapproved remote dependencies and ambiguous checkout grants", {timeout:60000},async t=>{
  const {jobs,invoke,calls}=await fixture(t,{prepare:testProject});
  const [a,b]=graphJobs(jobs);
  const plan=jobs=>invoke("plan",{jobs,goal:"goal"});
  for (const rows of [[a,{...b,node_id:"ui"}],[a,{...b,needs:["other"]}],
    [{...a,needs:["api"]},{...b,needs:["ui"]}],[a,{...b,environment:"other"}]])
    await assert.rejects(plan(rows),{status:400});
  await assert.rejects(plan([a,{...b,environment:"start"}]),{status:403});
  assert.equal(calls.length,0);
  const {parseArgs}=await import("../scripts/ade-cli.mjs");
  for (const argv of [["serve","--cwd"],["serve","--access","shell"],["service","--access","shell","--cwd"]])
    assert.throws(()=>parseArgs([...argv,"--cooperation-env","install"]),/cooperation-env/);
  assert.equal(parseArgs(["serve","--access","shell","--workspace",".","--cooperation-env=start"]).flags.cooperationEnv,"start");
});

test("interrupted graph resumes after explicit matching instructions without duplicating dispatched nodes", {timeout:90000},async t=>{
  const {jobs,invoke,calls,restart,requests}=await fixture(t);
  const rows=graphJobs(jobs);
  rows[1].needs=["ui"];
  const {id}=await invoke("plan",{jobs:rows,goal:"goal"});
  await invoke("start",{id,confirmed:true});
  await invoke("pause",{id,confirmed:true});
  await settled(invoke,id,s=>s.jobs[0].status==="idle");
  await restart();
  assert.equal((await invoke("start",{id,confirmed:true})).jobs[1].status,"waiting");
  assert.equal(calls.length,1);
  await assert.rejects(invoke("resume",{id,jobs:rows,goal:"wrong",confirmed:true}),{status:409});
  await invoke("resume",{id,jobs:rows,goal:"goal",confirmed:true});
  await settled(invoke,id,s=>s.jobs.every(j=>j.status==="idle"));
  await invoke("resume",{id,jobs:rows,goal:"goal",confirmed:true});
  assert.equal(calls.length,2);
  assert.equal(requests.filter(([m])=>m==="session.create").length,1);
});

test("environment bound to another commit blocks only its dependent nodes", {timeout:90000},async t=>{
  const {jobs,invoke,calls}=await fixture(t,{prepare:testProject,allowEnvironment:"start",badHead:"f".repeat(40)});
  const rows=graphJobs(jobs);
  rows[1].environment="start";
  rows.push({...rows[0],node_id:"gate",needs:["api"],instruction:"not dispatched"});
  const {id}=await invoke("plan",{jobs:rows,goal:"test"});
  await invoke("start",{id,confirmed:true});
  const state=await settled(invoke,id,s=>s.jobs[0].status==="idle");
  assert.deepEqual(state.jobs.map(j=>j.status),["idle","blocked","blocked"]);
  assert.equal(calls.length,1);
  assert.equal(calls[0].host,0);
});

test("a waiting dependency cannot starve a ready task on its assigned host", {timeout:90000},async t=>{
  const release=Promise.withResolvers();
  const f=await fixture(t,{run:async(turn,i)=>{
    if (!i) await release.promise;
    writeFileSync(join(turn.workspacePath,"proof.txt"),"result");
    return answer();
  }});
  const [a,b]=graphJobs(f.jobs);
  const rows=[a,{...b,needs:["ui"]},{...b,node_id:"first",instruction:"first task"},{...b,node_id:"second",instruction:"second task"}];
  const {id}=await f.invoke("plan",{goal:"parallel",jobs:rows});
  try {
    await f.invoke("start",{id,confirmed:true});
    const state=await settled(f.invoke,id,s=>s.jobs[3].status==="idle");
    assert.equal(state.jobs[1].status,"waiting");
    assert.equal(f.calls.filter(c=>c.host===1).length,2);
  } finally {release.resolve();}
  await settled(f.invoke,id,s=>s.jobs.every(j=>j.status==="idle"));
  assert.equal(f.calls.length,4);
  assert.equal(f.requests.filter(([m])=>m==="session.create").length,3);
});

test("a changed grandparent invalidates the next node before dispatch", {timeout:90000},async t=>{
  const ready=Promise.withResolvers(), release=Promise.withResolvers();
  let first;
  const f=await fixture(t,{run:async(turn,i)=>{
    if (!i) first=turn.workspacePath;
    writeFileSync(join(turn.workspacePath,"result.txt"),"captured");
    if (i===1) {ready.resolve();await release.promise;}
    return answer();
  }});
  const [a,b]=graphJobs(f.jobs);
  const rows=[a,{...b,needs:["ui"]},{...a,node_id:"end",needs:["api"],instruction:"must not start"}];
  const {id}=await f.invoke("plan",{goal:"protect earlier result",jobs:rows});
  try {
    await f.invoke("start",{id,confirmed:true});
    await ready.promise;
    writeFileSync(join(first,"result.txt"),"manual change");
  } finally {release.resolve();}
  const state=await settled(f.invoke,id,s=>s.jobs[2].status==="blocked");
  assert.match(state.jobs[2].notice,/依赖链/);
  assert.equal(f.calls.length,2);
  assert.equal(readFileSync(join(first,"result.txt"),"utf8"),"manual change");
  await assert.rejects(f.invoke("review",{id}),e=>[403,409].includes(e.status));
});
