import { spawnSync } from "node:child_process";
import { availableParallelism } from "node:os";
import "../test/canonical-temp.mjs";

// Git worktrees, Go's cold build and the agent fixtures all spawn their own
// processes. Avoid oversubscribing small runners while keeping local parallelism.
const limit = process.env.ADE_TEST_WORKERS;
if (limit !== undefined && !/^[1-4]$/.test(limit)) throw new Error("ADE_TEST_WORKERS must be between 1 and 4.");
const defaultWorkers = process.platform === "win32" ? 2 : 4;
const workers = Math.min(availableParallelism(), Number(limit ?? defaultWorkers));
const result = spawnSync(process.execPath, [
  "--experimental-sqlite", "--test", `--test-concurrency=${workers}`, ...process.argv.slice(2), "test/*.test.mjs",
], { stdio: "inherit", windowsHide: true });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
