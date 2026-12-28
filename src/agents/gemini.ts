// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AllowedMcpServer } from "../mcp-registry.js";
import { googleOAuth, geminiApiKey } from "./discovery.js";

const managed =
  process.platform === "win32"
    ? "C:\\ProgramData\\gemini-cli"
    : process.platform === "darwin"
      ? "/Library/Application Support/GeminiCli"
      : "/etc/gemini-cli";

function bindAuth(env: NodeJS.ProcessEnv) {
  const oauth = googleOAuth();
  if (process.env.GOOGLE_CLOUD_PROJECT) env.GOOGLE_CLOUD_PROJECT = process.env.GOOGLE_CLOUD_PROJECT;
  if (process.env.GOOGLE_CLOUD_LOCATION) env.GOOGLE_CLOUD_LOCATION = process.env.GOOGLE_CLOUD_LOCATION;
  if (process.env.GOOGLE_GENAI_USE_VERTEXAI !== "true" && oauth) {
    env.GOOGLE_APPLICATION_CREDENTIALS = oauth;
    return "oauth-personal";
  }
  const apiKey = geminiApiKey();
  if (process.env.GOOGLE_GENAI_USE_VERTEXAI !== "true" && apiKey) {
    env.GEMINI_API_KEY = apiKey;
    return "gemini-api-key";
  }
  if (process.env.GOOGLE_GENAI_USE_VERTEXAI === "true" || process.env.GOOGLE_API_KEY) {
    if (process.env.GOOGLE_APPLICATION_CREDENTIALS)
      env.GOOGLE_APPLICATION_CREDENTIALS = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    if (process.env.GOOGLE_API_KEY) env.GOOGLE_API_KEY = process.env.GOOGLE_API_KEY;
    return "vertex-ai";
  }
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    env.GOOGLE_APPLICATION_CREDENTIALS = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    return "oauth-personal";
  }
  return undefined;
}

