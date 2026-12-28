// Produce a standalone npm archive from exactly the SDK entry and shared
// transport. Nothing is published and npm lifecycle scripts never run.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
const root=fileURLToPath(new URL("../",import.meta.url));
const npm=process.env.npm_execpath;
if (!npm) throw Error("Use npm run sdk:pack");
const out=join(root,"dist");
const stage=mkdtempSync(join(tmpdir(),"ade-sdk-package-"));
const pkg=JSON.parse(readFileSync(join(root,"sdk/package.json"),"utf8"));
assert.equal(pkg.version,JSON.parse(readFileSync(join(root,"package.json"),"utf8")).version);
try {
  mkdirSync(out,{recursive:true});
  for (const name of ["package.json","README.md"]) copyFileSync(join(root,"sdk",name),join(stage,name));
  for (const name of ["LICENSE","NOTICE"]) copyFileSync(join(root,name),join(stage,name));
  execFileSync(process.execPath,[join(root,"node_modules/typescript/bin/tsc"),
    "--target","ES2022","--module","NodeNext","--moduleResolution","NodeNext","--types","node",
    "--strict","--skipLibCheck","--declaration","--noEmitOnError","--rootDir","src","--outDir",join(stage,"lib"),"src/sdk.ts"],
    {cwd:root,stdio:"inherit",windowsHide:true});
  const [pack]=JSON.parse(execFileSync(process.execPath,[npm,"pack","--offline","--ignore-scripts","--json","--pack-destination",out],
    {cwd:stage,encoding:"utf8",windowsHide:true}));
  assert.deepEqual(pack.files.map(file=>file.path).sort(),["package.json",...pkg.files].sort());
  assert.equal(pack.filename,"my-mate-ade-sdk-"+pkg.version+".tgz");
  const file=join(out,pack.filename);
  const sha256=createHash("sha256").update(readFileSync(file)).digest("hex");
  writeFileSync(file+".sha256",sha256+"  "+pack.filename+"\n","ascii");
  console.log(JSON.stringify({file,bytes:pack.size,integrity:pack.integrity,sha256}));
} finally {
  rmSync(stage,{recursive:true,force:true,maxRetries:5});
}
