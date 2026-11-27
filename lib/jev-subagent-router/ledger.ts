import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Turn counters for labels whose work several pool members share. */
export interface UsageLedger {
	/** How many spawns were counted under `key` before this one; counts this one. */
	next(key: string): number;
}

/**
 * File-backed ledger shared by every omp window, so members keep taking turns across sessions.
 * Two windows writing at once can lose an increment; the counters only steer whose turn it is, so that drift is harmless.
 */
export class FileLedger implements UsageLedger {
	readonly path: string;

	constructor(path: string) {
		this.path = path;
	}

	snapshot(): Record<string, number> {
		const turns: Record<string, number> = {};
		try {
			const raw: unknown = JSON.parse(readFileSync(this.path, "utf8"));
			if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
				for (const [key, value] of Object.entries(raw)) {
					if (typeof value === "number") turns[key] = value;
				}
			}
		} catch {}
		return turns;
	}

	next(key: string): number {
		const turns = this.snapshot();
		const turn = turns[key] ?? 0;
		turns[key] = turn + 1;
		try {
			mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
			const tmp = `${this.path}.${process.pid}.tmp`;
			writeFileSync(tmp, JSON.stringify(turns), "utf8");
			renameSync(tmp, this.path);
		} catch {}
		return turn;
	}
}
