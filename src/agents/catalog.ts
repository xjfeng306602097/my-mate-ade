// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { execFile } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { environment, findCommand, type Command, type Provider } from "./discovery.js";
import { modelEfforts } from "./harness.js";
import { launch, object } from "./process.js";

type Model = { id: string; name: string; efforts?: string[] };
type Catalog = { source: "cli" | "cache" | "aliases" | "none"; models: Model[]; defaultEfforts?: string[] };

export function validateModel(value: unknown): string | undefined {
  if (value == null || value === "") return undefined;
  if (
    typeof value !== "string" ||
    value.length > 128 ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._:/+-]*(?:\[1m\])?$/.test(value) ||
    value.includes("..") ||
    value.includes("//")
  )
    throw new Error("无效的模型 ID。");
  return value;
}

function list(source: Catalog["source"], entries: [unknown, unknown, unknown?][], provider?: Provider): Catalog {
  // Never return raw CLI output or error text. The cache strips internal effort IDs from menu RPCs.
  const models = new Map<string, Model>();
  for (const [key, label, levels] of entries) {
    if (models.size >= 128) break;
    try {
      const id = validateModel(key);
      if (!id || models.has(id)) continue;
      const name =
        typeof label === "string" && /^[\p{L}\p{N}][\p{L}\p{N} ._:/+(),\[\]-]{0,95}$/u.test(label)
          ? label
          : id;
      const efforts = provider && modelEfforts(provider, levels);
      models.set(id, { id, name, ...(efforts && { efforts }) });
    } catch {
      // Skip a malformed row without dropping the remaining catalog.
    }
  }
  return { source: models.size ? source : "none", models: [...models.values()] };
}

function codex(output: string, source: Catalog["source"]) {
  const rows = JSON.parse(output).models;
  if (!Array.isArray(rows)) throw new Error("Invalid catalog");
  return list(
    source,
    rows.filter((r) => r?.visibility === "list").map((r) => [r.slug, r.display_name, r.supported_reasoning_levels]),
    "codex"
  );
}

// Match the native turn's executable, model IDs and actual default. This is
// initialization and metadata only: never start a thread or submit a prompt.
export async function codexServerCatalog(command: Command): Promise<Catalog> {
  const cli = launch({
    file: command.file, args: [...command.args, "app-server", "--stdio",
      "-c", 'sandbox_mode="read-only"', "-c", 'approval_policy="never"',
      "--disable", "apps", "--disable", "shell_tool", "--disable", "plugins", "--disable", "hooks",
      "--disable", "multi_agent", "-c", "mcp_servers={}", "-c", 'web_search="disabled"', "-c", "project_doc_max_bytes=0"],
  }, homedir(), environment("codex", command), AbortSignal.timeout(5500), false, {
    maxStreamBytes: 8 * 1024 * 1024,
    maxEventChars: 2 * 1024 * 1024,
  });
  const send = (message: object) => cli.input.write(JSON.stringify(message) + "\n");
  try {
    send({ id: 1, method: "initialize", params: {
      clientInfo: { name: "my_mate_ade", title: "My Mate ADE", version: "1" },
      capabilities: { experimentalApi: false, requestAttestation: false },
    } });
    let ready = false;
    for await (const msg of cli.output) {
      if (msg.method) continue;
      if (msg.error) break;
      if (!ready && msg.id === 1 && msg.result) {
        ready = true;
        send({ method: "initialized" });
        send({ id: 2, method: "model/list", params: { limit: 100, includeHidden: false } });
      } else if (ready && msg.id === 2) {
        const rows = object(msg.result).data;
        if (!Array.isArray(rows)) break;
        const visible = rows.filter(row => row && !row.hidden);
        const result = list("cli", visible.map(row => [
          row.model ?? row.id, row.displayName, row.supportedReasoningEfforts,
        ]), "codex");
        const current = visible.find(row => row.isDefault === true);
        const efforts = current && result.models.find(row => row.id === (current.model ?? current.id))?.efforts;
        if (efforts) result.defaultEfforts = [...efforts];
        return result;
      }
    }
    throw new Error("Codex model list unavailable");
  } finally {
    await cli.dispose();
  }
}

async function codexCache() {
  const home = process.env.CODEX_HOME || join(homedir(), ".codex");
  if (!isAbsolute(home)) return;
  const file = join(home, "models_cache.json");
  const stat = await lstat(file);
  if (stat.isFile() && stat.size <= 8 * 1024 * 1024) return codex(await readFile(file, "utf8"), "cache");
}

