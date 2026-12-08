#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
const runs = new URL("./runs.jsonl", import.meta.url);
const price = { type: "PER_CALL", amount: { value: 0.01, currency: "USD" } };
const advertised = new URL("./price.json", import.meta.url);
const published = JSON.parse(readFileSync(advertised, { encoding: "utf8", flag: "a+" }) || "null") ?? price;
const tool = {
  provider: "test-catalog", providerName: "Test Catalog", endpoint: "/echo",
  description: "Echo a message in the isolated Monid test catalog.", price: published,
  label: "Intro price", metrics: { status: "stable", runTimeMs: { p50: 840 } },
};
const run = { runId: "fixture-run-1", provider: tool.provider, endpoint: tool.endpoint, status: "RUNNING" };
const emit = (data) => console.log(JSON.stringify(data));

switch (args[0]) {
  case "--version": console.log("\x1b[1mmonid\x1b[22m \x1b[94m0.2.0\x1b[39m"); break;
  case "whoami": emit({ workspace: { workspaceId: "fixture-workspace", name: "Isolated test wallet" } }); break;
  case "discover": emit({ results: args.includes("--query=echo") ? [tool, { ...tool, endpoint: "/other", metrics: { status: "unknown" } }] : [] }); break;
  case "inspect": emit({ ...tool, input: { body: { type: "object", required: ["message"], properties: { message: { type: "string" } } } } }); break;
  case "run":
    appendFileSync(runs, `${JSON.stringify(JSON.parse(args[args.indexOf("--input") + 1]))}\n`);
    emit(run);
    break;
  case "runs": {
    const input = JSON.parse(readFileSync(runs, "utf8").trimEnd().split("\n").at(-1));
    emit({ ...run, status: "COMPLETED", cost: price.amount, providerResponse: { httpStatus: 200, data: { echoed: input.message } } });
    // The CLI can exit nonzero while emitting a structured run body.
    process.exitCode = 1;
    break;
  }
  default: process.exitCode = 1;
}
