import { catalogEntry, expectedCapability, inferVendor } from "./catalog.ts";
import { tierReason } from "./copy-zh.ts";
import { pickTierEffort } from "./tier-effort.ts";
import { tierHealth } from "./tier-health.ts";
import { canStepDown, isCrossVendorTierRole, mainTierSeats } from "./tier-policy.ts";
import type { QuotaPolicy } from "./quota/types.ts";
import type {
  CandidateTrace, Catalog, DecisionDetails, DecisionState, NormalizedSeat, RankStepTrace,
  ResolvedTierPolicy, RouteRequest, RouteRule, ShadowChoice,
} from "./types.ts";

export type TierAssessment = Pick<DecisionDetails, "kind" | "kindDistribution" | "difficulty" | "classification"> & DecisionState;

interface TierOptions {
  policy: ResolvedTierPolicy;
  request: RouteRequest;
  catalog: Catalog;
  quotaPolicy: QuotaPolicy;
  quota: DecisionDetails["quota"];
  now: number;
  assessment: TierAssessment;
}

type TierCandidate = CandidateTrace & { health: ReturnType<typeof tierHealth> };
type FilterRule = "exclude-seat" | "exclude-vendor" | "avoid-wave-authors" | "hard-unavailable" | "allowed-effort";

const keys = (candidates: readonly TierCandidate[]) => candidates.map(({ seat }) => seat.key);
const asSet = (value: string | readonly string[] | undefined) => new Set(typeof value === "string" ? [value] : value);

export function tierUniverse(policy: ResolvedTierPolicy): NormalizedSeat[] {
  return [...new Set([...policy.light, ...mainTierSeats(policy)])];
}

function filters(request: RouteRequest, universe: readonly NormalizedSeat[]) {
  const excluded = asSet(request.excludeSeat);
  const vendors = asSet(request.excludeVendor);
  const authors = new Set(request.role === "review" ? request.waveAuthors : undefined);
  const authorVendors = new Set([...authors].flatMap((key) => {
    const registered = universe.find((seat) => seat.key === key);
    if (registered) return [registered.vendor];
    const separator = key.indexOf(":");
    return separator > 0 && separator < key.length - 1
      ? [inferVendor({ agent: key.slice(0, separator), model: key.slice(separator + 1) })] : [];
  }));
  const predicates: [FilterRule, (candidate: TierCandidate) => boolean][] = [
    ["exclude-seat", ({ seat }) => !excluded.has(seat.key)],
    ["exclude-vendor", ({ seat }) => !vendors.has(seat.vendor)],
    ["avoid-wave-authors", ({ seat }) => !authors.has(seat.key) && !authorVendors.has(seat.vendor)],
    ["hard-unavailable", ({ health }) => !health.hardUnavailable],
  ];
  const { effort } = request;
  if (effort !== undefined) predicates.push(["allowed-effort", ({ seat }) => seat.efforts.includes(effort)]);
  return predicates;
}

function backendShare(assessment: TierAssessment, role: string | undefined, threshold: number): number | null {
  const { kind, kindDistribution: probabilities } = assessment;
  if (!kind || !probabilities || (probabilities.frontend ?? 0) >= 0.15) return null;
  const backend = probabilities.backend ?? 0;
  if (kind === "backend" && backend >= threshold) return backend;
  const combined = backend + (probabilities.debug ?? 0);
  return role === "bugfix" && combined >= threshold ? combined : null;
}