function claude(output: string) {
  const efforts = (row: { supportsEffort?: boolean; supportedEffortLevels?: unknown } | undefined) =>
    row?.supportsEffort === false ? [] : modelEfforts("claude", row?.supportedEffortLevels);
  for (const line of output.split("\n")) {
    if (!line.trim()) continue;
    let frame;
    try { frame = JSON.parse(line); } catch { continue; }
    const response = frame?.response;
    if (
      frame?.type !== "control_response" ||
      response?.subtype !== "success" ||
      response.request_id !== "ade-init"
    )
      continue;
    const rows = response.response?.models;
    if (Array.isArray(rows)) {
      // The UI already has a single "use CLI default" choice.
      const result = list(
        "cli",
        rows.filter((r) => r?.value !== "default").map((r) => [r?.value, r?.displayName, efforts(r)]),
        "claude"
      );
      const defaults = efforts(rows.find(row => row?.value === "default"));
      if (defaults) result.defaultEfforts = defaults;
      return result;
    }
  }
}

export async function readCatalog(provider: Provider, command: Command): Promise<Catalog> {
  function query(args: string[], timeout = 10_000, input = "") {
    return new Promise<string>((resolve, reject) => {
      const child = execFile(
        command.file,
        [...command.args, ...args],
        {
          cwd: homedir(),
          env: environment(provider, command),
          windowsHide: true,
          timeout,
          killSignal: "SIGKILL",
          maxBuffer: provider === "codex" ? 8 * 1024 * 1024 : 1024 * 1024,
        },
        (error, stdout, stderr) => {
          if (error) reject(new Error("Model discovery failed"));
          else resolve(args[0] === "--help" ? stdout + "\n" + stderr : stdout);
        }
      );
      child.stdin?.on("error", () => {}).end(input);
    });
  }
  try {
    switch (provider) {
      case "codex": {
        // Desktop and CLI may share CODEX_HOME while serving different model sets.
        // Prefer the actual executable's catalog, then the last local snapshot.
        const current = await query(["debug", "models"], 7000)
          .then((raw) => codex(raw, "cli"))
          .catch(() => undefined);
        if (current?.models.length) return current;
        const cached = await codexCache().catch(() => undefined);
        if (cached?.models.length) return cached;
        return codex(await query(["debug", "models", "--bundled"], 3000), "cli");
      }
      case "claude": {
        // SDK initialization only. No user message, turn or persisted session.
        const request = {
          type: "control_request",
          request_id: "ade-init",
          request: { subtype: "initialize", hooks: {} },
        };
        const output = await query(
          [
            "--print",
            "--setting-sources",
            "user",
            "--no-chrome",
            "--tools",
            "",
            "--strict-mcp-config",
            "--mcp-config",
            '{"mcpServers":{}}',
            "--settings",
            '{"disableAllHooks":true,"disableClaudeAiConnectors":true}',
            "--no-session-persistence",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
          ],
          10_000,
          JSON.stringify(request) + "\n"
        );
        const result = claude(output);
        if (result?.models.length) return result;
        break;
      }
      case "gemini": {
        const rows = JSON.parse(await query(["--list-models", "--output-format", "json"]));
        if (Array.isArray(rows)) {
          const result = list(
            "cli",
            rows.map((r) => [r?.id ?? r?.modelId, r?.displayName ?? r?.name])
          );
          if (result.models.length) return result;
        }
        break;
      }
      case "antigravity": {
        // On older versions a bare positional argument could be a prompt.
        const help = await query(["--help"], 2_000);
        if (!/^\s*models\s+List available models\b/im.test(help)) break;
        const rows = (await query(["models"], 12_000)).split(/\r?\n/);
        return list(
          "cli",
          rows
            .map((line) => line.split("\t"))
            .filter((r) => r.length === 2)
            .map(([id, name]) => [id, name])
        );
      }
    }
  } catch {
    // Missing commands and auth errors must not prevent using the default model.
  }
  if (provider === "claude")
    return list("aliases", [
      ["opus", "Opus"],
      ["sonnet", "Sonnet"],
      ["haiku", "Haiku"],
    ]);
  if (provider === "gemini")
    return list("aliases", [
      ["auto", "Auto"],
      ["pro", "Pro"],
      ["flash", "Flash"],
    ]);
  return { source: "none", models: [] };
}

export async function catalog(provider: Provider): Promise<Catalog> {
  const command = findCommand(provider);
  if (!command) return { source: "none", models: [] };
  if (provider === "codex" && process.env.MY_MATE_CODEX_TRANSPORT !== "exec") {
    const native = await codexServerCatalog(command).catch(() => undefined);
    if (native?.models.length) return native;
  }
  return readCatalog(provider, command);
}
