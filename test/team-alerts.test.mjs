import assert from "node:assert/strict";
import { test } from "node:test";

test("Android approval alerts send only an opted-in count and ignore delayed activity", async () => {
  const values = [];
  globalThis.window = Object.assign(new EventTarget(), { AdePhone:{pendingReviews:(...args)=>values.push(args)} });
  globalThis.document = {getElementById:()=>({}),addEventListener() {}};
  const {prefs,syncReviewAlerts} = await import("../web/settings.js");
  const pending = {session_id:"private",title:"private-name",team_phase:"awaiting_review",revision:5};
  syncReviewAlerts([pending]);
  assert.deepEqual(values,[]);
  prefs().reviewAlerts=true;
  syncReviewAlerts([pending]);
  syncReviewAlerts(null,{id:"private",reviewPending:true,revision:5});
  syncReviewAlerts(null,{id:"private",reviewPending:false,revision:6});
  syncReviewAlerts([pending]);
  syncReviewAlerts(null,{id:"private",reviewPending:true,revision:5});
  assert.deepEqual(values,[[1],[0]]);
  syncReviewAlerts([{...pending,revision:7},{...pending,session_id:"other"}]);
  prefs().reviewAlerts=false;
  syncReviewAlerts([pending]);
  assert.deepEqual(values,[[1],[0],[2],[0]]);
  // The detached monitor could have posted a notification while the
  // workbench was suspended, even when the old and new boards are empty.
  prefs().reviewAlerts=true;
  window.dispatchEvent(new Event("ade-monitor-resume"));
  syncReviewAlerts([]);
  syncReviewAlerts([]);
  assert.deepEqual(values,[[1],[0],[2],[0],[0]]);
  const id = "ade_" + "d".repeat(64), summaries = [];
  window.AdePhone.pendingReviewEvents = json => summaries.push(JSON.parse(json));
  syncReviewAlerts([{...pending,session_id:id,revision:8}]);
  syncReviewAlerts(null,{id,reviewPending:true,revision:8});
  syncReviewAlerts(null,{id,reviewPending:true,revision:9});
  syncReviewAlerts([{...pending,session_id:id,revision:8}]);
  syncReviewAlerts(null,{id,reviewPending:false,revision:10});
  assert.deepEqual(summaries,[[[id,8]],[[id,9]],[]]);

  // The live revision orders packets. The attempt's opening revision is the
  // identity shared with the detached monitor and the persisted Android ledger.
  summaries.length = 0;
  syncReviewAlerts(null,{id,reviewPending:true,revision:12,reviewRevision:11});
  syncReviewAlerts([{...pending,session_id:id,revision:13,team_review_revision:11}]);
  syncReviewAlerts(null,{id,reviewPending:false,revision:12});
  syncReviewAlerts(null,{id,reviewPending:true,revision:14,reviewRevision:11});
  assert.deepEqual(summaries,[[[id,11]]]);
  window.dispatchEvent(new Event("ade-monitor-resume"));
  syncReviewAlerts([{...pending,session_id:id,revision:15,team_review_revision:11}]);
  syncReviewAlerts(null,{id,reviewPending:true,revision:18,reviewRevision:17});
  syncReviewAlerts([{...pending,session_id:id,revision:16,team_review_revision:11}]);
  syncReviewAlerts(null,{id,reviewPending:false,revision:19});
  assert.deepEqual(summaries,[[[id,11]],[[id,11]],[[id,17]],[]]);
});
