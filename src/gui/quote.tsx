/** @jsxImportSource solid-js */
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import type { QuoteView } from "../shared/monid";
import { Button, ErrorText, JsonView, money, priceLabel, ResultView, useAction, type ViewProps } from "./ui";

const states = {
  pending: "Awaiting approval",
  expired: "Expired",
  submitting: "Submitting to Monid",
  running: "Run in progress",
  uncertain: "Submission uncertain",
  finished: "Run finished",
};
const pollMs = 2_000;

// Keep a sent approval locked when the panel is closed and reopened, even if a read still shows pending.
const attemptedQuotes = new Map<string, number>();

export function QuotePanel(props: ViewProps & { readonly id: string; onBack?(): void }) {
  return (
    <Show when={props.id.toLowerCase()} keyed>
      {(id) => <StoredQuote view={props} id={id} current={() => props.id.toLowerCase() === id} onBack={props.onBack} />}
    </Show>
  );
}

function StoredQuote(props: { view: ViewProps; id: string; current(): boolean; onBack?(): void }) {
  const context = props.view;
  const id = props.id;
  const action = useAction();
  const [view, setView] = createSignal<QuoteView>();
  const [expired, setExpired] = createSignal(false);
  const [attempted, setAttempted] = createSignal(attemptedQuotes.has(id));
  const [sending, setSending] = createSignal(false);
  const [approvalError, setApprovalError] = createSignal<unknown>();
  const [limitDraft, setLimitDraft] = createSignal<string>();
  const [limitError, setLimitError] = createSignal<string>();
  let mounted = true;
  onCleanup(() => { mounted = false; });
  const active = () => mounted && props.current();

  const state = createMemo(() => {
    const current = view()?.state;
    if (sending()) return "submitting";
    return current === "pending" && expired() ? "expired" : current;
  });
  const receipt = createMemo(() => {
    const current = view();
    return current && "receipt" in current ? current.receipt : undefined;
  });
  const canManage = (current: QuoteView) => current.canAllow && context.sessionId !== undefined &&
    current.quote.sessionId === context.sessionId;
  const limitValue = () => limitDraft() ?? String(view()?.allowance?.limit ?? "");

  function refresh() {
    return action.run(async () => {
      const latest = await context.api.readQuote({ id });
      if (active()) setView(latest);
    });
  }

  onMount(() => { void refresh(); });
  createEffect(() => {
    const current = view();
    if (current?.state !== "pending" || expired()) return;
    const remaining = current.quote.expiresAt - Date.now();
    if (remaining <= 0) {
      setExpired(true);
      return;
    }
    const timer = setTimeout(() => setExpired(true), remaining);
    onCleanup(() => clearTimeout(timer));
  });
  createEffect(() => {
    const current = view()?.state;
    if ((current !== "running" && current !== "submitting") || action.busy() || action.error()) return;
    const timer = setTimeout(() => { void refresh(); }, pollMs);
    onCleanup(() => clearTimeout(timer));
  });

  async function approve(current: QuoteView) {
    if (state() !== "pending" || attempted()) return;
    const quote = current.quote;
    let sent = false;
    const updated = await action.run(async () => {
      if (quote.expiresAt <= Date.now()) {
        setExpired(true);
        return;
      }
      const confirmed = await context.confirm(
        "Approve Monid run?",
        `Send the reviewed input to Monid and ${quote.provider} ${quote.endpoint}? Estimated charge: ${priceLabel(quote.estimate)}. This estimate is not a spending cap.${context.hideIds ? " Hide IDs may conceal identifiers in the review; the original input will be sent." : ""}`,
        "Approve and run",
      );
      if (!confirmed || !active() || view() !== current) return;
      const now = Date.now();
      if (quote.expiresAt <= now) {
        setExpired(true);
        return;
      }
      if (attemptedQuotes.has(id)) {
        setAttempted(true);
        return;
      }
      for (const [priorId, expiresAt] of attemptedQuotes) {
        if (expiresAt <= now) attemptedQuotes.delete(priorId);
      }
      attemptedQuotes.set(id, quote.expiresAt);
      setAttempted(true);
      setSending(true);
      sent = true;
      return context.api.approve({ id });
    });
    if (!active() || !sent) return;
    setSending(false);
    if (updated) {
      setView(updated);
    } else {
      const error = action.error();
      setApprovalError(() => error);
      void refresh();
    }
  }

  async function updateAllowance(current: QuoteView) {
    if (!canManage(current)) return;
    const text = limitValue().trim();
    const limit = Number(text);
    if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text) || limit > 5) {
      setLimitError("Enter an allowance between $0 and $5.");
      return;
    }
    setLimitError(undefined);
    await action.run(async () => {
      const confirmed = await context.confirm(
        limit === 0 ? "Turn off automatic spending?" : "Authorize automatic spending?",
        limit === 0
          ? "Future paid Monid runs in this OpenCode session will require approval. This does not stop runs that have already started."
          : `Allow Monid to start covered exact-price USD runs without asking in this OpenCode session for 24 hours, with a ${money(limit, "USD")} allowance.${current.allowance ? " Adjusting the limit does not reset spending." : ""} No run starts now. Estimates are not spending caps.`,
        limit === 0 ? "Turn off" : "Authorize",
      );
      if (!confirmed || !active() || view() !== current || !canManage(current)) return;
      const updated = await context.api.allowance({ id, limit });
      if (!active()) return;
      setView(updated);
      setLimitDraft(undefined);
      context.notify(limit === 0 ? "Monid allowance turned off." : "Monid session allowance authorized.", "success");
    });
  }

  return (
    <section class="m-stack" aria-label="Monid quote">
      <div class="m-row">
        <Show when={props.onBack}>{(back) => <Button onClick={() => back()()}>Back</Button>}</Show>
        <Button onClick={() => void refresh()} disabled={action.busy()}>Refresh quote</Button>
        <span class="m-badge" role="status">{state() ? states[state()!] : action.busy() ? "Loading quote…" : "Quote unavailable"}</span>
      </div>
      <Show when={action.error()}><ErrorText error={action.error()} /></Show>
      <Show when={view()}>
        {(current) => (
          <>
            <section class="m-card m-stack" aria-label="Quote details">
              <h3>{current().quote.provider} {current().quote.endpoint}</h3>
              <div class="m-row">
                <strong>{priceLabel(current().quote.estimate)}</strong>
                <span class="m-badge">{current().quote.estimate.exact ? "Exact-price estimate" : "Estimated charge"}</span>
                <span class="m-muted">Estimates are not spending caps.</span>
              </div>
              <dl>
                <dt>Pricing basis</dt><dd>{current().quote.estimate.basis}</dd>
                <dt>Balance</dt><dd>{current().balance ? money(current().balance!.value, current().balance!.currency) : "Not reported"}</dd>
                <dt>Quote expires</dt><dd>{new Date(current().quote.expiresAt).toLocaleString()}</dd>
                <Show when={current().quote.maxResults}>{(count) => <><dt>Quoted result limit</dt><dd>{count()}</dd></>}</Show>
                <Show when={!context.hideIds}>
                  <dt>Workspace</dt><dd>{current().quote.workspace}</dd>
                  <dt>Quote ID</dt><dd><code>{id}</code></dd>
                </Show>
              </dl>
              <Show when={current().quote.estimate.notes.length > 0}>
                <ul><For each={current().quote.estimate.notes}>{(note) => <li>{note}</li>}</For></ul>
              </Show>
              <h4>Exact run input</h4>
              <Show when={context.hideIds}>
                <p class="m-muted">Hide IDs may conceal identifiers here. Monid will receive the original input.</p>
              </Show>
              <JsonView value={current().quote.input} hideIds={context.hideIds} />
              <Show when={state() === "pending" && !attempted()}>
                <div class="m-row"><Button variant="primary" disabled={action.busy()} onClick={() => void approve(current())}>Review and approve</Button></div>
              </Show>
              <Show when={state() === "expired" && !attempted()}>
                <p class="m-muted">This quote expired. Create a new quote to run.</p>
              </Show>
              <Show when={state() === "uncertain" || (attempted() && (state() === "pending" || state() === "expired"))}>
                <p role="alert">The approval could not be confirmed. Monid may have received the run. Refresh for status; do not resubmit.</p>
                <Show when={approvalError()}><ErrorText error={approvalError()} /></Show>
              </Show>
              <Show when={state() === "submitting" || state() === "running"}>
                <p class="m-muted">Leaving this view does not cancel the run.</p>
              </Show>
            </section>
            <Show when={receipt()}>
              {(run) => (
                <section class="m-card m-stack" aria-label="Run receipt">
                  <h3>Run receipt</h3>
                  <dl>
                    <dt>Status</dt><dd>{run().status}</dd>
                    <dt>Charge</dt><dd>{run().charge ? money(run().charge!.value, run().charge!.currency) : "Not reported"}</dd>
                    <Show when={!context.hideIds}><dt>Run ID</dt><dd><code>{run().runId}</code></dd></Show>
                    <Show when={run().httpStatus}>{(status) => <><dt>HTTP status</dt><dd>{status()}</dd></>}</Show>
                    <Show when={current().quote.usedVia}>{(via) => <><dt>Approval</dt><dd>{via() === "allowance" ? "Session allowance" : "Manual"}</dd></>}</Show>
                  </dl>
                  <Show when={run().error}><ErrorText error={run().error} /></Show>
                  <Show when={run().result !== undefined}>
                    <h4>Run result</h4>
                    <ResultView value={run().result} hideIds={context.hideIds} openLink={(url) => context.openLink(url)} />
                  </Show>
                </section>
              )}
            </Show>
            <Show when={canManage(current())}>
              <section class="m-card m-stack" aria-label="Session allowance">
                <h3>Session allowance</h3>
                <Show when={current().allowance} fallback={<p class="m-muted">Automatic spending is off for this session.</p>}>
                  {(allowance) => (
                    <dl>
                      <dt>Limit</dt><dd>{money(allowance().limit, "USD")}</dd>
                      <dt>Spent</dt><dd>{money(allowance().spent, "USD")}</dd>
                      <dt>Remaining</dt><dd>{money(allowance().remaining, "USD")}</dd>
                      <dt>Runs</dt><dd>{allowance().runs}</dd>
                    </dl>
                  )}
                </Show>
                <form class="m-stack" onSubmit={(event) => { event.preventDefault(); void updateAllowance(current()); }}>
                  <label class="m-field">
                    <span>Allowance in USD ($0–$5)</span>
                    <input inputmode="decimal" value={limitValue()} placeholder="0.00" disabled={action.busy()}
                      onInput={(event) => { setLimitDraft(event.currentTarget.value); setLimitError(undefined); }} />
                  </label>
                  <p class="m-muted">Covers eligible exact-price runs in this OpenCode session. Enter 0 to turn off automatic spending.</p>
                  <Show when={limitError()}><ErrorText error={limitError()} /></Show>
                  <div class="m-row"><Button type="submit" disabled={action.busy()}>Review allowance change</Button></div>
                </form>
              </section>
            </Show>
          </>
        )}
      </Show>
    </section>
  );
}
