import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	isOmpProfileAllowed,
	loadRouterConfig,
	resolveActiveOmpProfile,
	updateRouterMode,
} from "./config.ts";

const FIXTURES = join(import.meta.dir, "__fixtures__");
let dir: string;

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "jev-config-test-"));
});
afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
});

let counter = 0;
/** Write a config object to a fresh temp file and load it. */
function load(raw: unknown) {
	const path = join(dir, `config-${counter++}.json`);
	writeFileSync(path, typeof raw === "string" ? raw : JSON.stringify(raw));
	return loadRouterConfig(path);
}

/** A pool that parses cleanly; tests override single fields to hit each rejection path. */
function pool(overrides: Record<string, unknown> = {}) {
	return {
		models: { a: ["acme/a"], b: ["acme/b"] },
		instructions: "Which one?",
		labels: {
			x: { criteria: "cx", use: ["a"] },
			y: { criteria: "cy", use: ["b"] },
		},
		fallback: "x",
		...overrides,
	};
}

function warningsFor(p: unknown): string[] {
	return load({ pools: { p } }).warnings;
}

describe("loadRouterConfig: valid config", () => {
	const loaded = loadRouterConfig(join(FIXTURES, "pools.valid.json"));

	test("parses without error", () => {
		expect(loaded.error).toBeUndefined();
		expect(loaded.config).toBeDefined();
	});

	test("keeps scalar settings", () => {
		const config = loaded.config!;
		expect(config.mode).toBe("prod");
		expect(config.timeoutMs).toBe(4000);
		expect(config.minConfidence).toBe(0.8);
	});

	test("normalizes and de-duplicates allowedOmpProfiles", () => {
		expect(loaded.config!.allowedOmpProfiles).toEqual(["default", "cyber"]);
	});

	test("model selectors without a level get :auto, explicit levels are kept", () => {
		const models = loaded.config!.pools.work!.models;
		expect(models.small).toEqual(["acme/small:auto"]);
		expect(models.large).toEqual(["acme/large:high", "acme/large-fallback:auto"]);
	});

	test("a string `use` is one place with one member", () => {
		const simple = loaded.config!.pools.work!.labels.simple!;
		expect("use" in simple && simple.use).toEqual([["small"]]);
	});

	test("nested `then` questions are parsed with their own fallback", () => {
		const hard = loaded.config!.pools.work!.labels.hard!;
		expect("then" in hard).toBe(true);
		if ("then" in hard) {
			expect(hard.then.fallback).toBe("deep");
			expect(Object.keys(hard.then.labels)).toEqual(["deep", "shallow"]);
		}
	});

	test("a per-question minConfidence is clamped to [0, 1]", () => {
		const hard = loaded.config!.pools.work!.labels.hard!;
		expect("then" in hard && hard.then.minConfidence).toBe(1);
	});

	test("roles pointing at a missing pool are dropped with a warning", () => {
		expect(loaded.config!.roles).toEqual({ worker: "work" });
		expect(loaded.warnings).toEqual(['role "ghost" points at pool "missing_pool", which is missing or unusable']);
	});

	test("static escalations need a marker and at least one model", () => {
		expect(loaded.config!.staticEscalations).toEqual({
			browser: { marker: "[escalate]", models: ["acme/big-model:auto"] },
		});
	});
});

describe("loadRouterConfig: shipped config", () => {
	test("config/jev-subagent-pools.json parses with no warnings", () => {
		const loaded = loadRouterConfig(join(import.meta.dir, "../../config/jev-subagent-pools.json"));
		expect(loaded.error).toBeUndefined();
		expect(loaded.warnings).toEqual([]);
		expect(Object.keys(loaded.config!.pools).length).toBeGreaterThan(0);
	});
});

describe("loadRouterConfig: file-level errors", () => {
	test("missing file", () => {
		const loaded = loadRouterConfig(join(dir, "does-not-exist.json"));
		expect(loaded.config).toBeUndefined();
		expect(loaded.error).toContain("failed to read");
	});

	test("invalid JSON", () => {
		expect(load("{ not json").error).toContain("failed to read");
	});

	test("JSON that is not an object", () => {
		const loaded = load("[1, 2]");
		expect(loaded.config).toBeUndefined();
		expect(loaded.error).toContain("must contain a JSON object");
	});
});

