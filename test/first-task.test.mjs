import assert from "node:assert/strict";
import test from "node:test";
import { firstTask } from "../web/first-task.js";

const ready = { id: "codex", available: true, status: "signed_in" };
const folder = { id: "demo", name: "Demo" };
const guided = (agents, workspace = {}, extra = {}) =>
  firstTask({ agents, workspaces: [folder], ...extra }, { provider: "codex" }, workspace, true);

test("first task surfaces actionable installation and sign-in instructions without trusting remote commands", () => {
  assert.equal(guided([]).command,"npm install -g @openai/codex");
  assert.equal(guided([{id:"claude",status:"needs_sign_in"}]).command,"claude auth login");
  const failed = {id:"ext:x", extension:true, reason:"401: login", command:"external"};
  assert.equal(guided([failed]).command,"");
  assert.equal(guided([failed]).note,"401: login");
  assert.equal(guided([{...ready,id:"gemini"}]).step,"switch");
  assert.equal(guided([ready], {}, {offline:true}).step,"offline");
  assert.equal(guided([ready], {}, {scanning:true}),undefined);
});

test("a single authorized project is suggested explicitly and the guide remains until the first task", () => {
  assert.equal(guided([ready]).single,folder);
  assert.equal(guided([ready], {}, { workspaces:[folder, {id:"other"}] }).single,undefined);
  assert.equal(guided([ready], folder).step,"prompt");
  assert.equal(guided([ready], {...folder,missing:true}).step,"revoked");
  assert.equal(guided([ready], {}, {onboardingDismissed:true}),undefined);
  assert.equal(guided([ready], {}, {rows:[{}]}),undefined);
  assert.equal(guided([ready], folder, {mode:"team"}),undefined);
  assert.equal(guided([{...ready,readonly:true,kind:"openai_compat"}]).chatOnly,true);
});
