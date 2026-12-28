import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

// Real-device trace (OnePlus 11, 2026-12-23): after returning from the
// background the Android link came back at 09:36:04, but the page stayed on
// "正在恢复连接…" until 09:36:39. The foreground signal asks for a forced sync
// while the link is still down. That sets `urgent` with nothing scheduled, and
// the reconnect callback's plain requestSync() then returned early.
// Run the production requestSync() and link callback from web/app.js.
function harness() {
  const app = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const request = app.match(/\nfunction requestSync\(force = false\) \{[\s\S]*?\n\}/)?.[0];
  const link = app.match(/unsubscribe = sessionUpdates\(receive, \(ready\) => \{([\s\S]*?)\n {2}\}\);/)?.[1];
  assert.ok(request && link, "requestSync and the link callback exist in web/app.js");
  return new Function("mobile", `
    let active = true, urgent = false, syncing = 0, opening = 0, live = true, timer;
    const desktop = false, document = { hidden: false }, scheduled = [], marks = [];
    function schedule(delay) { scheduled.push(delay); }
    function markOffline() { marks.push("offline"); }
    function refreshRail() {}
    async function reconcileSend() {}
    ${request}
    const onLink = (ready) => {${link}
    };
    return { requestSync, onLink, scheduled, marks };
  `);
}

test("Android syncs as soon as the link returns after a forced foreground request while it was down", () => {
  const mobile = { connection: undefined };
  const page = harness()(mobile);
  page.onLink(false);
  assert.deepEqual(page.marks, ["offline"]);
  // ade-foreground arrives while MobileClient is still dialing.
  page.requestSync(true);
  assert.deepEqual(page.scheduled, []);
  mobile.connection = {};
  page.onLink(true);
  assert.deepEqual(page.scheduled, [0]);
});

test("Android also syncs on a plain reconnect without a foreground request", () => {
  const mobile = { connection: undefined };
  const page = harness()(mobile);
  page.onLink(false);
  mobile.connection = {};
  page.onLink(true);
  assert.deepEqual(page.scheduled, [0]);
});
