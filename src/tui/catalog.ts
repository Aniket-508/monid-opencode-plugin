import { setTimeout as delay } from "node:timers/promises";
import { discoverInput, readQuoteRpc, type EndpointDetails, type EndpointSummary, type QuoteView } from "../shared/monid";
import { estimate, type PriceEstimate } from "../shared/pricing";
import {
  buildFormToolInput, parseRawToolInput, rawToolInputToFields, toolInputModel,
  type ToolFieldDrafts, type ToolInputField,
} from "../shared/tool-input";
import { displayError, money, printable, type UI } from "./ui";

const sections = { body: "Body", queryParams: "Query parameters", pathParams: "Path parameters" };
const states = {
  pending: "Awaiting approval", expired: "Expired", submitting: "Submitting to Monid",
  running: "Run in progress", uncertain: "Submission uncertain", finished: "Run finished",
};
const POLL_MS = 2_000;
const NO_PRICE = "No published price";

type FieldValue = string | number | boolean | null;

function estimateLabel({ min, max, currency }: PriceEstimate) {
  if (max === null) return min === null ? "No bounded estimate" : `From ${money(min, currency)} (no ceiling)`;
  if (min === null) return `Up to ${money(max, currency)}`;
  return min === max ? money(max, currency) : `${money(min, currency)}–${money(max, currency)}`;
}

