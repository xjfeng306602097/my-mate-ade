// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { isolateEnvironment } from "./temporary-profile.js";
import { execFile } from "node:child_process";
import { accessSync, constants, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, win32 } from "node:path";
import { parseEnv, promisify } from "node:util";

export const providers = ["codex", "claude", "gemini", "antigravity"] as const;
export type BuiltinProvider = (typeof providers)[number];
export type ExtensionProvider = `ext:${string}`;
export type Provider = BuiltinProvider | ExtensionProvider;

export function isBuiltinProvider(id: unknown): id is BuiltinProvider {
  return typeof id === "string" && (providers as readonly string[]).includes(id);
}
export function isExtensionProvider(id: unknown): id is ExtensionProvider {
  return typeof id === "string" && /^ext:[a-z0-9][a-z0-9._-]{1,47}$/i.test(id);
}
export function isValidProvider(id: unknown): id is Provider {
  return isBuiltinProvider(id) || isExtensionProvider(id);
}
export function extensionAdapterId(provider: ExtensionProvider): string {
  return provider.slice(4);
}
export interface Command {
  file: string;
  args: string[];
}
const overrides = {
  codex: "MY_MATE_CODEX_BIN",
  claude: "MY_MATE_CLAUDE_CODE_EXECUTABLE",
  gemini: "MY_MATE_GEMINI_BIN",
  antigravity: "MY_MATE_ANTIGRAVITY_BIN",
};
const win = process.platform === "win32";
const run = promisify(execFile);

function directories() {
  const home = homedir();
  const { PATH, VOLTA_HOME, NVM_BIN, APPDATA, LOCALAPPDATA } = process.env;
  const paths = [
    ...(PATH || "").split(delimiter),
    join(home, ".local/bin"),
    join(home, ".npm-global/bin"),
    join(VOLTA_HOME || join(home, ".volta"), "bin"),
    NVM_BIN,
  ];
  if (win)
    paths.push(
      APPDATA && join(APPDATA, "npm"),
      LOCALAPPDATA && join(LOCALAPPDATA, "agy/bin"),
      LOCALAPPDATA && join(LOCALAPPDATA, "Microsoft/WinGet/Links"),
      LOCALAPPDATA && join(LOCALAPPDATA, "Programs/claude")
    );
  else {
    paths.push("/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", join(home, ".claude/local"));
    const versions = join(home, ".nvm/versions/node");
    try {
      for (const dir of readdirSync(versions).sort((a, b) => b.localeCompare(a, "en", { numeric: true }))) {
        if (/^v?\d/.test(dir)) paths.push(join(versions, dir, "bin"));
      }
    } catch {
      /* NVM is optional. */
    }
  }
  return [
    ...new Set(
      paths.filter((p): p is string =>
        Boolean(p && isAbsolute(p) && !/[\\/]node_modules[\\/]\.bin[\\/]?$/i.test(p))
      )
    ),
  ];
}

// Desktop's CLI can have a different catalog and account support than npm's.
// Never give an arbitrary executable on PATH the priority of the signed package.
export function isDesktopCodex(file: string, programFiles: string) {
  if (!programFiles || !win32.isAbsolute(programFiles) || !win32.isAbsolute(file)) return false;
  const relative = win32.relative(win32.join(programFiles, "WindowsApps"), file);
  return /^OpenAI\.Codex_\d+(?:\.\d+){3}_(?:x64|arm64)__2p2nqsd0c76g0\\app\\resources\\codex\.exe$/i.test(
    relative
  );
}

function desktopOnPath(dirs: string[], runtime?: string) {
  const root = process.env.ProgramW6432 || process.env.ProgramFiles || "";
  for (const file of [runtime, ...dirs.map((dir) => join(dir, "codex.exe"))]) {
    if (!file || !isDesktopCodex(file, root)) continue;
    try {
      const actual = realpathSync.native(file);
      if (isDesktopCodex(actual, root) && statSync(actual).isFile()) return actual;
    } catch {
      /* A Store update can leave an outdated path in the parent process. */
    }
  }
}

// undefined until the first scan, null when the desktop binary is unavailable.
let scannedDesktop: string | null | undefined;
async function scanDesktopCodex(dirs: string[]) {
  try {
    let file = desktopOnPath(dirs, process.env.CODEX_APP_RUNTIME_CLI_PATH);
    if (!file) {
      const powershell = join(
        process.env.SystemRoot || "C:/Windows",
        "System32/WindowsPowerShell/v1.0/powershell.exe"
      );
      const { stdout } = await run(
        powershell,
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Get-AppxPackage -Name OpenAI.Codex | Where-Object { $_.PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0' } | Select-Object -First 1 -ExpandProperty InstallLocation",
        ],
        { cwd: homedir(), windowsHide: true, timeout: 4000, maxBuffer: 16384 }
      );
      if (stdout.trim()) file = desktopOnPath([join(stdout.trim(), "app/resources")]);
    }
    if (!file) return null;
    // X_OK alone does not detect Windows policies that block child creation.
    const { stdout } = await run(file, ["--version"], {
      cwd: homedir(),
      windowsHide: true,
      timeout: 3000,
      maxBuffer: 16384,
      env: environment("codex", { file, args: [] }),
    });
    return /^codex-cli\s+\d+\./.test(stdout.trim()) ? file : null;
  } catch {
    return null;
  }
}

