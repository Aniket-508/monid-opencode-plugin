import assert from "node:assert/strict";
import test from "node:test";
import { buildFormToolInput, parseRawToolInput, rawToolInputToFields, toolInputModel } from "../src/shared/tool-input";

const searchSchema = {
  queryParams: {
    type: "object",
    properties: {
      query: { type: "string", minLength: 1 },
      include_domains: { type: "string" },
    },
    required: ["query"],
    additionalProperties: false,
  },
};

test("guided TinyFish inputs place the required query and optional domains in query params", () => {
  const model = toolInputModel(searchSchema);
  assert.ok(model);
  const missing = buildFormToolInput(model, { queryParams: new Map([["include_domains", "paseo.sh"]]) });
  assert.ok(!missing.ok);
  assert.match(missing.error, /queryParams\.query/);
  const empty = buildFormToolInput(model, { queryParams: new Map([["query", ""]]) });
  assert.ok(!empty.ok);
  assert.match(empty.error, /queryParams\.query/);

  assert.deepEqual(buildFormToolInput(model, { queryParams: new Map([["query", "Paseo docs"]]) }), {
    ok: true, value: { queryParams: { query: "Paseo docs" } },
  });
  assert.deepEqual(buildFormToolInput(model, {
    queryParams: new Map([["query", "  Paseo docs  "], ["include_domains", "paseo.sh"]]),
  }), {
    ok: true, value: { queryParams: { query: "  Paseo docs  ", include_domains: "paseo.sh" } },
  });
});

test("form values retain number, boolean and enum types without injecting defaults", () => {
  const model = toolInputModel({
    bodyType: "application/json",
    body: {
      type: "object",
      properties: {
        enabled: { type: "boolean", default: true },
        score: { type: "number", minimum: 0, maximum: 10 },
        mode: { type: "integer", enum: [1, 2], default: 1 },
      },
    },
    queryParams: {
      type: "object",
      properties: { limit: { type: "integer", minimum: 1, default: 10 } },
    },
    pathParams: {
      type: "object",
      required: ["slug"],
      properties: { slug: { type: "string" } },
    },
  });
  assert.ok(model);
  const pathParams = new Map([["slug", "003"]]);
  assert.deepEqual(buildFormToolInput(model, { pathParams }), { ok: true, value: { pathParams: { slug: "003" } } });
  assert.deepEqual(buildFormToolInput(model, {
    body: new Map<string, boolean | number | string>([["enabled", false], ["score", "0.25"], ["mode", 2]]),
    queryParams: new Map([["limit", "3"]]),
    pathParams,
  }), {
    ok: true, value: { body: { enabled: false, score: 0.25, mode: 2 }, queryParams: { limit: 3 }, pathParams: { slug: "003" } },
  });

  for (const text of ["2.5", "0x10", "0", "9007199254740993"]) {
    const bad = buildFormToolInput(model, { queryParams: new Map([["limit", text]]), pathParams });
    assert.ok(!bad.ok);
    assert.match(bad.error, /queryParams\.limit/);
  }
  const partialNumber = buildFormToolInput(model, { body: new Map([["score", "-"]]) }, "convert");
  assert.ok(!partialNumber.ok);
  assert.match(partialNumber.error, /body\.score/);
});

test("unlocated and unsupported schemas use raw input rather than guessed fields", () => {
  assert.equal(toolInputModel(searchSchema.queryParams), null);
  for (const definition of [{ description: "Enter a query" }, { type: "object" }, { type: "string", pattern: "^paseo" }]) {
    assert.equal(toolInputModel({ ...searchSchema, body: { type: "object", properties: { value: definition } } }), null);
  }
  assert.equal(toolInputModel({ ...searchSchema, bodyType: "multipart/form-data" }), null);
});

test("mode conversion leaves incomplete, invalid and unrepresentable input visible", () => {
  const model = toolInputModel(searchSchema);
  assert.ok(model);
  assert.deepEqual(buildFormToolInput(model, { queryParams: new Map([["include_domains", "paseo.sh"]]) }, "convert"), {
    ok: true, value: { queryParams: { include_domains: "paseo.sh" } },
  });

  const editable = { queryParams: { query: "Paseo docs", include_domains: "" } };
  const form = rawToolInputToFields(model, JSON.stringify(editable));
  assert.ok(form.ok);
  assert.deepEqual(buildFormToolInput(model, form.value), { ok: true, value: editable });

  for (const [text, problem] of [
    ['{"queryParams":', /valid JSON/],
    ['{"queryParams":{"query":"Paseo docs","cursor":0}}', /queryParams\.cursor/],
    ['{"queryParams":{"query":7}}', /queryParams\.query/],
    ['{"body":{}}', /body/],
  ] as const) {
    const invalid = rawToolInputToFields(model, text);
    assert.ok(!invalid.ok);
    assert.match(invalid.error, problem);
  }
});

test("raw input preserves arbitrary JSON in allowed groups and enforces the quote envelope", () => {
  const input = { queryParams: { query: "Paseo docs", cursor: 0 }, body: { complex: [false, { type: "note" }, null] }, pathParams: {} };
  assert.deepEqual(parseRawToolInput(JSON.stringify(input)), { ok: true, value: input });
  for (const [text, problem] of [
    ['{"headers":{"key":"value"}}', /headers/],
    ['{"body":{"__proto__":{}}}', /__proto__/],
    [JSON.stringify({ body: { text: "a".repeat(12_000) } }), /12,000/],
  ] as const) {
    const invalid = parseRawToolInput(text);
    assert.ok(!invalid.ok);
    assert.match(invalid.error, problem);
  }
});
