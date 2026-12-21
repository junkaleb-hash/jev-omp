import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { adviseMode, adviseTier, pickSeat, pickTierSeat } from "./advice.ts";
import type { PickSeat, TierSeats } from "./advice.ts";
import { runFailoverPlanCommand } from "./cli-failover-plan.ts";
import { runJudgeReceiptCommand } from "./cli-judge-receipt.ts";
import { defaultConfigPath, writeSampleConfig } from "./config.ts";
import type { Env } from "./config.ts";
import { FileLedger } from "./ledger.ts";
import { createJevRouter } from "./router.ts";
import type { JevMode, SeatSpec } from "./types.ts";

const usage = [
  "jev-route route --brief <text> [--brief-file <path>] --seats <json|file> [--role <name>] [--effort <level>] [--exclude-seat <key,...>] [--exclude-vendor <vendor,...>] [--timeout-ms <ms>] [--jev <on|off|shadow>] [--config <path>] [--no-live-quota] [--no-log] [--json]",
  "jev-route pick --brief <text> [--brief-file <path>] (--seats <json|file> | --tiers <json|file> [--tier <name>]) [--timeout-ms <ms>] [--config <path>] [--json]",
  "jev-route mode --brief <text> [--brief-file <path>] [--timeout-ms <ms>] [--config <path>] [--json]",
  "jev-route tier --brief <text> [--brief-file <path>] [--timeout-ms <ms>] [--config <path>] [--json]",
  "jev-route judge-receipt [--input <path|->] [--config <path>] [--timeout-ms <ms>]",
  "jev-route failover-plan [--input <path|->] [--verdict <deliverable|policy_refusal|transport_or_empty|legitimate_blocker>] [--tried <json|csv>] [--seats <json|file>] [--uncensored <json|file>] [--unavailable <csv>] [--pure-backend] [--json]",
  "jev-route quota [--providers <comma-separated>] [--refresh] [--json]",
  "jev-route health [--config <path>] [--json]",
  "jev-route init-config [--path <path>] [--force]",
].join("\n");

const flagSets: Record<string, { value: string[]; boolean: string[] }> = {
  route: { value: ["brief", "brief-file", "seats", "role", "effort", "exclude-seat", "exclude-vendor", "timeout-ms", "jev", "config"], boolean: ["no-live-quota", "no-log", "json"] },
  pick: { value: ["brief", "brief-file", "seats", "tiers", "tier", "timeout-ms", "config"], boolean: ["json"] },
  mode: { value: ["brief", "brief-file", "timeout-ms", "config"], boolean: ["json"] },
  tier: { value: ["brief", "brief-file", "timeout-ms", "config"], boolean: ["json"] },
  "judge-receipt": { value: ["input", "config", "timeout-ms"], boolean: [] },
  "failover-plan": { value: ["input", "verdict", "tried", "seats", "uncensored", "unavailable"], boolean: ["pure-backend", "json"] },
  quota: { value: ["providers"], boolean: ["refresh", "json"] },
  health: { value: ["config"], boolean: ["json"] },
  "init-config": { value: ["path"], boolean: ["force"] },
};

function parseFlags(command: string, args: readonly string[]): { values: Record<string, string>; flags: Set<string> } {
  const allowed = Object.hasOwn(flagSets, command) ? flagSets[command] : undefined;
  if (!allowed) throw new Error("Unknown command. Run jev-route --help.");
  const values: Record<string, string> = Object.create(null);
  const flags = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const argument = args[i];
    const name = argument.startsWith("--") ? argument.slice(2) : "";
    if (allowed.boolean.includes(name)) flags.add(name);
    else if (allowed.value.includes(name)) {
      const value = args[++i];
      if (value === undefined || (value.startsWith("--") && [...allowed.value, ...allowed.boolean].includes(value.slice(2)))) {
        throw new Error(`Missing value for --${name}.`);
      }
      values[name] = value;
    } else {
      throw new Error("Unknown option. Run jev-route --help.");
    }
  }
  return { values, flags };
}

