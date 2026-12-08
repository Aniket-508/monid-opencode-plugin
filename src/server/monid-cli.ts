import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { promisify, stripVTControlCharacters } from "node:util";
import { z } from "zod";
import {
  endpointRef, endpointSummary, moneySchema, receiptSchema, runInput,
  type EndpointDetails, type EndpointRef, type EndpointSummary, type FreePause, type Money,
  type QuoteInput, type Receipt, type RecentTool, type RunInput, type RunRecord,
} from "../shared/monid";
import { estimate, isFreePrice } from "../shared/pricing";

const exec = promisify(execFile);
const cliVersion = "0.2.0";
const runIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$/;
const priceSchema = z.json();
const metricsSchema = z.object({
  status: z.string().nullish(),
  runTimeMs: z.object({ p50: z.number().nonnegative().nullish(), p95: z.number().nonnegative().nullish() }).nullish(),
}).nullish();
const catalogItem = endpointRef.extend({
  providerName: z.string().nullish(),
  description: z.string().nullish(),
  price: priceSchema.optional(),
  label: z.string().nullish(),
  limits: z.string().nullish(),
  offer: z.object({ label: z.string().nullish(), limits: z.string().nullish() }).nullish(),
  metrics: metricsSchema,
  method: z.string().nullish(),
  docUrl: z.string().nullish(),
});
const inspectResult = catalogItem.extend({ input: z.json().optional(), inputSchema: z.json().optional() });
const identityResult = z.object({ workspace: z.object({ workspaceId: z.string().min(1), name: z.string().min(1) }).optional() });
const cliError = z.object({ error: z.object({ message: z.string() }) });
const runBody = z.object({
  runId: receiptSchema.shape.runId,
  provider: z.string().nullish(),
  providerName: z.string().nullish(),
  endpoint: z.string().nullish(),
  status: z.string(),
  cost: z.unknown().optional(),
  billing: z.object({ reportedCost: z.unknown().optional() }).nullish(),
  resultCount: z.number().int().nonnegative().nullish(),
  createdAt: z.string().nullish(),
  completedAt: z.string().nullish(),
  output: z.json().optional(),
  input: z.json().optional(),
  providerResponse: z.object({ httpStatus: z.number().int(), data: z.json().optional(), error: z.json().optional() }).optional(),
  error: z.union([z.string(), z.object({ message: z.string() })]).optional(),
});
const runsResult = z.object({ items: z.array(runBody) });
const balanceResult = z.object({ balance: z.union([moneySchema, z.number(), z.null()]).optional() });
const storedTimes = z.record(z.string(), z.object({ p50: z.number().nonnegative().nullish(), p95: z.number().nonnegative().nullish() }));
const storedFree = z.object({ paused: z.object({
  at: z.number().finite().nonnegative(),
  runId: z.string().optional(),
  charge: z.number().finite().nonnegative(),
  provider: z.string().optional(),
  endpoint: z.string().optional(),
}).optional() });

type CatalogItem = z.infer<typeof catalogItem>;

export interface Monid {
  discover(query: string): Promise<EndpointSummary[]>;
  inspect(ref: EndpointRef, fresh?: boolean): Promise<EndpointDetails>;
  workspace(): Promise<{ id: string; name: string }>;
  start(input: QuoteInput): Promise<Receipt>;
  receipt(runId: string): Promise<Receipt>;
  balance?(): Promise<Money | null>;
  runs?(limit?: number): Promise<RunRecord[]>;
  runDetail?(runId: string): Promise<{ run: RunRecord; input?: RunInput; output?: z.output<typeof runBody>["output"] }>;
  stopRun?(runId: string): Promise<RunRecord>;
  recentTools?(limit?: number): Promise<RecentTool[]>;
  runFree?(ref: EndpointRef, input: RunInput): Promise<Receipt>;
  freePaused?(): Promise<FreePause | null>;
  freeResume?(): Promise<void>;
}

