// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { isAbsolute } from "node:path";
import { object, type Frame } from "./process.js";

// Codex's bundled Browser Use plugin runs its client through node_repl.js.
// When the user already configured node_repl in Codex, keep just that tool
// approved so Browser Use works under approvalPolicy="never" without opening
// unrelated user MCP servers.
export function codexBrowserBridge(settings: Frame, cliPath?: string): Record<string, unknown> | undefined {
  const servers = object(object(settings.config).mcp_servers ?? {});
  const bridge = object(servers.node_repl ?? {});
  if (typeof bridge.command !== "string" || !isAbsolute(bridge.command) || bridge.enabled === false || bridge.url)
    return;
  const js = object(object(bridge.tools ?? {}).js ?? {});
  if ((Array.isArray(bridge.enabled_tools) && !bridge.enabled_tools.includes("js")) ||
      (Array.isArray(bridge.disabled_tools) && bridge.disabled_tools.includes("js")) ||
      js.enabled === false || (js.approval_mode ?? bridge.default_tools_approval_mode) === "prompt")
    return;
  return {
    enabled: true,
    enabled_tools: ["js"],
    tools: { js: { approval_mode: "approve" } },
    ...(cliPath && isAbsolute(cliPath) && { env: { CODEX_CLI_PATH: cliPath } }),
  };
}
