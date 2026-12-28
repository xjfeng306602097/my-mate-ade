import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { detectTests, runTeamTest, validRunner } from "../dist/dag/team-test.js";
import { createTeam } from "../dist/dag/team.js";
import { runIsolatedWrites, MergeConflict } from "../dist/dag/isolated-writes.js";
import { mergeTextVersions } from "../dist/dag/node-changes.js";
globalThis.window = { mate: {} };
const { teamOptions, teamSetup } = await import("../web/team.js");

const rootFor=t=>{
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),"ade-050-")));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}));
  return root;
};
const signal=new AbortController().signal;
const run=(root,runner)=>runTeamTest(root,signal,runner);

test("desktop and mobile use the same capability-gated runner and concurrency options",()=>{
  const lead={provider:"codex"};
  const ctx={lead,workspace:"test",teamAuto:true,teamReview:true,parallel:true,limits:true,canTest:true};
  const markup=teamSetup(ctx);
  assert.match(markup,/name="parallelism"/);
  assert.match(markup,/name="testRunner"/);
  const chosen={parallelism:"5",test:true,testRunner:"go"};
  const options=teamOptions(ctx,chosen);
  assert.equal(options.parallelism,5);
  assert.equal(options.testRunner,"go");
  const team=createTeam("inspect",lead,options);
  assert.equal(team.parallelism,5);
  assert.equal(team.testRunner,"go");
  assert.equal(teamOptions(ctx,{...chosen,reviewPolicy:"all"}).parallelism,1);
  assert.equal(teamOptions({...ctx,canTest:false},chosen).testRunner,undefined);
  const legacy=teamOptions({...ctx,limits:false},chosen);
  assert.equal(legacy.testRunner,undefined);
  assert.equal(legacy.parallelism,undefined);
  for (const parallelism of ["8",1.5,0,9]) assert.throws(()=>createTeam("inspect",lead,{...options,parallelism}),{status:400});
  for (const testRunner of ["constructor","__proto__","npm run unknown",null]) {
    assert.equal(validRunner(testRunner),false);
    assert.throws(()=>createTeam("inspect",lead,{...options,testRunner}),{status:400});
  }
});

test("excluded browser profile content cannot be copied, recreated, or published by plain-folder workers",async t=>{
  const root=rootFor(t), profile="preview-browser-temp";
  mkdirSync(join(root,profile,"edge","Default"),{recursive:true});
  writeFileSync(join(root,profile,"edge","Default","Vpn Tokens"),"private");
  const job=async folder=>{
    assert.notEqual(folder,root);
    mkdirSync(join(folder,profile));
    writeFileSync(join(folder,profile,"data.txt"),"must not publish");
  };
  await assert.rejects(runIsolatedWrites(root,[job,async folder=>writeFileSync(join(folder,"other.md"),"new")],
    signal,undefined,true),/冲突/);
  assert.equal(readFileSync(join(root,profile,"edge","Default","Vpn Tokens"),"utf8"),"private");
  assert.throws(()=>readFileSync(join(root,"other.md")),{code:"ENOENT"});
  assert.throws(()=>readFileSync(join(root,profile,"data.txt")),{code:"ENOENT"});
});

test("four isolated writers publish disjoint edits to one CRLF file in one batch",async t=>{
  const root=rootFor(t), path="index.txt", source="A\r\nB\r\nC\r\nD";
  writeFileSync(join(root,path),source);
  const receipts=[];
  const writers=[..."ABCD"].map(c=>async folder=>{
    assert.notEqual(folder,root);
    assert.equal(readFileSync(join(folder,path),"utf8"),source);
    writeFileSync(join(folder,path),source.replace(c,c.toLowerCase()));
  });
  assert.ok(await runIsolatedWrites(root,writers,signal,undefined,true,(i,r)=>receipts[i]=r));
  assert.equal(readFileSync(join(root,path),"utf8"),source.toLowerCase());
  assert.equal(receipts.length,4);
  assert.ok(receipts.every(r=>r.entries.length===1&&r.entries[0].added===1&&r.entries[0].removed===1));
});

test("conflicting edits identify their participants without publishing unrelated changes or sensitive paths",async t=>{
  const root=rootFor(t), path="private.txt";
  writeFileSync(join(root,path),"first\nsecond");
  writeFileSync(join(root,"other.txt"),"unchanged");
  const write=(file,text)=>async folder=>writeFileSync(join(folder,file),text);
  await assert.rejects(runIsolatedWrites(root,[write(path,"a\nsecond"),write("other.txt","changed"),write(path,"b\nsecond")],
    signal,undefined,true),error=>{
    assert.ok(error instanceof MergeConflict);
    assert.deepEqual(error.affected,[0,2]);
    const info=error.describe([{title:"alpha"},{title:"beta"},{title:"gamma"}]);
    assert.match(info,/alpha.*gamma.*1 个文件/);
    assert.doesNotMatch(info,/private|beta/);
    return true;
  });
  assert.equal(readFileSync(join(root,path),"utf8"),"first\nsecond");
  assert.equal(readFileSync(join(root,"other.txt"),"utf8"),"unchanged");
  const merge=(base,...versions)=>mergeTextVersions(Buffer.from(base),versions.map(v=>Buffer.from(v)))?.toString();
  assert.equal(merge("A\nB","first\nA\nB","second\nA\nB"),undefined);
  assert.equal(merge("A\nB","first\nA\nB","first\nA\nB"),"first\nA\nB");
  assert.equal(merge("A\nB","C\nB","A\n\0"),undefined);
  assert.equal(merge("A\nB","C\nB",Buffer.from([255])),undefined);
});

test("mixed project tools use deterministic detection, no parent fallback or custom commands",async t=>{
  const root=rootFor(t);
  for (const name of ["go.mod","Cargo.toml","pom.xml","App.csproj","pytest.ini"]) writeFileSync(join(root,name),"");
  assert.deepEqual(detectTests(root),["go","cargo","maven","dotnet","pytest","python"]);
  mkdirSync(join(root,"nested"));
  assert.deepEqual(detectTests(join(root,"nested")),[]);
  assert.equal((await run(root,"npm")).passed,false);
  assert.equal((await run(root,"go; echo injected")).passed,false);
});

test("real Python unittest rejects empty, skipped and failing test suites",async t=>{
  const root=rootFor(t);
  mkdirSync(join(root,"tests"));
  const file=join(root,"tests","test_example.py");
  const suite="import unittest\nclass Example(unittest.TestCase):\n    def test_case(self):\n        ";
  writeFileSync(file,suite+"self.assertEqual(1,1)");
  const ok=await run(root);
  if (ok.output.startsWith("未在电脑上找到")) return t.skip(ok.output);
  assert.ok(ok.passed,ok.output);
  for(const content of ["",suite+"self.assertEqual(1,2)",suite+"self.skipTest('not ready')"]) {
    writeFileSync(file,content);
    const result=await run(root,"python");
    assert.equal(result.passed,false,result.output);
  }
});

test("real Go tests run offline and require a passing test", {timeout:125_000},async t=>{
  const root=rootFor(t);
  writeFileSync(join(root,"go.mod"),"module example.invalid/test\n\ngo 1.18\n");
  writeFileSync(join(root,"example_test.go"),'package example\nimport "testing"\nfunc TestExample(t *testing.T) {}\n');
  const ok=await run(root,"go");
  if (ok.output.startsWith("未在电脑上找到")) return t.skip(ok.output);
  assert.ok(ok.passed,ok.output);
});
