import type { Overview, RunRecord, SpendSummary } from "../shared/monid";
import type { Monid } from "./monid-cli";

/**
 * The balance and run history the Runs pane and the spend strip draw. Every read here is free;
 * stopping a run is the only thing in this service that acts, and only when the person clicks it.
 */

const DAY = 86_400_000;

function epoch(value: string | undefined) {
  if (!value) return undefined;
  const stamp = Date.parse(value);
  return Number.isFinite(stamp) ? stamp : undefined;
}

/** Spend by UTC day and by provider, from the workspace's own recent runs. */
export function summarizeSpend(runs: readonly RunRecord[], now = Date.now(), days = 14): SpendSummary {
  const byDay = new Map<string, { amount: number; runs: number }>();
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    byDay.set(new Date(now - offset * DAY).toISOString().slice(0, 10), { amount: 0, runs: 0 });
  }
  const byProvider = new Map<string, { name: string; amount: number; runs: number }>();
  let total = 0;
  let count = 0;
  for (const run of runs) {
    const stamp = epoch(run.createdAt);
    if (stamp === undefined) continue;
    const day = new Date(stamp).toISOString().slice(0, 10);
    const entry = byDay.get(day);
    if (!entry) continue;
    const cost = run.charge?.value ?? 0;
    entry.amount += cost;
    entry.runs += 1;
    const name = run.providerName || run.provider || "Unknown";
    const provider = byProvider.get(name) ?? { name, amount: 0, runs: 0 };
    provider.amount += cost;
    provider.runs += 1;
    byProvider.set(name, provider);
    total += cost;
    count += 1;
  }
  return {
    days: [...byDay.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([date, entry]) => ({ date, ...entry })),
    providers: [...byProvider.values()].sort((a, b) => b.amount - a.amount || b.runs - a.runs).slice(0, 8),
    total: Math.round(total * 1_000_000) / 1_000_000,
    runs: count,
  };
}

async function quietly<T>(load: () => Promise<T> | undefined): Promise<T | null> {
  try {
    return (await load()) ?? null;
  } catch {
    return null;
  }
}

export class OverviewService {
  constructor(private readonly monid: Monid, private readonly now = Date.now) {}

  async read(input: { limit?: number; days?: number } = {}): Promise<Overview> {
    const { limit = 20, days = 14 } = input;
    const [balance, workspace, free] = await Promise.all([
      quietly(() => this.monid.balance?.()),
      quietly(() => this.monid.workspace()),
      quietly(() => this.monid.freePaused?.()),
    ]);
    const runs = (await this.monid.runs?.(limit)) ?? [];
    const recentTools = await quietly(() => this.monid.recentTools?.(Math.max(limit, 20)));
    return {
      balance,
      workspace,
      spend: summarizeSpend(runs, this.now(), days),
      recent: runs,
      recentTools: recentTools ?? [],
      free,
    };
  }

  async run(runId: string) {
    if (!this.monid.runDetail) throw new Error("This Monid CLI cannot read past runs.");
    return this.monid.runDetail(runId);
  }

  async stop(runId: string) {
    if (!this.monid.stopRun) throw new Error("This Monid CLI cannot stop runs.");
    return this.monid.stopRun(runId);
  }

  async resumeFree() {
    await this.monid.freeResume?.();
    return { paused: await this.monid.freePaused?.() ?? null };
  }
}
