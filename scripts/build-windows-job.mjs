// Compile once per Windows build instead of starting PowerShell and compiling
// a fresh assembly inside every CLI handshake deadline.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

// Framework csc stamps a new COFF time and module ID on every build. Derive
// the offsets only from our fresh compiler output. Keep the tested assembly
// intact only if all other bytes match, including IL, resources and headers.
export function sameLauncher(previous, fresh) {
  if (previous.length !== fresh.length || fresh.length < 64) return false;
  if (previous.equals(fresh)) return true;
  const pe = fresh.readUInt32LE(60);
  const metadata = fresh.indexOf("BSJB");
  const stream = fresh.indexOf("#GUID\0", metadata);
  if (pe < 64 || fresh.toString("latin1", pe, pe + 4) !== "PE\0\0" ||
      metadata < pe + 12 || metadata !== fresh.lastIndexOf("BSJB") ||
      stream < metadata + 8 || stream !== fresh.lastIndexOf("#GUID\0") ||
      fresh.readUInt32LE(stream - 4) !== 16) return false;
  const moduleId = metadata + fresh.readUInt32LE(stream - 8);
  if (moduleId < stream + 8 || moduleId + 16 > fresh.length) return false;
  return previous.subarray(0, pe + 8).equals(fresh.subarray(0, pe + 8)) &&
    previous.subarray(pe + 12, moduleId).equals(fresh.subarray(pe + 12, moduleId)) &&
    previous.subarray(moduleId + 16).equals(fresh.subarray(moduleId + 16));
}

async function buildWindowsJob(app) {
  const dir = join(app, "dist", "agents");
  const { windowsJobSource } = await import(pathToFileURL(join(dir, "process.js")).href);
  const framework = join(process.env.SystemRoot || "C:/Windows", "Microsoft.NET");
  const compiler = ["Framework64", "Framework"]
    .map(name => join(framework, name, "v4.0.30319", "csc.exe")).find(existsSync);
  if (!compiler) throw new Error("Windows .NET Framework C# compiler is required to build the CLI launcher");
  const work = mkdtempSync(join(dir, ".ade-job-"));
  const file = join(work, "ade-job.cs");
  const compiled = join(work, "ade-job.exe");
  const tested = join(root, "dist", "agents", "ade-job.exe");
  const helper = join(dir, "ade-job.exe");
  try {
    writeFileSync(file, windowsJobSource, { flag: "wx" });
    const options = { cwd: dir, windowsHide: true, stdio: "inherit", timeout: 120_000 };
    execFileSync(compiler, ["/nologo", "/optimize+", "/target:exe", "/out:" + compiled, file], options);
    const fresh = readFileSync(compiled);
    const stat = lstatSync(tested, { throwIfNoEntry: false });
    const prior = stat?.isFile() && stat.size === fresh.length ? readFileSync(tested) : undefined;
    const reuse = prior && sameLauncher(prior, fresh);
    // Test the bytes we compared, even when the original file stays in place.
    if (reuse) writeFileSync(compiled, prior);
    execFileSync(compiled, ["--check"], options);
    if (!reuse || tested !== helper) renameSync(compiled, helper);
    if (reuse) console.log("Verified and retained the matching Windows Job Object launcher.");
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (process.platform === "win32" && process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildWindowsJob(resolve(process.argv[2] ?? root));
}
