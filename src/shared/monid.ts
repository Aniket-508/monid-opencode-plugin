import { z } from "zod";
import { priceEstimateSchema, type PriceEstimate } from "./pricing";

export const endpointRef = z.object({
  provider: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/),
  endpoint: z.string().regex(/^\/[^\s\x00-\x1f]{0,299}$/u),
});

const currency = z.string().regex(/^[A-Z]{3}$/);
export const moneySchema = z.object({ value: z.number().finite().nonnegative(), currency });

const jsonObject = z.record(z.string(), z.json());
export const runInput = z.strictObject({
  body: jsonObject.optional(),
  queryParams: jsonObject.optional(),
  pathParams: jsonObject.optional(),
}).refine((value) => JSON.stringify(value).length <= 12_000, "Run input exceeds 12,000 characters.");

export const discoverInput = z.object({ query: z.string().trim().min(1).max(200) });
export const quoteInput = endpointRef.extend({
  input: runInput,
  /** For per-result pricing: the most results the input can return. */
  maxResults: z.number().int().min(1).max(10_000).optional(),
  /** The OpenCode session this quote belongs to, so it can carry an allowance. */
  sessionId: z.string().min(1).max(200).optional(),
});
const quoteId = z.object({ id: z.uuid() });

export const endpointSummary = endpointRef.extend({
  providerName: z.string(),
  description: z.string(),
  priceType: z.string(),
  estimate: priceEstimateSchema.nullable(),
  health: z.enum(["healthy", "stable", "degraded", "outage"]).optional(),
  typicalRunMs: z.number().nonnegative().optional(),
  offerLabel: z.string().optional(),
});
export const endpointDetails = endpointSummary.extend({
  inputSchema: z.json().nullable(),
  /** The published price, for a live estimate while the input is edited. */
  price: z.json().optional(),
  /** Monid's own text for the offer's limits, e.g. "50 an hour and 200 a day". */
  limits: z.string().max(500).optional(),
  method: z.string().optional(),
  docUrl: z.string().optional(),
});
export const quoteSchema = quoteInput.extend({
  id: quoteId.shape.id,
  workspace: z.string(),
  estimate: priceEstimateSchema,
  expiresAt: z.number().int(),
  balanceAt: moneySchema.nullable().optional(),
  charged: z.number().finite().nonnegative().optional(),
  reserved: z.number().finite().nonnegative().optional(),
  usedVia: z.enum(["allowance", "manual"]).optional(),
});
export type Quote = z.infer<typeof quoteSchema>;

export const receiptSchema = z.object({
  runId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
  status: z.enum(["READY", "RUNNING", "STOPPING", "COMPLETED", "FAILED", "BLOCKED", "STOPPED", "TIMED_OUT"]),
  charge: moneySchema.nullable(),
  httpStatus: z.number().int().optional(),
  result: z.json().optional(),
  error: z.string().optional(),
});

export const allowanceView = z.object({
  limit: z.number().finite().nonnegative(),
  spent: z.number().finite().nonnegative(),
  remaining: z.number().finite().nonnegative(),
  runs: z.number().int().nonnegative(),
  setAt: z.number().finite().nonnegative().nullable(),
});

const quoteStates = z.object({
  quote: quoteSchema,
  balance: moneySchema.nullable(),
  allowance: allowanceView.nullable(),
  canAllow: z.boolean(),
});
export const quoteView = z.discriminatedUnion("state", [
  quoteStates.extend({ state: z.enum(["pending", "expired", "submitting", "uncertain"]) }),
  quoteStates.extend({ state: z.enum(["running", "finished"]), receipt: receiptSchema }),
]);

export const runStatus = z.string().min(1).max(40);
export const runRecord = z.object({
  runId: z.string().min(1).max(200),
  provider: z.string(),
  providerName: z.string().optional(),
  endpoint: z.string(),
  status: runStatus,
  charge: moneySchema.nullable(),
  resultCount: z.number().int().nonnegative().optional(),
  createdAt: z.string().optional(),
  completedAt: z.string().optional(),
  httpStatus: z.number().int().optional(),
});

export const recentTool = z.object({
  provider: z.string(),
  providerName: z.string(),
  endpoint: z.string(),
  runs: z.number().int().nonnegative(),
  spent: z.number().finite().nonnegative(),
  lastRunId: z.string().optional(),
  lastAt: z.string().optional(),
  lastCharge: moneySchema.nullable(),
  lastStatus: z.string().optional(),
});

export const freePause = z.object({
  at: z.number().finite().nonnegative(),
  runId: z.string().optional(),
  charge: z.number().finite().nonnegative(),
  provider: z.string().optional(),
  endpoint: z.string().optional(),
});

export const spendSummary = z.object({
  days: z.array(z.object({ date: z.string(), amount: z.number().finite().nonnegative(), runs: z.number().int().nonnegative() })),
  providers: z.array(z.object({ name: z.string(), amount: z.number().finite().nonnegative(), runs: z.number().int().nonnegative() })),
  total: z.number().finite().nonnegative(),
  runs: z.number().int().nonnegative(),
});

export const overview = z.object({
  balance: moneySchema.nullable(),
  workspace: z.object({ id: z.string(), name: z.string() }).nullable(),
  spend: spendSummary,
  recent: z.array(runRecord),
  recentTools: z.array(recentTool),
  free: freePause.nullable(),
});

export type EndpointRef = z.infer<typeof endpointRef>;
export type EndpointSummary = z.infer<typeof endpointSummary>;
export type EndpointDetails = z.infer<typeof endpointDetails>;
export type RunInput = z.infer<typeof runInput>;
export type QuoteInput = z.infer<typeof quoteInput>;
export type Money = z.infer<typeof moneySchema>;
export type Allowance = z.infer<typeof allowanceView>;
export type Receipt = z.infer<typeof receiptSchema>;
export type QuoteView = z.infer<typeof quoteView>;
export type RunRecord = z.infer<typeof runRecord>;
export type RecentTool = z.infer<typeof recentTool>;
export type FreePause = z.infer<typeof freePause>;
export type SpendSummary = z.infer<typeof spendSummary>;
export type Overview = z.infer<typeof overview>;

export const discoverRpc = { input: discoverInput, output: z.array(endpointSummary) };
export const inspectRpc = { input: endpointRef, output: endpointDetails };
export const quoteRpc = { input: quoteInput, output: quoteSchema };
export const readQuoteRpc = { input: quoteId, output: quoteView };
export const approveRpc = { input: quoteId, output: quoteView };
export const allowanceRpc = {
  input: quoteId.extend({ limit: z.number().finite().min(0).max(5) }),
  output: quoteView,
};

export const overviewRpc = {
  input: z.object({ limit: z.number().int().min(1).max(50).optional(), days: z.number().int().min(1).max(31).optional() }),
  output: overview,
};
export const runDetailRpc = {
  input: z.object({ runId: z.string().min(1).max(200) }),
  output: z.object({ run: runRecord, input: runInput.optional(), output: z.json().optional() }),
};
export const stopRunRpc = {
  input: z.object({ runId: z.string().min(1).max(200) }),
  output: runRecord,
};
export const resumeFreeRpc = { input: z.object({}), output: z.object({ paused: freePause.nullable() }) };
export type PriceEstimateType = PriceEstimate;
