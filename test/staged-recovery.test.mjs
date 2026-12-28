import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { createCore } from "../dist/core.js";
import { gitRequest } from "../dist/git-operations.js";
import { createServer } from "node:http";
import { AgentFailure } from "../dist/agents/failure.js";
import { TurnPool } from "../dist/agents/turn-pool.js";
import { isolateEnvironment, withTemporaryDirectory } from "../dist/agents/temporary-profile.js";
import { buildMonitor } from "../dist/build-identity.js";
import { checkPackagedBuild, runtimeModules, writeClientBuild, writeHostBuild } from "../scripts/build-info.mjs";
import { compareWebAssets } from "../scripts/build-release.mjs";

const response = (text="ok",threadId=randomUUID()) => ({text, threadId, inputTokens:1, outputTokens:2});
const create = (core,fields={}) => core.dispatch("session.create",{provider:"codex",prompt:"task",request_id:randomUUID(),...fields});
const command = (core,s,fields) => core.dispatch("session.command",{id:s.session_id,revision:s.revision,request_id:randomUUID(),...fields});
async function finished(core,id) {
  const until = Date.now()+20000;
  do {
    const {session} = await core.dispatch("session.get",{id});
    if (!["running","reviewing"].includes(session.status)) {
      if (session.workspace_id) await core.waitForSnapshots(session.workspace_id);
      return session;
    }
    await delay(20);
  } while (Date.now() < until);
  assert.fail("Task did not finish");
}
const git = (cwd,...args)=>execFileSync("git",args,{cwd,windowsHide:true,encoding:"utf8"}).trim();
async function setup(t,run,options={}) {
  const root = mkdtempSync(join(tmpdir(),"ade-recovery-"));
  const project = join(root,"demo");
  mkdirSync(project);
  git(project,"init","-q","-b","main");
  git(project,"config","core.autocrlf","false");
  writeFileSync(join(project,"note.md"),"start\n");
  writeFileSync(join(project,"gone.txt"),"keep\r\n");
  git(project,"add",".");
  git(project,"-c","user.name=ADE","-c","user.email=test@example.invalid","commit","-qm","base");
  const host = () => createCore(join(root,"state"),run,async()=>[{id:"codex",available:true,status:"signed_in"}],
    async()=>({source:"none",models:[]}),undefined,undefined,{triggerScheduler:false,...options});
  let instance = host();
  const ws = instance.workspaces.add(project);
  t.after(async()=>{
    for (const row of instance.workspaces.list()) await instance.waitForSnapshots(row.id);
    instance.stop();
    rmSync(root,{recursive:true,force:true,maxRetries:5});
  });
  await instance.scan();
  return {core:instance,ws,project,root,async restart() {
    instance.stop();
    instance = host();
    await instance.scan();
    return instance;
  }};
}

test("new inventory CLI refuses a legacy store owner before it can trigger restart recovery",async()=>{
  await withTemporaryDirectory(async root=>{
    for (const name of ["dist","scripts"]) mkdirSync(join(root,name));
    writeFileSync(join(root,"package.json"),JSON.stringify({type:"module",version:"0.8.17"}));
    writeFileSync(join(root,"scripts","ade-cli.mjs"),readFileSync(new URL("../scripts/ade-cli.mjs",import.meta.url)));
    writeFileSync(join(root,"dist","core.js"),'import {writeFileSync} from "node:fs"; export function createCore(dir){writeFileSync(dir,"interrupted")}');
    const sentinel=join(root,"sentinel");
    writeFileSync(sentinel,"running");
    for (const cmd of ["status","adapters","playbooks"]) {
      const result=spawnSync(process.execPath,["scripts/ade-cli.mjs",cmd,"--store",sentinel,"--json"],
        {cwd:root,encoding:"utf8",windowsHide:true});
      assert.equal(result.status,1);
      const data=JSON.parse(result.stdout);
      assert.equal(data.build.status,"unknown");
      assert.match(data.error,/只读检查/);
      assert.equal(readFileSync(sentinel,"utf8"),"running");
    }
  });
});

