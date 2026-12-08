import { flowCreateInput, flowPrompt, type BoardStep, type FlowBoard, type FlowDraft } from "../shared/flow";
import type { Receipt } from "../shared/monid";
import type { PriceTotal } from "../shared/pricing";
import { normalizeResultCards } from "../shared/result-cards";
import type { StudioKind } from "../shared/studio";
import { displayError, money, type UI } from "./ui";

const flowState = {
  review: "Awaiting approval",
  expired: "Quote expired",
  running: "Running",
  completed: "Completed",
  failed: "Needs attention",
  interrupted: "Interrupted",
} satisfies Record<FlowBoard["state"], string>;

const stepState = {
  pending: "Waiting",
  running: "Running",
  completed: "Completed",
  failed: "Failed",
  skipped: "Skipped",
} satisfies Record<BoardStep["state"], string>;

function price({ min, max, exact, currency }: PriceTotal) {
  if (max === null) return "No spending ceiling";
  if (exact) return money(max, currency);
  if (min === null || min === max) return `Up to ${money(max, currency)}`;
  return `${money(min, currency)}–${money(max, currency)}`;
}

function report(ui: UI, error: unknown) {
  if (ui.active()) ui.notify(displayError(error), "error");
}

function stages(board: FlowBoard) {
  const byId = new Map<string, number>();
  return board.steps.map((step) => {
    const stage = 1 + Math.max(0, ...step.bindings.map(({ fromStep }) => byId.get(fromStep)!));
    byId.set(step.id, stage);
    return stage;
  });
}

function quotedStep(board: FlowBoard, step: BoardStep) {
  return {
    title: step.title,
    tool: `${step.provider} ${step.endpoint}`,
    quote: { amount: price(step.estimate), basis: step.estimate.basis, notes: step.estimate.notes },
    fixedInput: step.input,
    bindings: step.bindings.map(({ fromStep, resultPath, toPart, toField, valueType }) => ({
      sourceStep: board.steps.findIndex(({ id }) => id === fromStep) + 1,
      resultPath,
      toPart,
      toField,
      valueType,
    })),
    status: stepState[step.state],
    error: step.error,
    receipt: step.receipt && receiptDetails(step.receipt),
  };
}

function receiptDetails({ runId, status, charge, httpStatus, error }: Omit<Receipt, "result">) {
  return {
    runId,
    status,
    charge: charge ? money(charge.value, charge.currency) : null,
    httpStatus,
    error,
  };
}

function boardReview(board: FlowBoard, stage: readonly number[]) {
  return {
    title: board.title,
    workspace: board.workspace,
    status: flowState[board.state],
    task: board.prompt,
    execution: "Independent steps can run in parallel. A binding waits for its source step to succeed.",
    quote: { estimate: price(board.estimate), expires: new Date(board.expiresAt).toLocaleString() },
    error: board.error,
    steps: board.steps.map((step, index) => ({ order: index + 1, stage: stage[index], ...quotedStep(board, step) })),
  };
}

async function openStep(ui: UI, board: FlowBoard, step: BoardStep) {
  let current = "inputs";
  while (ui.active()) {
    const choice = await ui.dialog.select({
      title: `${stepState[step.state]} · ${step.title}`,
      current,
      options: [
        { title: "Inputs, bindings and quote", value: "inputs" },
        { title: "Result and receipt", value: "result", disabled: !step.receipt },
        { title: "Raw provider output", value: "raw", disabled: !step.receipt?.hasResult },
      ],
    });
    if (!choice || !ui.active()) return;
    current = choice;
    try {
      if (choice === "inputs") {
        await ui.show(step.title, quotedStep(board, step));
        continue;
      }
      const receipt = await ui.api.flowResult({ id: board.id, stepId: step.id });
      if (!ui.active()) return;
      if (choice === "raw") {
        await ui.show(`${step.title} · Raw provider output`, receipt.result === undefined ? "No provider output." : receipt.result);
      } else {
        const cards = normalizeResultCards(receipt.result);
        await ui.show(`${step.title} · Result and receipt`, {
          receipt: receiptDetails(receipt),
          result: cards.kind === "cards" ? cards : receipt.result,
        });
      }
    } catch (error) {
      report(ui, error);
    }
  }
}

async function compare(ui: UI, board: FlowBoard) {
  const comparisons = await Promise.all(board.steps.map(async (step) => {
    const label = { model: step.title, tool: `${step.provider} ${step.endpoint}`, status: stepState[step.state], quote: price(step.estimate) };
    if (!step.receipt) return { ...label, error: step.error };
    try {
      const receipt = await ui.api.flowResult({ id: board.id, stepId: step.id });
      const cards = normalizeResultCards(receipt.result);
      return {
        ...label,
        receipt: receiptDetails(receipt),
        result: cards.kind === "cards" ? cards : receipt.result,
      };
    } catch (error) {
      return { ...label, error: displayError(error) };
    }
  }));
  if (ui.active()) await ui.show("Compare results", comparisons);
}

