import { z } from "zod";
import { studioCreateRpc, studioKind, type StudioKind, type StudioOption } from "../shared/studio";
import { estimate, type Price, type PriceEstimate } from "../shared/pricing";
import type { EndpointDetails } from "../shared/monid";
import type { FlowService } from "./flows";
import type { Monid } from "./monid-cli";

/**
 * The studio puts one prompt through several generation models so their results can be compared
 * side by side. It reads only free catalog data: which models a tool prices separately, or which
 * input fields pick a model, and what each choice costs for a prompt-only run.
 */

const STUDIO_QUERIES: Record<StudioKind, string> = {
  image: "image generation from a text prompt",
  video: "video generation from a text prompt",
};
const PROMPT_KEYS = ["prompt", "text", "text_prompt", "description", "input", "query"] as const;
const PREFER = ["1K", "medium", "720p", "1024x1024", "1024*1024"] as const;
const OPTION_TTL = 10 * 60_000;
const MAX_TOOLS = 6;
const MAX_OPTIONS = 24;

type Json = Record<string, unknown>;
type Fixed = Record<string, string | number | boolean | null>;

type StudioModel = StudioOption & {
  promptKey: string;
  fixed: Fixed;
};

function record(value: unknown): Json | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : undefined;
}

/** A value for a field the studio has to send: the schema's default, a middle option, or a common size. */
export function studioDefault(spec: Json): unknown {
  if (spec.default !== undefined && spec.default !== null) return spec.default;
  const choices: unknown[] = Array.isArray(spec.enum) ? spec.enum : [];
  if (choices.length) {
    return PREFER.find((choice) => choices.includes(choice)) ?? choices[0];
  }
  const pattern = typeof spec.pattern === "string" ? spec.pattern : "";
  if (pattern === "^\\d+x\\d+$") return "1024x1024";
  if (pattern === "^\\d+\\*\\d+$") return "1024*1024";
  return undefined;
}

function bodySchema(detail: EndpointDetails): { props: Record<string, Json>; required: string[] } {
  const schema = record(detail.inputSchema) ?? {};
  const body = record(schema.body) ?? {};
  const props = record(body.properties) ?? {};
  const required = Array.isArray(body.required) ? body.required.filter((key): key is string => typeof key === "string") : [];
  return {
    props: Object.fromEntries(Object.entries(props).flatMap(([key, spec]) => {
      const found = record(spec);
      return found ? [[key, found]] : [];
    })),
    required,
  };
}

function variantLabel(detail: EndpointDetails, fallback: string) {
  const last = detail.endpoint.replace(/\/+$/u, "").split("/").pop();
  return last || fallback;
}

