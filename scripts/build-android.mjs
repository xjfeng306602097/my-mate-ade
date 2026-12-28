// Build the independent test APK without Gradle or a resident Android toolchain daemon.
import { createHash } from "node:crypto";
import "./prepare-preview.mjs";
import "./prepare-terminal.mjs";
import { androidSigner } from "./verify-release-signatures.mjs";
import { clientInfo, writeClientBuild } from "./build-info.mjs";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const src = join(root, "android", "src", "main");
const source = join(src, "java", "com", "mymate", "ade");
const cache = join(root, ".cache", "android");
mkdirSync(cache, { recursive: true });
const win = process.platform === "win32";
const executable = (name) => (win ? name + ".exe" : name);
const jdk = (name) =>
  process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", executable(name)) : executable(name);
const run = (cmd, args, cwd = root, extraEnv) =>
  execFileSync(cmd, args, {
    cwd,
    windowsHide: true,
    stdio: ["ignore", "pipe", "inherit"],
    encoding: "utf8",
    ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
  });
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const work = mkdtempSync(join(cache, "package-"));
const file = (...parts) => join(work, ...parts);
const java = jdk("java"),
  javac = jdk("javac"),
  jar = jdk("jar");

const artifact = "core-3.5.3.jar";
const pin = "8d8064c1636fdaef7189dd9055c7d59950a8940a12f2293956446ec3c109fd82";
const zxing = join(cache, artifact);
if (!existsSync(zxing)) {
  const local = join(homedir(), ".m2", "repository", "com", "google", "zxing", "core", "3.5.3", artifact);
  if (existsSync(local) && hash(readFileSync(local)) === pin) copyFileSync(local, zxing);
  else {
    if (process.argv.includes("--offline")) throw Error("Offline build needs " + zxing);
    const url = "https://repo.maven.apache.org/maven2/com/google/zxing/core/3.5.3/" + artifact;
    console.log("Resolving ZXing core 3.5.3 from Maven Central.");
    // Windows enterprise trust roots can differ from the Node CA bundle.
    // Always require TLS and the pinned digest, including for cached copies.
    const curl = join(process.env.SystemRoot || "C:/Windows", "System32", "curl.exe");
    let bytes;
    if (win && existsSync(curl)) {
      bytes = execFileSync(
        curl,
        ["--disable", "--proto", "=https", "--fail", "--silent", "--show-error", "--max-time", "30", url],
        { cwd: root, windowsHide: true, maxBuffer: 1024 * 1024 }
      );
    } else {
      const response = await fetch(url, { signal: AbortSignal.timeout(30000), redirect: "error" });
      if (!response.ok) throw Error("ZXing download failed. HTTP " + response.status);
      bytes = Buffer.from(await response.arrayBuffer());
    }
    if (hash(bytes) !== pin) throw Error("ZXing checksum mismatch.");
    writeFileSync(zxing, bytes);
  }
}
if (hash(readFileSync(zxing)) !== pin) throw Error("Invalid ZXing artifact checksum. Check " + zxing);

mkdirSync(file("tests"));
run(javac, [
  "-encoding",
  "UTF-8",
  "--release",
  "11",
  "-cp",
  zxing,
  "-d",
  file("tests"),
  join(source, "Address.java"),
  join(source, "Decoder.java"),
  join(source, "AlertReceipts.java"),
  join(source, "NetworkTransition.java"),
  join(source, "BackgroundHealth.java"),
  join(root, "android", "test", "BackgroundHealthTest.java"),
  join(root, "android", "test", "NetworkTransitionTest.java"),
  join(root, "android", "test", "AlertReceiptsTest.java"),
  join(root, "android", "test", "PairingTest.java"),
]);
console.log(
  run(java, ["-ea", "-cp", [file("tests"), zxing].join(delimiter), "com.mymate.ade.PairingTest"]).trim()
);
console.log(run(java, ["-ea", "-cp", file("tests"), "com.mymate.ade.NetworkTransitionTest"]).trim());
console.log(run(java, ["-ea", "-cp", file("tests"), "com.mymate.ade.BackgroundHealthTest"]).trim());
// The monitor WebView deliberately cannot load the main client. Check the
// transitive imports against the narrow native allowlist, including EMQX.
const monitorSource = readFileSync(join(source, "ConnectionService.java"),"utf8");
const allowed = new Set([...monitorSource.match(/MODULES = Arrays\.asList\(([^;]+)\);/)[1]
  .matchAll(/"([^"]+)"/g)].map(m=>m[1]));
const seen = new Set(["mobile-monitor.js"]);
for (const name of seen) {
  if (!allowed.has(name)) throw Error("Android monitor module blocked: " + name);
  const body=readFileSync(join(root,"web",name),"utf8");
  if (name.startsWith("vendor/")) continue;
  for (const match of body.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)["']\.\/([^"']+\.js)["']/g))
    seen.add(match[1]);
}
if (seen.size!==allowed.size) throw Error("Unexpected Android monitor access: "+[...allowed].filter(n=>!seen.has(n)));
console.log("Android monitor allowlist matches "+seen.size+" client modules.");
if (process.argv.includes("--check")) process.exit(0);