export function selectTier(options: TierOptions) {
  const { policy, request, catalog, quota, quotaPolicy, now, assessment } = options;
  const universe = tierUniverse(policy);
  const candidates = universe.map((seat): TierCandidate => {
    const { byPool } = quota;
    const snapshot = Object.hasOwn(byPool, seat.quotaPool) ? byPool[seat.quotaPool] : undefined;
    const health = tierHealth(seat, snapshot, quotaPolicy, now, policy.reservationFloor);
    const entry = catalogEntry(catalog, seat.model);
    return {
      seat, health, quota: health.quota, price: entry?.price ?? null, eligible: true,
      capability: expectedCapability(entry, assessment.kindDistribution, assessment.kind, catalog.kinds),
    };
  });

  const difficulty = assessment.difficulty ?? "substantial";
  const stepZero = filters(request, universe);
  const useLight = canStepDown(request.role) && request.failover !== true
    && (difficulty === "trivial" || difficulty === "scoped")
    && candidates.some((candidate) => policy.light.includes(candidate.seat) && stepZero.every(([, keep]) => keep(candidate)));
  const tierUsed = useLight ? "light" : "main";
  const tierSeats = useLight ? policy.light : mainTierSeats(policy);
  const tierOrder = new Map(tierSeats.map((seat, index) => [seat, index]));

  let active = candidates;
  const steps: RankStepTrace[] = [];
  const narrow = (name: string, next: TierCandidate[], detail?: string) => {
    const removed = active.filter((candidate) => !next.includes(candidate));
    for (const candidate of removed) {
      candidate.eligible = false;
      candidate.excludedBy = name;
    }
    steps.push({ name, status: removed.length || name === "tier" ? "applied" : "skipped", kept: keys(next), removed: keys(removed), detail });
    active = next;
  };

  let filterRule: FilterRule | undefined;
  const crossVendorRole = isCrossVendorTierRole(request.role);
  let primaryCrossVendorExcluded = false;
  for (const [name, keep] of stepZero) {
    const next = active.filter(keep);
    if (!next.some(({ seat }) => tierOrder.has(seat))) {
      if (name === "allowed-effort") throw new Error("Requested effort is not allowed by any eligible seat.");
      narrow(name, active, "The step would remove every candidate in the selected tier.");
    } else {
      if (active.some((candidate) => tierOrder.has(candidate.seat) && !next.includes(candidate))) filterRule = name;
      if (crossVendorRole && (name === "exclude-vendor" || name === "avoid-wave-authors")
        && candidates.some((candidate) => policy.primary.includes(candidate.seat) && !keep(candidate))) {
        primaryCrossVendorExcluded = true;
      }
      narrow(name, next);
    }
  }
  const inTier = active.filter(({ seat }) => tierOrder.has(seat))
    .sort((a, b) => tierOrder.get(a.seat)! - tierOrder.get(b.seat)!);
  narrow("tier", inTier, `Selected the ${tierUsed} tier.`);

  const share = backendShare(assessment, request.role, policy.pureBackendThreshold);
  const primary = candidates.find(({ seat }) => seat === policy.backendPrimary);
  const backendExcludedBy = primary?.excludedBy;
  let solTightFallback = false;
  let surplusSprint = false;
  let rule: RouteRule;
  let group = inTier;
  if (!useLight && share !== null) {
    const chain = [...new Set([policy.backendPrimary, policy.backendFallback, ...policy.primary])]
      .flatMap((seat) => inTier.filter((candidate) => candidate.seat === seat));
    const alternatives = chain.filter((candidate) => candidate !== primary);
    const preferred = primary && inTier.includes(primary) && (!primary.health.tight || !alternatives.length);
    const picked = preferred ? primary : alternatives[0];
    rule = preferred ? "pure-backend" : "backend-fallback";
    solTightFallback = !preferred && (backendExcludedBy === "hard-unavailable"
      || (backendExcludedBy === undefined && primary?.health.tight === true));
    narrow(rule, [picked]);
  } else {
    if (!useLight) {
      const primaryGroup = inTier.filter(({ seat }) => policy.primary.includes(seat)
        || (primaryCrossVendorExcluded && seat === policy.backendPrimary));
      group = primaryGroup.length ? primaryGroup : inTier;
      narrow("primary-group", group);
    }
    const healthy = group.filter(({ health }) => !health.tight);
    const surplus = healthy.filter(({ quota }) => quota.tier === "surplus");
    const preferred = surplus.length ? surplus : healthy;
    if (healthy.length === 0) {
      const best = group.reduce((a, b) => (b.health.remaining ?? -Infinity) > (a.health.remaining ?? -Infinity) ? b : a);
      rule = "highest-remaining";
      narrow(rule, [best]);
    } else {
      surplusSprint = surplus.length > 0 && surplus.length < group.length;
      narrow("quota-tier", preferred, surplus.length ? "Spend surplus allowance before it expires." : undefined);
      rule = preferred.length > 1 ? "quota" : preferred.length < group.length ? "quota-tier" : filterRule ?? "order";
    }
  }
  return {
    ...options, tierUsed, share, difficulty, primary, backendExcludedBy, solTightFallback, surplusSprint, group, rule, candidates, steps, finalists: active,
  } as const;
}

export function finishTierSelection(selection: ReturnType<typeof selectTier>, pickedKey?: string): ShadowChoice {
  const { finalists, request, tierUsed, assessment, rule, group, difficulty, primary, share, solTightFallback, quota } = selection;
  const picked = finalists.find(({ seat }) => seat.key === pickedKey) ?? finalists[0];
  const { seat } = picked;
  const effort = pickTierEffort(seat.efforts, difficulty, request.effort);
  const candidates = selection.candidates.map(({ health: _health, ...candidate }): CandidateTrace => {
    if (rule !== "quota" || !candidate.eligible) return candidate;
    return candidate.seat === seat ? { ...candidate, weight: candidate.quota.pace }
      : { ...candidate, eligible: false, excludedBy: "quota", weight: candidate.quota.pace };
  });
  const steps = rule === "quota" ? [...selection.steps, {
    name: rule, status: "applied" as const, kept: [seat.key], removed: keys(finalists.filter((candidate) => candidate !== picked)),
  }] : selection.steps;
  return {
    ...assessment, tierUsed, pureBackend: share !== null, solTightFallback, seat, effort,
    allowedEfforts: seat.efforts, rule, quota, candidates, steps,
    reason: tierReason({
      tierUsed, difficulty, kind: assessment.kind, difficultyAccepted: assessment.difficulty !== null,
      degradedReasons: assessment.degradedReasons, failover: request.failover === true,
      backendShare: share, backendPrimary: primary?.seat ?? null, backendExcludedBy: selection.backendExcludedBy,
      backendFallback: selection.policy.backendFallback,
      backendTight: primary?.health.tight ?? false, reservationFloor: selection.policy.reservationFloor,
      group: group.map(({ seat }) => seat), seat, effort, rule, surplusSprint: selection.surplusSprint,
    }),
    summary: `Selected ${seat.key} (${assessment.source}; ${tierUsed} tier).`,
  };
}
