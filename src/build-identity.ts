// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import buildFiles from "./build-files.cjs";
import { APP_VERSION } from "./version.js";

type Stamp = { version: string; source_fingerprint: string; runtime_fingerprint: string; built_at: string };
function readStamp(root: string): Stamp | undefined {
  try {
    const file = join(root, "dist", "build-info.json");
    const npm = !existsSync(file) && !existsSync(join(root, "src/core.ts"));
    const data = JSON.parse(readFileSync(npm ? join(root, "dist", "cli-build-info.json") : file, "utf8"));
    if (typeof data.version !== "string" || typeof data.built_at !== "string" ||
        !Number.isFinite(Date.parse(data.built_at)) ||
        ![data.source_fingerprint, data.runtime_fingerprint].every(s => typeof s === "string" && /^[a-f0-9]{64}$/.test(s))) return;
    // Never forward arbitrary fields or local paths from a manifest to a phone.
    const {version, source_fingerprint, runtime_fingerprint, built_at} = data;
    return {version, source_fingerprint, runtime_fingerprint, built_at};
  } catch { return; }
}

// Capture once per process. Re-reading the manifest alone after an update
// would claim that an existing host had loaded the new code.
export function buildMonitor(root: string, version = APP_VERSION) {
  const loaded = readStamp(root);
  let pending: Stamp | undefined;
  function inspect() {
    const disk = readStamp(root);
    pending = disk;
    if (!loaded) return disk ? "restart" : "unknown";
    if (!disk || disk.version !== loaded.version || disk.runtime_fingerprint !== loaded.runtime_fingerprint ||
        disk.source_fingerprint !== loaded.source_fingerprint) return disk ? "restart" : "incomplete";
    try {
      if (version !== disk.version || buildFiles.runtimeDigest(root).sha256 !== disk.runtime_fingerprint) return "incomplete";
      if (existsSync(join(root, "src/core.ts")) && buildFiles.sourceDigest(root).sha256 !== disk.source_fingerprint) return "rebuild";
      return "current";
    } catch { return "incomplete"; }
  }
  let last = -Infinity;
  let status = "unknown";
  return (refresh = false) => {
    // Overview is polled frequently. File reads are for startup, doctor and
    // explicit checks only, plus a bounded refresh for long-running hosts.
    if (refresh || performance.now() - last > 60_000) {
      status = inspect();
      last = performance.now();
    }
    return { ...loaded, status, ...(pending && status === "restart" && {
      pending_version: pending.version, pending_fingerprint: pending.source_fingerprint,
    }) };
  };
}

export const hostBuild = buildMonitor(fileURLToPath(new URL("../", import.meta.url)));
