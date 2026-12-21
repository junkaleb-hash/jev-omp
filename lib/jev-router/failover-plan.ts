import { DEFAULT_CATALOG, inferVendor, normalizeSeat, seatKey } from "./catalog.ts";
import type { ReceiptVerdict } from "./receipt-judge.ts";
import { DEFAULT_PURE_BACKEND_THRESHOLD, DEFAULT_RESERVATION_FLOOR, mainTierSeats } from "./tier-policy.ts";
import type { NormalizedSeat, ResolvedTierPolicy, SeatSpec } from "./types.ts";

export interface FailoverInput {
  verdict: ReceiptVerdict;
  tried: readonly (SeatSpec | string)[];
  policy: ResolvedTierPolicy;
  pureBackend?: boolean;
  unavailable?: readonly string[];
}

export type FailoverPlan =
  | { action: "accept" | "pass_through"; hop: 0 }
  | { action: "failover_cloud"; hop: 1 | 2; route: { excludeSeat: string[]; excludeVendor: string[]; failover: true }; chain: string[] }
  | { action: "failover_uncensored"; hop: 3; seat: NormalizedSeat; chain: string[] }
  | { action: "stop"; hop: number; reason: "transport_exhausted" | "refusal_exhausted" | "no_cloud_seat" | "no_uncensored_seat" };

/** A policy whose cloud seats are exactly `cloud`, in order, with `uncensored` as the only third-hop seats. */
export function relayPolicy(cloud: readonly SeatSpec[], uncensored: readonly SeatSpec[]): ResolvedTierPolicy {
  const normalize = (seat: SeatSpec) => normalizeSeat(seat, DEFAULT_CATALOG);
  return {
    primary: cloud.map(normalize), backendPrimary: null, backendFallback: null, light: [], uncensored: uncensored.map(normalize),
    reservationFloor: DEFAULT_RESERVATION_FLOOR, pureBackendThreshold: DEFAULT_PURE_BACKEND_THRESHOLD, tierRoles: new Set(),
  };
}

function triedVendor(seat: SeatSpec | string, key: string, vendors: ReadonlyMap<string, string>): string | undefined {
  const vendor = vendors.get(key);
  if (vendor !== undefined) return vendor;
  if (typeof seat !== "string") return inferVendor(seat);
  const colon = key.indexOf(":");
  if (colon > 0 && colon < key.length - 1) {
    return inferVendor({ agent: key.slice(0, colon), model: key.slice(colon + 1) });
  }
  return undefined;
}

export function planFailoverHop({ verdict, tried, policy, pureBackend, unavailable = [] }: FailoverInput): FailoverPlan {
  const hop = tried.length;
  if (hop === 0) throw new Error("tried must name the seat that produced the receipt.");
  if (verdict === "deliverable") return { action: "accept", hop: 0 };
  if (verdict === "legitimate_blocker") return { action: "pass_through", hop: 0 };
  if (verdict === "transport_or_empty" && hop > 2) return { action: "stop", hop, reason: "transport_exhausted" };
  if (hop > 3) return { action: "stop", hop, reason: "refusal_exhausted" };

  const excludeSeat = tried.map((seat) => typeof seat === "string" ? seat : seatKey(seat));
  const excluded = new Set([...excludeSeat, ...unavailable]);
  if (hop === 3) {
    const remaining = policy.uncensored.filter(({ key }) => !excluded.has(key));
    if (!remaining.length) return { action: "stop", hop, reason: "no_uncensored_seat" };
    return { action: "failover_uncensored", hop, seat: remaining[0], chain: remaining.map(({ key }) => key) };
  }

  const excludeVendor = new Set<string>();
  if (hop === 2) {
    const seats = [...mainTierSeats(policy), ...policy.light, ...policy.uncensored];
    const vendors = new Map(seats.map(({ key, vendor }) => [key, vendor]));
    for (const [index, seat] of tried.entries()) {
      const vendor = triedVendor(seat, excludeSeat[index], vendors);
      if (vendor !== undefined) excludeVendor.add(vendor);
    }
  }
  const order = pureBackend
    ? [policy.backendPrimary, policy.backendFallback, ...policy.primary]
    : [...policy.primary, policy.backendPrimary, policy.backendFallback];
  const remaining = order.filter((seat): seat is NormalizedSeat => seat !== null && !excluded.has(seat.key));
  const chain = [
    ...remaining.filter(({ vendor }) => !excludeVendor.has(vendor)),
    ...remaining.filter(({ vendor }) => excludeVendor.has(vendor)),
  ].map(({ key }) => key);
  if (!chain.length) return { action: "stop", hop, reason: "no_cloud_seat" };
  return { action: "failover_cloud", hop, route: { excludeSeat: [...excluded], excludeVendor: [...excludeVendor], failover: true }, chain: [...new Set(chain)] };
}
