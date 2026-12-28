// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Command } from "./discovery.js";

// The Windows wrapper joins its Job Object before starting any child. Closing
// the wrapper terminates the tree. The job does not sandbox files or network.
export const windowsJobSource = String.raw`
using System;
using System.Runtime.InteropServices;
public static class MyMateJob {
  [StructLayout(LayoutKind.Sequential)] struct Basic { public long PerProc, PerJob; public uint Flags; public UIntPtr MinWs, MaxWs; public uint Active; public UIntPtr Affinity; public uint Priority, Sched; }
  [StructLayout(LayoutKind.Sequential)] struct Io { public ulong a,b,c,d,e,f; }
  [StructLayout(LayoutKind.Sequential)] struct Ext { public Basic B; public Io I; public UIntPtr ProcMem, JobMem, PeakProc, PeakJob; }
  [StructLayout(LayoutKind.Sequential)] struct Cpu { public uint Flags, Rate; }
  [StructLayout(LayoutKind.Sequential)] struct Ui { public uint Flags; }
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool IsProcessInJob(IntPtr p, IntPtr j, out bool res);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr a, string n);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr j, int c, IntPtr i, uint l);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
  static void Set<T>(IntPtr job, int cls, T v, bool allowNestedUnsupported = false) where T : struct {
    int size = Marshal.SizeOf(typeof(T)); IntPtr buf = Marshal.AllocHGlobal(size);
    try {
      Marshal.StructureToPtr(v, buf, false);
      if (!SetInformationJobObject(job, cls, buf, (uint)size)) {
        int err = Marshal.GetLastWin32Error();
        if (allowNestedUnsupported && err == 50) return;
        throw new System.ComponentModel.Win32Exception(err, "SetInformationJobObject " + cls);
      }
    }
    finally { Marshal.FreeHGlobal(buf); }
  }
  public static void Contain(uint active, ulong memBytes, uint cpuPercent, uint uiFlags) {
    IntPtr cur = System.Diagnostics.Process.GetCurrentProcess().Handle;
    bool inJob = false;
    IsProcessInJob(cur, IntPtr.Zero, out inJob);
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    var e = new Ext();
    // KILL_ON_JOB_CLOSE | ACTIVE_PROCESS | PROCESS_MEMORY | JOB_MEMORY. BREAKAWAY_OK is deliberately absent.
    e.B.Flags = 0x2000 | 0x8 | 0x100 | 0x200; e.B.Active = active;
    e.ProcMem = (UIntPtr)memBytes; e.JobMem = (UIntPtr)memBytes;
    Set(job, 9, e);
    var c = new Cpu(); c.Flags = 0x1 | 0x4; c.Rate = cpuPercent * 100; Set(job, 15, c);
    if (!AssignProcessToJobObject(job, cur)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "AssignProcessToJobObject");
    // DESKTOP|DISPLAYSETTINGS|EXITWINDOWS|GLOBALATOMS|HANDLES|READCLIPBOARD|SYSTEMPARAMETERS|WRITECLIPBOARD
    // Windows rejects adding UI restrictions (ERROR_NOT_SUPPORTED = 50) to a nested job whose parent lacks them;
    // join first so KILL_ON_JOB_CLOSE, memory, process-count and CPU caps still protect supervised/terminal runs.
    var u = new Ui(); u.Flags = uiFlags; Set(job, 4, u, inJob);
    // The job handle intentionally stays open until this wrapper exits.
  }
  public static int Main(string[] args) {
    try {
      // Codex needs a private desktop for the Windows sandbox (JOB_OBJECT_UILIMIT_DESKTOP).
      Contain(64, 2147483648UL, 80, args.Length == 1 && args[0] == "codex" ? 0xbfU : 0xffU);
    } catch { return 1524498433; }
    if (args.Length == 1 && args[0] == "--check") return 0;
    var start = new System.Diagnostics.ProcessStartInfo();
    start.FileName = Environment.GetEnvironmentVariable("ADE_EXECUTABLE");
    start.Arguments = Environment.GetEnvironmentVariable("ADE_ARGUMENTS");
    Environment.SetEnvironmentVariable("ADE_EXECUTABLE", null);
    Environment.SetEnvironmentVariable("ADE_ARGUMENTS", null);
    start.UseShellExecute = false;
    try {
      using (var child = System.Diagnostics.Process.Start(start)) {
        child.WaitForExit();
        return child.ExitCode;
      }
    } catch (System.ComponentModel.Win32Exception ex) {
      switch (ex.NativeErrorCode) {
        case 2: case 3: case 267: return 1524498434;
        case 5: return 1524498435;
        case 193: case 216: return 1524498436;
        case 8: case 14: case 1450: case 1455: return 1524498438;
        default: return 1524498437;
      }
    } catch { return 1524498437; }
  }
}
`;

