import type { FreePause, Money, Overview, RunRecord } from "../shared/monid";
import { displayError, money, printable, type UI } from "./ui";

const HISTORY_LIMIT = 50;
const windows = [1, 7, 14, 31];
const filters = [
  { title: "All statuses", value: "all" },
  { title: "In progress", value: "active" },
  { title: "Charged", value: "charged" },
] as const;
type Filter = typeof filters[number]["value"];

function failure(ui: UI, action: string, error: unknown) {
  if (ui.active()) ui.notify(`${action}: ${displayError(error)}`, "error");
}

function chargeLabel(charge: Money | null) {
  return charge ? money(charge.value, charge.currency) : "not reported";
}

function runName(run: RunRecord) {
  return printable(`${run.providerName || run.provider} ${run.endpoint}`).trim() || "Monid run";
}

function period(days: number) {
  return days === 1 ? "Today (UTC)" : `Last ${days} days (UTC)`;
}

function stoppable(status: string) {
  return status === "READY" || status === "RUNNING";
}

async function openRun(ui: UI, runId: string): Promise<boolean> {
  if (!ui.active()) return false;
  let detail;
  try {
    detail = await ui.api.runDetail({ runId });
  } catch (error) {
    failure(ui, "Could not read run", error);
    return false;
  }
  let changed = false;
  let stopRequested = false;
  type Action = "details" | "input" | "output" | "stop" | "refresh";

  while (ui.active()) {
    const { run, input, output } = detail;
    const choice = await ui.dialog.select<Action>({
      title: `Monid run · ${printable(run.status)}`,
      options: [
        { title: runName(run), value: "details", description: `Charge ${chargeLabel(run.charge)}` },
        ...(input === undefined ? [] : [{ title: "View exact input", value: "input" as const }]),
        ...(output === undefined ? [] : [{ title: ui.sensitive() ? "Reveal run result" : "View run result", value: "output" as const }]),
        ...(stoppable(run.status) && !stopRequested ? [{ title: "Stop this run", value: "stop" as const }] : []),
        { title: "Refresh run", value: "refresh", description: stopRequested ? "Check the status of the stop request" : undefined },
      ],
    });
    if (choice === undefined || !ui.active()) break;
    if (choice === "details") {
      await ui.show("Monid run details", {
        ...run,
        runId: ui.sensitive() ? undefined : run.runId,
        charge: chargeLabel(run.charge),
      });
    } else if (choice === "input") {
      await ui.show("Monid run · exact input", input, true);
    } else if (choice === "output") {
      await ui.show("Monid run result", output);
    } else if (choice === "refresh") {
      try {
        detail = await ui.api.runDetail({ runId });
        stopRequested = false;
        changed = true;
      } catch (error) {
        failure(ui, "Could not refresh run", error);
      }
    } else if (choice === "stop") {
      const confirmed = await ui.dialog.confirm({
        title: "Stop the Monid run?",
        message: `Ask Monid to stop ${runName(run)}? Stopping a run does not undo charges already incurred.`,
        label: { confirm: "Stop run", cancel: "Keep running" },
      });
      if (!confirmed || !ui.active()) continue;
      stopRequested = true;
      try {
        const updated = await ui.api.stopRun({ runId });
        detail = { ...detail, run: updated };
        changed = true;
        if (ui.active()) ui.notify(`Monid run: ${updated.status}.`, "success");
      } catch (error) {
        failure(ui, "Could not confirm the stop request. Refresh the run before trying again", error);
      }
    }
  }
  return changed;
}

async function openRuns(ui: UI, runs: RunRecord[]) {
  let filter: Filter = "all";
  while (ui.active()) {
    const filtered = filter === "active" ? runs.filter(({ status }) => stoppable(status) || status === "STOPPING")
      : filter === "charged" ? runs.filter(({ charge }) => charge !== null && charge.value > 0) : runs;
    const choice = await ui.dialog.select<number | "filter">({
      title: `Recent Monid runs · ${filtered.length} shown`,
      placeholder: "Search endpoint or status",
      options: [
        { title: "Filter recent runs", description: filters.find(({ value }) => value === filter)?.title, value: "filter" },
        ...filtered.map((run, value) => ({
          title: runName(run),
          value,
          category: "Runs",
          description: printable(`${run.status} · Charge ${chargeLabel(run.charge)}${run.createdAt ? ` · ${run.createdAt}` : ""}`),
          footer: ui.sensitive() ? undefined : printable(run.runId),
        })),
      ],
      search: (query, options) => {
        const term = query.trim().toLowerCase();
        if (!term) return options;
        return options.filter(({ title, description, footer }) => `${title} ${description ?? ""} ${footer ?? ""}`.toLowerCase().includes(term));
      },
    });
    if (choice === undefined || !ui.active()) break;
    if (choice === "filter") {
      const selected: Filter | undefined = await ui.dialog.select<Filter>({ title: "Filter recent runs", current: filter, options: filters });
      if (selected !== undefined) filter = selected;
    } else if (await openRun(ui, filtered[choice].runId)) {
      return true;
    }
  }
  return false;
}

