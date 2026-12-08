import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { EndpointDetails, QuoteInput, Receipt } from "../src/shared/monid";
import type { Monid } from "../src/server/monid-cli";
import { QuoteService } from "../src/server/quotes";
import { estimate as priceOf } from "../src/shared/pricing";

const input = { provider: "echo", endpoint: "/say", input: { body: { text: "Approved input" } } };
const estimate = { value: 0.01, currency: "USD" };
const finished: Receipt = { runId: "run-1", status: "COMPLETED", charge: estimate, result: { text: "Approved input" } };

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "monid-quote-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const submitted: QuoteInput[] = [];
  const price: EndpointDetails = {
    provider: input.provider, endpoint: input.endpoint, providerName: "Echo", description: "Echo text",
    priceType: "PER_CALL", estimate: priceOf({ type: "PER_CALL", amount: estimate }), price: { type: "PER_CALL", amount: estimate }, inputSchema: null,
  };
  const workspace = { id: "wallet-1", name: "Test wallet" };
  const monid: Monid = {
    async discover() { return [price]; },
    async inspect() { return price; },
    async workspace() { return workspace; },
    async start({ provider, endpoint, input }) {
      submitted.push({ provider, endpoint, input });
      return { runId: finished.runId, status: "RUNNING", charge: null };
    },
    async receipt() { return finished; },
  };
  const clock = { now: 0 };
  const open = () => new QuoteService(root, monid, () => clock.now);
  return { open, monid, price, workspace, clock, submitted };
}

test("quote is free; racing approvals across services dispatch the stored input only once", async (t) => {
  const { open, submitted } = await setup(t);
  const service = open();
  const quote = await service.create(input);
  assert.equal((await service.read(quote.id)).state, "pending");
  assert.deepEqual(submitted, []);

  const outcomes = await Promise.allSettled([service.approve(quote.id), open().approve(quote.id)]);
  assert.deepEqual(submitted, [input]);
  const approval = outcomes.find((r) => r.status === "fulfilled");
  const replay = outcomes.find((r) => r.status === "rejected");
  assert.equal(approval?.value.state, "running");
  assert.match(String(replay?.reason), /already been used/);
  const completed = await open().read(quote.id);
  assert.equal(completed.state, "finished");
  assert.deepEqual(completed.receipt, finished);
  await assert.rejects(open().approve(quote.id), /already been used/);
});

test("expiry during preflight prevents paid submission", async (t) => {
  const { open, clock, monid, price, submitted } = await setup(t);
  const service = open();
  const quote = await service.create(input);
  monid.inspect = async () => { clock.now = quote.expiresAt; return price; };
  await assert.rejects(service.approve(quote.id), /expired/);
  assert.equal((await service.read(quote.id)).state, "expired");
  assert.deepEqual(submitted, []);
});

test("new prices, unsupported pricing, and changed workspaces require a new quote", async (t) => {
  const { open, price, workspace, submitted } = await setup(t);
  const service = open();
  const quote = await service.create(input);
  price.price = { type: "PER_CALL", amount: { ...estimate, value: 0.02 } };
  await assert.rejects(service.approve(quote.id), /price changed/);
  price.priceType = "PER_RESULT";
  price.price = { type: "PER_RESULT", amount: estimate };
  await assert.rejects(service.create(input), /Cannot quote PER_RESULT/);
  price.price = { type: "PER_CALL", amount: estimate };
  workspace.id = "wallet-2";
  await assert.rejects(service.approve(quote.id), /workspace changed/);
  assert.deepEqual(submitted, []);
});

test("an ambiguous submission stays consumed after a restart", async (t) => {
  const { open, monid, submitted } = await setup(t);
  const service = open();
  const quote = await service.create(input);
  const start = monid.start;
  monid.start = async (approved) => { await start(approved); throw new Error("Connection dropped"); };
  await assert.rejects(service.approve(quote.id), /Connection dropped/);
  assert.equal((await open().read(quote.id)).state, "uncertain");
  await assert.rejects(open().approve(quote.id), /already been used/);
  assert.equal(submitted.length, 1);
});

test("a shared allowance cannot be over-reserved or replenished by editing the cap", async (t) => {
  const { open, submitted, monid } = await setup(t);
  const first = open();
  const second = open();
  const sessionId = "same-session";
  const [a, b] = await Promise.all([first.create({ ...input, sessionId }), second.create({ ...input, sessionId })]);
  await first.setAllowance(a.id, 0.01);
  const verdicts = await Promise.allSettled([first.approveWithAllowance(a.id), second.approveWithAllowance(b.id)]);
  const used = verdicts[0]!.status === "fulfilled" ? a.id : b.id;
  const remaining = used === a.id ? b.id : a.id;
  assert.equal(submitted.length, 1);
  assert.match(String(verdicts.find((item) => item.status === "rejected")?.reason), /does not cover/);
  assert.equal((await second.setAllowance(remaining, 0.01)).allowance?.remaining, 0);
  await assert.rejects(second.approveWithAllowance(remaining), /does not cover/);
  await assert.rejects(second.approveWithAllowance(used), /already been used/);

  monid.receipt = async () => ({ ...finished, charge: { currency: "USD", value: 0 } });
  await Promise.all([first.read(used), second.read(used)]);
  assert.deepEqual(await open().allowanceFor(sessionId), {
    limit: 0.01, spent: 0, remaining: 0.01, runs: 1, setAt: 0,
  });
  await second.approveWithAllowance(remaining);
  assert.equal(submitted.length, 2);
});

test("allowances expire for an already-open service and cannot carry across workspaces", async (t) => {
  const { open, workspace, clock, submitted } = await setup(t);
  const service = open();
  const sessionId = "same-session";
  const original = await service.create({ ...input, sessionId });
  await service.setAllowance(original.id, 0.01);
  assert.equal((await service.allowanceFor(sessionId))?.remaining, 0.01);

  workspace.id = "wallet-2";
  const other = await service.create({ ...input, sessionId });
  assert.equal(await service.allowanceFor(sessionId), null);
  assert.equal((await service.read(original.id)).allowance, null);
  await assert.rejects(service.setAllowance(original.id, 0.05), /workspace changed/);
  await assert.rejects(service.approveWithAllowance(other.id), /does not cover/);

  workspace.id = "wallet-1";
  clock.now = 24 * 3600_000;
  assert.equal(await service.allowanceFor(sessionId), null);
  const current = await service.create({ ...input, sessionId });
  await assert.rejects(service.approveWithAllowance(current.id), /does not cover/);
  assert.equal(submitted.length, 0);
});

test("automatic free approval only dispatches through the verified free path", async (t) => {
  const { open, monid, price, submitted } = await setup(t);
  const service = open();
  const zero = { ...estimate, value: 0 };
  price.price = { type: "PER_CALL", amount: zero, flatFee: estimate };
  const paid = await service.create(input);
  let verifiedRuns = 0;
  monid.runFree = async () => { verifiedRuns++; return { ...finished, charge: zero }; };
  await assert.rejects(service.approveFree(paid.id), /verified \$0 per-call/);
  price.price = { type: "PER_CALL", amount: zero };
  const free = await service.create(input);
  assert.equal((await service.approveFree(free.id)).state, "finished");
  await assert.rejects(open().approveFree(free.id), /already been used/);
  assert.equal(verifiedRuns, 1);
  assert.deepEqual(submitted, []);
});
