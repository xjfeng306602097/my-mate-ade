// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import type { Turn } from "./native.js";
import type { AllowedMcpServer } from "../mcp-registry.js";

export const browserModes = ["default", "manual", "auto", "accept-edits", "full"];

// Non-read-only project turns leave browser capabilities to each harness
// (and any project-approved browser MCPs) without per-turn blocking.
export function allowBrowser(
  turn: Pick<Turn, "workspacePath" | "mode" | "temporaryProfile" | "accountId" | "isolated" | "consultation">
) {
  return Boolean(
    turn.workspacePath &&
    !turn.temporaryProfile &&
    !turn.accountId &&
    !turn.isolated &&
    !turn.consultation &&
    browserModes.includes(turn.mode ?? "default")
  );
}

export function acpMcpServers(servers: readonly AllowedMcpServer[] | undefined, capabilities: unknown) {
  const mcp = (capabilities as { mcpCapabilities?: { http?: boolean } } | undefined)?.mcpCapabilities;
  return (servers ?? [])
    .filter(srv => srv.transport === "stdio" || !srv.browser || mcp?.http === true)
    .map(srv =>
      srv.transport === "stdio"
        ? { name: srv.id, command: srv.command, args: srv.args ?? [], env: [] }
        : { name: srv.id, type: "http", url: srv.url, headers: [] }
    );
}
