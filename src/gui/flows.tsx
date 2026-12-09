/** @jsxImportSource solid-js */
import { createEffect, createMemo, createResource, createSignal, For, onCleanup, Show, type Accessor } from "solid-js";
import { flowCreateInput, flowPlanRpc, type BoardStep, type FlowBoard, type FlowDraft } from "../shared/flow";
import { studioCreateRpc, studioKind, type StudioKind } from "../shared/studio";
import { Button, ErrorText, JsonView, ResultView, money, priceLabel, useAction, type ViewProps } from "./ui";

const flowState = {
  review: "Awaiting approval", expired: "Estimate expired", running: "Running",
  completed: "Completed", failed: "Needs attention", interrupted: "Interrupted",
} satisfies Record<FlowBoard["state"], string>;
const stepState = {
  pending: "Waiting", running: "Running", completed: "Completed", failed: "Failed", skipped: "Skipped",
} satisfies Record<BoardStep["state"], string>;

type Read<T> = { ok: true; value: T } | { ok: false; error: unknown };
type Selection = { id: string; initial?: FlowBoard };
type HomeProps = ViewProps & { open(selection: Selection): void };
type PanelProps = ViewProps & { readonly id: string; onBack?(): void };

const pollInterval = 2_000;

async function read<T>(load: () => Promise<T>): Promise<Read<T>> {
  try {
    return { ok: true, value: await load() };
  } catch (error) {
    return { ok: false, error };
  }
}

function valueOf<T>(result: Read<T> | undefined): T | undefined {
  return result?.ok ? result.value : undefined;
}

function ReadError(props: { result?: Read<unknown>; retry?(): void }) {
  const failure = createMemo(() => {
    const result = props.result;
    return result?.ok === false ? result : undefined;
  });
  return (
    <Show when={failure()}>
      {(result) => <div class="m-row">
        <ErrorText error={result().error} />
        <Show when={props.retry}><Button type="button" onClick={() => props.retry?.()}>Retry</Button></Show>
      </div>}
    </Show>
  );
}

function refreshAfter(delay: Accessor<number | undefined>, refresh: () => void) {
  createEffect(() => {
    const ms = delay();
    if (ms === undefined) return;
    const timer = setTimeout(refresh, ms);
    onCleanup(() => clearTimeout(timer));
  });
}

function useMounted() {
  let mounted = true;
  onCleanup(() => { mounted = false; });
  return () => mounted;
}

