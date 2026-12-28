// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { delimiter, dirname, isAbsolute, join, relative } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { clean } from "./agents/common.js";

type Result = { passed: boolean; output: string; executed?: boolean };
const failed = (output: string): Result => ({ passed: false, output, executed: false });
const win = process.platform === "win32";
const system = join(process.env.SystemRoot || "C:/Windows", "System32");
export const testRunners = {
  npm: "npm test", pytest: "python -m pytest", python: "python -m unittest discover",
  go: "go test ./...", cargo: "cargo test --offline", dotnet: "dotnet test --no-restore", maven: "mvn -o test",
} as const;
export type TestRunner = keyof typeof testRunners;
export const validRunner = (id: unknown): id is TestRunner =>
  typeof id === "string" && Object.hasOwn(testRunners, id);

function hasNpmTest(directory: string): boolean {
  try {
    if (!isAbsolute(directory)) return false;
    const file = join(directory, "package.json");
    const info = lstatSync(file);
    if (!info.isFile() || info.size > 1024 * 1024) return false;
    const test = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")).scripts?.test;
    return typeof test === "string" && !!test.trim() &&
      !/^(?:true|:|exit\s+0|echo\s+[^&|;]*|#.*)\s*;?$/i.test(test.trim());
  } catch {
    return false;
  }
}

// Detect only project-local files. A test in a parent folder must never be
// selected implicitly. The desktop sees the resolved command on every run.
export function detectTests(directory: string): TestRunner[] {
  try {
    if (!isAbsolute(directory) || relative(directory, realpathSync.native(directory))) return [];
    const entries = readdirSync(directory, { withFileTypes: true });
    const files = new Set(entries.filter(e => e.isFile()).map(e => e.name));
    const result: TestRunner[] = [];
    const has = (...names: string[]) => names.some(n => files.has(n));
    if (hasNpmTest(directory)) result.push("npm");
    if (has("go.mod")) result.push("go");
    if (has("Cargo.toml")) result.push("cargo");
    if (has("pom.xml")) result.push("maven");
    if ([...files].some(n => /\.(?:slnx?|[cf]sproj|vbproj)$/i.test(n))) result.push("dotnet");
    const python = has("pyproject.toml", "pytest.ini", "pytest.toml", "setup.py", "requirements.txt", "tox.ini") ||
      [...files].some(n => /^test.*\.py$|_test\.py$/.test(n)) ||
      entries.some(e => e.name === "tests" && e.isDirectory() &&
        readdirSync(join(directory, e.name), { withFileTypes: true }).some(file => file.isFile() && file.name.endsWith(".py")));
    if (python) {
      const pytest = has("pytest.ini", "pytest.toml", "conftest.py") ||
        ["pyproject.toml", "setup.cfg", "requirements.txt", "tox.ini"].some(name => files.has(name) &&
          lstatSync(join(directory, name)).size < 262144 && /\bpytest\b/i.test(readFileSync(join(directory, name), "utf8")));
      if (pytest) result.push("pytest", "python");
      else result.push("python", "pytest");
    }
    return result;
  } catch { return []; }
}
export function hasTeamTest(directory: string) { return detectTests(directory).length > 0; }

function outside(directory: string, path: string) {
  const rel = relative(directory, path);
  return isAbsolute(rel) || /^\.\.(?:[\\/]|$)/.test(rel);
}

// Resolve tools before entering the project. Never run project's wrappers
// or .cmd files via a shell. Windows Python store aliases may open a UI.
function installed(directory: string, runner: TestRunner) {
  const python = join(process.env.LOCALAPPDATA || "", "Programs", "Python");
  let pythonDirs: string[] = [];
  if (win && isAbsolute(python) && (runner === "python" || runner === "pytest")) {
    try { pythonDirs = readdirSync(python).filter(p => /^Python3\d+$/.test(p)).sort().reverse().map(p => join(python, p)); }
    catch { /* PATH installations remain usable */ }
  }
  const paths = [
    ...(!process.versions.electron ? [dirname(process.execPath)] : []),
    ...(process.env.PATH || "").split(delimiter),
    ...pythonDirs,
    ...(win ? [join(process.env.ProgramFiles || "C:/Program Files", "nodejs")] : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]),
  ].filter((path) => {
    if (!isAbsolute(path) || /[\\/](?:node_modules[\\/]\.bin|WindowsApps)[\\/]?$/i.test(path)) return false;
    try { return outside(directory, path) && outside(directory, realpathSync.native(path)); }
    catch { return false; }
  });
  const tool = { npm: win ? "node" : "npm", go: "go", cargo: "cargo", dotnet: "dotnet", python: "python", pytest: "python", maven: win ? "java" : "mvn" }[runner];
  const safe = (file: string) => statSync(file).isFile() && outside(directory, realpathSync.native(file));
  for (const path of paths) {
    const file = join(path, win ? tool + ".exe" : tool === "python" ? "python3" : tool);
    const cli = join(path, "node_modules/npm/bin/npm-cli.js");
    try {
      if (!safe(file)) continue;
      const args: string[] = [];
      if (runner === "npm" && win) {
        if (!safe(cli)) continue;
        args.push(cli);
      }
      if (runner === "maven" && win) {
        let configured = false;
        for (const bin of paths) {
          const root = dirname(bin), conf = join(bin, "m2.conf");
          try {
            if (!safe(conf)) continue;
            const boot = join(root, "boot");
            const jar = readdirSync(boot).find(n => /^plexus-classworlds-[\w.-]+\.jar$/.test(n));
            if (!jar || !safe(join(boot, jar))) continue;
            args.push("-cp", join(boot, jar), "-Dclassworlds.conf=" + conf, "-Dmaven.home=" + root,
              "-Dmaven.multiModuleProjectDirectory=" + directory, "org.codehaus.plexus.classworlds.launcher.Launcher");
            configured = true;
            break;
          } catch { /* skip paths unrelated to Maven */ }
        }
        if (!configured) return;
      }
      return { file, args, PATH: [...new Set([path, ...paths])].join(delimiter) };
    } catch {
      // Try another installation.
    }
  }
}

