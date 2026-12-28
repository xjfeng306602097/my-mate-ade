#!/usr/bin/env node
/**
 * Portable desktop packager for macOS (.app zip) and Linux (.tar.gz).
 * Supports `--public` (never copies personal relay file) and `--check` (validates
 * dependencies, license notices, web assets, and build prerequisites on any OS).
 */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync,
  readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stageCompanions } from "./stage-companions.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const checkOnly = process.argv.includes("--check");
const requireSign = process.argv.includes("--require-sign");
const profileIdx = process.argv.indexOf("--profile");
const profileArg = profileIdx >= 0 ? String(process.argv[profileIdx + 1] || "").trim().toLowerCase() : "";
if (profileArg && profileArg !== "public" && profileArg !== "personal") {
  throw new Error(`Invalid --profile value: ${profileArg} (expected public or personal)`);
}
if (profileArg === "personal" && (process.argv.includes("--public") || process.env.CI === "true")) {
  throw new Error("Cannot combine --profile personal with --public or CI=true");
}
const isPublic = process.argv.includes("--public") || profileArg === "public" || process.env.CI === "true";

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const version = pkg.version;
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`Invalid package.json version: ${version}`);

const RUNTIME_DEPS = [
  "https-proxy-agent", "agent-base", "debug", "ms", "ws",
  "qrcode-generator", "proxy-agent-negotiate", "ignore",
];
const MIT_NOTICES = {
  "qrcode-generator": "Copyright (c) 2009 Kazuhiko Arase\nCopyright (c) 2011 Kazuhiko Arase",
  "proxy-agent-negotiate": "Copyright (c) Nathan Rajlich <nathan@tootallnate.net>",
};
// Both MIT packages declare "MIT" in package.json but omit a standalone LICENSE file.
// Keep the standard MIT template explicit so changing ADE's root LICENSE never corrupts third-party notices.
const MIT_LICENSE_TEMPLATE = `MIT License

__COPYRIGHT__

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

for (const dep of RUNTIME_DEPS) {
  if (!existsSync(join(root, "node_modules", dep, "package.json"))) {
    throw new Error(`Missing runtime dependency: ${dep}`);
  }
}
for (const reqWeb of ["index.html", "app.js", "browser-vault.js", "manifest.webmanifest", "sw.js", "logo.svg", "apple-touch-icon.png", "icon-192.png", "icon-512.png"]) {
  if (!existsSync(join(root, "web", reqWeb))) {
    throw new Error(`Missing required web asset: web/${reqWeb}`);
  }
}

if (checkOnly) {
  console.log(`Unix packaging check passed (v${version}, ${RUNTIME_DEPS.length} runtime deps verified).`);
  process.exit(0);
}

if (process.platform !== "darwin" && process.platform !== "linux") {
  throw new Error(`package-unix.mjs builds on darwin or linux (current: ${process.platform}; use package-windows.ps1 on Windows).`);
}

const isMac = process.platform === "darwin";
const stage = join(root, "tmp", `${process.platform}-package-${randomUUID().replace(/-/g, "")}`);
mkdirSync(stage, { recursive: true });
mkdirSync(join(root, "dist"), { recursive: true });

function copySelected(srcRoot, dstRoot, predicate) {
  for (const entry of readdirSync(srcRoot, { withFileTypes: true })) {
    const srcPath = join(srcRoot, entry.name);
    const dstPath = join(dstRoot, entry.name);
    if (entry.isDirectory()) {
      if (!/^(log|test|tests|__tests__|example|examples|experiment|coverage)$/.test(entry.name)) {
        copySelected(srcPath, dstPath, predicate);
      }
    } else if (entry.isFile() && predicate(entry.name, srcPath)) {
      mkdirSync(dirname(dstPath), { recursive: true });
      copyFileSync(srcPath, dstPath);
    }
  }
}

const electronDist = join(root, "node_modules", "electron", "dist");
let appDir;

if (isMac) {
  const srcApp = join(electronDist, "Electron.app");
  const dstApp = join(stage, "My Mate ADE.app");
  execFileSync("ditto", [srcApp, dstApp]);
  rmSync(join(dstApp, "Contents", "Resources", "default_app.asar"), { force: true });
  const plistPath = join(dstApp, "Contents", "Info.plist");
  let plist = readFileSync(plistPath, "utf8");
  plist = plist
    .replace(/(<key>CFBundleDisplayName<\/key>\s*<string>)[^<]*(<\/string>)/, "$1My Mate ADE$2")
    .replace(/(<key>CFBundleName<\/key>\s*<string>)[^<]*(<\/string>)/, "$1My Mate ADE$2")
    .replace(/(<key>CFBundleIdentifier<\/key>\s*<string>)[^<]*(<\/string>)/, "$1com.mymate.ade$2")
    .replace(/(<key>CFBundleShortVersionString<\/key>\s*<string>)[^<]*(<\/string>)/, `$1${version}$2`)
    .replace(/(<key>CFBundleVersion<\/key>\s*<string>)[^<]*(<\/string>)/, `$1${version}$2`);
  writeFileSync(plistPath, plist);
  appDir = join(dstApp, "Contents", "Resources", "app");
} else {
  execFileSync("cp", ["-a", electronDist + "/.", stage]);
  rmSync(join(stage, "resources", "default_app.asar"), { force: true });
  if (existsSync(join(stage, "electron"))) {
    renameSync(join(stage, "electron"), join(stage, "my-mate-ade"));
    chmodSync(join(stage, "my-mate-ade"), 0o755);
  }
  appDir = join(stage, "resources", "app");
}

mkdirSync(appDir, { recursive: true });
copyFileSync(join(root, "package.json"), join(appDir, "package.json"));
for (const legalFile of ["LICENSE", "NOTICE", "TRADEMARK.md"]) {
  if (existsSync(join(root, legalFile))) copyFileSync(join(root, legalFile), join(appDir, legalFile));
}

const localRelay = join(root, "hosted-relay.local.json");
const hasPersonalRelay = !isPublic && existsSync(localRelay);
if (hasPersonalRelay) {
  console.warn("PERSONAL BUILD: embedding hosted-relay.local.json into personal archive (DO NOT DISTRIBUTE PUBLICLY).");
  copyFileSync(localRelay, join(appDir, "hosted-relay.local.json"));
} else {
  rmSync(join(appDir, "hosted-relay.local.json"), { force: true });
}

execFileSync(process.execPath, [join(root, "scripts", "prepare-preview.mjs")], { stdio: "inherit" });
execFileSync(process.execPath, [join(root, "scripts", "build-info.mjs"), "--client"], { stdio: "inherit" });
execFileSync(
  process.execPath,
  [join(root, "node_modules", "typescript", "bin", "tsc"), "-p", join(root, "tsconfig.json"), "--outDir", join(appDir, "dist")],
  { stdio: "inherit" }
);

function pruneNonJs(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) pruneNonJs(full);
    else if (![".js", ".cjs"].includes(extname(entry.name)) || /\.(test|spec)\./i.test(entry.name)) {
      rmSync(full, { force: true });
    }
  }
}
pruneNonJs(join(appDir, "dist"));

copySelected(
  join(root, "web"),
  join(appDir, "web"),
  (name) => ([".js", ".css", ".html", ".svg", ".png", ".webmanifest"].includes(extname(name)) || name.endsWith(".LICENSE.txt")) && !/(test|spec)/i.test(name)
);

mkdirSync(join(appDir, "scripts"), { recursive: true });
copyFileSync(join(root, "scripts", "ade-cli.mjs"), join(appDir, "scripts", "ade-cli.mjs"));

for (const dep of RUNTIME_DEPS) {
  copySelected(
    join(root, "node_modules", dep),
    join(appDir, "node_modules", dep),
    (name) => [".js", ".cjs", ".mjs", ".json"].includes(extname(name)) || /^(licen[cs]e|copying|notice)(\..*)?$/i.test(name)
  );
}
for (const [dep, holder] of Object.entries(MIT_NOTICES)) {
  const depPkg = JSON.parse(readFileSync(join(appDir, "node_modules", dep, "package.json"), "utf8"));
  if (depPkg.license !== "MIT") throw new Error(`Check licensing for ${dep}`);
  writeFileSync(
    join(appDir, "node_modules", dep, "LICENSE"),
    MIT_LICENSE_TEMPLATE.replace("__COPYRIGHT__", holder)
  );
}

execFileSync(process.execPath, [join(root, "scripts", "prepare-terminal.mjs"), appDir], { stdio: "inherit" });
execFileSync(process.execPath, [join(root, "scripts", "build-info.mjs"), appDir], { stdio: "inherit" });
stageCompanions(appDir, process.env.MY_MATE_ADE_BUNDLE_APK);

const adeWrapper = join(stage, "ade");
if (isMac) {
  const inAppAde = join(stage, "My Mate ADE.app", "Contents", "Resources", "ade");
  writeFileSync(
    inAppAde,
    [
      "#!/usr/bin/env sh",
      'SELF="$0"',
      'if [ -L "$SELF" ] && command -v readlink >/dev/null 2>&1; then',
      '  LINK="$(readlink "$SELF")"',
      '  case "$LINK" in /*) SELF="$LINK" ;; *) SELF="$(dirname -- "$SELF")/$LINK" ;; esac',
      "fi",
      'RES_DIR="$(CDPATH= cd -- "$(dirname -- "$SELF")" && pwd)"',
      'APP_BUNDLE="$(CDPATH= cd -- "$RES_DIR/../.." && pwd)"',
      'ELECTRON_RUN_AS_NODE=1 exec "$APP_BUNDLE/Contents/MacOS/Electron" "$APP_BUNDLE/Contents/Resources/app/scripts/ade-cli.mjs" "$@"',
      "",
    ].join("\n")
  );
  chmodSync(inAppAde, 0o755);
  writeFileSync(
    adeWrapper,
    [
      "#!/usr/bin/env sh",
      'SELF="$0"',
      'if [ -L "$SELF" ] && command -v readlink >/dev/null 2>&1; then',
      '  LINK="$(readlink "$SELF")"',
      '  case "$LINK" in /*) SELF="$LINK" ;; *) SELF="$(dirname -- "$SELF")/$LINK" ;; esac',
      "fi",
      'DIR="$(CDPATH= cd -- "$(dirname -- "$SELF")" && pwd)"',
      'if [ -d "$DIR/My Mate ADE.app" ]; then APP_BUNDLE="$DIR/My Mate ADE.app"',
      'elif [ -d "/Applications/My Mate ADE.app" ]; then APP_BUNDLE="/Applications/My Mate ADE.app"',
      'elif [ -d "$HOME/Applications/My Mate ADE.app" ]; then APP_BUNDLE="$HOME/Applications/My Mate ADE.app"',
      'else echo "My Mate ADE.app not found next to ade or in /Applications." >&2; exit 1; fi',
      'ELECTRON_RUN_AS_NODE=1 exec "$APP_BUNDLE/Contents/MacOS/Electron" "$APP_BUNDLE/Contents/Resources/app/scripts/ade-cli.mjs" "$@"',
      "",
    ].join("\n")
  );
  chmodSync(adeWrapper, 0o755);
} else {
  writeFileSync(
    adeWrapper,
    `#!/usr/bin/env sh\nDIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"\nELECTRON_RUN_AS_NODE=1 exec "$DIR/my-mate-ade" "$DIR/resources/app/scripts/ade-cli.mjs" "$@"\n`
  );
  chmodSync(adeWrapper, 0o755);
}