function runtime(ms: number) {
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${Number((ms / 1_000).toFixed(1))} s`;
  return `${Number((ms / 60_000).toFixed(1))} min`;
}

function endpointPrice({ estimate, priceType }: EndpointSummary) {
  if (!estimate) return NO_PRICE;
  if (estimate.exact && priceType === "PER_CALL") return `${estimateLabel(estimate)} per call`;
  return estimate.max === null ? printable(estimate.basis) : `${estimateLabel(estimate)} estimate`;
}

function endpointFacts({ health, offerLabel, typicalRunMs }: EndpointSummary) {
  return [
    health && `[${health[0].toUpperCase()}${health.slice(1)}]`,
    offerLabel && `[${printable(offerLabel)}]`,
    typicalRunMs !== undefined && `Typical run ${runtime(typicalRunMs)}`,
  ].filter(Boolean).join(" · ");
}

function failure(ui: UI, action: string, error: unknown) {
  if (ui.active()) ui.notify(`${action}: ${displayError(error)}`, "error");
}

export async function openCatalog(ui: UI, sessionId?: string, initialQuery?: string) {
  sessionId ??= ui.sessionId;
  if (sessionId || initialQuery !== undefined) return findTools(ui, sessionId, initialQuery);
  while (ui.active()) {
    const choice = await ui.dialog.select({
      title: "Monid catalog",
      options: [
        { title: "Find a tool", value: "search", description: "Search for tools by task or provider" },
        { title: "Open quote by ID", value: "quote", description: "Review the quote or read its run receipt" },
      ],
    });
    if (choice === undefined || !ui.active()) return;
    if (choice === "search") {
      await findTools(ui);
    } else {
      const text = await ui.dialog.prompt({ title: "Open Monid quote", placeholder: "Quote ID" });
      if (text === undefined || !ui.active()) continue;
      const quote = readQuoteRpc.input.safeParse({ id: text.trim() });
      if (quote.success) await openQuote(ui, quote.data.id);
      else ui.notify("Enter a valid Monid quote ID.", "error");
    }
  }
}

async function findTools(ui: UI, sessionId?: string, initialQuery?: string) {
  let query = initialQuery ?? "";
  let search = initialQuery !== undefined;
  while (ui.active()) {
    if (!search) {
      const text = await ui.dialog.prompt({
        title: "Find a Monid tool",
        description: "Search by task or provider. Try: Web search, Extract a web page, Research a company.",
        placeholder: "What do you want to do?",
        value: query,
      });
      if (text === undefined || !ui.active()) return;
      query = text;
    }
    search = false;
    const parsed = discoverInput.safeParse({ query });
    if (!parsed.success) {
      ui.notify("Enter a search between 1 and 200 characters.", "error");
      continue;
    }
    query = parsed.data.query;
    let results: EndpointSummary[];
    try {
      results = await ui.api.discover({ query });
    } catch (error) {
      failure(ui, "Search failed", error);
      continue;
    }
    while (ui.active()) {
      const choice = await ui.dialog.select<number | "search">({
        title: results.length ? `Monid results for “${printable(query)}”` : `No match for “${printable(query)}”`,
        placeholder: "Filter results",
        options: [
          { title: "Search again", value: "search", description: "Find a different task or provider" },
          ...results.map((endpoint, value) => ({
            title: printable(`${endpoint.providerName || endpoint.provider} ${endpoint.endpoint}`),
            description: [endpointPrice(endpoint), endpointFacts(endpoint)].filter(Boolean).join(" · "),
            footer: printable(endpoint.description),
            category: "Endpoints",
            value,
          })),
        ],
      });
      if (choice === undefined || !ui.active()) return;
      if (choice === "search") break;
      const { provider, endpoint } = results[choice];
      let details: EndpointDetails;
      try {
        details = await ui.api.inspect({ provider, endpoint });
      } catch (error) {
        failure(ui, "Could not inspect endpoint", error);
        continue;
      }
      await openEndpoint(ui, details, sessionId);
    }
  }
}

async function editField(ui: UI, field: ToolInputField, current?: FieldValue): Promise<{ value: FieldValue | undefined } | undefined> {
  const label = printable(field.title?.trim() || field.name || "Unnamed field");
  const title = `${label} (${field.required ? "required" : "optional"})`;
  if (field.kind === "choice") {
    const choice = await ui.dialog.select({
      title,
      current: current === undefined ? -1 : field.options.indexOf(current),
      options: [
        ...field.options.map((value, index) => ({ title: JSON.stringify(value), value: index, description: field.description && printable(field.description) })),
        { title: "Clear value", value: -1 },
      ],
    });
    return choice === undefined ? undefined : { value: field.options[choice] };
  }
  const hint = field.kind === "number" ? (field.integer ? "Whole number" : "Number") : "Text";
  const value = await ui.dialog.prompt({
    title,
    description: [field.description && printable(field.description), "Submit a blank value to clear this field."].filter(Boolean).join(" "),
    placeholder: hint,
    value: typeof current === "string" ? current : undefined,
  });
  return value === undefined ? undefined : { value: value === "" ? undefined : value };
}

async function openEndpoint(ui: UI, endpoint: EndpointDetails, sessionId?: string) {
  const { provider, providerName, description, priceType, price, inputSchema, limits, method, docUrl } = endpoint;
  const name = printable(`${providerName || provider} ${endpoint.endpoint}`);
  const model = toolInputModel(inputSchema);
  const fields = model?.flatMap(({ location, fields }) => fields.map((field) => ({ location, field }))) ?? [];
  let drafts: ToolFieldDrafts = {};
  let raw = model ? null : "{}";
  type Action = number | "details" | "schema" | "json" | "form" | "quote";

  while (ui.active()) {
    const input = raw === null && model ? buildFormToolInput(model, drafts) : parseRawToolInput(raw ?? "{}");
    const preview = input.ok && price !== undefined ? estimate(price, input.value) : undefined;
    const quotePrice = preview ? estimateLabel(preview) : endpointPrice(endpoint);
    const choice = await ui.dialog.select<Action>({
      title: name,
      options: [
        { title: "Endpoint details", value: "details", description: [endpointPrice(endpoint), endpointFacts(endpoint)].filter(Boolean).join(" · ") },
        ...(inputSchema === null ? [] : [{ title: "View input schema", value: "schema" as const }]),
        {
          title: "Create quote",
          value: "quote",
          description: price === undefined ? NO_PRICE : `${quotePrice} · No charge to quote`,
          disabled: price === undefined,
        },
        {
          title: "Edit raw JSON",
          value: "json",
          category: "Run input",
          description: raw === null ? "Convert current fields to JSON" : model ? "Edit the exact request properties"
            : inputSchema === null ? "No input schema reported" : "This schema requires raw JSON",
        },
        ...(raw !== null && model ? [{ title: "Use guided fields", value: "form" as const, category: "Run input" }] : []),
        ...(raw === null ? fields.map(({ location, field }, value) => {
          const current = drafts[location]?.get(field.name);
          return {
            title: printable(field.title?.trim() || field.name || "Unnamed field"),
            value,
            category: sections[location],
            description: `${field.required ? "Required" : "Optional"} · ${current === undefined ? "Not set" : JSON.stringify(current)}`,
            footer: field.description && printable(field.description),
          };
        }) : []),
      ],
    });
    if (choice === undefined || !ui.active()) return;
    if (typeof choice === "number") {
      const { location, field } = fields[choice];
      const changed = await editField(ui, field, drafts[location]?.get(field.name));
      if (!changed) continue;
      const entries = new Map(drafts[location]);
      if (changed.value === undefined) entries.delete(field.name);
      else entries.set(field.name, changed.value);
      if (entries.size) drafts[location] = entries;
      else delete drafts[location];
    } else if (choice === "details") {
      await ui.show(name, {
        provider: providerName || provider,
        endpoint: endpoint.endpoint,
        description,
        method,
        pricing: { type: priceType, estimate: endpointPrice(endpoint), published: price },
        health: endpoint.health,
        typicalRun: endpoint.typicalRunMs === undefined ? undefined : runtime(endpoint.typicalRunMs),
        offer: endpoint.offerLabel,
        limits,
        documentation: docUrl,
      });
    } else if (choice === "schema") {
      await ui.show("Monid input schema", inputSchema);
    } else if (choice === "json") {
      let text = raw;
      if (text === null && model) {
        const converted = buildFormToolInput(model, drafts, "convert");
        if (!converted.ok) {
          ui.notify(`Fix or clear the field before using JSON. ${converted.error}`, "error");
          continue;
        }
        text = JSON.stringify(converted.value);
      }
      const edited = await ui.dialog.prompt({
        title: "Run input JSON",
        description: "Use body, queryParams, or pathParams objects, or {} for no input.",
        placeholder: '{"body":{}}',
        value: text ?? "{}",
      });
      if (edited !== undefined) raw = edited;
    } else if (choice === "form" && model && raw !== null) {
      const converted = rawToolInputToFields(model, raw);
      if (!converted.ok) {
        ui.notify(`Your JSON is unchanged. ${converted.error}`, "error");
        continue;
      }
      drafts = converted.value;
      raw = null;
    } else if (choice === "quote") {
      if (!input.ok) {
        ui.notify(input.error, "error");
        continue;
      }
      if (preview?.max === null) {
        ui.notify(`Cannot quote without a price ceiling: ${preview.basis}. Revise the input or choose another endpoint.`, "error");
        continue;
      }
      let id: string;
      try {
        ({ id } = await ui.api.quote({ provider, endpoint: endpoint.endpoint, input: input.value, sessionId }));
      } catch (error) {
        failure(ui, "Could not create quote", error);
        continue;
      }
      await openQuote(ui, id);
    }
  }
}

function expiry(view: QuoteView) {
  return view.state === "pending" && view.quote.expiresAt <= Date.now() ? "expired" : view.state;
}

function quoteDetails(ui: UI, view: QuoteView) {
  const { quote, balance, allowance } = view;
  const hidden = ui.sensitive();
  return {
    status: states[expiry(view)],
    quoteId: hidden ? undefined : quote.id,
    provider: quote.provider,
    endpoint: quote.endpoint,
    workspace: hidden ? undefined : quote.workspace,
    expiresAt: new Date(quote.expiresAt).toISOString(),
    estimate: estimateLabel(quote.estimate),
    pricingBasis: quote.estimate.basis,
    pricingNotes: quote.estimate.notes.length ? quote.estimate.notes : undefined,
    balance: balance ? money(balance.value, balance.currency) : "Not reported",
    sessionAllowance: allowance && quote.sessionId === ui.sessionId ? {
      limit: money(allowance.limit, "USD"),
      remaining: money(allowance.remaining, "USD"),
      spent: money(allowance.spent, "USD"),
      runs: allowance.runs,
    } : undefined,
    quotedResultLimit: quote.maxResults,
    exactInput: quote.input,
  };
}

async function changeAllowance(ui: UI, view: QuoteView): Promise<QuoteView> {
  const prior = view.allowance;
  const text = await ui.dialog.prompt({
    title: "Monid session allowance",
    description: "Enter an amount in USD between 0 and 5. Enter 0 to turn off automatic spending for this session.",
    value: prior ? String(prior.limit) : undefined,
    placeholder: "0.00",
  });
  if (text === undefined || !ui.active()) return view;
  const entered = text.trim();
  const limit = Number(entered);
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(entered) || limit > 5) {
    ui.notify("Enter an allowance between $0 and $5.", "error");
    return view;
  }
  const confirmed = await ui.dialog.confirm({
    title: limit === 0 ? "Turn off automatic spending?" : "Authorize automatic spending?",
    message: limit === 0
      ? "Future paid Monid runs in this OpenCode session will require approval. This does not stop runs that have already started."
      : `Allow Monid to start covered exact-price USD runs without asking in this OpenCode session for 24 hours, with a ${money(limit, "USD")} allowance.${prior ? " Adjusting the limit does not reset spending." : ""} No run starts now. Estimates are not spending caps.`,
    label: { confirm: limit === 0 ? "Turn off" : "Authorize", cancel: "Keep current setting" },
  });
  if (!confirmed || !ui.active()) return view;
  try {
    const updated = await ui.api.allowance({ id: view.quote.id, limit });
    if (ui.active()) ui.notify(limit === 0 ? "Monid allowance turned off." : "Monid session allowance authorized.", "success");
    return updated;
  } catch (error) {
    failure(ui, "Could not update allowance", error);
    return view;
  }
}

function busy(view: QuoteView) {
  return view.state === "running" || view.state === "submitting";
}

async function waitForRun(ui: UI, initial: QuoteView) {
  let latest = initial;
  let closed = false;
  const leave = ui.dialog.select({
    title: `Monid · ${states[initial.state]}`,
    options: [{ title: "Return to quote", description: "Stop waiting without stopping the run", value: "back" }],
  }).then((choice) => {
    closed = true;
    return { type: "leave", choice } as const;
  });
  const poll = async () => {
    while (ui.active() && !closed && busy(latest)) {
      await delay(POLL_MS);
      if (!ui.active() || closed) break;
      try {
        latest = await ui.api.readQuote({ id: initial.quote.id });
      } catch (error) {
        if (!closed) failure(ui, "Could not update run status", error);
        break;
      }
    }
    return { type: "poll" } as const;
  };
  const outcome = await Promise.race([leave, poll()]);
  if (!ui.active()) return;
  if (outcome.type === "leave") return outcome.choice === "back" ? latest : undefined;
  ui.dialog.clear();
  return latest;
}

export async function openQuote(ui: UI, id: string) {
  if (!ui.active()) return;
  let view: QuoteView;
  try {
    view = await ui.api.readQuote({ id });
  } catch (error) {
    failure(ui, "Could not read quote", error);
    return;
  }
  let attempted = false;

  while (ui.active()) {
    const { quote, balance, allowance } = view;
    const receipt = "receipt" in view ? view.receipt : undefined;
    const state = expiry(view);
    const price = estimateLabel(quote.estimate);
    const canApprove = state === "pending" && !attempted;
    const canAllow = view.canAllow && ui.sessionId !== undefined && quote.sessionId === ui.sessionId;
    type Action = "details" | "approve" | "allowance" | "receipt" | "result" | "wait" | "refresh";
    const choice = await ui.dialog.select<Action>({
      title: `Monid quote · ${states[state]}`,
      options: [
        { title: `${quote.provider} ${quote.endpoint}`, value: "details", description: `${price} estimate · Balance ${balance ? money(balance.value, balance.currency) : "not reported"}` },
        ...(canApprove ? [{ title: "Review and approve", value: "approve" as const, description: `Review exact input before confirming a ${price} estimate` }] : []),
        ...(canAllow ? [{ title: "Manage session allowance", value: "allowance" as const, description: allowance ? `${money(allowance.remaining, "USD")} of ${money(allowance.limit, "USD")} remaining` : "Automatic spending is off" }] : []),
        ...(receipt ? [{ title: "Run receipt", value: "receipt" as const, description: `${receipt.status} · Charge ${receipt.charge ? money(receipt.charge.value, receipt.charge.currency) : "not reported"}` }] : []),
        ...(receipt?.result !== undefined ? [{ title: ui.sensitive() ? "Reveal run result" : "View run result", value: "result" as const }] : []),
        ...(busy(view) ? [{ title: "Wait for completion", value: "wait" as const }] : []),
        { title: "Refresh quote", value: "refresh", description: state === "uncertain" || (state === "pending" && attempted) ? "Monid may have received the run. Do not resubmit." : undefined },
      ],
    });
    if (choice === undefined || !ui.active()) return;

    if (choice === "details") {
      await ui.show("Monid quote · exact input and price", quoteDetails(ui, view), true);
    } else if (choice === "receipt" && receipt) {
      const { result: _result, runId, charge, ...details } = receipt;
      await ui.show("Monid run receipt", {
        ...details,
        runId: ui.sensitive() ? undefined : runId,
        charge: charge ? money(charge.value, charge.currency) : "Not reported",
        approval: quote.usedVia,
      });
    } else if (choice === "result" && receipt) {
      await ui.show("Monid run result", receipt.result);
    } else if (choice === "allowance") {
      view = await changeAllowance(ui, view);
    } else if (choice === "refresh") {
      try {
        view = await ui.api.readQuote({ id });
      } catch (error) {
        failure(ui, "Could not refresh quote", error);
      }
    } else if (choice === "wait") {
      const updated = await waitForRun(ui, view);
      if (!updated) return;
      view = updated;
    } else if (choice === "approve" && canApprove) {
      await ui.show("Review exact input and price", quoteDetails(ui, view), true);
      if (!ui.active()) return;
      if (expiry(view) === "expired") {
        ui.notify("The quote expired. Create a new one to run.", "error");
        continue;
      }
      const confirmed = await ui.dialog.confirm({
        title: "Approve Monid run?",
        message: `Send the reviewed input to Monid and ${quote.provider} ${quote.endpoint}? Estimated charge: ${price}. This estimate is not a spending cap.${ui.sensitive() ? " Hide IDs may conceal identifiers in the review; the original input will be sent." : ""}`,
        label: { confirm: "Approve and run", cancel: "Do not run" },
      });
      if (!confirmed || !ui.active()) continue;
      if (expiry(view) === "expired") {
        ui.notify("The quote expired. Create a new one to run.", "error");
        continue;
      }
      attempted = true;
      const leaving = ui.dialog.select({
        title: "Submitting the approved Monid run",
        options: [{ title: "Leave quote", description: "Leaving does not cancel the approved run", value: "leave" }],
      }).then(() => ({ type: "leave" }) as const);
      const submitting = ui.api.approve({ id }).then(
        (view) => ({ type: "approved", view }) as const,
        (error: unknown) => ({ type: "error", error }) as const,
      );
      const outcome = await Promise.race([leaving, submitting]);
      if (!ui.active() || outcome.type === "leave") return;
      ui.dialog.clear();
      if (outcome.type === "approved") {
        view = outcome.view;
      } else {
        failure(ui, "Approval could not be confirmed; do not resubmit", outcome.error);
        if (!ui.active()) return;
        try {
          view = await ui.api.readQuote({ id });
        } catch (readError) {
          failure(ui, "Could not refresh run status", readError);
        }
      }
      if (ui.active() && busy(view)) {
        const updated = await waitForRun(ui, view);
        if (!updated) return;
        view = updated;
      }
    }
  }
}
