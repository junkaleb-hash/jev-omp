import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Env } from "./config.ts";
import type { SeatSpec } from "./types.ts";

/** Local uncensored seats for the third hop when neither the caller nor `pi-fallback.json` names any. */
export const DEFAULT_LOCAL_SEATS: readonly SeatSpec[] = [
  { agent: "pi", model: "server123/qwen4-35b-uncensored", label: "Qwen4 35B uncensored", vendor: "local", efforts: ["low", "medium", "high"] },
  { agent: "pi", model: "colab-g4/qwen3.8-27b-uncensored", label: "Qwen3.8 27B uncensored", vendor: "local", efforts: ["low", "medium", "high"] },
];

/** The worker-profile skill's file. It always lives under `~/.config`, so XDG_CONFIG_HOME does not move it. */
export function profilesPath(env: Env = process.env): string {
  return env.JEV_PROFILES_PATH || join(env.HOME || homedir(), ".config", "orca-worker-profile", "profiles.json");
}

export function piFallbackPath(env: Env = process.env): string {
  return env.PI_FALLBACK_CONFIG || join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config"), "jev", "pi-fallback.json");
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Trimmed non-empty selectors, or undefined when the value is not an array of strings. */
export function selectorList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return undefined;
  return value.map((item: string) => item.trim()).filter(Boolean);
}

/** `localChain` from `pi-fallback.json`, or undefined when the file or the list is missing or empty. */
export function readLocalChain(env: Env = process.env): string[] | undefined {
  const data = readJson(piFallbackPath(env));
  const chain = isRecord(data) ? selectorList(data.localChain) : undefined;
  return chain?.length ? chain : undefined;
}

export const localSeat = (ref: string): SeatSpec => ({ agent: "pi", model: ref, vendor: "local" });

export interface ProfileSeats {
  profile: string;
  list: "explore" | "complex" | "workers";
  seats: SeatSpec[];
}

function profileSeat(value: unknown): SeatSpec | undefined {
  if (!isRecord(value)) return undefined;
  const { agent, model, effort, channel, quotaPool } = value;
  if (typeof agent !== "string" || !agent.trim() || typeof model !== "string" || !model.trim()) return undefined;
  if (effort !== undefined && (typeof effort !== "string" || !effort.trim())) return undefined;
  return {
    agent, model, ...(typeof effort === "string" && { efforts: [effort] }),
    ...(typeof channel === "string" && channel.trim() && { channel }),
    ...(typeof quotaPool === "string" && quotaPool.trim() && { quotaPool }),
  };
}

function seatList(value: unknown): SeatSpec[] | undefined {
  if (!Array.isArray(value) || !value.length) return undefined;
  const seats = value.map(profileSeat);
  return seats.every((seat): seat is SeatSpec => seat !== undefined) ? seats : undefined;
}

const sameSeat = (key: string) => (seat: SeatSpec) => `${seat.agent}:${seat.model}` === key;

/**
 * The seats of the first profile in the worker-profile file, which is the profile the skill uses when none is named.
 * A tiered profile gives the tier that holds `firstTried`, so a retry stays in its tier as the skill requires;
 * otherwise its `complex` tier. A flat profile gives `workers`. Undefined when the file or that list is unusable.
 */
export function readProfileSeats(env: Env = process.env, firstTried?: string): ProfileSeats | undefined {
  const data = readJson(profilesPath(env));
  const first = isRecord(data) && Array.isArray(data.profiles) ? data.profiles[0] : undefined;
  if (!isRecord(first)) return undefined;
  const profile = typeof first.name === "string" ? first.name : "";
  if (first.tiers === undefined) {
    const seats = seatList(first.workers);
    return seats && { profile, list: "workers", seats };
  }
  if (!isRecord(first.tiers)) return undefined;
  const explore = seatList(first.tiers.explore);
  const complex = seatList(first.tiers.complex);
  const list = firstTried !== undefined && explore?.some(sameSeat(firstTried)) && !complex?.some(sameSeat(firstTried))
    ? "explore" : "complex";
  const seats = list === "explore" ? explore : complex;
  return seats && { profile, list, seats };
}