const homeSdk = win
  ? "AppData/Local/Android/Sdk"
  : process.platform === "darwin"
    ? "Library/Android/sdk"
    : "Android/Sdk";
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || join(homedir(), homeSdk);
const platform = join(sdk, "platforms", "android-35", "android.jar");
const tools = join(sdk, "build-tools", "35.0.0");
const tool = (name) => join(tools, executable(name));
const signer = join(tools, "lib", "apksigner.jar");
if (!existsSync(platform) || !existsSync(signer))
  throw Error("Set ANDROID_HOME to Android SDK with platform 35 and Build Tools 35.0.0.");
const isolated = process.argv.includes("--isolated");
const releaseBuild = process.argv.includes("--release");
if (isolated && releaseBuild) throw Error("Cannot combine --isolated with --release.");
const application = isolated ? "com.mymate.ade.e2e" : "com.mymate.ade";
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
function computeAndroidVersionCode(ver) {
  const [maj = 0, min = 0, pat = 0] = String(ver).replace(/-.*$/, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  if (maj === 0 && min === 8) return String(Math.max(48, 31 + pat));
  return String(Math.max(49, maj * 10000 + min * 100 + pat));
}
const versionCode = computeAndroidVersionCode(version),
  versionName = releaseBuild ? version : version + "-debug";
const assets = new Map();
function collect(folder, key) {
  for (const item of readdirSync(folder, { withFileTypes: true })) {
    const name = key + "/" + item.name;
    if (item.isDirectory()) collect(join(folder, item.name), name);
    else if (item.isFile() && /\.(js|css|svg|png|html|txt|webmanifest)$/.test(item.name))
      assets.set(name, readFileSync(join(folder, item.name)));
  }
}
const webBuild = writeClientBuild(root);
collect(join(root, "web"), "web");
collect(join(root, "android", "licenses"), "licenses");
for (const required of ["index.html", "app.js", "client.js", "browser-vault.js", "apple-touch-icon.png", "icon-192.png", "icon-512.png", "history.js", "protocol.js", "remote.js", "style.css",
    "build-info.js", "limits.js", "chat-drafts.js", "mobile-continuity.js", "send-receipts.js", "mobile-monitor.js", "delivery.js", "delivery.css", "live-preview.js", "live-preview.css",
    "attention.js", "attention.css", "git-desk.js", "git-desk.css",
    "surfaces.js", "surfaces.css", "dag-tools.js", "dag-tools.css", "conflicts.js", "ecosystem.js", "ops-panels.js", "phone-panel.js", "team-modals.js",
    "emqx.js", "emqx-frames.js", "vendor/mqtt.js", "vendor/mqtt.LICENSE.txt",
    "first-task.js", "github-review.js", "terminal-layout.js", "composer.js", "composer.css", "code-editor.js", "project-pages.js", "host-cooperation.js", "web-push.js", "tournament-visual.js", "vendor/editor.js", "vendor/editor-language.js", "vendor/editor.LICENSE.txt", "review.js", "review.css", "workbench.js", "workbench-checks.js", "workbench.css", "settings.js", "preferences.js", "settings.css", "theme.css",
    "agent-sheet.js", "agent-sheet.css", "team.js", "team-state.js", "team-recommend.js", "team.css",
    "rail-menu.js", "rail-menu.css",
    "rich.js", "preview.js", "timeline.js", "tool-view.js", "vendor/marked.js", "vendor/pdf.js", "vendor/pdf.worker.js",
    "desk.js", "terminal.js", "terminal.css", "vendor/xterm.js", "vendor/xterm.css", "vendor/addon-fit.js"]) {
  if (!assets.has("web/" + required)) throw Error("Missing Android client asset: " + required);
}
const page = assets.get("web/index.html").toString("utf8");
if (!page.includes("connect-src 'self'")) throw Error("Review CSP before building the Android client.");
assets.set(
  "web/index.html",
  Buffer.from(
    page.replace("connect-src 'self'", "connect-src 'self' ws: wss:")
  )
);
for (const [name, bytes] of assets) {
  const dst = file("assets", name);
  mkdirSync(join(dst, ".."), { recursive: true });
  writeFileSync(dst, bytes);
}
for (const dir of ["classes", "generated", "dex", "verify"]) mkdirSync(file(dir));
const manifest = join(src, "AndroidManifest.xml");
if (isolated) writeFileSync(file("AndroidManifest.xml"),
  readFileSync(manifest,"utf8").replace('android:label="My Mate ADE"', 'android:label="ADE E2E"'));
run(tool("aapt2"), ["compile", "--dir", join(src, "res"), "-o", file("resources.zip")]);
run(tool("aapt2"), [
  "link",
  "-I",
  platform,
  "--manifest",
  isolated ? file("AndroidManifest.xml") : manifest,
  ...(isolated ? ["--rename-manifest-package", application] : []),
  "--min-sdk-version",
  "26",
  "--target-sdk-version",
  "35",
  "--version-code",
  versionCode,
  "--version-name",
  versionName,
  "--java",
  file("generated"),
  "-o",
  file("unsigned.apk"),
  file("resources.zip"),
]);
const classpath = [join(tools, "core-lambda-stubs.jar"), platform].join(delimiter);
run(javac, [
  "-encoding",
  "UTF-8",
  "-source",
  "8",
  "-target",
  "8",
  "-bootclasspath",
  classpath,
  "-cp",
  zxing,
  "-d",
  file("classes"),
  file("generated", "com", "mymate", "ade", "R.java"),
  ...readdirSync(source)
    .filter((name) => name.endsWith(".java"))
    .map((name) => join(source, name)),
]);
run(jar, ["cf", file("classes.jar"), "-C", file("classes"), "."]);
run(java, [
  "-cp",
  join(tools, "lib", "d8.jar"),
  "com.android.tools.r8.D8",
  "--lib",
  platform,
  "--min-api",
  "26",
  "--output",
  file("dex"),
  file("classes.jar"),
  zxing,
]);
// On Windows aapt2 can put backslashes into nested asset entries. jar always
// writes forward slashes so AssetManager.open("web/app.js") works on Android.
run(jar, ["uf", file("unsigned.apk"), "-C", file("dex"), "classes.dex", "-C", work, "assets"]);
run(tool("zipalign"), ["-f", "4", file("unsigned.apk"), file("aligned.apk")]);

const signed = file("signed.apk");
if (releaseBuild) {
  const releaseStore = (process.env.ANDROID_RELEASE_KEYSTORE || process.env.ANDROID_RELEASE_KEYSTORE_PATH || "").trim();
  const storePass = process.env.ANDROID_RELEASE_KEYSTORE_PASS || "";
  const keyAlias = (process.env.ANDROID_RELEASE_KEY_ALIAS || "").trim();
  const keyPass = process.env.ANDROID_RELEASE_KEY_PASS || storePass;
  if (!releaseStore || !existsSync(releaseStore)) {
    throw Error("Release APK build requires existing ANDROID_RELEASE_KEYSTORE file.");
  }
  if (!storePass || !keyAlias || !keyPass) {
    throw Error("Release APK build requires ANDROID_RELEASE_KEYSTORE_PASS, ANDROID_RELEASE_KEY_ALIAS, and ANDROID_RELEASE_KEY_PASS.");
  }
  run(
    java,
    [
      "-jar",
      signer,
      "sign",
      "--ks",
      releaseStore,
      "--ks-key-alias",
      keyAlias,
      "--ks-pass",
      "env:ADE_KS_PASS",
      "--key-pass",
      "env:ADE_KEY_PASS",
      "--v1-signing-enabled",
      "true",
      "--v2-signing-enabled",
      "true",
      "--v3-signing-enabled",
      "true",
      "--out",
      signed,
      file("aligned.apk"),
    ],
    root,
    { ADE_KS_PASS: storePass, ADE_KEY_PASS: keyPass }
  );
} else {
  const store = join(homedir(), ".android", "debug.keystore");
  if (!existsSync(store)) {
    mkdirSync(join(homedir(), ".android"), { recursive: true });
    run(jdk("keytool"), [
      "-genkeypair",
      "-keystore",
      store,
      "-storepass",
      "android",
      "-keypass",
      "android",
      "-alias",
      "androiddebugkey",
      "-dname",
      "CN=Android Debug,O=Android,C=US",
      "-keyalg",
      "RSA",
      "-keysize",
      "2048",
      "-validity",
      "10000",
    ]);
  }
  run(java, [
    "-jar",
    signer,
    "sign",
    "--ks",
    store,
    "--ks-key-alias",
    "androiddebugkey",
    "--ks-pass",
    "pass:android",
    "--key-pass",
    "pass:android",
    "--out",
    signed,
    file("aligned.apk"),
  ]);
}
const proof = run(java, ["-jar", signer, "verify", "--verbose", "--print-certs", signed]);
if (!proof.startsWith("Verifies")) throw Error("APK signature check failed.");
run(tool("zipalign"), ["-c", "4", signed]);
const info = run(tool("aapt2"), ["dump", "badging", signed]);
if (releaseBuild) {
  const verified=androidSigner(proof,info,version);
  if (!verified.valid) throw Error(verified.reason);
  const expected=process.env.ANDROID_RELEASE_CERT_SHA256?.replace(/[:\s]/g,"").toLowerCase();
  if (expected && expected!==verified.sha256) throw Error("Unexpected Android publisher certificate");
  console.log("Verified Android release certificate SHA-256 "+verified.sha256);
}
if (
  !info.startsWith("package: name='" + application + "'") ||
  !info.includes("launchable-activity: name='com.mymate.ade.MainActivity'") ||
  !info.includes("versionCode='" + versionCode + "'") ||
  !info.includes("versionName='" + versionName + "'") ||
  !info.includes("targetSdkVersion:'35'") ||
  !/^(?:minSdkVersion|sdkVersion):'26'/m.test(info)
)
  throw Error("Unexpected Android application metadata.");
const permissions = [...info.matchAll(/^uses-permission: name='([^']+)'/gm)].map((m) => m[1]).sort();
if (
  permissions.join(",") !==
  "android.permission.ACCESS_NETWORK_STATE,android.permission.CAMERA,android.permission.FOREGROUND_SERVICE,android.permission.FOREGROUND_SERVICE_REMOTE_MESSAGING,android.permission.INTERNET,android.permission.POST_NOTIFICATIONS"
)
  throw Error("Unexpected Android permissions.");
run(jar, ["xf", signed, ...Array.from(assets.keys(), (name) => "assets/" + name)], file("verify"));
for (const [name, bytes] of assets) {
  if (!readFileSync(file("verify", "assets", name)).equals(bytes))
    throw Error("Packaged asset mismatch: " + name);
}
if (clientInfo(root).source_fingerprint !== webBuild.source_fingerprint)
  throw Error("Source files changed while building Android. Rebuild before distributing the APK.");
const apkName = releaseBuild
  ? "My-Mate-ADE-" + version + "-release.apk"
  : "My-Mate-ADE-" + versionName + (isolated ? "-e2e" : "") + ".apk";
mkdirSync(join(root, "dist"), { recursive: true });
const digest = hash(readFileSync(signed));
// Keep the stable path for existing tooling. Share the versioned file with phones.
const stableAlias = releaseBuild ? "My-Mate-ADE-release.apk" : "My-Mate-ADE-debug.apk";
for (const name of isolated ? [apkName] : [apkName, stableAlias]) {
  const dest = join(root, "dist", name);
  copyFileSync(signed, dest);
  writeFileSync(dest + ".sha256", digest + "  " + name + "\n");
}
console.log(
  "Verified " +
    (releaseBuild ? "release" : "debug") +
    " signature, alignment, permissions, and " +
    assets.size +
    " bundled assets.\nAPK: " +
    join(root, "dist", apkName) +
    "\nSHA-256: " +
    digest
);
