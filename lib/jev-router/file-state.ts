import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const lockStaleMs = 60_000;
export const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function readState(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

export function writeState(path: string, value: object): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    try { unlinkSync(temporary); } catch { /* Rename may already have removed the temporary name. */ }
  }
}

function removeIfSame(path: string, expected: { ino: number; dev: number }): void {
  try {
    const actual = statSync(path);
    if (actual.ino === expected.ino && actual.dev === expected.dev) unlinkSync(path);
  } catch {
    // Another process can release the lock while it is being examined.
  }
}

export interface FileLock {
  owns(): boolean;
  release(): void;
}

export function tryFileLock(statePath: string, now = Date.now()): FileLock | undefined {
  mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 });
  const path = statePath + ".lock";
  let descriptor: number;
  try {
    descriptor = openSync(path, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    try {
      const stat = statSync(path);
      if (now - stat.mtimeMs > lockStaleMs) removeIfSame(path, stat);
    } catch (statError) {
      if ((statError as NodeJS.ErrnoException).code !== "ENOENT") throw statError;
    }
    return undefined;
  }
  const owner = fstatSync(descriptor);
  let released = false;
  return {
    owns() {
      if (released) return false;
      try {
        const stat = statSync(path);
        return stat.ino === owner.ino && stat.dev === owner.dev;
      } catch {
        return false;
      }
    },
    release() {
      if (released) return;
      released = true;
      try {
        removeIfSame(path, owner);
      } finally {
        closeSync(descriptor);
      }
    },
  };
}

export function waitForFileLock(statePath: string, waitMs: number): FileLock | undefined {
  const timer = new Int32Array(new SharedArrayBuffer(4));
  const deadline = performance.now() + waitMs;
  do {
    const lock = tryFileLock(statePath);
    if (lock) return lock;
    const left = deadline - performance.now();
    if (left <= 0) return undefined;
    Atomics.wait(timer, 0, 0, Math.min(5, left));
  } while (performance.now() < deadline);
  return undefined;
}