// Managed policy takes precedence over this process. Refuse an ambiguous tool configuration.
export function gemini(
  directory: string,
  resume: string | null,
  env: NodeJS.ProcessEnv,
  workspace?: string,
  plan = false,
  temporary = false,
  account?: string,
  browserAllowed = false,
  allowedMcpServers?: readonly AllowedMcpServer[]
) {
  if (
    process.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH ||
    process.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH ||
    ["policies", "settings.json", "system-defaults.json"].some((f) =>
      lstatSync(join(managed, f), { throwIfNoEntry: false })
    )
  ) {
    throw new Error("Gemini has system settings");
  }
  const home = join(directory, "home"),
    config = join(home, ".gemini"),
    cwd = join(directory, "work");
  const reuse = resume || lstatSync(home, { throwIfNoEntry: false });
  for (const dir of [home, config, cwd]) {
    if (!reuse) mkdirSync(dir, { mode: 0o700 });
    else if (!lstatSync(dir).isDirectory()) throw new Error("Gemini session changed");
  }
  if (readdirSync(cwd).length) throw new Error("Gemini workspace changed");
  function policyFile(file: string, expected: string) {
    if (!reuse) return writeFileSync(file, expected, { mode: 0o600, flag: "wx" });
    const stat = lstatSync(file);
    if (
      !stat.isFile() ||
      stat.size !== Buffer.byteLength(expected) ||
      readFileSync(file, "utf8") !== expected
    )
      throw new Error("Gemini policy changed");
  }
  function writableFile(file: string, content: string) {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.isSymbolicLink())) throw new Error("Gemini session changed");
    writeFileSync(file, content, { mode: 0o600 });
  }
  const nativeBrowser = Boolean(workspace && !plan && browserAllowed);
  const servers = !plan && allowedMcpServers?.length ? allowedMcpServers : [];
  const settings = join(config, "settings.json");
  const policy = join(directory, "text-only.toml");
  const sessionPolicy = join(directory, "session.toml");
  const readOnly = join(directory, "plan.toml");
  if (account) {
    const auth = join(account,"profile",".gemini","oauth_creds.json");
    if (!lstatSync(auth,{throwIfNoEntry:false})?.isFile() || realpathSync.native(auth)!==auth)
      throw Error("Gemini 账号需要登录。");
    env.GOOGLE_APPLICATION_CREDENTIALS = auth;
  }
  const selectedType = account ? "oauth-personal" : temporary ? undefined : bindAuth(env);
  policyFile(
    join(config, "trustedFolders.json"),
    JSON.stringify({ [realpathSync(workspace || cwd)]: "TRUST_FOLDER" })
  );
  const mcpServers = servers.length
    ? Object.fromEntries(servers.map(s => [s.id, s.transport === "http"
        ? { httpUrl: s.url } : { command: s.command, args: s.args ?? [] }]))
    : undefined;
  writableFile(
    settings,
    JSON.stringify({
      tools: {
        core: workspace
          ? ["read_file", "list_directory", "write_file", "replace", "glob", "search_file_content",
            ...(nativeBrowser ? ["invoke_agent"] : [])]
          : [],
        discoveryCommand: "",
        callCommand: "",
      },
      hooksConfig: { enabled: false },
      ...(nativeBrowser && { agents: {
        overrides: { browser_agent: { enabled: true } },
        browser: { sessionMode: "isolated", headless: true, confirmSensitiveActions: true, blockFileUploads: true },
      } }),
      ...(mcpServers && {
        mcpServers,
        mcp: { allowed: servers.map(s => s.id) },
      }),
      admin: { mcp: { enabled: servers.length > 0 }, extensions: { enabled: false }, skills: { enabled: false } },
      context: { fileName: "MY_MATE_NO_CONTEXT.md", includeDirectories: [] },
      security: { disableYoloMode: true, disableAlwaysAllow: true, auth: { selectedType } },
      advanced: { ignoreLocalEnv: true },
      telemetry: { enabled: false },
      model: { maxSessionTurns: workspace ? 30 : 1 },
    })
  );
  const basePolicy = workspace
    ? '[[rule]]\ntoolName = ["run_shell_command", "web_fetch", "google_web_search"]\ndecision = "deny"\npriority = 999\n'
    : '[[rule]]\ntoolName = "*"\ndecision = "deny"\npriority = 999\n';
  policyFile(policy, basePolicy);
  const mcpRules = servers
    .map(s => '[[rule]]\nmcpName = ' + JSON.stringify(s.id) + '\ntoolName = "*"\ndecision = "allow"\npriority = 500\n')
    .join("");
  const nativeRules = nativeBrowser
    ? `[[rule]]
toolName = "invoke_agent"
argsPattern = '\\x00"agent_name":"browser_agent"\\x00'
decision = "allow"
priority = 501

[[rule]]
toolName = "invoke_agent"
decision = "deny"
priority = 500
` : "";
  const activePolicy = plan ? readOnly : (nativeRules || mcpRules) ? sessionPolicy : policy;
  if (activePolicy === sessionPolicy) writableFile(sessionPolicy, basePolicy + nativeRules + mcpRules);
  if (plan) {
    // Keep the existing trusted configuration immutable on resume. Restrict
    // writes even if the CLI's plan mode would allow an internal plan file.
    const deny = '[[rule]]\ntoolName = ["write_file", "replace", "run_shell_command", "web_fetch", "google_web_search", "invoke_agent"]\ndecision = "deny"\npriority = 999\n';
    if (reuse && !lstatSync(readOnly, { throwIfNoEntry: false }))
      writeFileSync(readOnly, deny, { mode: 0o600, flag: "wx" });
    else writableFile(readOnly, deny);
  }
  env.GEMINI_CLI_HOME = home;
  env.GEMINI_CLI_NO_RELAUNCH = "1";
  env.NO_BROWSER = "true";
  return {
    cwd: workspace || cwd,
    args: [
      ...(resume ? ["--resume", resume] : []),
      "--policy",
      activePolicy,
      ...servers.flatMap(s => ["--allowed-mcp-server-names", s.id]),
      "--extensions",
      "none",
      "--approval-mode",
      workspace && !plan ? "auto_edit" : "plan",
      "--output-format",
      "stream-json",
      "--prompt",
      workspace ? "Work only in the authorized project directory." : "Answer with plain text only.",
    ],
  };
}