// Resolve the actual executable, never run command shims or a project-local interpreter.
export function findCommand(id: Provider, searchDirs?: string[]): Command | undefined {
  if (!isBuiltinProvider(id)) return undefined;
  const dirs = searchDirs ?? directories();
  const name = (id === "antigravity" ? "agy" : id) + (win ? ".exe" : "");
  const candidates = dirs.map((dir) => join(dir, name));
  if (win && id === "codex" && ["x64", "arm64"].includes(process.arch)) {
    const target = (process.arch === "x64" ? "x86_64" : "aarch64") + "-pc-windows-msvc";
    const native = join("@openai/codex-win32-" + process.arch, "vendor", target, "bin", name);
    candidates.unshift(
      ...dirs.flatMap((dir) => [
        join(dir, "node_modules/@openai/codex/node_modules", native),
        join(dir, "node_modules", native),
      ])
    );
    const desktop =
      !searchDirs && scannedDesktop !== undefined
        ? scannedDesktop
        : desktopOnPath(dirs, searchDirs ? undefined : process.env.CODEX_APP_RUNTIME_CLI_PATH);
    if (desktop) candidates.unshift(desktop);
  }
  if (win && id === "gemini")
    for (const dir of dirs) {
      const pkg = join(dir, "node_modules/@google/gemini-cli");
      candidates.push(join(pkg, "bundle/gemini.js"), join(pkg, "dist/index.js"));
    }
  const custom = process.env[overrides[id]]?.trim();
  if (custom && isAbsolute(custom)) candidates.unshift(custom);
  for (const candidate of candidates) {
    try {
      if (/[\r\n\0]/.test(candidate) || !statSync(candidate, { throwIfNoEntry: false })?.isFile()) continue;
      const file = realpathSync(candidate);
      if (/[\r\n\0]/.test(file) || !isAbsolute(file)) continue;
      if (
        win &&
        id === "codex" &&
        !searchDirs &&
        scannedDesktop === null &&
        candidate !== custom &&
        isDesktopCodex(file, process.env.ProgramW6432 || process.env.ProgramFiles || "")
      )
        continue;
      if (
        id === "gemini" &&
        /[\\/]@google[\\/]gemini-cli[\\/](bundle[\\/]gemini|dist[\\/]index)\.js$/i.test(file)
      ) {
        accessSync(file, constants.R_OK);
        return { file: process.execPath, args: [file] };
      }
      if (win && !/\.exe$/i.test(file)) continue;
      accessSync(file, constants.X_OK);
      return { file, args: [] };
    } catch {
      /* Continue with another installation. */
    }
  }
}

const systemProxies = new Map<Provider, string>();
export async function detectSystemProxies(resolve: (url: string) => Promise<string>) {
  if (process.env.HTTPS_PROXY || process.env.HTTP_PROXY) return;
  const services = {
    codex: "https://chatgpt.com",
    claude: "https://api.anthropic.com",
    gemini: "https://generativelanguage.googleapis.com",
    antigravity: "https://cloudcode-pa.googleapis.com",
  };
  await Promise.all(
    providers.map(async (id) => {
      try {
        const route = (await resolve(services[id])).split(";")[0].trim();
        const match = /^(PROXY|HTTPS) ([a-zA-Z0-9.\-[\]:]+:\d{1,5})$/i.exec(route);
        if (match) systemProxies.set(id, (match[1] === "HTTPS" ? "https://" : "http://") + match[2]);
        else systemProxies.delete(id);
      } catch {
        systemProxies.delete(id);
      }
    })
  );
}
export function environment(id: Provider, command: Command): NodeJS.ProcessEnv {
  const base =
    /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|USERPROFILE|HOME|HOMEDRIVE|HOMEPATH|LOCALAPPDATA|APPDATA|PROGRAMDATA|TEMP|TMP|TMPDIR|XDG_(CONFIG|CACHE|DATA|STATE)_HOME|USER|LOGNAME|LANG|LC_ALL|SSL_CERT_(FILE|DIR)|HTTPS?_PROXY|NO_PROXY)$/i;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => base.test(key)));
  const proxy = systemProxies.get(id);
  if (proxy) {
    env.HTTPS_PROXY = proxy;
    env.HTTP_PROXY = proxy;
    env.NO_PROXY = [env.NO_PROXY, "localhost", "127.0.0.1", "::1"].filter(Boolean).join(",");
  }
  if (id === "codex" && process.env.CODEX_HOME) env.CODEX_HOME = process.env.CODEX_HOME;
  if (id === "claude" && process.env.CLAUDE_CONFIG_DIR) env.CLAUDE_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR;
  if (id === "gemini") {
    env.GEMINI_CLI_NO_RELAUNCH = "1";
    env.NO_BROWSER = "true";
    if (command.args.length && process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
  }
  return env;
}