function Planner(props: HomeProps) {
  const [task, setTask] = createSignal("");
  const [provider, setProvider] = createSignal("");
  const [model, setModel] = createSignal("");
  const [jobId, setJobId] = createSignal<string>();
  const [providers, { refetch: reloadProviders }] = createResource(() => read(() => props.api.flowProviders({})));
  const [models, { refetch: reloadModels }] = createResource(() => provider() || false, (provider) => read(() => props.api.flowModels({ provider })));
  const [planning, { refetch: refreshPlanning }] = createResource(jobId, (id) => read(() => props.api.flowPlanning({ id })));
  const action = useAction();
  const mounted = useMounted();
  const currentPlan = () => planning.loading ? undefined : valueOf(planning());
  const planError = createMemo(() => {
    const plan = currentPlan();
    return plan?.state === "failed" ? plan.error : undefined;
  });
  const waiting = () => Boolean(jobId()) && currentPlan()?.state !== "failed";
  const locked = () => waiting() || action.busy();
  const selectedProvider = () => valueOf(providers())?.find((choice) => choice.id === provider());
  const selectedModel = () => models.loading ? undefined : valueOf(models())?.find((choice) => choice.id === model());
  const modelLabel = ({ id, label }: { id: string; label: string }) =>
    props.hideIds || id === label ? label : `${label} (${id})`;
  refreshAfter(() => currentPlan()?.state === "planning" ? pollInterval : undefined, () => { void refreshPlanning(); });
  createEffect(() => {
    const plan = currentPlan();
    if (plan?.state === "ready") props.open({ id: plan.flowId });
  });

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    const cli = selectedProvider();
    const choice = selectedModel();
    if (locked() || !cli || !choice) return;
    const input = flowPlanRpc.input.safeParse({ prompt: task(), provider: cli.id, model: choice.id });
    if (!input.success) return;
    const job = await action.run(async () => {
      const ok = await props.confirm("Generate a Flow plan?",
        `${cli.label} will send this task and relevant catalog records to ${modelLabel(choice)}. The model provider may charge for planning. No Monid tool will run without separate approval.`,
        "Generate plan");
      if (ok && mounted()) return props.api.flowPlan(input.data);
    });
    if (job) setJobId(job.id);
  }

  return (
    <form class="m-stack" onSubmit={submit}>
      <h3>Plan a Flow</h3>
      <label class="m-field">Task
        <textarea value={task()} rows={4} required maxLength={3000} disabled={locked()} onInput={(event) => setTask(event.currentTarget.value)} />
      </label>
      <div class="m-grid">
        <label class="m-field">Planning CLI
          <select value={provider()} required disabled={locked() || !valueOf(providers())?.length}
            onChange={(event) => { setProvider(event.currentTarget.value); setModel(""); }}>
            <option value="">Choose a CLI</option>
            <For each={valueOf(providers())}>{(choice) => <option value={choice.id}>{choice.label}</option>}</For>
          </select>
        </label>
        <label class="m-field">Planning model
          <select value={model()} required disabled={locked() || !provider() || models.loading || !valueOf(models())?.length}
            onChange={(event) => setModel(event.currentTarget.value)}>
            <option value="">Choose a model</option>
            <Show when={provider() && !models.loading}>
              <For each={valueOf(models())}>{(choice) => <option value={choice.id}>{modelLabel(choice)}</option>}</For>
            </Show>
          </select>
        </label>
      </div>
      <Show when={providers.loading || models.loading}><p role="status" class="m-muted">Loading planning choices…</p></Show>
      <Show when={!providers.loading && valueOf(providers())?.length === 0}>
        <p class="m-muted">No supported planning CLI was found on the OpenCode server. Install and sign in to one, or author a Flow directly.</p>
        <Button type="button" onClick={() => void reloadProviders()}>Refresh CLIs</Button>
      </Show>
      <Show when={provider() && !models.loading && valueOf(models())?.length === 0}>
        <p class="m-muted">This CLI has no selectable models. Check its configuration and sign-in on the server.</p>
        <Button type="button" onClick={() => void reloadModels()}>Refresh models</Button>
      </Show>
      <Show when={!providers.loading}><ReadError result={providers()} retry={() => void reloadProviders()} /></Show>
      <Show when={provider() && !models.loading}><ReadError result={models()} retry={() => void reloadModels()} /></Show>
      <div class="m-row">
        <Button variant="primary" type="submit" disabled={locked() || !selectedProvider() || !selectedModel() || !task().trim()}>
          Review model use
        </Button>
        <span class="m-muted">The model provider may charge. Planning does not run Monid tools.</span>
      </div>
      <ErrorText error={action.error()} />
      <Show when={waiting() && (planning.loading || currentPlan()?.state === "planning")}>
        <p role="status">Planning… You can leave; completed plans appear in Saved flows.</p>
      </Show>
      <Show when={jobId() && !planning.loading}><ReadError result={planning()} retry={() => void refreshPlanning()} /></Show>
      <ErrorText error={planError()} />
    </form>
  );
}

const draftExample = {
  title: "My Flow",
  layout: "steps",
  steps: [
    { id: "first", title: "First tool", provider: "provider", endpoint: "/first", input: { body: { query: "example" } }, bindings: [] },
    { id: "second", title: "Second tool", provider: "provider", endpoint: "/second", input: {}, bindings: [
      { fromStep: "first", resultPath: ["items", 0, "url"], toPart: "body", toField: "url", valueType: "string" },
    ] },
  ],
} satisfies FlowDraft;

