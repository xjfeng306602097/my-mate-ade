// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { lstatSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Run, Turn } from "./native.js";

// A fresh CLI profile per invocation, outside the project. This is environment
// isolation, not an OS sandbox. Never copy a user's credentials or memories.
export async function withTemporaryProfile(turn: Turn, run: Run) {
  return withTemporaryDirectory(directory => run({ ...turn, directory, threadId: null, allowedMcpServers: [] }));
}

export async function withTemporaryDirectory<T>(run: (directory:string)=>Promise<T>) {
  const parent = realpathSync.native(tmpdir());
  const directory = mkdtempSync(join(parent, "ade-turn-"));
  try {
    return await run(directory);
  } finally {
    // Only the exact directory allocated above can be removed. No path is
    // read from a provider response or the workspace.
    await rm(directory, {recursive: true, force: true, maxRetries: 3})
      .catch(() => console.warn("无法完全清理本轮 Agent 临时配置目录。"));
  }
}

export function isolateEnvironment(env: NodeJS.ProcessEnv, directory: string) {
  const folder = (name: string) => {
    const path = join(directory, name);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    if (!lstatSync(path).isDirectory() || realpathSync.native(path) !== join(realpathSync.native(directory), name))
      throw Error("Agent 配置目录不可用。");
    return path;
  };
  const home = folder("profile"), temp = folder("tmp");
  // Avoid inheriting provider-specific config paths, proxy credentials or
  // arbitrary secrets supplied in an adapter's custom environment.
  const portable = /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|OS|PROGRAMFILES(?:\(X86\))?|PROGRAMW6432|PROGRAMDATA|LANG|LC_[A-Z_]+|TZ|TERM|COLORTERM|NO_COLOR|FORCE_COLOR|ELECTRON_RUN_AS_NODE|PYTHONIOENCODING|PYTHONUTF8|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|SSL_CERT_DIR|NPM_CONFIG_OFFLINE|NPM_CONFIG_AUDIT|UV_OFFLINE|GIT_TERMINAL_PROMPT|NODE_TLS_REJECT_UNAUTHORIZED)$/i;
  for (const name of Object.keys(env)) {
    if (!portable.test(name) || (name.toUpperCase() === "NODE_TLS_REJECT_UNAUTHORIZED" && env[name] !== "1")) delete env[name];
  }
  Object.assign(env, {
    HOME: home, USERPROFILE: home, APPDATA: folder("roaming"), LOCALAPPDATA: folder("local"),
    XDG_CONFIG_HOME: folder("config"), XDG_CACHE_HOME: folder("cache"),
    XDG_DATA_HOME: folder("data"), XDG_STATE_HOME: folder("state"),
    TMP: temp, TEMP: temp, TMPDIR: temp, CODEX_HOME: folder("codex"),
    CLAUDE_CONFIG_DIR: folder("claude"), GEMINI_CLI_HOME: home, GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
  });
}