/** Standard CommandLineToArgvW quoting for one argument. */
function quoteWindowsArgument(value: string): string {
  if (value !== "" && !/[\s"]/u.test(value)) return value;
  let out = '"';
  let slashes = 0;
  for (const ch of value) {
    if (ch === "\\") {
      slashes += 1;
      continue;
    }
    if (ch === '"') {
      out += "\\".repeat(slashes * 2 + 1) + '"';
      slashes = 0;
      continue;
    }
    out += "\\".repeat(slashes) + ch;
    slashes = 0;
  }
  return out + "\\".repeat(slashes * 2) + '"';
}

export type StartupFailure = "ENOENT" | "EACCES" | "BAD_EXE" | "JOB_OBJECT" | "SPAWN_FAILED" | "RESOURCE";

export function isProcessResourceError(error: unknown) {
  return ["ENOMEM", "EAGAIN", "EMFILE", "ENFILE"].includes((error as NodeJS.ErrnoException)?.code ?? "");
}

// Cross-platform npm packages omit native executables. Compile the identical
// wrapper in memory there, with no fallback to an uncontained launch.
const wrapper = (mode: string) => `$ErrorActionPreference = 'Stop'
try {
  Add-Type -TypeDefinition @'
${windowsJobSource}
'@
  exit ([MyMateJob]::Main([string[]]@('${mode}')))
} catch {
  exit 1524498433
}`;

function windowsJob(command: Command, env: NodeJS.ProcessEnv, codexWorkspace: boolean) {
  env.ADE_EXECUTABLE = command.file;
  env.ADE_ARGUMENTS = command.args.map(quoteWindowsArgument).join(" ");
  const mode = codexWorkspace ? "codex" : "default";
  const helper = fileURLToPath(new URL("./ade-job.exe", import.meta.url));
  if (existsSync(helper)) return { file: helper, args: [mode] };
  return {
    file: join(process.env.SystemRoot || "C:/Windows", "System32/WindowsPowerShell/v1.0/powershell.exe"),
    args: [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(wrapper(mode), "utf16le").toString("base64"),
    ],
  };
}

export type Frame = Record<string, unknown>;
export type CliStreamErrorCode = "stream_too_large" | "event_too_large" | "invalid_event";
export class CliStreamError extends Error {
  constructor(
    readonly code: CliStreamErrorCode,
    message: string,
    readonly limitBytes?: number
  ) {
    super(message);
    this.name = "CliStreamError";
  }
}

export const DEFAULT_MAX_STREAM_BYTES = 512 * 1024 * 1024;
export const DEFAULT_MAX_EVENT_CHARS = 32 * 1024 * 1024;

export type FrameOptions = {
  tolerateNonJson?: boolean;
  // Long-running, explicitly approved workspace services have arbitrary
  // stdout. Drain it without parsing or retaining project data.
  service?: boolean;
  maxStreamBytes?: number;
  maxEventChars?: number;
};

export function object(value: unknown): Frame {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CliStreamError("invalid_event", "Invalid CLI event");
  }
  return value as Frame;
}

export async function* frames(output: NodeJS.ReadableStream, options?: boolean | FrameOptions) {
  const opts: FrameOptions = typeof options === "boolean" ? { tolerateNonJson: options } : (options ?? {});
  const tolerateNonJson = opts.tolerateNonJson === true;
  const maxStreamBytes = opts.maxStreamBytes ?? DEFAULT_MAX_STREAM_BYTES;
  const maxEventChars = opts.maxEventChars ?? DEFAULT_MAX_EVENT_CHARS;
  output.setEncoding("utf8");
  let pending = "",
    bytes = 0;
  const parseLine = (raw: string): Frame | null => {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (!tolerateNonJson) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        throw new CliStreamError("invalid_event", "Invalid CLI JSON event");
      }
      return object(parsed);
    }
    if (!trimmed.startsWith("{")) return null;
    try {
      return object(JSON.parse(trimmed));
    } catch {
      return null;
    }
  };
  for await (const rawChunk of output) {
    const chunk = typeof rawChunk === "string" ? rawChunk : rawChunk.toString("utf8");
    bytes += Buffer.byteLength(chunk);
    if (bytes > maxStreamBytes) {
      throw new CliStreamError("stream_too_large", "CLI stream too large", maxStreamBytes);
    }
    const firstNl = chunk.indexOf("\n");
    if (firstNl === -1) {
      if (pending.length + chunk.length > maxEventChars) {
        throw new CliStreamError("event_too_large", "CLI event too large", maxEventChars);
      }
      pending += chunk;
      continue;
    }
    if (pending.length + firstNl > maxEventChars) {
      throw new CliStreamError("event_too_large", "CLI event too large", maxEventChars);
    }
    const firstLine = pending + chunk.slice(0, firstNl);
    pending = "";
    const firstFrame = parseLine(firstLine);
    if (firstFrame) yield firstFrame;
    let start = firstNl + 1;
    while (start < chunk.length) {
      const nextNl = chunk.indexOf("\n", start);
      if (nextNl === -1) {
        if (chunk.length - start > maxEventChars) {
          throw new CliStreamError("event_too_large", "CLI event too large", maxEventChars);
        }
        pending = chunk.slice(start);
        break;
      }
      if (nextNl - start > maxEventChars) {
        throw new CliStreamError("event_too_large", "CLI event too large", maxEventChars);
      }
      const frame = parseLine(chunk.slice(start, nextNl));
      if (frame) yield frame;
      start = nextNl + 1;
    }
  }
  if (pending.length > maxEventChars) {
    throw new CliStreamError("event_too_large", "CLI event too large", maxEventChars);
  }
  const tail = parseLine(pending);
  if (tail) yield tail;
}

