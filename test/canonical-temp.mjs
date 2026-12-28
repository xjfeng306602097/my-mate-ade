import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";

// Fixtures stand in for canonical roots returned by Workspaces. CI can supply
// /var instead of /private/var on macOS or a short (8.3) Windows profile path.
// Keep the same temp directory and pass its physical path to subprocesses too.
const root = realpathSync.native(tmpdir());
process.env.TMPDIR = process.env.TMP = process.env.TEMP = root;
