import { z } from "zod";

/**
 * Monid publishes prices in several shapes: a fixed amount per call, an amount per result with an
 * optional flat fee, a rate per billed unit, tiers that apply depending on the input or the output,
 * and matrices that pick one of several prices from the input. This turns a published price and
 * the exact input into the range a person can read before approving a run.
 *
 * Ported from the Hermes Monid plugin's `core.estimate`. A price this cannot put a ceiling on
 * yields `max: null`; such a run is never quoted.
 */

const LIMIT_KEYS = [
  "maxItems", "max_items", "maxResults", "max_results", "resultsLimit", "results_limit",
  "maxPosts", "max_posts", "limit", "count", "num", "top_k", "topK",
] as const;

export type PriceAmount = { value: number; currency?: string };

export type Price = {
  type?: string;
  amount?: PriceAmount | number | null;
  flatFee?: PriceAmount | number | null;
  notes?: unknown;
  per?: unknown;
  unit?: unknown;
  default?: unknown;
  tiers?: unknown;
  selectors?: unknown;
  variants?: unknown;
};

export type RunInputShape = {
  body?: Record<string, unknown>;
  queryParams?: Record<string, unknown>;
  pathParams?: Record<string, unknown>;
};

export type PriceEstimate = {
  type: string;
  min: number | null;
  max: number | null;
  exact: boolean;
  basis: string;
  currency: string;
  notes: string[];
  unitPrice?: number;
  units?: number;
};

export type PriceTotal = {
  min: number | null;
  max: number | null;
  exact: boolean;
  currency: string;
};

const moneyValue = z.number().finite().nonnegative();
export const priceEstimateSchema: z.ZodType<PriceEstimate> = z.object({
  type: z.string(),
  min: moneyValue.nullable(),
  max: moneyValue.nullable(),
  exact: z.boolean(),
  basis: z.string().max(600),
  currency: z.string().regex(/^[A-Z]{3}$/),
  notes: z.array(z.string().max(300)).max(8),
  unitPrice: moneyValue.optional(),
  units: z.number().finite().nonnegative().optional(),
});
export const priceTotalSchema: z.ZodType<PriceTotal> = z.object({
  min: moneyValue.nullable(),
  max: moneyValue.nullable(),
  exact: z.boolean(),
  currency: z.string().regex(/^[A-Z]{3}$/),
});