// Reuse only the Gemini API key from the user's CLI home. Never load project .env
// files, extra command settings or NODE_OPTIONS into the process.
export function geminiApiKey() {
  if (process.env.GEMINI_API_KEY) return process.env.GEMINI_API_KEY;
  const home = process.env.GEMINI_CLI_HOME || homedir();
  if (!isAbsolute(home)) return;
  const file = join(home, ".gemini", ".env");
  try {
    const info = lstatSync(file);
    if (info.isFile() && info.size < 128 * 1024)
      return parseEnv(readFileSync(file, "utf8")).GEMINI_API_KEY || undefined;
  } catch {
    /* No local Gemini CLI environment. */
  }
}
export function googleOAuth() {
  const home = process.env.GEMINI_CLI_HOME || homedir();
  const file = join(home, ".gemini/oauth_creds.json");
  if (isAbsolute(home) && lstatSync(file, { throwIfNoEntry: false })?.isFile()) return file;
}

async function probe(id: BuiltinProvider, command: Command, account?:string) {
  const env=environment(id,command);
  if (account) isolateEnvironment(env,account);
  const args = id === "codex" ? ["login", "status"] : id === "claude" ? ["auth", "status"] : ["--version"];
  const result = await run(command.file, [...command.args, ...args], {
    cwd: account || homedir(),
    windowsHide: true,
    timeout: 8_000,
    maxBuffer: 64 * 1024,
    env,
  }).catch((e: { stdout?: string; stderr?: string }) => ({
    stdout: e.stdout || "",
    stderr: e.stderr || "",
    failed: true,
  }));
  const ok = !("failed" in result);
  if (id === "codex") {
    const output = result.stdout + "\n" + result.stderr;
    if (/not logged in/i.test(output)) return "needs_sign_in";
    if (ok && /logged in using/i.test(output)) return "signed_in";
  }
  if (id === "claude") {
    const login = JSON.parse(result.stdout)?.loggedIn;
    if (login === false) return "needs_sign_in";
    if (ok && login === true) return "signed_in";
  }
  if (id==="gemini" && account) return ok && lstatSync(join(account,"profile",".gemini","oauth_creds.json"),{throwIfNoEntry:false})?.isFile() ? "configured" : "needs_sign_in";
  if (
    id === "gemini" &&
    ok &&
    (googleOAuth() ||
      geminiApiKey() ||
      process.env.GOOGLE_API_KEY ||
      process.env.GOOGLE_APPLICATION_CREDENTIALS)
  )
    return "configured";
  if (id === "antigravity" && account && ok) {
    const authProbe = await run(command.file, [...command.args, "auth", "status"], {
      cwd: account,
      windowsHide: true,
      timeout: 6_000,
      maxBuffer: 64 * 1024,
      env,
    }).catch((e: { stdout?: string; stderr?: string }) => ({
      stdout: e.stdout || "",
      stderr: e.stderr || "",
      failed: true,
    }));
    const out = authProbe.stdout + "\n" + authProbe.stderr;
    if (/not logged in|not signed in|unauthenticated/i.test(out)) return "needs_sign_in";
    if (!("failed" in authProbe) && /logged in|signed in|authenticated/i.test(out)) return "signed_in";
  }
  return "unverified";
}

const availability = new Map<Provider, boolean>();
export const available = (id: Provider) => availability.get(id) ?? Boolean(findCommand(id));

export async function inspectCommand(id: BuiltinProvider, command?: Command, account?:string) {
  const status = command ? await probe(id, command, account).catch(() => "unverified") : "not_installed";
  return { id, available: Boolean(command) && status !== "needs_sign_in", status };
}

export async function discover() {
  const dirs = directories();
  const roster = await Promise.all(
    providers.map(async (id) => {
      if (win && id === "codex") {
        // Explicit paths take precedence without launching a different installation.
        const configured = findCommand(id, []);
        if (configured) return inspectCommand(id, configured);
        scannedDesktop = await scanDesktopCodex(dirs);
      }
      return inspectCommand(id, findCommand(id, id === "codex" ? undefined : dirs));
    })
  );
  for (const entry of roster) availability.set(entry.id, entry.available);
  return roster;
}
