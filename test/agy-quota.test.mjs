import { test } from "node:test";
import assert from "node:assert/strict";
import { readAntigravityQuota } from "../dist/usage/antigravity.js";

function command(body) {
  return {
    file: process.execPath,
    args: [
      "-e",
      'require("node:assert/strict").deepEqual(process.argv.slice(1),["usage","--json"]);' + body,
      "--",
    ],
  };
}
const read = (body) => readAntigravityQuota(command(body), AbortSignal.timeout(7000));
const reply = (groups) => {
  const result = {
    status: "SUCCESS",
    usage: { input_tokens: 999, total_tokens: 999 },
    response: "PRIVATE",
    command: { name: "usage", data: { description: "PRIVATE", groups } },
  };
  return read("console.log(JSON.stringify(" + JSON.stringify(result) + "))");
};

test("agy reads the two account pools, inverts remaining fractions and keeps only safe fields", async () => {
  const windows = await reply([
    {
      name: "Gemini Models",
      buckets: [
        { window: "weekly", remaining_fraction: 0.8, reset_time: "2026-12-13T06:30:00+08:00" },
        { window: "5h", remaining_fraction: 0, name: "PRIVATE" },
      ],
    },
    {
      name: "Claude and GPT models",
      buckets: [
        { window: "weekly", remaining_fraction: 1 },
        { window: "5h", remaining_fraction: 0.8765, reset_time: "PRIVATE" },
      ],
    },
  ]);
  assert.deepEqual(windows, [
    { label: "Gemini · 7 天", windowMinutes: 10080, usedPercent: 20, resetsAt: "2026-12-12T22:30:00.000Z" },
    { label: "Gemini · 5 小时", windowMinutes: 300, usedPercent: 100 },
    { label: "Claude 和 GPT · 7 天", windowMinutes: 10080, usedPercent: 0 },
    { label: "Claude 和 GPT · 5 小时", windowMinutes: 300, usedPercent: 12.35 },
  ]);
});

test("agy drops malformed windows without exposing arbitrary labels or converting missing data to zero", async () => {
  const windows = await reply([
    {
      name: "PRIVATE",
      buckets: [
        null,
        {},
        { window: "future", remaining_fraction: 1 },
        ...[null, "0", -0.1, 2, false].map((remaining_fraction) => ({ window: "5h", remaining_fraction })),
        { window: "5h", remaining_fraction: 0.6 },
      ],
    },
  ]);
  assert.deepEqual(windows, [{ label: "分组 1 · 5 小时", windowMinutes: 300, usedPercent: 40 }]);
  assert.deepEqual(await reply([]), []);
});

test("agy handles process errors, failed commands, malformed JSON, oversized output and cancellation", async () => {
  for (const script of [
    'console.error("PRIVATE");process.exit(1)',
    'console.log(JSON.stringify({status:"ERROR",response:"PRIVATE"}))',
    'console.log("PRIVATE")',
    'console.log("PRIVATE".repeat(50000))',
  ]) {
    await assert.rejects(read(script), { message: "暂时无法获取 Antigravity 账号额度。" });
  }
  const controller = new AbortController();
  const pending = readAntigravityQuota(command("setInterval(()=>{},1000)"), controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
});
