import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, symlinkSync, renameSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { createServer, get } from "node:http";
import { createCore } from "../dist/core.js";
import { gitRequest } from "../dist/git-operations.js";

const host="127.0.0.1";
const desktop={clientId:"desktop",confirmEnvironment:async()=>true};
const service = [
  'const http=require("node:http"),fs=require("node:fs"),path=require("node:path");',
  'const env=process.env, file=path.join(env.ADE_DATA_DIR,env.ADE_SERVICE+".txt");',
  'fs.writeFileSync(file,path.basename(process.cwd()));',
  'const s=http.createServer((req,res)=>{',
  '  if(req.url==="/bad") res.statusCode=503;',
  '  res.end(JSON.stringify({name:env.ADE_SERVICE,port:env.PORT,host:env.HOST,data:env.ADE_DATA_DIR,',
  '    home:env.HOME,secret:env.ADE_TEST_SENTINEL,web:env.ADE_PORT_WEB,api:env.ADE_PORT_API,',
  '    content:fs.readFileSync(file,"utf8"),args:process.argv.slice(2)}));',
  '});s.listen(Number(env.PORT),env.HOST);',
].join("\n");
const services=[{name:"api",entry:"server.cjs",health_path:"/ping"},
  {name:"web",entry:"server.cjs",args:["--port","{port}","--host","{host}"]}];
const config = (services,extra={})=>JSON.stringify({version:1,environment:{services,timeout_ms:6000,...extra}});
const git = (cwd,...args)=>execFileSync("git",args,{cwd,windowsHide:true,encoding:"utf8"}).trim();
const request=(port,path="/")=>new Promise((resolve,reject)=>{
  const req=get({host,port,path,agent:false,timeout:1500},resp=>{
    let data="";
    resp.setEncoding("utf8").on("data",chunk=>{data+=chunk;}).on("end",()=>resolve(data));
  });
  req.on("error",reject).on("timeout",()=>req.destroy(new Error("timeout")));
});
async function until(probe) {
  for (let i=0;i<250;i++) { if (await probe()) return; await delay(20); }
  assert.fail("condition did not become true");
}
async function setup(t,run=async()=>({text:"ok",threadId:randomUUID()})) {
  const root=mkdtempSync(join(tmpdir(),"ade-env-"));
  const project=join(root,"main repo"),store=join(root,"store");
  mkdirSync(project);
  git(project,"init","-q","-b","main");
  git(project,"config","core.autocrlf","false");
  writeFileSync(join(project,"server.cjs"),service);
  writeFileSync(join(project,"ade.json"),config(services));
  writeFileSync(join(project,"package.json"),JSON.stringify({name:"test-service",version:"1.0.0",private:true,
    scripts:{dev:"node server.cjs",postinstall:"node -e \"require('fs').writeFileSync('unapproved','failure')\""}}));
  writeFileSync(join(project,"package-lock.json"),JSON.stringify({name:"test-service",version:"1.0.0",lockfileVersion:3,
    requires:true,packages:{"":{name:"test-service",version:"1.0.0"}}}));
  git(project,"add",".");
  git(project,"-c","user.name=ADE","-c","user.email=local@example.invalid","commit","-qm","base");
  const core=createCore(store,run,async()=>[{id:"codex",available:true,status:"signed_in"}],
    async()=>({source:"none",models:[]}),{},undefined,{triggerScheduler:false});
  t.after(async()=>{
    await core.environments.close();
    for (const w of core.workspaces.list()) await core.waitForSnapshots(w.id);
    core.stop();
    rmSync(root,{recursive:true,force:true,maxRetries:5});
  });
  await core.scan();
  const ws=core.workspaces.add(project);
  const op=async (operation,body={})=>gitRequest({operation,workspace_id:ws.id,...body},()=>project,core.workspaces,store);
  const add=async branch=>{
    const {revision}=await op("status");
    return (await op("worktree",{branch,revision,confirmed:true})).workspace.id;
  };
  const rpc=(method,workspace_id,body={},access=desktop)=>core.dispatch("environment."+method,{workspace_id,...body},access);
  const plan=async key=>(await rpc("plan",key)).plan;
  const start=async (key,extra={},access=desktop)=>rpc("start",key,{revision:(await plan(key)).revision,confirmed:true,...extra},access);
  return {core,project,ws,root,op,add,rpc,start,plan,path:key=>core.workspaces.resolve(key)};
}

