import { z } from "zod";
import { flowBoard } from "./flow";
import { priceEstimateSchema } from "./pricing";

/** The two kinds of generation the studio compares. */
export const studioKind = z.enum(["image", "video"]);

export const studioOption = z.object({
  id: z.string().min(1).max(400),
  provider: z.string(),
  providerName: z.string(),
  endpoint: z.string(),
  /** The model's name, when Monid prices several separately, else the tool's name. */
  label: z.string().min(1).max(120),
  description: z.string().optional(),
  estimate: priceEstimateSchema,
});

export type StudioKind = z.infer<typeof studioKind>;
export type StudioOption = z.infer<typeof studioOption>;

export const studioOptionsRpc = {
  input: z.object({ kind: studioKind }),
  output: z.array(studioOption),
};

export const studioCreateRpc = {
  input: z.object({
    kind: studioKind,
    prompt: z.string().trim().min(1).max(2000),
    optionIds: z.array(z.string().min(1).max(400)).min(2).max(4),
  }),
  output: flowBoard,
};
