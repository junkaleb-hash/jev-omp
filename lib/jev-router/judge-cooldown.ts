import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { readState, writeState } from "./file-state.ts";
import type { JudgeAttempt } from "./types.ts";

export interface JudgeCooldown { until: number; reason: string }
export interface JudgeCooldownStore {
  read(): Readonly<Record<string, JudgeCooldown>>;
  set(judge: string, cooldown: JudgeCooldown): void;
  clear(judge: string): void;
}

const COOLDOWN_MS: Readonly<Record<string, number>> = {
  http_429: 60_000, http_401: 300_000, http_403: 300_000, http_5xx: 30_000, timeout: 30_000, network_error: 30_000,
};

export function cooldownForAttempt(attempt: JudgeAttempt, now: number): JudgeCooldown | undefined {
  const { errorCode, status = 0, retryAfterAt = 0 } = attempt;
  const reason = errorCode === "http_error" ? `http_${status}` : errorCode;
  if (!reason) return undefined;
  const ms = COOLDOWN_MS[reason.replace(/^http_5\d\d$/, "http_5xx")];
  if (ms === undefined) return undefined;
  return { until: Number.isFinite(retryAfterAt) && retryAfterAt > now ? retryAfterAt : now + ms, reason };
}

type Entries = Readonly<Record<string, JudgeCooldown>>;

function parseEntries(file: unknown): Entries | undefined {
  const byJudge = (file as { byJudge?: unknown } | null | undefined)?.byJudge;
  if (!byJudge || typeof byJudge !== "object" || Array.isArray(byJudge)) return undefined;
  const valid = Object.values(byJudge).every((entry) => Number.isFinite(entry?.until) && typeof entry.reason === "string");
  return valid ? byJudge as Entries : undefined;
}

// A cooldown only orders the judges, so a lost update between processes is harmless and the file needs no lock.
export class JudgeCooldowns implements JudgeCooldownStore {
  #path: string | undefined;
  #memory: Entries = {};

  constructor(path?: string) {
    this.#path = path;
  }

  read(): Entries {
    return (this.#path && parseEntries(readState(this.#path))) || this.#memory;
  }

  set(judge: string, cooldown: JudgeCooldown): void {
    this.#save([...this.#othersCooling(judge), [judge, cooldown]]);
  }

  clear(judge: string): void {
    this.#save(this.#othersCooling(judge));
  }

  #othersCooling(judge: string): Array<[string, JudgeCooldown]> {
    const now = Date.now();
    return Object.entries(this.read()).filter(([name, { until }]) => name !== judge && until > now);
  }

  #save(entries: Array<[string, JudgeCooldown]>): void {
    this.#memory = Object.fromEntries(entries);
    if (!this.#path) return;
    try {
      mkdirSync(dirname(this.#path), { recursive: true, mode: 0o700 });
      writeState(this.#path, { byJudge: this.#memory });
    } catch {
      this.#path = undefined;
    }
  }
}
