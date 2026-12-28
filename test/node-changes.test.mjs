import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runIsolatedWrites } from "../dist/dag/isolated-writes.js";
import { beginNodeChanges, nodeChanges } from "../dist/dag/node-changes.js";

const write = (dir, path, content) => writeFileSync(join(dir,path),content);
const read = (dir, path) => readFileSync(join(dir,path),"utf8");
const controller = () => new AbortController().signal;
function fixture(t,repo=true) {
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),"ade worktree ")));
  const root=join(base,"项目");
  mkdirSync(root);
  t.after(()=>rmSync(base,{recursive:true,force:true,maxRetries:3}));
  const run=(cwd,...args)=>execFileSync("git",["-c","user.name=Test","-c","user.email=test@example.invalid",
    "-c","core.autocrlf=false","-c","core.hooksPath="+join(base,"no-hooks"),"-c","commit.gpgsign=false",...args],
    {cwd,windowsHide:true,encoding:"utf8",env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,
      GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:join(base,"absent"),GIT_TERMINAL_PROMPT:"0"}}).trim();
  const git=(...args)=>run(root,...args);
  write(root,"a.txt","old\n");
  write(root,"b.txt","old b\n");
  if (repo) {
    git("init","-q","--template=");
    git("add","--all");
    git("commit","-qm","initial");
  }
  return {root,git,run};
}

test("isolated Git nodes get linked worktrees, disposable branches and independently attributable diffs",async t=>{
  const {root,git,run}=fixture(t);
  const refs=git("show-ref"), head=git("rev-parse","HEAD"), worktrees=git("worktree","list","--porcelain");
  const folders=[],branches=[],receipts=[];
  const gate=Promise.withResolvers();
  const ok=await runIsolatedWrites(root,["a","b"].map((key,i)=>async folder=>{
    folders.push(folder);
    branches[i]=run(folder,"branch","--show-current");
    assert.match(branches[i],/^codex\/ade-/);
    assert.equal(run(folder,"rev-parse","HEAD"),head);
    assert.equal(run(folder,"status","--porcelain"),"");
    assert.match(read(folder,".git"),/^gitdir:/);
    if (!i) await gate.promise;
    else gate.resolve();
    write(folder,key+".txt","new "+key+"\n");
    assert.equal(run(folder,"diff","--name-only"),key+".txt");
    if (i===1) {
      // The private Git index must not affect host change discovery.
      write(folder,"photo.png",Buffer.from([0,10,255]));
      run(folder,"add","--all");
    }
  }), controller(),undefined,true,(index,data)=>{ receipts[index]=data; });
  assert.equal(ok,true);
  assert.equal(new Set(branches).size,2);
  assert.equal(folders.length,2);
  assert.ok(folders.every(f=>!existsSync(f)));
  for (const [i,r] of receipts.entries()) {
    assert.equal(r.source,"worktree");
    assert.equal(r.baseline,head);
    assert.equal(r.branch,branches[i]);
    const name=i?"b":"a";
    assert.equal(r.entries[0].path,name+".txt");
    assert.ok(r.entries[0].diff.includes("+new "+name+"\n"));
    assert.equal(r.entries[0].added,1);
    assert.equal(r.entries[0].removed,1);
    assert.equal(read(root,name+".txt"),"new "+name+"\n");
  }
  assert.equal(receipts[1].entries[1].binary,true);
  assert.equal(git("show-ref"),refs);
  assert.equal(git("worktree","list","--porcelain"),worktrees);
  assert.equal(git("diff","--cached","--name-only"),"");
});

test("an invalidated worktree pointer, rejected grant or a collision never publishes receipts or files",async t=>{
  const {root,git}=fixture(t);
  const reports=[];
  for (const reason of ["pointer","grant","conflict"]) {
    await assert.rejects(runIsolatedWrites(root,[
      async folder=>{write(folder,"a.txt","X"); if(reason==="pointer") write(folder,".git","invalid");},
      async folder=>write(folder,reason==="conflict"?"a.txt":"b.txt","Y"),
    ],controller(),()=>{if (reason==="grant") throw new Error();},true,(_,data)=>reports.push(data)),/冲突/);
    assert.equal(git("status","--porcelain"),"");
  }
  assert.deepEqual(reports,[]);
});

test("per-node workspace changes exclude previous user edits, staged changes and unrelated files",async t=>{
  const {root,git}=fixture(t);
  write(root,"a.txt","user edit\n");
  git("add","a.txt");
  write(root,"unrelated.txt","unrelated");
  const finish=await beginNodeChanges(root);
  write(root,"a.txt","user edit\nagent edit\n");
  unlinkSync(join(root,"b.txt"));
  write(root,"new.ts","const x = 1;\n");
  write(root,"secret.key","do-not-store");
  const changes=await finish();
  assert.equal(changes.source,"workspace");
  assert.deepEqual(changes.entries.map(x=>[x.path,x.status]),[["a.txt","M"],["b.txt","D"],["new.ts","A"]]);
  assert.match(changes.entries[0].diff,/\n user edit\n\+agent edit\n/);
  assert.equal(changes.entries[0].removed,0);
  assert.ok(!JSON.stringify(changes).includes("do-not-store"));
  assert.equal(git("diff","--cached","--name-only"),"a.txt");
});

test("plain directories track exact line hunks, hidden paths and possible secrets are omitted", async t=>{
  const {root}=fixture(t,false);
  const content=Array.from({length:30},(_,i)=>String(i)).join("\n")+"\n";
  write(root,"a.txt",content);
  const finish=await beginNodeChanges(root);
  write(root,"a.txt",content.replace("\n4\n","\nfour\n").replace("\n20\n","\ntwenty\n"));
  write(root,".env","never");
  const changes=await finish();
  assert.deepEqual(changes.entries.map(e=>e.path),["a.txt"]);
  assert.match(changes.entries[0].diff,/@@ -2,7 \+2,7 @@/);
  assert.match(changes.entries[0].diff,/@@ -18,7 \+18,7 @@/);
  assert.equal(changes.entries[0].added,2);
  assert.equal(changes.entries[0].removed,2);
  const data=nodeChanges({source:"copy"},[
    {path:"a.md",after:Buffer.from("password = 'abcdefgh12345'")},
    {path:".env",after:Buffer.from("private")},
    {path:"b.md",after:Buffer.from("长".repeat(60_000))},
  ]);
  assert.deepEqual(data.entries.map(e=>e.path),["b.md"]);
  assert.equal(data.entries[0].truncated,true);
  assert.ok(Buffer.byteLength(JSON.stringify(data))<=48*1024);
  assert.doesNotMatch(JSON.stringify(data),/abcdefgh12345|private/);
});