test("running build monitors distinguish source drift, damaged runtime and replaced hosts without publishing local fields", async()=>{
  await withTemporaryDirectory(async root=>{
    for (const dir of ["src","scripts","dist/agents","dist/phone","web/vendor"]) mkdirSync(join(root,dir),{recursive:true});
    writeFileSync(join(root,"package.json"),JSON.stringify({version:"1.0.0"}));
    const touch = (name,value="v1")=>writeFileSync(join(root,name),value);
    for (const name of ["src/core.ts","scripts/ade-cli.mjs","dist/agents/ade-job.exe",...runtimeModules]) touch(name);
    const before = buildMonitor(root,"1.0.0");
    assert.equal(before().status,"unknown");
    writeClientBuild(root);
    const stamp = writeHostBuild(root,root);
    const cliFiles = [...runtimeModules, "scripts/ade-cli.mjs", "package.json"];
    const read = path => readFileSync(join(root,path));
    checkPackagedBuild(root, cliFiles, read, "dist/cli-build-info.json");
    assert.throws(()=>checkPackagedBuild(root, cliFiles.slice(1), read, "dist/cli-build-info.json"),/inconsistent/);
    assert.throws(()=>checkPackagedBuild(root, cliFiles, read, "dist/build-info.json"),/inconsistent/);
    assert.equal(before(true).status,"restart");
    touch("dist/build-info.json",JSON.stringify({...stamp,private_path:"do-not-publish"}));
    const run = buildMonitor(root,"1.0.0");
    assert.equal(run().status,"current");
    assert.equal(run().private_path,undefined);
    touch("hosted-relay.local.json","private");
    assert.equal(run(true).status,"current");
    touch("src/core.ts","v2");
    assert.equal(run(true).status,"rebuild");
    assert.throws(()=>writeHostBuild(root,root,true),/fingerprint/);
    touch("src/core.ts");
    touch("dist/core.js","v2");
    assert.equal(run(true).status,"incomplete");
    assert.throws(()=>writeHostBuild(root,root,true),/inconsistent/);
    writeHostBuild(root,root);
    assert.equal(run(true).status,"restart");
    assert.equal(run().pending_fingerprint,stamp.source_fingerprint);
    const latest = buildMonitor(root,"1.0.0");
    assert.equal(latest().status,"current");
    rmSync(join(root,"dist/tournament-selection.js"));
    assert.equal(latest(true).status,"incomplete");
    assert.throws(()=>writeHostBuild(root,root),/Missing runtime/);
  });
});

test("parity checks missing assets in both directions while allowing Android-only license files",()=>{
  const desktop=new Map([["resources/app/web/app.js",Buffer.from("app")]]);
  const phone=new Map([["assets/web/app.js",Buffer.from("app")],["assets/licenses/NOTICE.txt",Buffer.from("license")]]);
  assert.equal(compareWebAssets(desktop,phone).ok,true);
  phone.set("assets/web/old.js",Buffer.from("stale"));
  assert.match(compareWebAssets(desktop,phone).errors.join(),/old.js/);
  desktop.set("resources/app/web/new.js",Buffer.from("new"));
  assert.match(compareWebAssets(desktop,phone).errors.join(),/new.js/);
});

test("slot waiters are FIFO, cancellable, and never execute an aborted turn",async()=>{
  const pool = new TurnPool(1,1), order=[];
  const gate = Promise.withResolvers();
  const start = (id,controller=new AbortController())=>pool.run({provider:"codex",signal:controller.signal,onEvent(){}},async()=>{
    order.push(id);
    if (id===1) await gate.promise;
    return response();
  });
  const abort = new AbortController(), a = start(1), b = start(2,abort), c = start(3), d = start(4);
  assert.deepEqual(pool.status(),{running:1,waiting:3,configured:1,limit:1});
  abort.abort();
  await assert.rejects(b,{name:"AbortError"});
  gate.resolve();
  await Promise.all([a,c,d]);
  assert.deepEqual(order,[1,3,4]);
  assert.equal(pool.status().running,0);
  assert.equal(pool.status().waiting,0);
});

