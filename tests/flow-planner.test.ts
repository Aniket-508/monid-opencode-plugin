import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { FlowPlanner } from "../src/server/flow-planner";
import { FlowService } from "../src/server/flows";
import type { Monid } from "../src/server/monid-cli";
import type { EndpointDetails } from "../src/shared/monid";
import { zeroEstimate } from "../src/shared/pricing";

const model = "openai-codex/gpt-test";
const detail: EndpointDetails = {
  provider: "catalog", endpoint: "/free/search", providerName: "Search", description: "Find public pages.",
  priceType: "PER_CALL", estimate: zeroEstimate, inputSchema: null,
  price: { type: "PER_CALL", amount: { value: 0, currency: "USD" } },
};
const steps = ["one", "two"].map((id) => ({
  id, title: `Search ${id}`, provider: detail.provider, endpoint: detail.endpoint,
  input: { queryParams: { query: id } }, bindings: [],
}));

async function setup(t: TestContext, answers: string[], selectable = true, provider = "omp") {
  const root = await mkdtemp(join(tmpdir(), "monid-plan-test-"));
  const queries: string[] = [];
  const completions: string[] = [];
  const providersUsed: string[] = [];
  let submissions = 0;
  const monid: Monid = {
    async discover(query) { queries.push(query); return [detail]; },
    async inspect() { return detail; },
    async workspace() { return { id: "wallet", name: "Sample" }; },
    async start() { submissions++; throw new Error("Planning must not start a run."); },
    async receipt() { throw new Error("Planning must not fetch a receipt."); },
  };
  const flows = new FlowService(root, monid);
  const planner = new FlowPlanner(monid, flows, async (used, _cwd, selected, prompt) => {
    assert.equal(selected, model);
    providersUsed.push(used);
    completions.push(prompt);
    const reply = answers.shift();
    assert.ok(reply, "Unexpected request to the model.");
    return reply;
  }, {
    async available(id) { return id === "omp" || id === "claude"; },
    async models(id) {
      assert.equal(id, provider);
      return [
        ...(selectable ? [{ id: model, label: "Test model" }] : []),
        { id: "--dangerously-skip-permissions", label: "Invalid model" },
      ];
    },
  });
  t.after(async () => { planner.close(); await rm(root, { recursive: true, force: true }); });

  async function plan() {
    const { id } = planner.start("Find two public pages", provider, model);
    for (let i = 0; i < 100; i++) {
      const view = planner.read(id);
      if (view.state !== "planning") return view;
      await delay(5);
    }
    assert.fail("Planner did not settle.");
  }

  return { flows, planner, plan, queries, completions, providersUsed, get submissions() { return submissions; } };
}

test("restricted planning turns inspected catalog data into an unapproved zero-cost Flow", async (t) => {
  const ctx = await setup(t, ['["free web search","free web search"]', JSON.stringify({ title: "Search twice", steps })]);
  const result = await ctx.plan();
  assert.equal(result.state, "ready");
  const board = await ctx.flows.read(result.flowId);
  assert.equal(board.state, "review");
  assert.equal(board.estimate.max, 0);
  assert.deepEqual(ctx.queries, ["free web search"]);
  assert.match(ctx.completions[1]!, /Find public pages/);
  assert.equal(ctx.submissions, 0);
});

test("a model that wraps its JSON in prose still plans", async (t) => {
  const ctx = await setup(t, [
    'Here are the searches:\n["web search"]\nThese cover [both] steps.',
    `Sure, here is the plan.\n${JSON.stringify({ title: "Search twice", steps })}\nLet me know {if} you need changes.`,
  ], true, "claude");
  const result = await ctx.plan();
  assert.equal(result.state, "ready");
  assert.deepEqual(ctx.queries, ["web search"]);
});

test("model output cannot plan an uninspected endpoint or submit anything", async (t) => {
  const draft = { title: "Search twice", steps: [steps[0], { ...steps[1], endpoint: "/unexpected" }] };
  const ctx = await setup(t, ['["search"]', JSON.stringify(draft)]);
  assert.deepEqual(await ctx.plan(), { state: "failed", error: "The planner proposed a tool outside the inspected catalog. No calls were submitted." });
  assert.deepEqual(await ctx.flows.list(), []);
  assert.equal(ctx.submissions, 0);
});

test("only available agents with enforced tool restriction are offered, and deselected models do not launch", async (t) => {
  const ctx = await setup(t, [], false);
  assert.deepEqual(await ctx.planner.providers(), [{ id: "omp", label: "Oh My Pi" }, { id: "claude", label: "Claude" }]);
  assert.deepEqual(await ctx.planner.models("omp"), []);
  assert.throws(() => ctx.planner.start("Make a plan", "codex", model), /tools turned off/);
  assert.throws(() => ctx.planner.start("Make a plan", "omp", "--dangerously-skip-permissions"), /Invalid planning model ID/);
  const result = await ctx.plan();
  assert.equal(result.state, "failed");
  assert.match(result.error, /no longer selectable/);
  assert.deepEqual(ctx.completions, []);
  assert.deepEqual(ctx.queries, []);
});

test("planning runs through the agent the user chose", async (t) => {
  const ctx = await setup(t, ['["search"]', JSON.stringify({ title: "Search twice", steps })], true, "claude");
  assert.equal((await ctx.plan()).state, "ready");
  assert.deepEqual(ctx.providersUsed, ["claude", "claude"]);
});
