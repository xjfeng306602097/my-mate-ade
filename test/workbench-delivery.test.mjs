import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createCore } from "../dist/core.js";
import { issueLocations, servicePort } from "../web/workbench-checks.js";

const git=(cwd,...args)=>{
  for (let attempt=0;;attempt++) {
    try {
      return execFileSync("git",["-c","core.autocrlf=false",...args],{cwd,windowsHide:true,stdio:["ignore","pipe","pipe"]}).toString().trim();
    } catch (err) {
      if (attempt>=4 || !/Permission denied|index\.lock/i.test(String(err?.stderr || err?.message || ""))) throw err;
      rmSync(join(cwd,".git","index.lock"),{force:true});
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,60*(attempt+1));
    }
  }
};
const access={clientId:"desktop",confirmTeamTest:async()=>true};
function setup(t) {
  const root=mkdtempSync(join(tmpdir(),"ade-workbench-checks-"));
  const main=join(root,"main"), tree=join(root,"release");
  mkdirSync(main);
  writeFileSync(join(main,"package.json"),JSON.stringify({scripts:{test:"node --test math.test.cjs"}}));
  writeFileSync(join(main,"math.cjs"),"module.exports = (a,b)=>a-b;\n");
  writeFileSync(join(main,"math.test.cjs"),"const test=require('node:test');\nconst sum=require('./math.cjs');\ntest('sum',()=>require('node:assert').equal(sum(-1,1),0));\n");
  git(main,"init","-b","main");
  git(main,"add",".");
  git(main,"-c","user.email=local@example.invalid","-c","user.name=Local","commit","-m","initial");
  git(main,"worktree","add","-b","fix/test",tree);
  writeFileSync(join(main,"private-local.txt"),"untouched");
  const core=createCore(join(root,"store"),async()=>{throw Error("no provider");},async()=>[],undefined,undefined,undefined,{triggerScheduler:false});
  const mainId=core.workspaces.add(main).id, id=core.workspaces.add(tree).id;
  const request=(operation,extra={},client=access,workspace_id=id)=>core.dispatch("workbench.check",{workspace_id,operation,...extra},client);
  const start=(plan,client=access,extra={})=>request("run",{id:plan.id,runner:"npm",confirmed:true,...extra},client);
  const done=async(client=access)=>{
    for (let i=0;i<600;i++) {
      const {result}=await request("status",{},client);
      if (result && result.status!=="running") return result;
      await delay(25);
    }
    assert.fail("test run did not settle");
  };
  t.after(async()=>{
    core.stop();
    for (const ws of core.workspaces.list()) await core.waitForSnapshots(ws.id);
    rmSync(root,{recursive:true,force:true,maxRetries:5});
  });
  return {id,tree,main,core,mainId,request,start,done};
}
const status=n=>e=>e.status===n;

test("working tree test -> source location -> saved repair -> retest, branch and file staleness",async t=>{
  const {id,main,mainId,tree,request,start,done}=setup(t);
  const confirmations=[];
  const desktop={...access,confirmTeamTest:async(k,cmd)=>{confirmations.push([k,cmd]);return true;}};
  const first=await request("plan");
  assert.equal(first.branch,"fix/test");
  assert.deepEqual(first.runners,[{runner:"npm",command:"npm test"}]);
  assert.equal((await start(first,desktop)).result.status,"running");
  const failure=await done();
  assert.equal(failure.status,"failed",failure.output);
  assert.ok(issueLocations(failure.output).some(m=>m.path==="math.test.cjs" && m.line===3),failure.output);
  assert.equal(failure.output.includes(tree),false);
  assert.equal((await request("status",{},desktop,mainId)).result,null);
  writeFileSync(join(tree,"math.cjs"),"module.exports = (a,b)=>a+b;\n");
  assert.equal((await request("status")).result.status,"stale");
  const next=await request("plan");
  const {result}=await start(next,desktop);
  assert.equal((await start(next,desktop)).result.id,result.id);
  const passed=await done();
  assert.equal(passed.status,"passed",passed.output);
  assert.equal((await start(next,desktop)).result.status,"passed");
  assert.deepEqual(confirmations,[[id,"npm test"],[id,"npm test"]]);
  git(tree,"switch","-c","other");
  assert.equal((await request("status")).result.status,"stale");
  assert.equal(readFileSync(join(main,"private-local.txt"),"utf8"),"untouched");
  assert.equal(readFileSync(join(main,"math.cjs"),"utf8").trim(),"module.exports = (a,b)=>a-b;");
});

test("workbench runner tickets cannot cross clients, worktrees, permission levels or revisions",async t=>{
  const {tree,mainId,request,start}=setup(t);
  const phone={...access,clientId:"mobile:test",canElevate:()=>true,projectLevel:()=>({level:"shell"})};
  await assert.rejects(request("plan",{command:"other"}),status(400));
  for (const client of [{}, {...phone,canElevate:()=>false},{...phone,maxAccessLevel:"read"},
    {...phone,projectLevel:()=>({level:"read"})}]) await assert.rejects(request("plan",{},client),status(403));
  const plan=await request("plan",{},phone);
  await assert.rejects(start(plan),status(409));
  await assert.rejects(start(plan,phone,{confirmed:false}),status(400));
  await assert.rejects(start(plan,phone,{runner:"node"}),status(400));
  await assert.rejects(request("run",{confirmed:true,id:plan.id,runner:"npm"},phone,mainId),status(409));
  writeFileSync(join(tree,"helper.txt"),"changed");
  await assert.rejects(start(plan,phone),status(409));
  assert.equal((await request("status",{},phone)).result,null);
});

