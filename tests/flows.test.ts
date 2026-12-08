import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { FlowService } from "../src/server/flows";
import type { Monid } from "../src/server/monid-cli";
import type { FlowDraft } from "../src/shared/flow";
import type { EndpointDetails, QuoteInput, Receipt } from "../src/shared/monid";
import { estimate } from "../src/shared/pricing";

const charge = { value: 0.01, currency: "USD" };
const draft: FlowDraft = {
  title: "Two searches and a follow-up",
  steps: [
    { id: "search", title: "Search", provider: "catalog", endpoint: "/search", input: { queryParams: { query: "Paseo" } }, bindings: [] },
    { id: "news", title: "Find news", provider: "catalog", endpoint: "/news", input: { queryParams: { query: "Paseo" } }, bindings: [] },
    { id: "details", title: "Get details", provider: "catalog", endpoint: "/details", input: { body: { format: "summary" } }, bindings: [
      { fromStep: "search", resultPath: ["results", 0, "url"], toPart: "body", toField: "url", valueType: "string" },
    ] },
  ],
};
const source = { results: [{ url: "https://paseo.sh/docs" }] };

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "monid-flow-test-"));
  const calls: QuoteInput[] = [];
  const config = { now: 100, workspace: "workspace-1", price: 0.01 };
  const monid: Monid = {
    async discover() { return []; },
    async inspect(ref): Promise<EndpointDetails> {
      const price = { type: "PER_CALL", amount: { value: config.price, currency: "USD" } };
      return { ...ref, estimate: estimate(price), price, description: "Test endpoint", providerName: "Catalog", priceType: "PER_CALL", inputSchema: null };
    },
    async workspace() { return { id: config.workspace, name: "Test wallet" }; },
    async start(input) {
      calls.push(input);
      return { runId: `run-${input.endpoint.slice(1)}`, status: "COMPLETED", charge, result: source };
    },
    async receipt() { return { runId: "run-search", status: "COMPLETED", charge, result: source }; },
  };
  const service = new FlowService(root, monid, { now: () => config.now, pollMs: 1 });
  t.after(async () => { service.close(); await rm(root, { recursive: true, force: true }); });
  return { root, monid, service, calls, config };
}

async function until<T>(read: () => T | Promise<T>, ready: (value: T) => boolean): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const value = await read();
    if (ready(value)) return value;
    await delay(5);
  }
  throw new Error("Expected Flow transition did not occur.");
}

test("one approval runs independent steps concurrently and wires the settled result", async (t) => {
  const { service, monid, calls, root } = await setup(t);
  let released = false;
  t.after(() => { released = true; });
  const execute = monid.start;
  monid.start = async (input) => {
    const receipt = await execute(input);
    if (input.endpoint === "/search") {
      await until(() => released, Boolean);
      return { ...receipt, status: "RUNNING", result: undefined };
    }
    return receipt;
  };
  const board = await service.create("Search the docs and related news", draft);
  assert.equal(board.estimate.max, 0.03);
  assert.equal(calls.length, 0);
  const approvals = await Promise.allSettled([service.approve(board.id), service.approve(board.id)]);
  assert.equal(approvals.filter(({ status }) => status === "fulfilled").length, 1);
  assert.match(String(approvals.find((item) => item.status === "rejected")?.reason), /already been approved/);
  await until(() => calls.length, (count) => count === 2);
  assert.deepEqual(calls.map(({ endpoint }) => endpoint).sort(), ["/news", "/search"]);
  released = true;
  const finished = await until(() => service.read(board.id), (view) => view.state === "completed");
  assert.deepEqual(calls[2]?.input, { body: { format: "summary", url: "https://paseo.sh/docs" } });
  assert.equal(finished.steps[0]?.receipt?.hasResult, true);
  assert.equal(Object.hasOwn(finished.steps[0]!.receipt!, "result"), false);
  const reopened = new FlowService(root, monid);
  assert.equal((await reopened.list())[0]?.state, "completed");
  assert.deepEqual((await reopened.result(board.id, "search")).result, source);
  await assert.rejects(reopened.approve(board.id), /already been approved/);
  assert.equal(calls.length, 3);
});

test("graph and quote validation prevent work with invalid dependencies, prices, workspace, or expiry", async (t) => {
  const { service, config, calls } = await setup(t);
  const bad = structuredClone(draft);
  bad.steps[0]!.bindings = [{ ...bad.steps[2]!.bindings[0]!, fromStep: "details" }];
  await assert.rejects(service.create("Bad dependency", bad), /earlier step/);
  bad.steps = structuredClone(draft.steps);
  bad.steps[2]!.input.body!.url = "https://paseo.sh";
  await assert.rejects(service.create("Overlapping input", bad), /more than once/);

  const board = await service.create("A valid plan", draft);
  config.price = 0.02;
  await assert.rejects(service.approve(board.id), /price .*changed/i);
  config.price = 0.01;
  config.workspace = "different";
  await assert.rejects(service.approve(board.id), /workspace changed/);
  config.workspace = "workspace-1";
  config.now = board.expiresAt;
  await assert.rejects(service.approve(board.id), /expired/);
  assert.equal((await service.read(board.id)).state, "expired");
  assert.deepEqual(calls, []);
});

test("cannot submit dependent steps with malformed output or a failed upstream run", async (t) => {
  const { service, monid, calls } = await setup(t);
  const execute = monid.start;
  for (const failed of [false, true]) {
    calls.length = 0;
    monid.start = async (input): Promise<Receipt> => {
      const receipt = await execute(input);
      if (input.endpoint !== "/search") return receipt;
      return failed ? { ...receipt, httpStatus: 500, result: undefined } : { ...receipt, result: { results: [{ url: 42 }] } };
    };
    const board = await service.create("Handle an unusable upstream response", draft);
    await service.approve(board.id);
    const finished = await until(() => service.read(board.id), (view) => view.state === "failed");
    assert.deepEqual(calls.map(({ endpoint }) => endpoint).sort(), ["/news", "/search"]);
    assert.equal(finished.steps[2]?.state, failed ? "skipped" : "failed");
    assert.match(finished.steps[2]?.error ?? "", failed ? /upstream step/ : /did not return a string/);
  }
});

test("a price change while waiting skips that submission; an ambiguous run is never repeated", async (t) => {
  const { service, monid, calls, root, config } = await setup(t);
  const execute = monid.start;
  const inspect = monid.inspect;
  let changeDetails = false;
  monid.inspect = async (ref) => {
    const detail = await inspect(ref);
    if (ref.endpoint === "/details" && changeDetails) {
      return { ...detail, price: { type: "PER_CALL", amount: { value: config.price * 2, currency: "USD" } } };
    }
    return detail;
  };
  monid.start = async (input) => {
    const receipt = await execute(input);
    if (input.endpoint === "/news") throw new Error("Connection lost");
    if (input.endpoint === "/search") changeDetails = true;
    return receipt;
  };
  const board = await service.create("Handle a price change", draft);
  await service.approve(board.id);
  const finished = await until(() => service.read(board.id), (view) => view.state === "failed");
  assert.match(finished.steps[2]?.error ?? "", /price .*changed/i);
  assert.match(finished.steps[1]?.error ?? "", /Connection lost/);
  await assert.rejects(new FlowService(root, monid).approve(board.id), /already been approved/);
  assert.deepEqual(calls.map(({ endpoint }) => endpoint).sort(), ["/news", "/search"]);
});
