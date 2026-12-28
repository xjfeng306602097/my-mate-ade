// Copyright 2026 shaw1993
// SPDX-License-Identifier: Apache-2.0
import { isExtensionProvider, providers, type Provider } from "../agents/discovery.js";
import { validateModel } from "../agents/catalog.js";
import type { Run } from "../agents/native.js";

type Source = "chat" | "review" | "plan" | "node";
export type Usage = {
  at: string;
  source: Source;
  provider: Provider;
  model?: string;
  input: number | null;
  output: number | null;
};
const count = (n: unknown) => (typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null);

export function usageOf(
  source: Source,
  provider: Provider,
  model: string | undefined,
  result: Pick<Awaited<ReturnType<Run>>, "inputTokens" | "outputTokens">
): Usage {
  return {
    source,
    provider,
    model,
    at: new Date().toISOString(),
    input: count(result.inputTokens),
    output: count(result.outputTokens),
  };
}

type HistoricalEntry = {
  created_at: string;
  kind: string;
  provider?: Provider;
  model?: string;
  text: string;
  review?: boolean;
  incomplete?: boolean;
  usage?: Usage;
};

// Decode only the old, host-authored turn receipts. User and assistant text is
// never mined for usage. A later model switch must not reattribute earlier turns.
export function* sessionUsage(events: HistoricalEntry[], fallback: Provider): Iterable<Usage> {
  let request: HistoricalEntry | undefined;
  for (const e of events) {
    if (e.kind === "user") {
      request = e;
      continue;
    }
    if (e.kind === "error") {
      request = undefined;
      continue;
    }
    if (e.kind !== "supervisor") continue;
    if (e.usage) {
      yield e.usage;
      request = undefined;
    } else if (e.review) {
      if (!e.incomplete)
        yield {
          source: "review",
          at: e.created_at,
          provider: e.provider ?? fallback,
          model: e.model,
          input: null,
          output: null,
        };
    } else if (request) {
      const match =
        /^第 \d+ 轮已结束(?: · 输入 (\d+) \/ 输出 (\d+) tokens)?。尚未验收，可独立复核或转入 DAG。$/.exec(
          e.text
        );
      if (!match) continue;
      yield {
        source: "chat",
        at: e.created_at,
        provider: request.provider ?? fallback,
        model: request.model,
        input: count(Number(match[1])),
        output: count(Number(match[2])),
      };
      request = undefined;
    }
  }
}

const totals = () => ({ calls: 0, reported: 0, input: 0, output: 0, chat: 0, review: 0, plan: 0, node: 0 });
type Totals = ReturnType<typeof totals>;
function add(to: Totals, u: Usage) {
  to.calls++;
  to[u.source]++;
  const input = count(u.input),
    output = count(u.output);
  if (input === null || output === null) return;
  to.reported++;
  to.input += input;
  to.output += output;
}

export function summarize(sources: Iterable<Usage>[], days: number, now = new Date()) {
  const from = new Date(now);
  from.setHours(0, 0, 0, 0);
  from.setDate(from.getDate() + 1 - days);
  const total = totals();
  const rows = new Map<Provider, Totals & { provider: Provider; models: Map<string, Totals> }>(
    providers.map((provider) => [provider, { ...totals(), provider, models: new Map<string, Totals>() }])
  );
  for (const source of sources)
    for (const usage of source) {
      if (!usage || !["chat", "review", "plan", "node"].includes(usage.source)) continue;
      let row = rows.get(usage.provider);
      if (!row && isExtensionProvider(usage.provider)) {
        row = { ...totals(), provider: usage.provider, models: new Map<string, Totals>() };
        rows.set(usage.provider, row);
      }
      const time = Date.parse(usage.at);
      if (!row || !Number.isFinite(time) || time > now.getTime() || (days && time < from.getTime())) continue;
      let name = "";
      try {
        name = validateModel(usage.model) ?? "";
      } catch {
        continue;
      }
      const model = row.models.get(name) ?? totals();
      row.models.set(name, model);
      for (const to of [total, row, model]) add(to, usage);
    }
  return {
    days,
    at: now.toISOString(),
    total,
    agents: [...rows.values()].map(({ models, ...data }) => ({
      ...data,
      models: [...models].map(([model, counts]) => ({ model, ...counts })).sort((a, b) => b.calls - a.calls),
    })),
  };
}
