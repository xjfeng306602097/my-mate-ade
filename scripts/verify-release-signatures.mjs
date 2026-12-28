#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const base = fileURLToPath(new URL("../",import.meta.url));
const regular = file=>existsSync(file) && lstatSync(file).isFile() && lstatSync(file).size>2048;
const digest = s=>String(s || "").replace(/[:\s]/g,"").toLowerCase();
const invalid = reason=>({valid:false,reason});
const run=(cmd,args)=>execFileSync(cmd,args,{stdio:["ignore","pipe","pipe"],encoding:"utf8",windowsHide:true,timeout:120000});

export function androidSigner(proof,badging,version) {
  const certs=[...proof.matchAll(/^Signer #\d+ certificate SHA-256 digest:\s*([a-f0-9]+)\s*$/gmi)];
  if (!/^Verifies\r?$/m.test(proof) || !/^Verified using v[23] scheme .*: true\r?$/m.test(proof) ||
      !/^Number of signers: 1\r?$/m.test(proof) || certs.length!==1 || certs[0][1].length!==64)
    return invalid("Android signature verification failed");
  if (!/^Signer #1 certificate DN: .+/m.test(proof) || /\bAndroid Debug\b/i.test(proof) ||
      !badging.startsWith("package: name='com.mymate.ade' ") ||
      !badging.split(/\r?\n/)[0].includes("versionName='"+version+"'") ||
      /^application-debuggable/m.test(badging))
    return invalid("Android debug key, debug build, unexpected version or application ID");
  return {valid:true,sha256:digest(certs[0][1])};
}

export function verifyAndroid(file,version,env=process.env) {
  if (!regular(file)) return invalid("No Android release APK");
  const win=process.platform==="win32";
  const sdk=env.ANDROID_HOME || env.ANDROID_SDK_ROOT || join(homedir(),win?"AppData/Local/Android/Sdk":
    process.platform==="darwin"?"Library/Android/sdk":"Android/Sdk");
  const tools=join(sdk,"build-tools","35.0.0");
  const java=env.JAVA_HOME?join(env.JAVA_HOME,"bin",win?"java.exe":"java"):"java";
  try {
    const proof=run(java,["-jar",join(tools,"lib","apksigner.jar"),"verify","--verbose","--print-certs",file]);
    const info=run(join(tools,win?"aapt2.exe":"aapt2"),["dump","badging",file]);
    return androidSigner(proof,info,version);
  } catch {return invalid("Cannot verify release APK with Build Tools 35.0.0");}
}

function verifyWindows(setup,zip,apk) {
  if (!regular(setup) || !regular(zip)) return invalid("Missing Windows installer or portable ZIP");
  if (process.platform!=="win32") return invalid("Authenticode requires a Windows verification host");
  try {
    return JSON.parse(run("powershell.exe",["-NoLogo","-NoProfile","-NonInteractive","-ExecutionPolicy","Bypass",
      "-File",join(base,"scripts","verify-windows-release.ps1"),"-Setup",setup,"-Archive",zip,
      ...(regular(apk)?["-Companion",apk]:[])]));
  } catch {return invalid("Windows signature, timestamp, common publisher or bundled APK check failed");}
}

// Certificates are public fingerprints from a trusted source, independent
// of the artifacts and their checksum files. No private keys are needed.
export function publisherChecks(windows,android,env={}) {
  const issues=[];
  for (const [name,proof,pin] of [["Windows",windows,env.WINDOWS_CERT_SHA256],
    ["Android",android,env.ANDROID_RELEASE_CERT_SHA256]]) {
    if (!proof?.valid) issues.push(proof?.reason || name+" identity unverified");
    const expected=digest(pin);
    if (!/^[a-f0-9]{64}$/.test(expected) || /^0+$/.test(expected)) issues.push("Missing "+name+" certificate pin");
    else if (proof?.valid && expected!==proof.sha256) issues.push(name+" certificate pin mismatch");
  }
  if (windows?.valid && (!windows.companion || !windows.payload || windows.executables!==5 || !windows.timestamped))
    issues.push("Windows payload verification incomplete");
  return issues;
}

export function releaseSignatures(root=base,env=process.env) {
  const {version}=JSON.parse(readFileSync(join(root,"package.json"),"utf8"));
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error("Unsupported release version");
  const prefix=join(root,"dist","My-Mate-ADE-"+version+"-");
  const apk=prefix+"release.apk";
  const windows=verifyWindows(prefix+"Windows-x64-Setup.exe",prefix+"Windows-x64.zip",apk);
  const android=verifyAndroid(apk,version,env);
  const issues=publisherChecks(windows,android,env);
  if (existsSync(prefix+"debug.apk") || existsSync(prefix+"debug.apk.sha256"))
    issues.push("Debug artifacts must be kept outside the public release");
  return {version,windows,android,issues,ok:issues.length===0};
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1])===realpathSync(fileURLToPath(import.meta.url))) {
  const result=releaseSignatures();
  console.log(JSON.stringify(result,null,2));
  if (!result.ok) process.exitCode=1;
}
