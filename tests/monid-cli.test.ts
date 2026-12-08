import assert from "node:assert/strict";
import { chmod, copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { MonidCli } from "../src/server/monid-cli";
import { QuoteService } from "../src/server/quotes";

const skip = process.platform === "win32" && "The CLI fixture uses a POSIX shebang.";
const freePrice = { type: "PER_CALL", amount: { value: 0, currency: "USD" } };
const paidPrice = { type: "PER_CALL", amount: { value: 0.01, currency: "USD" } };

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "monid-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = join(root, "monid.mjs");
  await copyFile(new URL("./fixtures/monid-cli.mjs", import.meta.url), executable);
  await chmod(executable, 0o700);
  return { root, executable, monid: new MonidCli(executable, { root }) };
}

test("catalog to receipt through the CLI preserves the approved JSON without executing before approval", { skip }, async (t) => {
  const { root, monid } = await setup(t);

  const service = new QuoteService(join(root, "quotes"), monid);
  const [tool, other] = await monid.discover("echo");
  assert.equal(tool.endpoint, "/echo");
  assert.equal(tool.health, "stable");
  assert.equal(tool.typicalRunMs, 840);
  assert.equal(tool.offerLabel, "Intro price");
  assert.equal(other.health, undefined);
  const message = 'OpenCode: "quoted" text; $(literal)';
  const quote = await service.create({ provider: tool.provider, endpoint: tool.endpoint, input: { body: { message } } });
  assert.equal(quote.estimate.max, 0.01);
  assert.equal(quote.estimate.currency, "USD");
  const invocationLog = join(root, "runs.jsonl");
  await assert.rejects(stat(invocationLog), { code: "ENOENT" });

  assert.equal((await service.approve(quote.id)).state, "running");
  const view = await service.read(quote.id);
  assert.equal(view.state, "finished");
  assert.deepEqual(view.receipt.charge, { value: 0.01, currency: "USD" });
  assert.deepEqual(view.receipt.result, { echoed: message });
  assert.equal(await readFile(invocationLog, "utf8"), `${JSON.stringify({ message })}\n`);
});

test("approval and free runs refuse the live price even when inspect cached a free price", { skip }, async (t) => {
  const { root, monid } = await setup(t);
  const service = new QuoteService(join(root, "quotes"), monid);
  const [tool] = await monid.discover("echo");
  const ref = { provider: tool.provider, endpoint: tool.endpoint };
  const input = { body: { message: "must not run" } };
  const file = join(root, "price.json");
  await writeFile(file, JSON.stringify(freePrice));
  const quote = await service.create({ ...ref, input });
  assert.equal(quote.estimate.max, 0);
  await writeFile(file, JSON.stringify(paidPrice));
  await assert.rejects(service.approve(quote.id), /price changed/);
  await assert.rejects(monid.runFree(ref, input), /not free/);
  await assert.rejects(stat(join(root, "runs.jsonl")), { code: "ENOENT" });
});

test("a delayed charge on a free run is persisted and blocks future free calls across restarts", { skip }, async (t) => {
  const { root, executable, monid } = await setup(t);
  await writeFile(join(root, "price.json"), JSON.stringify(freePrice));
  const [tool] = await monid.discover("echo");
  const ref = { provider: tool.provider, endpoint: tool.endpoint };
  const input = { body: { message: "unexpected charge" } };
  const started = await monid.runFree(ref, input);
  assert.equal(started.status, "RUNNING");
  const reloaded = new MonidCli(executable, { root });
  const final = await reloaded.receipt(started.runId);
  assert.deepEqual(final.charge, paidPrice.amount);
  await assert.rejects(monid.runFree(ref, input), /paused/);
  assert.equal((await monid.freePaused())?.runId, started.runId);
  await monid.freeResume();
  assert.equal(await reloaded.freePaused(), null);
});
