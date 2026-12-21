import { readFile } from "node:fs/promises";
import { text } from "node:stream/consumers";
import { parseHopOptions } from "./cli-failover-plan.ts";
import type { CliIO } from "./cli.ts";
import { planFailoverHop } from "./failover-plan.ts";
import { judgeReceipt } from "./receipt-judge.ts";
import type { ReceiptInput } from "./receipt-judge.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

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
    const hopOptions = envelope && Object.hasOwn(envelope, "tried") ? parseHopOptions(envelope) : undefined;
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