export const zeroEstimate: PriceEstimate = {
  type: "PER_CALL",
  min: 0,
  max: 0,
  exact: true,
  basis: "free: $0 per call",
  currency: "USD",
  notes: [],
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** The numeric amount of a `{value, currency}` price part, or of a bare number. */
export function amountOf(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const amount = record(value);
  const number = amount?.value;
  return typeof number === "number" && Number.isFinite(number) ? number : null;
}

export function currencyOf(price: Price | null | undefined): string {
  const amount = record(price?.amount);
  return typeof amount?.currency === "string" && /^[A-Z]{3}$/.test(amount.currency) ? amount.currency : "USD";
}

function part(input: RunInputShape, where: string): Record<string, unknown> {
  const key = where === "query" || where === "queryParams" ? "queryParams"
    : where === "path" || where === "pathParams" ? "pathParams" : "body";
  return record(input[key]) ?? {};
}

/** Best guess at the most results this input can return: a limit field times the queries sent. */
export function inferUnits(input: RunInputShape): number | null {
  let limit: number | null = null;
  for (const source of [part(input, "body"), part(input, "queryParams")]) {
    for (const key of LIMIT_KEYS) {
      const value = source[key];
      if (typeof value === "number" && Number.isInteger(value) && value > 0) {
        limit = value;
        break;
      }
    }
    if (limit) break;
  }
  if (!limit) return null;
  let queries = 1;
  for (const source of [part(input, "body"), part(input, "queryParams")]) {
    for (const value of Object.values(source)) {
      if (Array.isArray(value) && value.length > 1 && value.every((entry) => typeof entry === "string")) {
        queries = Math.max(queries, value.length);
      }
    }
  }
  return limit * queries;
}

/** How many of a billed unit this input asks for, when the input says so. */
function unitsFromInput(unit: string, input: RunInputShape): number | null {
  const base = unit.replace(/s$/u, "");
  const keys = base === "second" ? ["duration", "seconds", "length"] : base === "image" ? ["n", "num_images", "count"] : null;
  if (!keys) return null;
  const body = part(input, "body");
  for (const key of keys) {
    let value = body[key];
    if (typeof value === "string" && /^\d+(\.\d+)?$/u.test(value)) value = Number(value);
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  }
  return base === "image" ? 1 : null;
}

function money(value: number): string {
  if (value === 0) return "$0";
  if (value >= 1) return `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  let text = value.toFixed(5).replace(/0+$/u, "");
  if ((text.split(".")[1] ?? "").length < 2) text = value.toFixed(2);
  return `$${text}`;
}

function out(
  type: string, currency: string, notes: string[],
  low: number | null, high: number | null, exact: boolean, basis: string,
  extra: Partial<Pick<PriceEstimate, "unitPrice" | "units">> = {},
): PriceEstimate {
  return {
    type,
    min: low === null ? null : round(low),
    max: high === null ? null : round(high),
    exact,
    basis,
    currency,
    notes,
    ...extra,
  };
}

function round(value: number) {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function estimate(price: unknown, input: RunInputShape = {}, maxResults?: number | null): PriceEstimate {
  const published = record(price) as Price | undefined;
  const kind = typeof published?.type === "string" ? published.type : "";
  const base = amountOf(published?.amount);
  const currency = currencyOf(published);
  const notes = Array.isArray(published?.notes)
    ? published.notes.filter((note): note is string => typeof note === "string").slice(0, 4)
    : [];

  if (kind === "PER_CALL" && base !== null) {
    return out(kind, currency, notes, base, base, true, `${money(base)} per call`);
  }

  if (kind === "PER_RESULT" && base !== null) {
    const units = typeof maxResults === "number" && Number.isInteger(maxResults) && maxResults > 0
      ? maxResults : inferUnits(input);
    const flat = amountOf(published?.flatFee) ?? 0;
    const each = `${money(base)} per result${flat ? ` plus ${money(flat)} per call` : ""}`;
    if (units) {
      return out(kind, currency, notes, flat, flat + base * units, false,
        `${each}, up to ${units} results`, { unitPrice: base, units });
    }
    return out(kind, currency, notes, null, null, false,
      `${each}, and this input sets no limit on results`, { unitPrice: base });
  }

  if (kind === "PER_UNIT_MATRIX") {
    const selectors = (Array.isArray(published?.selectors) ? published.selectors : [])
      .map(record)
      .filter((selector): selector is Record<string, unknown> => typeof selector?.key === "string");
    const variants = (Array.isArray(published?.variants) ? published.variants : [])
      .map(record)
      .filter((variant): variant is Record<string, unknown> => variant !== undefined);
    const chosen = new Map(selectors.map((selector) => [
      selector.key as string,
      part(input, typeof selector.in === "string" ? selector.in : "body")[selector.key as string],
    ]));
    const fits = (key: string, wanted: unknown) => wanted === false
      ? chosen.get(key) === undefined || chosen.get(key) === null
      : chosen.get(key) === wanted;

    for (const variant of variants) {
      const when = record(variant.when);
      if (!when || !Object.keys(when).length) continue;
      if (!Object.entries(when).every(([key, wanted]) => fits(key, wanted))) continue;
      const inner = estimate(variant.price, input, maxResults);
      const picked = selectors.map((selector) => {
        const key = selector.key as string;
        const value = chosen.get(key);
        return `${typeof selector.label === "string" ? selector.label : key}: ${value === undefined || value === null ? "default" : String(value)}`;
      }).join(", ");
      return {
        ...inner,
        type: kind,
        basis: `${inner.basis} (${picked})`,
        notes: notes.length ? notes : inner.notes,
      };
    }
    const amounts = variants
      .map((variant) => amountOf(record(variant.price)?.amount))
      .filter((amount): amount is number => amount !== null);
    const labels = selectors.map((selector) => String(selector.label ?? selector.key)).join(", ") || "the input";
    if (amounts.length) {
      const listed = base !== null ? `; listed at ${money(base)}` : "";
      return out(kind, currency, notes, Math.min(...amounts), Math.max(...amounts), false,
        `Depends on ${labels}, which this input does not set${listed}`);
    }
    return out(kind, currency, notes, base, base, false, `Depends on ${labels}`);
  }

  if (kind === "PER_UNIT" && base !== null) {
    const per = typeof published?.per === "number" && Number.isFinite(published.per) && published.per > 0 ? published.per : 1;
    const unit = typeof published?.unit === "string" && published.unit ? published.unit : "unit";
    const rate = per === 1
      ? `${money(base)} per ${unit}`
      : `${money(base)} per ${per.toLocaleString("en-US")} ${unit}s`;
    const units = unitsFromInput(unit, input);
    if (units !== null) {
      const cost = base * units / per;
      return out(kind, currency, notes, cost, cost, false,
        `${rate}, ${units} ${unit}${units === 1 ? "" : "s"}`, { unitPrice: base, units });
    }
    return out(kind, currency, notes, null, null, false, `${rate}, billed on what the run uses`, { unitPrice: base });
  }

  if (kind === "TIERED") {
    const fallback = record(published?.default);
    const body = part(input, "body");
    const parts: string[] = [];
    let low = 0;
    let openEnded = false;
    let fixed = true;
    if (fallback) {
      const first = estimate(fallback, input, maxResults);
      fixed = fixed && first.exact;
      parts.push(first.basis);
      if (first.min === null) openEnded = true;
      else low += first.min;
    } else if (base) {
      parts.push(`${money(base)} per call`);
      low += base;
    }
    let counted = false;
    const tiers = Array.isArray(published?.tiers) ? published.tiers : [];
    for (const tier of tiers) {
      const entry = record(tier);
      if (!entry || !record(entry.price)) continue;
      const when = record(entry.when);
      if (when !== undefined && !Object.entries(when).every(([key, value]) => body[key] === value)) continue;
      const selector = record(entry.selector);
      const label = String(entry.label ?? selector?.label ?? "extra");
      const inner = estimate(entry.price, input, maxResults);
      // A tier chosen by the input is the run's own price, and so is a per-unit tier the input
      // fixes. Tiers read off the result afterwards may or may not be charged.
      const chosen = when !== undefined || record(entry.price)?.type === "PER_UNIT";
      if (chosen && !counted && inner.min !== null && !label.toLowerCase().startsWith("input")) {
        low += inner.min;
        counted = true;
        fixed = fixed && inner.exact;
        parts.push(`${label}: ${inner.basis}`);
      } else {
        openEnded = true;
        parts.push(`${label}: ${inner.basis.split(",")[0]}`);
      }
    }
    const basis = parts.slice(0, 3).join("; ") + (parts.length > 3 ? "; and more" : "");
    if (!parts.length) return out(kind, currency, notes, null, null, false, "This endpoint did not report a price");
    if (openEnded) return out(kind, currency, notes, low > 0 ? low : null, null, false, basis);
    return out(kind, currency, notes, low, low, fixed, basis);
  }

  if (base !== null) {
    return out(kind, currency, notes, base, null, false, `From ${money(base)}; the final price depends on the run`);
  }
  return out(kind, currency, notes, null, null, false, "This endpoint did not report a price");
}

/** Whether a published price is exactly nothing per call, with nothing added on top. */
export function isFreePrice(price: unknown): boolean {
  const published = record(price) as Price | undefined;
  if (published?.type !== "PER_CALL" || amountOf(published.amount) !== 0) return false;
  if (Array.isArray(published.tiers) && published.tiers.length) return false;
  if (Array.isArray(published.variants) && published.variants.length) return false;
  return published.flatFee === undefined || published.flatFee === null || amountOf(published.flatFee) === 0;
}

/** The most a run can cost, or null when the price has no ceiling. */
export function worstCase(value: Pick<PriceEstimate, "max"> | null | undefined): number | null {
  return typeof value?.max === "number" && Number.isFinite(value.max) ? value.max : null;
}

export function sumEstimates(estimates: readonly PriceEstimate[]): PriceTotal {
  const currency = estimates[0]?.currency ?? "USD";
  const mins = estimates.map((item) => item.min);
  const maxes = estimates.map((item) => item.max);
  return {
    min: mins.length && mins.every((value): value is number => typeof value === "number") ? round(mins.reduce((sum, value) => sum + value, 0)) : null,
    max: maxes.length && maxes.every((value): value is number => typeof value === "number") ? round(maxes.reduce((sum, value) => sum + value, 0)) : null,
    exact: estimates.length > 0 && estimates.every((item) => item.exact),
    currency,
  };
}

/** Equal within a millionth of a currency unit. */
export function sameEstimate(a: Pick<PriceEstimate, "min" | "max" | "exact" | "currency">, b: Pick<PriceEstimate, "min" | "max" | "exact" | "currency">) {
  const equal = (left: number | null, right: number | null) => left === right || (left !== null && right !== null && Math.abs(left - right) < 1e-9);
  return equal(a.min, b.min) && equal(a.max, b.max) && a.exact === b.exact && a.currency === b.currency;
}
