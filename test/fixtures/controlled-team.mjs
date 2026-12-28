import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as settle } from "node:timers/promises";
import { Sessions } from "../../dist/agents/index.js";

export const id = key => "r1-task-" + key;
export const task = (key, depends_on = [], fields = {}) => ({
  id: key, name: key, kind: "inspect", instruction: "核对 " + key, provider: "codex", depends_on, ...fields,
});
export const options = (nodes, extra) => ({
  orchestration: "dag", routing: "auto", blueprintMode: "strict", blueprint: { nodes }, independentReview: false, ...extra,
});
export const node = (team, key) => team.steps.find(s => s.id === id(key));
export const result = value => ({
  text: typeof value === "string" ? value : JSON.stringify(value), threadId: randomUUID(), inputTokens: 2, outputTokens: 3,
});

// Keep model replies under test control while using the real session dispatcher,
// persistence, scheduler and cancellation signals.
export async function session(t, nodes, extra = {}, grant) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ade-delivery-")));
  const calls = [];
  const store = new Sessions(root, turn => {
    const { promise, resolve, reject } = Promise.withResolvers();
    calls.push({
      ...turn,
      async finish(value = "done") { resolve(result(value)); await settle(); },
      async fail() { reject(Error("unavailable")); await settle(); },
    });
    return promise;
  });
  t.after(async () => {
    store.stop();
    await Promise.all(calls.map(c => c.finish()));
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const { session: { session_id: sid } } = store.create({
    request_id: randomUUID(), prompt: "交付检查", provider: "codex", workspace_id: randomUUID(), team: options(nodes, extra),
    ...(grant && { mode: "full" }),
  }, !!grant, undefined, undefined, undefined, grant);
  const get = () => store.get(sid).session;
  const cmd = (operation, body = {}) => store.teamCommand(sid, {
    operation, request_id: randomUUID(), revision: get().revision, ...body,
  }, undefined, undefined, grant).session;
  await settle();
  return { calls, get, cmd, store, root };
}
