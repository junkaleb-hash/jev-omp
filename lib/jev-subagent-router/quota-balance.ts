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

/** Thresholds that classify a non-held subscription's pace into surplus, healthy, or tight tiers. */
export interface QuotaPolicy {
	/** Pace at or above which surplus quota is spent first so it does not expire unused. */
	surplusPace: number;
	/** Pace at or above which a subscription is healthy and preference order applies. */
	healthyPace: number;
}

export const DEFAULT_QUOTA_POLICY: QuotaPolicy = {
	surplusPace: 1.5,
	healthyPace: 0.95,
};

export type QuotaTier = "surplus" | "healthy" | "tight" | "held";

/** The active candidates chosen by quota-first selection, their tier, and the members skipped ahead of them. */
export interface PlacePick {
	members: string[];
	tier: QuotaTier;
	/** Members passed over because a usage window is at or under its floor. */
	held: string[];
	/** Members passed over because their pace fell below `healthyPace` while another candidate was healthy or surplus. */
	tight: string[];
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
 * Pick active candidates with quota first and preference order second:
 * 1. Surplus (`pace >= surplusPace`): burn expiring allowance first across all surplus members.
 * 2. Healthy (`pace >= healthyPace`): follow `order` and pick the first place with a healthy member.
 * 3. Tight (`pace < healthyPace`, not held): share across all non-held tight members by pace.
 * 4. Held (all members at or under their floor): fall back to all members by pace.
 * A member without a reading counts as on pace (`1`) and is never held.
 */
export function openPlace(
	order: ReadonlyArray<readonly string[]>,
	standingOf: (member: string) => Standing | undefined,
	policy: QuotaPolicy = DEFAULT_QUOTA_POLICY,
): PlacePick {
	const all = order.flat();
	const isHeld = (member: string) => Boolean(standingOf(member)?.held);
	const paceOf = (member: string) => standingOf(member)?.pace ?? 1;
	const allHeld = all.filter(isHeld);
	const nonHeld = all.filter((member) => !isHeld(member));

	const surplus = nonHeld.filter((member) => paceOf(member) >= policy.surplusPace);
	if (surplus.length > 0) {
		const tight = nonHeld.filter((member) => paceOf(member) < policy.healthyPace);
		return { members: surplus, tier: "surplus", held: allHeld, tight };
	}

	const passedHeld: string[] = [];
	const passedTight: string[] = [];
	for (const place of order) {
		const healthy = place.filter((member) => !isHeld(member) && paceOf(member) >= policy.healthyPace);
		passedHeld.push(...place.filter(isHeld));
		passedTight.push(...place.filter((member) => !isHeld(member) && paceOf(member) < policy.healthyPace));
		if (healthy.length > 0) return { members: healthy, tier: "healthy", held: passedHeld, tight: passedTight };
	}

	if (nonHeld.length > 0) {
		return { members: nonHeld, tier: "tight", held: allHeld, tight: [] };
	}

	return { members: all, tier: "held", held: allHeld, tight: [] };
}
