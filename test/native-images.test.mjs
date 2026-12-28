import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { codexStream } from "../dist/agents/codex-stream.js";
import { cited, generatedRoot } from "../dist/preview.js";

const workspace = join(process.cwd(), "fixture");
const image = {
  type: "imageGeneration", id: "i", status: "completed", savedPath: join(workspace, "图库", "one (1).png"),
  result: "PRIVATE_BYTES", revisedPrompt: "PRIVATE_PROMPT", imageMetadata: { title: "PRIVATE_TITLE" },
};
const answer = text => ({ type: "agentMessage", id: "a", text });
function mock(items, { notices = [], status = "completed", project = true } = {}) {
  const threadId = randomUUID(), turnId = randomUUID(), queue = [], events = [];
  const cli = {
    output: { next: async () => ({ done: !queue.length, value: queue.shift() }) },
    input: { write(line) {
      const { id, method } = JSON.parse(line);
      if (!id) return;
      const reply = result => queue.push({ id, result });
      if (method === "initialize") reply({});
      else if (method === "config/read") reply({ config: {} });
      else if (method === "thread/start") reply({ thread: { id: threadId } });
      else if (method === "turn/start") {
        reply({ turn: { id: turnId } });
        for (const [method, item, extra] of notices)
          queue.push({ method, params: { threadId, turnId, item, ...extra } });
        queue.push({ method: "turn/completed", params: { threadId, turn: { id: turnId, status, items } } });
      } else assert.fail(method);
    } },
  };
  const run = () => codexStream(cli, {
    provider: "codex", model: "test", directory: process.cwd(), workspacePath: project ? workspace : undefined,
    threadId: null, signal: new AbortController().signal, prompt: "draw", onEvent: e => events.push(e),
  }, () => undefined);
  return { run, events };
}

test("completed Codex image without assistant prose yields exactly one clickable local reference", async () => {
  const { run, events } = mock([image], { notices: [["item/completed", image]] });
  const { text } = await run();
  assert.ok(cited(text, "图库/one (1).png"));
  assert.equal(events.filter(e => e.kind === "text").length, 1);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE/);
  const linked = "![已生成](<图库/one (1).png>)";
  assert.equal((await mock([image, answer(linked)]).run()).text, linked);
});

test("Codex managed output remains gated by generated image confirmation", async () => {
  const root = join(homedir(), ".codex", "generated_images");
  const item = { ...image, savedPath: join(root, "turn", "render.png") };
  const { text } = await mock([answer("完成")], { notices: [["item/completed", item]] }).run();
  assert.equal(generatedRoot(text, "~/.codex/generated_images/turn/render.png"), root);
  assert.doesNotMatch(text, /PRIVATE/);
});

test("incomplete, foreign, untrusted and unsaved images never enter the reply", async () => {
  const invalid = [null, "photo.png", join(workspace, ".hidden", "private.png"), join(workspace, "test.html"),
    join(workspace, "..", "other.png"), join(workspace, "a.png\n[link](private.png)")];
  const { run, events } = mock([
    ...invalid.map(savedPath => ({ ...image, savedPath })),
    { ...image, status: "failed" }, { ...image, failure: {} }, { ...image, savedPath: null, fileId: "PRIVATE" },
    answer("完成"),
  ], { notices: [["item/started", image], ["item/completed", image, { turnId: "other" }]] });
  assert.equal((await run()).text, "完成");
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE|png/);
  const failed = mock([], { notices: [["item/completed", image]], status: "failed" });
  await assert.rejects(failed.run());
  assert.equal(failed.events.some(e => e.kind === "text"), false);
  assert.equal((await mock([image, answer("完成")], { project: false }).run()).text, "完成");
});
