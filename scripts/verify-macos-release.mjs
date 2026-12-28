// Run against the *final* notarized archive on macOS. The Windows manifest job
// must receive the digest via the trusted macOS job output, not the archive.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import buildFiles from "../src/build-files.cjs";

const self = fileURLToPath(import.meta.url);
const root = fileURLToPath(new URL("../",import.meta.url));
const sha256 = data=>createHash("sha256").update(data).digest("hex");
const proofName = "macos-publisher.json";
const filename = version=>"My-Mate-ADE-"+version+"-macOS-arm64.zip";
function run(name,args) {
  const result=spawnSync(name,args,{encoding:"utf8",timeout:120000,windowsHide:true});
  if (result.status!==0) throw Error("macOS release verification failed at "+name);
  return result.stdout+"\n"+result.stderr;
}
export function checkAppleIdentity(output,expected) {
  if (!/^[A-Z0-9]{10}$/.test(expected || "") || !/^Authority=Developer ID Application: .+/m.test(output) ||
      !/^Timestamp=.+/m.test(output) || !/\bruntime\b/.test(output) ||
      /^TeamIdentifier=(.+)$/m.exec(output)?.[1] !== expected)
    throw Error("Missing Developer ID signature, timestamp, hardened runtime or expected Apple team.");
}
export function verifyMacProof(repo,version,source,pin) {
  try {
    const bytes=readFileSync(join(repo,"dist",proofName));
    if (!pin || sha256(bytes)!==pin) throw Error();
    const proof=JSON.parse(bytes.toString("utf8"));
    if (proof.version!==version || proof.file!==filename(version) || !/^[A-Z0-9]{10}$/.test(proof.team || "") ||
        proof.source_fingerprint!==source || !/^[a-f0-9]{64}$/.test(source) ||
        proof.notarized!==true || proof.developer_id!==true ||
        proof.sha256!==sha256(readFileSync(join(repo,"dist",filename(version))))) throw Error();
    return {valid:true,sha256:proof.sha256,team:proof.team,proof_sha256:pin,source_fingerprint:source};
  } catch { return {valid:false,reason:"macOS Developer ID, archive identity or notarization evidence unavailable"}; }
}

export function verifyMacArchive() {
  if (process.platform!=="darwin") throw Error("macOS is required for Apple trust assessment.");
  const version=JSON.parse(readFileSync(join(root,"package.json"),"utf8")).version;
  const file=filename(version);
  const path=join(root,"dist",file);
  const team=process.env.APPLE_TEAM_ID?.trim();
  const dir=mkdtempSync(join(tmpdir(),"ade-apple-"));
  try {
    const before=sha256(readFileSync(path));
    run("/usr/bin/ditto",["-x","-k",path,dir]);
    const bundle=join(dir,"My Mate ADE.app");
    const app=join(bundle,"Contents","Resources","app");
    const info=JSON.parse(readFileSync(join(app,"dist","build-info.json"),"utf8"));
    const fingerprint=buildFiles.sourceDigest(root).sha256;
    const runtime=buildFiles.runtimeDigest(app);
    if (existsSync(join(app,"hosted-relay.local.json")) || info.version!==version || info.source_fingerprint!==fingerprint ||
        info.runtime_fingerprint!==runtime.sha256 || info.runtime_files!==runtime.file_count)
      throw Error("Mac bundle is personal, outdated or from a different source.");
    run("/usr/bin/codesign",["--verify","--deep","--strict","--verbose=2",bundle]);
    checkAppleIdentity(run("/usr/bin/codesign",["-dv","--verbose=4",bundle]),team);
    run("/usr/bin/xcrun",["stapler","validate",bundle]);
    run("/usr/sbin/spctl",["--assess","--type","execute","--verbose=2",bundle]);
    if (sha256(readFileSync(path))!==before) throw Error("Mac archive changed during verification.");
    const bytes=JSON.stringify({version,file,team,source_fingerprint:fingerprint,sha256:before,developer_id:true,notarized:true})+"\n";
    writeFileSync(join(root,"dist",proofName),bytes);
    const pin=sha256(bytes);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT,"digest="+pin+"\n");
    console.log("Verified Apple archive. Proof SHA-256 "+pin);
  } finally { rmSync(dir,{force:true,recursive:true}); }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(resolve(process.argv[1]))===realpathSync(self)) verifyMacArchive();
