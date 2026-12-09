/** @jsxImportSource solid-js */
import { createMemo, createSignal, For, Show } from "solid-js";
import { discoverInput, readQuoteRpc, type EndpointDetails, type EndpointSummary } from "../shared/monid";
import { estimate } from "../shared/pricing";
import {
  buildFormToolInput, parseRawToolInput, rawToolInputToFields, toolInputModel, type ToolFieldDrafts, type ToolInputField,
} from "../shared/tool-input";
import { QuotePanel } from "./quote";
import { Button, ErrorText, JsonView, priceLabel, useAction, type ViewProps } from "./ui";

const sections = { body: "Body", queryParams: "Query parameters", pathParams: "Path parameters" };
const noPrice = "No published price";
type FieldValue = string | number | boolean | null;

function endpointPrice(endpoint: EndpointSummary) {
  const { estimate: published, priceType } = endpoint;
  if (!published) return noPrice;
  if (published.max === null) return published.basis;
  return `${priceLabel(published)} ${published.exact && priceType === "PER_CALL" ? "per call" : "estimate"}`;
}

function runtime(ms: number) {
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${Number((ms / 1_000).toFixed(1))} s`;
  return `${Number((ms / 60_000).toFixed(1))} min`;
}

function EndpointBadges(props: { endpoint: EndpointSummary }) {
  return (
    <>
      <Show when={props.endpoint.health}>{(health) => <span class="m-badge">{health()[0].toUpperCase()}{health().slice(1)}</span>}</Show>
      <Show when={props.endpoint.offerLabel}>{(offer) => <span class="m-badge">{offer()}</span>}</Show>
      <Show when={props.endpoint.typicalRunMs !== undefined}>
        <span class="m-muted">Typical run {runtime(props.endpoint.typicalRunMs!)}</span>
      </Show>
    </>
  );
}

function documentation(href: string | undefined): URL | undefined {
  if (!href || !/^https:\/\/[a-z\d.-]+(?::\d{1,5})?(?=[/?#]|$)/i.test(href) ||
      /[\s\\<>"\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]|%(?![\da-f]{2})/i.test(href)) return;
  if (URL.canParse(href)) return new URL(href);
}

export function Catalog(props: ViewProps) {
  const action = useAction();
  const [query, setQuery] = createSignal("");
  const [results, setResults] = createSignal<{ query: string; endpoints: EndpointSummary[] }>();
  const [details, setDetails] = createSignal<EndpointDetails>();
  const [quoteId, setQuoteId] = createSignal<string>();
  const [storedId, setStoredId] = createSignal("");
  const [queryError, setQueryError] = createSignal<string>();
  const [storedIdError, setStoredIdError] = createSignal<string>();
  const [loading, setLoading] = createSignal<"search" | "inspect">();

  async function search() {
    if (action.busy()) return;
    const parsed = discoverInput.safeParse({ query: query() });
    if (!parsed.success) {
      setQueryError("Enter a search between 1 and 200 characters.");
      return;
    }
    setQueryError(undefined);
    setResults(undefined);
    setLoading("search");
    const endpoints = await action.run(() => props.api.discover(parsed.data));
    if (endpoints) setResults({ query: parsed.data.query, endpoints });
  }

  async function inspect({ provider, endpoint }: EndpointSummary) {
    if (action.busy()) return;
    setLoading("inspect");
    const inspected = await action.run(() => props.api.inspect({ provider, endpoint }));
    if (inspected) setDetails(inspected);
  }

  function openStoredQuote() {
    if (action.busy()) return;
    const parsed = readQuoteRpc.input.safeParse({ id: storedId().trim() });
    if (!parsed.success) {
      setStoredIdError("Enter a valid Monid quote ID.");
      return;
    }
    setStoredIdError(undefined);
    setStoredId("");
    setQuoteId(parsed.data.id);
  }

  return (
    <>
      <div hidden={Boolean(details() || quoteId())}>
        <section class="m-stack" aria-label="Monid catalog">
          <form class="m-card m-stack" onSubmit={(event) => { event.preventDefault(); void search(); }}>
            <label class="m-field">
              <span>Find a Monid tool</span>
              <input type="search" value={query()} maxlength={200} disabled={action.busy()}
                placeholder="Try web search or research a company"
                onInput={(event) => { setQuery(event.currentTarget.value); setQueryError(undefined); }} />
            </label>
            <p class="m-muted">Search for tools by task or provider.</p>
            <Show when={queryError()}><ErrorText error={queryError()} /></Show>
            <div class="m-row"><Button type="submit" variant="primary" disabled={action.busy()}>Search</Button></div>
          </form>
          <Show when={action.busy()}><p role="status">{loading() === "search" ? "Searching the catalog…" : "Loading endpoint details…"}</p></Show>
          <Show when={action.error()}><ErrorText error={action.error()} /></Show>
          <Show when={results()}>
            {(found) => (
              <section class="m-stack" aria-label="Catalog results">
                <h3>{found().endpoints.length ? "Results" : "No matches"} for “{found().query}”</h3>
                <Show when={found().endpoints.length}>
                  <div class="m-grid">
                    <For each={found().endpoints}>
                      {(endpoint) => (
                        <article class="m-card m-stack">
                          <h4>{endpoint.providerName || endpoint.provider}</h4>
                          <code>{endpoint.endpoint}</code>
                          <div class="m-row">
                            <strong>{endpointPrice(endpoint)}</strong>
                            <EndpointBadges endpoint={endpoint} />
                          </div>
                          <p>{endpoint.description}</p>
                          <div class="m-row"><Button disabled={action.busy()}
                            aria-label={`Inspect ${endpoint.providerName || endpoint.provider} ${endpoint.endpoint}`}
                            onClick={() => void inspect(endpoint)}>View endpoint</Button></div>
                        </article>
                      )}
                    </For>
                  </div>
                </Show>
              </section>
            )}
          </Show>
          <form class="m-card m-stack" onSubmit={(event) => { event.preventDefault(); openStoredQuote(); }}>
            <label class="m-field">
              <span>Open a stored quote</span>
              <input value={storedId()} placeholder="Quote ID" disabled={action.busy()}
                onInput={(event) => { setStoredId(event.currentTarget.value); setStoredIdError(undefined); }} />
            </label>
            <Show when={storedIdError()}><ErrorText error={storedIdError()} /></Show>
            <div class="m-row"><Button type="submit" disabled={action.busy()}>Open quote</Button></div>
          </form>
        </section>
      </div>
      <Show when={details()} keyed>
        {(endpoint) => (
          <div hidden={Boolean(quoteId())}>
            <EndpointPanel context={props} endpoint={endpoint} onBack={() => setDetails(undefined)} onQuote={setQuoteId} />
          </div>
        )}
      </Show>
      <Show when={quoteId()} keyed>
        {(id) => <QuotePanel {...props} id={id} onBack={() => setQuoteId(undefined)} />}
      </Show>
    </>
  );
}

function GuidedField(props: { field: ToolInputField; value: FieldValue | undefined; onChange(value: FieldValue | undefined): void }) {
  const field = props.field;
  return (
    <label class="m-field">
      <span>{field.title?.trim() || field.name || "Unnamed field"} <span class="m-muted">({field.required ? "required" : "optional"})</span></span>
      {field.kind === "choice" ? (
        <select value={props.value === undefined ? "" : String(field.options.indexOf(props.value))}
          onChange={(event) => props.onChange(event.currentTarget.value === "" ? undefined : field.options[Number(event.currentTarget.value)])}>
          <option value="">Not set</option>
          <For each={field.options}>{(choice, index) => <option value={String(index())}>{JSON.stringify(choice)}</option>}</For>
        </select>
      ) : (
        <input value={typeof props.value === "string" ? props.value : ""}
          inputmode={field.kind === "number" ? "decimal" : undefined}
          placeholder={field.kind === "number" ? field.integer ? "Whole number" : "Number" : undefined}
          onInput={(event) => props.onChange(event.currentTarget.value || undefined)} />
      )}
      <Show when={field.description}>{(text) => <span class="m-muted">{text()}</span>}</Show>
    </label>
  );
}

function EndpointPanel(props: { context: ViewProps; endpoint: EndpointDetails; onBack(): void; onQuote(id: string): void }) {
  const context = props.context;
  const endpoint = props.endpoint;
  const model = toolInputModel(endpoint.inputSchema);
  const docs = documentation(endpoint.docUrl);
  const action = useAction();
  const [raw, setRaw] = createSignal<string | null>(model ? null : "{}");
  const [drafts, setDrafts] = createSignal<ToolFieldDrafts>({});
  const [inputError, setInputError] = createSignal<string>();
  const input = createMemo(() => {
    const text = raw();
    return model && text === null ? buildFormToolInput(model, drafts()) : parseRawToolInput(text ?? "{}");
  });
  const preview = createMemo(() => {
    const parsed = input();
    if (endpoint.price !== undefined && parsed.ok) return estimate(endpoint.price, parsed.value);
  });

  function updateField(location: keyof ToolFieldDrafts, field: ToolInputField, value: FieldValue | undefined) {
    setDrafts((current) => {
      const entries = new Map(current[location]);
      if (value === undefined) entries.delete(field.name);
      else entries.set(field.name, value);
      const next = { ...current };
      if (entries.size) next[location] = entries;
      else delete next[location];
      return next;
    });
    setInputError(undefined);
  }

  function useJson() {
    if (!model) return;
    const converted = buildFormToolInput(model, drafts(), "convert");
    if (!converted.ok) {
      setInputError(`Fix or clear the field before using JSON. ${converted.error}`);
      return;
    }
    setRaw(JSON.stringify(converted.value, null, 2));
    setInputError(undefined);
  }

  function useFields() {
    const text = raw();
    if (!model || text === null) return;
    const converted = rawToolInputToFields(model, text);
    if (!converted.ok) {
      setInputError(`Your JSON is unchanged. ${converted.error}`);
      return;
    }
    setDrafts(converted.value);
    setRaw(null);
    setInputError(undefined);
  }

  async function createQuote() {
    if (endpoint.price === undefined || action.busy()) return;
    const parsed = input();
    if (!parsed.ok) {
      setInputError(parsed.error);
      return;
    }
    const priced = preview();
    if (priced?.max === null) {
      setInputError(`Cannot quote without a price ceiling: ${priced.basis}. Revise the input or choose another endpoint.`);
      return;
    }
    setInputError(undefined);
    const saved = await action.run(() => context.api.quote({
      provider: endpoint.provider, endpoint: endpoint.endpoint, input: parsed.value, sessionId: context.sessionId,
    }));
    if (saved) props.onQuote(saved.id);
  }

  return (
    <section class="m-stack" aria-label="Endpoint details">
      <div class="m-row"><Button onClick={props.onBack}>Back to results</Button></div>
      <section class="m-card m-stack" aria-label="Endpoint facts">
        <h3>{endpoint.providerName || endpoint.provider}</h3>
        <div class="m-row">
          <Show when={endpoint.method}>{(method) => <span class="m-badge">{method()}</span>}</Show>
          <code>{endpoint.endpoint}</code>
        </div>
        <p>{endpoint.description}</p>
        <div class="m-row"><strong>{endpointPrice(endpoint)}</strong><EndpointBadges endpoint={endpoint} /></div>
        <dl>
          <dt>Provider</dt><dd>{endpoint.provider}</dd>
          <dt>Pricing type</dt><dd>{endpoint.priceType}</dd>
          <Show when={endpoint.limits}>{(limits) => <><dt>Offer limits</dt><dd>{limits()}</dd></>}</Show>
        </dl>
        <Show when={docs}>
          {(link) => <div class="m-row"><Button onClick={() => context.openLink(link().href)}>Documentation · {link().host}</Button></div>}
        </Show>
        <Show when={endpoint.price !== undefined}>
          <details><summary>Published price</summary><JsonView value={endpoint.price} hideIds={context.hideIds} /></details>
        </Show>
        <Show when={endpoint.inputSchema !== null}>
          <details><summary>Input schema</summary><JsonView value={endpoint.inputSchema} hideIds={context.hideIds} /></details>
        </Show>
      </section>
      <form class="m-card m-stack" onSubmit={(event) => { event.preventDefault(); void createQuote(); }}>
        <div class="m-row">
          <h3>Run input</h3>
          <Show when={model}>
            <Show when={raw() === null} fallback={<Button type="button" disabled={action.busy()} onClick={useFields}>Use guided fields</Button>}>
              <Button type="button" disabled={action.busy()} onClick={useJson}>Edit raw JSON</Button>
            </Show>
          </Show>
        </div>
        <Show when={raw() === null ? model : undefined} fallback={
          <label class="m-field">
            <span>Run input JSON</span>
            <span class="m-muted">Use body, queryParams, or pathParams objects, or {"{}"} for no input.</span>
            <textarea value={raw() ?? ""} rows={8} spellcheck={false} disabled={action.busy()}
              onInput={(event) => { setRaw(event.currentTarget.value); setInputError(undefined); }} />
          </label>
        }>
          {(groups) => <For each={groups()}>{({ location, fields }) => (
            <Show when={fields.length}>
              <fieldset class="m-stack" disabled={action.busy()}>
                <legend>{sections[location]}</legend>
                <For each={fields}>{(field) => (
                  <GuidedField field={field} value={drafts()[location]?.get(field.name)}
                    onChange={(value) => updateField(location, field, value)} />
                )}</For>
              </fieldset>
            </Show>
          )}</For>}
        </Show>
        <Show when={preview()}>
          {(priced) => (
            <p class="m-muted">{priced().max === null ? "No price ceiling" : `Estimated charge: ${priceLabel(priced())}`} · {priced().basis}</p>
          )}
        </Show>
        <Show when={inputError()}><ErrorText error={inputError()} /></Show>
        <Show when={action.error()}><ErrorText error={action.error()} /></Show>
        <div class="m-row">
          <Button type="submit" variant="primary" disabled={endpoint.price === undefined || action.busy()}>
            {action.busy() ? "Creating quote…" : "Create quote"}
          </Button>
          <span class="m-muted">{endpoint.price === undefined ? noPrice : "No charge to create a quote."}</span>
        </div>
      </form>
    </section>
  );
}
