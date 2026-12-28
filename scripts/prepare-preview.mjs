// Android, Electron and the local web client use the same offline modules.
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import "./prepare-editor.mjs";

// Prune stale compiled JS/CJS outputs whose src/ file was removed, keeping release archives in dist/.
const srcRoot = fileURLToPath(new URL("../src/", import.meta.url));
const distRoot = fileURLToPath(new URL("../dist/", import.meta.url));
if (existsSync(distRoot)) {
  for (const rel of readdirSync(distRoot, { recursive: true })) {
    if (typeof rel !== "string" || !/\.(?:c|m)?js$/i.test(rel)) continue;
    const stem = rel.replace(/\.(?:c|m)?js$/i, "");
    const hasSrc = [".ts", ".cts", ".mts", ".js", ".cjs", ".mjs"].some(ext => existsSync(join(srcRoot, stem + ext)));
    if (!hasSrc) rmSync(join(distRoot, rel), { force: true });
  }
}

const vendor = new URL("../web/vendor/", import.meta.url);
const pdf = new URL("../node_modules/pdfjs-dist/", import.meta.url);
mkdirSync(vendor, { recursive: true });
for (const [from, to] of [
  ["legacy/build/pdf.min.mjs", "pdf.js"],
  ["legacy/build/pdf.worker.min.mjs", "pdf.worker.js"],
  ["LICENSE", "pdf.LICENSE.txt"],
]) copyFileSync(new URL(from, pdf), new URL(to, vendor));

const mqtt = new URL("../node_modules/mqtt/", import.meta.url);
copyFileSync(new URL("dist/mqtt.esm.js", mqtt), new URL("mqtt.js", vendor));
copyFileSync(new URL("LICENSE.md", mqtt), new URL("mqtt.LICENSE.txt", vendor));
