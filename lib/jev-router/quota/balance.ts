import { modelLookupKey, normalizeModelKey, quotaPoolFamily } from "../catalog.ts";
import type { QuotaPolicy, QuotaSnapshot, QuotaStandingSummary, QuotaTier, QuotaWindow, Standing, WindowStanding } from "./types.ts";

const LONG_WINDOW_COMFORT_REMAINING = 0.5;

export const DEFAULT_QUOTA_POLICY: QuotaPolicy = {
  reserve: 0.1,
  providerReserve: { anthropic: 0.15, "antigravity-cli": 0.15, "openai-codex": 0.05, "opencode-go": 0, commandcode: 0 },
  healthyPace: 0.95,
  surplusPace: 1.5,
  maxPace: 4,
  maxAgeMs: 900_000,
  providerMaxAgeMs: {},
};

export function primaryWindows<T extends Pick<QuotaWindow, "durationMs">>(windows: readonly T[]): T[] {
  if (windows.length === 0) return [];
  const longestDuration = Math.max(...windows.map((window) => window.durationMs ?? 0));
  return windows.filter((window) => (window.durationMs ?? 0) === longestDuration);
}

/** A setting for `commandcode-*` or `commandcode` also covers numbered accounts such as `commandcode-2`. */
export function resolveProviderSetting(
  values: Readonly<Record<string, number>> | undefined, pool: string, fallback: number,
): number {
  const family = quotaPoolFamily(pool);
  const key = [pool, `${family}-*`, family].find((name) => values && Object.hasOwn(values, name));
  return key === undefined ? fallback : values![key];
}

export function standingOf(
  windows: readonly QuotaWindow[], reserve: number, now: number,
  options: Partial<Pick<QuotaPolicy, "healthyPace" | "maxPace">> = {},
): Standing | undefined {
  if (windows.length === 0) return undefined;
  const { healthyPace = DEFAULT_QUOTA_POLICY.healthyPace, maxPace = DEFAULT_QUOTA_POLICY.maxPace } = options;
  const standings = windows.map((window): WindowStanding => {
    const refilled = window.resetsAt !== undefined && window.resetsAt <= now;
    const remaining = refilled ? 1 : window.remaining;
    const resetsAt = refilled ? undefined : window.resetsAt;
    const timeLeft = window.durationMs && resetsAt !== undefined
      ? Math.min(1, (resetsAt - now) / window.durationMs) : window.durationMs ? 1 : undefined;
    const floor = reserve * (timeLeft ?? 1);
    return { ...window, remaining, resetsAt, timeLeft, floor, held: remaining <= floor, pace: Math.min(maxPace, remaining / Math.max(0.02, timeLeft ?? 1)), refilled };
  });
  const primary = primaryWindows(standings);
  const pace = Math.min(...primary.map((window) =>
    !window.held && window.remaining >= LONG_WINDOW_COMFORT_REMAINING ? Math.max(healthyPace, window.pace) : window.pace));
  return { pace, held: primary.some((window) => window.held), windows: standings };
}

export function classifyTier(standing: Standing | undefined, policy: QuotaPolicy = DEFAULT_QUOTA_POLICY): QuotaTier {
  if (!standing) return "unknown";
  if (standing.held) return "held";
  if (standing.pace >= policy.surplusPace) return "surplus";
  return standing.pace >= policy.healthyPace ? "healthy" : "tight";
}

export function subscriptionKeyFor(quotaPool: string, model: string): string {
  if (quotaPool !== "antigravity-cli") return quotaPool;
  return modelLookupKey(model).startsWith("gemini-") ? "antigravity-cli:gemini" : "antigravity-cli:3p";
}

export function windowsForModel(snapshot: QuotaSnapshot, quotaPool: string, model: string): QuotaWindow[] {
  const scope = quotaPool === "antigravity-cli" ? subscriptionKeyFor(quotaPool, model).split(":")[1] : null;
  const normalizedModel = modelLookupKey(model);
  return snapshot.windows.filter((window) => {
    if (!window.scope) return true;
    if (scope) return window.scope === scope;
    // Keep family-wide scopes like "OPUS" unexpanded so they still cover every version in that family.
    const normalizedScope = normalizeModelKey(window.scope).replace(/^claude-/, "").replace(/-\d{8}$/, "");
    return normalizedModel.includes(normalizedScope) || normalizedScope.includes(normalizedModel);
  });
}

export function isCoolingDown(snapshot: QuotaSnapshot | undefined, now: number): boolean {
  return snapshot?.retryAfterAt !== undefined && snapshot.retryAfterAt > now;
}