function runnerArgs(directory: string, runner: TestRunner, home: string): string[] {
  switch (runner) {
    // A private cache means a cold build. Bound concurrent Windows compilers
    // and keep locked test executables for the retrying cleanup below.
    case "go": return ["test", "-count=1", "-v", ...(win ? ["-p=2", "-work"] : []), "./..."];
    case "cargo": return ["test", "--offline", "--locked"];
    case "dotnet": return ["test", "--no-restore", "--nologo"];
    case "maven": return ["-o", "-B", "test"];
    case "python": {
      const tests = lstatSync(join(directory, "tests"), { throwIfNoEntry: false });
      return ["-B", "-m", "unittest", "discover", "-v", ...(tests?.isDirectory() ? ["-s", "tests"] : [])];
    }
    case "pytest": return ["-B", "-m", "pytest", "-q", "-p", "no:cacheprovider"];
    case "npm": return ["test", "--prefix", directory, "--workspaces=false", "--ignore-scripts",
      "--if-present=false", "--silent", "--no-update-notifier", "--yes=false",
      "--userconfig", join(home, "user.npmrc"), "--globalconfig", join(home, "global.npmrc"),
      "--script-shell", win ? join(system, "cmd.exe") : "/bin/sh"];
  }
}

function terminate(child: ChildProcess) {
  if (!child.pid) return;
  if (win) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    execFile(join(system, "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"],
      { windowsHide: true, timeout: 5000 }, (error) => {
        if (error) child.kill("SIGKILL");
      });
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
}

