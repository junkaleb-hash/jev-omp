import { homedir } from "node:os";
import { join } from "node:path";
import type { Env } from "./config.ts";
import type { SeatSpec } from "./types.ts";

/** Built-in local uncensored seats used when neither env nor config sets `localChain`. */
export const DEFAULT_LOCAL_SEATS: readonly SeatSpec[] = [
  { agent: "pi", model: "server123/qwen4-35b-uncensored", label: "Qwen4 35B uncensored", vendor: "local", efforts: ["low", "medium", "high"] },
  { agent: "pi", model: "colab-g4/qwen3.8-27b-uncensored", label: "Qwen3.8 27B uncensored", vendor: "local", efforts: ["low", "medium", "high"] },
];

export function piFallbackPath(env: Env = process.env): string {
  return env.PI_FALLBACK_CONFIG || join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config"), "jev", "pi-fallback.json");
}

/** Trimmed non-empty selectors, or undefined when the value is not an array of strings. */
export function selectorList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return undefined;
  return value.map((item: string) => item.trim()).filter(Boolean);
}
