#!/usr/bin/env node
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const SKIP_DIRS = new Set(["vendor", "node_modules", ".git", "dist"]);
const VALID_EXTS = new Set([".js", ".mjs", ".cjs"]);

function collect(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) collect(join(dir, entry.name), out);
    } else if (entry.isFile() && VALID_EXTS.has(extname(entry.name))) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

const files = [...collect(join(root, "web")), ...collect(join(root, "scripts"))].sort();
let idx = 0;
let failed = false;

async function worker() {
  while (!failed && idx < files.length) {
    const file = files[idx++];
    const code = await new Promise((resolve) => {
      const child = spawn(process.execPath, ["--check", file], { stdio: "inherit" });
      child.on("close", (c) => resolve(c ?? 1));
      child.on("error", () => resolve(1));
    });
    if (code !== 0) {
      failed = true;
      console.error(`Syntax check failed: ${relative(root, file)}`);
      process.exitCode = code;
    }
  }
}

await Promise.all(Array.from({ length: Math.min(8, files.length) }, () => worker()));
if (!failed) console.log(`Syntax check passed (${files.length} files).`);
