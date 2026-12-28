import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Workspaces } from "../dist/workspaces.js";
import { gitRequest } from "../dist/git-operations.js";
import { pullRequest } from "../dist/git-pr.js";
import { origin, withGitWorkspaces, diagnosticHint } from "../dist/git-host.js";
import { pathToFileURL } from "node:url";
import { projectBranch, projectRequest } from "../dist/project.js";
import { runIsolatedWrites } from "../dist/dag/isolated-writes.js";
import { ProjectAccess } from "../dist/project-access.js";
import { MobileHost } from "../dist/phone/mobile.js";
import { MobileClient } from "../web/remote.js";
import { WebSocket } from "ws";

function repo(t) {
  const dir=mkdtempSync(join(tmpdir(),"ade-delivery-"));
  t.after(()=>rmSync(dir,{force:true,recursive:true,maxRetries:3}));
  const root=join(dir,"项目 app"), store=join(dir,"store"), remote=join(dir,"bare");
  mkdirSync(root);
  const git=(...args)=>execFileSync("git",args,{cwd:root,windowsHide:true,encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
  git("init","-b","main"); git("init","--bare",remote); git("remote","add","origin",remote);
  git("config","user.email","local@ade.invalid");git("config","user.name","ADE test");
  git("config","commit.gpgsign","false");git("config","core.autocrlf","false");
  git("config","core.hooksPath",join(dir,"disabled-hooks"));
  const ws=new Workspaces(store);
  const {id}=ws.add(root);
  const write=(s,name="page demo.txt")=>writeFileSync(join(root,name),s);
  const call=(operation,body={},project=id)=>gitRequest({operation,workspace_id:project,...body},
    ()=>ws.resolve(project),ws,store);
  const req=async(operation,body={},project=id)=>{
    const {revision,remote:target}=await call("status",{},project);
    return call(operation,{revision,target,confirmed:true,...body},project);
  };
  function initial() {write("initial");git("add",".");git("commit","-m","base");}
  return {root,store,git,ws,id,write,req,call,initial,remote};
}
test("status, literal stage/unstage, commit and explicit non-force push to a local bare origin",async t=>{
  const {root,req,call,git,write,remote}=repo(t);
  const path="page demo.txt";
  write("a");
  assert.equal((await call("status")).branch,"main");
  assert.match((await req("diff",{path})).diff,/\+a/);
  await req("stage",{path});
  assert.equal((await call("status")).entries[0].staged,true);
  await req("unstage",{path});
  await req("stage",{path});
  await req("commit",{message:"first"});
  const status=await call("status");
  assert.equal(status.head,git("rev-parse","HEAD"));
  assert.equal(status.remote,remote);
  await assert.rejects(req("push",{target:"other"}));
  await assert.rejects(req("push",{confirmed:false}));
  await req("push");
  assert.equal(git("--git-dir="+remote,"rev-parse","refs/heads/main"),status.head);
  write("b");
  const stale=await call("status");
  write("another");
  await assert.rejects(call("stage",{path,revision:stale.revision}),/变化/);
  await req("stage",{path});
  assert.match((await req("diff",{path,staged:true})).diff,/\+another/);
  await req("unstage",{path});
  assert.equal(readFileSync(join(root,path),"utf8"),"another");
});
test("Git identity absence never creates a commit and gh diagnostics expose no credentials",async t=>{
  const {req,call,write,git,remote}=repo(t);
  const path="示例 设计.txt";
  write("project",path);
  await req("stage",{path});
  git("config","--local","user.name","");
  git("config","--local","user.email","");
  await assert.rejects(req("commit",{message:"test"}),/user\.name.*user\.email/);
  assert.equal((await call("status")).head,"");
  const hint=diagnosticHint("gh","To get started with GitHub CLI, please run: gh auth login. token=demo");
  assert.match(hint,/gh auth login/);
  assert.doesNotMatch(hint,/demo/);
  assert.equal(origin(pathToFileURL(remote).href).target,pathToFileURL(remote).href);
  assert.equal(origin("file://server/share/repo.git"),null);
});
test("persistent worktrees register as independent projects, branch switching protects local edits",async t=>{
  const {req,call,ws,initial,store,root,write,git}=repo(t);
  initial();write("outside worktree");
  await assert.rejects(req("switch",{branch:"feature",create:true}),/未提交/);
  await assert.rejects(req("worktree",{branch:"--bad"}));
  const {workspace}=await req("worktree",{branch:"feature/测试"});
  const child=new Workspaces(store).resolve(workspace.id);
  assert.notEqual(root,child);
  assert.equal(readFileSync(join(child,"page demo.txt"),"utf8"),"initial");
  assert.equal((await call("status",{},workspace.id)).branch,"feature/测试");
  assert.equal((await call("status")).trees.length,2);
  writeFileSync(join(child,"hello.txt"),"worktree");
  await req("stage",{path:"hello.txt"},workspace.id);
  await req("commit",{message:"worktree"},workspace.id);
  assert.equal(existsSync(join(root,"hello.txt")),false);
  write("initial");
  await req("switch",{branch:"other",create:true});
  assert.equal(git("branch","--show-current"),"other");
  await req("switch",{branch:"main"});
  assert.equal(ws.resolve(workspace.id),child);
});
test("read-only diff and parallel DAG use the registered worktree index; deregistration fails closed",async t=>{
  const {req,ws,initial,id,root}=repo(t);
  initial();
  const {workspace}=await req("worktree",{branch:"feature/review"});
  const child=ws.resolve(workspace.id);
  await assert.rejects(projectBranch(child));
  assert.equal(await projectBranch(child,ws),"feature/review");
  const receipts=[];
  const parallel=await withGitWorkspaces(ws,()=>runIsolatedWrites(child,["alpha.txt","beta.txt"].map(path=>async folder=>{
    writeFileSync(join(folder,path),path);
  }),new AbortController().signal,undefined,false,(_,receipt)=>receipts.push(receipt)));
  assert.equal(parallel,true);
  assert.equal(receipts.length,2);
  assert.equal(existsSync(join(root,"alpha.txt")),false);
  const result=await projectRequest("project.changes",{},()=>ws.resolve(workspace.id),ws);
  assert.deepEqual(result.entries.map(e=>e.path),["alpha.txt","beta.txt"]);
  ws.remove(id);
  await assert.rejects(projectBranch(child,ws));
  await assert.rejects(req("switch",{branch:"main"},workspace.id));
});
test("git.request is restricted to shell-authorized devices, scoped to the granted project",()=>{
  const access=new ProjectAccess();
  for(const level of ["none","read","edit"]){
    access.set("mobile","ws",level);
    assert.throws(()=>access.check("mobile","ws","git.request"));
  }
  access.set("mobile","ws","shell");
  access.check("mobile","ws","git.request");
  assert.throws(()=>access.check("mobile","other","git.request"));
});
test("paired encrypted mobile channel stages and commits a real file, then loses access on revocation",async t=>{
  const {ws,store,id,write,git,initial}=repo(t);
  initial();
  write("mobile checkout");
  const access=new ProjectAccess();
  let state={devices:[]}, grant;
  const host=new MobileHost({
    port:0,addresses:()=>[],
    store:{load:()=>structuredClone(state),save:value=>{state=structuredClone(value);}},
    dispatch:(method,body,device)=>gitRequest(body,()=>{
      access.check(device,body.workspace_id,method);
      return ws.resolve(body.workspace_id);
    },ws,store),
  });
  await host.start("lan");
  const invite=host.issue().link;
  const client=new MobileClient({
    opening:()=>JSON.stringify({invite}),save:host=>{grant=JSON.parse(host);return true;},forget(){}
  },()=>{},url=>new WebSocket(url,{origin:"http://127.0.0.1"}));
  try {
    await client.start();
    const call=(operation,body={})=>client.rpc("git.request",{operation,workspace_id:id,...body});
    await assert.rejects(call("status"),/编辑与终端/);
    access.set(grant.id,id,"shell");
    const before=await call("status");
    await call("stage",{path:"page demo.txt",revision:before.revision});
    const staged=await call("status");
    await call("commit",{message:"手机提交",confirmed:true,revision:staged.revision});
    assert.equal(git("show","HEAD:page demo.txt"),"mobile checkout");
    const {workspace}=await call("worktree",{branch:"via/mobile",confirmed:true,revision:(await call("status")).revision});
    await assert.rejects(call("status",{workspace_id:workspace.id}),/编辑与终端/);
    access.removeDevice(grant.id);
    await assert.rejects(call("status"),/编辑与终端/);
  } finally { client.stop();await host.close(); }
});
test("checkpoint restores working text with optimistic checks and preserves staged content",async t=>{
  const {root,req,call,write,git,initial}=repo(t);
  const path="page demo.txt";
  initial();write("snapshot\n");
  await req("checkpoint",{title:"before"});
  const point=(await call("status")).points[0].id;
  write("next");git("add",path);
  const cmp=await req("compare",{point,path});
  assert.equal(cmp.before,"snapshot\n");
  write("edited again");
  await assert.rejects(req("restore",{point,path,version:cmp.version}),/变化/);
  const {version}=await req("compare",{point,path});
  await req("restore",{point,path,version});
  assert.equal(readFileSync(join(root,path),"utf8"),"snapshot\n");
  assert.equal(git("show",":"+path),"next");
  assert.equal((await call("status")).points.length,2);
  await assert.rejects(req("compare",{path:"../outside",point}));
  await assert.rejects(req("stage",{path:".git/config"}));
  await req("dropPoint",{point});
  await assert.rejects(req("point",{point}));
});
test("GitHub PR list, CI, diff and pinned review use a fake GitHub adapter; no external requests",async()=>{
  const calls=[],sha="e".repeat(40);
  const item={number:3,headRefOid:sha,title:"Example",headRefName:"feat",baseRefName:"main",state:"OPEN",
    statusCheckRollup:[{name:"ci",conclusion:"SUCCESS"}]};
  const host={git:async()=>sha+"\trefs/heads/feat",gh:async(args,body)=>{
    calls.push([args,body]);
    return args[0]==="api"?'{"id":1}':args[1]==="list"?JSON.stringify([item]):args[1]==="diff"?"+hello":
      args[1]==="create"?"https://github.com/owner/repo/pull/3":JSON.stringify(item);
  }};
  const request=body=>pullRequest(host,body,"owner/repo","feat",sha);
  assert.equal(origin("https://github.com/owner/repo.git").repo,"owner/repo");
  assert.equal(origin("https://secret@github.com/owner/repo.git"),null);
  assert.equal((await request({operation:"prs"})).pulls[0].number,3);
  assert.equal((await request({operation:"createPr",title:"new",base:"main"})).number,3);
  assert.equal((await request({operation:"pr",number:3})).pull.ci[0].state,"SUCCESS");
  assert.equal((await request({operation:"prDiff",number:3,sha})).diff,"+hello");
  await assert.rejects(request({operation:"review",number:3,sha:"stale",event:"APPROVE"}));
  await request({operation:"review",number:3,sha,event:"COMMENT",feedback:"feedback"});
  assert.deepEqual(JSON.parse(calls.at(-1)[1]),{commit_id:sha,event:"COMMENT",body:"feedback"});
});