test("bounded retry backs off on resource exhaustion, with no replay after progress, write risk, elevated mode, or quota",async()=>{
  for (const [fields,category,before,retries] of [
    [{},"connection",false,1],[{workspaceId:"ws"},"connection",false,0],[{threadId:"bound"},"connection",false,0],
    [{workspacePath:"a"},"connection",false,0],[{nodeId:"x"},"resource",true,0],[{allowElevated:true},"resource",true,0],
    [{provider:"ext:example"},"connection",false,0],[{},"quota",false,0],[{},"auth",false,0],
    [{workspaceId:"ws"},"resource",true,1],[{started:true},"connection",false,0],
  ]) {
    const pool = new TurnPool(6,1);
    let calls=0;
    await assert.rejects(pool.run({provider:"codex",signal:new AbortController().signal,onEvent(){},...fields},async turn=>{
      calls++;
      if (fields.started) turn.onEvent({kind:"thread",text:"active"});
      throw new AgentFailure("classified",category,undefined,before);
    }),/classified/);
    assert.equal(calls,1+retries);
    assert.equal(pool.status().limit,category==="resource" ? 3 : 6);
    assert.equal(pool.status().running,0);
  }
});

test("chat retries a safe transient failure once and exposes scheduling telemetry",async t=>{
  let calls=0;
  const {core} = await setup(t,async()=>{
    if (++calls===1) throw new AgentFailure("connection","connection");
    return response();
  });
  const result = await create(core);
  const final = await finished(core,result.session.session_id);
  assert.equal(final.status,"idle");
  assert.equal(calls,2);
  assert.equal(final.events.find(e=>e.lifecycle)?.lifecycle.auto_retries,1);
  assert.equal((await core.dispatch("overview",{})).agent_slots.running,0);
});

test("interrupted writer resumes the existing native thread after restart, checks revision and delivery receipt",async t=>{
  const thread = randomUUID(), seen=[];
  const f = await setup(t,async turn=>{
    seen.push(turn);
    if (seen.length===1) {
      turn.onEvent({kind:"thread",text:thread});
      turn.onEvent({kind:"text",text:"partial"});
      writeFileSync(join(turn.workspacePath,"note.md"),"done once");
      throw new AgentFailure("network interrupted","connection","check network");
    }
    assert.equal(turn.threadId,thread);
    return response("continued",turn.threadId);
  });
  let core = f.core;
  const failed = await finished(core,(await create(core,{workspace_id:f.ws.id})).session.session_id);
  assert.equal(seen.length,1);
  assert.equal(failed.recovery.thread_retained,true);
  assert.equal(failed.recovery.partial_reply,true);
  assert.equal(failed.recovery.diagnostic.category,"connection");
  core = await f.restart();
  const body = {action:"send",recover:true,request_id:randomUUID()};
  for (const extra of [{revision:0},{prompt:"override"},{mode:"full"},{mode:"plan"},{model:"another-model"},{attachments:[]}])
    await assert.rejects(command(core,failed,{...body,...extra}));
  const permission = {clientId:"mobile:limited",projectLevel:()=>({level:"none"})};
  await assert.rejects(core.dispatch("session.command",{...body,id:failed.session_id,revision:failed.revision},permission),{status:403});
  await command(core,failed,body);
  await command(core,failed,body);
  const final = await finished(core,failed.session_id);
  assert.equal(final.status,"idle");
  assert.equal(final.recovery,undefined);
  assert.equal(seen.length,2);
  assert.match(seen[1].prompt,/避免重复执行/);
  assert.equal(readFileSync(join(f.project,"note.md"),"utf8"),"done once");
  assert.equal((await core.dispatch("session.receipt",{id:failed.session_id,request_id:body.request_id})).accepted,true);
  await assert.rejects(command(core,final,{action:"send",recover:true}),{status:409});
});