test("three Git worktrees serve six independent HTTP endpoints and release only their own processes and data",async t=>{
  const f=await setup(t);
  const sentinel=createServer((_,res)=>res.end("untouched"));
  await new Promise(resolve=>sentinel.listen(0,host,resolve));
  t.after(()=>sentinel.close());
  const outside=sentinel.address().port;
  const ids=[];
  for(const branch of ["one","two","three"]) ids.push(await f.add(branch));
  const old=process.env.ADE_TEST_SENTINEL;
  process.env.ADE_TEST_SENTINEL="private";
  let statuses;
  try { statuses=await Promise.all(ids.map(key=>f.start(key,{auto_stop:false}))); }
  finally { if (old===undefined) delete process.env.ADE_TEST_SENTINEL; else process.env.ADE_TEST_SENTINEL=old; }
  const all=statuses.flatMap(s=>s.services.map(x=>x.port));
  assert.equal(new Set(all).size,6);
  assert.ok(!all.includes(outside));
  const data=[];
  for (const [i,status] of statuses.entries()) {
    assert.equal(status.state,"ready");
    assert.equal(status.services.length,2);
    const [api,web]=status.services;
    const response=JSON.parse(await request(web.port));
    const second=JSON.parse(await request(api.port));
    assert.equal(response.host,host);
    assert.equal(response.web,String(web.port));
    assert.equal(response.api,String(api.port));
    assert.equal(second.data,response.data);
    assert.equal(response.content,basename(f.path(ids[i])));
    assert.equal(response.secret,undefined);
    assert.deepEqual(response.args,["--port",String(web.port),"--host",host]);
    assert.equal(git(f.path(ids[i]),"status","--porcelain"),"");
    data.push(response.data);
  }
  assert.equal(new Set(data).size,3);
  await assert.rejects(f.rpc("stop",ids[0],{id:statuses[1].id}),{status:409});
  await f.rpc("stop",ids[1],{id:statuses[1].id});
  await assert.rejects(request(all[2]));
  await assert.rejects(request(all[3]));
  assert.ok(!existsSync(data[1]));
  for (const index of [0,1,4,5]) assert.equal(JSON.parse(await request(all[index])).port,String(all[index]));
  assert.equal(await request(outside),"untouched");
  assert.equal(git(f.project,"status","--porcelain"),"");
  f.core.workspaces.remove(ids[0]);
  await f.core.environments.revoke(ids[0]);
  await assert.rejects(request(all[0]));
  assert.equal(JSON.parse(await request(all[5])).name,"web");
  f.core.stop();
  await f.core.environments.close();
  for(const port of all) await assert.rejects(request(port));
  for(const dir of data) assert.ok(!existsSync(dir));
  assert.equal(await request(outside),"untouched");
});

test("desktop confirmation, worktree identity, stale approvals and competing starts are checked before launch",async t=>{
  const f=await setup(t);
  await assert.rejects(f.plan(f.ws.id),{status:403});
  const key=await f.add("guard"),root=f.path(key);
  for(const op of ["plan","status","start","stop"])
    await assert.rejects(f.rpc(op,key,{}, {clientId:"mobile:one",maxAccessLevel:"shell"}),{status:403});
  await assert.rejects(f.start(key,{}, {clientId:"desktop"}),{status:403});
  await assert.rejects(f.start(key,{confirmed:false}),{status:403});
  await assert.rejects(f.start(key,{}, {clientId:"desktop",confirmEnvironment:async()=>false}),{status:403});
  await assert.rejects(f.start(key,{}, {clientId:"desktop",confirmEnvironment:async()=>{
    writeFileSync(join(root,"server.cjs"),service+"\n// changed");
    return true;
  }}),/已变化/);
  let resolve;
  const first=f.start(key,{}, {clientId:"desktop",confirmEnvironment:()=>new Promise(r=>{resolve=r;})});
  await until(()=>!!resolve);
  await assert.rejects(f.start(key),/正在运行/);
  resolve(true);
  const ready=await first;
  await f.rpc("stop",key,{id:ready.id});
  const next=await f.start(key);
  await assert.rejects(f.rpc("stop",key,{id:ready.id}),{status:409});
  assert.equal((await f.rpc("status",key)).id,next.id);
  await f.rpc("stop",key,{id:next.id});
  for(const service of [
    {name:"a",entry:"../server.cjs"},{name:"a",script:"dev && echo test"},{name:"a",entry:"server.cjs",args:["|"]},
    {name:"a",entry:"server.cjs",health_path:"//other"},{name:"x",entry:"server.cjs",cmd:"custom"},
  ]) {
    writeFileSync(join(root,"ade.json"),config([service]));
    await assert.rejects(f.plan(key));
  }
  writeFileSync(join(root,"ade.json"),config(services));
  const other=join(f.root,"shared"); mkdirSync(other);
  symlinkSync(other,join(root,"node_modules"),process.platform==="win32"?"junction":"dir");
  await assert.rejects(f.start(key),/node_modules/);
  assert.equal((await f.rpc("status",key)).state,"failed");
});

