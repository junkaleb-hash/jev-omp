import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { text } from "node:stream/consumers";
import { DEFAULT_CATALOG, normalizeSeat, validateSeat } from "./catalog.ts";
import type { CliIO } from "./cli.ts";
import { planFailoverHop, relayPolicy } from "./failover-plan.ts";
import type { FailoverInput, FailoverPlan } from "./failover-plan.ts";
import type { ReceiptVerdict } from "./receipt-judge.ts";
import { DEFAULT_TIER_POLICY, parseTierPolicy } from "./tier-policy.ts";
import type { ResolvedTierPolicy, SeatSpec } from "./types.ts";

const VERDICTS: Record<ReceiptVerdict, true> = {
  deliverable: true, policy_refusal: true, transport_or_empty: true, legitimate_blocker: true,
};
const isVerdict = (value: unknown): value is ReceiptVerdict => typeof value === "string" && Object.hasOwn(VERDICTS, value);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function parseTried(value: unknown): (SeatSpec | string)[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("tried must be a non-empty array of seats or seat keys.");
  }
  return value.map((seat: unknown) => {
    if (typeof seat === "string" && seat.trim()) return seat;
    if (!isRecord(seat)) throw new Error("tried must contain seats or non-empty seat keys.");
    validateSeat(seat as unknown as SeatSpec);
    return seat as unknown as SeatSpec;
  });
}

function parseSeats(value: unknown, field: string): SeatSpec[] {
  if (!Array.isArray(value) || !value.every(isRecord)) throw new Error(`${field} must be an array of seats.`);
  for (const seat of value) validateSeat(seat as unknown as SeatSpec);
  return value as unknown as SeatSpec[];
}

/** Parses the failover fields shared by `judge-receipt` envelopes and `failover-plan` input. */
export function parseHopOptions(envelope: Record<string, unknown>): Omit<FailoverInput, "verdict"> {
  const tried = parseTried(envelope.tried);
  const { pureBackend, unavailable, tierPolicy, seats, uncensored } = envelope;
  if (pureBackend !== undefined && typeof pureBackend !== "boolean") {
    throw new Error("pureBackend must be a boolean.");
  }
  if (unavailable !== undefined && (!Array.isArray(unavailable)
    || unavailable.some((key) => typeof key !== "string" || !key.trim()))) {
    throw new Error("unavailable must be an array of non-empty seat keys.");
  }
  if (seats !== undefined && tierPolicy !== undefined) throw new Error("Pass either seats or tierPolicy.");
  let base: ResolvedTierPolicy;
  try {
    base = parseTierPolicy(tierPolicy ?? DEFAULT_TIER_POLICY, DEFAULT_CATALOG);
  } catch {
    // Tier policy errors can quote seat keys, which are input contents.
    throw new Error("tierPolicy is invalid.");
  }
  const thirdHop = uncensored === undefined ? base.uncensored
    : parseSeats(uncensored, "uncensored").map((seat) => normalizeSeat(seat, DEFAULT_CATALOG));
  const policy = seats === undefined ? { ...base, uncensored: thirdHop } : relayPolicy(parseSeats(seats, "seats"), thirdHop);
  return { tried, policy, pureBackend, unavailable };
}

const csv = (value: string): string[] => value.split(",").map((item) => item.trim()).filter(Boolean);
const jsonFile = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

/** An inline JSON array, or whatever `otherwise` makes of a value that does not start with `[`. */
function arrayFlag(name: string, value: string, otherwise: (value: string) => unknown, shape: string): unknown {
  try {
    return value.trimStart().startsWith("[") ? JSON.parse(value) : otherwise(value);
  } catch {
    throw new Error(`--${name} must be ${shape}.`);
  }
}

async function readInput(path: string, io: CliIO): Promise<unknown> {
  let raw: string;
  try {
    raw = path === "-" ? await (io.stdin?.() ?? text(process.stdin)) : await readFile(path, "utf8");
  } catch {
    throw new Error("Could not read failover input.");
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("Failover input must be valid JSON.");
  }
}

function describe(plan: FailoverPlan): string {
  if (plan.action === "stop") return `stop hop ${plan.hop}: ${plan.reason}`;
  if ("chain" in plan) return `${plan.action} hop ${plan.hop}: ${plan.chain[0]} (chain: ${plan.chain.join(", ")})`;
  return plan.action;
}

export async function runFailoverPlanCommand(
  values: Record<string, string>,
  flags: ReadonlySet<string>,
  io: CliIO,
  out: (message: string) => void,
  err: (message: string) => void,
): Promise<number> {
  try {
    const input = values.input === undefined ? {} : await readInput(values.input, io);
    if (!isRecord(input)) throw new Error("Failover input must be a JSON object.");
    const envelope = { ...input };
    if (values.verdict !== undefined) envelope.verdict = values.verdict;
    if (values.tried !== undefined) envelope.tried = arrayFlag("tried", values.tried, csv, "a JSON array or a comma list");
    for (const name of ["seats", "uncensored"]) {
      if (values[name] !== undefined) envelope[name] = arrayFlag(name, values[name], jsonFile, "a JSON array or a readable JSON file");
    }
    if (values.unavailable !== undefined) envelope.unavailable = csv(values.unavailable);
    if (flags.has("pure-backend")) envelope.pureBackend = true;
    const { verdict } = envelope;
    if (!isVerdict(verdict)) throw new Error(`verdict must be one of ${Object.keys(VERDICTS).join(", ")}.`);
    const plan = planFailoverHop({ ...parseHopOptions(envelope), verdict });
    out(flags.has("json") ? JSON.stringify(plan) : describe(plan));
    return 0;
  } catch (error) {
    err((error as Error).message);
    return 1;
  }
}