test("approval cannot start tests after replacement, cancellation or permission revocation",async t=>{
  const {tree,request,start,done,core}=setup(t);
  const marker=join(tree,"called");
  const scripted=()=>writeFileSync(join(tree,"package.json"),JSON.stringify({scripts:{test:"node -e \"require('fs').writeFileSync('called','unexpected');\""}}));
  scripted();
  let grant=true;
  const phone={clientId:"mobile:test",canElevate:()=>grant,projectLevel:()=>({level:grant?"shell":"none"})};
  for (const scenario of ["change","cancel","revoke","deny"]) {
    const plan=await request("plan",{}, {...phone,...{confirmTeamTest:async()=>true}});
    let release;
    const approval=new Promise(resolve=>release=resolve);
    const client={...phone,confirmTeamTest:()=>approval};
    await start(plan,client);
    assert.ok(core.hasRunning());
    assert.equal((await request("status")).result,null);
    if (scenario==="change") writeFileSync(join(tree,"helper.txt"),"changed");
    if (scenario==="revoke") grant=false;
    if (scenario==="cancel") {
      await assert.rejects(request("cancel",{id:plan.id}),status(409));
      await request("cancel",{id:plan.id},client);
    }
    release(scenario!=="deny");
    if (!grant) {
      await assert.rejects(request("status",{},client),status(403));
      for(let i=0;i<100 && core.hasRunning();i++) await delay(10);
      grant=true;
    }
    const result=await done(client);
    assert.equal(result.status,scenario==="cancel"?"cancelled":"unverified",result.output);
    assert.equal(existsSync(marker),false);
  }
});

test("workbench links ignore foreign paths, hidden sources, URLs and unsupported preview addresses",async()=>{
  assert.deepEqual(issueLocations("test/one.js:1:2\n (./src/中文.ts:50)\nthing.cs(22,17)\nFile \"pkg/case.py\", line 66\n../other.js:2\n.hidden/a.js:2\nhttp://remote/a.js:6\nC:\\x\\a.js:8\nfoo/../b.js:4\nnode_modules/foo/x.js:2"),
    [{path:"test/one.js",line:1},{path:"src/中文.ts",line:50},{path:"thing.cs",line:22},{path:"pkg/case.py",line:66}]);
  assert.deepEqual(issueLocations("error C:\\project\\src\\test.ts:42:2","C:\\project"),[{path:"src/test.ts",line:42}]);
  assert.equal(servicePort("http://127.0.0.1:5100"),5100);
  for (const url of ["http://example.com:5100","http://127.0.0.1:22","http://a@127.0.0.1:5100","file:///etc","http://127.0.0.1:5555?x=1"]) assert.equal(servicePort(url),0);
  globalThis.window={mate:{}};
  const {workbenchPosition}=await import("../web/workbench.js");
  const a=workbenchPosition("A","same");
  Object.assign(a,{file:"task.ts",line:25,splitTerm:true,livePort:5100});
  assert.deepEqual(workbenchPosition("B","same"),{});
  assert.deepEqual(workbenchPosition("A","other"),{});
  assert.equal(workbenchPosition("A","same").line,25);
  const {diffMarkup}=await import("../web/review.js");
  const html=diffMarkup([{old:2,next:null,type:"del",text:"-deleted"},{old:null,next:17,type:"add",text:"+added"}],true);
  assert.match(html,/data-wb-line="17"/);
  assert.doesNotMatch(html,/data-wb-line="2"/);
});

test("same-file branch changes isolate editor drafts, positions and saves even when Git leaves the bytes in place",async t=>{
  const {id,tree,core}=setup(t);
  const {projectCheckout,projectRequest}=await import("../dist/project.js");
  const {editorContext}=await import("../web/workbench-checks.js");
  const {workbenchPosition}=await import("../web/workbench.js");
  const {createFileDrafts}=await import("../web/code-editor.js");
  const drafts=createFileDrafts();
  const ref=()=>projectCheckout(tree,core.workspaces);
  const request=(method,payload)=>projectRequest("project."+method,{path:"math.cjs",...payload},
    ()=>core.workspaces.resolve(id),core.workspaces);
  const first=editorContext("client",ref());
  assert.match(first.guard.checkout,/^[a-f0-9]{64}$/);
  const old=await request("read",first.guard);
  const model=drafts.open(first.scope,id,old);
  model.edit("// pending branch one");
  workbenchPosition(first.scope,id).livePort=3067;
  workbenchPosition(first.scope,id).file="math.cjs";
  git(tree,"switch","-c","same-file");
  const second=editorContext("client",ref());
  assert.notEqual(first.scope,second.scope);
  const next=await request("read",second.guard);
  assert.equal(next.content,old.content);
  assert.deepEqual(drafts.paths(second.scope,id),[]);
  assert.equal(workbenchPosition(second.scope,id).livePort,undefined);
  await assert.rejects(request("save",{...first.guard,version:next.version,content:"// wrong branch"}),status(409));
  await assert.rejects(request("read",first.guard),status(409));
  assert.equal(readFileSync(join(tree,"math.cjs"),"utf8"),old.content);
  git(tree,"switch","fix/test");
  assert.equal(ref(),first.guard.checkout);
  assert.equal(drafts.open(first.scope,id,await request("read",first.guard)).value,"// pending branch one");
  assert.equal(workbenchPosition(first.scope,id).livePort,3067);
  await model.save(data=>request("save",{...first.guard,...data}),()=>request("read",first.guard));
  assert.equal(readFileSync(join(tree,"math.cjs"),"utf8"),"// pending branch one");
  assert.deepEqual(editorContext("client",undefined),{scope:"client",guard:{}});
});
