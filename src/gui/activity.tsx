/** @jsxImportSource solid-js */
import { createMemo, createResource, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import type { FreePause, Money, Overview, RunRecord } from "../shared/monid";
import { Button, ErrorText, JsonView, money, ResultView, useAction, type ViewProps } from "./ui";

const historyLimit = 50;
const periods = [1, 7, 14, 31];

function chargeLabel(charge: Money | null) {
  return charge ? money(charge.value, charge.currency) : "Not reported";
}

function runName(run: Pick<RunRecord, "provider" | "providerName" | "endpoint">) {
  return `${run.providerName || run.provider} ${run.endpoint}`.trim() || "Monid run";
}

function stoppable(status: string) {
  return status === "READY" || status === "RUNNING";
}

function when(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function SpendTable<T extends { amount: number; runs: number }>(props: {
  title: string;
  column: string;
  rows: readonly T[];
  rowName: (row: T) => string;
  currency: string;
}) {
  return (
    <section class="m-card m-stack">
      <h4>{props.title}</h4>
      <Show when={props.rows.length} fallback={<p class="m-muted">No activity in this period.</p>}>
        <table aria-label={props.title}>
          <thead><tr><th scope="col">{props.column}</th><th scope="col">Runs</th><th scope="col">Spent</th></tr></thead>
          <tbody>
            <For each={props.rows}>{(row) => (
              <tr><th scope="row">{props.rowName(row)}</th><td>{row.runs}</td><td>{money(row.amount, props.currency)}</td></tr>
            )}</For>
          </tbody>
        </table>
      </Show>
    </section>
  );
}

function RunDetails(props: ViewProps & { runId: string; close: () => void; changed: () => void }) {
  const [detail, { refetch, mutate }] = createResource(() => props.runId, (runId) => props.api.runDetail({ runId }));
  const [stopRequested, setStopRequested] = createSignal(false);
  const [showInput, setShowInput] = createSignal(false);
  const [showOutput, setShowOutput] = createSignal(false);
  const action = useAction();
  let active = true;
  let heading!: HTMLHeadingElement;
  onMount(() => heading.focus());
  onCleanup(() => { active = false; });

  const refresh = () => {
    action.clear();
    setStopRequested(false);
    void refetch();
  };

  function stop() {
    const current = !detail.loading && !detail.error ? detail() : undefined;
    if (!current || stopRequested() || !stoppable(current.run.status)) return;
    void action.run(async () => {
      if (!await props.confirm(
        "Stop the Monid run?",
        `Ask Monid to stop ${runName(current.run)}? Stopping does not undo charges already incurred.`,
        "Stop run",
      ) || !active) return;
      // A failed response may still have reached Monid. Refresh before offering another stop.
      setStopRequested(true);
      const run = await props.api.stopRun({ runId: current.run.runId });
      if (!active) return;
      mutate({ ...current, run });
      props.changed();
      props.notify(`Monid run: ${run.status}.`, "success");
    });
  }

  return (
    <section class="m-card m-stack" aria-label="Run details">
      <div class="m-row">
        <h3 ref={heading} tabIndex={-1}>Run details</h3>
        <Button type="button" onClick={refresh} disabled={detail.loading || action.busy()}>Refresh run</Button>
        <Button type="button" onClick={props.close}>Close details</Button>
      </div>
      <Show when={detail.loading}><p role="status" class="m-muted">Checking the run…</p></Show>
      <Show when={detail.error}><ErrorText error={detail.error} /></Show>
      <Show when={action.error()}>
        <ErrorText error={action.error()} />
        <p>Refresh the run before trying to stop it again.</p>
      </Show>
      <Show when={!detail.error && detail()}>{(current) => (
        <>
          <div class="m-row"><strong>{runName(current().run)}</strong><span class="m-badge">{current().run.status}</span></div>
          <dl>
            <dt>Charge</dt><dd>{chargeLabel(current().run.charge)}</dd>
            <Show when={!props.hideIds}><dt>Run ID</dt><dd><code>{current().run.runId}</code></dd></Show>
            <Show when={current().run.createdAt}>{(date) => <><dt>Created</dt><dd>{when(date())}</dd></>}</Show>
            <Show when={current().run.completedAt}>{(date) => <><dt>Completed</dt><dd>{when(date())}</dd></>}</Show>
            <Show when={current().run.httpStatus !== undefined}><dt>HTTP status</dt><dd>{current().run.httpStatus}</dd></Show>
            <Show when={current().run.resultCount !== undefined}><dt>Results</dt><dd>{current().run.resultCount}</dd></Show>
          </dl>
          <Show when={stoppable(current().run.status) && !stopRequested()}>
            <Button type="button" variant="danger" onClick={stop} disabled={detail.loading || action.busy()}>Stop run</Button>
          </Show>
          <Show when={current().input !== undefined}>
            <details open={showInput()} onToggle={(event) => setShowInput(event.currentTarget.open)}>
              <summary>Exact input</summary>
              <Show when={showInput()}><JsonView value={current().input} hideIds={props.hideIds} /></Show>
            </details>
          </Show>
          <Show when={current().output !== undefined}>
            <details open={showOutput()} onToggle={(event) => setShowOutput(event.currentTarget.open)}>
              <summary>Run result</summary>
              <Show when={showOutput()}><ResultView value={current().output} hideIds={props.hideIds} openLink={props.openLink} /></Show>
            </details>
          </Show>
        </>
      )}</Show>
    </section>
  );
}

function FreeRunPause(props: ViewProps & {
  pause: FreePause;
  currency: string;
  refreshing: boolean;
  openRun: (id: string, trigger: HTMLElement) => void;
  changed: (pause: FreePause | null) => void;
}) {
  const action = useAction();
  let active = true;
  onCleanup(() => { active = false; });

  function resume() {
    void action.run(async () => {
      if (!await props.confirm(
        "Resume Monid free runs?",
        "Free runs were paused after an unexpected charge. Resuming allows tools that Monid verifies are still free. This does not start a run.",
        "Resume free runs",
      ) || !active) return;
      const { paused } = await props.api.resumeFree({});
      if (!active) return;
      props.changed(paused);
      props.notify(paused ? "Free runs are still paused." : "Monid free runs resumed.", paused ? "error" : "success");
    });
  }

  return (
    <section class="m-card m-stack" aria-label="Free-run pause">
      <h3>Free runs paused</h3>
      <p>A run expected to be free reported a {money(props.pause.charge, props.currency)} charge.</p>
      <p class="m-muted">{[props.pause.provider, props.pause.endpoint, new Date(props.pause.at * 1000).toLocaleString()].filter(Boolean).join(" · ")}</p>
      <div class="m-row">
        <Show when={props.pause.runId}>{(runId) => <Button type="button" onClick={(event) => props.openRun(runId(), event.currentTarget)}>Open charged run</Button>}</Show>
        <Button type="button" variant="primary" onClick={resume} disabled={action.busy() || props.refreshing}>Resume free runs</Button>
      </div>
      <Show when={action.error()}><ErrorText error={action.error()} /></Show>
    </section>
  );
}

export function Activity(props: ViewProps) {
  const [days, setDays] = createSignal(14);
  const [filter, setFilter] = createSignal("all");
  const [runId, setRunId] = createSignal<string>();
  let heading!: HTMLHeadingElement;
  let trigger: HTMLElement | undefined;
  const [snapshot, { refetch, mutate }] = createResource(days, (periodDays) => props.api.overview({ limit: historyLimit, days: periodDays }));
  const view = () => snapshot.error ? undefined : snapshot();
  const currency = createMemo(() => {
    const data = view();
    return data?.balance?.currency ?? data?.recent.find(({ charge }) => charge)?.charge?.currency
      ?? data?.recentTools.find(({ lastCharge }) => lastCharge)?.lastCharge?.currency ?? "USD";
  });
  const recent = createMemo(() => {
    const data = view();
    if (!data) return [];
    const range = data.spend.days;
    const start = Date.parse(range[0]?.date ?? "");
    const end = Date.parse(range.at(-1)?.date ?? "") + 86_400_000;
    return data.recent.filter((run) => {
      const time = Date.parse(run.createdAt ?? "");
      // Keep undated runs inspectable rather than pretending they belong to a particular day.
      return Number.isNaN(time) || Number.isNaN(start) || (time >= start && time < end);
    });
  });
  const statuses = createMemo(() => [...new Set(recent().map(({ status }) => status))].sort());
  const filters = createMemo(() => [
    { value: "all", label: "All statuses" },
    { value: "active", label: "In progress" },
    { value: "charged", label: "Charged" },
    ...statuses().map((status) => ({ value: `status:${status}`, label: status })),
  ]);
  const selected = () => filters().some(({ value }) => value === filter()) ? filter() : "all";
  const runs = createMemo(() => {
    const status = selected();
    const all = recent();
    if (status === "all") return all;
    if (status === "active") return all.filter((run) => stoppable(run.status) || run.status === "STOPPING");
    if (status === "charged") return all.filter(({ charge }) => charge && charge.value > 0);
    const exact = status.slice("status:".length);
    return all.filter((run) => run.status === exact);
  });
  const refresh = () => { void refetch(); };
  const freeChanged = (free: Overview["free"]) => {
    mutate((current) => current && { ...current, free });
    refresh();
  };

  function openRun(id: string, button: HTMLElement) {
    trigger = button;
    setRunId(id);
  }

  function closeRun() {
    setRunId(undefined);
    (trigger?.isConnected ? trigger : heading).focus();
    trigger = undefined;
  }

  return (
    <div class="m-stack">
      <div class="m-row">
        <h2 ref={heading} tabIndex={-1}>Activity</h2>
        <label class="m-field">Period (UTC)
          <select value={days()} onChange={(event) => setDays(Number(event.currentTarget.value))}>
            <For each={periods}>{(period) => <option value={period}>{period === 1 ? "Today" : `Last ${period} days`}</option>}</For>
          </select>
        </label>
        <Button type="button" onClick={refresh} disabled={snapshot.loading}>Refresh activity</Button>
      </div>
      <Show when={snapshot.loading}><p role="status" class="m-muted">Loading activity…</p></Show>
      <Show when={snapshot.error}><ErrorText error={snapshot.error} /></Show>
      <Show when={view()}>{(data) => (
        <>
          <Show when={data().free}>{(pause) => <FreeRunPause {...props} pause={pause()} currency={currency()} refreshing={snapshot.loading} openRun={openRun} changed={freeChanged} />}</Show>
          <section class="m-card m-stack" aria-label="Balance and spending">
            <h3>Balance and spending</h3>
            <Show when={!props.hideIds && data().workspace?.name}>{(name) => <p class="m-muted">Workspace: {name()}</p>}</Show>
            <dl>
              <dt>Balance</dt><dd>{chargeLabel(data().balance)}</dd>
              <dt>Spent in this period</dt><dd>{money(data().spend.total, currency())}</dd>
              <dt>Runs in this period</dt><dd>{data().spend.runs}</dd>
            </dl>
            <p class="m-muted">Spending is based on up to {historyLimit} recent runs.</p>
          </section>
          <div class="m-grid">
            <SpendTable title="Spending by day (UTC)" column="Date" rows={data().spend.days} rowName={(row) => row.date} currency={currency()} />
            <SpendTable title="Spending by provider" column="Provider" rows={data().spend.providers} rowName={(row) => row.name} currency={currency()} />
          </div>
          <section class="m-card m-stack" aria-label="Recent runs">
            <div class="m-row">
              <h3>Recent runs</h3>
              <label class="m-field">Run status
                <select onChange={(event) => setFilter(event.currentTarget.value)}>
                  <For each={filters()}>{(choice) => <option value={choice.value} selected={selected() === choice.value}>{choice.label}</option>}</For>
                </select>
              </label>
            </div>
            <Show when={runs().length} fallback={<p class="m-muted">No runs match these filters.</p>}>
              <ul class="m-list">
                <For each={runs()}>{(run) => (
                  <li class="m-row">
                    <Button type="button" onClick={(event) => openRun(run.runId, event.currentTarget)} aria-pressed={runId() === run.runId}>{runName(run)}</Button>
                    <span class="m-badge">{run.status}</span><span>Charge: {chargeLabel(run.charge)}</span>
                    <span class="m-muted">{run.createdAt ? when(run.createdAt) : "Date not reported"}</span>
                  </li>
                )}</For>
              </ul>
            </Show>
          </section>
          <section class="m-card m-stack" aria-label="Recent tools">
            <h3>Recent tools</h3>
            <Show when={data().recentTools.length} fallback={<p class="m-muted">No recent tools recorded.</p>}>
              <ul class="m-list">
                <For each={data().recentTools}>{(tool) => (
                  <li class="m-stack">
                    <strong>{runName(tool)}</strong>
                    <div class="m-row">
                      <span>{tool.runs} {tool.runs === 1 ? "run" : "runs"} · {money(tool.spent, tool.lastCharge?.currency ?? currency())} spent</span>
                      <Show when={tool.lastStatus}><span class="m-badge">{tool.lastStatus}</span></Show>
                      <span class="m-muted">Last charge: {chargeLabel(tool.lastCharge)}</span>
                      <Show when={tool.lastAt}>{(date) => <span class="m-muted">{when(date())}</span>}</Show>
                      <Show when={tool.lastRunId}>{(id) => <Button type="button" onClick={(event) => openRun(id(), event.currentTarget)} aria-pressed={runId() === id()} aria-label={`Open latest run for ${runName(tool)}`}>Open latest run</Button>}</Show>
                    </div>
                  </li>
                )}</For>
              </ul>
            </Show>
          </section>
        </>
      )}</Show>
      <Show when={runId()} keyed>{(id) => <RunDetails {...props} runId={id} close={closeRun} changed={refresh} />}</Show>
    </div>
  );
}
