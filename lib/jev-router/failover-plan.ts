import { DEFAULT_CATALOG, isAllowedModelSeat, normalizeSeat } from "./catalog.ts";
import type { ReceiptVerdict } from "./receipt-judge.ts";
import type { SeatSpec } from "./types.ts";

export interface FailoverInput {
  verdict: Extract<ReceiptVerdict, "policy_refusal" | "transport_or_empty">;
  tried: readonly SeatSpec[];
  cloud: readonly SeatSpec[];
}

export type FailoverPlan =
  | { action: "failover_cloud"; hop: 1 | 2; chain: string[] }
  | { action: "stop"; hop: number; reason: "transport_exhausted" | "cloud_exhausted" | "no_cloud_seat" };

export function planFailoverHop({ verdict, tried, cloud }: FailoverInput): FailoverPlan {
  const hop = tried.length;
  if (hop === 0) throw new Error("tried must name the seat that produced the receipt.");
  if (hop > 2) return { action: "stop", hop, reason: verdict === "transport_or_empty" ? "transport_exhausted" : "cloud_exhausted" };

  const normalizedTried = tried.map((seat) => normalizeSeat(seat, DEFAULT_CATALOG));
  const excludeSeat = new Set(normalizedTried.map(({ key }) => key));
  const excludeVendor = hop === 2 ? new Set(normalizedTried.map(({ vendor }) => vendor)) : new Set<string>();
  const remaining = cloud
    .map((seat) => normalizeSeat(seat, DEFAULT_CATALOG))
    .filter((seat) => !excludeSeat.has(seat.key) && isAllowedModelSeat(seat));
  const chain = [...new Set([
    ...remaining.filter(({ vendor }) => !excludeVendor.has(vendor)),
    ...remaining.filter(({ vendor }) => excludeVendor.has(vendor)),
  ].map(({ key }) => key))];
  if (!chain.length) return { action: "stop", hop, reason: "no_cloud_seat" };
  return { action: "failover_cloud", hop: hop as 1 | 2, chain };
}
