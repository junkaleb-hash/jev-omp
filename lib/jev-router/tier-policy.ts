import { normalizeSeat, validateSeat } from "./catalog.ts";
import type { Catalog, NormalizedSeat, ResolvedTierPolicy, SeatSpec, TierPolicy } from "./types.ts";

export const DEFAULT_RESERVATION_FLOOR = 0.15;
export const DEFAULT_PURE_BACKEND_THRESHOLD = 0.8;

// Roles that may step down to the light tier for trivial and scoped work.
export const LIGHT_TIER_ROLES: readonly string[] = [
  "main", "feature", "bugfix", "readonly", "research-1", "research-2", "research-3", "research-4", "swarm",
];
// Roles that inherit the tier logic but always stay on the main tier.
export const MAIN_TIER_ROLES: readonly string[] = ["review", "perf", "hillclimb", "judgment", "arena-judge"];
export const DEFAULT_TIER_ROLES: readonly string[] = [...LIGHT_TIER_ROLES, ...MAIN_TIER_ROLES];
// Cross-vendor roles: backendPrimary joins the main balance as a third vendor after author exclusion.
export const CROSS_VENDOR_TIER_ROLES: readonly string[] = ["review", "arena-judge"];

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
  reservationFloor: DEFAULT_RESERVATION_FLOOR,
  pureBackendThreshold: DEFAULT_PURE_BACKEND_THRESHOLD,
  tierRoles: DEFAULT_TIER_ROLES,
};

export function canStepDown(role: string | undefined): boolean {
  return role !== undefined && LIGHT_TIER_ROLES.includes(role);
}

export function isCrossVendorTierRole(role: string | undefined): boolean {
  return role !== undefined && CROSS_VENDOR_TIER_ROLES.includes(role);
}

const invalid = (what: string): Error => new Error(`Invalid tier policy: ${what}.`);
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

function share(value: unknown, field: string, fallback: number, allowZero: boolean): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value > 1 || (allowZero ? value < 0 : value <= 0)) {
    throw invalid(`${field} must be a number ${allowZero ? "from 0" : "above 0"} up to 1`);
  }
  return value;
}

// Parses a caller-supplied tier policy once at the boundary. Seats that appear in several places
// (backendFallback is usually also a primary seat) must be identical, so each key names one seat.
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
  const roles = value.tierRoles === undefined ? DEFAULT_TIER_ROLES : value.tierRoles;
  if (!Array.isArray(roles) || roles.some((role) => typeof role !== "string" || !role.trim())) {
    throw invalid("tierRoles must be an array of role names");
  }
  return {
    primary, backendPrimary, backendFallback, light, uncensored,
    reservationFloor: share(value.reservationFloor, "reservationFloor", DEFAULT_RESERVATION_FLOOR, true),
    pureBackendThreshold: share(value.pureBackendThreshold, "pureBackendThreshold", DEFAULT_PURE_BACKEND_THRESHOLD, false),
    tierRoles: new Set(roles),
  };
}

// Main-tier seats in their static order: backendPrimary, then primary, with backendFallback folded in.
export function mainTierSeats(policy: ResolvedTierPolicy): NormalizedSeat[] {
  const seats = [policy.backendPrimary, ...policy.primary, policy.backendFallback].filter((item): item is NormalizedSeat => item !== null);
  return [...new Map(seats.map((item) => [item.key, item])).values()];
}
