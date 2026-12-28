// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { AdeError } from "./agents/common.js";
import { safePart } from "./preview.js";

export type Suite = Map<string, { bytes: Buffer; mode: number }>;
export type SuiteCheck = { status: "passed" | "failed" | "unverified"; runner: string; output: string };
export type WinnerTest = Omit<SuiteCheck, "status"> & {
  status: SuiteCheck["status"] | "stale"; at: string; tree?: string;
  current?: SuiteCheck; original?: SuiteCheck; identical?: boolean;
  previousStatus?: SuiteCheck["status"]; deliveredAt?: string; checkout?: string;
};

const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const changed = () => new AdeError(409, "测试期间项目内容发生变化，无法确认验收结果。请核对后重新验证。");
const unavailable = () => new AdeError(409, "无法安全读取完整验收副本。请检查链接、文件容量或重新竞速。");

// Browser profiles must stay out of both worker and verification directories.
export const profileName = /^(?:(?:preview[-_])?(?:browser|chrome|chromium|edge|playwright|firefox)[-_](?:temp|profile|user[-_]data)(?:[-_][\w-]+)?|\.playwright|node_modules)$/i;

export function testScript(bytes?: Buffer) {
  try {
    const scripts = JSON.parse(bytes?.toString("utf8").replace(/^\uFEFF/, "") || "{}").scripts;
    if (!scripts || typeof scripts!=="object" || Array.isArray(scripts)) return "";
    const selected=new Set(Object.keys(scripts).filter(k => /^(?:pre|post)?test(?:$|:)/i.test(k)));
    const commands:string[]=[];
    for (const name of selected) {
      const command = scripts[name];
      if (typeof command!=="string") continue;
      commands.push(command);
      // npm test may delegate to another named script. Include its hooks too.
      for (const match of command.matchAll(/\b(?:npm\s+(?:run|run-script)|(?:pnpm|yarn)(?:\s+run)?)\s+["']?([\w.:/-]+)/g)) {
        for (const prefix of ["", "pre", "post"]) {
          const key=prefix+match[1];
          if (Object.hasOwn(scripts,key)) selected.add(key);
        }
      }
    }
    return commands.join("\n");
  } catch { return ""; }
}

// Use the same boundaries before dispatch and when rebuilding the original suite.
// A changed test command must never be allowed to define what the originals were.
export function testInput(path: string, script: string) {
  return /(?:^|\/)(?:__tests__|__snapshots__|tests?|specs?|e2e|fixtures?|testdata|cypress)(?:\/|$)/i.test(path) ||
    /(?:^|[._/-])(?:test|spec|e2e)(?:$|[._-])|(?:^|\/)test\w*\.py$|Tests?\.(?:java|cs|kt)$|\.snap$/i.test(path) ||
    /^(?:package(?:-lock)?\.json|\.npmrc|pnpm-lock\.yaml|yarn\.lock|go\.(?:mod|sum)|Cargo\.(?:toml|lock)|pom\.xml|.*\.(?:slnx?|[cf]sproj|vbproj)|pyproject\.toml|requirements(?:-[\w.-]+)?\.txt|Pipfile(?:\.lock)?|poetry\.lock|uv\.lock|pytest\.(?:toml|ini)|conftest\.py|setup\.(?:cfg|py)|tox\.ini|(?:jest|vitest|playwright|cypress|vite|babel)\.config\..+|tsconfig(?:\..*)?\.json)$/i.test(basename(path)) ||
    // Only command arguments count. A source file named "add" should not
    // become a test simply because the command names "tests/add.test.js".
    script.replaceAll("\\","/").split(/[\s"'=\x60;&|()]+/).some(part =>
      part.replace(/^(\.\/)+/,"") === path || (!!part && part!=="." && path.startsWith(part.replace(/^(\.\/)+/,"").replace(/\/+$/,"")+"/"))) ||
    (!!path.includes(" ") && script.replaceAll("\\","/").includes(path));
}

// A failed or oversized capture is represented by a missing suite, never an empty success.
export async function freezeSuite(paths: Iterable<string>, load: (name: string) => Promise<{bytes: Buffer; mode: number}>) {
  const names = new Set(paths);
  const script = testScript(names.has("package.json") ? (await load("package.json")).bytes : undefined);
  const frozen: Suite = new Map();
  let size = 0;
  for (const name of names) {
    if (!testInput(name, script)) continue;
    if (!name.split("/").every(part=>safePart(part) && !profileName.test(part.normalize())) || frozen.size >= 5000) return;
    const entry = await load(name);
    size += entry.bytes.length;
    if (size > 64 * 1024 * 1024) return;
    frozen.set(name, entry);
  }
  return frozen;
}

type Tree = Map<string, { hash: string; mode: number; private?: true }>;
const ignored = /^(?:\.git|node_modules|__pycache__|\.venv|\.pytest_cache|\.cache|\.gradle|\.idea|\.vscode|\.playwright)$/i;
// libuv reports dev=0 for a path lstat on Windows but a volume ID for fstat.
const stamp = (s: import("node:fs").BigIntStats) =>
  [process.platform === "win32" ? 0n : s.dev,s.ino,s.nlink,s.size,s.mode,s.mtimeNs,s.ctimeNs].join(":");
// Only read-only status projections reuse hashes. Every acceptance,
// execution and delivery confirmation reads the full contents afresh.
const projections = new Map<string,{stamp:string;hash:string}>();
async function fileInfo(file:string) {
  const info = await lstat(file, {bigint:true});
  if (!info.isFile() || info.nlink !== 1n || info.size > 32n * 1024n * 1024n) throw unavailable();
  return info;
}
async function loadFile(root: string, path: string, info?:import("node:fs").BigIntStats) {
  const file = join(root, path);
  info ??= await fileInfo(file);
  if (relative(file,await realpath(file))) throw unavailable();
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const revision=stamp(info);
    if (revision !== stamp(await handle.stat({ bigint:true }))) throw changed();
    const bytes = await handle.readFile();
    if (revision !== stamp(await handle.stat({ bigint:true })) || revision !== stamp(await fileInfo(file))) throw changed();
    return bytes;
  } finally { await handle.close(); }
}

// Hash all eligible project files, including untouched helpers and newly added tests.
// Never copy private files, dependency trees or links into a second executable directory.
async function scan(root: string, signal?: AbortSignal, projection=false) {
  const tree: Tree = new Map();
  let total = 0, visited = 0;
  const walk = async (prefix: string, depth: number) => {
    const folder = join(root,prefix);
    if (depth > 40 || relative(folder, await realpath(folder))) throw unavailable();
    for (const entry of await readdir(folder,{withFileTypes:true})) {
      signal?.throwIfAborted();
      if (++visited > 50_000) throw unavailable();
      const path = prefix + entry.name;
      if (ignored.test(entry.name) || profileName.test(entry.name.normalize())) continue;
      if (!safePart(entry.name)) {
        // Detect changes to private inputs without opening, copying or
        // enumerating them. Omit their names from the public receipt.
        const info = await lstat(join(root,path),{bigint:true});
        if (!info.isFile() && !info.isDirectory()) throw unavailable();
        tree.set(path,{hash:sha(stamp(info)),mode:Number(info.mode & 0o777n),private:true});
        continue;
      }
      if (entry.isDirectory()) await walk(path + "/", depth + 1);
      else {
        if (!entry.isFile()) throw unavailable();
        const file = join(root,path);
        const info = await fileInfo(file);
        if ((total += Number(info.size)) > 512 * 1024 * 1024) throw unavailable();
        const revision = stamp(info);
        const cached = projection ? projections.get(file) : undefined;
        const hash = cached?.stamp === revision ? cached.hash : sha(await loadFile(root,path,info));
        if (projections.size >= 20_000 && !projections.has(file)) {
          let expired=0;
          for (const key of projections.keys()) {
            projections.delete(key);
            if (++expired===2000) break;
          }
        }
        projections.set(file,{stamp:revision,hash});
        tree.set(path,{hash, mode:Number(info.mode & 0o777n)});
      }
    }
  };
  await walk("",0);
  return tree;
}
const fingerprint = (tree: Tree) => sha(JSON.stringify([...tree.keys()].sort().map(k => [k, tree.get(k)])));

export async function projectFingerprint(root:string,signal?:AbortSignal) {
  return fingerprint(await scan(root,signal));
}

// Read-time projection. Never overwrite a historical receipt simply because the
// checkout is temporarily unavailable, and never promote an old single-suite pass.
export async function refreshWinner(receipt: WinnerTest, root?: string, projection=false): Promise<WinnerTest> {
  if (root && receipt.current && receipt.original && receipt.tree) {
    try { if (fingerprint(await scan(root,undefined,projection)) === receipt.tree) return receipt; } catch { /* fail closed */ }
  }
  return {...receipt, previousStatus: receipt.status === "stale" ? receipt.previousStatus : receipt.status,
    status:"stale", deliveredAt:undefined};
}

type Run = (signal: AbortSignal, dir?: string, index?: number, beforeStart?:()=>Promise<void>) => Promise<{
  executed?: boolean; passed: boolean; runner: string; output: string;
}>;
async function runCheck(run: Run, signal: AbortSignal, root:string, before:Tree, dir?: string): Promise<SuiteCheck> {
  try {
    const execution=dir ? await scan(dir,signal) : before;
    const result = await run(signal, dir, -1, async()=>{
      if (await projectFingerprint(root,signal)!==fingerprint(before) ||
          (dir && await projectFingerprint(dir,signal)!==fingerprint(execution))) throw changed();
    });
    if (dir) checkOutputs(execution,await scan(dir,signal),"");
    return {status: result.executed === false ? "unverified" : result.passed ? "passed" : "failed",
      runner:result.runner, output:result.output.slice(-2000)};
  } catch (err) {
    if ((err as {status?:number})?.status !== 400) throw err;
    return {status:"unverified",runner:"—",output:"没有找到对应的测试配置。"};
  }
}

function checkOutputs(before:Tree, after:Tree, script:string) {
  for (const [path,entry] of before) {
    if (after.get(path)?.hash !== entry.hash || after.get(path)?.mode !== entry.mode) throw changed();
  }
  // Test logs may be new. Newly added source, executable or verification
  // inputs did not participate in the confirmed run and require a recheck.
  for (const [path,entry] of after) {
    if (!before.has(path) && (testInput(path,script) || (entry.mode & 0o111) || !/\.(?:txt|log)$/i.test(path))) throw changed();
  }
}

export async function verifySuites(root: string, frozen: Suite | undefined, run: Run, signal: AbortSignal): Promise<WinnerTest> {
  const before = await scan(root,signal);
  const script = testScript(frozen?.get("package.json")?.bytes);
  const inputs = [...before.keys()].filter(p => testInput(p,script));
  const missing = inputs.some(path=>before.get(path)!.private);
  const identical = !missing && !!frozen?.size && inputs.length === frozen.size && inputs.every(p => {
    const orig = frozen.get(p), entry = before.get(p)!;
    return orig && sha(orig.bytes) === entry.hash && orig.mode === entry.mode;
  });
  let original: SuiteCheck = {status:"unverified",runner:"—",output:"缺少竞速前的完整原始测试和配置，请重新竞速后验收。"};
  if (missing) original.output = "存在无法安全复制的受保护测试或配置。请单独核对原始验收。";
  if (!identical && frozen?.size && !missing) {
    const dir = await mkdtemp(join(tmpdir(),"ade-original-"));
    try {
      const put = async (name:string,bytes:Buffer,mode:number) => {
        signal.throwIfAborted();
        const target = join(dir,name);
        await mkdir(dirname(target),{recursive:true});
        await writeFile(target,bytes,{flag:"wx",mode});
      };
      for (const [path,entry] of before) {
        if (entry.private || testInput(path, script)) continue;
        const bytes = await loadFile(root,path);
        if (sha(bytes) !== entry.hash) throw changed();
        await put(path,bytes,entry.mode);
      }
      for (const [path,entry] of frozen) await put(path,entry.bytes,entry.mode);
      original = await runCheck(run,signal,root,before,dir);
    } finally { await rm(dir,{recursive:true,force:true,maxRetries:4}); }
    if (fingerprint(await scan(root,signal)) !== fingerprint(before)) throw changed();
  }
  const current = await runCheck(run,signal,root,before);
  const after = await scan(root,signal);
  checkOutputs(before,after,script);
  if (identical) original = {...current};
  const status = [current,original].some(r => r.status === "failed") ? "failed" :
    current.status === "passed" && original.status === "passed" ? "passed" : "unverified";
  return {current,original,identical,status,at:new Date().toISOString(),tree:fingerprint(after),runner:current.runner,
    output:original.status !== "passed" ? original.output : current.output};
}