describe("loadRouterConfig: defaults and clamping", () => {
	test("an empty object gives the safe defaults", () => {
		const { config, warnings } = load({});
		expect(warnings).toEqual([]);
		expect(config).toEqual({
			mode: "off",
			allowedOmpProfiles: ["default"],
			timeoutMs: 6000,
			minConfidence: 0.7,
			roles: {},
			staticEscalations: {},
			pools: {},
		});
	});

	test("any mode other than prod means off", () => {
		expect(load({ mode: "shadow" }).config!.mode).toBe("off");
		expect(load({ mode: "prod" }).config!.mode).toBe("prod");
	});

	test("minConfidence defaults to 0.7 and clamps to [0, 1]", () => {
		expect(load({}).config!.minConfidence).toBe(0.7);
		expect(load({ minConfidence: 2 }).config!.minConfidence).toBe(1);
		expect(load({ minConfidence: -1 }).config!.minConfidence).toBe(0);
		expect(load({ minConfidence: "high" }).config!.minConfidence).toBe(0.7);
		expect(load({ minConfidence: 0.55 }).config!.minConfidence).toBe(0.55);
	});

	test("timeoutMs clamps to [500, 30000]", () => {
		expect(load({ timeoutMs: 10 }).config!.timeoutMs).toBe(500);
		expect(load({ timeoutMs: 999999 }).config!.timeoutMs).toBe(30000);
		expect(load({ timeoutMs: Number.NaN }).config!.timeoutMs).toBe(6000);
	});

	test("allowedOmpProfiles falls back to [default] when empty or invalid", () => {
		expect(load({ allowedOmpProfiles: [] }).config!.allowedOmpProfiles).toEqual(["default"]);
		expect(load({ allowedOmpProfiles: "cyber" }).config!.allowedOmpProfiles).toEqual(["default"]);
		expect(load({ allowedOmpProfiles: ["  ", 7] }).config!.allowedOmpProfiles).toEqual(["default"]);
	});

	test("allowedOmpProfiles lowercases names", () => {
		expect(load({ allowedOmpProfiles: ["Cyber"] }).config!.allowedOmpProfiles).toEqual(["cyber"]);
	});
});

describe("loadRouterConfig: pool rejection paths", () => {
	test("a well-formed pool is accepted", () => {
		const loaded = load({ pools: { p: pool() } });
		expect(loaded.warnings).toEqual([]);
		expect(Object.keys(loaded.config!.pools)).toEqual(["p"]);
	});

	test("pool that is not an object", () => {
		expect(warningsFor("nope")).toEqual(['pool "p" must be an object']);
	});

	test("no models", () => {
		expect(warningsFor(pool({ models: {} }))).toEqual(['pool "p" has no models']);
		expect(warningsFor(pool({ models: undefined }))).toEqual(['pool "p" has no models']);
	});

	test("members whose selector chain is empty do not count as models", () => {
		expect(warningsFor(pool({ models: { a: [], b: ["  "] } }))).toEqual(['pool "p" has no models']);
	});

	test("no instructions", () => {
		expect(warningsFor(pool({ instructions: "  " }))).toEqual(['pool "p" has no instructions']);
	});

	test("fewer than two labels", () => {
		const labels = { x: { criteria: "cx", use: ["a"] } };
		expect(warningsFor(pool({ labels }))).toEqual(['pool "p" needs at least two labels']);
	});

	test("fallback that is not a label", () => {
		expect(warningsFor(pool({ fallback: "z" }))).toEqual(['pool "p" fallback "z" is not one of its labels']);
		expect(warningsFor(pool({ fallback: undefined }))).toEqual(['pool "p" fallback "" is not one of its labels']);
	});

	test("unknown member in `use`", () => {
		const labels = {
			x: { criteria: "cx", use: ["a", "ghost"] },
			y: { criteria: "cy", use: ["b"] },
		};
		expect(warningsFor(pool({ labels }))).toEqual(['pool "p" label "x" uses "ghost", which is not in models']);
	});

	test("a member listed twice in `use`", () => {
		const labels = {
			x: { criteria: "cx", use: ["a", ["a", "b"]] },
			y: { criteria: "cy", use: ["b"] },
		};
		expect(warningsFor(pool({ labels }))).toEqual(['pool "p" label "x" lists "a" twice in "use"']);
	});

	test("label without criteria, without use, or that is not an object", () => {
		const base = { y: { criteria: "cy", use: ["b"] } };
		expect(warningsFor(pool({ labels: { x: { use: ["a"] }, ...base } }))).toEqual([
			'pool "p" label "x" has no criteria',
		]);
		expect(warningsFor(pool({ labels: { x: { criteria: "cx" }, ...base } }))).toEqual([
			'pool "p" label "x" has no "use"',
		]);
		expect(warningsFor(pool({ labels: { x: "text", ...base } }))).toEqual([
			'pool "p" label "x" must be an object',
		]);
	});

	test("label with both use and then", () => {
		const then = pool();
		const labels = {
			x: { criteria: "cx", use: ["a"], then },
			y: { criteria: "cy", use: ["b"] },
		};
		expect(warningsFor(pool({ labels }))).toEqual(['pool "p" label "x" has both "use" and "then"']);
	});

	test("`then` that is not an object", () => {
		const labels = {
			x: { criteria: "cx", then: "later" },
			y: { criteria: "cy", use: ["b"] },
		};
		expect(warningsFor(pool({ labels }))).toEqual(['pool "p" label "x" has a "then" that is not an object']);
	});

	test("a broken nested `then` question rejects the whole pool", () => {
		const labels = {
			x: { criteria: "cx", then: { instructions: "narrow", labels: {}, fallback: "q" } },
			y: { criteria: "cy", use: ["b"] },
		};
		expect(warningsFor(pool({ labels }))).toEqual([
			'pool "p" label "x": its narrower question needs at least two labels',
		]);
	});

	test("nested `then` may only use members of the pool's models", () => {
		const labels = {
			x: {
				criteria: "cx",
				then: {
					instructions: "narrow",
					labels: {
						p: { criteria: "cp", use: ["ghost"] },
						q: { criteria: "cq", use: ["a"] },
					},
					fallback: "q",
				},
			},
			y: { criteria: "cy", use: ["b"] },
		};
		const [warning] = warningsFor(pool({ labels }));
		expect(warning).toContain('uses "ghost", which is not in models');
	});

	test("a rejected pool does not prevent other pools from loading, and its roles are dropped", () => {
		const loaded = load({
			roles: { good: "ok", bad: "broken" },
			pools: { ok: pool(), broken: pool({ models: {} }) },
		});
		expect(Object.keys(loaded.config!.pools)).toEqual(["ok"]);
		expect(loaded.config!.roles).toEqual({ good: "ok" });
		expect(loaded.warnings).toEqual([
			'pool "broken" has no models',
			'role "bad" points at pool "broken", which is missing or unusable',
		]);
	});

	test("criteria may be a string, array or object but not empty", () => {
		const labels = {
			x: { criteria: { when: "easy" }, use: ["a"] },
			y: { criteria: ["hard", "very hard"], use: ["b"] },
		};
		expect(load({ pools: { p: pool({ labels }) } }).warnings).toEqual([]);
		expect(warningsFor(pool({ labels: { ...labels, x: { criteria: {}, use: ["a"] } } }))).toEqual([
			'pool "p" label "x" has no criteria',
		]);
	});
});

