// Verify package identity before producing any downloadable checksums. Matching
// filenames and sidecars alone cannot distinguish two builds of the same version.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import buildFiles from "../src/build-files.cjs";
import { checkPackagedBuild, clientInfo, clientScript, runtimeModules } from "./build-info.mjs";
import { getReleaseArtifacts, readZipFileMap, verifyDualTargetParity } from "./build-release.mjs";

const tarBin = process.platform === "win32"
  ? join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe")
  : "tar";

// Read members without extracting them. A valid digest next to an old SDK is
// insufficient when the host and SDK changed without a version bump.
export function verifySdkArchive(repo, archive, version) {
  const tar = (...args) => execFileSync(tarBin, args, {maxBuffer:1024*1024, windowsHide:true, timeout:15000});
  const members = tar("-tzf", archive).toString("utf8").split(/\r?\n/).filter(Boolean).sort();
  const expected = new Map([
    ["package/LICENSE", "LICENSE"], ["package/NOTICE", "NOTICE"], ["package/README.md", "sdk/README.md"],
    ["package/lib/sdk.d.ts", null], ["package/lib/sdk.js", "dist/sdk.js"],
    ["package/lib/task-client.js", "dist/task-client.js"], ["package/package.json", "sdk/package.json"],
  ]);
  if (JSON.stringify(members) !== JSON.stringify([...expected.keys()].sort()))
    throw Error("Unexpected SDK archive contents.");
  for (const [name, source] of expected) {
    const bytes = tar("-xOzf",archive,name);
    if (!bytes.length || (source && !bytes.equals(readFileSync(join(repo, source)))))
      throw Error("SDK archive differs from this build: " + name);
    if (name === "package/package.json") {
      const pkg = JSON.parse(bytes.toString("utf8"));
      if (pkg.version !== version || pkg.name !== "@my-mate-ade/sdk") throw Error("SDK package identity mismatch.");
    }
  }
}

function linuxRuntime(repo,archive) {
  const prefix="./resources/app/";
  const tar=(args,limit)=>execFileSync(tarBin,args,{maxBuffer:limit,windowsHide:true,timeout:120000});
  // No archive member is extracted into the checkout. The stamp supplies
  // lengths only. The names, bytes and final digest come from the actual tar.
  const paths=tar(["-tzf",archive],2*1024*1024).toString("utf8").split(/\r?\n/).filter(Boolean);
  const entries=paths.filter(name=>name.startsWith(prefix)).map(name=>name.slice(prefix.length));
  if (paths.some(path=>/(?:^|\/)hosted-relay\.local\.json$/i.test(path)) ||
      new Set(entries).size!==entries.length || entries.filter(name=>name==="dist/build-info.json").length!==1)
    throw Error("Invalid or private Linux package contents.");
  const manifest=tar(["-xOzf",archive,prefix+"dist/build-info.json"],128*1024);
  const sizes=JSON.parse(manifest.toString("utf8")).runtime_sizes;
  const members=entries.filter(buildFiles.runtimeFile);
  if (!sizes || typeof sizes!=="object" || Array.isArray(sizes) || members.length!==Object.keys(sizes).length ||
      members.length>512 || runtimeModules.some(file=>!members.includes(file)))
    throw Error("Linux runtime inventory is missing or incomplete.");
  let total=0;
  for (const name of members) {
    if (!/^[a-z0-9_./@-]+$/i.test(name) || name.includes("..") || !Object.hasOwn(sizes,name) ||
        !Number.isSafeInteger(sizes[name]) || sizes[name]<0 || (total+=sizes[name])>64*1024*1024)
      throw Error("Invalid Linux runtime entry.");
  }
  const data=tar(["-xOzf",archive,...members.map(n=>prefix+n)],total+1);
  if (data.length!==total) throw Error("Linux package runtime lengths differ from manifest.");
  const files=new Map([["dist/build-info.json",manifest]]);
  let offset=0;
  for (const name of members) {
    files.set(name,data.subarray(offset,offset+sizes[name]));
    offset+=sizes[name];
  }
  checkPackagedBuild(repo,members,name=>files.get(name),"dist/build-info.json");
}

export function verifyDistribution(repoRoot, dir, { strict = false } = {}) {
  const info = clientInfo(repoRoot);
  const targets = getReleaseArtifacts(info.version);
  const paths = new Map();
  for (const item of targets) {
    const file = join(dir,item.filename);
    if (existsSync(file)) paths.set(item.id,file);
    else if ((strict && item.required) || existsSync(file+".sha256"))
      throw Error("Missing archive for build verification: " + item.filename);
  }
  const win = paths.get("windows-x64");
  const setup = paths.get("windows-x64-setup");
  if (setup && (!win || !readFileSync(setup).includes(readFileSync(win))))
    throw Error("Setup.exe payload differs from the selected Windows ZIP.");
  if (win && readZipFileMap(win,"ade.exe").get("ade.exe")?.subarray(0,2).toString("ascii")!=="MZ")
    throw Error("Windows portable archive is missing its CLI executable.");
  const checkWeb = (bytes, label) => {
    if (bytes?.toString("utf8") !== clientScript(info)) throw Error(label + " client source fingerprint mismatch");
  };
  for (const [id,prefix] of [["windows-x64","resources/app/"],["macos-arm64","My Mate ADE.app/Contents/Resources/app/"]]) {
    const file = paths.get(id);
    if (!file) continue;
    const entries = readZipFileMap(file,prefix);
    const read = name => entries.get(prefix+name);
    if (read("hosted-relay.local.json")) throw Error("Personal relay file in " + id);
    for (const name of runtimeModules) if (!read(name)) throw Error(id + " missing runtime file " + name);
    checkPackagedBuild(repoRoot, [...entries.keys()].map(k=>k.slice(prefix.length)), read, "dist/build-info.json");
  }
  const linux = paths.get("linux-x64");
  if (linux) linuxRuntime(repoRoot,linux);
  const sdk = paths.get("node-sdk");
  if (sdk) verifySdkArchive(repoRoot,sdk,info.version);
  for (const id of ["android-release","android-debug"]) {
    const apk=paths.get(id);
    if (!apk) continue;
    const key="assets/web/build-info.js";
    checkWeb(readZipFileMap(apk,key).get(key),id);
    if (win && !verifyDualTargetParity(win,apk).ok) throw Error("Desktop and Android web assets differ: "+id);
  }
  return { ...info, verified:[...paths.keys()] };
}
