import assert from "node:assert/strict";
import {test} from "node:test";
import {execFileSync} from "node:child_process";
import {publicSourceIssues} from "../scripts/release-preflight.mjs";
import {androidSigner, publisherChecks, releaseSignatures} from "../scripts/verify-release-signatures.mjs";
import {mkdtempSync,readFileSync,writeFileSync,mkdirSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";

const sha="12".repeat(32), apk="34".repeat(32);
const windows={valid:true,sha256:sha,executables:5,payload:true,companion:true,timestamped:true};
const android={valid:true,sha256:apk};
const pins={WINDOWS_CERT_SHA256:sha,ANDROID_RELEASE_CERT_SHA256:apk};
test("independent release identity requires pinned publishers, complete timestamped Windows payload and matching Android app",()=>{
  assert.deepEqual(publisherChecks(windows,android,pins),[]);
  for (const change of [{valid:false},{timestamped:false},{executables:4},{payload:false},{companion:false},{sha256:apk}])
    assert.ok(publisherChecks({...windows,...change},android,pins).length);
  assert.ok(publisherChecks(windows,android,{}).length);
  assert.ok(publisherChecks(windows,{...android,sha256:sha},pins).length);
  assert.ok(publisherChecks(windows,{valid:false},pins).length);
});
test("a debug key or debug application ID cannot qualify as an Android release",()=>{
  const ok="Verifies\nVerified using v2 scheme (APK Signature Scheme v2): true\nNumber of signers: 1\n"+
    "Signer #1 certificate DN: CN=Example\nSigner #1 certificate SHA-256 digest: "+apk+"\n";
  const good="package: name='com.mymate.ade' versionCode='50' versionName='0.8.19'\n";
  assert.deepEqual(androidSigner(ok,good,"0.8.19"),android);
  for(const proof of [ok.replace("Example","Android Debug"),ok.replace(": true",": false"),ok.replace(": 1",": 2"),ok+ok])
    assert.equal(androidSigner(proof,good,"0.8.19").valid,false);
  for(const bad of [good+"application-debuggable\n",good.replace("ade","ade.e2e"),good.replace("0.8.19","0.8.19-debug")])
    assert.equal(androidSigner(ok,bad,"0.8.19").valid,false);
});
test("filenames, secret presence and checksums alone do not prove public signing",t=>{
  const root=mkdtempSync(join(tmpdir(),"ade-publisher-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,"dist"));
  writeFileSync(join(root,"package.json"),JSON.stringify({version:"0.8.19"}));
  for(const name of ["Windows-x64-Setup.exe","Windows-x64.zip","release.apk","debug.apk.sha256"])
    writeFileSync(join(root,"dist","My-Mate-ADE-0.8.19-"+name),"fixture");
  const report=releaseSignatures(root,{...pins,HAS_WIN_SIGN:"true",WINDOWS_CERT_PFX_B64:"faux",ANDROID_RELEASE_KEYSTORE:"ignored"});
  assert.equal(report.ok,false);
  assert.equal(report.windows.valid,false);
  assert.equal(report.android.valid,false);
  assert.ok(report.issues.some(i=>i.includes("Debug artifacts")));
  assert.doesNotMatch(JSON.stringify(report),/faux|ignored/);
});

test("public release checks the real revision, excludes only unstaged generated manifests and fails on a shallow checkout",t=>{
  const scratch=mkdtempSync(join(tmpdir(),"ade-public-revision-"));
  t.after(()=>rmSync(scratch,{recursive:true,force:true,maxRetries:4}));
  const src=join(scratch,"src"), repo=join(scratch,"partial");
  const manifest="packaging/scoop/my-mate-ade.json";
  mkdirSync(join(src,"packaging/scoop"),{recursive:true});
  const git=(...cmd)=>execFileSync("git",cmd,{cwd:src,windowsHide:true,encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
  git("init","--quiet");
  writeFileSync(join(src,manifest),"initial\n");
  git("add",manifest);
  git("-c","user.name=Fixture","-c","user.email=test@example.invalid","-c","commit.gpgSign=false","commit","-m","test");
  const record={source_commit:git("rev-parse","HEAD"),source_dirty:false};
  assert.deepEqual(publicSourceIssues(src,record),[]);
  assert.ok(publicSourceIssues(src,{...record,source_commit:"other"}).length);
  git("clone","--quiet","--depth","1","--no-local",src,repo);
  assert.match(publicSourceIssues(repo,record).join(),/full checkout/);
  writeFileSync(join(src,manifest),"fresh package\n");
  assert.deepEqual(publicSourceIssues(src,record),[]);
  git("add",manifest);
  assert.ok(publicSourceIssues(src,record).length);
  git("restore","--staged",manifest);
  writeFileSync(join(src,"unexpected.txt"),"new input");
  assert.ok(publicSourceIssues(src,record).length);
});

test("the headless build context includes each fingerprinted build script, including publisher checks",()=>{
  const manifest=readFileSync(new URL("../src/build-files.cjs",import.meta.url),"utf8");
  const inputs=new Set([...manifest.matchAll(/"(scripts\/[^"]+)"/g)].map(match=>match[1]));
  assert.ok(inputs.has("scripts/verify-release-signatures.mjs"));
  const include=new Set(readFileSync(new URL("../.dockerignore",import.meta.url),"utf8").split(/\r?\n/));
  for (const path of inputs) assert.ok(include.has("!"+path),path+" missing from Docker context");
});
