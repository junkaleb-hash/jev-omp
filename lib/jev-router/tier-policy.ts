import { normalizeSeat, validateSeat } from "./catalog.ts";
import type { Catalog, NormalizedSeat, ResolvedTierPolicy, SeatSpec, TierPolicy } from "./types.ts";

/** A fresh quota window at or below this remaining share makes an account tight. */
export const DEFAULT_RESERVATION_FLOOR = 0.15;

const efforts = ["low", "medium", "high", "xhigh"];
const opus: SeatSpec = { agent: "claude", model: "claude-opus-5-5", label: "Opus 5.5", efforts };
const neon: SeatSpec = { agent: "antigravity", model: "gemini-4-neon", label: "Neon", efforts };
const sol: SeatSpec = { agent: "codex", model: "gpt-6.2-sol", label: "Sol", efforts };

export const DEFAULT_TIER_POLICY: TierPolicy = {
  mainTier: { primary: [opus, neon], backendPrimary: sol, backendFallback: neon },
  lightTier: [
    { agent: "claude", model: "claude-sonnet-5-5", label: "Sonnet 5.5", efforts },
    { agent: "antigravity", model: "gemini-4-hydrogen", label: "Hydrogen", efforts },
  ],
  uncensoredFallback: [
    { agent: "pi", model: "server123/qwen4-35b-uncensored", label: "Qwen4 35B uncensored", vendor: "local", efforts: ["low", "medium", "high"] },
    { agent: "pi", model: "colab-g4/qwen3.8-27b-uncensored", label: "Qwen3.8 27B uncensored", vendor: "local", efforts: ["low", "medium", "high"] },
  ],
};

const invalid = (what: string): Error => new Error(`Invalid tier policy: ${what}.`);
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** Older policies carry routing settings that failover planning ignores; they are still checked so bad input fails the same way. */
function checkLegacyFields(value: Record<string, unknown>): void {
  for (const [field, allowZero] of [["reservationFloor", true], ["pureBackendThreshold", false]] as const) {
    const share = value[field];
    if (share !== undefined && (typeof share !== "number" || !Number.isFinite(share) || share > 1 || (allowZero ? share < 0 : share <= 0))) {
      throw invalid(`${field} must be a number ${allowZero ? "from 0" : "above 0"} up to 1`);
    }
  }
  const roles = value.tierRoles;
  if (roles !== undefined && (!Array.isArray(roles) || roles.some((role) => typeof role !== "string" || !role.trim()))) {
    throw invalid("tierRoles must be an array of role names");
  }
}

/** A seat key may appear in multiple fields if its normalized definitions match. */
export function parseTierPolicy(value: unknown, catalog: Catalog): ResolvedTierPolicy {
  if (!isObject(value) || !isObject(value.mainTier)) throw invalid("mainTier is required");
  const registry = new Map<string, NormalizedSeat>();
  const seat = (raw: unknown, field: string): NormalizedSeat => {
    if (!isObject(raw)) throw invalid(`${field} must be a seat`);
    validateSeat(raw as unknown as SeatSpec);
    const normalized = normalizeSeat(raw as unknown as SeatSpec, catalog);
    const known = registry.get(normalized.key);
    if (known && JSON.stringify(known) !== JSON.stringify(normalized)) throw invalid(`seats sharing the key ${normalized.key} must be identical`);
    registry.set(normalized.key, known ?? normalized);
    return known ?? normalized;
  };
  const list = (raw: unknown, field: string, required: boolean): NormalizedSeat[] => {
    if (raw === undefined && !required) return [];
    if (!Array.isArray(raw) || (required && !raw.length)) throw invalid(`${field} must be ${required ? "a non-empty" : "an"} array of seats`);
    const seats = raw.map((item, index) => seat(item, `${field}[${index}]`));
    if (new Set(seats.map((item) => item.key)).size !== seats.length) throw invalid(`${field} lists a seat twice`);
    return seats;
  };
  const { mainTier } = value;
  const primary = list(mainTier.primary, "mainTier.primary", true);
  const backendPrimary = mainTier.backendPrimary === undefined ? null : seat(mainTier.backendPrimary, "mainTier.backendPrimary");
  const backendFallback = mainTier.backendFallback === undefined ? null : seat(mainTier.backendFallback, "mainTier.backendFallback");
  const light = list(value.lightTier, "lightTier", false);
  const uncensored = list(value.uncensoredFallback, "uncensoredFallback", false);
  checkLegacyFields(value);
  return { primary, backendPrimary, backendFallback, light, uncensored };
}

/** Returns one seat per key in policy order: backend primary, primary seats, then backend fallback. */
export function mainTierSeats(policy: ResolvedTierPolicy): NormalizedSeat[] {
  const seats = [policy.backendPrimary, ...policy.primary, policy.backendFallback].filter((item): item is NormalizedSeat => item !== null);
  return [...new Map(seats.map((item) => [item.key, item])).values()];
}