async function viewBoard(ui: UI, initial: FlowBoard) {
  const stage = stages(initial);
  let board = initial;
  let reviewed = false;
  let current = "review";
  while (ui.active()) {
    const choice = await ui.dialog.select({
      title: `${flowState[board.state]} · ${board.title}`,
      current,
      options: [
        { title: "Review inputs and quote", value: "review", description: `${board.workspace} · ${price(board.estimate)}` },
        ...(board.state === "review" ? [{
          title: "Confirm and run", value: "approve", disabled: !reviewed || board.estimate.max === null,
          description: reviewed ? `Estimate: ${price(board.estimate)}` : "Open Review inputs and quote first",
        }] : []),
        { title: "Refresh status", value: "refresh", description: "Read the latest saved board and step receipts" },
        ...(board.layout === "compare" ? [{ title: "Compare results", value: "compare", disabled: !board.steps.some((step) => step.receipt) }] : []),
        ...board.steps.map((step, index) => ({
          title: `${index + 1}. ${step.title}`,
          value: `step/${step.id}`,
          category: board.layout === "compare" ? "Models" : `Stage ${stage[index]}`,
          description: `${stepState[step.state]} · ${price(step.estimate)}${step.error ? ` · ${step.error}` : ""}`,
        })),
      ],
    });
    if (!choice || !ui.active()) return;
    current = choice;
    try {
      if (choice === "review") {
        await ui.show("Flow · Inputs and quote", boardReview(board, stage), true);
        reviewed = true;
      } else if (choice === "approve") {
        if (!reviewed || board.state !== "review" || board.estimate.max === null) continue;
        const cap = money(board.estimate.max, board.estimate.currency);
        const approved = await ui.dialog.confirm({
          title: "Run this reviewed Flow?",
          message: `Run ${board.steps.length} steps in ${board.workspace} with the reviewed inputs and bindings. Estimated total: ${cap}. This is not a spending cap.${ui.sensitive() ? " IDs are hidden in the review." : ""}`,
          label: { confirm: "Approve and run", cancel: "Back" },
        });
        if (!approved || !ui.active()) continue;
        current = "refresh";
        board = await ui.api.flowApprove({ id: board.id });
      } else if (choice === "refresh") {
        board = await ui.api.flowRead({ id: board.id });
      } else if (choice === "compare") {
        await compare(ui, board);
      } else {
        const step = board.steps.find(({ id }) => `step/${id}` === choice);
        if (step) await openStep(ui, board, step);
      }
    } catch (error) {
      report(ui, error);
    }
  }
}

export async function openFlow(ui: UI, id: string) {
  const board = await ui.api.flowRead({ id });
  await viewBoard(ui, board);
}

async function planFlow(ui: UI) {
  const raw = await ui.dialog.prompt({ title: "What should the Flow do?", placeholder: "Describe the task and what the result should include" });
  if (raw === undefined || !ui.active()) return;
  const parsed = flowPrompt.safeParse(raw);
  if (!parsed.success) throw new Error("Enter a task between 1 and 3,000 characters.");
  const prompt = parsed.data;
  const providers = await ui.api.flowProviders({});
  if (!providers.length) throw new Error("No planning providers are available. Connect a model provider in OpenCode or author the Flow directly.");
  let provider: string | undefined;
  while (ui.active()) {
    provider = await ui.dialog.select({
      title: "Planning provider",
      current: provider,
      options: providers.map(({ id, label }) => ({ title: label, value: id, description: ui.sensitive() ? undefined : id })),
    });
    if (!provider || !ui.active()) return;
    const models = await ui.api.flowModels({ provider });
    if (!ui.active()) return;
    if (!models.length) {
      ui.notify("No models are available from this provider.", "error");
      continue;
    }
    const model = await ui.dialog.select({
      title: "Planning model",
      options: models.map(({ id, label }) => ({ title: label, value: id, description: ui.sensitive() ? undefined : id })),
    });
    if (!model || !ui.active()) continue;
    const modelLabel = models.find(({ id }) => id === model)?.label ?? model;
    const approved = await ui.dialog.confirm({
      title: "Generate a Flow plan?",
      message: `Send the task to ${modelLabel}. Model usage may be billed by your model provider. No Monid endpoint will run without separate approval.`,
      label: { confirm: "Generate plan", cancel: "Back" },
    });
    if (!approved || !ui.active()) continue;
    const { id } = await ui.api.flowPlan({ prompt, provider, model });
    await planning(ui, id);
    return;
  }
}

