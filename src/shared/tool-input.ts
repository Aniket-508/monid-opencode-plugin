import { runInput, type RunInput } from "./monid";

const locations = ["body", "queryParams", "pathParams"] as const;
const annotations = ["title", "description", "default", "examples", "$comment"];
type Location = typeof locations[number];
type Scalar = string | number | boolean | null;

type Field = {
  name: string;
  title?: string;
  description?: string;
  required: boolean;
};
export type ToolInputField = Field & (
  | { kind: "text"; min?: number; max?: number }
  | { kind: "number"; integer: boolean; min?: number; max?: number }
  | { kind: "choice"; options: readonly Scalar[] }
);
export type ToolInputModel = readonly { location: Location; fields: readonly ToolInputField[] }[];
export type ToolFieldDrafts = Partial<Record<Location, ReadonlyMap<string, Scalar>>>;

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOnly(schema: Record<string, unknown>, keys: readonly string[]) {
  return Object.keys(schema).every((key) => keys.includes(key) || annotations.includes(key));
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function matchesScalarType(value: unknown, type: unknown): value is Scalar {
  switch (type) {
    case "string": return typeof value === "string";
    case "integer": return typeof value === "number" && Number.isSafeInteger(value);
    case "number": return isNumber(value);
    case "boolean": return typeof value === "boolean";
    case "null": return value === null;
    case undefined: return value === null || typeof value === "string" || typeof value === "boolean" || isNumber(value);
    default: return false;
  }
}

function fieldFor(name: string, schema: unknown, required: boolean): ToolInputField | null {
  if (name === "__proto__" || !isObject(schema)) return null;
  const field = {
    name,
    required,
    title: typeof schema.title === "string" ? schema.title : undefined,
    description: typeof schema.description === "string" ? schema.description : undefined,
  };
  const { type } = schema;
  if (Array.isArray(schema.enum)) {
    const options: unknown[] = schema.enum;
    if (!hasOnly(schema, ["type", "enum"]) || options.length === 0 ||
        !options.every((value): value is Scalar => matchesScalarType(value, type))) return null;
    return { ...field, kind: "choice", options };
  }
  if (type === "boolean" && hasOnly(schema, ["type"])) {
    return { ...field, kind: "choice", options: [true, false] };
  }
  if (type === "string" && hasOnly(schema, ["type", "minLength", "maxLength"])) {
    const { minLength: min, maxLength: max } = schema;
    const validLength = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
    if ((min !== undefined && !validLength(min)) || (max !== undefined && !validLength(max)) ||
        (min !== undefined && max !== undefined && min > max)) return null;
    return { ...field, kind: "text", min, max };
  }
  if ((type === "number" || type === "integer") && hasOnly(schema, ["type", "minimum", "maximum"])) {
    const { minimum: min, maximum: max } = schema;
    if ((min !== undefined && !isNumber(min)) || (max !== undefined && !isNumber(max)) ||
        (min !== undefined && max !== undefined && min > max)) return null;
    return { ...field, kind: "number", integer: type === "integer", min, max };
  }
  return null;
}

/** Only render fields when the schema's location and validation rules are understood. */
export function toolInputModel(schema: unknown): ToolInputModel | null {
  if (!isObject(schema) || !hasOnly(schema, [...locations, "bodyType"])) return null;
  if (schema.bodyType !== undefined && schema.bodyType !== "json" && schema.bodyType !== "application/json") return null;
  const groups: { location: Location; fields: ToolInputField[] }[] = [];
  for (const location of locations) {
    const group = schema[location];
    if (group === undefined) continue;
    if (!isObject(group) || group.type !== "object" ||
        !hasOnly(group, ["type", "properties", "required", "additionalProperties"]) ||
        (group.additionalProperties !== undefined && typeof group.additionalProperties !== "boolean")) return null;
    const { properties = {}, required = [] } = group;
    if (!isObject(properties) || !Array.isArray(required) ||
        required.some((name) => typeof name !== "string" || !Object.hasOwn(properties, name))) return null;
    const fields: ToolInputField[] = [];
    for (const [name, definition] of Object.entries(properties)) {
      const field = fieldFor(name, definition, required.includes(name));
      if (!field) return null;
      fields.push(field);
    }
    groups.push({ location, fields });
  }
  return groups.some(({ fields }) => fields.length > 0) ? groups : null;
}

function validateInput(value: unknown): Result<RunInput> {
  const parsed = runInput.safeParse(value);
  if (parsed.success) return { ok: true, value: parsed.data };
  return {
    ok: false,
    error: parsed.error.issues.map(({ path, message }) => `${path.length ? `${path.join(".")}: ` : ""}${message}`).join("\n"),
  };
}

export function parseRawToolInput(text: string): Result<RunInput> {
  let input: unknown;
  let reservedKey = false;
  try {
    input = JSON.parse(text, (key, value: unknown) => {
      // The RPC validator strips this reserved key; reject it instead of quoting a changed input.
      if (key === "__proto__") reservedKey = true;
      return value;
    });
  } catch {
    return { ok: false, error: "Run input must be valid JSON." };
  }
  if (reservedKey) return { ok: false, error: 'Run input cannot contain "__proto__" keys.' };
  return validateInput(input);
}

const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

function fieldError(location: Location, field: ToolInputField, message: string): Result<never> {
  return { ok: false, error: `${location}.${field.name}: ${message}` };
}

/** In conversion mode, preserve representable drafts even if provider-required fields are incomplete. */
export function buildFormToolInput(
  model: ToolInputModel, draft: ToolFieldDrafts, mode: "quote" | "convert" = "quote",
): Result<RunInput> {
  const input: RunInput = {};
  for (const { location, fields } of model) {
    const values = draft[location];
    const group: Record<string, Scalar> = {};
    for (const field of fields) {
      const value = values?.get(field.name);
      if (value === undefined) {
        if (mode === "quote" && field.required) return fieldError(location, field, "Enter a value.");
        continue;
      }
      if (field.kind === "choice") {
        if (!field.options.includes(value)) return fieldError(location, field, "Choose one of the listed values.");
        group[field.name] = value;
      } else if (field.kind === "text") {
        if (typeof value !== "string") return fieldError(location, field, "Enter text.");
        if (mode === "quote" && (field.min !== undefined || field.max !== undefined)) {
          let length = 0;
          for (const _ of value) length++;
          if (field.min !== undefined && length < field.min) return fieldError(location, field, `Enter at least ${field.min} characters.`);
          if (field.max !== undefined && length > field.max) return fieldError(location, field, `Enter no more than ${field.max} characters.`);
        }
        group[field.name] = value;
      } else {
        const text = typeof value === "string" ? value.trim() : "";
        const number = decimal.test(text) ? Number(text) : NaN;
        if (!isNumber(number) || (field.integer && !Number.isSafeInteger(number))) {
          return fieldError(location, field, field.integer ? "Enter a whole number within the safe integer range." : "Enter a number.");
        }
        if (mode === "quote") {
          if (field.min !== undefined && number < field.min) return fieldError(location, field, `Enter ${field.min} or more.`);
          if (field.max !== undefined && number > field.max) return fieldError(location, field, `Enter ${field.max} or less.`);
        }
        group[field.name] = number;
      }
    }
    if (values !== undefined) input[location] = group;
  }
  return mode === "quote" ? validateInput(input) : { ok: true, value: input };
}

/** Refuse conversion rather than dropping JSON that a guided form cannot represent. */
export function rawToolInputToFields(model: ToolInputModel, text: string): Result<ToolFieldDrafts> {
  const input = parseRawToolInput(text);
  if (!input.ok) return input;
  const draft: ToolFieldDrafts = {};
  for (const location of locations) {
    const values = input.value[location];
    if (values === undefined) continue;
    const group = model.find((group) => group.location === location);
    if (!group) return { ok: false, error: `${location} isn't part of the form.` };
    const entries = new Map<string, Scalar>();
    for (const [name, value] of Object.entries(values)) {
      const field = group.fields.find((field) => field.name === name);
      const path = `${location}.${name}`;
      if (!field) return { ok: false, error: `${path} isn't part of the form.` };
      if (field.kind === "choice") {
        const option = field.options.find((option) => option === value);
        if (option === undefined) return { ok: false, error: `${path} isn't one of the listed values.` };
        entries.set(name, option);
      } else if (field.kind === "text" && typeof value === "string") {
        entries.set(name, value);
      } else if (field.kind === "number" && isNumber(value) && (!field.integer || Number.isSafeInteger(value))) {
        entries.set(name, String(value));
      } else {
        return { ok: false, error: `${path} can't be edited in the form.` };
      }
    }
    draft[location] = entries;
  }
  return { ok: true, value: draft };
}