test("revoking a queued grant blocks elevated, recovery and new worktree launches before any agent runs",async t=>{
  const gate=Promise.withResolvers(), calls=[];
  const {core,ws,root}=await setup(t,async turn=>{
    calls.push(turn.prompt);
    if (turn.prompt==="FAIL") throw new AgentFailure("offline","connection");
    if (turn.prompt==="HOLD") await gate.promise;
    return response();
  },{maxParallelTurns:1});
  const failed=await finished(core,(await create(core,{workspace_id:ws.id,prompt:"FAIL"})).session.session_id);
  let granted=true;
  const access={
    clientId:"browser:queued",maxAccessLevel:"shell",projectLevel:()=>({level:granted?"shell":"read"}),
    canElevate:()=>granted,confirmFull:async()=>true,checkRead:()=>{},
  };
  const hold=await create(core,{prompt:"HOLD"});
  const queued=[];
  try {
    const base={provider:"codex",workspace_id:ws.id,prompt:"never run"};
    queued.push(await core.dispatch("session.create",{...base,mode:"full",request_id:randomUUID()},access));
    queued.push(await core.dispatch("session.command",{id:failed.session_id,action:"send",recover:true,
      revision:failed.revision,request_id:randomUUID()},access));
    const status=await gitRequest({operation:"status",workspace_id:ws.id},()=>core.workspaces.resolve(ws.id),
      core.workspaces,join(root,"state"));
    queued.push(await core.dispatch("session.create",{...base,request_id:randomUUID(),
      branch_task:{name:"task/revoke",confirmed:true,revision:status.revision}},access));
    for(let i=0;i<250 && (await core.dispatch("overview")).agent_slots.waiting<3;i++) await delay(20);
    assert.equal((await core.dispatch("overview")).agent_slots.waiting,3);
  } finally {
    granted=false;
    gate.resolve();
  }
  await finished(core,hold.session.session_id);
  for(const {session} of queued) {
    const end=await finished(core,session.session_id);
    assert.equal(end.status,"failed");
    assert.equal(end.recovery.diagnostic.category,"permission");
    assert.equal(end.recovery.auto_retries,0);
    assert.notEqual(end.mode,"full");
  }
  assert.deepEqual(calls,["FAIL","HOLD"]);
});

test("unbound recovery sends a bounded handoff without exposing raw exception data",async t=>{
  const seen=[];
  const {core} = await setup(t,async turn=>{
    seen.push(turn);
    if (seen.length===1) throw Error("unexpected PRIVATE_ACCOUNT_75 output");
    return response();
  });
  const failed = await finished(core,(await create(core,{prompt:"TASK_77"})).session.session_id);
  assert.equal(failed.recovery.thread_retained,false);
  assert.doesNotMatch(JSON.stringify(failed),/PRIVATE_ACCOUNT_75/);
  await command(core,failed,{action:"send",recover:true});
  const final = await finished(core,failed.session_id);
  assert.equal(final.status,"idle");
  assert.match(seen[1].prompt,/TASK_77/);
  assert.doesNotMatch(seen[1].prompt,/PRIVATE_ACCOUNT_75/);
});

test("temporary profile uses a fresh home on every message, strips personal credentials and cleans on errors",async t=>{
  const dirs=[];
  const {core} = await setup(t,async turn=>{
    dirs.push(turn.directory);
    const env = {APPDATA:"original",userprofile:"original",TEMP:"old",CLAUDE_CONFIG_DIR:"old",OPENAI_API_KEY:"secret",AWS_SESSION_TOKEN:"secret",NPM_CONFIG_CACHE:"old",
      OPENCODE_CONFIG:"original",MY_ADAPTER_PASSWORD:"secret", HTTPS_PROXY:"http://user:secret@proxy.invalid",NODE_OPTIONS:"original"};
    isolateEnvironment(env,turn.directory);
    assert.ok(env.HOME.startsWith(turn.directory));
    assert.ok(env.APPDATA.startsWith(turn.directory));
    assert.doesNotMatch(JSON.stringify(env),/secret|original/);
    assert.equal(turn.threadId,null);
    assert.deepEqual(turn.allowedMcpServers,[]);
    writeFileSync(join(env.HOME,"test"),"ephemeral");
    if (dirs.length===2) throw new AgentFailure("declined","auth");
    return response();
  });
  await assert.rejects(create(core,{temporary_profile:true,mode:"full"}));
  const first = await finished(core,(await create(core,{temporary_profile:true})).session.session_id);
  assert.equal(first.temporary_profile,true);
  assert.equal(first.native_bound,false);
  await command(core,first,{action:"send",prompt:"follow up"});
  const failed = await finished(core,first.session_id);
  assert.equal(failed.status,"failed");
  assert.equal(new Set(dirs).size,2);
  assert.ok(dirs.every(dir=>!existsSync(dir)));
});

