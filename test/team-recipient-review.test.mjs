import { test } from "node:test";
import assert from "node:assert/strict";
import { teamComposer, chooseTeamRecipient, bindTeamDraft } from "../web/team-state.js";

for (const timing of ["before", "after"]) {
  test(`an explicit recipient finishing ${timing} first input cannot redirect the draft`, () => {
    const steps = ["a", "b"].map(id => ({
      id, title: id, kind: "write", round: 1, status: "running", attempts: [{ attempt: 1 }],
    }));
    const state = {
      id: "one", draft: "", teamSteer: true, teamDraftTargets: new Map(),
      detail: { team: { round: 1, phase: "implementing", orchestration: "dag", steps } },
    };
    assert.equal(chooseTeamRecipient(state, "steer:b"), true);
    if (timing === "before") {
      steps[1].status = "completed";
      assert.equal(teamComposer(state).target, undefined);
    }
    bindTeamDraft(state, "only for b");
    state.draft = "only for b";
    steps[1].status = "completed";
    const route = teamComposer(state);
    assert.equal(route.target, undefined);
    assert.ok(route.stale && route.disabled);
    assert.equal(route.saved.node_id, "b");
    assert.equal(chooseTeamRecipient(state, "steer:a"), true);
    assert.equal(teamComposer(state).target.node_id, "a");
  });
}
