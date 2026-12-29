import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {createHash} from "node:crypto";
import {mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {checkAppleIdentity, verifyMacProof} from "../scripts/verify-macos-release.mjs";
import { verifyDistribution } from "../scripts/verify-distribution.mjs";
import { generateManifests } from "../scripts/generate-manifests.mjs";
import { writeReleaseManifest } from "../scripts/build-release.mjs";
import { auditArtifactChecksums } from "../scripts/audit-release-pack.mjs";
const sha = text=>createHash("sha256").update(text).digest("hex");

test("SDK release checks bind the delivered tarball to the host code and both checksum inventories", t=>{
  const dir=mkdtempSync(join(tmpdir(),"ade-sdk-inventory-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:4}));
  for (const folder of ["sdk","package/lib","dist"]) mkdirSync(join(dir,folder),{recursive:true});
  const version="1.2.3", file="my-mate-ade-sdk-"+version+".tgz";
  writeFileSync(join(dir,"package.json"),JSON.stringify({version,name:"my-mate-ade"}));
  const entries={
    "package.json":["sdk/package.json",JSON.stringify({version,name:"@my-mate-ade/sdk"})],
    "LICENSE":["LICENSE","Apache-2.0"], "NOTICE":["NOTICE","My Mate ADE"], "README.md":["sdk/README.md","SDK notes"],
    "lib/sdk.d.ts":[null,"export declare class ADEClient {}"],
    "lib/sdk.js":["dist/sdk.js","export class ADEClient {}"],
    "lib/task-client.js":["dist/task-client.js","export const transport=1;"]
  };
  for(const [name,[dest,content]] of Object.entries(entries)) {
    writeFileSync(join(dir,"package",name),content);
    if (dest) writeFileSync(join(dir,dest),content);
  }
  const dist=join(dir,"dist"), archive=join(dist,file);
  const tarBin = process.platform === "win32" ? join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
  const pack=()=>{
    execFileSync(tarBin,["-czf",archive,...Object.keys(entries).map(name=>"package/"+name)],{cwd:dir,windowsHide:true});
    const hash=sha(readFileSync(archive));
    writeFileSync(archive+".sha256",hash+"  "+file+"\n");
    return hash;
  };
  const digest=pack();
  assert.deepEqual(verifyDistribution(dir,dist).verified,["node-sdk"]);
  assert.equal(generateManifests({repoRoot:dir,verifyBuilds:true}).sumsCount,1);
  assert.equal(readFileSync(join(dist,"SHA256SUMS.txt"),"utf8").trim(),digest+"  "+file);
  const {manifest}=writeReleaseManifest(dir);
  assert.equal(manifest.artifacts[0].sha256,digest);
  assert.equal(auditArtifactChecksums(dir,version,{verifyBuilds:true}).ok,true);
  writeFileSync(join(dir,"package/lib/task-client.js"),"export const transport=2;");
  pack();
  assert.throws(()=>verifyDistribution(dir,dist),/task-client/);
  assert.equal(auditArtifactChecksums(dir,version,{verifyBuilds:true}).ok,false);
});

test("Apple trust assessment requires the release publisher, timestamp and runtime",()=>{
  const team="EXAMPLE123";
  const output="Authority=Developer ID Application: Test company\nTeamIdentifier="+team+"\nTimestamp=December 26\nCodeDirectory flags=0x10000(runtime)\n";
  assert.doesNotThrow(()=>checkAppleIdentity(output,team));
  for (const wrong of ["Authority=","Timestamp=","runtime",team])
    assert.throws(()=>checkAppleIdentity(output.replace(wrong,""),team));
});

test("macOS approval must come from the trusted build job and match the actual archive and source",t=>{
  const dir=mkdtempSync(join(tmpdir(),"ade-mac-proof-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  mkdirSync(join(dir,"dist"));
  const version="1.2.3", source=sha("source"), file="My-Mate-ADE-"+version+"-macOS-arm64.zip";
  const proof={team:"EXAMPLE123",file,version,sha256:sha("example"),source_fingerprint:source,notarized:true,developer_id:true};
  const json=JSON.stringify(proof);
  const target=join(dir,"dist",file), meta=join(dir,"dist","macos-publisher.json");
  writeFileSync(target,"example"); writeFileSync(meta,json);
  assert.equal(verifyMacProof(dir,version,source).valid,false);
  assert.equal(verifyMacProof(dir,version,source,sha(json)).valid,true);
  assert.equal(verifyMacProof(dir,version,sha("other source"),sha(json)).valid,false);
  writeFileSync(meta,json+"\n");
  assert.equal(verifyMacProof(dir,version,source,sha(json)).valid,false);
  writeFileSync(meta,json); writeFileSync(target,"changed");
  assert.equal(verifyMacProof(dir,version,source,sha(json)).valid,false);
});

test("native iOS target, standalone SDK and Android use the desktop release version",()=>{
  const {version}=JSON.parse(readFileSync("package.json","utf8"));
  const project=readFileSync("ios/MyMateADE.xcodeproj/project.pbxproj","utf8");
  const sdk=JSON.parse(readFileSync("sdk/package.json","utf8"));
  const [maj=0,min=0,pat=0]=version.replace(/-.*$/,"").split(".").map(n=>Number.parseInt(n,10)||0);
  const build=maj===0&&min===8?Math.max(48,31+pat):Math.max(49,maj*10000+min*100+pat);
  assert.equal(sdk.version,version);
  assert.equal(project.split("MARKETING_VERSION = "+version+";").length,3);
  assert.equal(project.split("CURRENT_PROJECT_VERSION = "+build+";").length,3);
  for (const file of ["Client","Models","Channel","WebSocket","MyMateADEApp","QRScanner","Vault"])
    assert.ok(project.includes(file+".swift in Sources"));
  const icon=readFileSync("ios/MyMateADE/Assets.xcassets/AppIcon.appiconset/AppIcon.png");
  assert.equal(icon.readUInt32BE(16),1024);
  assert.equal(icon.readUInt32BE(20),1024);
  assert.equal(icon[25],2);
  assert.equal(readFileSync("ios/MyMateADE/Info.plist","utf8").includes("NSAllowsArbitraryLoads"),false);
});