test("first-turn rewind restores edited, deleted and new files; no stale overwrite and no stale native context",async t=>{
  const seen=[];
  const f = await setup(t,async turn=>{
    seen.push(turn);
    if (seen.length===1) {
      writeFileSync(join(turn.workspacePath,"note.md"),"change");
      rmSync(join(turn.workspacePath,"gone.txt"));
      writeFileSync(join(turn.workspacePath,"new.txt"),"added");
    }
    return response();
  });
  const created = await create(f.core,{workspace_id:f.ws.id,prompt:"FIRST_PRIVATE"});
  const first = await finished(f.core,created.session.session_id);
  assert.equal(first.initial_rewind,true);
  const core = await f.restart();
  const preview = ()=>command(core,first,{action:"rewind_preview",to_sequence:0});
  const apply = token=>command(core,first,{action:"rewind",to_sequence:0,rewind_mode:"session_and_files",preview_token:token});
  const before = await preview();
  const read = {clientId:"mobile:reader",maxAccessLevel:"read",projectLevel:()=>({level:"read"}),checkRead:()=>{}};
  const diff = {id:first.session_id,workspace_id:f.ws.id,revision:first.revision};
  const inventory = await core.dispatch("session.changes",diff,read);
  assert.equal(inventory.entries.length,3);
  assert.doesNotMatch(JSON.stringify(inventory),/preview_token|_sha256|FIRST_PRIVATE/);
  await assert.rejects(core.dispatch("session.changes",diff,{clientId:"mobile:none"}),{status:403});
  await assert.rejects(core.dispatch("session.changes",{...diff,revision:0},read),{status:409});
  const readPreview = await core.dispatch("session.command",{id:first.session_id,action:"rewind_preview",to_sequence:0},read);
  assert.equal(readPreview.preview_token,null);
  assert.ok(!readPreview.available_modes.includes("session_and_files"));
  await assert.rejects(core.dispatch("session.command",{id:first.session_id,action:"rewind",to_sequence:0,rewind_mode:"session_and_files",preview_token:before.preview_token},read),{status:403});
  assert.equal(before.checkpoint_complete,true);
  assert.ok(before.preview_token);
  assert.equal(before.file_diffs.length,3);
  writeFileSync(join(f.project,"note.md"),"manual edit");
  await assert.rejects(apply(before.preview_token),{status:409});
  assert.equal(readFileSync(join(f.project,"note.md"),"utf8"),"manual edit");
  const refreshed = await preview();
  assert.ok(refreshed.manual_edits.length);
  const changed = await core.dispatch("session.changes",diff,read);
  assert.ok(changed.entries.find(e=>e.path==="note.md").external);
  const {session} = await apply(refreshed.preview_token);
  assert.equal(session.turns,0);
  assert.equal(session.native_bound,false);
  assert.equal(session.initial_rewind,undefined);
  assert.equal(readFileSync(join(f.project,"note.md"),"utf8"),"start\n");
  assert.equal(readFileSync(join(f.project,"gone.txt"),"utf8"),"keep\r\n");
  assert.equal(existsSync(join(f.project,"new.txt")),false);
  await command(core,session,{action:"send",prompt:"fresh"});
  const next = await finished(core,session.session_id);
  assert.equal(next.turns,1);
  assert.doesNotMatch(seen[1].prompt,/FIRST_PRIVATE/);
  assert.ok(!seen[1].threadId);
});

