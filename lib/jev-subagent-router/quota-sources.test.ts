import { describe, expect, test } from "bun:test";
import type { QuotaSnapshot, Standing } from "./quota-balance.ts";
import { parseAgyUsage, parseOmpUsage, parseSelector, placeWeights, quotaSourcesFor, standingsFor, windowsFor } from "./quota-sources.ts";

const HOUR = 3_600_000;
const WEEK = 168 * HOUR;
const NOW = Date.parse("2026-11-27T17:15:38Z");

function limit(id: string, remainingFraction: number, durationMs: number | null, resetsAt: string, tier?: string) {
	return {
		id,
		scope: { windowId: id, ...(tier ? { tier } : { shared: true }) },
		window: { durationMs, resetsAt: Date.parse(resetsAt) },
		amount: { used: 0, limit: 100, remainingFraction, unit: "percent" },
		status: "ok",
	};
}

/** `omp usage --json` as read at 2026-11-27 17:15 UTC, cut down to the fields that matter. */
const OMP_USAGE = JSON.stringify({
	generatedAt: NOW,
	reports: [
		{
			provider: "anthropic",
			fetchedAt: NOW - 60_000,
			limits: [
				limit("anthropic:5h", 0.31, 5 * HOUR, "2026-11-27T17:50:00Z"),
				limit("anthropic:7d", 0.98, WEEK, "2026-12-04T17:00:00Z"),
				limit("anthropic:7d:fable", 0.98, WEEK, "2026-12-04T17:00:00Z", "fable"),
			],
		},
		{ provider: "openai-codex", fetchedAt: NOW, limits: [limit("openai-codex:primary", 0.79, WEEK, "2026-12-03T08:40:22Z")] },
		{
			provider: "opencode-go",
			fetchedAt: NOW,
			limits: [
				limit("rolling-5h", 1, 5 * HOUR, "2026-11-27T22:15:38Z"),
				limit("weekly", 0.99, WEEK, "2026-11-30T00:00:00Z"),
				limit("monthly", 1, null, "2026-12-17T12:30:00Z"),
			],
		},
		{ provider: "zai", fetchedAt: NOW, limits: [limit("zai:5h", 0.76, 5 * HOUR, "2026-11-27T20:00:00Z")] },
	],
});

