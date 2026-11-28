import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Picks who takes the next spawn at a label, so over a run of spawns each member's share follows its weight. */
export interface TurnLedger {
	pick(key: string, members: readonly string[], weights: readonly number[]): string;
}

/** Per label: what each member is owed in turns, and how many spawns each has taken. */
export interface LabelTurns {
	credit: Record<string, number>;
	picks: Record<string, number>;
}

/**
 * File-backed turns shared by every omp window, so shares hold across spawns, batches and sessions.
 * Two windows writing at once can lose an update; the turns only steer who is next, so that drift is harmless.
 */
export class FileLedger implements TurnLedger {
	readonly path: string;

	constructor(path: string) {
		this.path = path;
	}

	snapshot(): Record<string, LabelTurns> {
		const turns: Record<string, LabelTurns> = {};
		try {
			const raw = JSON.parse(readFileSync(this.path, "utf8")) as Record<string, Partial<LabelTurns> | null> | null;
			for (const [key, value] of Object.entries(raw ?? {})) {
				const credit = value?.credit;
				const picks = value?.picks;
				if (typeof credit !== "object" || credit === null || typeof picks !== "object" || picks === null) continue;
				turns[key] = { credit: { ...credit }, picks: { ...picks } };
			}
		} catch {}
		return turns;
	}

	/**
	 * Smooth weighted turns: every member gains its share of a turn, the one owed most takes it and pays one turn
	 * back. A member with no share takes no turn and forgets what it was owed, so it does not rush back in a burst.
	 * With no weight at all the members share evenly.
	 */
	pick(key: string, members: readonly string[], weights: readonly number[]): string {
		if (members.length === 1) return members[0]!;
		const total = weights.reduce((sum, weight) => sum + weight, 0);
		const shares = total > 0 ? weights.map((weight) => weight / total) : members.map(() => 1 / members.length);
		const all = this.snapshot();
		const turns = all[key] ?? { credit: {}, picks: {} };
		const credit = members.map((member, i) => (turns.credit[member] ?? 0) + shares[i]!);
		let pick = -1;
		for (let i = 0; i < members.length; i++) {
			if (shares[i]! > 0 && (pick < 0 || credit[i]! > credit[pick]!)) pick = i;
		}
		credit[pick] = credit[pick]! - 1;
		members.forEach((member, i) => {
			const owed = shares[i]! > 0 ? credit[i]! : Math.min(credit[i]!, 0);
			turns.credit[member] = Math.min(1, Math.max(-1, owed));
		});
		const member = members[pick]!;
		turns.picks[member] = (turns.picks[member] ?? 0) + 1;
		all[key] = turns;
		try {
			mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
			const tmp = `${this.path}.${process.pid}.tmp`;
			writeFileSync(tmp, JSON.stringify(all), "utf8");
			renameSync(tmp, this.path);
		} catch {}
		return member;
	}
}
