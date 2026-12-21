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

/** The seat order `failover-plan` walks: cloud hops through the main tier, then the uncensored seats. */
export interface TierPolicy {
  mainTier: {
    /** Cloud seats in failover order. */
    primary: readonly SeatSpec[];
    /** Tried first when the work is pure backend. */
    backendPrimary?: SeatSpec;
    /** Tried right after the backend primary when the work is pure backend. */
    backendFallback?: SeatSpec;
  };
  /** Extra seats whose vendors are known to the second hop. They are never offered as a hop. */
  lightTier?: readonly SeatSpec[];
  /** Seats considered in order on the third retry after a refusal. */
  uncensoredFallback?: readonly SeatSpec[];
  /** Accepted for older policies and checked, but unused. */
  reservationFloor?: number;
  /** Accepted for older policies and checked, but unused. */
  pureBackendThreshold?: number;
  /** Accepted for older policies and checked, but unused. */
  tierRoles?: readonly string[];
}

export interface ResolvedTierPolicy {
  primary: readonly NormalizedSeat[];
  backendPrimary: NormalizedSeat | null;
  backendFallback: NormalizedSeat | null;
  light: readonly NormalizedSeat[];
  uncensored: readonly NormalizedSeat[];
}

export interface RouteRequest {
  brief: string;
  /** At least one seat is required. */
  seats?: readonly SeatSpec[];
  role?: string;
  jevMode?: JevMode;
  seatFallbacks?: SeatFallbackMap;
  seatFallbackThreshold?: number;
  excludeSeat?: string | readonly string[];
  excludeVendor?: string | readonly string[];
  crossVendorJudge?: boolean;
  failover?: boolean;
  /** Soft preference: avoids these model families unless only they remain. */
  avoidModelFamily?: string | readonly string[];
  /** Soft preference: rotates across model families between calls. */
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
  | "order";
export interface RouteClassification {
  kind?: QuestionOutcome;
  difficulty?: QuestionOutcome;
  judgeUsed: string | null;
  judgeModel: string | null;
  latencyMs: number;
  attempts: JudgeAttempt[];
  cost?: number;
}

export interface DecisionDetails {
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
