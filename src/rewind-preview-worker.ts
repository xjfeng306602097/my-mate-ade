// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { parentPort, workerData } from "node:worker_threads";
import { TurnCheckpoints } from "./turn-checkpoints.js";
import { availableCheckpoints, type ScanJob, type ScanResult } from "./rewind-previews.js";

const { dataDir, workspace, root, id, cut, pending } = workerData as ScanJob;
const store = new TurnCheckpoints(dataDir);
const result: ScanResult = {
  points: availableCheckpoints(dataDir, workspace).slice(0, 8),
  files: store.previewRewind(id, cut, workspace, root, pending),
};
parentPort!.postMessage(result);