function cliEnvironment(): NodeJS.ProcessEnv {
  const home = homedir();
  const env: NodeJS.ProcessEnv = { NO_COLOR: "1" };
  for (const key of ["HOME", "LANG", "XDG_CONFIG_HOME", "USERPROFILE", "APPDATA", "SYSTEMROOT", "COMSPEC", "PATHEXT"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const paths = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute);
  paths.push(join(home, ".local", "bin"), join(home, ".volta", "bin"));
  if (process.platform === "darwin") paths.push("/opt/homebrew/bin", "/usr/local/bin");
  if (process.platform === "win32" && env.APPDATA) paths.push(join(env.APPDATA, "npm"));
  env.PATH = [...new Set(paths)].join(delimiter);
  return env;
}

function moneyOf(value: unknown): Money | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return { value, currency: "USD" };
  const parsed = moneySchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function runCharge(value: z.infer<typeof runBody>): Money | null {
  return moneyOf(value.cost) ?? moneyOf(value.billing?.reportedCost) ?? null;
}

function toReceipt(value: z.infer<typeof runBody>): Receipt {
  return {
    runId: value.runId,
    status: receiptSchema.shape.status.parse(value.status),
    charge: runCharge(value),
    httpStatus: value.providerResponse?.httpStatus,
    result: value.output ?? value.providerResponse?.data ?? value.providerResponse?.error,
    error: typeof value.error === "string" ? value.error : value.error?.message,
  };
}

function pendingReceipt(receipt: Receipt) {
  return receipt.status === "READY" || receipt.status === "RUNNING" || receipt.status === "STOPPING";
}

function toRun(value: z.infer<typeof runBody>): RunRecord {
  return {
    runId: value.runId,
    provider: value.provider ?? "unknown",
    providerName: value.providerName ?? undefined,
    endpoint: value.endpoint ?? "",
    status: value.status,
    charge: runCharge(value),
    resultCount: value.resultCount ?? undefined,
    createdAt: value.createdAt ?? undefined,
    completedAt: value.completedAt ?? undefined,
    httpStatus: value.providerResponse?.httpStatus,
  };
}

function summarize({ provider, endpoint, providerName, description, price, metrics, label, offer, method, docUrl }: CatalogItem): EndpointSummary {
  const priceType = (price && typeof price === "object" && "type" in price && typeof price.type === "string") ? price.type : "UNKNOWN";
  return {
    provider,
    endpoint,
    providerName: providerName ?? provider,
    description: description ?? "",
    priceType,
    estimate: price === undefined ? null : estimate(price),
    health: endpointSummary.shape.health.safeParse(metrics?.status).data,
    typicalRunMs: metrics?.runTimeMs?.p50 ?? undefined,
    offerLabel: (offer?.label ?? label)?.trim().slice(0, 80) || undefined,
  };
}

function message(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

export class MonidCli implements Monid {
  private verified?: Promise<void>;
  private readonly env = cliEnvironment();
  private readonly cache = new Map<string, { at: number; value: unknown }>();
  private times?: Promise<Record<string, { p50?: number | null; p95?: number | null }>>;
  private timesWrite = Promise.resolve();
  private freeTurn = Promise.resolve();

  constructor(private readonly executable = process.env.MONID_CLI_PATH ?? "monid",
    private readonly options: { root?: string } = {}) {
    if (executable !== "monid" && !isAbsolute(executable)) throw new Error("MONID_CLI_PATH must be absolute.");
  }

  private exec(args: string[], timeout = 20_000) {
    return exec(this.executable, args, { env: this.env, timeout, maxBuffer: 8 * 1024 * 1024 });
  }

  private async verifyVersion() {
    let stdout: string;
    try {
      ({ stdout } = await this.exec(["--version"]));
    } catch {
      throw new Error(`Install @monid-ai/cli@${cliVersion} and make monid available on the OpenCode server's PATH.`);
    }
    const reportedVersion = stripVTControlCharacters(stdout).trim().replace(/^monid\s+/iu, "");
    if (reportedVersion !== cliVersion) throw new Error(`This plugin requires @monid-ai/cli@${cliVersion} on the OpenCode server.`);
  }

  private async json<T extends z.ZodType>(schema: T, args: string[], acceptRunBody = false, timeout = 20_000): Promise<z.output<T>> {
    this.verified ??= this.verifyVersion().catch((error: unknown) => {
      this.verified = undefined;
      throw error;
    });
    await this.verified;

    let stdout: string;
    let failed = false;
    try {
      ({ stdout } = await this.exec([...args, "--json"], timeout));
    } catch (error) {
      if (!(error instanceof Error) || !("stdout" in error) || typeof error.stdout !== "string" || !error.stdout.trim()) {
        throw new Error("The Monid CLI did not return a response.");
      }
      stdout = error.stdout;
      failed = true;
    }

    let data: unknown;
    try {
      data = JSON.parse(stdout);
    } catch {
      throw new Error("The Monid CLI did not return valid JSON.");
    }
    const result = schema.safeParse(data);
    if (result.success && (!failed || acceptRunBody)) return result.data;
    const responseError = cliError.safeParse(data);
    if (responseError.success) throw new Error(responseError.data.error.message);
    throw new Error("The Monid CLI returned an unexpected response.");
  }

  private cached<T>(key: string, ttl: number, load: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < ttl) return Promise.resolve(hit.value as T);
    return load().then((value) => {
      this.cache.set(key, { at: Date.now(), value });
      return value;
    });
  }

  private timesPath() {
    return this.options.root ? join(this.options.root, "run-times.json") : undefined;
  }

  private loadTimes() {
    this.times ??= (async () => {
      const path = this.timesPath();
      if (!path) return {};
      try {
        return storedTimes.parse(JSON.parse(await readFile(path, "utf8")));
      } catch {
        return {};
      }
    })();
    return this.times;
  }

  /** Remember run times a catalog answer carries, and fill in the ones it leaves out. */
  private async rememberTimes(items: EndpointSummary[], raw: CatalogItem[]) {
    const known = await this.loadTimes();
    let changed = false;
    items.forEach((item, index) => {
      const metrics = raw[index]?.metrics;
      const key = `${item.provider} ${item.endpoint}`;
      const p50 = metrics?.runTimeMs?.p50;
      if (typeof p50 === "number") {
        if (known[key]?.p50 !== p50 || known[key]?.p95 !== metrics?.runTimeMs?.p95) {
          known[key] = { p50, p95: metrics?.runTimeMs?.p95 ?? null };
          changed = true;
        }
      } else if (known[key]?.p50 !== undefined) {
        item.typicalRunMs = known[key]!.p50 ?? undefined;
      }
    });
    if (!changed) return;
    const path = this.timesPath();
    if (!path) return;
    this.timesWrite = this.timesWrite.then(async () => {
      const trimmed = Object.fromEntries(Object.entries(known).slice(-600));
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const temp = `${path}.${process.pid}.tmp`;
      await writeFile(temp, JSON.stringify(trimmed), { mode: 0o600 });
      await rename(temp, path);
    }).catch(() => undefined);
  }

  async discover(query: string) {
    const key = `discover:${query.toLowerCase()}`;
    const found = await this.cached(key, 120_000, () =>
      this.json(z.object({ results: z.array(catalogItem) }), ["discover", `--query=${query}`, "--limit", "12"]));
    const items = found.results.map(summarize);
    await this.rememberTimes(items, found.results);
    return items;
  }

  async inspect({ provider, endpoint }: EndpointRef, fresh = false) {
    const key = `inspect:${provider}:${endpoint}`;
    if (fresh) this.cache.delete(key);
    const result = await this.cached(key, 60_000, () =>
      this.json(inspectResult, ["inspect", "--provider", provider, "--endpoint", endpoint]));
    if (result.provider !== provider || result.endpoint !== endpoint) throw new Error("Monid returned a different endpoint than requested.");
    const summary = summarize(result);
    await this.rememberTimes([summary], [result]);
    return {
      ...summary,
      inputSchema: result.input ?? result.inputSchema ?? null,
      price: result.price,
      limits: result.offer?.limits ?? result.limits ?? undefined,
      method: result.method ?? undefined,
      docUrl: result.docUrl ?? undefined,
    };
  }

  async workspace() {
    const { workspace } = await this.json(identityResult, ["whoami"]);
    if (!workspace) throw new Error("The active Monid key must belong to a workspace.");
    return { id: workspace.workspaceId, name: workspace.name };
  }

  async balance() {
    const result = await this.cached("balance", 4_000, () => this.json(balanceResult, ["balance"]));
    return moneyOf(result.balance) ?? null;
  }

  async runs(limit = 20) {
    const size = Math.max(1, Math.min(Math.trunc(limit), 50));
    const result = await this.cached(`runs:${size}`, 2_000, () => this.json(runsResult, ["runs", "list", "-l", String(size)]));
    return result.items.map(toRun);
  }

  async runDetail(runId: string) {
    if (!runIdPattern.test(runId)) throw new Error("That is not a run id.");
    const result = await this.json(runBody, ["runs", "get", "-r", runId], true);
    if (result.runId !== runId) throw new Error("Monid returned a different run than requested.");
    return { run: toRun(result), input: result.input === undefined ? undefined : runInput.parse(result.input), output: result.output };
  }

  async stopRun(runId: string) {
    if (!runIdPattern.test(runId)) throw new Error("That is not a run id.");
    const result = await this.json(runBody, ["runs", "stop", "-r", runId], true);
    if (result.runId !== runId) throw new Error("Monid returned a different run than requested.");
    for (const key of this.cache.keys()) {
      if (key.startsWith("runs:")) this.cache.delete(key);
    }
    this.cache.delete("balance");
    return toRun(result);
  }

  async recentTools(limit = 50): Promise<RecentTool[]> {
    const tools = new Map<string, RecentTool>();
    for (const run of await this.runs(limit)) {
      if (!run.provider || !run.endpoint) continue;
      const key = `${run.provider}\u0000${run.endpoint}`;
      const existing = tools.get(key);
      if (!existing) {
        tools.set(key, {
          provider: run.provider,
          providerName: run.providerName ?? run.provider,
          endpoint: run.endpoint,
          runs: 1,
          spent: run.charge?.value ?? 0,
          lastRunId: run.runId,
          lastAt: run.createdAt,
          lastCharge: run.charge,
          lastStatus: run.status,
        });
      } else {
        existing.runs += 1;
        existing.spent += run.charge?.value ?? 0;
      }
    }
    return [...tools.values()];
  }

  async start({ provider, endpoint, input }: QuoteInput) {
    const args = ["run", "--provider", provider, "--endpoint", endpoint];
    for (const [flag, value] of [["--input", input.body], ["--query", input.queryParams], ["--path", input.pathParams]] as const) {
      if (value !== undefined) args.push(flag, JSON.stringify(value));
    }
    // The CLI exits nonzero for some completed provider errors. Their run bodies still carry the receipt.
    return toReceipt(await this.json(runBody, args, true, 120_000));
  }

  async receipt(runId: string) {
    receiptSchema.shape.runId.parse(runId);
    const receipt = toReceipt(await this.json(runBody, ["runs", "get", "-r", runId], true));
    if (receipt.runId !== runId) throw new Error("Monid returned a different run than requested.");
    if (receipt.charge?.value || !pendingReceipt(receipt)) {
      const marker = this.freeMarker(runId);
      if (marker) {
        const data = await this.readOptional(marker);
        if (data !== undefined) {
          await this.settleFree(endpointRef.parse(data), receipt);
          await rm(marker, { force: true });
        }
      }
    }
    return receipt;
  }

  private freePath() {
    return this.options.root ? join(this.options.root, "free-runs.json") : undefined;
  }

  private freeMarker(runId: string) {
    return this.options.root ? join(this.options.root, "free-pending", `${runId}.json`) : undefined;
  }

  private async readOptional(path: string): Promise<unknown> {
    try {
      return JSON.parse(await readFile(path, "utf8"));
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
      throw error;
    }
  }

  private async writePrivate(path: string, data: unknown) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, JSON.stringify(data), { mode: 0o600, flag: "wx" });
      await rename(temp, path);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
  }

  async freePaused(): Promise<FreePause | null> {
    const path = this.freePath();
    if (!path) return null;
    const data = await this.readOptional(path);
    return data === undefined ? null : storedFree.parse(data).paused ?? null;
  }

  async freeResume() {
    const path = this.freePath();
    if (!path) return;
    await rm(path, { force: true });
  }

  private async settleFree(ref: EndpointRef, receipt: Receipt) {
    if (receipt.charge === null || receipt.charge.value <= 0) return;
    const paused: FreePause = {
      at: Date.now() / 1000,
      runId: receipt.runId,
      charge: receipt.charge.value,
      provider: ref.provider,
      endpoint: ref.endpoint,
    };
    const path = this.freePath();
    if (!path) return;
    await this.writePrivate(path, { paused });
  }

  /**
   * Verify a published $0 per-call price immediately before dispatch. Submit calls serially and
   * pause further automatic runs if a receipt reports an unexpected charge.
   */
  async runFree(ref: EndpointRef, input: RunInput) {
    if (JSON.stringify(input).length > 12_000) throw new Error("That input is too long.");
    const turn = this.freeTurn.then(async () => {
      if (await this.freePaused()) {
        throw new Error("Free runs are paused: one was charged. Look at it in Monid, then switch free runs back on.");
      }
      const detail = await this.inspect(ref, true);
      if (!isFreePrice(detail.price)) {
        throw new Error(`${ref.provider} ${ref.endpoint} is not free any more, so it was not run. Quote it instead.`);
      }
      const receipt = await this.start({ ...ref, input });
      await this.settleFree(ref, receipt);
      if (pendingReceipt(receipt) && !receipt.charge?.value) {
        const marker = this.freeMarker(receipt.runId);
        if (marker) await this.writePrivate(marker, { provider: ref.provider, endpoint: ref.endpoint });
      }
      this.cache.delete("balance");
      return receipt;
    });
    this.freeTurn = turn.then(() => undefined, () => undefined);
    return turn;
  }
}

export function cleanInput(input: unknown): RunInput {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return {};
  const source = input as Record<string, unknown>;
  const out: Record<string, Record<string, unknown>> = {};
  for (const key of ["body", "queryParams", "pathParams"] as const) {
    const value = source[key];
    if (value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length) {
      out[key] = value as Record<string, unknown>;
    }
  }
  return out as RunInput;
}
