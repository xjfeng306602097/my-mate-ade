// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { spawn } from "node:child_process";
import {
  accessSync,
  constants,
  mkdtempSync,
  realpathSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const win = process.platform === "win32";
const executable = win ? "cloudflared.exe" : "cloudflared";
const bundled = fileURLToPath(new URL("../../.cache/cloudflared/" + executable, import.meta.url));

// A bad explicit override must not silently launch a different installation.
export function findTunnel(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const custom = env.MY_MATE_CLOUDFLARED_BIN?.trim();
  const system = win
    ? [
        ...[env.ProgramW6432, env.ProgramFiles, env["ProgramFiles(x86)"]].map(
          (root) => root && join(root, "cloudflared")
        ),
        env.LOCALAPPDATA && join(env.LOCALAPPDATA, "Microsoft/WinGet/Links"),
      ]
    : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];
  const dirs = [...system, ...(env.PATH || "").split(delimiter)];
  const candidates = custom ? [custom] : [bundled, ...dirs.map((dir) => dir && join(dir, executable))];
  for (const file of new Set(candidates)) {
    if (!file || !isAbsolute(file) || /[\\/]node_modules[\\/]\.bin[\\/]/i.test(file)) continue;
    try {
      const path = realpathSync.native(file);
      if (win && !/\.exe$/i.test(path)) continue;
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return path;
    } catch {
      // Try the next installed location. Discovery never runs the executable.
    }
  }
}

function failure(message: string, status = 409) {
  return Object.assign(new Error(message), { status });
}

export async function startTunnel(port: number, signal: AbortSignal, onExit: () => void) {
  const file = findTunnel();
  if (!file) throw failure("未找到 cloudflared，请先安装或选择同一局域网连接。");
  return runTunnel({ file, args: [] }, port, signal, onExit);
}

// A dedicated child receives no Cloudflare credentials, inherited tunnel flags,
// proxy credentials or project settings. Only the encrypted transport is forwarded.
export async function runTunnel(
  command: { file: string; args: string[] },
  port: number,
  signal: AbortSignal,
  onExit: () => void,
  timeout = 30_000
): Promise<string> {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 6385)
    throw failure("远程连接端口无效。");
  const cancelled = () => failure("已取消跨网连接。");
  const failed = () => failure("临时隧道连接失败，请检查网络或改用局域网。");
  if (signal.aborted) throw cancelled();
  const dir = mkdtempSync(join(tmpdir(), "ade-tunnel-"));
  const config = join(dir, "config.yml");
  const clean = () => {
    try {
      unlinkSync(config);
    } catch {}
    try {
      rmdirSync(dir);
    } catch {}
  };
  let child;
  try {
    writeFileSync(config, "{}\n", { flag: "wx", mode: 0o600 });
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) =>
        /^(SYSTEMROOT|WINDIR|TMP|TEMP|TMPDIR|LANG|SSL_CERT_FILE|SSL_CERT_DIR)$/i.test(key)
      )
    );
    child = spawn(
      command.file,
      [
        ...command.args,
        "tunnel",
        "--config",
        config,
        "--no-autoupdate",
        "--metrics",
        "127.0.0.1:0",
        "--url",
        "http://127.0.0.1:" + port,
      ],
      {
        cwd: dir,
        env: { ...env, HOME: dir, USERPROFILE: dir },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
      }
    );
  } catch {
    clean();
    throw failed();
  }
  child.once("close", clean);
  return new Promise<string>((resolve, reject) => {
    let address: string | undefined,
      registered = false,
      ready = false,
      stopped = false;
    const kill = () => {
      if (child.pid && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    };
    const finish = (reason: Error) => {
      if (stopped) return;
      stopped = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      process.removeListener("exit", kill);
      kill();
      if (!ready) reject(reason);
      else if (!signal.aborted) onExit();
    };
    const abort = () => finish(cancelled());
    const timer = setTimeout(() => finish(failure("临时隧道启动超时，请检查网络后重试。")), timeout);
    signal.addEventListener("abort", abort, { once: true });
    process.once("exit", kill);
    child.on("error", () => finish(failed()));
    // During startup, wait for both pipes to drain before reporting a generic
    // exit error: the provider's final diagnostic can arrive after "exit".
    child.once("exit", () => {
      if (ready) finish(failed());
    });
    child.once("close", () => finish(failed()));
    const observe = (raw: string) => {
      if (ready || stopped) return;
      const line = raw.trim();
      if (/\bquick tunnel provisioning failed with status(?: code)?[:=]?\s+429\b/i.test(line)) {
        return finish(
          failure("Cloudflare 临时隧道请求过于频繁（HTTP 429）。请稍后重试，或使用已配置的固定域名。", 429)
        );
      }
      if (/^(?:(?:\S+\s+)?INF\s+)?Registered tunnel connection(?:\s+[\w-]+=.*)?$/.test(line)) {
        registered = true;
      } else {
        const match =
          /^(?:\S+\s+INF\s+)?(?:\|\s*)?(https:\/\/(?!api\.)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com)\/?(?:\s*\|)?$/.exec(
            line
          );
        if (match) address = match[1];
      }
      // Allocating a hostname does not establish the outbound connection.
      if (!address || !registered || child.exitCode !== null || child.signalCode !== null) return;
      ready = true;
      clearTimeout(timer);
      resolve(address);
    };
    for (const stream of [child.stdout, child.stderr]) {
      let trailing = "";
      stream.on("error", () => finish(failed()));
      stream.once("end", () => observe(trailing));
      // Keep draining both pipes after discovery. Never echo the subprocess logs.
      stream.setEncoding("utf8").on("data", (chunk: string) => {
        if (ready || stopped) return;
        const lines = (trailing + chunk).split("\n");
        trailing = lines.pop()!;
        if (trailing.length > 8192) return finish(failed());
        for (const line of lines) observe(line);
      });
    }
  });
}
