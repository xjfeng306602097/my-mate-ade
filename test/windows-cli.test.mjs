import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

test("Windows portable CLI preserves the caller, literal argv, standard input and exit status", {
  skip: process.platform !== "win32",
}, t => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-cli-entry-")));
  t.after(() => rmSync(base, {recursive:true,force:true,maxRetries:5}));
  const root = join(base,"My Mate 测试 & CLI");
  const scripts = join(root,"resources","app","scripts");
  const cli = join(root,"ade.exe");
  mkdirSync(scripts,{recursive:true});
  const csc = join(process.env.SystemRoot,"Microsoft.NET","Framework64","v4.0.30319","csc.exe");
  execFileSync(csc,["/nologo","/target:exe","/platform:x64","/optimize+","/out:"+cli,
    resolve("scripts/windows-cli.cs")],{windowsHide:true});
  const invoke = args => spawnSync(cli,args,{
    cwd:base,input:"示例 input\n",encoding:"utf8",windowsHide:true,timeout:120000,
  });
  // An incomplete install must not run the first matching file on PATH or in cwd.
  const incomplete = invoke([]);
  assert.ifError(incomplete.error);
  assert.equal(incomplete.status,2,incomplete.stderr);
  copyFileSync(process.execPath,join(root,"My Mate ADE.exe"));
  writeFileSync(join(scripts,"ade-cli.mjs"),[
    'import {readFileSync} from "node:fs";',
    'console.log(JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),',
    '  node:process.env.ELECTRON_RUN_AS_NODE,input:readFileSync(0,"utf8")}));',
    'process.exitCode=37;',
  ].join("\n"));
  const argv = ["run", "a b", "中文 · 配额", "C:\\with spaces\\", 'a\\"b"', "", "a & b", "%PATH%", "|<>^", "--json"];
  const result = invoke(argv);
  assert.ifError(result.error);
  assert.equal(result.status,37,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),{args:argv,cwd:base,node:"1",input:"示例 input\n"});
});
