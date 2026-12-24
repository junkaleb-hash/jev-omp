import { join } from "node:path";
import { resolveJudgeConfig } from "../config.ts";
import type { JudgeConfigOptions } from "../config.ts";
import { DAY, HOUR, getJson, liveReset, onHttpsHost, providerHome, providerSignal, quotaError, readJson, reading, resolveKey, timeMs } from "./provider-io.ts";
import type { KeyOptions } from "./provider-io.ts";
import type { QuotaFetchContext, QuotaFetchError, QuotaSnapshot, QuotaSourceAdapter, QuotaWindow } from "./types.ts";

export interface CommandCodeAccountConfig {
  apiKey?: string;
  /** Shell command that prints the key. A leading `!` is optional. */
  apiKeyCommand?: string;
  baseUrl?: string;
  /** Monthly credit allowance, used when the usage summary is unavailable. */
  monthlyCap?: number;
}

export interface CommandCodeQuotaOptions extends KeyOptions, JudgeConfigOptions {
  /** Use Pi's enabled scheduler accounts for the unnumbered commandcode pool. */
  piAccounts?: boolean;
  /** Accounts by quota pool name. Omit to use the Command Code judges from the Jev config. */
  accounts?: Readonly<Record<string, CommandCodeAccountConfig>>;
}

interface Account {
  baseUrl: string;
  monthlyCap?: number;
  key(signal?: AbortSignal): Promise<string | undefined>;
}

function accountsOf(options: CommandCodeQuotaOptions, pools: Map<string, string[]>): Map<string, Account> {
  if (options.accounts) {
    return new Map(Object.entries(options.accounts).map(([pool, { apiKey, apiKeyCommand, baseUrl, monthlyCap }]) => [pool, {
      baseUrl: baseUrl ?? "https://api.commandcode.ai", monthlyCap,
      key: async (signal) => await resolveKey(options, apiKey, signal)
        ?? (apiKeyCommand ? resolveKey(options, `!${apiKeyCommand.replace(/^!/, "")}`, signal) : undefined),
    }]));
  }
  const { activeJudges } = resolveJudgeConfig(options);
  const judges = new Map(activeJudges.filter(({ url }) => onHttpsHost(url, "commandcode.ai")).map((judge) => [judge.name, judge]));
  const accounts = new Map<string, Account>();
  for (const [name, { url, apiKey }] of judges) accounts.set(name, { baseUrl: url, key: async () => apiKey });
  if (!options.piAccounts) return accounts;
  const stored = readJson(join(providerHome(options), ".config", "pi-commandcode", "credentials.json"))?.commandcode?.accounts;
  if (!Array.isArray(stored)) return accounts;

  // Match by key in memory only. Scheduler IDs and array order need not match judge names.
  const enabled = new Map<string, string>();
  for (const entry of stored) {
    if (!Number.isSafeInteger(entry?.id) || entry.id <= 0) continue;
    if (entry.disabled_cause != null && (typeof entry.disabled_cause !== "string" || entry.disabled_cause.trim())) continue;
    const key = typeof entry.key === "string" ? entry.key.trim() : "";
    if (!key || enabled.has(key)) continue;
    const judge = [...judges.values()].find(({ apiKey }) => apiKey === key);
    if (judge) enabled.set(key, judge.name);
    else {
      // A scheduler account can serve seats without being a Jev judge.
      let name = `commandcode-account-${entry.id}`;
      while (accounts.has(name)) name += "-pi";
      accounts.set(name, { baseUrl: "https://api.commandcode.ai", key: async () => key });
      enabled.set(key, name);
    }
  }
  pools.set("commandcode", [...enabled.values()]);
  return accounts;
}

const finite = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) ? value : undefined;
const share = (value: number) => Math.max(0, Math.min(1, value));

function limitWindow(id: string, raw: any, durationMs: number, now: number): QuotaWindow[] {
  const used = finite(raw?.used);
  const cap = finite(raw?.cap);
  const remaining = raw?.exceeded === true ? 0 : used !== undefined && cap !== undefined && cap > 0 ? share(1 - used / cap) : undefined;
  return remaining === undefined ? [] : [{ id, remaining, durationMs, resetsAt: liveReset(raw.resetAt, remaining, now) }];
}

function monthlyWindow(left: number | undefined, cap: number | undefined, period: any, now: number): QuotaWindow[] {
  if (left === undefined) return [];
  const remaining = left <= 0 ? 0 : cap !== undefined && cap > 0 ? share(left / cap) : undefined;
  if (remaining === undefined) return [];
  const start = timeMs(period?.currentPeriodStart);
  const end = timeMs(period?.currentPeriodEnd);
  // The balance is live, so a period that already ended says nothing about a refill.
  return start !== undefined && end !== undefined && end > Math.max(start, now)
    ? [{ id: "monthly", remaining, durationMs: end - start, resetsAt: end }]
    : [{ id: "monthly", remaining, durationMs: 30 * DAY }];
}

async function accountQuota(options: CommandCodeQuotaOptions, account: Account, context?: QuotaFetchContext): Promise<QuotaSnapshot | QuotaFetchError> {
  const now = context?.now ?? Date.now();
  const key = await account.key(context?.signal);
  if (!key) return quotaError("unavailable", "Command Code API key is unavailable.");
  if (!URL.canParse(account.baseUrl)) return quotaError("unavailable", "Command Code base URL is invalid.");
  const { origin } = new URL(account.baseUrl);
  const signal = providerSignal(10_000, context);
  const get = <T>(path: string, parse: (value: any) => T | QuotaFetchError) =>
    getJson(options, `${origin}/alpha/${path}`, { Authorization: `Bearer ${key}`, Accept: "application/json" }, signal, parse, now);
  const [balance, period, spent] = await Promise.all([
    get("billing/credits", (value) => ({ left: finite(value?.credits?.monthlyCredits), limits: value?.windowLimits })),
    get("billing/subscriptions", (value) => ({ data: value?.data })),
    get("usage/summary", (value) => ({ monthly: finite(value?.totalMonthlyCredits) })),
  ]);
  if ("code" in balance) return balance;
  const { left, limits } = balance;
  const used = "monthly" in spent ? spent.monthly : undefined;
  const cap = left !== undefined && used !== undefined ? left + used : account.monthlyCap;
  return reading([
    ...(limits?.limited === false ? [] : [
      ...limitWindow("five_hour", limits?.fiveHour, 5 * HOUR, now), ...limitWindow("weekly", limits?.weekly, 7 * DAY, now),
    ]),
    ...monthlyWindow(left, cap, "data" in period ? period.data : undefined, now),
  ], now);
}

export function createCommandCodeQuotaAdapter(options: CommandCodeQuotaOptions = {}): QuotaSourceAdapter {
  const accountPools = new Map<string, string[]>();
  const accounts = accountsOf(options, accountPools);
  const providers = [...new Set([...accounts.keys(), ...accountPools.keys()])];
  return {
    id: "commandcode-usage", providers, accountPools, standard: "provider-api",
    async fetch(context) {
      const wanted = [...accounts].filter(([pool]) => !context || context.providers.includes(pool));
      return Object.fromEntries(await Promise.all(wanted.map(async ([pool, account]) => [pool, await accountQuota(options, account, context)])));
    },
  };
}
