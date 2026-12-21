import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { text } from "node:stream/consumers";
import { DEFAULT_CATALOG, normalizeSeat, seatKey, validateSeat } from "./catalog.ts";
import type { CliIO } from "./cli.ts";
import type { Env } from "./config.ts";
import { DEFAULT_LOCAL_SEATS, localSeat, readLocalChain, readProfileSeats } from "./configured-seats.ts";
import type { ProfileSeats } from "./configured-seats.ts";
import { planFailoverHop, relayPolicy } from "./failover-plan.ts";
import type { FailoverInput, FailoverPlan } from "./failover-plan.ts";
import type { ReceiptVerdict } from "./receipt-judge.ts";
import { parseTierPolicy } from "./tier-policy.ts";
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

/**
 * Where the plan's seats came from. Cloud seats come from `seats`, then `tierPolicy`, then the first worker profile;
 * `none` means no source named any, so a cloud hop stops instead of inventing seats.
 * Uncensored seats come from `uncensored`, then `tierPolicy`, then `localChain` in `pi-fallback.json`, then the defaults.
 */
export interface SeatSource {
  cloud: "seats" | "tierPolicy" | "profile" | "none";
  profile?: Pick<ProfileSeats, "profile" | "list">;
  uncensored: "uncensored" | "tierPolicy" | "pi-fallback" | "default";
}

export type HopOptions = Omit<FailoverInput, "verdict"> & { seatSource: SeatSource };

/** Parses the failover fields shared by `judge-receipt` envelopes and `failover-plan` input. */
export function parseHopOptions(envelope: Record<string, unknown>, env: Env = process.env): HopOptions {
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
  const normalize = (seat: SeatSpec) => normalizeSeat(seat, DEFAULT_CATALOG);
  const explicitUncensored = uncensored === undefined ? undefined : parseSeats(uncensored, "uncensored").map(normalize);
  if (tierPolicy !== undefined) {
    let policy: ResolvedTierPolicy;
    try {
      policy = parseTierPolicy(tierPolicy, DEFAULT_CATALOG);
    } catch {
      // Tier policy errors can quote seat keys, which are input contents.
      throw new Error("tierPolicy is invalid.");
    }
    return {
      tried, pureBackend, unavailable,
      policy: explicitUncensored ? { ...policy, uncensored: explicitUncensored } : policy,
      seatSource: { cloud: "tierPolicy", uncensored: explicitUncensored ? "uncensored" : "tierPolicy" },
    };
  }
  const localChain = explicitUncensored ? undefined : readLocalChain(env);
  const thirdHop = explicitUncensored ?? (localChain ? localChain.map(localSeat) : DEFAULT_LOCAL_SEATS);
  const uncensoredSource = explicitUncensored ? "uncensored" : localChain ? "pi-fallback" : "default";
  if (seats !== undefined) {
    return {
      tried, pureBackend, unavailable, policy: relayPolicy(parseSeats(seats, "seats"), thirdHop),
      seatSource: { cloud: "seats", uncensored: uncensoredSource },
    };
  }
  const first = tried[0];
  const profile = readProfileSeats(env, typeof first === "string" ? first : seatKey(first));
  return {
    tried, pureBackend, unavailable, policy: relayPolicy(profile?.seats ?? [], thirdHop),
    seatSource: profile
      ? { cloud: "profile", profile: { profile: profile.profile, list: profile.list }, uncensored: uncensoredSource }
      : { cloud: "none", uncensored: uncensoredSource },
  };
}

/** The plan plus where its seats came from, so a stop for want of any seat is not mistaken for spent seats. */
export function planWithSource({ seatSource, ...options }: HopOptions, verdict: ReceiptVerdict) {
  const plan = planFailoverHop({ ...options, verdict });
  return { ...plan, seatSource };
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

/** An inline JSON object, or a readable JSON file. */
function objectFlag(name: string, value: string): unknown {
  try {
    return JSON.parse(value.trimStart().startsWith("{") ? value : readFileSync(value, "utf8"));
  } catch {
    throw new Error(`--${name} must be a JSON object or a readable JSON file.`);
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

const NO_SEATS_HINT = " (no seats: pass --seats or --tier-policy, or set up a worker profile)";

function describe(plan: FailoverPlan & { seatSource: SeatSource }): string {
  if (plan.action === "stop") {
    const hint = plan.reason === "no_cloud_seat" && plan.seatSource.cloud === "none" ? NO_SEATS_HINT : "";
    return `stop hop ${plan.hop}: ${plan.reason}${hint}`;
  }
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
    if (values["tier-policy"] !== undefined) envelope.tierPolicy = objectFlag("tier-policy", values["tier-policy"]);
    if (values.unavailable !== undefined) envelope.unavailable = csv(values.unavailable);
    if (flags.has("pure-backend")) envelope.pureBackend = true;
    const { verdict } = envelope;
    if (!isVerdict(verdict)) throw new Error(`verdict must be one of ${Object.keys(VERDICTS).join(", ")}.`);
    const plan = planWithSource(parseHopOptions(envelope, io.env ?? process.env), verdict);
    out(flags.has("json") ? JSON.stringify(plan) : describe(plan));
    return 0;
  } catch (error) {
    err((error as Error).message);
    return 1;
  }
}