/** The ways one generation tool can be offered: one per model it prices separately, or one for the tool. */
export function studioModels(detail: EndpointDetails): StudioModel[] {
  const { props, required } = bodySchema(detail);
  const promptKey = PROMPT_KEYS.find((key) => key in props && props[key]!.type === "string");
  if (!promptKey) return [];
  const fixed: Fixed = {};
  for (const key of required) {
    if (key === promptKey || !props[key]) continue;
    const value = studioDefault(props[key]!);
    if (value === undefined) return []; // needs something the studio cannot guess
    fixed[key] = value as Fixed[string];
  }
  const duration = props.duration;
  if (duration && !("duration" in fixed)) {
    const value = studioDefault(duration) ?? (typeof duration.minimum === "number" ? duration.minimum : undefined);
    if (value !== undefined) fixed.duration = value as Fixed[string]; // so a per-second price becomes a number
  }

  const price = (record(detail.price) ?? {}) as Price;
  const base = {
    provider: detail.provider,
    providerName: detail.providerName || detail.provider,
    endpoint: detail.endpoint,
    promptKey,
    description: detail.description ? detail.description.slice(0, 160) : undefined,
  };
  const selectors = (Array.isArray(price.selectors) ? price.selectors : [])
    .map(record)
    .filter((selector): selector is Json => selector !== undefined && (selector.in === undefined || selector.in === "body"));
  const models: StudioModel[] = [];

  const selectorKey = selectors.length === 1 ? selectors[0]!.key : undefined;
  if (price.type === "PER_UNIT_MATRIX" && typeof selectorKey === "string" && selectorKey in props) {
    const key = selectorKey;
    for (const entry of Array.isArray(price.variants) ? price.variants : []) {
      const variant = record(entry);
      const value = record(variant?.when)?.[key];
      if (typeof value !== "string") continue;
      const chosen = { ...fixed, [key]: value };
      const estimateFor = estimate(price, { body: { ...chosen, [promptKey]: "x" } });
      models.push({ ...base, id: `${base.provider}${base.endpoint}#${value}`, label: value, fixed: chosen, estimate: estimateFor });
    }
  }

  if (!models.length && price.type === "TIERED") {
    // Tiers chosen by input fields (a model, sometimes with a size): one option per first field's value.
    const seen = new Set<string>();
    for (const entry of Array.isArray(price.tiers) ? price.tiers : []) {
      const when = record(record(entry)?.when);
      if (!when || !Object.keys(when).length || !Object.keys(when).every((key) => key in props)) continue;
      const head = Object.values(when)[0];
      if (typeof head !== "string" || seen.has(head) || seen.size >= 6) continue;
      seen.add(head);
      const chosen = { ...fixed, ...when } as Fixed;
      const estimateFor = estimate(price, { body: { ...chosen, [promptKey]: "x" } });
      models.push({ ...base, id: `${base.provider}${base.endpoint}#${head}`, label: head, fixed: chosen, estimate: estimateFor });
    }
  }

  if (!models.length) {
    const label = variantLabel(detail, base.providerName);
    const estimateFor = estimate(price, { body: { ...fixed, [promptKey]: "x" } });
    models.push({ ...base, id: `${base.provider}${base.endpoint}#${label}`, label, fixed, estimate: estimateFor });
  }
  // Only models whose worst case is known can be quoted and compared.
  return models.filter((model) => model.estimate.max !== null);
}

export class StudioService {
  private readonly cache = new Map<StudioKind, { at: number; models: StudioModel[] }>();

  constructor(private readonly monid: Monid, private readonly flows: FlowService, private readonly now = Date.now) {}

  private async load(kind: StudioKind): Promise<StudioModel[]> {
    const found = await this.monid.discover(STUDIO_QUERIES[kind]);
    const seen = new Set<string>();
    const models: StudioModel[] = [];
    for (const item of found) {
      const key = `${item.provider}\u0000${item.endpoint}`;
      if (seen.has(key)) continue;
      if (seen.size >= MAX_TOOLS) break;
      seen.add(key);
      try {
        models.push(...studioModels(await this.monid.inspect(item)));
      } catch {
        // A tool the catalog cannot inspect is left out; the rest still load.
      }
    }
    return models.slice(0, MAX_OPTIONS);
  }

  async options(kind: StudioKind): Promise<StudioOption[]> {
    studioKind.parse(kind);
    let hit = this.cache.get(kind);
    if (!hit || this.now() - hit.at > OPTION_TTL) {
      const models = await this.load(kind);
      hit = { at: this.now(), models };
      this.cache.set(kind, hit);
    }
    return hit.models.map(({ promptKey: _promptKey, fixed: _fixed, ...option }) => option);
  }

  /** Plan one prompt across the picked models as a compare Flow the person approves once. */
  async create(input: z.input<typeof studioCreateRpc.input>) {
    const { kind, prompt, optionIds } = studioCreateRpc.input.parse(input);
    if (new Set(optionIds).size < 2) throw new Error("Pick at least two different models to compare.");
    if (!this.cache.has(kind) || this.now() - this.cache.get(kind)!.at > OPTION_TTL) await this.options(kind);
    const available = new Map((this.cache.get(kind)?.models ?? []).map((model) => [model.id, model]));
    const picked = optionIds.map((id) => {
      const model = available.get(id);
      if (!model) throw new Error("The model list changed. Reload the studio and pick again.");
      return model;
    });
    const steps = picked.map((model, index) => ({
      id: `model-${index + 1}`,
      title: model.label.slice(0, 100),
      provider: model.provider,
      endpoint: model.endpoint,
      input: { body: { ...model.fixed, [model.promptKey]: prompt } },
      bindings: [],
    }));
    return this.flows.createDirect({
      title: kind === "image" ? "Image models, side by side" : "Video models, side by side",
      prompt,
      layout: "compare",
      steps,
    });
  }
}