function readJsonFlag(name: string, input: string, opener: string, shape: string): unknown {
  try {
    return JSON.parse(input.trimStart().startsWith(opener) ? input : readFileSync(input, "utf8"));
  } catch {
    throw new Error(`--${name} must contain ${shape} or name a readable JSON file.`);
  }
}

function readSeats(input: string | undefined): SeatSpec[] {
  if (!input) throw new Error("--seats is required.");
  const data = readJsonFlag("seats", input, "[", "a JSON array");
  if (!Array.isArray(data)) throw new Error("--seats must contain a JSON array.");
  return data;
}

function readBrief(input: string | undefined, file: string | undefined): string {
  if (input !== undefined && file !== undefined) throw new Error("Pass either --brief or --brief-file.");
  if (input !== undefined) return input;
  if (file) {
    try { return readFileSync(file, "utf8"); } catch { throw new Error("Could not read --brief-file."); }
  }
  throw new Error("--brief or --brief-file is required.");
}

const inputErrors = new Set([
  "At least one seat is required.", "Each seat needs an agent and a model.", "Seat keys must be unique.",
  "Optional seat labels and identifiers must be non-empty strings.", "Unsupported seat mode.",
  "Unsupported seat billing model.", "Seat efforts must be an array of non-empty strings.",
  "Seat effort must be a string.",
  "Requested effort is not allowed by any seat.", "Requested effort is not allowed by any eligible seat.",
  "Turn ledger is busy.",
  "Tiers must be an object that maps tier names to seat lists.", "Each tier needs at least one seat.",
  "The requested tier must name one of the tiers.", "Tiers need explore and complex seats unless a tier is requested.",
]);

