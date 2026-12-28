import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Pinned to the official 2026.12.0 release and its published SHA256.
const url =
  "https://github.com/cloudflare/cloudflared/releases/download/2026.12.0/cloudflared-windows-amd64.exe";
const sha256 = "d0e5ea55d46d0d28e5b55029f5a960b08751594634eb75e43652aeeb0082bcba";
const size = 55584112;
const directory = resolve(dirname(fileURLToPath(import.meta.url)), "..", ".cache", "cloudflared");
const target = resolve(directory, "cloudflared.exe");
const temporary = resolve(directory, `.cloudflared-${randomUUID()}.tmp`);

async function digest(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function main() {
  if (process.platform !== "win32" || process.arch !== "x64")
    throw new Error("This installer supports Windows x64 only.");
  await mkdir(directory, { recursive: true });
  try {
    if ((await stat(target)).size === size && (await digest(target)) === sha256) {
      console.log(`Already installed and verified: ${target}`);
      return;
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  try {
    // Use the Windows copy, ignore user curl configuration and require HTTPS throughout.
    await new Promise((done, reject) => {
      const child = spawn(
        resolve(process.env.SystemRoot || "C:/Windows", "System32", "curl.exe"),
        [
          "--disable",
          "--fail",
          "--location",
          "--proto",
          "=https",
          "--proto-redir",
          "=https",
          "--max-redirs",
          "5",
          "--max-filesize",
          String(size),
          "--connect-timeout",
          "30",
          "--max-time",
          "3600",
          "--output",
          temporary,
          url,
        ],
        { stdio: "inherit", windowsHide: true }
      );
      child.once("error", reject);
      child.once("close", (code) =>
        code === 0 ? done() : reject(new Error(`Download failed (curl exit ${code}).`))
      );
    });
    if ((await stat(temporary)).size !== size || (await digest(temporary)) !== sha256)
      throw new Error("Downloaded file failed size or SHA256 verification.");
    await rename(temporary, target);
    console.log(`Installed and verified: ${target}`);
  } finally {
    await rm(temporary, { force: true });
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
