import { inferQuotaPool, modelLookupKey, normalizeSeat, validateSeat } from "./catalog.ts";
import { isCoolingDown, primaryWindows, summarizeStanding } from "./quota/balance.ts";
import type { QuotaPolicy, QuotaSnapshot } from "./quota/types.ts";
import { mainTierSeats } from "./tier-policy.ts";
import { DEFAULT_SEAT_FALLBACK_THRESHOLD } from "./types.ts";
import type {
  Catalog, DecisionDetails, NormalizedSeat, ResolvedTierPolicy, RouteRequest, SeatFallbackApplication, SeatSpec,
} from "./types.ts";
import { matchWaveAuthors } from "./wave-authors.ts";

interface FallbackConfig {
  chains: ReadonlyMap<string, readonly SeatSpec[]>;
  threshold: number;
}

export function parseSeatFallbacks(
  map?: unknown, threshold: unknown = DEFAULT_SEAT_FALLBACK_THRESHOLD,
): FallbackConfig {
  if (map !== undefined && (!map || typeof map !== "object" || Array.isArray(map))) {
    throw new Error("Seat fallback map must be an object.");
  }
  if (typeof threshold !== "number" || !(threshold > 0 && threshold <= 1)) {
    throw new Error("Seat fallback threshold must be above 0 and at most 1.");
  }
  const chains = new Map<string, readonly SeatSpec[]>();
  for (const [primary, value] of Object.entries(map ?? {})) {
    const chain: readonly SeatSpec[] = Array.isArray(value) ? value : [value];
    if (!chain.length) continue;
    chains.set(primary, Array.from(chain, (seat) => {
      validateSeat(seat);
      return { ...seat, efforts: seat.efforts && [...seat.efforts] };
    }));
  }
  return { chains, threshold };
}

export function seatExhaustion(
  seat: NormalizedSeat, snapshot: QuotaSnapshot | undefined, quotaPolicy: QuotaPolicy, now: number,
  threshold = DEFAULT_SEAT_FALLBACK_THRESHOLD,
): { exhausted: true; reason: "cooldown" | "exhausted"; remaining: number }
  | { exhausted: false; reason: null; remaining: number | null } {
  if (isCoolingDown(snapshot, now)) return { exhausted: true, reason: "cooldown", remaining: 0 };
  const { stale, windows } = summarizeStanding(seat.quotaPool, seat.model, snapshot, quotaPolicy, now, { exhaustedAt: threshold });
  const primary = primaryWindows(windows);
  const remaining = stale || !primary.length ? null : Math.min(...primary.map((window) => window.remaining));
  return remaining !== null && remaining <= threshold
    ? { exhausted: true, reason: "exhausted", remaining }
    : { exhausted: false, reason: null, remaining };
}

export function fallbackQuotaPools(seats: readonly NormalizedSeat[], config: FallbackConfig): string[] {
  return seats.flatMap((seat) => {
    const chain = config.chains.get(seat.key);
    return chain ? [seat.quotaPool, ...chain.map(inferQuotaPool)] : [];
  });
}

interface FallbackContext {
  config: FallbackConfig;
  catalog: Catalog;
  quotaPolicy: QuotaPolicy;
  quota: DecisionDetails["quota"];
  now: number;
  request: Pick<RouteRequest, "excludeSeat" | "excludeVendor" | "effort" | "role" | "waveAuthors">;
}

function authorsAcrossChannels(
  waveAuthors: readonly string[], known: readonly NormalizedSeat[], chainSeats: readonly NormalizedSeat[],
): string[] {
  const models = new Set(waveAuthors.map((key) =>
    modelLookupKey(known.find((seat) => seat.key === key)?.model ?? key.slice(key.indexOf(":") + 1))));
  return [...new Set([...waveAuthors, ...chainSeats.filter(({ model }) => models.has(modelLookupKey(model))).map(({ key }) => key)])];
}