function Author(props: HomeProps) {
  const [text, setText] = createSignal("");
  const action = useAction();

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    const board = await action.run(() => {
      let json: unknown;
      try { json = JSON.parse(text()); } catch { throw new Error("Enter a valid JSON object."); }
      const draft = flowCreateInput.safeParse(json);
      if (!draft.success) {
        const { path, message } = draft.error.issues[0]!;
        throw new Error(`${path.join(".") || "Flow JSON"}: ${message}`);
      }
      return props.api.flowCreate(draft.data);
    });
    if (board) props.open({ id: board.id, initial: board });
  }

  return (
    <form class="m-stack" onSubmit={submit}>
      <h3>Author Flow JSON</h3>
      <p class="m-muted">Define two to six steps. A binding must reference an earlier step and must not overwrite a fixed input. Creating the estimate uses no planning model and does not run tools.</p>
      <details><summary>Example structure</summary><JsonView value={draftExample} /></details>
      <label class="m-field">Flow JSON
        <textarea value={text()} rows={9} required spellcheck={false} disabled={action.busy()} onInput={(event) => setText(event.currentTarget.value)} />
      </label>
      <div class="m-row"><Button type="submit" variant="primary" disabled={!text().trim() || action.busy()}>
        {action.busy() ? "Creating estimate…" : "Create estimate"}
      </Button></div>
      <ErrorText error={action.error()} />
    </form>
  );
}

function FlowHome(props: HomeProps) {
  const [mode, setMode] = createSignal<"plan" | "author">("plan");
  const [saved, { refetch }] = createResource(() => read(() => props.api.flowList({})));
  return (
    <div class="m-stack">
      <h2>Flows</h2>
      <div class="m-row" role="group" aria-label="Create a Flow">
        <Button type="button" aria-pressed={mode() === "plan"} onClick={() => setMode("plan")}>Plan a Flow</Button>
        <Button type="button" aria-pressed={mode() === "author"} onClick={() => setMode("author")}>Author Flow JSON</Button>
      </div>
      <Show when={mode() === "plan"} fallback={<Author {...props} />}><Planner {...props} /></Show>
      <section class="m-stack" aria-label="Saved flows">
        <div class="m-split">
          <h3>Saved flows</h3>
          <Button type="button" disabled={saved.loading} onClick={() => void refetch()}>Refresh saved flows</Button>
        </div>
        <Show when={saved.loading}><p role="status" class="m-muted">Loading saved flows…</p></Show>
        <Show when={!saved.loading}><ReadError result={saved()} /></Show>
        <Show when={!saved.loading && valueOf(saved())?.length === 0}><p class="m-muted">No saved flows yet.</p></Show>
        <ul class="m-list">
          <For each={valueOf(saved())}>{(item) => <li class="m-card m-split">
            <div>
              <strong>{item.title}</strong>
              <div class="m-muted">{flowState[item.state]} · {priceLabel(item.estimate)} · {new Date(item.createdAt).toLocaleDateString()}</div>
            </div>
            <Button type="button" aria-label={`Open ${item.title}`} onClick={() => props.open({ id: item.id })}>Open</Button>
          </li>}</For>
        </ul>
      </section>
    </div>
  );
}