describe("resolveActiveOmpProfile", () => {
	test("defaults to `default`", () => {
		expect(resolveActiveOmpProfile([], {})).toBe("default");
	});

	test("`--profile x` form", () => {
		expect(resolveActiveOmpProfile(["omp", "--profile", "cyber"], {})).toBe("cyber");
	});

	test("`--profile=x` form", () => {
		expect(resolveActiveOmpProfile(["omp", "--profile=cyber"], {})).toBe("cyber");
	});

	test("names are trimmed and lowercased", () => {
		expect(resolveActiveOmpProfile(["--profile=  CyBer "], {})).toBe("cyber");
	});

	test("an empty or `default` name resolves to default", () => {
		expect(resolveActiveOmpProfile(["--profile="], {})).toBe("default");
		expect(resolveActiveOmpProfile(["--profile", "Default"], { OMP_PROFILE: "x" })).toBe("default");
	});

	test("OMP_PROFILE is used when no argv flag is present", () => {
		expect(resolveActiveOmpProfile(["omp"], { OMP_PROFILE: "work" })).toBe("work");
	});

	test("PI_PROFILE is the last resort", () => {
		expect(resolveActiveOmpProfile([], { PI_PROFILE: "legacy" })).toBe("legacy");
	});

	test("precedence: argv > OMP_PROFILE > PI_PROFILE", () => {
		const env = { OMP_PROFILE: "from-omp", PI_PROFILE: "from-pi" };
		expect(resolveActiveOmpProfile(["--profile", "from-argv"], env)).toBe("from-argv");
		expect(resolveActiveOmpProfile([], env)).toBe("from-omp");
		expect(resolveActiveOmpProfile([], { PI_PROFILE: "from-pi" })).toBe("from-pi");
	});

	test("a trailing `--profile` with no value is ignored", () => {
		expect(resolveActiveOmpProfile(["--profile"], { OMP_PROFILE: "work" })).toBe("work");
	});

	test("the first --profile flag wins", () => {
		expect(resolveActiveOmpProfile(["--profile=a", "--profile=b"], {})).toBe("a");
	});
});

