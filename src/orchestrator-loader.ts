// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
/**
 * Dynamic Orchestrator Engine Loader (Open-Core Boundary).
 *
 * Resolution priority (host-side only; never controllable from RPC or project files):
 * 1. `MY_MATE_ADE_ORCHESTRATOR_ENGINE=none|disabled` -> force Community stub engine.
 * 2. `MY_MATE_ADE_ORCHESTRATOR_ENGINE=<abs-file-path>` -> load external closed-source
 *    engine plugin (ESM module or native/sidecar bridge exporting `createOrchestratorEngine`).
 * 3. Built-in `./orchestrator-engine.js` if present next to this file (Full / Pro build).
 * 4. Fallback to `createCommunityOrchestratorEngine()` (Community Edition).
 */
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  createCommunityOrchestratorEngine,
  validateOrchestratorEngine,
  type OrchestratorEngine,
  type OrchestratorTransport,
} from "./orchestrator-spi.js";

export const communityOrchestratorEngine: OrchestratorEngine = createCommunityOrchestratorEngine();

function resolveExternalEngineUrl(rawSpec: string): URL {
  const trimmed = rawSpec.trim();
  let filePath: string;
  if (trimmed.startsWith("file://")) {
    filePath = fileURLToPath(new URL(trimmed));
  } else {
    if (!isAbsolute(trimmed)) {
      throw new Error("MY_MATE_ADE_ORCHESTRATOR_ENGINE must be an absolute path to a JS/MJS module or 'none'.");
    }
    filePath = resolve(trimmed);
  }
  const st = lstatSync(filePath, { throwIfNoEntry: false });
  if (!st?.isFile() || st.isSymbolicLink() || relative(filePath, realpathSync.native(filePath))) {
    throw new Error("MY_MATE_ADE_ORCHESTRATOR_ENGINE must point to an existing regular file (symlinks rejected).");
  }
  return pathToFileURL(filePath);
}

export async function loadOrchestratorEngineFromPath(
  filePath: string,
  transport: OrchestratorTransport = "external-module"
): Promise<OrchestratorEngine> {
  const url = resolveExternalEngineUrl(filePath);
  const mod = (await import(url.href)) as {
    createOrchestratorEngine?: (transport?: OrchestratorTransport) => unknown;
    default?: unknown;
  };
  const factory =
    typeof mod.createOrchestratorEngine === "function"
      ? mod.createOrchestratorEngine
      : typeof mod.default === "function"
        ? (mod.default as (transport?: OrchestratorTransport) => unknown)
        : undefined;
  const candidate = factory ? factory(transport) : mod.default;
  const validated = validateOrchestratorEngine(candidate);
  if (validated.info.transport === "in-process" && transport !== "in-process") {
    return {
      ...validated,
      info: Object.freeze({ ...validated.info, transport }),
    };
  }
  return validated;
}

async function resolveDefaultEngine(): Promise<OrchestratorEngine> {
  const configured = String(process.env.MY_MATE_ADE_ORCHESTRATOR_ENGINE ?? "").trim();
  if (configured) {
    const lowered = configured.toLowerCase();
    if (lowered === "none" || lowered === "disabled" || lowered === "community") {
      return communityOrchestratorEngine;
    }
    return loadOrchestratorEngineFromPath(configured, "external-module");
  }
  // Construct path dynamically via URL so TypeScript does not require ./orchestrator-engine.ts
  // to exist when compiling the stripped open-source Community Edition.
  const builtinUrl = new URL("./orchestrator-engine.js", import.meta.url);
  const builtinPath = fileURLToPath(builtinUrl);
  if (existsSync(builtinPath)) {
    const mod = (await import(builtinUrl.href)) as {
      createOrchestratorEngine?: (transport?: OrchestratorTransport) => unknown;
      default?: unknown;
    };
    const factory =
      typeof mod.createOrchestratorEngine === "function"
        ? mod.createOrchestratorEngine
        : typeof mod.default === "function"
          ? (mod.default as (transport?: OrchestratorTransport) => unknown)
          : undefined;
    const candidate = factory ? factory("in-process") : mod.default;
    return validateOrchestratorEngine(candidate);
  }
  return communityOrchestratorEngine;
}

const activeEngine: OrchestratorEngine = await resolveDefaultEngine();

export function getOrchestratorEngine(): OrchestratorEngine {
  return activeEngine;
}
