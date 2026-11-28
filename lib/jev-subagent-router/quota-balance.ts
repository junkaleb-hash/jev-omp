/** One usage window of a subscription: how much of its allowance is left and when it refills. */
export interface QuotaWindow {
	id: string;
	/** Unused fraction of the window's allowance, 0..1. */
	remaining: number;
	/** Absent when the provider does not say how long the window runs. */
	durationMs?: number;
	/** When the window refills; absent while the provider has not started counting it. */
	resetsAt?: number;
	/** Absent when the window counts every model of the provider; otherwise the tier or model group it counts. */
	scope?: string;
}

/** A provider's windows as it last reported them. */
export interface QuotaSnapshot {
	fetchedAt: number;
	windows: QuotaWindow[];
}

export interface WindowStanding {
	id: string;
	remaining: number;
	durationMs?: number;
	/** Fraction of the window still to run, 0..1; absent when the window's length is unknown. */
	timeLeft?: number;
	/** Share kept for the main session: the reserve times the fraction of the window still to run. */
	floor: number;
	/** At or under its floor: subagents leave it to the main session until it refills. */
	held: boolean;
	resetsAt?: number;
}

/** Where one model's subscription stands at a moment. */
export interface Standing {
	/**
	 * Share left of the longest window over the share of that window still to run. At 1 the allowance runs out
	 * exactly at the refill; above 1 some of it would expire unused, below 1 it runs out early.
	 */
	pace: number;
	/** Some window is at or under its floor. */
	held: boolean;
	windows: WindowStanding[];
}

/**
 * Where the windows that count a model stand at `now`. Only the longest window sets the pace, since that is the
 * allowance that expires; shorter windows only hold the model back once they reach their floor. None without windows.
 */
export function standingOf(windows: readonly QuotaWindow[], reserve: number, now: number): Standing | undefined {
	if (windows.length === 0) return undefined;
	const standings = windows.map((window): WindowStanding => {
		// A refill that passed since the reading leaves the window full, with its next refill unknown.
		const refilled = window.resetsAt !== undefined && window.resetsAt <= now;
		const remaining = refilled ? 1 : window.remaining;
		let timeLeft: number | undefined;
		if (window.durationMs !== undefined) {
			timeLeft = refilled || window.resetsAt === undefined ? 1 : Math.min(1, (window.resetsAt - now) / window.durationMs);
		}
		const floor = reserve * (timeLeft ?? 1);
		return {
			id: window.id,
			remaining,
			durationMs: window.durationMs,
			timeLeft,
			floor,
			held: remaining <= floor,
			resetsAt: refilled ? undefined : window.resetsAt,
		};
	});
	let longest: WindowStanding | undefined;
	for (const window of standings) {
		if (window.timeLeft !== undefined && (!longest || window.durationMs! > longest.durationMs!)) longest = window;
	}
	return {
		pace: longest ? longest.remaining / longest.timeLeft! : 1,
		held: standings.some((window) => window.held),
		windows: standings,
	};
}

/**
 * Weight of each candidate for a spawn: its pace, so a subscription with more left for the time left takes more
 * of the spawns. A held candidate takes none while another is open; once all are held, pace alone decides again.
 * A candidate without a reading counts as on pace.
 */
export function quotaWeights(standings: ReadonlyArray<Standing | undefined>): number[] {
	const anyOpen = standings.some((standing) => !standing?.held);
	return standings.map((standing) => {
		if (!standing) return 1;
		return standing.held && anyOpen ? 0 : standing.pace;
	});
}
