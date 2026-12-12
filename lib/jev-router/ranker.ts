import { catalogEntry, expectedCapability, inferModelFamily } from "./catalog.ts";
import { MemoryLedger } from "./ledger.ts";
import type { TurnLedger } from "./ledger.ts";
import { DEFAULT_QUOTA_POLICY, summarizeStanding } from "./quota/balance.ts";
import type { QuotaPolicy, QuotaSnapshot } from "./quota/types.ts";
import type { CandidateTrace, Catalog, NormalizedSeat, RankingPolicy, RankStepTrace, RouteRequest, RouteRule } from "./types.ts";

export const DEFAULT_RANKING_POLICY: RankingPolicy = {
  capabilityTieTolerance: 0.25, quotaReliefCapabilityGap: 1, surplusCapabilityGap: 1,
  minQualifiedCapability: 3, fallbackCapabilityTolerance: 0.35, compareSubscriptionPrice: false,
};

type Filters = Pick<RouteRequest,
  "excludeSeat" | "excludeVendor" | "role" | "crossVendorJudge" | "failover" | "waveAuthors" | "effort" | "avoidModelFamily" | "diversifyFamily">;
export interface RankOptions extends Filters {
  seats: readonly NormalizedSeat[];
  catalog: Catalog;
  kind?: string | null;
  probabilities?: Record<string, number> | null;
  degraded?: boolean;
  quotaSnapshots?: Readonly<Record<string, QuotaSnapshot>>;
  now?: number;
  quotaPolicy?: QuotaPolicy;
  policy?: RankingPolicy;
  ledger?: TurnLedger;
  ledgerKey?: string;
  persist?: boolean;
}

type Step = (name: string, suitable: (candidate: CandidateTrace) => boolean, detail?: string) => void;

function filter(options: Filters & { kind?: string | null }, current: () => CandidateTrace[], apply: Step): void {
  const set = (value: string | readonly string[] | undefined) => new Set(typeof value === "string" ? [value] : value);
  const excluded = set(options.excludeSeat);
  const vendors = set(options.excludeVendor);
  const authors = set(options.waveAuthors);
  apply("exclude-seat", (candidate) => !excluded.has(candidate.seat.key));
  const detailVendor = options.crossVendorJudge ? "Cross-vendor routing." : options.failover ? "Failover vendor exclusion." : undefined;
  apply("exclude-vendor", (candidate) => !vendors.has(candidate.seat.vendor), detailVendor);
  if (options.effort) apply("allowed-effort", (candidate) => candidate.seat.efforts.includes(options.effort!));
  const nonAuthors = current().filter((candidate) => !authors.has(candidate.seat.key));
  const avoidAuthors = (options.role === "review" || options.kind === "review") && authors.size
    && nonAuthors.some((candidate) => candidate.quota.tier !== "held");
  apply("avoid-wave-authors", (candidate) => !avoidAuthors || !authors.has(candidate.seat.key));
  apply("held-quota", (candidate) => candidate.quota.tier !== "held");
  const families = set([...set(options.avoidModelFamily)].map(inferModelFamily));
  if (families.size) apply("avoid-model-family", (candidate) => !families.has(inferModelFamily(candidate.seat)));
}

function pipeline(options: RankOptions) {
  const { catalog, kind = null, probabilities, quotaSnapshots, quotaPolicy = DEFAULT_QUOTA_POLICY, now } = options;
  const candidates = options.seats.map((seat): CandidateTrace => {
    const entry = catalogEntry(catalog, seat.model);
    const snapshot = quotaSnapshots && Object.hasOwn(quotaSnapshots, seat.quotaPool) ? quotaSnapshots[seat.quotaPool] : undefined;
    return {
      seat, capability: expectedCapability(entry, probabilities, kind, catalog.kinds), price: entry?.price ?? null,
      quota: summarizeStanding(seat.quotaPool, seat.model, snapshot, quotaPolicy, now), eligible: true,
    };
  });
  if (!candidates.length) throw new Error("At least one seat is required.");
  let active = candidates;
  const steps: RankStepTrace[] = [];
  const apply: Step = (name, suitable, detail) => {
    const next = active.filter(suitable);
    if (!next.length || next.length === active.length) {
      steps.push({ name, status: "skipped", kept: active.map((candidate) => candidate.seat.key), removed: [],
        detail: !next.length ? [detail, "The step would remove every candidate."].filter(Boolean).join(" ") : detail });
      return;
    }
    const survivors = new Set(next);
    const removed = active.filter((candidate) => !survivors.has(candidate));
    for (const candidate of removed) {
      candidate.eligible = false;
      candidate.excludedBy = name;
    }
    steps.push({ name, status: "applied", kept: next.map((candidate) => candidate.seat.key), removed: removed.map((candidate) => candidate.seat.key), detail });
    active = next;
  };
  const current = () => active;
  filter(options, current, apply);
  return { candidates, steps, current, apply };
}

export function filterCandidates(options: RankOptions) {
  const { candidates, steps, current } = pipeline(options);
  return { eligible: current(), candidates, steps };
}

