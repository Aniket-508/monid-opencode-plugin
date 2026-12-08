import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { flowBoard, flowCreateInput, flowDraft, flowPrompt, type BoardStep, type FlowBoard, type FlowDraft, type FlowStep, type FlowSummary } from "../shared/flow";
import { receiptSchema, runInput, type Receipt } from "../shared/monid";
import { estimate, sameEstimate, sumEstimates, type PriceEstimate } from "../shared/pricing";
import type { Monid } from "./monid-cli";

const storedBoard = z.object({ board: flowBoard, workspaceId: z.string() });
const ttlMs = 30 * 60_000;

function missing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function message(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

async function replace(path: string, value: unknown) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

function validateGraph(draft: FlowDraft) {
  const earlier = new Set<string>();
  for (const step of draft.steps) {
    if (earlier.has(step.id)) throw new Error(`Duplicate step ID: ${step.id}.`);
    const targets = new Set<string>();
    for (const link of step.bindings) {
      if (!earlier.has(link.fromStep)) throw new Error(`${step.title} must reference an earlier step, not ${link.fromStep}.`);
      const target = `${link.toPart}.${link.toField}`;
      if (targets.has(target) || Object.hasOwn(step.input[link.toPart] ?? {}, link.toField)) {
        throw new Error(`${step.title} assigns ${target} more than once.`);
      }
      targets.add(target);
    }
    earlier.add(step.id);
  }
}

function boundInput(step: FlowStep, outputs: ReadonlyMap<string, Receipt["result"]>) {
  if (!step.bindings.length) return step.input;
  const input = { ...step.input };
  for (const link of step.bindings) {
    let value: unknown = outputs.get(link.fromStep);
    for (const key of link.resultPath) {
      if (!value || typeof value !== "object" || Array.isArray(value) !== (typeof key === "number") || !Object.hasOwn(value, key)) {
        value = undefined;
        break;
      }
      value = (value as Record<string, unknown>)[key];
    }
    if (typeof value !== link.valueType) {
      throw new Error(`${link.fromStep} did not return a ${link.valueType} at ${JSON.stringify(link.resultPath)}.`);
    }
    input[link.toPart] = { ...input[link.toPart], [link.toField]: value as string | number | boolean };
  }
  return runInput.parse(input);
}

function activeReceipt(receipt: Receipt) {
  return receipt.status === "READY" || receipt.status === "RUNNING" || receipt.status === "STOPPING";
}

type StoredBoard = z.infer<typeof storedBoard>;

export class FlowService {
  private readonly active = new Set<string>();
  private readonly stop = new AbortController();
  private readonly now: () => number;
  private readonly pollMs: number;
  private readonly stepTimeoutMs: number;

  constructor(private readonly root: string, private readonly monid: Monid,
    options: { now?: () => number; pollMs?: number; stepTimeoutMs?: number } = {}) {
    this.now = options.now ?? Date.now;
    this.pollMs = options.pollMs ?? 2_000;
    this.stepTimeoutMs = options.stepTimeoutMs ?? 15 * 60_000;
  }

  async create(prompt: string, draft: FlowDraft): Promise<FlowBoard> {
    prompt = flowPrompt.parse(prompt);
    draft = flowDraft.parse(draft);
    validateGraph(draft);
    const [workspace, steps] = await Promise.all([
      this.monid.workspace(),
      Promise.all(draft.steps.map(async (step): Promise<BoardStep> => ({
        ...step, estimate: await this.price(step), state: "pending",
      }))),
    ]);
    if (this.stop.signal.aborted) throw new Error("Monid stopped the Flow service.");
    const currency = steps[0]!.estimate.currency;
    if (steps.some((step) => step.estimate.currency !== currency)) throw new Error("All steps must use the same currency.");
    const total = sumEstimates(steps.map((step) => step.estimate));
    if (total.max === null) throw new Error("The combined estimate has no ceiling, so it cannot be approved.");
    const id = randomUUID();
    const createdAt = this.now();
    const board: FlowBoard = {
      id, title: draft.title, prompt, layout: draft.layout ?? "steps", steps, workspace: workspace.name, createdAt,
      expiresAt: createdAt + ttlMs, state: "review", estimate: total,
    };
    await mkdir(join(this.root, id), { recursive: true, mode: 0o700 });
    await this.save({ board, workspaceId: workspace.id });
    return board;
  }

  /** Create a reviewed Flow from steps that are already decided, without a planning agent. */
  async createDirect(input: z.input<typeof flowCreateInput>): Promise<FlowBoard> {
    const parsed = flowCreateInput.parse(input);
    return this.create(parsed.prompt ?? parsed.title, {
      title: parsed.title,
      steps: parsed.steps,
      layout: parsed.layout,
    });
  }

  async list(): Promise<FlowSummary[]> {
    const entries = await readdir(this.root, { withFileTypes: true }).catch((error: unknown) => {
      if (missing(error)) return [];
      throw error;
    });
    const boards = await Promise.all(entries.filter((entry) => entry.isDirectory() && z.uuid().safeParse(entry.name).success)
      .map(async (entry) => {
        try {
          const { id, title, state, createdAt, estimate, layout } = await this.read(entry.name);
          return { id, title, state, createdAt, estimate, layout };
        } catch (error) {
          if (missing(error)) return undefined;
          throw error;
        }
      }));
    return boards.filter((board) => board !== undefined).sort((a, b) => b.createdAt - a.createdAt);
  }

  async read(id: string): Promise<FlowBoard> {
    const { board } = await this.load(id);
    if (this.active.has(id) || (board.state !== "running" && board.state !== "review")) return board;
    if (board.state === "running" || await this.claimed(id)) {
      return {
        ...board, state: "interrupted",
        error: "Monid stopped tracking this run. Check existing receipts and Monid history; no steps were resubmitted.",
      };
    }
    return this.now() >= board.expiresAt ? { ...board, state: "expired" } : board;
  }

  async approve(id: string): Promise<FlowBoard> {
    const stored = await this.load(id);
    const { board } = stored;
    if (board.state !== "review" || await this.claimed(id)) throw new Error("This Flow has already been approved.");
    this.checkDeadline(board);
    await Promise.all([this.checkWorkspace(stored.workspaceId), ...board.steps.map((step) => this.checkPrice(step))]);
    this.checkDeadline(board);
    try {
      const claim = await open(join(this.root, id, "approved"), "wx", 0o600);
      await claim.close();
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "EEXIST") throw new Error("This Flow has already been approved.");
      throw error;
    }
    this.active.add(id);
    board.state = "running";
    try {
      await this.save(stored);
    } catch (error) {
      this.active.delete(id);
      throw error;
    }
    // Return a stable snapshot; the executor owns mutations after this point.
    const response = structuredClone(board);
    void this.execute(stored).catch((error: unknown) => {
      console.error("Monid could not persist Flow progress:", message(error));
    }).finally(() => this.active.delete(id));
    return response;
  }

  async result(id: string, stepId: string): Promise<Receipt> {
    const { board } = await this.load(id);
    if (!board.steps.some((step) => step.id === stepId)) throw new Error("Flow step not found.");
    const receipt = receiptSchema.parse(JSON.parse(await readFile(join(this.root, id, `${stepId}.receipt.json`), "utf8")));
    return activeReceipt(receipt) && !this.active.has(id) ? this.monid.receipt(receipt.runId) : receipt;
  }

  close() {
    this.stop.abort();
  }

  private async execute(stored: StoredBoard) {
    const { board } = stored;
    let writing = Promise.resolve();
    const persist = () => {
      writing = writing.then(() => this.save(stored));
      return writing;
    };
    const outcomes = new Map<string, Promise<boolean>>();
    const outputs = new Map<string, Receipt["result"]>();
    const schedule = async (step: BoardStep, parents: Promise<boolean>[]) => {
      if ((await Promise.all(parents)).some((ready) => !ready)) {
        step.state = "skipped";
        step.error = "An upstream step did not complete successfully.";
        await persist();
        return false;
      }
      try {
        this.checkDeadline(board);
        const input = boundInput(step, outputs);
        await Promise.all([this.checkWorkspace(stored.workspaceId), this.checkPrice(step, input)]);
        this.checkDeadline(board);
        step.state = "running";
        await persist();
        this.checkDeadline(board);
        let receipt: Receipt;
        try {
          receipt = await this.monid.start({ provider: step.provider, endpoint: step.endpoint, input });
        } catch (error) {
          throw new Error(`Submission unconfirmed. Check Monid history before trying again. ${message(error)}`);
        }
        const deadline = Date.now() + this.stepTimeoutMs;
        for (;;) {
          await replace(join(this.root, board.id, `${step.id}.receipt.json`), receipt);
          const { result, ...preview } = receipt;
          step.receipt = { ...preview, hasResult: result !== undefined };
          if (!activeReceipt(receipt)) break;
          await persist();
          if (Date.now() >= deadline) throw new Error("Monid is still running this step. Check its receipt; it will not be submitted again.");
          await delay(this.pollMs, undefined, { signal: this.stop.signal });
          receipt = await this.monid.receipt(receipt.runId);
        }
        if (receipt.status !== "COMPLETED" || (receipt.httpStatus ?? 0) >= 400) {
          throw new Error(receipt.error ?? (receipt.httpStatus && receipt.httpStatus >= 400 ? `Provider returned HTTP ${receipt.httpStatus}.` : `Monid ended this step with ${receipt.status}.`));
        }
        outputs.set(step.id, receipt.result);
        step.state = "completed";
      } catch (error) {
        step.error = message(error);
        step.state = "failed";
      }
      await persist();
      return step.state === "completed";
    };
    for (const step of board.steps) {
      const parents = [...new Set(step.bindings.map((link) => link.fromStep))].map((id) => outcomes.get(id)!);
      outcomes.set(step.id, schedule(step, parents));
    }
    await Promise.all(outcomes.values());
    board.state = this.stop.signal.aborted ? "interrupted" : board.steps.every((step) => step.state === "completed") ? "completed" : "failed";
    await persist();
  }

  private async price(step: FlowStep, input = step.input, fresh = false): Promise<PriceEstimate> {
    const detail = await this.monid.inspect(step, fresh);
    const priced = estimate(detail.price, input);
    if (priced.max === null) {
      throw new Error(`${step.title} uses ${detail.priceType} pricing and this input has no spending ceiling. Set a result limit or choose a fixed-price tool.`);
    }
    return priced;
  }

  private async checkPrice(step: BoardStep, input = step.input) {
    const actual = await this.price(step, input, true);
    if (!sameEstimate(actual, step.estimate)) {
      throw new Error(`The price for ${step.title} changed. Create a new Flow to review the new estimate.`);
    }
  }

  private async checkWorkspace(workspaceId: string) {
    if ((await this.monid.workspace()).id !== workspaceId) throw new Error("The active Monid workspace changed. Create a new Flow.");
  }

  private checkDeadline(board: FlowBoard) {
    if (this.stop.signal.aborted) throw new Error("Monid stopped the Flow service.");
    if (this.now() >= board.expiresAt) throw new Error("The Flow quote expired. Create a new Flow.");
  }

  private async claimed(id: string) {
    try {
      const claim = await open(join(this.root, id, "approved"), "r");
      await claim.close();
      return true;
    } catch (error) {
      if (missing(error)) return false;
      throw error;
    }
  }

  private async load(id: string) {
    const path = join(this.root, z.uuid().parse(id), "board.json");
    return storedBoard.parse(JSON.parse(await readFile(path, "utf8")));
  }

  private save(stored: StoredBoard) {
    return replace(join(this.root, stored.board.id, "board.json"), stored);
  }
}
