import { readFile } from "node:fs/promises";
import { text } from "node:stream/consumers";
import { DEFAULT_CATALOG, validateSeat } from "./catalog.ts";
import type { CliIO } from "./cli.ts";
import { planFailoverHop } from "./failover-plan.ts";
import { judgeReceipt } from "./receipt-judge.ts";
import type { ReceiptInput } from "./receipt-judge.ts";
import { DEFAULT_TIER_POLICY, parseTierPolicy } from "./tier-policy.ts";
import type { SeatSpec } from "./types.ts";

type HopOptions = Omit<Parameters<typeof planFailoverHop>[0], "verdict">;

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

function parseHopOptions(envelope: Record<string, unknown>): HopOptions | undefined {
  if (!Object.hasOwn(envelope, "tried")) return undefined;
  const tried = parseTried(envelope.tried);
  const { pureBackend, unavailable, tierPolicy = DEFAULT_TIER_POLICY } = envelope;
  if (pureBackend !== undefined && typeof pureBackend !== "boolean") {
    throw new Error("pureBackend must be a boolean.");
  }
  if (unavailable !== undefined && (!Array.isArray(unavailable)
    || unavailable.some((key) => typeof key !== "string" || !key.trim()))) {
    throw new Error("unavailable must be an array of non-empty seat keys.");
  }
  const policy = parseTierPolicy(tierPolicy, DEFAULT_CATALOG);
  return { tried, policy, pureBackend, unavailable };
}

export async function runJudgeReceiptCommand(
  values: Record<string, string>,
  io: CliIO,
  out: (message: string) => void,
  err: (message: string) => void,
): Promise<number> {
  const timeoutMs = values["timeout-ms"] === undefined ? undefined : Number(values["timeout-ms"]);
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    err("--timeout-ms must be a positive number.");
    return 1;
  }
  const path = values.input;
  let raw: string;
  try {
    raw = path === undefined || path === "-"
      ? await (io.stdin?.() ?? text(process.stdin))
      : await readFile(path, "utf8");
  } catch {
    err("Could not read receipt input.");
    return 1;
  }
  let input: unknown;
  try {
    input = JSON.parse(raw);
  } catch {
    err("Receipt input must be valid JSON.");
    return 1;
  }
  try {
    const envelope = isRecord(input) && Object.hasOwn(input, "receipt") ? input : undefined;
    const hopOptions = envelope && parseHopOptions(envelope);
    const receipt = (envelope ? envelope.receipt : input) as ReceiptInput;
    const judgement = await judgeReceipt(receipt, { env: io.env, configPath: values.config, timeoutMs });
    const nextHop = hopOptions ? planFailoverHop({ ...hopOptions, verdict: judgement.verdict }) : null;
    out(JSON.stringify({ judgement, nextHop }));
    return 0;
  } catch {
    err("Invalid receipt or failover input.");
    return 1;
  }
}
