import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { TurnCheckpoints } from "../dist/turn-checkpoints.js";

const sid="ade_"+"1".repeat(64);
function fixture(t) {
  const dir=realpathSync.native(mkdtempSync(join(tmpdir(),"ade-ignored-0810-")));
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:6}));
  const root=join(dir,"project"), data=join(dir,"data");
  mkdirSync(root);
  const git=(...args)=>execFileSync("git",args,{cwd:root,windowsHide:true,encoding:"utf8"});
  git("init","-q");
  const store=new TurnCheckpoints(data);
  const capture=()=>store.capture(sid,1,"ws",root);
  const preview=()=>store.previewRewind(sid,1,"ws",root);
  const apply=token=>store.restoreToCheckpoint(sid,1,"ws",root,token);
  const checkpoint=join(data,"turn-checkpoints",sid,"1.json");
  return {root,git,store,checkpoint,preview,capture,apply};
}

for(const scenario of ["unignore","stage","folder","legacy","new","reverse","info-exclude","mixed"]) {
  test("joint rewind checks historical Git visibility: "+scenario, {timeout:30000}, t=>{
    const {root,git,checkpoint,capture,preview,apply}=fixture(t);
    const rules=join(root,".gitignore");
    const folder=scenario==="folder"||scenario==="mixed";
    const relative=folder?"outputs/private.bin":"notes.bin";
    const file=join(root,relative);
    if(folder)mkdirSync(join(root,"outputs"));
    if(scenario==="mixed"){
      writeFileSync(join(root,"outputs/public.txt"),"unchanged");
      git("add","outputs/public.txt");
    }
    const settings=scenario==="info-exclude"?join(root,".git/info/exclude"):rules;
    const visible=["new","legacy","reverse"].includes(scenario);
    writeFileSync(settings,visible?"# empty\n":scenario==="folder"?"outputs/\n":relative+"\n");
    const bytes=Buffer.from([12,0,99,32,255]);
    if(!["new","legacy"].includes(scenario)) writeFileSync(file,bytes);
    const original=capture();
    assert.equal(original?.complete,true,original?.degrade_reason);
    if(!visible){
      assert.equal(Object.hasOwn(original.files,relative),false);
      assert.ok(original.ignored_paths.length);
      assert.ok(original.ignored_paths.every(k=>/^[a-f0-9]{64}$/.test(k)));
      assert.equal(JSON.stringify(original).includes("private.bin"),false);
    }
    if(scenario==="legacy"){
      delete original.ignored_paths;
      writeFileSync(checkpoint,JSON.stringify(original));
    }
    if(scenario==="stage")git("add","-f","--",relative);
    else if(scenario==="reverse")writeFileSync(rules,relative+"\n");
    else if(visible)writeFileSync(file,bytes);
    else writeFileSync(settings,"# now visible\n");
    const beforeIndex=git("ls-files","--stage","-z");
    const listing=readdirSync(root,{recursive:true}).sort();
    const rulesBefore=readFileSync(settings,"utf8");
    const result=preview();
    if(scenario==="new"){
      assert.equal(result.checkpoint_complete,true,result.degrade_reason);
      assert.deepEqual(result.file_diffs.map(d=>[d.path,d.status]),[[relative,"added_since"]]);
      apply(result.preview_token);
      assert.equal(existsSync(file),false);
    }else{
      assert.equal(result.checkpoint_complete,false);
      assert.equal(result.preview_token,null);
      assert.match(result.degrade_reason,/忽略/);
      assert.deepEqual(result.file_diffs,[]);
      assert.throws(()=>apply("invalid"),{status:409});
      assert.deepEqual(readdirSync(root,{recursive:true}).sort(),listing);
      assert.deepEqual(readFileSync(file),bytes);
    }
    assert.equal(git("ls-files","--stage","-z"),beforeIndex);
    assert.equal(readFileSync(settings,"utf8"),rulesBefore);
  });
}

test("files absent from the old ignored set can still be restored or removed normally",async t=>{
  const {root,git,capture,preview,apply}=fixture(t);
  const file=join(root,"tracked.txt");
  writeFileSync(file,"original");
  git("add","tracked.txt");
  writeFileSync(join(root,".gitignore"),"*.txt\n");
  writeFileSync(join(root,"ignored.txt"),"preserve");
  const original=capture();
  assert.ok(original.files["tracked.txt"]);
  writeFileSync(file,"changed");
  writeFileSync(join(root,"fresh.md"),"new");
  const p=preview();
  assert.ok(p.preview_token);
  apply(p.preview_token);
  assert.equal(readFileSync(file,"utf8"),"original");
  assert.equal(readFileSync(join(root,"ignored.txt"),"utf8"),"preserve");
  assert.equal(existsSync(join(root,"fresh.md")),false);
});
