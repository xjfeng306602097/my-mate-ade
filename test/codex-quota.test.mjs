import assert from "node:assert/strict";
import test from "node:test";
import { codexQuota, readCodexQuota } from "../dist/usage/codex.js";

function mock(result, custom) {
  const sent = [];
  const cli = {
    input: { write: (line) => sent.push(JSON.parse(line)) },
    output: (async function* () {
      yield { id: 1, result: {} };
      // Ignore unrelated notifications, responses and server-initiated calls.
      yield { method: "account/updated", params: { accountId: "PRIVATE" } };
      yield { id: 1, result: {} };
      yield { id: 2, method: "unexpected", result: {} };
      if (custom) yield* custom();
      else yield { id: 2, result };
    })(),
  };
  return { sent, run: (signal = new AbortController().signal) => readCodexQuota(cli, signal) };
}

test("Codex reads only account limits, never starts a turn, and exposes only the main pair", async () => {
  const limits = {
    limitName: "PRIVATE",
    planType: "PRIVATE",
    credits: { balance: "PRIVATE" },
    primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1_800_000_000 },
    secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: null },
  };
  const { sent, run } = mock({
    accountId: "PRIVATE",
    rateLimits: limits,
    rateLimitsByLimitId: { codex: limits, PRIVATE: limits },
  });
  assert.deepEqual(await run(), [
    { label: "5 小时", usedPercent: 0, windowMinutes: 300, resetsAt: "2027-01-15T08:00:00.000Z" },
    { label: "7 天", usedPercent: 100, windowMinutes: 10080 },
  ]);
  assert.deepEqual(
    sent.map((m) => m.method),
    ["initialize", "initialized", "account/rateLimits/read"]
  );
  assert.deepEqual(sent[2], { method: "account/rateLimits/read", id: 2, params: {} });
});

test("Codex supports a single keyed quota, missing durations and partial invalid data", async () => {
  const limits = {
    primary: { usedPercent: 42.5, windowDurationMins: 45 },
    secondary: { usedPercent: -1 },
  };
  assert.deepEqual(await mock({ rateLimitsByLimitId: { codex: limits } }).run(), [
    { label: "45 分钟", usedPercent: 42.5, windowMinutes: 45 },
  ]);
  assert.deepEqual(await mock({ rateLimits: { secondary: { usedPercent: 1 } } }).run(), [
    { label: "次要额度", usedPercent: 1 },
  ]);
});

test("invalid, absent and denied Codex limits never fabricate a zero or expose a provider error", async () => {
  const unavailable = { message: "暂时无法获取 Codex 账号额度。" };
  for (const primary of [
    undefined,
    {},
    { usedPercent: "0" },
    { usedPercent: NaN },
    { usedPercent: 101 },
    { usedPercent: 1, windowDurationMins: -1 },
    { usedPercent: 1, resetsAt: 1_800_000_000_000 },
  ]) {
    await assert.rejects(mock({ rateLimits: { primary } }).run(), unavailable);
  }
  await assert.rejects(
    mock(null, function* () {
      yield { id: 2, error: { message: "PRIVATE" } };
    }).run(),
    unavailable
  );
  await assert.rejects(mock(null, function* () {}).run(), unavailable);
});

test("aborting the account read does not publish a late result or launch a new CLI", async () => {
  const controller = new AbortController();
  const { run } = mock(null, function* () {
    controller.abort();
    yield { id: 2, result: { rateLimits: { primary: { usedPercent: 50 } } } };
  });
  await assert.rejects(run(controller.signal), { name: "AbortError" });
  await assert.rejects(codexQuota(controller.signal), { name: "AbortError" });
});