export interface CliIO {
  env?: Env;
  stdin?: () => Promise<string>;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

export async function runCli(args: readonly string[], io: CliIO = {}): Promise<number> {
  const env = io.env ?? process.env;
  const out = io.stdout ?? ((text) => process.stdout.write(text + "\n"));
  const err = io.stderr ?? ((text) => process.stderr.write(text + "\n"));
  const [command = "--help", ...rest] = args;
  if (command === "--help" || command === "-h" || rest[0] === "--help") {
    out(usage);
    return 0;
  }
  let parsed: ReturnType<typeof parseFlags>;
  try { parsed = parseFlags(command, rest); } catch (error) {
    err((error as Error).message);
    return 1;
  }
  const { values, flags } = parsed;
  if (command === "judge-receipt") return runJudgeReceiptCommand(values, io, out, err);
  if (command === "failover-plan") return runFailoverPlanCommand(values, flags, io, out, err);
  if (command === "init-config") {
    try {
      writeSampleConfig(values.path ?? defaultConfigPath(env), { force: flags.has("force") });
      out("Wrote sample Jev configuration.");
      return 0;
    } catch (error) {
      err((error as NodeJS.ErrnoException).code === "EEXIST"
        ? "Configuration already exists. Use --force to replace it." : "Could not write Jev configuration.");
      return 1;
    }
  }
  const stateDir = join(env.XDG_STATE_HOME || join(env.HOME || homedir(), ".local", "state"), "jev");
  if (command === "pick" || command === "mode" || command === "tier") {
    const timeoutMs = values["timeout-ms"] === undefined ? undefined : Number(values["timeout-ms"]);
    let brief: string;
    let seats: PickSeat[] = [];
    let tiers: TierSeats | undefined;
    try {
      if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) throw new Error("--timeout-ms must be a positive number.");
      brief = readBrief(values.brief, values["brief-file"]);
      if (command === "pick") {
        if (values.seats !== undefined && values.tiers !== undefined) throw new Error("Pass either --seats or --tiers.");
        if (values.tier !== undefined && values.tiers === undefined) throw new Error("--tier requires --tiers.");
        if (values.tiers !== undefined) tiers = readJsonFlag("tiers", values.tiers, "{", "a JSON object") as TierSeats;
        else if (values.seats !== undefined) seats = readSeats(values.seats) as PickSeat[];
        else throw new Error("--seats or --tiers is required.");
      }
    } catch (error) {
      err((error as Error).message);
      return 1;
    }
    try {
      // The all-accounts readings get their own cache file, so `route` keeps its single-account ones.
      const router = createJevRouter({
        env, configPath: values.config, quotaStoreOptions: { cachePath: join(stateDir, "quota-accounts.json") },
        defaultQuotaOptions: { orcaAccounts: true }, ledger: new FileLedger(join(stateDir, "turns.json")),
      });
      const request = { brief, timeoutMs };
      const advice = command === "mode" ? await adviseMode(router, request)
        : command === "tier" ? await adviseTier(router, request)
        : tiers ? await pickTierSeat(router, tiers, { ...request, tier: values.tier })
        : await pickSeat(router, seats, request);
      if (flags.has("json")) out(JSON.stringify(advice));
      else if ("mode" in advice) out(`${advice.mode}: ${advice.reason}`);
      else if (!("index" in advice)) out(`${advice.tier}: ${advice.reason}`);
      else {
        const tier = "tier" in advice && advice.tier !== null ? ` (${advice.tier})` : "";
        out(advice.index === null ? `No pick${tier}: ${advice.reason}` : `Seat ${advice.index}${tier}`);
      }
      return 0;
    } catch (error) {
      const message = (error as Error).message;
      err(inputErrors.has(message) ? message : "Jev command failed.");
      return 1;
    }
  }
  let input: { brief: string; seats: SeatSpec[]; jevMode: JevMode } | undefined;
  if (command === "route") {
    try {
      const jevMode = values.jev ?? "on";
      if (jevMode !== "off" && jevMode !== "on" && jevMode !== "shadow") throw new Error("--jev must be on, off, or shadow.");
      input = { brief: readBrief(values.brief, values["brief-file"]), seats: readSeats(values.seats), jevMode };
    } catch (error) {
      err((error as Error).message);
      return 1;
    }
  }
  const router = createJevRouter({
    env, configPath: values.config, quotaStoreOptions: { cachePath: join(stateDir, "quota.json") },
    ledger: new FileLedger(join(stateDir, "turns.json")),
  });
  const json = (data: unknown) => out(JSON.stringify(data, null, 2));
  try {
    if (command === "health") {
      const health = router.health();
      if (flags.has("json")) json(health);
      else out(`Jev ${health.status}. Active judges: ${health.activeJudges.length}.`);
    } else if (command === "quota") {
      const providers = values.providers?.split(",").map((provider) => provider.trim()).filter(Boolean);
      if (flags.has("refresh")) await router.refreshQuota(providers);
      const entries = router.quotaStore.getEntries(providers);
      if (flags.has("json")) json(entries);
      else if (!Object.keys(entries).length) out("No quota readings are cached.");
      else for (const [provider, entry] of Object.entries(entries)) {
        const windows = entry.snapshot?.windows.map((window) => `${window.id} ${Math.round(window.remaining * 100)}% remaining`).join(", ");
        out(`${provider} — ${windows ?? entry.lastError?.message ?? "unavailable"}${windows && entry.lastError ? ` (${entry.lastError.message})` : ""}`);
      }
    } else if (input) {
      const csv = (raw: string | undefined) => raw?.split(",").map((item) => item.trim()).filter(Boolean);
      const excludeSeat = csv(values["exclude-seat"]);
      const excludeVendor = csv(values["exclude-vendor"]);
      const timeoutMs = values["timeout-ms"] !== undefined ? Number(values["timeout-ms"]) : undefined;
      if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
        err("--timeout-ms must be a positive number.");
        return 1;
      }
      const decision = await router.route({
        ...input, role: values.role, effort: values.effort, excludeSeat, excludeVendor,
        failover: Boolean(excludeSeat?.length), timeoutMs,
        liveQuota: !flags.has("no-live-quota"), persist: !flags.has("no-log"),
      });
      if (flags.has("json")) json(decision);
      else out(decision.summary);
    }
    return 0;
  } catch (error) {
    const message = (error as Error).message;
    err(inputErrors.has(message) ? message : "Jev command failed.");
    return 1;
  }
}