function StudioHome(props: HomeProps) {
  const [kind, setKind] = createSignal<StudioKind>("image");
  const [prompt, setPrompt] = createSignal("");
  const [picks, setPicks] = createSignal<string[]>([]);
  const [options, { refetch }] = createResource(kind, (kind) => read(() => props.api.studioOptions({ kind })));
  const action = useAction();
  const available = () => options.loading ? undefined : valueOf(options());
  const picked = createMemo(() => picks().filter((id) => available()?.some((option) => option.id === id)));

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    const input = studioCreateRpc.input.safeParse({ kind: kind(), prompt: prompt(), optionIds: picked() });
    if (!input.success) return;
    const board = await action.run(() => props.api.studioCreate(input.data));
    if (board) props.open({ id: board.id, initial: board });
  }

  return (
    <form class="m-stack" onSubmit={submit}>
      <h2>Studio</h2>
      <p class="m-muted">Compare two to four models with the same prompt. Review the actual inputs and combined estimate before approving a run.</p>
      <label class="m-field">Generation type
        <select value={kind()} disabled={action.busy()} onChange={(event) => {
          setKind(studioKind.parse(event.currentTarget.value));
          setPicks([]);
          action.clear();
        }}>
          <option value="image">Image</option>
          <option value="video">Video</option>
        </select>
      </label>
      <Show when={options.loading}><p role="status" class="m-muted">Loading {kind()} models…</p></Show>
      <Show when={!options.loading}><ReadError result={options()} /></Show>
      <Show when={available()}>
        {(models) => <fieldset class="m-stack" disabled={action.busy() || models().length < 2}>
          <legend>Models · {picked().length} selected</legend>
          <Show when={models().length < 2}>
            <p class="m-muted">The catalog has fewer than two quotable {kind()} models.</p>
          </Show>
          <div class="m-grid">
            <For each={models()}>{(option) => <label class="m-card m-row">
              <input type="checkbox" checked={picked().includes(option.id)}
                disabled={picked().length >= 4 && !picked().includes(option.id)} onChange={(event) => {
                  const current = picked();
                  setPicks(event.currentTarget.checked ? [...current, option.id] : current.filter((id) => id !== option.id));
                }} />
              <span class="m-stack">
                <strong>{option.label}</strong>
                <span class="m-muted">{option.providerName} · {priceLabel(option.estimate)}</span>
                <Show when={option.description}><span>{option.description}</span></Show>
              </span>
            </label>}</For>
          </div>
        </fieldset>}
      </Show>
      <div class="m-row"><Button type="button" disabled={options.loading || action.busy()} onClick={() => void refetch()}>Refresh models</Button></div>
      <label class="m-field">{kind() === "image" ? "Image" : "Video"} prompt
        <textarea value={prompt()} required rows={4} maxLength={2000} disabled={action.busy()} onInput={(event) => setPrompt(event.currentTarget.value)} />
      </label>
      <div class="m-row"><Button type="submit" variant="primary" disabled={picked().length < 2 || !prompt().trim() || action.busy()}>
        {action.busy() ? "Creating comparison…" : "Review comparison"}
      </Button></div>
      <ErrorText error={action.error()} />
    </form>
  );
}

function FlowWorkspace(props: ViewProps & { readonly mode: "flows" | "studio" }) {
  const [selection, setSelection] = createSignal<Selection>();
  const open = (item: Selection) => setSelection(item);
  return (
    <Show when={selection()} keyed fallback={props.mode === "flows" ? <FlowHome {...props} open={open} /> : <StudioHome {...props} open={open} />}>
      {(item) => <BoardPanel {...props} id={item.id} initial={item.initial} onBack={() => setSelection(undefined)} />}
    </Show>
  );
}

export function Flows(props: ViewProps) {
  return <FlowWorkspace {...props} mode="flows" />;
}

export function Studio(props: ViewProps) {
  return <FlowWorkspace {...props} mode="studio" />;
}

export function FlowPanel(props: PanelProps) {
  return <Show when={props.id} keyed>{(id) => <BoardPanel {...props} id={id} />}</Show>;
}

function StepReview(props: { readonly step: BoardStep; readonly number: number; readonly hideIds: boolean; title(id: string): string }) {
  const step = () => props.step;
  return (
    <article class="m-card m-stack">
      <div class="m-split"><h4>{props.number}. {step().title}</h4><span class="m-badge">{stepState[step().state]}</span></div>
      <code>{step().provider} {step().endpoint}</code>
      <div><strong>{priceLabel(step().estimate)}</strong> · {step().estimate.basis}</div>
      <For each={step().estimate.notes}>{(note) => <div class="m-muted">{note}</div>}</For>
      <strong>Fixed inputs</strong>
      <JsonView value={step().input} hideIds={props.hideIds} />
      <Show when={step().bindings.length > 0}>
        <strong>Result bindings</strong>
        <ul class="m-list">
          <For each={step().bindings}>{(link) => <li>
            {props.title(link.fromStep)} result <code>{JSON.stringify(link.resultPath)}</code>
            {" → "}<code>{link.toPart}[{JSON.stringify(link.toField)}]</code> ({link.valueType})
          </li>}</For>
        </ul>
      </Show>
    </article>
  );
}