/** Remaining shares a reader rejects. With them, the pick is past a limit only when every account is. */
export interface AccountLimits {
  exhaustedAt?: number;
  reservationFloor?: number;
}

const accountRanks = ["surplus", "healthy", "tight", "held", "exhausted"] as const;

/** Picks the account to spend: the best tier, then the higher pace, then the larger remaining share. Exhausted ones compare by share alone. */
export function pickAccount(
  accounts: ReadonlyArray<readonly QuotaWindow[]>, reserve: number, now: number, policy: QuotaPolicy,
  { exhaustedAt = 0, reservationFloor = 0 }: AccountLimits = {},
): readonly QuotaWindow[] {
  return accounts.map((windows) => {
    const standing = standingOf(windows, reserve, now, policy)!;
    const least = Math.min(...primaryWindows(standing.windows).map(({ remaining }) => remaining));
    const tier = classifyTier(standing, policy);
    const rank = least <= exhaustedAt ? "exhausted" : least <= reservationFloor && tier !== "held" ? "tight" : tier;
    return { windows, least, order: accountRanks.findIndex((name) => name === rank), pace: rank === "exhausted" ? 0 : standing.pace };
  }).sort((a, b) => a.order - b.order || b.pace - a.pace || b.least - a.least)[0].windows;
}

function accountWindows(
  snapshot: QuotaSnapshot, quotaPool: string, model: string, reserve: number, now: number, policy: QuotaPolicy, limits: AccountLimits,
): readonly QuotaWindow[] {
  if (!snapshot.accounts) return windowsForModel(snapshot, quotaPool, model);
  const visible = snapshot.accounts.map((windows) => windowsForModel({ ...snapshot, windows }, quotaPool, model)).filter((windows) => windows.length);
  // An account that does not report a model's own limit says nothing about its allowance for that model.
  const scoped = visible.filter((windows) => windows.some(({ scope }) => scope));
  return visible.length ? pickAccount(scoped.length ? scoped : visible, reserve, now, policy, limits) : [];
}

export function summarizeStanding(
  quotaPool: string, model: string, snapshot: QuotaSnapshot | undefined,
  policy: QuotaPolicy = DEFAULT_QUOTA_POLICY, now = Date.now(), limits: AccountLimits = {},
): QuotaStandingSummary {
  const stale = snapshot !== undefined && now - snapshot.fetchedAt > resolveProviderSetting(policy.providerMaxAgeMs, quotaPool, policy.maxAgeMs);
  const reserve = resolveProviderSetting(policy.providerReserve, quotaPool, policy.reserve);
  const standing = snapshot && standingOf(accountWindows(snapshot, quotaPool, model, reserve, now, policy, limits), reserve, now, policy);
  const cooling = isCoolingDown(snapshot, now);
  return {
    quotaPool, subscriptionKey: subscriptionKeyFor(quotaPool, model),
    tier: cooling ? "held" : classifyTier(stale ? undefined : standing, policy),
    pace: cooling ? 0 : stale ? 1 : standing?.pace ?? 1, held: cooling || (!stale && (standing?.held ?? false)),
    stale, fetchedAt: snapshot?.fetchedAt ?? null, windows: standing?.windows ?? [],
  };
}

export function openPlace(
  order: ReadonlyArray<readonly string[]>, standingOfFn: (member: string) => Standing | undefined,
  policy: QuotaPolicy = DEFAULT_QUOTA_POLICY,
): { members: string[]; tier: QuotaTier; held: string[]; tight: string[] } {
  const all = order.flat();
  const tiers = new Map(all.map((member) => [member, classifyTier(standingOfFn(member), policy)]));
  const held = all.filter((member) => tiers.get(member) === "held");
  const tight = all.filter((member) => tiers.get(member) === "tight");
  const surplus = all.filter((member) => tiers.get(member) === "surplus");
  if (surplus.length) return { members: surplus, tier: "surplus", held, tight };
  const passed: string[] = [];
  for (const place of order) {
    const healthy = place.filter((member) => tiers.get(member) === "healthy" || tiers.get(member) === "unknown");
    passed.push(...place);
    if (healthy.length) return { members: healthy, tier: "healthy", held: held.filter((m) => passed.includes(m)), tight: tight.filter((m) => passed.includes(m)) };
  }
  if (tight.length) return { members: tight, tier: "tight", held, tight: [] };
  return { members: all, tier: all.length ? "held" : "unknown", held, tight: [] };
}