test("zero is refused when a session has never had a baseline for its current workspace",async t=>{
  const {core,ws} = await setup(t,async()=>response());
  const chat = await finished(core,(await create(core)).session.session_id);
  const changed = (await command(core,chat,{action:"workspace",workspace_id:ws.id})).session;
  await assert.rejects(command(core,changed,{action:"rewind_preview",to_sequence:0}));
  await assert.rejects(command(core,changed,{action:"fork",at_sequence:0}));
});

test("branch tasks pin HEAD and project grants, cannot fall back to the main checkout, and reconcile lost replies",async t=>{
  const calls=[];
  const f=await setup(t,async turn=>{
    calls.push(turn.workspacePath);
    assert.equal(existsSync(join(turn.workspacePath,"local.tmp")),false);
    writeFileSync(join(turn.workspacePath,"note.md"),"isolated");
    return response();
  });
  const status = (key=f.ws.id)=>gitRequest({operation:"status",workspace_id:key},()=>f.core.workspaces.resolve(key),f.core.workspaces,join(f.root,"state"));
  let gitState = await status();
  const body = {workspace_id:f.ws.id,prompt:"task",request_id:randomUUID(),provider:"codex",
    branch_task:{name:"task/new",revision:gitState.revision,confirmed:true}};
  for (const access of [{clientId:"mobile:one",projectLevel:()=>({level:"shell"})},
    {clientId:"mobile:other",maxAccessLevel:"edit",projectLevel:()=>({level:"edit"})}]) {
    assert.equal((await f.core.dispatch("overview",{},access)).branch_task,false);
    await assert.rejects(f.core.dispatch("session.create",body,access),{status:403});
  }
  for (const fields of [{prompt:""},{mode:"full"},{branch_task:{...body.branch_task,confirmed:false}},
    {branch_task:{...body.branch_task,name:"refs/unsafe"}},{branch_task:{...body.branch_task,name:"main"}}]) {
    await assert.rejects(f.core.dispatch("session.create",{...body,...fields}));
  }
  writeFileSync(join(f.project,"local.tmp"),"private");
  await assert.rejects(f.core.dispatch("session.create",body),{status:409});
  assert.equal(f.core.workspaces.list().length,1);
  assert.equal(calls.length,0);
  gitState = await status();
  body.branch_task.revision=gitState.revision;
  const [one,two]=await Promise.all([f.core.dispatch("session.create",body),f.core.dispatch("session.create",body)]);
  assert.equal(one.session.session_id,two.session.session_id);
  const complete = await finished(f.core,one.session.session_id);
  assert.equal(complete.status,"idle");
  assert.notEqual(complete.workspace_id,f.ws.id);
  assert.equal(calls.length,1);
  assert.equal(git(calls[0],"branch","--show-current"),"task/new");
  assert.equal(readFileSync(join(f.project,"note.md"),"utf8"),"start\n");
  assert.equal(git(f.project,"branch","--show-current"),"main");
  const core=await f.restart();
  const {session} = await core.dispatch("session.create",body);
  assert.equal(session.session_id,one.session.session_id);
  await assert.rejects(core.dispatch("session.create",{...body,branch_task:{...body.branch_task,name:"task/other"}}),{status:409});
  await assert.rejects(core.dispatch("session.create",{...body,prompt:"different"}),{status:409});
  assert.equal(core.workspaces.list().length,2);
  assert.equal(calls.length,1);
  assert.doesNotMatch(JSON.stringify((await core.dispatch("overview",{})).workspaces),/branchTask|[a-zA-Z]:\\/);
});