if (!isMac) {
  writeFileSync(
    join(stage, "my-mate-ade.desktop"),
    [
      "[Desktop Entry]",
      "Type=Application",
      "Version=1.0",
      "Name=My Mate ADE",
      "Comment=Multi-Agent Development Environment & DAG Orchestrator",
      "Exec=my-mate-ade",
      "Icon=my-mate-ade",
      "Categories=Development;IDE;",
      "Terminal=false",
      "",
    ].join("\n")
  );
}

if (isPublic && existsSync(join(appDir, "hosted-relay.local.json"))) {
  throw new Error("Public build safety check failed: hosted-relay.local.json must not be present in public archive.");
}

const archLabel = process.arch === "arm64" ? "arm64" : "x64";
const personalSuffix = hasPersonalRelay ? "-personal" : "";
let archivePath;
if (isMac) {
  const appBundle = join(stage, "My Mate ADE.app");
  const entitlements = join(root, "packaging", "entitlements.mac.plist");
  const signIdentity = (process.env.APPLE_SIGN_IDENTITY || "").trim();
  if (requireSign && !signIdentity) {
    throw new Error("--require-sign requires APPLE_SIGN_IDENTITY (Developer ID Application) on macOS.");
  }
  const collectMachOTargets = (dir, out = []) => {
    if (!existsSync(dir)) return out;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (/\.(?:app|framework)$/i.test(entry.name)) {
          collectMachOTargets(full, out);
          out.push(full);
        } else {
          collectMachOTargets(full, out);
        }
      } else if (entry.isFile() && (entry.name.endsWith(".node") || entry.name.endsWith(".dylib") || entry.name === "spawn-helper")) {
        out.push(full);
      }
    }
    return out;
  };
  if (signIdentity) {
    const signArgs = ["--force", "--options", "runtime", "--timestamp", "--entitlements", entitlements, "--sign", signIdentity];
    for (const inner of collectMachOTargets(join(appBundle, "Contents", "Resources", "app", "node_modules"))) {
      execFileSync("codesign", [...signArgs, inner], { stdio: "inherit" });
    }
    for (const inner of collectMachOTargets(join(appBundle, "Contents", "Frameworks"))) {
      execFileSync("codesign", [...signArgs, inner], { stdio: "inherit" });
    }
    execFileSync("codesign", [...signArgs, appBundle], { stdio: "inherit" });
    execFileSync("codesign", ["--verify", "--deep", "--strict", "--verbose=2", appBundle], { stdio: "inherit" });
    console.log(`macOS Developer ID signed with Hardened Runtime & entitlements: ${signIdentity}`);
  } else {
    execFileSync("codesign", ["--force", "--deep", "--sign", "-", appBundle], { stdio: "inherit" });
  }
  archivePath = join(root, "dist", `My-Mate-ADE-${version}-macOS-${archLabel}${personalSuffix}.zip`);
  rmSync(archivePath, { force: true });
  execFileSync("ditto", ["-c", "-k", "--sequesterRsrc", stage, archivePath]);

  const notaryProfile = (process.env.APPLE_NOTARY_PROFILE || "").trim();
  const appleId = (process.env.APPLE_ID || "").trim();
  const appleTeamId = (process.env.APPLE_TEAM_ID || "").trim();
  const appleAppPassword = (process.env.APPLE_APP_PASSWORD || "").trim();
  const canNotarize = Boolean(signIdentity && (notaryProfile || (appleId && appleTeamId && appleAppPassword)));
  if (!canNotarize && process.argv.includes("--require-notarization"))
    throw new Error("Public macOS builds require notarization credentials.");
  if (canNotarize) {
    const notaryArgs = notaryProfile
      ? ["notarytool", "submit", archivePath, "--keychain-profile", notaryProfile, "--wait"]
      : ["notarytool", "submit", archivePath, "--apple-id", appleId, "--team-id", appleTeamId, "--password", appleAppPassword, "--wait"];
    execFileSync("xcrun", notaryArgs, { stdio: "inherit" });
    execFileSync("xcrun", ["stapler", "staple", appBundle], { stdio: "inherit" });
    execFileSync("xcrun", ["stapler", "validate", appBundle], { stdio: "inherit" });
    rmSync(archivePath, { force: true });
    execFileSync("ditto", ["-c", "-k", "--sequesterRsrc", stage, archivePath]);
    console.log("macOS app notarized and stapled.");
  }

  if (process.argv.includes("--dmg")) {
    const dmgPath = join(root, "dist", `My-Mate-ADE-${version}-macOS-${archLabel}${personalSuffix}.dmg`);
    rmSync(dmgPath, { force: true });
    execFileSync("hdiutil", ["create", "-volname", "My Mate ADE", "-srcfolder", stage, "-ov", "-format", "UDZO", dmgPath], { stdio: "inherit" });
    if (signIdentity) {
      execFileSync("codesign", ["--force", "--timestamp", "--sign", signIdentity, dmgPath], { stdio: "inherit" });
    }
    const dmgSha = createHash("sha256").update(readFileSync(dmgPath)).digest("hex");
    writeFileSync(dmgPath + ".sha256", `${dmgSha}  ${dmgPath.split(/[\\/]/).pop()}\n`, "ascii");
    console.log(`macOS DMG: ${dmgPath}`);
  }
} else {
  archivePath = join(root, "dist", `My-Mate-ADE-${version}-Linux-${archLabel}${personalSuffix}.tar.gz`);
  rmSync(archivePath, { force: true });
  execFileSync("tar", ["-czf", archivePath, "-C", stage, "."]);
}

const sha = createHash("sha256").update(readFileSync(archivePath)).digest("hex");
const leaf = archivePath.split(/[\\/]/).pop();
writeFileSync(archivePath + ".sha256", `${sha}  ${leaf}\n`, "ascii");
console.log(`Versioned archive: ${archivePath}`);