function StepResult(props: ViewProps & { readonly id: string; readonly step: BoardStep; readonly running: boolean }) {
  const preview = () => props.step.receipt;
  const [requested, setRequested] = createSignal(false);
  const source = createMemo(() => {
    const receipt = preview();
    return receipt && (receipt.hasResult || requested()) && `${receipt.runId}:${receipt.status}:${receipt.hasResult}`;
  });
  const [result, { refetch }] = createResource(source, () => read(() => props.api.flowResult({ id: props.id, stepId: props.step.id })));
  const full = () => result.loading ? undefined : valueOf(result());
  const receipt = () => full() ?? preview();
  const canCheck = () => {
    const status = receipt()?.status;
    return !props.running && (status === "READY" || status === "RUNNING" || status === "STOPPING");
  };
  const check = () => { if (source()) void refetch(); else setRequested(true); };
  return (
    <article class="m-card m-stack">
      <div class="m-split"><h4>{props.step.title}</h4><span class="m-badge">{stepState[props.step.state]}</span></div>
      <div class="m-muted">{props.step.provider} {props.step.endpoint}</div>
      <Show when={props.step.error}><ErrorText error={props.step.error} /></Show>
      <Show when={receipt()} fallback={<p class="m-muted">No receipt yet.</p>}>
        {(row) => <div class="m-stack">
          <strong>Receipt</strong>
          <Show when={!props.hideIds}><div>Run ID: <code>{row().runId}</code></div></Show>
          <div>
            {row().status} · Charge: <Show when={row().charge} fallback="Not reported">
              {(charge) => money(charge().value, charge().currency)}
            </Show>
          </div>
          <Show when={row().httpStatus !== undefined}><div>HTTP {row().httpStatus}</div></Show>
          <Show when={row().error && row().error !== props.step.error}><ErrorText error={row().error} /></Show>
          <Show when={canCheck()}><Button type="button" disabled={result.loading} onClick={check}>Check latest receipt</Button></Show>
        </div>}
      </Show>
      <Show when={result.loading}><p role="status" class="m-muted">Loading provider output…</p></Show>
      <Show when={!result.loading}><ReadError result={result()} retry={() => void refetch()} /></Show>
      <Show when={full()?.result !== undefined}>
        <ResultView value={full()?.result} hideIds={props.hideIds} openLink={props.openLink} />
      </Show>
      <Show when={receipt() && !result.loading && !preview()?.hasResult && full()?.result === undefined}>
        <p class="m-muted">No provider output.</p>
      </Show>
    </article>
  );
}