export function launch(
  command: Command,
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  codexWorkspace = false,
  options?: FrameOptions
) {
  signal.throwIfAborted();
  const win = process.platform === "win32";
  const { file, args } = win ? windowsJob(command, env, codexWorkspace) : command;
  const spawnOptions = { cwd, env, windowsHide: true, detached: !win, shell: false };
  const child = win
    ? spawn(file, args, { ...spawnOptions, stdio: "pipe" })
    : spawn(file, args, { ...spawnOptions, stdio: "pipe" });
  const kill = () => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    if (win) child.kill("SIGKILL");
    else {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }
  };
  if (options?.service) {
    child.stdout.resume();
    if (!win) child.once("exit", () => {
      // An npm wrapper can exit before its child closes inherited pipes.
      // Only target the private process group created with detached:true.
      if (child.pid) try { process.kill(-child.pid, "SIGKILL"); } catch { /* already closed */ }
    });
  }
  let spawnError: StartupFailure | null = null;
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  child.on("error", (err: NodeJS.ErrnoException) => {
    spawnError = !child.pid && isProcessResourceError(err)
      ? "RESOURCE"
      : err.code === "ENOENT"
      ? "ENOENT"
      : err.code === "EACCES" || err.code === "EPERM"
        ? "EACCES"
        : err.code === "ENOEXEC"
          ? "BAD_EXE"
          : "SPAWN_FAILED";
    kill();
  });
  child.stdin.on("error", kill);
  child.stdout.on("error", kill);
  // Windows closes the launcher before its job's processes finish exiting.
  // Drain and discard stderr. This inherited pipe keeps "close" pending until
  // the child releases its handles even when the frame reader stops early.
  // Keep only a bounded suffix for split diagnostics. Never expose stderr
  // (it can contain credentials or raw prompts) to logs or to the renderer.
  let exhausted = false, suffix = "";
  child.stderr?.on("error", kill).on("data", (chunk: Buffer) => {
    if (exhausted) return;
    const text = suffix + chunk.toString("utf8");
    exhausted = /(?:heap|process) out of memory|memory allocation (?:(?:of \d+ bytes|\([a-z_]+\)) )?failed|insufficient memory for the Java Runtime Environment|cannot allocate memory|std::bad_alloc/i.test(text);
    suffix = text.slice(-80);
  });
  signal.addEventListener("abort", kill, { once: true });
  async function startupFailure(): Promise<StartupFailure | null> {
    const code = await closed;
    if (spawnError) return spawnError;
    if (win) {
      if (code === 1524498433) return "JOB_OBJECT";
      if (code === 1524498434) return "ENOENT";
      if (code === 1524498435) return "EACCES";
      if (code === 1524498436) return "BAD_EXE";
      if (code === 1524498437) return "SPAWN_FAILED";
      if (code === 1524498438) return "RESOURCE";
    }
    return null;
  }
  return {
    input: child.stdin,
    output: frames(child.stdout, options),
    closed,
    startupFailure,
    resourceExhausted: () => exhausted,
    async dispose() {
      signal.removeEventListener("abort", kill);
      kill();
      child.stdin.destroy();
      child.stdout.destroy();
      await closed;
    },
  };
}
export type CLI = ReturnType<typeof launch>;