test("a subdirectory never implicitly expands the authorized Git root",async t=>{
  const f=await setup(t,async()=>response());
  const sub=join(f.project,"sub");
  mkdirSync(sub);
  const key=f.core.workspaces.add(sub).id;
  await assert.rejects(gitRequest({operation:"status",workspace_id:key},()=>sub,f.core.workspaces,f.root),/根目录/);
  await assert.rejects(create(f.core,{workspace_id:key,branch_task:{name:"nope",revision:"a".repeat(64),confirmed:true}}),/根目录/);
  assert.equal(git(f.project,"branch","--list","nope"),"");
});

test("adapter readiness is honored by roster, model settings, task launch, saved authentication failures and re-verification",async t=>{
  const envName="ADE_STAGED_TEST_API_KEY";
  const old=process.env[envName];
  delete process.env[envName];
  let code=401, requests=0;
  const server=createServer((req,res)=>{
    requests++;
    assert.equal(req.headers.authorization,"Bearer fixture-rotation");
    res.writeHead(code,{"content-type":"application/json"});
    res.end(JSON.stringify(code===200 ? {model:"model-a",choices:[{message:{content:"first answer"}}]} : {error:"PRIVATE_BODY_730"}));
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(async()=>{
    if (old===undefined) delete process.env[envName]; else process.env[envName]=old;
    await new Promise(resolve=>server.close(resolve));
  });
  const f=await setup(t,async()=>assert.fail("no native calls"));
  let core=f.core;
  const adapter={id:"auth-check",name:"Test",kind:"openai_compat",enabled:true,model:"model-a",api_key_env:envName,
    base_url:"http://127.0.0.1:"+server.address().port+"/v1"};
  await core.dispatch("adapter.save",adapter);
  await core.dispatch("adapter.save",{id:"bin-check",name:"Not installed",kind:"acp",enabled:true,command:join(f.root,"missing-agent"),args:["--not-private"]});
  const provider="ext:"+adapter.id;
  const roster=async id=>(await core.dispatch("overview",{})).agents.find(a=>a.id===(id||provider));
  assert.equal((await roster()).available,false);
  assert.equal((await roster("ext:bin-check")).available,false);
  await assert.rejects(create(core,{provider:"ext:bin-check"}),{status:409});
  await assert.rejects(create(core,{provider}),{status:409});
  assert.equal(requests,0);
  process.env[envName]="fixture-rotation";
  assert.equal((await roster()).available,true);
  assert.equal((await roster()).status,"unverified");
  const failed=await finished(core,(await create(core,{provider})).session.session_id);
  assert.equal(failed.recovery.diagnostic.category,"auth");
  assert.equal(requests,1);
  assert.doesNotMatch(JSON.stringify(failed),/PRIVATE_BODY_730|fixture-rotation/);
  core=await f.restart();
  const blocked=await roster();
  assert.equal(blocked.available,false);
  assert.equal(blocked.auto_eligible,false);
  assert.equal(blocked.auth_rejected,true);
  assert.doesNotMatch(JSON.stringify(blocked),/ADE_STAGED|fixture-rotation|127\.0\.0\.1|--not-private/);
  await assert.rejects(core.dispatch("models.list",{provider}),{status:409});
  await assert.rejects(core.dispatch("harness.options",{provider}),{status:409});
  await assert.rejects(command(core,failed,{action:"send",recover:true}),{status:409});
  assert.equal(requests,1);
  code=403;
  await assert.rejects(core.dispatch("adapter.test",{id:adapter.id}));
  assert.equal((await roster()).available,false);
  code=200;
  await core.dispatch("adapter.test",{id:adapter.id});
  const ready=await roster();
  assert.equal(ready.available,true);
  assert.equal(ready.status,"ready");
  assert.equal(ready.auth_rejected,undefined);
  assert.equal(ready.readiness_state,"task_verified");
  await command(core,failed,{action:"send",recover:true});
  const result=await finished(core,failed.session_id);
  assert.equal(result.status,"idle");
  assert.equal(result.events.findLast(e=>e.kind==="assistant").text,"first answer");
  code=429;
  const limited=await finished(core,(await create(core,{provider})).session.session_id);
  assert.equal(limited.recovery.diagnostic.category,"quota");
  assert.equal((await roster()).available,true);
});
