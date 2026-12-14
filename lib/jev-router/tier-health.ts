import { isCoolingDown, primaryWindows, summarizeStanding } from "./quota/balance.ts";
import type { QuotaPolicy, QuotaSnapshot } from "./quota/types.ts";
import type { NormalizedSeat } from "./types.ts";

const UNAVAILABLE_AT = 0.05;

export function tierHealth(
  seat: NormalizedSeat, snapshot: QuotaSnapshot | undefined, quotaPolicy: QuotaPolicy, now: number, reservationFloor: number,
) {
  const quota = summarizeStanding(seat.quotaPool, seat.model, snapshot, quotaPolicy, now, { exhaustedAt: UNAVAILABLE_AT, reservationFloor });
  const primary = primaryWindows(quota.windows);
  const remaining = quota.stale || primary.length === 0
    ? null : Math.min(...primary.map((window) => window.remaining));
  const hardUnavailable = isCoolingDown(snapshot, now) || (remaining !== null && remaining <= UNAVAILABLE_AT);
  const tight = hardUnavailable || (!quota.stale && (quota.tier === "held" || quota.tier === "tight"
    || (remaining !== null && remaining <= reservationFloor)));
  return { quota, remaining, hardUnavailable, tight };
}
