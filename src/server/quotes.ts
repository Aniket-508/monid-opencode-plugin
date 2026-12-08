import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  quoteSchema, receiptSchema,
  type Allowance, type Money, type Quote, type QuoteInput, type QuoteView, type Receipt,
} from "../shared/monid";
import { estimate, isFreePrice, sameEstimate, worstCase } from "../shared/pricing";
import { SpendingLedger } from "./allowances";
import type { Monid } from "./monid-cli";

const quoteTtl = 30 * 60_000;
const allowanceMax = 5;
const storedQuote = z.object({ quote: quoteSchema, workspaceId: z.string() });

function isRunning(status: Receipt["status"]) {
  return status === "READY" || status === "RUNNING" || status === "STOPPING";
}

async function readOptional(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

type QuoteState =
  | { state: "pending" | "expired" | "submitting" | "uncertain"; quote: Quote }
  | { state: "running" | "finished"; quote: Quote; receipt: Receipt };

export class QuoteService {
  private readonly submitting = new Set<string>();
  private readonly ledger: SpendingLedger;

  constructor(private readonly root: string, private readonly monid: Monid, private readonly now = Date.now) {
    this.ledger = new SpendingLedger(root, now);
  }

  async create(input: QuoteInput): Promise<Quote> {
    const [endpoint, workspace] = await Promise.all([this.monid.inspect(input), this.monid.workspace()]);
    const priced = estimate(endpoint.price, input.input, input.maxResults);
    if (priced.max === null) {
      throw new Error(`Cannot quote ${endpoint.priceType} pricing without a ceiling: ${priced.basis}. Set a result limit or choose a tool with a fixed price.`);
    }
    let balanceAt: Money | null = null;
    try {
      balanceAt = (await this.monid.balance?.()) ?? null;
    } catch {
      balanceAt = null;
    }
    const quote: Quote = {
      ...input,
      id: randomUUID(),
      workspace: workspace.name,
      estimate: priced,
      expiresAt: this.now() + quoteTtl,
      balanceAt,
    };
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await writeFile(this.path(quote.id, "quote"), JSON.stringify({ quote, workspaceId: workspace.id }), { flag: "wx", mode: 0o600 });
    return quote;
  }

  async read(id: string): Promise<QuoteView> {
    const { quote, workspaceId } = await this.load(id);
    const active = quote.sessionId ? (await this.monid.workspace().catch(() => null))?.id === workspaceId : false;
    quote.balanceAt = await this.balanceNow(quote.balanceAt ?? null);
    const saved = await readOptional(this.path(id, "receipt"));
    const claim = this.ledger.claim(id);
    if (typeof claim?.reserved === "number") {
      quote.usedVia = "allowance";
      quote.reserved = claim.reserved;
    }
    if (saved !== undefined) {
      const previous = receiptSchema.parse(saved);
      const receipt = isRunning(previous.status) ? await this.monid.receipt(previous.runId) : previous;
      const running = isRunning(receipt.status);
      if (!running) {
        if (receipt !== previous) await this.saveReceipt(id, receipt);
        this.settle(quote, receipt);
      }
      return this.view({ state: running ? "running" : "finished", quote, receipt }, active ? workspaceId : undefined);
    }
    const state = claim ? (this.submitting.has(id) ? "submitting" : "uncertain")
      : (this.now() >= quote.expiresAt ? "expired" : "pending");
    return this.view({ state, quote }, active ? workspaceId : undefined);
  }

  approve(id: string): Promise<QuoteView> {
    return this.submit(id, "manual");
  }

  approveWithAllowance(id: string): Promise<QuoteView> {
    return this.submit(id, "allowance");
  }

  approveFree(id: string): Promise<QuoteView> {
    return this.submit(id, "free");
  }

  private async submit(id: string, via: "manual" | "allowance" | "free"): Promise<QuoteView> {
    const { quote, workspaceId } = await this.load(id);
    if (this.ledger.claim(id)) throw new Error("This quote has already been used.");
    if (this.now() >= quote.expiresAt) throw new Error("This quote expired. Create a new quote.");
    const [endpoint, workspace] = await Promise.all([this.monid.inspect(quote, true), this.monid.workspace()]);
    if (workspace.id !== workspaceId) throw new Error("The active Monid workspace changed. Create a new quote.");
    const priced = estimate(endpoint.price, quote.input, quote.maxResults);
    if (priced.max === null) throw new Error("The published Monid price no longer has a ceiling. Create a new quote.");
    if (!sameEstimate(priced, quote.estimate)) throw new Error("The published Monid price changed. Create a new quote.");
    const run = via === "free" ? this.monid.runFree : undefined;
    if (via === "free" && (!run || !isFreePrice(endpoint.price))) {
      throw new Error("Automatic free runs require a verified $0 per-call price.");
    }
    if (via === "free" && await this.monid.freePaused?.()) {
      throw new Error("Free runs are paused: one was charged. Look at it in Monid, then switch free runs back on.");
    }

    let reservation: { workspace: string; session: string; amount: number } | undefined;
    if (via === "allowance") {
      if (!quote.sessionId) throw new Error("This quote is not tied to a chat, so it has no allowance.");
      const amount = worstCase(priced);
      if (!priced.exact || priced.currency !== "USD" || amount === null || amount <= 0) {
        throw new Error("Only a positive, exact USD quote can use the chat's allowance.");
      }
      reservation = { workspace: workspaceId, session: quote.sessionId, amount };
      quote.usedVia = "allowance";
      quote.reserved = amount;
    }
    // The durable claim and any reservation are made together, before a run can start.
    this.ledger.submit(id, quote.expiresAt, reservation);
    this.submitting.add(id);
    try {
      const receipt = run ? await run.call(this.monid, quote, quote.input) : await this.monid.start(quote);
      await this.saveReceipt(id, receipt);
      const running = isRunning(receipt.status);
      if (!running) this.settle(quote, receipt);
      return this.view({ state: running ? "running" : "finished", quote, receipt }, workspaceId);
    } finally {
      // Keep the claim if submission or saving failed; never repeat an ambiguous request.
      this.submitting.delete(id);
    }
  }

  async allowanceFor(sessionId: string | undefined): Promise<Allowance | null> {
    if (!sessionId) return null;
    const workspace = await this.monid.workspace();
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    return this.ledger.view(workspace.id, sessionId);
  }

  async setAllowance(id: string, limit: number): Promise<QuoteView> {
    const { quote, workspaceId } = await this.load(id);
    if (!quote.sessionId) throw new Error("This quote is not tied to a chat, so it cannot carry an allowance.");
    if (!Number.isFinite(limit) || limit < 0 || limit > allowanceMax) {
      throw new Error(`An allowance is an amount between $0 and $${allowanceMax}.`);
    }
    if ((await this.monid.workspace()).id !== workspaceId) throw new Error("The active Monid workspace changed. Create a new quote.");
    this.ledger.set(workspaceId, quote.sessionId, limit);
    return this.read(id);
  }

  private view(view: QuoteState, workspaceId?: string): QuoteView {
    const session = view.quote.sessionId;
    return {
      ...view,
      balance: view.quote.balanceAt ?? null,
      allowance: session && workspaceId !== undefined ? this.ledger.view(workspaceId, session) : null,
      canAllow: Boolean(session && workspaceId !== undefined),
    };
  }

  private settle(quote: Quote, receipt: Receipt) {
    quote.charged = receipt.charge?.value;
    if (quote.reserved !== undefined) {
      this.ledger.settle(quote.id, receipt.charge?.currency === "USD" ? receipt.charge.value : null);
    }
  }

  private async balanceNow(fallback: Money | null): Promise<Money | null> {
    try {
      return (await this.monid.balance?.()) ?? fallback;
    } catch {
      return fallback;
    }
  }

  private path(id: string, suffix: "quote" | "receipt") {
    return join(this.root, `${id}.${suffix}.json`);
  }

  private async load(id: string) {
    const data = await readOptional(this.path(id, "quote"));
    if (data === undefined) throw new Error("Quote not found on this OpenCode server.");
    return storedQuote.parse(data);
  }

  private async saveReceipt(id: string, receipt: Receipt) {
    const path = this.path(id, "receipt");
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify(receipt), { mode: 0o600, flag: "wx" });
      await rename(temp, path);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
  }
}