async function openRecentTools(ui: UI, snapshot: Overview) {
  const tools = snapshot.recentTools;
  const currency = snapshot.balance?.currency ?? tools.find(({ lastCharge }) => lastCharge)?.lastCharge?.currency ?? "USD";
  while (ui.active()) {
    if (!tools.length) {
      await ui.show("Recent Monid tools", "No recent tools to display.");
      return false;
    }
    const choice = await ui.dialog.select({
      title: "Recent Monid tools",
      options: tools.map((tool, value) => ({
        title: printable(`${tool.providerName || tool.provider} ${tool.endpoint}`),
        description: `${tool.runs} run${tool.runs === 1 ? "" : "s"} · ${money(tool.spent, currency)} spent`,
        footer: tool.lastStatus && printable(tool.lastStatus),
        value,
      })),
    });
    if (choice === undefined || !ui.active()) break;
    const tool = tools[choice];
    const action = await ui.dialog.select({
      title: printable(`${tool.providerName || tool.provider} ${tool.endpoint}`),
      options: [
        { title: "Recent activity for this tool", value: "details" },
        ...(tool.lastRunId ? [{ title: "Open latest run", value: "run", description: tool.lastStatus && printable(tool.lastStatus) }] : []),
      ],
    });
    if (!ui.active()) return false;
    if (action === "details") {
      await ui.show("Monid tool activity", {
        ...tool,
        spent: money(tool.spent, currency),
        lastCharge: chargeLabel(tool.lastCharge),
        lastRunId: ui.sensitive() ? undefined : tool.lastRunId,
      });
    } else if (action === "run" && tool.lastRunId && await openRun(ui, tool.lastRunId)) {
      return true;
    }
  }
  return false;
}

async function manageFreePause(ui: UI, free: FreePause, currency: string): Promise<boolean> {
  type Action = "details" | "run" | "resume";
  while (ui.active()) {
    const choice = await ui.dialog.select<Action>({
      title: "Monid free runs paused",
      options: [
        { title: "Why free runs paused", description: `A free run reported a ${money(free.charge, currency)} charge`, value: "details" },
        ...(free.runId ? [{ title: "Open charged run", value: "run" as const }] : []),
        { title: "Resume free runs", value: "resume" },
      ],
    });
    if (choice === undefined || !ui.active()) return false;
    if (choice === "details") {
      await ui.show("Monid free-run pause", {
        reason: "A run expected to be free reported a charge.",
        pausedAt: new Date(free.at * 1_000).toISOString(),
        reportedCharge: money(free.charge, currency),
        endpoint: free.endpoint,
        provider: free.provider,
        runId: ui.sensitive() ? undefined : free.runId,
      });
    } else if (choice === "run" && free.runId) {
      if (await openRun(ui, free.runId)) return true;
    } else if (choice === "resume") {
      const confirmed = await ui.dialog.confirm({
        title: "Resume Monid free runs?",
        message: "Monid paused free runs after an unexpected charge. Resume runs for tools that Monid lists as free? This does not start a run now.",
        label: { confirm: "Resume free runs", cancel: "Keep paused" },
      });
      if (!confirmed || !ui.active()) continue;
      try {
        const { paused } = await ui.api.resumeFree({});
        if (ui.active()) ui.notify(paused ? "Free runs are still paused." : "Monid free runs resumed.", paused ? "error" : "success");
        return true;
      } catch (error) {
        failure(ui, "Could not resume free runs", error);
      }
    }
  }
  return false;
}

export async function openActivity(ui: UI) {
  let days = 14;
  let snapshot: Overview | undefined;
  type Action = "spend" | "period" | "runs" | "tools" | "free" | "refresh";
  while (ui.active()) {
    if (!snapshot) {
      try {
        snapshot = await ui.api.overview({ limit: HISTORY_LIMIT, days });
      } catch (error) {
        failure(ui, "Could not read Monid activity", error);
        return;
      }
    }
    if (!ui.active()) return;
    const { balance, spend, recent, recentTools, free, workspace } = snapshot;
    const currency = balance?.currency ?? recent.find(({ charge }) => charge)?.charge?.currency ?? "USD";
    const dateLabel = period(days);
    const choice = await ui.dialog.select<Action>({
      title: `Monid activity · Balance ${chargeLabel(balance)}`,
      options: [
        ...(free ? [{ title: "Free runs paused", value: "free" as const, description: `${money(free.charge, currency)} unexpected charge` }] : []),
        { title: "Spending details", value: "spend", description: `${money(spend.total, currency)} · ${dateLabel}` },
        { title: "Change spending period", value: "period", description: dateLabel },
        { title: "Recent runs", value: "runs", description: `${recent.length} recorded` },
        { title: "Recent tools", value: "tools", description: `${recentTools.length} endpoints` },
        { title: "Refresh activity", value: "refresh" },
      ],
    });
    if (choice === undefined || !ui.active()) return;
    if (choice === "spend") {
      await ui.show(`Monid spending · ${dateLabel}`, {
        workspace: ui.sensitive() ? undefined : workspace?.name,
        balance: chargeLabel(balance),
        total: money(spend.total, currency),
        runs: spend.runs,
        scope: `From up to ${HISTORY_LIMIT} recent runs`,
        byDay: spend.days.map(({ date, amount, runs }) => ({ date, spent: money(amount, currency), runs })),
        byProvider: spend.providers.map(({ name, amount, runs }) => ({ provider: name, spent: money(amount, currency), runs })),
      });
    } else if (choice === "period") {
      const selected = await ui.dialog.select({
        title: "Spending period",
        current: days,
        options: windows.map((value) => ({ title: period(value), value })),
      });
      if (selected !== undefined && selected !== days) {
        days = selected;
        snapshot = undefined;
      }
    } else if (choice === "runs") {
      if (await openRuns(ui, recent)) snapshot = undefined;
    } else if (choice === "tools") {
      if (await openRecentTools(ui, snapshot)) snapshot = undefined;
    } else if (choice === "free" && free) {
      if (await manageFreePause(ui, free, currency)) snapshot = undefined;
    } else if (choice === "refresh") {
      snapshot = undefined;
    }
  }
}