// Scrub the execution copy and disposable HOME before truncating, persisting or
// forwarding the log. Keep relative file:line references useful in the workbench.
function relativeLog(text: string, directory: string, home: string) {
  const paths = new Map<string, string>();
  for (const [root, label] of [[directory, "."], [home, "[测试环境]"]]) {
    const names = new Set([root]);
    try { names.add(realpathSync.native(root)); } catch { /* already removed */ }
    for (const name of names) {
      paths.set(pathToFileURL(name).href, label);
      paths.set(name, label);
      if (win) {
        paths.set(name.replaceAll("\\", "/"), label);
        paths.set(name.replaceAll("\\", "\\\\"), label);
      }
    }
  }
  for (const [path, label] of [...paths].sort(([a], [b]) => b.length - a.length)) {
    if (!win) text = text.replaceAll(path, label);
    else text = text.replace(new RegExp(path.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&"), "gi"), label);
  }
  return text;
}

function redact(raw: string) {
  const text = stripVTControlCharacters(raw).replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
  if (/-----(?:BEGIN|END) [\w ]*PRIVATE KEY-----/i.test(text)) return "[包含私钥，已隐藏测试输出]";
  return clean(text
    .replace(/\b(\w+:\/\/)[^\s/]+@/g, "$1[已隐藏]@")
    .replace(/\b(?:AKIA|npm_)[\w.-]{12,}/g, "[已隐藏]")
    .replace(/\b[\w-]{0,64}(?:api[_-]?key|token|password|secret|authorization|cookie)["']?\s*[:=].*/gi, "[已隐藏]"));
}

function noTests(log: string, runner: TestRunner) {
  if (runner === "python") {
    const count = Number(log.match(/^Ran (\d+) tests? in /m)?.[1]);
    return !count || count <= Number(log.match(/^OK \(.*?skipped=(\d+)/m)?.[1] ?? 0);
  }
  if (runner === "pytest") return !/\b[1-9]\d* passed\b/.test(log);
  if (runner === "go") return !/^\s*--- PASS: /m.test(log);
  if (runner === "cargo") return !/^test result: ok\. [1-9]\d* passed/m.test(log);
  if (runner === "dotnet") return !/Passed:\s*[1-9]\d*\b/i.test(log);
  if (runner === "maven") return ![...log.matchAll(/Tests run:\s*(\d+),.*?Skipped:\s*(\d+)/g)]
    .some(m => Number(m[1]) > Number(m[2]));
  // Fail closed for empty output and common empty-suite / all-skipped summaries.
  // A normal TAP report includes "# skipped 0" even when tests ran.
  return !log || log.split("\n").some((line) => {
    const summary = line.trim().replace(/^[#ℹ]\s*/, "");
    return /^(?:(?:tests|pass)\s+0\b|1\.\.0\b|no tests? (?:found|specified)|0 (?:tests?|passing)\b)/i.test(summary) ||
      /^(?:(?:all )?tests? skipped|skip(?:ped|ping)?(?!\s+\d)\b|跳过测试|未运行测试|tests?:?\s+\d+ skipped,? \d+ total)/i.test(summary);
  });
}

// The desktop must obtain consent for this project first. A test script runs
// with the user's file and network access, even with a fresh home and no stdin.
export async function runTeamTest(
  directory: string,
  signal: AbortSignal,
  selected?: TestRunner,
  onOutput?: (text: string) => void
): Promise<Result> {
  const cancelled = "已取消项目测试。";
  if (signal.aborted) return failed(cancelled);
  const detected = detectTests(directory);
  const runner = selected ?? detected[0];
  if (!detected.includes(runner)) return failed("没有检测到匹配的测试配置，未运行测试。");
  const label = testRunners[runner];
  const command = installed(directory, runner);
  if (!command) return failed("未在电脑上找到 " + label + " 所需工具，未运行测试。");
  let home: string | undefined;
  try {
    home = mkdtempSync(join(tmpdir(), "ade-team-test-"));
    const env: NodeJS.ProcessEnv = {
      PATH: command.PATH, HOME: home, USERPROFILE: home, CI: "true", NO_COLOR: "1",
      TEMP: home, TMP: home, TMPDIR: home, npm_config_cache: join(home, "cache"),
      PYTHONIOENCODING: "utf-8", DOTNET_CLI_UI_LANGUAGE: "en", DOTNET_CLI_TELEMETRY_OPTOUT: "1",
      ...(runner === "go" && { GOPROXY: "off", GOWORK: "off", GOTOOLCHAIN: "local", GOTMPDIR: home }),
      ...(win && {
        SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: join(system, "cmd.exe"),
        PATHEXT: ".COM;.EXE;.BAT;.CMD", APPDATA: home, LOCALAPPDATA: home,
      }),
    };
    const args = [...command.args, ...runnerArgs(directory, runner, home)];
    const child = spawn(command.file, args, {
      cwd: directory, env, detached: !win, windowsHide: true, shell: false, stdio: ["ignore", "pipe", "pipe"],
    });
    return await new Promise<Result>((resolve) => {
      let reason = "";
      let drain: NodeJS.Timeout | undefined;
      let previewTimer: NodeJS.Timeout | undefined;
      let lastPreviewAt = 0;
      let lastPreviewText = "";
      const stop = (message: string) => {
        if (reason) return;
        reason = message;
        clearTimeout(previewTimer);
        previewTimer = undefined;
        terminate(child);
        // A detached descendant may still hold one of npm's pipes.
        drain = setTimeout(() => {
          child.stdout.destroy();
          child.stderr.destroy();
        }, 6000);
      };
      const abort = () => stop(cancelled);
      const error = () => stop("无法启动或读取 " + label + "。");
      const timeout = setTimeout(() => stop(label + " 超过 120 秒，已终止。"), 120_000);
      signal.addEventListener("abort", abort, { once: true });
      child.once("error", error);
      const emitPreview = () => {
        clearTimeout(previewTimer);
        previewTimer = undefined;
        if (!onOutput || reason || signal.aborted) return;
        const raw = logs.map((read) => read()).join("\n");
        const safe = relativeLog(redact(raw), directory, home!).trim();
        if (!safe) return;
        const tail = safe.length > 3000 ? "…\n" + safe.slice(-3000).replace(/^[^\n]*\n?/, "") : safe;
        if (!tail || tail === lastPreviewText) return;
        lastPreviewText = tail;
        lastPreviewAt = Date.now();
        try { onOutput(tail); } catch { /* preview listener never aborts test execution */ }
      };
      const schedulePreview = () => {
        if (!onOutput || reason || signal.aborted) return;
        const waitMs = 200 - (Date.now() - lastPreviewAt);
        if (waitMs <= 0) emitPreview();
        else if (!previewTimer) previewTimer = setTimeout(emitPreview, waitMs);
      };
      const logs = [child.stdout, child.stderr].map((stream) => {
        let tail = "", truncated = false;
        stream.setEncoding("utf8");
        stream.on("data", (chunk: string) => {
          tail += chunk;
          if (tail.length > 32_768) {
            truncated = true;
            tail = tail.slice(-32_768);
          }
          schedulePreview();
        });
        stream.once("error", error);
        return () => truncated ? "[输出已截短]\n" + tail.replace(/^[^\n]*/, "") : tail;
      });
      child.once("close", (code) => {
        clearTimeout(timeout);
        clearTimeout(drain);
        clearTimeout(previewTimer);
        signal.removeEventListener("abort", abort);
        const log = relativeLog(redact(logs.map((read) => read()).join("\n")), directory, home!).trim();
        const executed = !reason && code !== null && (code !== 0 || !noTests(log, runner));
        if (!reason && code !== 0) reason = label + " 失败（" + (code === null ? "进程异常终止" : "退出码 " + code) + "）。";
        if (!reason && !executed) reason = label + " 未执行有效测试或未返回测试结果。";
        const output = (reason || label + " 退出码 0。") + (log ? "\n" + log.slice(-7900) : "");
        resolve({ passed: !reason, output, executed });
      });
    });
  } catch {
    return failed("无法启动 " + label + "。");
  } finally {
    if (home) await rm(home, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }
}
