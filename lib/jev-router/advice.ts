import { normalizeSeat, validateSeat } from "./catalog.ts";
import { choiceOutcome } from "./classifier.ts";
import type { ChoiceQuestion } from "./client.ts";
import type { JevRouter } from "./router.ts";
import { seatExhaustion } from "./seat-fallback.ts";
import type { DegradedCode, NormalizedSeat, RouteRequest } from "./types.ts";

export interface PickSeat {
  agent: string;
  model: string;
  effort?: string | null;
}

/** Callers match on `reason`, so its value stays fixed. `detail` says what went wrong. */
interface NoJudgement {
  reason: "no_judgement";
  detail: DegradedCode | "router_error";
}

/**
 * `index` is the 0-based position in the caller's list.
 * `quota_exhausted` means every listed seat is spent or cooling down, so the caller's first seat is not a way out.
 */
export type SeatPick = { index: number } | { index: null; reason: "quota_exhausted" } | ({ index: null } & NoJudgement);

const MODES = {
  direct: "One worker in a single pass, with no software architecture design or independent code review: research, reading, organizing material, writing, a lookup, a small clear code change, or operations work such as multi-host or multi-device ops, deploying or installing off-the-shelf tools, VPN, proxy, Clash, mihomo, sing-box, or YAML configuration, and routine config sync, even across many machines.",
  poteto: "Multi-module software engineering only: architecture or design planning, code implementation across several files, and independent code review, as in a feature, a major refactor, or a complex code bug or performance fix. Ops, proxy, or config rollouts that write no application code are not poteto.",
};
export type ModeAdvice = { mode: keyof typeof MODES; reason: string } | ({ mode: "unknown" } & NoJudgement);

const DIRECT_TIERS = {
  explore: "Read-only investigation without editing files: searching code, reading docs, looking up facts, surveying a repo, or summarizing findings.",
  complex: "Work that edits files, writes or refactors code, fixes bugs, builds features, changes configs, runs migrations, or requires deep multi-step reasoning.",
};
export type DirectTier = keyof typeof DIRECT_TIERS;
export type TierAdvice = { tier: DirectTier; reason: string } | ({ tier: "unknown" } & NoJudgement);

/** Seat lists by tier name. Without a requested tier, `explore` and `complex` must both be present. */
export type TierSeats = Readonly<Record<string, readonly PickSeat[]>>;
/** `index` is the 0-based position in the chosen tier's list. `tier` is null only when no tier could be judged. */
export type TierSeatPick =
  | { tier: string; index: number }
  | { tier: string; index: null; reason: "quota_exhausted" }
  | ({ tier: string | null; index: null } & NoJudgement);

export type AdviceRequest = Pick<RouteRequest, "brief" | "timeoutMs" | "signal" | "now">;

const SUBSCRIPTION_AGENTS = ["claude", "codex", "antigravity", "antigravity-cli", "agy"];

function checkSeat(value: PickSeat): void {
  validateSeat(value);
  if (value.effort != null && typeof value.effort !== "string") throw new Error("Seat effort must be a string.");
}

function toSeat(value: PickSeat, index: number, router: JevRouter): NormalizedSeat {
  checkSeat(value);
  const { agent, model, effort } = value;
  const trimmedEffort = effort?.trim();
  // An agent such as Cursor bills a bare `claude-*` model to its own plan, so the vendor's quota says nothing about it.
  const quotaPool = SUBSCRIPTION_AGENTS.includes(agent) || model.includes("/") ? undefined : agent;
  return normalizeSeat({ key: String(index), agent, model, quotaPool, efforts: trimmedEffort ? [trimmedEffort] : [] }, router.catalog);
}