async function planning(ui: UI, id: string) {
  while (ui.active()) {
    const result = await ui.api.flowPlanning({ id });
    if (!ui.active()) return;
    if (result.state === "ready") return openFlow(ui, result.flowId);
    if (result.state === "failed") throw new Error(result.error);
    const choice = await ui.dialog.select({
      title: "Flow planner · Working",
      options: [{ title: "Refresh planning status", value: "refresh", description: "You can leave; completed plans appear under Saved flows" }],
    });
    if (choice !== "refresh") return;
  }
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

async function authorFlow(ui: UI) {
  let current = "paste";
  let draftText: string | undefined;
  while (ui.active()) {
    const choice = await ui.dialog.select({
      title: "Author a Flow",
      current,
      options: [
        { title: "Paste Flow JSON", description: "2–6 steps · Quote only, no planning model or tool runs", value: "paste" },
        { title: "View JSON format", value: "example" },
      ],
    });
    if (!choice || !ui.active()) return;
    current = choice;
    if (choice === "example") {
      await ui.show("Flow JSON · Example structure", JSON.stringify(draftExample, null, 2));
      continue;
    }
    const text = await ui.dialog.prompt({
      title: "Paste Flow JSON",
      description: "Paste a single JSON object. View JSON format for an example.",
      placeholder: '{"title":"…","steps":[…]}',
      value: draftText,
    });
    if (text === undefined || !ui.active()) continue;
    draftText = text;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      ui.notify("Enter valid JSON. Paste it on one line if your terminal splits multiline input.", "error");
      continue;
    }
    const draft = flowCreateInput.safeParse(value);
    if (!draft.success) {
      const issue = draft.error.issues[0]!;
      ui.notify(`${issue.path.join(".") || "Flow JSON"}: ${issue.message}`, "error");
      continue;
    }
    try {
      const board = await ui.api.flowCreate(draft.data);
      return await viewBoard(ui, board);
    } catch (error) {
      report(ui, error);
    }
  }
}

export async function openFlows(ui: UI) {
  let saved = await ui.api.flowList({});
  let current = "plan";
  while (ui.active()) {
    const choice = await ui.dialog.select({
      title: "Monid · Flows",
      current,
      options: [
        { title: "Plan a Flow", value: "plan", description: "Draft a board with OpenCode, Claude Code, or Oh My Pi" },
        { title: "Author Flow JSON", value: "author", description: "Quote tools and bindings you specify" },
        { title: "Refresh saved flows", value: "refresh", description: saved.length ? undefined : "No saved flows yet" },
        ...saved.map((board) => ({
          title: board.title,
          value: `board/${board.id}`,
          category: "Saved flows",
          description: `${flowState[board.state]} · ${price(board.estimate)} · ${new Date(board.createdAt).toLocaleDateString()}`,
        })),
      ],
    });
    if (!choice || !ui.active()) return;
    current = choice;
    try {
      if (choice === "plan") await planFlow(ui);
      else if (choice === "author") await authorFlow(ui);
      else if (choice.startsWith("board/")) await openFlow(ui, choice.slice("board/".length));
      if (ui.active()) saved = await ui.api.flowList({});
    } catch (error) {
      report(ui, error);
    }
  }
}

async function studioCompare(ui: UI, kind: StudioKind) {
  const models = await ui.api.studioOptions({ kind });
  if (models.length < 2) throw new Error(`The catalog has fewer than two quotable ${kind} models to compare.`);
  const selected = new Set<string>();
  let current: string | undefined;
  while (ui.active()) {
    const choice = await ui.dialog.select({
      title: `Studio · ${kind === "image" ? "Image" : "Video"} models · ${selected.size} selected`,
      current,
      options: [
        { title: "Continue to prompt", value: "prompt", disabled: selected.size < 2, description: "Select 2–4 models, then review the exact inputs and estimate." },
        ...models.map((model) => ({
          title: `${selected.has(model.id) ? "[x]" : "[ ]"} ${model.label}`,
          value: `model/${model.id}`,
          category: model.providerName,
          description: `${price(model.estimate)}${model.description ? ` · ${model.description}` : ""}`,
          disabled: selected.size === 4 && !selected.has(model.id),
        })),
      ],
    });
    if (!choice || !ui.active()) return;
    current = choice;
    if (choice !== "prompt") {
      const id = choice.slice("model/".length);
      if (!selected.delete(id)) selected.add(id);
      continue;
    }
    const prompt = (await ui.dialog.prompt({ title: `Describe the ${kind} to generate`, placeholder: "All selected models receive this prompt" }))?.trim();
    if (prompt === undefined || !ui.active()) continue;
    if (!prompt || prompt.length > 2_000) {
      ui.notify("Enter a prompt between 1 and 2,000 characters.", "error");
      continue;
    }
    const board = await ui.api.studioCreate({ kind, prompt, optionIds: [...selected] });
    await viewBoard(ui, board);
    return;
  }
}

export async function openStudio(ui: UI) {
  let current: StudioKind = "image";
  while (ui.active()) {
    const choice: StudioKind | undefined = await ui.dialog.select<StudioKind>({
      title: "Monid · Studio",
      current,
      options: [
        { title: "Compare image models", value: "image", description: "One prompt across 2–4 models in parallel" },
        { title: "Compare video models", value: "video", description: "One prompt across 2–4 models in parallel" },
      ],
    });
    if ((choice !== "image" && choice !== "video") || !ui.active()) return;
    current = choice;
    try {
      await studioCompare(ui, choice);
    } catch (error) {
      report(ui, error);
    }
  }
}
