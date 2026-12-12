import { DEFAULT_RESERVATION_FLOOR } from "../tier-policy.ts";
import { DEFAULT_SEAT_FALLBACK_THRESHOLD } from "../types.ts";
import { DEFAULT_QUOTA_POLICY, classifyTier, isCoolingDown, resolveProviderSetting, standingOf } from "./balance.ts";
import { findBin, quotaError, remainingAfterPercent, runFile, timeMs } from "./provider-io.ts";
import type { ProviderIO } from "./provider-io.ts";
import type { QuotaFetchError, QuotaPolicy, QuotaSnapshot, QuotaSourceAdapter, QuotaWindow } from "./types.ts";

// Orca refreshes idle readings before it answers. That took up to 9 s when measured, against 0.3 s for a repeat call.
const READ_TIMEOUT_MS = 15_000;

/** The limits the router applies to the result. One cached reading serves every request, so set them to what the caller routes with. */
export interface AccountRankLimits {
  /** The seat fallback threshold. */
  exhaustedAt?: number;
  /** The tier policy's reservation floor. */
  reservationFloor?: number;
}

export interface OrcaAccountsQuotaOptions extends ProviderIO, AccountRankLimits {
  bin?: string;
  timeoutMs?: number;
  quotaPolicy?: QuotaPolicy;
}

// Only an exhausted account sends work to a stand-in, so any held account goes first.
const accountRanks = ["surplus", "healthy", "tight", "held", "exhausted"] as const;

/**
 * Reduces the accounts of one provider to the windows of the best account.
 * Each window scope picks its own account, judged on every window a model of that scope would see.
 */
export function aggregateAccountSnapshots(
  provider: string, accounts: readonly QuotaSnapshot[], quotaPolicy: QuotaPolicy = DEFAULT_QUOTA_POLICY,
  now = Date.now(), { exhaustedAt = 0, reservationFloor = DEFAULT_RESERVATION_FLOOR }: AccountRankLimits = {},
): QuotaSnapshot | undefined {
  // Tiered routing drops a seat at the default threshold even when the configured one is lower.
  const emptyAt = Math.max(exhaustedAt, DEFAULT_SEAT_FALLBACK_THRESHOLD);
  const ready = accounts.filter((account) => !isCoolingDown(account, now));
  if (!ready.length) return [...accounts].sort((a, b) => a.retryAfterAt! - b.retryAfterAt!)[0];
  const reserve = resolveProviderSetting(quotaPolicy.providerReserve, provider, quotaPolicy.reserve);
  const judge = (windows: readonly QuotaWindow[]) => {
    const standing = standingOf(windows, reserve, now, quotaPolicy)!;
    const least = Math.min(...standing.windows.map(({ remaining }) => remaining));
    const tier = classifyTier(standing, quotaPolicy);
    const rank = least <= emptyAt ? "exhausted" : least <= reservationFloor && tier !== "held" ? "tight" : tier;
    return { order: accountRanks.findIndex((name) => name === rank), pace: rank === "exhausted" ? 0 : standing.pace, least };
  };
  const best = (scope: string | undefined) => ready.filter(({ windows }) => windows.some((window) => window.scope === scope))
    .map((account) => ({ account, ...judge(account.windows.filter((window) => !window.scope || window.scope === scope)) }))
    .sort((a, b) => a.order - b.order || b.pace - a.pace || b.least - a.least)[0]?.account;

  const general = best(undefined);
  const scopes = new Set(ready.flatMap(({ windows }) => windows.flatMap(({ scope }) => scope ?? [])));
  const winners = new Set(general && [general]);
  const windows = general ? general.windows.filter(({ scope }) => !scope) : [];
  for (const scope of scopes) {
    const winner = best(scope)!;
    winners.add(winner);
    windows.push(...winner.windows.filter((window) => window.scope === scope));
    if (winner !== general) {
      windows.push(...winner.windows.filter((window) => !window.scope).map((window) => ({ ...window, id: `${scope}:${window.id}`, scope })));
    }
  }
  return windows.length ? { fetchedAt: Math.min(...[...winners].map(({ fetchedAt }) => fetchedAt)), windows } : undefined;
}

