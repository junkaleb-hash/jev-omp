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
  direct: "One worker can finish this in a single pass: research, reading, organizing material, writing, a lookup, or a small clear change.",
  poteto: "Software engineering that needs a plan and several steps or roles: a feature, a refactor, or a bug or performance fix that needs investigation, implementation, and independent review.",
};
export type ModeAdvice = { mode: keyof typeof MODES; reason: string } | ({ mode: "unknown" } & NoJudgement);

export type AdviceRequest = Pick<RouteRequest, "brief" | "timeoutMs" | "signal" | "now">;

const SUBSCRIPTION_AGENTS = ["claude", "codex", "antigravity", "antigravity-cli", "agy"];

function toSeat(value: PickSeat, index: number, router: JevRouter): NormalizedSeat {
  validateSeat(value);
  const { agent, model, effort } = value;
  if (effort != null && typeof effort !== "string") throw new Error("Seat effort must be a string.");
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

/** Recommends how to run a task. It neither chooses a Poteto profile nor starts anything. */
export async function adviseMode(router: JevRouter, request: AdviceRequest): Promise<ModeAdvice> {
  if (typeof request.brief !== "string") throw new Error("The task brief must be a string.");
  const questions: Record<string, ChoiceQuestion> = {
    mode: { type: "choice", instructions: "Choose how this task should be run.", criteria: MODES },
  };
  const { acceptedChoice, degradedReason } = choiceOutcome(
    await router.classify(request, questions), questions, "mode", router.classificationPolicy,
  );
  if (!acceptedChoice) {
    return { mode: "unknown", reason: "no_judgement", detail: degradedReason?.code ?? "malformed_answer" };
  }
  const mode = acceptedChoice as keyof typeof MODES;
  return { mode, reason: MODES[mode] };
}
