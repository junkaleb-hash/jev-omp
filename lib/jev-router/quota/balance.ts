import { modelLookupKey, quotaPoolFamily } from "../catalog.ts";
import type { QuotaPolicy, QuotaSnapshot, QuotaStandingSummary, QuotaTier, QuotaWindow, Standing, WindowStanding } from "./types.ts";

export const DEFAULT_QUOTA_POLICY: QuotaPolicy = {
  reserve: 0.1,
  providerReserve: { anthropic: 0.15, "antigravity-cli": 0.15, "openai-codex": 0.05, "opencode-go": 0, commandcode: 0 },
  healthyPace: 0.95,
  surplusPace: 1.5,
  maxPace: 4,
  maxAgeMs: 900_000,
  providerMaxAgeMs: {},
};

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
  const longestDuration = Math.max(...standings.map((window) => window.durationMs ?? 0));
  let pace = Math.min(...standings.filter((window) => (window.durationMs ?? 0) === longestDuration).map((window) => window.pace));
  for (const window of standings) {
    if ((window.durationMs ?? 0) < longestDuration && !window.refilled && window.remaining < 0.25 && window.pace < healthyPace) {
      pace = Math.min(pace, window.pace);
    }
  }
  return { pace, held: standings.some((window) => window.held), windows: standings };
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
    const normalizedScope = modelLookupKey(window.scope).replace(/^claude-/, "").replace(/-\d{8}$/, "");
    return normalizedModel.includes(normalizedScope) || normalizedScope.includes(normalizedModel);
  });
}

export function isCoolingDown(snapshot: QuotaSnapshot | undefined, now: number): boolean {
  return snapshot?.retryAfterAt !== undefined && snapshot.retryAfterAt > now;
}

export function summarizeStanding(
  quotaPool: string, model: string, snapshot: QuotaSnapshot | undefined,
  policy: QuotaPolicy = DEFAULT_QUOTA_POLICY, now = Date.now(),
): QuotaStandingSummary {
  const stale = snapshot !== undefined && now - snapshot.fetchedAt > resolveProviderSetting(policy.providerMaxAgeMs, quotaPool, policy.maxAgeMs);
  const standing = snapshot && standingOf(windowsForModel(snapshot, quotaPool, model),
    resolveProviderSetting(policy.providerReserve, quotaPool, policy.reserve), now, policy);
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