export function rankCandidates(options: RankOptions): {
  picked: NormalizedSeat; rule: RouteRule; candidates: CandidateTrace[]; steps: RankStepTrace[];
} {
  const { policy = DEFAULT_RANKING_POLICY } = options;
  const { candidates, steps, current, apply } = pipeline(options);
  const unknownKind = options.degraded === true && options.kind == null;
  const tolerance = unknownKind ? policy.fallbackCapabilityTolerance : policy.capabilityTieTolerance;
  const gap = unknownKind ? Math.max(tolerance, policy.quotaReliefCapabilityGap) : policy.quotaReliefCapabilityGap;
  const best = Math.max(...current().map((candidate) => candidate.capability));
  const floor = Math.max(best - gap, best >= policy.minQualifiedCapability ? policy.minQualifiedCapability : -Infinity);
  // Rotating families count as equals within the tie tolerance, or any share of a family's weakest kind would end its turns.
  const slack = options.diversifyFamily ? tolerance : 0;
  apply("capability-floor", (candidate) => candidate.capability >= floor - slack);

  const healthy = (candidate: CandidateTrace) => candidate.quota.tier === "healthy" || candidate.quota.tier === "unknown";
  const surplus = (candidate: CandidateTrace) => candidate.quota.tier === "surplus" && candidate.capability >= best - policy.surplusCapabilityGap;
  const inTopBand = (candidate: CandidateTrace) => candidate.capability >= best - tolerance;
  if (current().some(surplus)) {
    apply("quota-tier", surplus, "Spend surplus allowance before it expires.");
  } else if (current().some((candidate) => healthy(candidate) && inTopBand(candidate))) {
    apply("quota-tier", (candidate) => healthy(candidate) && inTopBand(candidate), "Keep healthy or unknown pools in the top capability band.");
  } else if (current().some(healthy)) {
    apply("quota-tier", () => true, "The top capability band is under quota pressure.");
    apply("quota-relief", healthy, "Prefer a qualified pool with less quota pressure.");
  } else {
    apply("quota-tier", () => true, "Qualified pools are under quota pressure.");
  }

  const groupBest = Math.max(...current().map((candidate) => candidate.capability));
  apply("capability", (candidate) => candidate.capability >= groupBest - tolerance);

  const priceOf = (candidate: CandidateTrace) => candidate.seat.billingModel === "free" ? 0 : candidate.price;
  const eligibleForPrice = (candidate: CandidateTrace) => policy.compareSubscriptionPrice || candidate.seat.billingModel !== "subscription";
  const metered = current().filter(eligibleForPrice);
  const pools = new Set(current().map((candidate) => candidate.quota.subscriptionKey));
  if (pools.size < 2 || metered.length < 2) {
    apply("price", () => true, pools.size < 2 ? "Seats share a quota pool." : "Subscription pools are balanced by quota.");
  } else if (metered.some((candidate) => candidate.seat.billingModel === "free")
      && metered.some((candidate) => candidate.seat.billingModel === "payg")) {
    apply("price", (candidate) => !eligibleForPrice(candidate) || priceOf(candidate) === 0, "Prefer free usage over paid requests.");
  } else if (metered.every((candidate) => priceOf(candidate) !== null)) {
    const least = Math.min(...metered.map((candidate) => priceOf(candidate)!));
    apply("price", (candidate) => !eligibleForPrice(candidate) || priceOf(candidate) === least);
  } else {
    apply("price", () => true, "Metered prices are incomplete.");
  }

  const ledger = options.ledger ?? new MemoryLedger();
  let ledgerKey = options.ledgerKey ?? options.role ?? "default";
  if (options.diversifyFamily) {
    const paces = new Map<string, number>();
    for (const { seat, quota } of current()) {
      const family = inferModelFamily(seat);
      paces.set(family, Math.max(paces.get(family) ?? 0, quota.pace));
    }
    if (paces.size > 1) {
      const family = ledger.pick(`${ledgerKey}:family`, [...paces.keys()], [...paces.values()], { persist: options.persist });
      apply("model-family", (candidate) => inferModelFamily(candidate.seat) === family, "Rotate across model families.");
      ledgerKey += `:family:${family}`;
    }
  }

  const groups = new Map<string, CandidateTrace[]>();
  for (const candidate of current()) {
    const key = candidate.quota.subscriptionKey;
    const group = groups.get(key) ?? [];
    group.push(candidate);
    groups.set(key, group);
  }
  const keys = [...groups.keys()];
  const weights = keys.map((key) => {
    const group = groups.get(key)!;
    group.sort((a, b) => (b.capability - a.capability) || (b.quota.pace - a.quota.pace));
    const weight = Math.min(4, Math.max(0.05, Math.min(...group.map((candidate) => candidate.quota.pace))));
    for (const [index, candidate] of group.entries()) candidate.weight = index === 0 ? weight : 0;
    return weight;
  });
  const tieRule = keys.length > 1 ? "quota" : "order";
  const selected = tieRule === "quota"
    ? ledger.pick(ledgerKey, keys, weights, { persist: options.persist })
    : keys[0];
  const picked = groups.get(selected)?.[0] ?? current()[0];
  const narrowed = current().length === 1;
  apply(tieRule, (candidate) => candidate === picked);
  const lastApplied = [...steps].reverse().find((step) => step.status === "applied")?.name as RouteRule | undefined;
  const rule: RouteRule = tieRule === "quota" ? "quota" : narrowed && lastApplied ? lastApplied : "order";
  return { picked: picked.seat, rule, candidates, steps };
}
