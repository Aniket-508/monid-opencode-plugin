import { z } from "zod";
import { endpointRef, receiptSchema, runInput } from "./monid";
import { priceEstimateSchema, priceTotalSchema } from "./pricing";

const stepId = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
const flowId = z.uuid();
const part = z.enum(["body", "queryParams", "pathParams"]);
const property = z.string().min(1).max(120).refine((key) => key !== "__proto__" && key !== "prototype" && key !== "constructor", "Reserved object key.");

const binding = z.object({
  fromStep: stepId,
  resultPath: z.array(z.union([property, z.number().int().min(0).max(10_000)])).min(1).max(8),
  toPart: part,
  toField: property,
  valueType: z.enum(["string", "number", "boolean"]),
});
const flowStep = endpointRef.extend({
  id: stepId,
  title: z.string().trim().min(1).max(100),
  input: runInput,
  bindings: z.array(binding).max(12),
});
export const flowLayout = z.enum(["steps", "compare"]);
export const flowDraft = z.object({
  title: z.string().trim().min(1).max(120),
  steps: z.array(flowStep).min(2).max(6),
  layout: flowLayout.optional(),
});
export const flowPrompt = z.string().trim().min(1).max(3000);
export const flowCreateInput = flowDraft.extend({
  prompt: flowPrompt.optional(),
});
/** A plan an agent proposes: the same board, with the title and bindings optional. */
export const planDraft = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  prompt: flowPrompt.optional(),
  layout: flowLayout.optional(),
  steps: z.array(flowStep.extend({ bindings: z.array(binding).max(12).optional() })).min(2).max(6),
});
export type PlanDraft = z.infer<typeof planDraft>;

const flowState = z.enum(["review", "expired", "running", "completed", "failed", "interrupted"]);
const stepState = z.enum(["pending", "running", "completed", "failed", "skipped"]);
const receiptPreview = receiptSchema.omit({ result: true }).extend({ hasResult: z.boolean() });
const boardStep = flowStep.extend({
  estimate: priceEstimateSchema,
  state: stepState,
  receipt: receiptPreview.optional(),
  error: z.string().optional(),
});
const flowSummary = z.object({
  id: flowId,
  title: flowDraft.shape.title,
  state: flowState,
  layout: flowLayout,
  createdAt: z.number().int(),
  estimate: priceTotalSchema,
});
export const flowBoard = flowSummary.extend({
  prompt: flowPrompt,
  workspace: z.string(),
  expiresAt: z.number().int(),
  steps: z.array(boardStep).min(2).max(6),
  error: z.string().optional(),
});
const planningView = z.discriminatedUnion("state", [
  z.object({ state: z.literal("planning") }),
  z.object({ state: z.literal("ready"), flowId }),
  z.object({ state: z.literal("failed"), error: z.string() }),
]);
const plannerProvider = z.object({ id: z.string().min(1).max(200), label: z.string() });
const ref = z.object({ id: flowId });

export type FlowDraft = z.infer<typeof flowDraft>;
export type FlowBoard = z.infer<typeof flowBoard>;
export type FlowStep = FlowDraft["steps"][number];
export type FlowBinding = FlowStep["bindings"][number];
export type BoardStep = FlowBoard["steps"][number];
export type FlowSummary = z.infer<typeof flowSummary>;
export type PlanningView = z.infer<typeof planningView>;

export const flowListRpc = { input: z.object({}), output: z.array(flowSummary) };
export const flowReadRpc = { input: ref, output: flowBoard };
export const flowApproveRpc = { input: ref, output: flowBoard };
export const flowResultRpc = { input: ref.extend({ stepId }), output: receiptSchema };
export const flowProvidersRpc = { input: z.object({}), output: z.array(plannerProvider) };
export const flowModelsRpc = { input: z.object({ provider: plannerProvider.shape.id }), output: z.array(plannerProvider) };
export const flowCreateRpc = { input: flowCreateInput, output: flowBoard };
export const flowPlanRpc = {
  input: z.object({ prompt: flowPrompt, provider: plannerProvider.shape.id, model: z.string().min(1).max(200) }),
  output: ref,
};
export const flowPlanningRpc = { input: ref, output: planningView };