function BoardContents(props: ViewProps & { readonly board: FlowBoard }) {
  // A saved board's graph is fixed; keep the cards mounted as their statuses change.
  const depth = new Map<string, number>();
  const stages: { id: string; number: number }[][] = [];
  const ordered = props.board.steps.map((step, index) => {
    const stage = Math.max(0, ...step.bindings.map((link) => depth.get(link.fromStep)! + 1));
    depth.set(step.id, stage);
    const slot = { id: step.id, number: index + 1 };
    (stages[stage] ??= []).push(slot);
    return slot;
  });
  const steps = createMemo(() => new Map(props.board.steps.map((step) => [step.id, step])));
  const title = (id: string) => `${ordered.find((entry) => entry.id === id)!.number}. ${steps().get(id)!.title}`;
  const comparison = () => props.board.layout === "compare";
  return (
    <>
      <section class="m-stack" aria-label="Flow steps and inputs">
        <h3>Review inputs and estimates</h3>
        <p class="m-muted">Independent steps can run in parallel. Bound inputs are filled from earlier successful results.</p>
        <For each={stages}>{(stage, index) => <section class="m-stack">
          <h4>Stage {index() + 1}</h4>
          <div class="m-grid">
            <For each={stage}>{(slot) => <StepReview step={steps().get(slot.id)!} number={slot.number} title={title} hideIds={props.hideIds} />}</For>
          </div>
        </section>}</For>
      </section>
      <Show when={props.board.state !== "review" && props.board.state !== "expired"}>
        <section class="m-stack" aria-label={comparison() ? "Compare results" : "Results and receipts"}>
          <h3>{comparison() ? "Compare results" : "Results and receipts"}</h3>
          <div class={comparison() ? "m-grid" : "m-stack"}>
            <For each={ordered}>{(slot) => <StepResult {...props} id={props.board.id} step={steps().get(slot.id)!} running={props.board.state === "running"} />}</For>
          </div>
        </section>
      </Show>
    </>
  );
}

function BoardPanel(props: PanelProps & { readonly initial?: FlowBoard }) {
  const [board, setBoard] = createSignal(props.initial);
  const action = useAction();
  const mounted = useMounted();

  async function refresh() {
    const next = await action.run(() => props.api.flowRead({ id: props.id }));
    if (next) setBoard(next);
  }

  if (!props.initial) void refresh();
  refreshAfter(() => {
    const current = board();
    if (!current || action.busy() || action.error()) return;
    if (current.state === "running") return pollInterval;
    if (current.state === "review") {
      const remaining = current.expiresAt - Date.now();
      if (remaining > 0) return remaining + 250;
    }
  }, () => { void refresh(); });

  async function approve() {
    const reviewed = board();
    if (!reviewed || reviewed.state !== "review" || reviewed.estimate.max === null || action.error()) return;
    const next = await action.run(async () => {
      const ok = await props.confirm("Run this reviewed Flow?",
        `Run ${reviewed.steps.length} steps in ${reviewed.workspace} with the reviewed inputs and bindings. Estimated total: ${priceLabel(reviewed.estimate)}. This estimate is not a spending cap.${props.hideIds ? " IDs are hidden in the review." : ""}`,
        "Approve and run");
      if (ok && mounted()) return props.api.flowApprove({ id: reviewed.id });
    });
    if (next) setBoard(next);
  }

  return (
    <div class="m-stack">
      <div class="m-row">
        <Show when={props.onBack}><Button type="button" onClick={() => props.onBack?.()}>Back</Button></Show>
        <Button type="button" disabled={action.busy()} onClick={() => void refresh()}>Refresh status</Button>
      </div>
      <Show when={!board() && action.busy()}><p role="status" class="m-muted">Loading Flow…</p></Show>
      <ErrorText error={action.error()} />
      <Show when={board()}>
        {(current) => <>
          <div class="m-split"><h2>{current().title}</h2><span class="m-badge" role="status">{flowState[current().state]}</span></div>
          <div class="m-card m-stack">
            <div>Workspace: {current().workspace}</div>
            <div class="m-field"><strong>Task</strong><div>{current().prompt}</div></div>
            <div>Estimated total: <strong>{priceLabel(current().estimate)}</strong></div>
            <div class="m-muted">Estimate expires: {new Date(current().expiresAt).toLocaleString()}</div>
          </div>
          <Show when={current().error}><ErrorText error={current().error} /></Show>
          <BoardContents {...props} board={current()} />
          <Show when={current().state === "review"}>
            <div class="m-row">
              <Button type="button" variant="primary"
                disabled={action.busy() || Boolean(action.error()) || current().estimate.max === null}
                onClick={() => void approve()}>Review approval</Button>
              <span class="m-muted">No Monid tools run until you approve.</span>
            </div>
          </Show>
        </>}
      </Show>
    </div>
  );
}
