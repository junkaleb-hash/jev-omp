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

	test("the first place takes the spawn while one of its members is above its floor, however far ahead the rest are", () => {
		const standings = of({ sol: standing(0.3), opus: standing(2), neon: standing(2) });
		expect(openPlace([["sol"], ["opus", "neon"]], standings)).toEqual({ members: ["sol"], held: [] });
	});

	test("a held member leaves its place to the others in it", () => {
		const standings = of({ opus: standing(1), neon: standing(0.7, true), sol: standing(1) });
		expect(openPlace([["opus", "neon"], ["sol"]], standings)).toEqual({ members: ["opus"], held: ["neon"] });
	});

	test("a place whose members are all held passes the spawn to the next place", () => {
		const standings = of({ sol: standing(0.9, true), opus: standing(1), neon: standing(0.5) });
		expect(openPlace([["sol"], ["opus", "neon"]], standings)).toEqual({ members: ["opus", "neon"], held: ["sol"] });
	});

	test("once every member is held, all of them take part again and pace decides", () => {
		const standings = of({ sol: standing(0.4, true), opus: standing(0.2, true) });
		expect(openPlace([["sol"], ["opus"]], standings)).toEqual({ members: ["sol", "opus"], held: ["sol", "opus"] });
	});

	test("a member without a reading is never held", () => {
		expect(openPlace([["sol"], ["opus"]], of({ sol: undefined, opus: standing(1) }))).toEqual({ members: ["sol"], held: [] });
	});
});
