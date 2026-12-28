// Run in an isolated checkout after npm ci and npm run build. The app, its
// credentials and the user's workspace are not opened by this smoke test.
const { app, protocol } = require("electron");
const assert = require("node:assert/strict");
const { mkdtempSync, realpathSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");

const compiled = name => import(pathToFileURL(join(__dirname, "..", "dist", name + ".js")).href);
const profile = mkdtempSync(join(realpathSync.native(tmpdir()), "ade-visual-smoke-"));
app.setPath("userData", profile);
app.setPath("sessionData", profile);
protocol.registerSchemesAsPrivileged([
  { scheme: "ade-candidate", privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);
// Each capture destroys the only window. Keep the process until the last case.
app.on("window-all-closed", () => {});
app.once("quit", () => {
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); }
  catch { console.warn("The visual smoke test could not remove its temporary profile."); }
});

const cases = [
  ["normal", "<h1>Fixture</h1><button>Action</button>",
    frame => frame.controls === 1 && !frame.overflow && !frame.clipped && !frame.obscured && !frame.empty],
  ["overflow", '<div style="width:1400px">wide</div><button>Action</button>', frame => frame.overflow > 1],
  ["covered", '<div style="position:relative"><button style="width:120px;height:50px">Action</button>' +
    '<div style="position:absolute;inset:0;background:red"></div></div>', frame => frame.obscured === 1],
  ["empty", "", frame => frame.empty],
  ["missing", '<img src="missing.png">', frame => frame.http_errors === 1],
];

const timer = setTimeout(() => {
  console.error("Timed out waiting for sandboxed captures.");
  app.exit(1);
}, 45_000);

async function smoke() {
  const { captureCandidate } = await compiled("candidate-browser");
  const { classifyFrame, viewports } = await compiled("tournament-visual");
  assert.equal(viewports.length, 3);
  let count = 0;
  for (const [name, html, expected] of cases) {
    const site = { files: new Map([["index.html", Buffer.from("<!doctype html><body>" + html + "</body>")]]) };
    for (const viewport of viewports) {
      const frame = await captureCandidate(site, "index.html", viewport, () => {});
      const label = name + " " + viewport.width + "x" + viewport.height;
      const jpeg = Buffer.from(frame.jpeg, "base64");
      assert.ok(jpeg.length > 4 && jpeg[0] === 0xff && jpeg[1] === 0xd8, label + " JPEG");
      assert.ok(expected(frame), label + " layout and resources");
      const result = classifyFrame(frame, viewport);
      assert.equal(result, name === "normal" ? "clear" : "issues", label);
      console.log(label, result, jpeg.length, "bytes");
      count++;
    }
  }
  console.log("PASS", count, "sandboxed captures");
}

app.whenReady().then(smoke).then(() => {
  clearTimeout(timer);
  app.quit();
}).catch(error => {
  clearTimeout(timer);
  console.error(error);
  app.exit(1);
});