function windowOf(id: string, raw: any, now: number, scope?: string): QuotaWindow[] {
  const remaining = remainingAfterPercent(raw?.usedPercent);
  if (remaining === undefined) return [];
  const resetsAt = timeMs(raw.resetsAt);
  const durationMs = raw.windowMinutes > 0 && Number.isFinite(raw.windowMinutes) ? raw.windowMinutes * 60_000 : undefined;
  // Orca rarely polls idle accounts, so a window can be reported after it already reset.
  return resetsAt !== undefined && resetsAt <= now ? [{ id, remaining: 1, durationMs, scope }] : [{ id, remaining, durationMs, resetsAt, scope }];
}

const bucketWindows = (limits: any, now: number) => list(limits?.buckets).flatMap((bucket) => {
  const scope = typeof bucket?.id === "string" ? /^(gemini|3p)-/.exec(bucket.id)?.[1] : undefined;
  return scope ? windowOf(bucket.id, bucket, now, scope) : [];
});

// `inactive` lists the accounts beside the active one. `all` lists every account and is empty when none is managed.
const sources: Record<string, { agent: string; inactive?: string; all?: string; windows(limits: any, now: number): QuotaWindow[] }> = {
  anthropic: {
    agent: "claude", inactive: "inactiveClaudeAccounts",
    windows: (limits, now) => [
      ...windowOf("five_hour", limits?.session, now), ...windowOf("seven_day", limits?.weekly, now),
      ...windowOf("weekly:fable", limits?.fableWeekly, now, "fable"),
    ],
  },
  "openai-codex": {
    agent: "codex", inactive: "inactiveCodexAccounts",
    windows: (limits, now) => ["session", "weekly", "monthly"].flatMap((id) => windowOf(id, limits?.[id], now)),
  },
  "antigravity-cli": { agent: "antigravity", all: "antigravityAccounts", windows: bucketWindows },
};

const list = (value: unknown): any[] => Array.isArray(value) ? value : [];
const paused = (value: any) => value?.paused === true || value?.autoSwitchPaused === true;

function accountsOf(provider: string, result: any, now: number): QuotaSnapshot[] {
  const { agent, inactive, all, windows } = sources[provider];
  const limits = result?.rateLimits;
  const managed = result?.[agent];
  const active = { accountId: managed?.activeAccountId, rateLimits: limits?.[agent] };
  const every = all ? list(limits?.[all]) : [];
  const entries = every.length ? every : [active, ...(inactive ? list(limits?.[inactive]) : [])];
  return entries.flatMap((entry) => {
    const record = list(managed?.accounts).find((account) => account?.id === entry?.accountId);
    if (entry?.rateLimits?.status !== "ok" || [entry, entry.rateLimits, record].some(paused)) return [];
    const reported = windows(entry.rateLimits, now);
    return reported.length ? [{ fetchedAt: now, windows: reported }] : [];
  });
}

export function createOrcaAccountsQuotaAdapter(options: OrcaAccountsQuotaOptions = {}): QuotaSourceAdapter {
  const providers = Object.keys(sources);
  return {
    id: "orca-accounts", providers, standard: "provider-cli",
    async fetch(context) {
      const wanted = providers.filter((provider) => !context || context.providers.includes(provider));
      if (!wanted.length) return {};
      const now = context?.now ?? Date.now();
      const each = (read: (provider: string) => QuotaSnapshot | QuotaFetchError) =>
        Object.fromEntries(wanted.map((provider) => [provider, read(provider)]));
      const env = options.env ?? process.env;
      const bin = findBin("orca", options.bin || env.ORCA_CLI_COMMAND, env, ["/Applications/Orca.app/Contents/Resources/bin/orca"]);
      if (!bin) return each(() => quotaError("unavailable", "Orca CLI is unavailable."));
      try {
        const payload = JSON.parse(await runFile(options, bin, ["account", "list", "--json"], options.timeoutMs ?? READ_TIMEOUT_MS, context?.signal));
        return each((provider) => aggregateAccountSnapshots(
          provider, accountsOf(provider, payload?.result, now), options.quotaPolicy, now, options,
        ) ?? quotaError("unavailable", "Orca reports no usable account."));
      } catch (error) {
        const timeout = context?.signal?.aborted || (error as { killed?: boolean })?.killed === true;
        return each(() => timeout ? quotaError("timeout", "Orca account query timed out.") : quotaError("unavailable", "Orca account query failed."));
      }
    },
  };
}
