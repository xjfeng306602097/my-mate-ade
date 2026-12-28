// Keep xterm offline on all clients and stage platform-native node-pty prebuilds when packaging.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const modules = join(root, "node_modules");
// build-android imports this file and passes its own flags to Node.
const stage = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2];
function copy(from, to) {
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
}

for (const name of ["xterm", "addon-fit"]) {
  const src = join(modules, "@xterm", name);
  const dest = join(stage || root, "web/vendor", name);
  copy(join(src, "lib", name + ".mjs"), dest + ".js");
  copy(join(src, "LICENSE"), dest + ".LICENSE.txt");
  if (name === "xterm") copy(join(src, "css/xterm.css"), dest + ".css");
}

if (stage) {
  const from = join(modules, "node-pty");
  const to = join(stage, "node_modules/node-pty");
  const runtime = (file, executable = false) => {
    const srcFile = join(from, file);
    if (!existsSync(srcFile)) return;
    const dstFile = join(to, file);
    copy(srcFile, dstFile);
    if (executable && process.platform !== "win32") {
      try { chmodSync(dstFile, 0o755); } catch { /* ignore chmod errors */ }
    }
  };
  for (const file of ["package.json", "LICENSE", "deps/winpty/LICENSE"]) runtime(file);
  for (const file of readdirSync(join(from, "lib"), { recursive: true })) {
    if (file.endsWith(".js") && !file.endsWith(".test.js")) runtime(join("lib", file));
  }
  const targetTuple = process.argv[3] || `${process.platform}-${process.arch}`;
  const prebuildDir = join(from, "prebuilds", targetTuple);
  if (existsSync(prebuildDir)) {
    for (const file of readdirSync(prebuildDir)) {
      const full = join(prebuildDir, file);
      if (statSync(full).isFile()) {
        runtime(join("prebuilds", targetTuple, file), file === "spawn-helper" || file.endsWith(".exe"));
      }
    }
  } else if (existsSync(join(from, "build/Release/pty.node"))) {
    runtime("build/Release/pty.node");
    runtime("build/Release/spawn-helper", true);
  }
}
