// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { parentPort, workerData } from "node:worker_threads";
import { TurnCheckpoints } from "./turn-checkpoints.js";
import { prepareWorkerCheckpoint, type CaptureJob } from "./workspace-snapshots.js";

const job = workerData as CaptureJob;
const store = new TurnCheckpoints(job.dataDir);
const port = parentPort!;
const cp = await prepareWorkerCheckpoint(store, job);
if (!cp) port.postMessage(false);
else {
  port.once("message", ({ invalid }) => {
    port.postMessage(Boolean(store.publishCheckpoint(cp, invalid)));
    port.close();
  });
  port.postMessage("prepared");
}