test("npm detection prepares locked dependencies offline without install hooks and starts the dev script",async t=>{
  const f=await setup(t),key=await f.add("npm"),root=f.path(key);
  renameSync(join(root,"ade.json"),join(root,"old.json"));
  const plan=await f.plan(key);
  assert.equal(plan.manager,"npm");
  assert.equal(plan.configured,false);
  assert.equal(plan.services[0].script,"dev");
  assert.equal(plan.install_available,true);
  writeFileSync(join(root,"yarn.lock"),"");
  await assert.rejects(f.plan(key),/不一致/);
  rmSync(join(root,"yarn.lock"));
  let confirm="";
  const saved=process.env.NPM_CONFIG_OFFLINE;
  process.env.NPM_CONFIG_OFFLINE="true";
  try {
    const state=await f.start(key,{prepare:true},{clientId:"desktop",confirmEnvironment:async(id,detail)=>{confirm=detail;return true;}});
    assert.match(confirm,/npm ci --ignore-scripts/);
    assert.match(confirm,/npm run dev/);
    assert.equal(existsSync(join(root,"unapproved")),false);
    assert.equal(JSON.parse(await request(state.services[0].port)).name,"web");
    await f.rpc("stop",key,{id:state.id});
    await assert.rejects(request(state.services[0].port));
  } finally {
    if(saved===undefined) delete process.env.NPM_CONFIG_OFFLINE; else process.env.NPM_CONFIG_OFFLINE=saved;
  }
});

test("a timed out service or an exited sibling tears down the entire lease and may be restarted",async t=>{
  const f=await setup(t),key=await f.add("timeout"),root=f.path(key);
  // Simulate a wildcard listener on another loopback address without binding to the LAN.
  const secondaryLoopback = process.platform === "darwin" ? "::1" : "127.0.0.2";
  writeFileSync(join(root,"server.cjs"),service+'\nhttp.createServer().listen(Number(env.PORT),'+JSON.stringify(secondaryLoopback)+')');
  await assert.rejects(f.start(key),/127.0.0.1/);
  writeFileSync(join(root,"ade.json"),config([{...services[0],health_path:"/bad"},services[1]],{timeout_ms:1800}));
  writeFileSync(join(root,"server.cjs"),service+'\nfs.writeFileSync(env.ADE_SERVICE+".port",env.PORT)');
  await assert.rejects(f.start(key),/超时/);
  for(const name of ["api","web"]) await assert.rejects(request(+readFileSync(join(root,name+".port"),"utf8")));
  writeFileSync(join(root,"ade.json"),config(services));
  writeFileSync(join(root,"server.cjs"),service+'\nif(env.ADE_SERVICE==="api")setInterval(()=>{if(fs.existsSync("finish"))process.exit(1)},100)');
  const state=await f.start(key);
  writeFileSync(join(root,"finish"),"stop");
  await until(async()=>(await f.rpc("status",key)).state==="failed");
  for (const {port} of state.services) await assert.rejects(request(port));
});

test("branch task waits for service readiness, duplicate requests share one approval and completion reclaims ports",async t=>{
  let calls=0,approved=0,ports,check;
  const f=await setup(t,async turn=>{
    calls++;
    ports=turn.servicePorts;
    check=JSON.parse(await request(ports.web));
    return {text:"done",threadId:randomUUID()};
  });
  const body={workspace_id:f.ws.id,request_id:randomUUID(),provider:"codex",prompt:"Inspect the running service",
    branch_task:{name:"task-with-services",revision:(await f.op("status")).revision,confirmed:true,environment:"start"}};
  const run=(access)=>f.core.dispatch("session.create",body,access);
  await assert.rejects(run({clientId:"mobile:a",maxAccessLevel:"shell"}),{status:403});
  const access={clientId:"desktop",confirmEnvironment:async()=>{approved++;return true;}};
  const [a,b]=await Promise.all([run(access),run(access)]);
  assert.equal(a.session.session_id,b.session.session_id);
  await until(async()=> (await f.rpc("status",a.session.workspace_id)).state==="stopped");
  assert.equal(check.name,"web");
  for(const port of Object.values(ports)) await assert.rejects(request(port));
  assert.equal((await run(access)).session.session_id,b.session.session_id);
  assert.equal(calls,1);
  assert.equal(approved,1);
});
