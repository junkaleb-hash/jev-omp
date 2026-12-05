import { describe, expect, test } from "bun:test";
import { openPlace, type Standing, standingOf } from "./quota-balance.ts";

const HOUR = 3_600_000;
const WEEK = 168 * HOUR;
const NOW = 1_800_000_000_000;

describe("standingOf", () => {
	test("pace is the weekly share left over the share of the week still to run", () => {
		// 56% left with 80% of the week to go: 0.7 of what an even spend needs.
		const standing = standingOf([{ id: "weekly", remaining: 0.56, durationMs: WEEK, resetsAt: NOW + 0.8 * WEEK }], 0.1, NOW)!;
		expect(standing.pace).toBeCloseTo(0.7, 10);
		expect(standing.held).toBe(false);
	});

	test("only the longest window sets the pace; a short window that is not at its floor changes nothing", () => {
		const weekly = { id: "7d", remaining: 0.98, durationMs: WEEK, resetsAt: NOW + 0.998 * WEEK };
		// The 5h window has 31% left and refills in 30 minutes: far above its floor, so it neither raises nor lowers the pace.
		const standing = standingOf([{ id: "5h", remaining: 0.31, durationMs: 5 * HOUR, resetsAt: NOW + 0.5 * HOUR }, weekly], 0.1, NOW)!;
		expect(standing.pace).toBeCloseTo(0.98 / 0.998, 10);
		expect(standing.held).toBe(false);
	});

	test("a short window at its floor holds the model back while the weekly pace stays as it is", () => {
		const standing = standingOf(
			[
				{ id: "weekly", remaining: 0.56, durationMs: WEEK, resetsAt: NOW + 0.8 * WEEK },
				{ id: "5h", remaining: 0.004, durationMs: 5 * HOUR, resetsAt: NOW + 2.5 * HOUR },
			],
			0.1,
			NOW,
		)!;
		expect(standing.held).toBe(true);
		expect(standing.windows[1]).toMatchObject({ floor: 0.05, held: true });
		expect(standing.pace).toBeCloseTo(0.7, 10);
	});

	test("the floor shrinks with the time left, so a window about to refill is not held", () => {
		const fresh = standingOf([{ id: "7d", remaining: 0.08, durationMs: WEEK, resetsAt: NOW + WEEK }], 0.1, NOW)!;
		expect(fresh.held).toBe(true);
		// The same 8% six hours before the refill: the floor is 10% of 6h/168h, about 0.36%.
		const late = standingOf([{ id: "7d", remaining: 0.08, durationMs: WEEK, resetsAt: NOW + 6 * HOUR }], 0.1, NOW)!;
		expect(late.windows[0]!.floor).toBeCloseTo(0.1 * (6 / 168), 10);
		expect(late.held).toBe(false);
		expect(late.pace).toBeCloseTo(0.08 / (6 / 168), 10);
	});

	test("a window whose refill passed since the reading counts as full with a whole window ahead", () => {
		const standing = standingOf([{ id: "5h", remaining: 0, durationMs: 5 * HOUR, resetsAt: NOW - 1 }], 0.1, NOW)!;
		expect(standing.windows[0]).toMatchObject({ remaining: 1, timeLeft: 1, held: false, resetsAt: undefined });
		expect(standing.pace).toBe(1);
	});

	test("a window of unknown length never sets the pace, and its floor is the full reserve", () => {
		const standing = standingOf(
			[
				{ id: "weekly", remaining: 0.99, durationMs: WEEK, resetsAt: NOW + 0.326 * WEEK },
				{ id: "monthly", remaining: 0.08, resetsAt: NOW + 400 * HOUR },
			],
			0.1,
			NOW,
		)!;
		expect(standing.pace).toBeCloseTo(0.99 / 0.326, 10);
		expect(standing.windows[1]).toMatchObject({ timeLeft: undefined, floor: 0.1, held: true });
	});

	test("no windows means no standing", () => {
		expect(standingOf([], 0.1, NOW)).toBeUndefined();
	});
});

function standing(pace: number, held = false): Standing {
	return { pace, held, windows: [] };
}

describe("openPlace", () => {
	const of = (standings: Record<string, Standing | undefined>) => (member: string) => standings[member];

	test("surplus quota takes priority over preference order so expiring allowance gets used", () => {
		const standings = of({ sol: standing(1.0), neon: standing(1.6), opus: standing(1.8) });
		expect(openPlace([["sol"], ["neon"], ["opus"]], standings)).toEqual({
			members: ["neon", "opus"],
			tier: "surplus",
			held: [],
			tight: [],
		});
	});

	test("when healthy and none is surplus, preference order decides", () => {
		const standings = of({ sol: standing(1.0), neon: standing(1.4), opus: standing(1.1) });
		expect(openPlace([["sol"], ["neon"], ["opus"]], standings)).toEqual({
			members: ["sol"],
			tier: "healthy",
			held: [],
			tight: [],
		});
	});

	test("a tight preferred member steps aside for the next healthy candidate", () => {
		// Real-world downgraded Codex case: sol pace 0.61 < 0.95, while neon (1.42) and opus (1.03) are healthy.
		const standings = of({ sol: standing(0.61), neon: standing(1.42), opus: standing(1.03) });
		expect(openPlace([["sol"], ["neon"], ["opus"]], standings)).toEqual({
			members: ["neon"],
			tier: "healthy",
			held: [],
			tight: ["sol"],
		});
	});

	test("a held member leaves its place to the healthy others in it", () => {
		const standings = of({ opus: standing(1), neon: standing(0.7, true), sol: standing(1) });
		expect(openPlace([["opus", "neon"], ["sol"]], standings)).toEqual({
			members: ["opus"],
			tier: "healthy",
			held: ["neon"],
			tight: [],
		});
	});

	test("when every non-held candidate is tight, all non-held members share by pace", () => {
		const standings = of({ sol: standing(0.4), neon: standing(0.8), opus: standing(0.7, true) });
		expect(openPlace([["sol"], ["neon"], ["opus"]], standings)).toEqual({
			members: ["sol", "neon"],
			tier: "tight",
			held: ["opus"],
			tight: [],
		});
	});

	test("once every member is held, all of them take part again and pace decides", () => {
		const standings = of({ sol: standing(0.4, true), opus: standing(0.2, true) });
		expect(openPlace([["sol"], ["opus"]], standings)).toEqual({
			members: ["sol", "opus"],
			tier: "held",
			held: ["sol", "opus"],
			tight: [],
		});
	});

	test("a member without a reading counts as healthy (pace 1) and is never held", () => {
		expect(openPlace([["sol"], ["opus"]], of({ sol: undefined, opus: standing(1) }))).toEqual({
			members: ["sol"],
			tier: "healthy",
			held: [],
			tight: [],
		});
	});
});