/** Recommends one of the listed seats. It never adds a seat, changes one, or starts a worker. */
export async function pickSeat(router: JevRouter, values: readonly PickSeat[], request: AdviceRequest): Promise<SeatPick> {
  if (!Array.isArray(values) || !values.length) throw new Error("At least one seat is required.");
  if (typeof request.brief !== "string") throw new Error("The task brief must be a string.");
  const seats = values.map((value, index) => toSeat(value, index, router));
  const quotaSnapshots = await router.quotaStore.refresh(seats.map(({ quotaPool }) => quotaPool));
  const now = request.now ?? Date.now();
  const open = seats.filter((seat) => !seatExhaustion(
    seat, Object.hasOwn(quotaSnapshots, seat.quotaPool) ? quotaSnapshots[seat.quotaPool] : undefined, router.quotaPolicy, now,
  ).exhausted);
  if (!open.length) return { index: null, reason: "quota_exhausted" };

  const decision = await router.route({
    ...request, seats: open, quotaSnapshots, now, ledgerKey: "pick", seatFallbacks: {},
  }).catch(() => undefined);
  if (decision && !decision.degraded) return { index: Number(decision.seat.key) };
  // Callers answer a missing judgement with their first seat. When that seat is spent, name the next open one instead.
  const first = Number(open[0].key);
  if (first > 0) return { index: first };
  return { index: null, reason: "no_judgement", detail: decision?.degradedReasons[0]?.code ?? "router_error" };
}

/**
 * Recommends one of the chosen tier's seats. The other tiers never reach quota, ranking, or fallback,
 * so a spent tier reports `quota_exhausted` rather than borrowing another tier's seat.
 */
export async function pickTierSeat(
  router: JevRouter, tiers: TierSeats, request: AdviceRequest & { tier?: string },
): Promise<TierSeatPick> {
  if (!tiers || typeof tiers !== "object" || Array.isArray(tiers) || !Object.keys(tiers).length) {
    throw new Error("Tiers must be an object that maps tier names to seat lists.");
  }
  for (const seats of Object.values(tiers)) {
    if (!Array.isArray(seats) || !seats.length) throw new Error("Each tier needs at least one seat.");
    seats.forEach(checkSeat);
  }
  const { tier: requested, ...rest } = request;
  let tier: string;
  if (requested !== undefined) {
    if (typeof requested !== "string" || !requested || !Object.hasOwn(tiers, requested)) {
      throw new Error("The requested tier must name one of the tiers.");
    }
    tier = requested;
  } else {
    if (!Object.hasOwn(tiers, "explore") || !Object.hasOwn(tiers, "complex")) {
      throw new Error("Tiers need explore and complex seats unless a tier is requested.");
    }
    const advice = await adviseTier(router, rest);
    if (advice.tier === "unknown") return { tier: null, index: null, reason: advice.reason, detail: advice.detail };
    tier = advice.tier;
  }
  return { tier, ...(await pickSeat(router, tiers[tier], rest)) };
}

async function judgeChoice<K extends string>(
  router: JevRouter, request: AdviceRequest, name: string, instructions: string, criteria: Record<K, string>,
): Promise<{ choice: K; reason: string } | NoJudgement> {
  if (typeof request.brief !== "string") throw new Error("The task brief must be a string.");
  const questions: Record<string, ChoiceQuestion> = { [name]: { type: "choice", instructions, criteria } };
  const { acceptedChoice, degradedReason } = choiceOutcome(
    await router.classify(request, questions), questions, name, router.classificationPolicy,
  );
  if (!acceptedChoice) return { reason: "no_judgement", detail: degradedReason?.code ?? "malformed_answer" };
  const choice = acceptedChoice as K;
  return { choice, reason: criteria[choice] };
}

/** Recommends how to run a task. It neither chooses a Poteto profile nor starts anything. */
export async function adviseMode(router: JevRouter, request: AdviceRequest): Promise<ModeAdvice> {
  const advice = await judgeChoice(router, request, "mode", "Choose how this task should be run.", MODES);
  return "choice" in advice ? { mode: advice.choice, reason: advice.reason } : { mode: "unknown", ...advice };
}

/** Recommends whether a direct worker only reads (`explore`) or also changes things (`complex`). It starts nothing. */
export async function adviseTier(router: JevRouter, request: AdviceRequest): Promise<TierAdvice> {
  const advice = await judgeChoice(router, request, "tier", "Choose the kind of work this task needs.", DIRECT_TIERS);
  return "choice" in advice ? { tier: advice.choice, reason: advice.reason } : { tier: "unknown", ...advice };
}
