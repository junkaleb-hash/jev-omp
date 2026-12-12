import { isCoolingDown, summarizeStanding } from "./quota/balance.ts";
import type { QuotaPolicy, QuotaSnapshot } from "./quota/types.ts";
import type { NormalizedSeat } from "./types.ts";

const UNAVAILABLE_AT = 0.05;

export function tierHealth(
  seat: NormalizedSeat, snapshot: QuotaSnapshot | undefined, quotaPolicy: QuotaPolicy, now: number, reservationFloor: number,
) {
  const quota = summarizeStanding(seat.quotaPool, seat.model, snapshot, quotaPolicy, now, { exhaustedAt: UNAVAILABLE_AT, reservationFloor });
  const remaining = quota.stale || quota.windows.length === 0
    ? null : Math.min(...quota.windows.map((window) => window.remaining));
  const hardUnavailable = isCoolingDown(snapshot, now) || (remaining !== null && remaining <= UNAVAILABLE_AT);
  const tight = hardUnavailable || (!quota.stale && (quota.tier === "held" || quota.tier === "tight"
    || quota.windows.some((window) => window.remaining <= reservationFloor)));
  return { quota, remaining, hardUnavailable, tight };
}
