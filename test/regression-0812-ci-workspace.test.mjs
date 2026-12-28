// Run from ADE root after build. Real local TypeScript CLI, fixture task records, no external services.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import {analyzeCiFailure,updateTeam} from "../dist/dag/team.js";
const cli=resolve("node_modules/typescript/bin/tsc");
const sha="f".repeat(40);
function writer(id,path){
  return {id,title:id,kind:"write",provider:"codex",round:1,status:"completed",
    summary:"done",instruction:"edit",depends_on:[],attempts:[],write_scope:[path],
    changes:{source:"git",entries:[{path,status:"M",added:1,removed:0}]}};
}
for(const where of ["from-root","sub-project-only","sub-project-collision","ambiguous-sub-projects"]){
  test(where,async t=>{
    const root=mkdtempSync(join(tmpdir(),"ade-ci811-test-"));
    t.after(()=>rm(root,{recursive:true,force:true,maxRetries:5}));
    const a=where==="sub-project-only"?"readme.ts":where==="ambiguous-sub-projects"?"packages/dashboard/page.ts":"page.ts";
    const b="packages/checkout/page.ts";
    mkdirSync(join(root,"packages/checkout"),{recursive:true});
    mkdirSync(join(root,"packages/dashboard"),{recursive:true});
    writeFileSync(join(root,a),"export const valid: number = 7;\n");
    writeFileSync(join(root,b),"export const wrong: number = 'bad';\n");
    const cwd=where==="from-root"?root:join(root,"packages/checkout");
    const result=spawnSync(process.execPath,[cli,"--noEmit","--pretty","false","--skipLibCheck","--target","es2022",cwd===root?b:"page.ts"],{cwd,windowsHide:true,encoding:"utf8"});
    assert.match(result.stdout,/error TS2322/);
    const input={check_name:"typecheck",check_sha:sha,head_sha:sha,raw_log:result.stdout.trim()};
    const graph={round:1,phase:"ready",orchestration:"dag",criteria:[],versions:[],steps:[writer("A",a),writer("B",b)]};
    if(where==="sub-project-collision"){
      const withDir={...input,working_directory:"packages\\checkout"};
      assert.deepEqual(analyzeCiFailure(graph,withDir).responsible_nodes.map(n=>n.id),["B"]);
      assert.deepEqual(updateTeam(graph,{action:"ci_rework",...withDir,node_ids:["B"]}).steps.filter(n=>n.status==="pending").map(n=>n.id),["B"]);
      assert.throws(()=>updateTeam(graph,{action:"ci_rework",...withDir,node_ids:["A"]}));
    }
    const analysis=analyzeCiFailure(graph,input);
    const choices=analysis.ambiguous_files?.flatMap(x=>x.paths) || [];
    const ids=analysis.responsible_nodes.map(n=>n.id);
    const pending=analysis.can_rework?updateTeam(graph,{action:"ci_rework",...input,node_ids:ids}).steps.filter(s=>s.status==="pending").map(s=>s.id):[];
    console.log(JSON.stringify({where,a,b,diagnostic:input.raw_log,canApply:analysis.can_rework,ids,pending,choices}));
    if(!analysis.can_rework)assert.ok(choices.includes(a)&&choices.includes(b),"ambiguous paths require manual confirmation");
    else assert.deepEqual(pending,["B"],"Only the failing checkout package, or an explicit choice, is appropriate");
  });
}

test("nested working_directory preserves repo-relative annotations without double-prefixing",()=>{
  const graph={round:1,phase:"ready",orchestration:"dag",criteria:[],versions:[],steps:[
    writer("A","packages/checkout/page.ts"),
    writer("B","packages/checkout/packages/checkout/page.ts"),
  ]};
  const base={check_name:"typecheck",check_sha:sha,head_sha:sha,working_directory:"packages/checkout"};
  const shortTs="page.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.";
  const ghaAnno="::error file=packages/checkout/page.ts,line=1,col=14::error TS2322: Type 'string' is not assignable to type 'number'.";
  for(const raw_log of [shortTs, ghaAnno, shortTs+"\n"+ghaAnno]){
    const res=analyzeCiFailure(graph,{...base,raw_log});
    assert.equal(res.can_rework,true,raw_log);
    assert.deepEqual(res.responsible_nodes.map(n=>n.id),["A"],raw_log);
  }
  const amb=analyzeCiFailure(graph,{...base,raw_log:"FAIL packages/checkout/page.ts:7 expected true"});
  assert.equal(amb.can_rework,false);
  assert.deepEqual(amb.ambiguous_files,[{file:"packages/checkout/page.ts",paths:["packages/checkout/page.ts","packages/checkout/packages/checkout/page.ts"]}]);
});
