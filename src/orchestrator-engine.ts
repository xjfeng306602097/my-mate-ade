// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
/**
 * Proprietary Closed-Source DAG Orchestrator Engine (Pro / Full Edition).
 *
 * This module is the ONLY bridge between the open-source OrchestratorEngine SPI
 * (`src/orchestrator-spi.ts`) and the private DAG engine (`src/dag/*`, `src/ci-rework.ts`).
 *
 * When exporting the open-source Community Edition (`--edition community`), this
 * file together with `src/dag/` and `src/ci-rework.ts` is physically excluded.
 */
import { APP_VERSION } from "./version.js";
import { analyzeCiFailure } from "./ci-rework.js";
import { Workflows } from "./dag/index.js";
import {
  buildConfirmedWaveProof,
  deserializeWaveProof,
  inspectPendingProofFiles,
  serializeWaveProof,
} from "./dag/isolated-writes.js";
import { publicNode, readChanges } from "./dag/runtime.js";
import {
  completedWrites,
  dependentResults,
  downstream,
  retrySteps,
  roundOutcome,
  work,
} from "./dag/team-graph.js";
import { teamCatalog } from "./dag/team-routing.js";
import {
  applyTeamEvent,
  buildPlayback,
  buildReplayPreview,
  createTeam,
  deleteTeamNode,
  executeTeam,
  isTeamRunning,
  recoverTeam,
  reviewOnlyAction,
  unfinishedDelivery,
  updateTeam,
} from "./dag/team.js";
import {
  FULL_CAPABILITIES,
  ORCHESTRATOR_SPI_PROTOCOL,
  type OrchestratorEngine,
  type OrchestratorTransport,
} from "./orchestrator-spi.js";

export function createOrchestratorEngine(
  transport: OrchestratorTransport = "in-process"
): OrchestratorEngine {
  return {
    info: Object.freeze({
      loaded: true,
      edition: "full",
      protocol: ORCHESTRATOR_SPI_PROTOCOL,
      transport,
      name: "my-mate-ade-dag-pro",
      version: APP_VERSION,
    }),
    capabilities: FULL_CAPABILITIES,
    createWorkflows(dataDir, run, publish, resolveProject, inspectionOnly) {
      return new Workflows(dataDir, run, publish, resolveProject, inspectionOnly) as unknown as ReturnType<
        OrchestratorEngine["createWorkflows"]
      >;
    },
    teamCatalog(providers, cache, signal, route, defaults, extAdapters) {
      return teamCatalog(providers, cache, signal, route, defaults, extAdapters);
    },
    downstream(team, nodeId) {
      return downstream(team as never, nodeId);
    },
    publicNode(node) {
      return publicNode(node as never) as unknown as typeof node;
    },
    readChanges(node) {
      return readChanges(node as never);
    },
    completedWrites(steps) {
      return completedWrites(steps as never) as unknown as typeof steps extends readonly (infer U)[] ? U[] : never;
    },
    dependentResults(team, roots) {
      return dependentResults(team as never, roots as never) as unknown as ReturnType<
        OrchestratorEngine["dependentResults"]
      >;
    },
    retrySteps(steps) {
      return retrySteps(steps as never) as unknown as ReturnType<OrchestratorEngine["retrySteps"]>;
    },
    roundOutcome(team) {
      return roundOutcome(team as never) as unknown as ReturnType<OrchestratorEngine["roundOutcome"]>;
    },
    work(step) {
      return work(step as never);
    },
    analyzeCiFailure(team, input) {
      return analyzeCiFailure(team as never, input);
    },
    applyTeamEvent(team, event, modelEfforts, notify) {
      applyTeamEvent(team as never, event, modelEfforts, notify as never);
    },
    buildPlayback(team, version) {
      return buildPlayback(team as never, version);
    },
    buildReplayPreview(team, nodeId) {
      return buildReplayPreview(team as never, nodeId);
    },
    createTeam(goal, lead, options, modelEfforts) {
      return createTeam(goal, lead, options as never, modelEfforts) as unknown as ReturnType<
        OrchestratorEngine["createTeam"]
      >;
    },
    deleteTeamNode(team, nodeId, liveOnly) {
      deleteTeamNode(team as never, nodeId, liveOnly);
    },
    executeTeam(team, context) {
      return executeTeam(team as never, context as never);
    },
    isTeamRunning(team) {
      return isTeamRunning(team as never);
    },
    recoverTeam(team, reason) {
      return recoverTeam(team as never, reason) as unknown as ReturnType<OrchestratorEngine["recoverTeam"]>;
    },
    reviewOnlyAction(team) {
      return reviewOnlyAction(team as never);
    },
    unfinishedDelivery(team) {
      return unfinishedDelivery(team as never);
    },
    updateTeam(team, event, modelEfforts) {
      return updateTeam(team as never, event, modelEfforts) as unknown as ReturnType<
        OrchestratorEngine["updateTeam"]
      >;
    },
    buildConfirmedWaveProof(root, files, choice) {
      return buildConfirmedWaveProof(root, files, choice) as unknown as ReturnType<
        OrchestratorEngine["buildConfirmedWaveProof"]
      >;
    },
    deserializeWaveProof(raw) {
      return deserializeWaveProof(raw) as unknown as ReturnType<OrchestratorEngine["deserializeWaveProof"]>;
    },
    inspectPendingProofFiles(root, priorFiles) {
      return inspectPendingProofFiles(root, priorFiles);
    },
    serializeWaveProof(proof) {
      return serializeWaveProof(proof as never);
    },
  };
}

export default createOrchestratorEngine;
