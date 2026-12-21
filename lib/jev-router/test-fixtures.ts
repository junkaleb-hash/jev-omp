import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { JudgeEndpoint, SeatSpec, TierPolicy } from "./types.ts";

export const endpoint: JudgeEndpoint = {
  name: "judge", url: "https://judge.example/v1/systemone", model: "test-model", apiKey: "fixture-judge-secret",
};
export function choice(choice: string, probabilities = { [choice]: 1 }, confidence = probabilities[choice]) {
  return { type: "choice" as const, choice, probabilities, confidence };
}
export const seats: SeatSpec[] = [
  { key: "sol", agent: "codex", model: "gpt-6.2-sol", efforts: ["low", "medium", "high", "max"] },
  { key: "neon", agent: "antigravity", model: "gemini-4-neon", efforts: ["low", "medium", "high", "max"] },
];
const efforts = ["low", "medium", "high", "xhigh"];
/** A full policy for failover tests: Opus and Neon, Sol for pure backend work, a light tier, and two local seats. */
export const POLICY: TierPolicy = {
  mainTier: {
    primary: [{ agent: "claude", model: "claude-opus-5-5", efforts }, { agent: "antigravity", model: "gemini-4-neon", efforts }],
    backendPrimary: { agent: "codex", model: "gpt-6.2-sol", efforts },
    backendFallback: { agent: "antigravity", model: "gemini-4-neon", efforts },
  },
  lightTier: [{ agent: "claude", model: "claude-sonnet-5-5", efforts }, { agent: "antigravity", model: "gemini-4-hydrogen", efforts }],
  uncensoredFallback: [
    { agent: "pi", model: "server123/qwen4-35b-uncensored", vendor: "local" },
    { agent: "pi", model: "colab-g4/qwen3.8-27b-uncensored", vendor: "local" },
  ],
};
export const mockFetch = (handler: (input: URL | RequestInfo, init?: RequestInit) => Response | Promise<Response>): typeof fetch =>
  (async (input, init) => handler(input, init)) as typeof fetch;

export function fixtureDir(t: TestContext): string {
  const path = mkdtempSync(join(process.cwd(), ".jev-test-"));
  t.after(() => rmSync(path, { force: true, recursive: true }));
  return path;
}
