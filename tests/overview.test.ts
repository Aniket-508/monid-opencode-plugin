import assert from "node:assert/strict";
import test from "node:test";
import { summarizeSpend } from "../src/server/overview";
import type { RunRecord } from "../src/shared/monid";

function run(provider: string, createdAt: string, value: number): RunRecord {
  return { runId: provider, provider, endpoint: "/example", status: "COMPLETED", createdAt, charge: { value, currency: "USD" } };
}

test("the spending summary uses the same inclusive UTC day window in every breakdown", () => {
  const summary = summarizeSpend([
    run("old", "2026-12-06T23:59:59.999Z", 5),
    run("included", "2026-12-07T00:00:00.000Z", 1),
    run("today", "2026-12-08T09:00:00.000Z", 2),
    run("future", "2026-12-09T00:00:00.000Z", 9),
  ], Date.parse("2026-12-08T12:00:00Z"), 2);
  assert.deepEqual(summary, {
    days: [{ date: "2026-12-07", amount: 1, runs: 1 }, { date: "2026-12-08", amount: 2, runs: 1 }],
    providers: [{ name: "today", amount: 2, runs: 1 }, { name: "included", amount: 1, runs: 1 }],
    total: 3,
    runs: 2,
  });
});
