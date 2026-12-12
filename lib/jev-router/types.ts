import type { QuotaSnapshot, QuotaStandingSummary } from "./quota/types.ts";

export type BillingModel = "subscription" | "payg" | "free";
export interface SeatSpec {
  key?: string;
  agent: string;
  model: string;
  efforts?: readonly string[];
  vendor?: string;
  quotaPool?: string;
  billingModel?: BillingModel;
  label?: string;
  short?: string;
  channel?: string;
  mode?: "native" | "headless";
}

export type SeatFallbackMap = Readonly<Record<string, SeatSpec | readonly SeatSpec[]>>;
export const DEFAULT_SEAT_FALLBACK_THRESHOLD = 0.05;

export interface SeatFallbackApplication {
  from: string;
  to: string;
  reason: "cooldown" | "exhausted";
  remaining: number | null;
  threshold: number;
}

export interface ModelCatalogEntry {
  short?: string;
  capability: Record<string, number>;
  price: number | null;
  billingModel?: BillingModel;
}

export interface Catalog {
  kinds: Record<string, string>;
  difficulty: Record<string, string>;
  difficultyOrder?: readonly string[];
  defaultDifficulty?: string;
  models: Record<string, ModelCatalogEntry>;
}

export type DegradedCode = "no_judge_configured" | "missing_api_key" | "network_error" | "timeout" | "http_error" | "malformed_answer" | "low_signal" | "partial_answer";
export interface DegradedReason {
  code: DegradedCode;
  question?: string;
  message: string;
  detail?: string;
}

export type QuestionStatus = "clear" | "mixed" | "unusable" | "error" | "skipped";
export interface QuestionOutcome {
  asked: boolean;
  required: boolean;
  status: QuestionStatus;
  rawChoice: string | null;
  acceptedChoice: string | null;
  secondaryChoices: Array<{ choice: string; probability: number }>;
  confidence: number | null;
  topProbability: number | null;
  normalizedEntropy: number | null;
  probabilities: Record<string, number> | null;
  degradedReason: DegradedReason | null;
}

export type DecisionSource = "single" | "static" | "shadow" | "jev" | "jev-degraded" | "fallback";
export type DecisionState =
  | { source: Exclude<DecisionSource, "jev-degraded" | "fallback">; degraded: false; degradedReasons: [] }
  | { source: "jev-degraded" | "fallback"; degraded: true; degradedReasons: [DegradedReason, ...DegradedReason[]] };

export interface JudgeEndpoint {
  name: string;
  label?: string;
  url: string;
  model: string;
  apiKey: string;
  keySource?: string;
  urlSource?: string;
}

export interface JudgeAttempt {
  name: string;
  label: string;
  ok: boolean;
  ms: number;
  status?: number;
  errorCode?: DegradedCode;
  error?: string;
  retryAfterAt?: number;
}

export interface ClassificationPolicy {
  clearConfidence: number;
  minUsableConfidence: number;
  minTopProbability: number;
  maxNormalizedEntropy: number;
}

export interface RankingPolicy {
  capabilityTieTolerance: number;
  quotaReliefCapabilityGap: number;
  surplusCapabilityGap: number;
  minQualifiedCapability: number;
  fallbackCapabilityTolerance: number;
  compareSubscriptionPrice: boolean;
}

export type JevMode = "on" | "off" | "shadow";

export type TierName = "light" | "main" | "uncensored-fallback" | "fixed";

export interface TierPolicy {
  mainTier: {
    /** Seats in the main tier's default quota-balancing group. */
    primary: readonly SeatSpec[];
    /** Preferred main-tier seat for pure backend work. Tight quota defers to an eligible replacement. */
    backendPrimary?: SeatSpec;
    /** Tried before the primary list when the preferred pure backend seat is bypassed. */
    backendFallback?: SeatSpec;
  };
  /** Seats available to eligible roles for trivial or scoped work. */
  lightTier?: readonly SeatSpec[];
  /** Seats considered in order on the third retry after a refusal. */
  uncensoredFallback?: readonly SeatSpec[];
  /** A fresh quota window at or below this remaining share makes the pool tight. Defaults to 0.15. */
  reservationFloor?: number;
  /**
   * Minimum share for pure backend routing. Defaults to 0.80.
   * Requires backend as the accepted kind, except that bugfixes may use the combined backend and debug share.
   * A frontend share of 0.15 or more disqualifies either path.
   */
  pureBackendThreshold?: number;
  // Roles that inherit the tier logic. Default DEFAULT_TIER_ROLES.
  tierRoles?: readonly string[];
}

