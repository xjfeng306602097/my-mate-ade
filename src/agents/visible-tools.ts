// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import type { SessionUpdate } from "./index.js";
import type { Entry } from "./lifecycle.js";

type ReadCheck = (workspace: string) => void;

// A paired device may read a chat without having file access. Bind each
// path to the original grant, never the current directory of the session.
export function visibleEntry(entry: Entry, check?: ReadCheck): Entry {
  if (!entry.tool_workspace && !entry.chrome_report && !entry.tool?.targets && !entry.tool?.builtinSkill) return entry;
  const { tool_workspace, ...row } = entry;
  if (check && tool_workspace) {
    try {
      check(tool_workspace);
      return row;
    } catch { /* retain the operation and its outcome */ }
  }
  if (row.tool) {
    const { targets, builtinSkill, ...tool } = row.tool;
    row.tool = tool;
  }
  delete row.chrome_report;
  return row;
}

export function visibleUpdate(event: SessionUpdate, check?: ReadCheck): SessionUpdate {
  if (!("entry" in event)) return event;
  const entry = visibleEntry(event.entry, check);
  return event.entry === entry ? event : { ...event, entry };
}
