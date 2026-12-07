import { readState, tryFileLock, writeState } from "./file-state.ts";

export interface TurnLedger {
  pick(key: string, members: readonly string[], weights: readonly number[], options?: { persist?: boolean }): string;
}

type Credits = Record<string, number>;
type LedgerState = Record<string, Credits>;
const clampCredit = (value: number) => Math.min(1, Math.max(-1, value));

function choose(state: LedgerState, key: string, members: readonly string[], weights: readonly number[], persist: boolean): string {
  if (!members.length) throw new Error("Cannot pick from an empty set of seats.");
  if (members.length === 1) return members[0];
  const weightsBySeat = members.map((_, index) => {
    const weight = weights[index];
    return Number.isFinite(weight) ? Math.min(4, Math.max(0.05, weight)) : 1;
  });
  const total = weightsBySeat.reduce((sum, weight) => sum + weight, 0);
  const old = state[key];
  const credits: Credits = Object.create(null);
  let leader = members[0];
  let highest = -Infinity;
  for (const [i, member] of members.entries()) {
    const existing = old?.[member];
    const credit = (Number.isFinite(existing) ? clampCredit(existing) : 0) + weightsBySeat[i] / total;
    credits[member] = credit;
    if (credit > highest + Number.EPSILON) {
      leader = member;
      highest = credit;
    }
  }
  credits[leader] -= 1;
  for (const member of members) credits[member] = clampCredit(credits[member]);
  if (persist) state[key] = credits;
  return leader;
}

export class MemoryLedger implements TurnLedger {
  private readonly state: LedgerState = Object.create(null);
  pick(key: string, members: readonly string[], weights: readonly number[], options: { persist?: boolean } = {}): string {
    return choose(this.state, key, members, weights, options.persist !== false);
  }
}

export class FileLedger implements TurnLedger {
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  private read(): LedgerState {
    const file = readState(this.path);
    return Object.assign(Object.create(null), file && typeof file === "object" && !Array.isArray(file) ? file : {});
  }

  pick(key: string, members: readonly string[], weights: readonly number[], options: { persist?: boolean } = {}): string {
    if (options.persist === false || members.length < 2) return choose(this.read(), key, members, weights, false);
    const waitUntil = performance.now() + 100;
    const timer = new Int32Array(new SharedArrayBuffer(4));
    do {
      const lock = tryFileLock(this.path);
      if (lock) {
        try {
          const state = this.read();
          const picked = choose(state, key, members, weights, true);
          if (!lock.owns()) throw new Error("Turn ledger lock expired before the pick could be persisted.");
          writeState(this.path, state);
          return picked;
        } finally {
          lock.release();
        }
      }
      Atomics.wait(timer, 0, 0, 5);
    } while (performance.now() < waitUntil);
    throw new Error("Turn ledger is busy.");
  }
}