/** `agy -p "/usage" --output-format json` as agy 1.5.18 printed it at the same time, descriptions removed. */
const AGY_USAGE = JSON.stringify({
	conversation_id: "",
	status: "SUCCESS",
	num_turns: 0,
	command: {
		name: "usage",
		data: {
			groups: [
				{
					name: "Gemini Models",
					buckets: [
						{ id: "gemini-weekly", window: "weekly", remaining_fraction: 0.5574, reset_time: "2026-12-03T07:01:54Z" },
						{ id: "gemini-5h", window: "5h", remaining_fraction: 0.989, reset_time: "2026-11-27T22:02:32Z" },
					],
				},
				{
					name: "Claude and GPT models",
					buckets: [
						{ id: "3p-weekly", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
						{ id: "3p-5h", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
					],
				},
			],
		},
	},
});

describe("parseOmpUsage", () => {
	const readings = parseOmpUsage(OMP_USAGE, ["anthropic", "openai-codex", "opencode-go"], NOW);

	test("reads each asked provider and keeps tiers as scopes", () => {
		const anthropic = readings.anthropic as QuotaSnapshot;
		expect(anthropic.fetchedAt).toBe(NOW - 60_000);
		expect(anthropic.windows.map((window) => [window.id, window.scope])).toEqual([
			["anthropic:5h", undefined],
			["anthropic:7d", undefined],
			["anthropic:7d:fable", "fable"],
		]);
		expect((readings["openai-codex"] as QuotaSnapshot).windows).toEqual([
			{ id: "openai-codex:primary", remaining: 0.79, durationMs: WEEK, resetsAt: Date.parse("2026-12-03T08:40:22Z"), scope: undefined },
		]);
		expect(Object.keys(readings).sort()).toEqual(["anthropic", "openai-codex", "opencode-go"]);
	});

	test("a window without a length is kept without one", () => {
		const monthly = (readings["opencode-go"] as QuotaSnapshot).windows[2]!;
		expect(monthly).toEqual({ id: "monthly", remaining: 1, durationMs: undefined, resetsAt: Date.parse("2026-12-17T12:30:00Z"), scope: undefined });
	});

	test("with several accounts, reads the one with the most left in its emptiest shared window", () => {
		const both = JSON.stringify({
			reports: [
				{ provider: "anthropic", fetchedAt: NOW, limits: [limit("anthropic:7d", 0.02, WEEK, "2026-12-01T00:00:00Z")] },
				{ provider: "anthropic", fetchedAt: NOW, limits: [limit("anthropic:7d", 0.8, WEEK, "2026-12-01T00:00:00Z")] },
			],
		});
		expect((parseOmpUsage(both, ["anthropic"], NOW).anthropic as QuotaSnapshot).windows[0]!.remaining).toBe(0.8);
	});

	test("a provider omp says nothing about, and output that is not JSON, give reasons instead of throwing", () => {
		expect(parseOmpUsage(OMP_USAGE, ["xai-oauth"], NOW)).toEqual({ "xai-oauth": "omp reported no usage windows for xai-oauth" });
		expect(parseOmpUsage("Not logged in", ["anthropic"], NOW)).toEqual({ anthropic: "omp usage output could not be read" });
		expect(typeof parseOmpUsage('{"reports":[null,{"provider":"anthropic","limits":[null]}]}', ["anthropic"], NOW).anthropic).toBe("string");
	});
});

describe("parseAgyUsage", () => {
	test("reads both allowances, scoped by group, with an epoch refill read as not counting yet", () => {
		const snapshot = parseAgyUsage(AGY_USAGE, NOW) as QuotaSnapshot;
		expect(snapshot.fetchedAt).toBe(NOW);
		expect(snapshot.windows).toEqual([
			{ id: "gemini-weekly", remaining: 0.5574, durationMs: WEEK, resetsAt: Date.parse("2026-12-03T07:01:54Z"), scope: "gemini" },
			{ id: "gemini-5h", remaining: 0.989, durationMs: 5 * HOUR, resetsAt: Date.parse("2026-11-27T22:02:32Z"), scope: "gemini" },
			{ id: "3p-weekly", remaining: 1, durationMs: WEEK, resetsAt: undefined, scope: "3p" },
			{ id: "3p-5h", remaining: 1, durationMs: 5 * HOUR, resetsAt: undefined, scope: "3p" },
		]);
	});

	test("a reply that ran as a model turn instead of the usage command gives a reason", () => {
		const turn = JSON.stringify({ conversation_id: "930942be", status: "SUCCESS", response: "Here is your usage", num_turns: 1 });
		expect(parseAgyUsage(turn, NOW)).toBe("agy returned no usage windows");
		expect(parseAgyUsage("Error: not signed in", NOW)).toBe("agy usage output could not be read");
	});
});

describe("windowsFor", () => {
	const anthropic = parseOmpUsage(OMP_USAGE, ["anthropic"], NOW).anthropic as QuotaSnapshot;
	const agy = parseAgyUsage(AGY_USAGE, NOW) as QuotaSnapshot;

	test("a model counts the shared windows and its own tier only", () => {
		expect(windowsFor(anthropic, "anthropic", "claude-opus-5-5").map((window) => window.id)).toEqual(["anthropic:5h", "anthropic:7d"]);
		expect(windowsFor(anthropic, "anthropic", "claude-sonnet-5-5").map((window) => window.id)).toEqual(["anthropic:5h", "anthropic:7d"]);
		expect(windowsFor(anthropic, "anthropic", "claude-fable-5-2")).toHaveLength(3);
	});

	test("agy's Gemini models count the Gemini allowance, its other models the other one", () => {
		expect(windowsFor(agy, "antigravity-cli", "gemini-4-hydrogen").map((window) => window.id)).toEqual(["gemini-weekly", "gemini-5h"]);
		expect(windowsFor(agy, "antigravity-cli", "claude-opus-5-5").map((window) => window.id)).toEqual(["3p-weekly", "3p-5h"]);
	});
});

describe("standingsFor", () => {
	const snapshots = {
		...(parseOmpUsage(OMP_USAGE, ["anthropic", "openai-codex", "opencode-go"], NOW) as Record<string, QuotaSnapshot>),
		"antigravity-cli": parseAgyUsage(AGY_USAGE, NOW) as QuotaSnapshot,
	};

	test("the paces of the four subscriptions at 2026-11-27 17:15 UTC", () => {
		const standings = standingsFor(
			[
				"anthropic/claude-opus-5-5:auto",
				"anthropic/claude-sonnet-5-5:auto",
				"antigravity-cli/gemini-4-neon:xhigh",
				"antigravity-cli/gemini-4-hydrogen:xhigh",
				"openai-codex/gpt-6.2-sol:auto",
				"openai-codex/gpt-6.1-terra:xhigh",
				"opencode-go/deepseek-v4.1-flash:auto",
			],
			snapshots,
			0.1,
			NOW,
		);
		const pace = (selector: string) => standings.get(selector)!.pace;
		const weekLeft = (resetsAt: string) => (Date.parse(resetsAt) - NOW) / WEEK;
		expect(pace("anthropic/claude-opus-5-5:auto")).toBeCloseTo(0.98 / weekLeft("2026-12-04T17:00:00Z"), 12);
		expect(pace("anthropic/claude-sonnet-5-5:auto")).toBe(pace("anthropic/claude-opus-5-5:auto"));
		expect(pace("antigravity-cli/gemini-4-neon:xhigh")).toBeCloseTo(0.5574 / weekLeft("2026-12-03T07:01:54Z"), 12);
		expect(pace("antigravity-cli/gemini-4-hydrogen:xhigh")).toBe(pace("antigravity-cli/gemini-4-neon:xhigh"));
		expect(pace("openai-codex/gpt-6.2-sol:auto")).toBeCloseTo(0.79 / weekLeft("2026-12-03T08:40:22Z"), 12);
		expect(pace("opencode-go/deepseek-v4.1-flash:auto")).toBeCloseTo(0.99 / weekLeft("2026-11-30T00:00:00Z"), 12);
		// Rounded, as reported to the user: 0.98 / 0.70 / 0.98 / 3.04.
		expect(
			["anthropic/claude-opus-5-5:auto", "antigravity-cli/gemini-4-neon:xhigh", "openai-codex/gpt-6.2-sol:auto", "opencode-go/deepseek-v4.1-flash:auto"].map(
				(selector) => Math.round(pace(selector) * 100) / 100,
			),
		).toEqual([0.98, 0.7, 0.98, 3.04]);
		expect([...standings.values()].some((standing) => standing!.held)).toBe(false);
	});

	test("a selector whose provider has no reading has no standing", () => {
		const standings = standingsFor(["zai/glm-5.3:auto", "no-provider"], snapshots, 0.1, NOW);
		expect([...standings.values()]).toEqual([undefined, undefined]);
	});
});

describe("placeWeights", () => {
	const standing = (pace: number, held = false): Standing => ({ pace, held, windows: [] });

	test("two models on one subscription split its share, so together they weigh as one", () => {
		const selectors = [
			"openai-codex/gpt-6.1-terra:xhigh",
			"anthropic/claude-sonnet-5-5:auto",
			"anthropic/claude-haiku-5-5:xhigh",
			"opencode-go/deepseek-v4.1-flash:auto",
		];
		const claude = standing(0.98);
		const standings = new Map<string, Standing | undefined>([
			[selectors[0]!, standing(0.96)],
			[selectors[1]!, claude],
			[selectors[2]!, claude],
			[selectors[3]!, standing(3.04)],
		]);
		expect(placeWeights(selectors, standings)).toEqual([0.96, 0.49, 0.49, 3.04]);
	});

	test("Gemini and the other models on agy are separate allowances", () => {
		const selectors = ["antigravity-cli/gemini-4-neon:xhigh", "antigravity-cli/claude-opus-5-5:high"];
		const standings = new Map<string, Standing | undefined>(selectors.map((selector) => [selector, standing(1)]));
		expect(placeWeights(selectors, standings)).toEqual([1, 1]);
	});

	test("a selector without a reading weighs as on pace", () => {
		const selectors = ["anthropic/claude-sonnet-5-5:auto", "openai-codex/gpt-6.1-terra:xhigh"];
		const standings = new Map<string, Standing | undefined>([
			[selectors[0]!, undefined],
			[selectors[1]!, standing(0.5)],
		]);
		expect(placeWeights(selectors, standings)).toEqual([1, 0.5]);
	});
});

describe("parseSelector", () => {
	test("splits provider and model and drops the level", () => {
		expect(parseSelector("antigravity-cli/gemini-4-neon:xhigh")).toEqual({ provider: "antigravity-cli", model: "gemini-4-neon" });
		expect(parseSelector("opencode-go/deepseek-v4.1-flash")).toEqual({ provider: "opencode-go", model: "deepseek-v4.1-flash" });
		expect(parseSelector("claude-opus-5-5")).toBeUndefined();
	});
});

describe("quotaSourcesFor", () => {
	test("one omp command for every provider omp reads, one agy command for Antigravity", () => {
		const sources = quotaSourcesFor(["opencode-go", "anthropic", "antigravity-cli", "openai-codex", "anthropic", "zai"]);
		expect(sources.map((source) => [source.id, source.providers])).toEqual([
			["omp", ["anthropic", "openai-codex", "opencode-go"]],
			["agy", ["antigravity-cli"]],
		]);
		expect(sources[1]!.argv).toEqual(["agy", "-p", "/usage", "--output-format", "json"]);
		expect(sources[1]!.parse(AGY_USAGE, NOW)["antigravity-cli"]).toEqual(parseAgyUsage(AGY_USAGE, NOW));
	});

	test("omp is asked under the session's profile", () => {
		expect(quotaSourcesFor(["anthropic"])[0]!.env).toBeUndefined();
		expect(quotaSourcesFor(["anthropic"], "cyber")[0]!.env).toEqual({ OMP_PROFILE: "cyber" });
	});

	test("providers without a reading need no command", () => {
		expect(quotaSourcesFor(["zai", "xai-oauth"])).toEqual([]);
	});
});

describe("standingsFor: per-provider reserve", () => {
	test("applies providerReserve overrides while falling back to the default reserve", () => {
		const snapshots = {
			anthropic: {
				fetchedAt: NOW,
				windows: [{ id: "anthropic:7d", remaining: 0.12, durationMs: WEEK, resetsAt: NOW + WEEK }],
			},
			"openai-codex": {
				fetchedAt: NOW,
				windows: [{ id: "openai-codex:primary", remaining: 0.08, durationMs: WEEK, resetsAt: NOW + WEEK }],
			},
			"opencode-go": {
				fetchedAt: NOW,
				windows: [{ id: "weekly", remaining: 0.02, durationMs: WEEK, resetsAt: NOW + WEEK }],
			},
		};
		const standings = standingsFor(
			["anthropic/claude-opus-5-5:auto", "openai-codex/gpt-6.2-sol:auto", "opencode-go/deepseek-v4.1-flash:auto"],
			snapshots,
			0.1,
			NOW,
			{ anthropic: 0.15, "openai-codex": 0.05, "opencode-go": 0 },
		);
		// 12% <= 15% floor -> anthropic held; 8% > 5% -> codex open; 2% > 0% -> opencode-go open.
		expect(standings.get("anthropic/claude-opus-5-5:auto")?.held).toBe(true);
		expect(standings.get("openai-codex/gpt-6.2-sol:auto")?.held).toBe(false);
		expect(standings.get("opencode-go/deepseek-v4.1-flash:auto")?.held).toBe(false);
	});
});