export interface ResolvedTierPolicy {
  primary: readonly NormalizedSeat[];
  backendPrimary: NormalizedSeat | null;
  backendFallback: NormalizedSeat | null;
  light: readonly NormalizedSeat[];
  uncensored: readonly NormalizedSeat[];
  reservationFloor: number;
  pureBackendThreshold: number;
  tierRoles: ReadonlySet<string>;
}

// Audit fields a tier-aware decision carries. Absent when the request had no tier policy.
export interface TierAudit {
  tierUsed: TierName;
  pureBackend: boolean;
  solTightFallback: boolean;
  // One plain Chinese line that explains the pick.
  reason: string;
}

export interface RouteRequest {
  brief: string;
  /** At least one seat is required unless the role is listed in the supplied tier policy. */
  seats?: readonly SeatSpec[];
  role?: string;
  /** Enables tiered routing for the roles listed in the policy. Other requests use the caller's seats. */
  tierPolicy?: TierPolicy;
  jevMode?: JevMode;
  seatFallbacks?: SeatFallbackMap;
  seatFallbackThreshold?: number;
  excludeSeat?: string | readonly string[];
  excludeVendor?: string | readonly string[];
  crossVendorJudge?: boolean;
  failover?: boolean;
  /** Soft preference for seat-list routing: avoids these model families unless only they remain. Tiered roles ignore it. */
  avoidModelFamily?: string | readonly string[];
  /** Soft preference for seat-list routing: rotates across model families between calls. Tiered roles ignore it. */
  diversifyFamily?: boolean;
  waveAuthors?: readonly string[];
  effort?: string;
  liveQuota?: boolean;
  persist?: boolean;
  ledgerKey?: string;
  quotaSnapshots?: Readonly<Record<string, QuotaSnapshot>>;
  now?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface NormalizedSeat extends SeatSpec {
  key: string;
  vendor: string;
  quotaPool: string;
  billingModel: BillingModel;
  efforts: readonly string[];
}

export interface CandidateTrace {
  seat: NormalizedSeat;
  capability: number;
  price: number | null;
  quota: QuotaStandingSummary;
  eligible: boolean;
  excludedBy?: string;
  weight?: number;
}

export interface RankStepTrace {
  name: string;
  status: "applied" | "skipped";
  kept: string[];
  removed: string[];
  detail?: string;
}

export type RouteRule =
  | "single"
  | "seat-fallback"
  | "static"
  | "exclude-seat"
  | "exclude-vendor"
  | "allowed-effort"
  | "avoid-wave-authors"
  | "held-quota"
  | "avoid-model-family"
  | "capability-floor"
  | "quota-tier"
  | "quota-relief"
  | "capability"
  | "price"
  | "model-family"
  | "quota"
  | "order"
  | "hard-unavailable"
  | "pure-backend"
  | "backend-fallback"
  | "highest-remaining";
export interface RouteClassification {
  kind?: QuestionOutcome;
  difficulty?: QuestionOutcome;
  judgeUsed: string | null;
  judgeModel: string | null;
  latencyMs: number;
  attempts: JudgeAttempt[];
  cost?: number;
}

export interface DecisionDetails extends Partial<TierAudit> {
  seat: NormalizedSeat;
  effort: string | null;
  allowedEfforts: readonly string[];
  rule: RouteRule;
  kind: string | null;
  kindDistribution: Record<string, number> | null;
  difficulty: string | null;
  classification: RouteClassification;
  quota: { source: "provided" | "store" | "disabled"; byPool: Record<string, QuotaSnapshot> };
  candidates: CandidateTrace[];
  steps: RankStepTrace[];
  summary: string;
  seatFallback?: SeatFallbackApplication | null;
  seatFallbacks?: readonly SeatFallbackApplication[];
}

export type ShadowChoice = DecisionDetails & DecisionState;
export type RouteDecision = DecisionDetails & DecisionState & {
  jevMode: JevMode;
  shadowChoice: ShadowChoice | null;
};

export interface RouterHealth {
  status: "ready" | "degraded";
  activeJudges: Array<{ name: string; label: string; url: string; model: string }>;
  unconfiguredJudges: Array<{ name: string; label: string; url: string; model: string; reason: string }>;
  configPathUsed: string | null;
  configError: string | null;
  quotaAdapters: Array<{ id: string; providers: readonly string[]; standard: string }>;
}