describe("isOmpProfileAllowed", () => {
	test("matches the normalized profile name", () => {
		const config = { allowedOmpProfiles: ["default", "cyber"] };
		expect(isOmpProfileAllowed(config, "default")).toBe(true);
		expect(isOmpProfileAllowed(config, " Cyber ")).toBe(true);
		expect(isOmpProfileAllowed(config, "")).toBe(true);
		expect(isOmpProfileAllowed(config, "work")).toBe(false);
	});
});

describe("updateRouterMode", () => {
	test("rewrites only the mode and keeps other keys", () => {
		const path = join(dir, "mode.json");
		writeFileSync(path, JSON.stringify({ mode: "off", timeoutMs: 1234 }));
		expect(updateRouterMode("prod", path)).toEqual({ ok: true });
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ mode: "prod", timeoutMs: 1234 });
	});

	test("reports an error for a missing file", () => {
		const result = updateRouterMode("off", join(dir, "nope.json"));
		expect(result.ok).toBe(false);
		expect(result.error).toBeTruthy();
	});
});

describe("loadRouterConfig: quotaBalance", () => {
	test("absent means no quota balance", () => {
		expect(load({}).config!.quotaBalance).toBeUndefined();
	});

	test("reserve, healthyPace, and surplusPace default cleanly and clamp within bounds", () => {
		expect(load({ quotaBalance: {} }).config!.quotaBalance).toEqual({
			reserve: 0.1,
			healthyPace: 0.95,
			surplusPace: 1.5,
		});
		expect(load({ quotaBalance: { reserve: 0.25, healthyPace: 1.0, surplusPace: 1.8 } }).config!.quotaBalance).toEqual({
			reserve: 0.25,
			healthyPace: 1.0,
			surplusPace: 1.8,
		});
		expect(load({ quotaBalance: { reserve: 5, healthyPace: 2.0, surplusPace: 1.2 } }).config!.quotaBalance).toEqual({
			reserve: 0.5,
			healthyPace: 2.0,
			surplusPace: 2.0,
		});
	});

	test("providerReserve overrides are parsed and clamped to [0, 0.5]", () => {
		expect(
			load({
				quotaBalance: {
					reserve: 0.1,
					providerReserve: { anthropic: 0.15, "openai-codex": 0.05, "opencode-go": 0, bad: "x", high: 0.9 },
				},
			}).config!.quotaBalance,
		).toEqual({
			reserve: 0.1,
			providerReserve: { anthropic: 0.15, "openai-codex": 0.05, "opencode-go": 0, high: 0.5 },
			healthyPace: 0.95,
			surplusPace: 1.5,
		});
	});

	test("a quotaBalance that is not an object is dropped with a warning", () => {
		const { config, warnings } = load({ quotaBalance: true });
		expect(config!.quotaBalance).toBeUndefined();
		expect(warnings).toEqual(["quotaBalance must be an object"]);
	});
});

describe("loadRouterConfig: pools that ask no question", () => {
	const models = { a: ["acme/a"], b: ["acme/b:high"] };

	test("a pool with `use` and no labels allows those members directly", () => {
		const { config, warnings } = load({ pools: { p: { models, use: [["a", "b"]] } } });
		expect(warnings).toEqual([]);
		expect(config!.pools.p).toEqual({ models: { a: ["acme/a:auto"], b: ["acme/b:high"] }, use: [["a", "b"]] });
	});

	test("a string `use` is one place with one member", () => {
		expect(load({ pools: { p: { models, use: "b" } } }).config!.pools.p).toMatchObject({ use: [["b"]] });
	});

	test("unknown members, an empty `use`, or `use` beside labels reject the pool", () => {
		expect(warningsFor({ models, use: ["a", "ghost"] })).toEqual(['pool "p" uses "ghost", which is not in models']);
		expect(warningsFor({ models, use: [] })).toEqual(['pool "p" has an empty "use"']);
		expect(warningsFor(pool({ use: ["a"] }))).toEqual(['pool "p" has both "use" and "labels"']);
	});
});

describe("loadRouterConfig: member order and reviews", () => {
	const models = { a: ["acme/a"], b: ["acme/b"], c: ["acme/c"] };

	test("`use` lists places in order, and a nested list makes its members share one place", () => {
		const { config, warnings } = load({ pools: { p: { models, use: ["a", ["b", "c"]] } } });
		expect(warnings).toEqual([]);
		expect(config!.pools.p).toMatchObject({ use: [["a"], ["b", "c"]] });
	});

	test("a pool names the pools whose code it reviews; unknown names are dropped with a warning", () => {
		const { config, warnings } = load({ pools: { work: pool(), review: { models, use: [["a", "b"]], reviews: ["work", "ghost"] } } });
		expect(config!.pools.review!.reviews).toEqual(["work"]);
		expect(warnings).toEqual(['pool "review" reviews "ghost", which is missing or unusable']);
	});
});