export function applySeatFallbacks(
  seats: readonly NormalizedSeat[], context: FallbackContext, reserved: readonly NormalizedSeat[] = [],
) {
  const { config: { chains, threshold }, catalog, now, quota, quotaPolicy, request } = context;
  const standIns = new Map(seats.flatMap((seat) => {
    const chain = chains.get(seat.key);
    return chain ? [[seat, chain.map((spec) => normalizeSeat({ ...spec, efforts: spec.efforts ?? seat.efforts }, catalog))] as const] : [];
  }));
  const authorSeats = [...seats, ...reserved, ...[...standIns.values()].flat()];
  const waveAuthors = request.waveAuthors && authorsAcrossChannels(request.waveAuthors, authorSeats, [...standIns].flat(2));
  const authored = matchWaveAuthors(request.role === "review" ? waveAuthors : undefined, authorSeats);
  const excluded = new Set([request.excludeSeat ?? []].flat());
  const vendors = new Set([request.excludeVendor ?? []].flat());
  const occupied = new Set([...seats, ...reserved].map((seat) => seat.key));
  const applications: SeatFallbackApplication[] = [];
  const exhaustion = (seat: NormalizedSeat) => seatExhaustion(
    seat, Object.hasOwn(quota.byPool, seat.quotaPool) ? quota.byPool[seat.quotaPool] : undefined, quotaPolicy, now, threshold,
  );
  const replaced = seats.map((seat) => {
    const chain = standIns.get(seat);
    if (!chain) return seat;
    const status = exhaustion(seat);
    if (!status.exhausted) return seat;
    const standIn = chain.find((candidate) => !occupied.has(candidate.key)
      && !excluded.has(candidate.key) && !vendors.has(candidate.vendor) && !authored(candidate)
      && (request.effort === undefined || candidate.efforts.includes(request.effort))
      && !exhaustion(candidate).exhausted);
    if (!standIn) return seat;
    occupied.add(standIn.key);
    applications.push({ from: seat.key, to: standIn.key, reason: status.reason, remaining: status.remaining, threshold });
    return standIn;
  });
  return { seats: replaced, applications, waveAuthors, authorSeats };
}

export function applyTierSeatFallbacks(policy: ResolvedTierPolicy, context: FallbackContext) {
  const originals = [...new Set([...mainTierSeats(policy), ...policy.light])];
  const result = applySeatFallbacks(originals, context, policy.uncensored);
  const replacements = new Map(originals.map((seat, index) => [seat, result.seats[index]]));
  const swap = (seat: NormalizedSeat) => replacements.get(seat) ?? seat;
  return {
    ...result,
    policy: {
      ...policy,
      primary: policy.primary.map(swap),
      backendPrimary: policy.backendPrimary && swap(policy.backendPrimary),
      backendFallback: policy.backendFallback && swap(policy.backendFallback),
      light: policy.light.map(swap),
    },
  };
}

export function withSeatFallbackTrace<T extends DecisionDetails>(
  choice: T, seats: readonly NormalizedSeat[], applications: readonly SeatFallbackApplication[],
): T {
  const detail = applications.map(({ from, to, reason, remaining }) =>
    `${from} → ${to} (${reason === "cooldown" ? "cooldown" : `${Math.round((remaining ?? 0) * 10000) / 100}% remaining`})`,
  ).join("; ");
  const applied = applications.length > 0;
  return {
    ...choice,
    rule: applied && seats.length === 1 ? "seat-fallback" : choice.rule,
    seatFallback: applications.find(({ to }) => to === choice.seat.key) ?? null,
    seatFallbacks: applications,
    steps: [{
      name: "seat-fallback",
      status: applied ? "applied" : "skipped",
      kept: seats.map(({ key }) => key),
      removed: applications.map(({ from }) => from),
      detail: applied ? detail : undefined,
    }, ...choice.steps],
    summary: applied ? `${choice.summary} Seat fallback: ${detail}.` : choice.summary,
  };
}
