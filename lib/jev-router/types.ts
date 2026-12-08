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

// Two-tier routing. A tier policy is the caller-facing block a Profile writes once; roles listed in
// `tierRoles` inherit it instead of carrying their own seats.
export type TierName = "light" | "main" | "uncensored-fallback" | "fixed";

export interface TierPolicy {
  mainTier: {
    // Seats balanced for all work that is not pure backend (Neon and Opus 5.5 by default).
    primary: readonly SeatSpec[];
    // First choice for pure backend work while its quota stays above the reservation floor (Sol by default).
    backendPrimary?: SeatSpec;
    // First replacement when backendPrimary is tight, unavailable, or excluded (Neon by default).
    backendFallback?: SeatSpec;
  };
  // Seats for trivial and scoped work by roles allowed to step down (Sonnet 5.5 and Hydrogen by default).
  lightTier?: readonly SeatSpec[];
  // Local uncensored seats for the third refusal hop, tried in order.
  uncensoredFallback?: readonly SeatSpec[];
  // Remaining share at or below which a pool counts as tight. Default 0.15.
  reservationFloor?: number;
  // Minimum backend probability (or backend plus debug for bugfix) for pure backend work. Default 0.80.
  pureBackendThreshold?: number;
  // Roles that inherit the tier logic. Default DEFAULT_TIER_ROLES.
  tierRoles?: readonly string[];
}

// Parsed form of TierPolicy: seats normalized against the catalog, defaults applied, shared seats deduplicated.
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
  // Required unless tierPolicy is set and role is one of its tier roles.
  seats?: readonly SeatSpec[];
  role?: string;
  // Present only when the Profile enables tiered routing. Omitting it keeps the classic seat ranking.
  tierPolicy?: TierPolicy;
  jevMode?: JevMode;
  excludeSeat?: string | readonly string[];
  excludeVendor?: string | readonly string[];
  crossVendorJudge?: boolean;
  failover?: boolean;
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
  | "static"
  | "exclude-seat"
  | "exclude-vendor"
  | "allowed-effort"
  | "avoid-wave-authors"
  | "held-quota"
  | "capability-floor"
  | "quota-tier"
  | "quota-relief"
  | "capability"
  | "price"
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
