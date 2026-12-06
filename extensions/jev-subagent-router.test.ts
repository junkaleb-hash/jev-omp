import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { QuotaWindow } from "../lib/jev-subagent-router/quota-balance.ts";
import jevSubagentRouter from "./jev-subagent-router.ts";

// Drives the extension end to end with a fake `pi`, a fake model registry and a stubbed `fetch`.
// os.homedir() points at a throwaway directory (see test/setup.ts), so no real OMP state is touched.

const AGENT_DIR = join(homedir(), ".omp/agent");
const LOG_DIR = join(AGENT_DIR, "logs/jev-subagent-router");
const realFetch = globalThis.fetch;
const JUDGE_ORIGIN = "https://judge.invalid";

/** Requests that reached the default guard instead of an explicitly configured stub. */
let blocked: string[] = [];

/** Default `fetch`: only the warm-up HEAD to the fake judge origin is allowed; everything else is rejected and recorded. */
function installNetworkGuard(): void {
	blocked = [];
	globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
		const method = init?.method ?? "GET";
		if (method === "HEAD" && String(url).startsWith(JUDGE_ORIGIN)) return new Response(null, { status: 200 });
		blocked.push(`${method} ${String(url)}`);
		throw new Error(`unexpected network request: ${method} ${String(url)}`);
	}) as typeof fetch;
}

const POOLS = {
	mode: "prod",
	allowedOmpProfiles: ["default"],
	timeoutMs: 2000,
	minConfidence: 0.7,
	roles: { worker: "work" },
	staticEscalations: { "computer-use": { marker: "[escalate]", models: ["acme/big:auto"] } },
	pools: {
		work: {
			models: { fast: ["acme/fast:auto"], slow: ["acme/slow:high"] },
			instructions: "Which kind of work is this?",
			labels: {
				easy: { criteria: "easy work", use: ["fast"] },
				hard: { criteria: "hard work", use: ["slow"] },
			},
			fallback: "hard",
		},
	},
};

const HOUR = 3_600_000;
const WEEK = 168 * HOUR;

/** A weekly usage window read at `readAt` with `left` of it remaining and `timeLeft` of the week to go. */
function weekly(id: string, left: number, timeLeft: number, readAt: number, scope?: string): QuotaWindow {
	return { id, remaining: left, durationMs: WEEK, resetsAt: readAt + timeLeft * WEEK, scope };
}

/**
 * Seed the shared usage cache with each provider's windows, as just checked, so the extension reads it instead of
 * running `omp` and `agy`, and start from an empty turn ledger.
 */
function writeQuota(windowsByProvider: Record<string, QuotaWindow[]>, readAt = Date.now()): void {
	mkdirSync(LOG_DIR, { recursive: true });
	rmSync(join(LOG_DIR, "turns.json"), { force: true });
	const entries = Object.fromEntries(
		Object.entries(windowsByProvider).map(([provider, windows]) => [
			provider,
			{ checkedAt: Date.now(), snapshot: { fetchedAt: readAt, windows } },
		]),
	);
	writeFileSync(join(LOG_DIR, "quota.json"), JSON.stringify(entries));
}

function writeConfig(config: unknown): void {
	mkdirSync(AGENT_DIR, { recursive: true });
	writeFileSync(join(AGENT_DIR, "jev-subagent-pools.json"), JSON.stringify(config));
	writeFileSync(join(AGENT_DIR, "config.yml"), "modelRoles:\n  judge: acme/jev:auto\n");
}

interface FetchStub {
	posts: number;
}

/** Stub the judge endpoint: every question is answered with `choose(questionId)` at the given confidence. */
function stubJudge(choose: (id: string) => string, confidence = 0.95, status = 200): FetchStub {
	const stub: FetchStub = { posts: 0 };
	globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
		if (init?.method !== "POST") return new Response(null, { status: 200 });
		stub.posts++;
		if (status !== 200) return new Response("rejected", { status });
		const body = JSON.parse(String(init.body)) as { questions: Record<string, unknown> };
		const answers = Object.fromEntries(
			Object.keys(body.questions).map((id) => {
				const choice = choose(id);
				return [id, { choice, confidence, probabilities: { [choice]: confidence } }];
			}),
		);
		return new Response(JSON.stringify({ model: "jev", answers, usage: { input_tokens: 50 } }), { status: 200 });
	}) as typeof fetch;
	return stub;
}

type Handler = (event: any, ctx: any) => Promise<any> | any;

async function startExtension(options: { profile?: string; modelId?: string } = {}) {
	// Pin the profile explicitly so an inherited OMP_PROFILE / PI_PROFILE cannot leak into the test.
	const previous = { OMP_PROFILE: process.env.OMP_PROFILE, PI_PROFILE: process.env.PI_PROFILE };
	process.env.OMP_PROFILE = options.profile ?? "default";
	delete process.env.PI_PROFILE;
	const handlers = new Map<string, Handler>();
	const commands = new Map<string, unknown>();
	try {
		jevSubagentRouter({
			setLabel() {},
			on: (name: string, handler: Handler) => void handlers.set(name, handler),
			registerCommand: (name: string, command: unknown) => void commands.set(name, command),
		} as never);
	} finally {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}

	const ctx = {
		sessionManager: { getSessionId: () => "session-1234567890" },
		modelRegistry: {
			find: (provider: string, id: string) => ({ provider, id, baseUrl: JUDGE_ORIGIN, cost: { input: 0 } }),
			resolver: () => "test-key",
		},
		agent: { kind: "main" },
		model: { id: options.modelId ?? "spawner-model" },
		hasUI: false,
	};
	await handlers.get("session_start")!({}, ctx);
	return {
		commands,
		toolCall: (input: unknown, toolName = "task") => handlers.get("tool_call")!({ toolName, input }, ctx),
		spawn: (spawnKey: string | undefined, agent: string, invocationKind = "task") =>
			handlers.get("before_subagent_spawn")!({ invocationKind, spawnKey, agent }, ctx),
	};
}

beforeEach(() => {
	writeConfig(POOLS);
	installNetworkGuard();
});
afterEach(() => {
	globalThis.fetch = realFetch;
	expect(blocked).toEqual([]);
});
afterAll(() => rmSync(AGENT_DIR, { recursive: true, force: true }));

describe("jev-subagent-router extension", () => {
	test("routes a configured role: names the task and applies the chosen model at spawn", async () => {
		const stub = stubJudge(() => "easy");
		const ext = await startExtension();
		const result = await ext.toolCall({ agent: "worker", task: "rename a variable" });
		expect(stub.posts).toBe(1);
		expect(result.input.name).toMatch(/^JevR\d+$/);
		const spawn = await ext.spawn(result.input.name, "worker");
		expect(spawn.model).toEqual(["acme/fast:auto"]);
		expect(spawn.note).toContain("[jev:work] easy");
	});

	test("a pending route is consumed by exactly one spawn", async () => {
		stubJudge(() => "easy");
		const ext = await startExtension();
		const result = await ext.toolCall({ agent: "worker", task: "x" });
		expect(await ext.spawn(result.input.name, "worker")).toBeDefined();
		expect(await ext.spawn(result.input.name, "worker")).toBeUndefined();
	});

	test("keeps a caller-chosen name instead of injecting one", async () => {
		stubJudge(() => "hard");
		const ext = await startExtension();
		const result = await ext.toolCall({ agent: "worker", name: "Mine", task: "x" });
		expect(result).toBeUndefined();
		expect((await ext.spawn("Mine", "worker")).model).toEqual(["acme/slow:high"]);
	});

	test("an explicit model is left alone", async () => {
		const stub = stubJudge(() => "easy");
		const ext = await startExtension();
		const result = await ext.toolCall({ agent: "worker", task: "x", model: "acme/pinned" });
		expect(result).toBeUndefined();
		expect(stub.posts).toBe(0);
	});

	test("roles that are not configured are left alone", async () => {
		const stub = stubJudge(() => "easy");
		const ext = await startExtension();
		expect(await ext.toolCall({ agent: "unlisted", task: "x" })).toBeUndefined();
		expect(await ext.toolCall({ task: "no agent given" })).toBeUndefined();
		expect(stub.posts).toBe(0);
	});

	test("tools other than `task` are ignored", async () => {
		const stub = stubJudge(() => "easy");
		const ext = await startExtension();
		expect(await ext.toolCall({ agent: "worker", task: "x" }, "bash")).toBeUndefined();
		expect(stub.posts).toBe(0);
	});

	test("batched tasks are routed per entry and only configured roles are named", async () => {
		stubJudge(() => "easy");
		const ext = await startExtension();
		const result = await ext.toolCall({
			context: "shared",
			tasks: [
				{ agent: "worker", task: "a" },
				{ agent: "unlisted", task: "b" },
				{ agent: "worker", task: "c", model: "acme/pinned" },
			],
		});
		expect(result.input.tasks[0].name).toMatch(/^JevR\d+$/);
		expect(result.input.tasks[1].name).toBeUndefined();
		expect(result.input.tasks[2].name).toBeUndefined();
	});

	test("a judge failure falls back to the pool's fallback label", async () => {
		stubJudge(() => "easy", 0.95, 400);
		const ext = await startExtension();
		const result = await ext.toolCall({ agent: "worker", task: "x" });
		const spawn = await ext.spawn(result.input.name, "worker");
		expect(spawn.model).toEqual(["acme/slow:high"]);
		expect(spawn.note).toContain("(fallback)");
	});

	test("low confidence falls back to the pool's fallback label", async () => {
		stubJudge(() => "easy", 0.3);
		const ext = await startExtension();
		const result = await ext.toolCall({ agent: "worker", task: "x" });
		expect((await ext.spawn(result.input.name, "worker")).model).toEqual(["acme/slow:high"]);
	});

	test("the static escalation marker needs no judge call", async () => {
		const stub = stubJudge(() => "easy");
		const ext = await startExtension();
		const result = await ext.toolCall({ agent: "computer-use", task: "click it [escalate]" });
		expect(stub.posts).toBe(0);
		expect((await ext.spawn(result.input.name, "computer-use")).model).toEqual(["acme/big:auto"]);
	});

	test("without the marker the escalation role is untouched", async () => {
		stubJudge(() => "easy");
		const ext = await startExtension();
		expect(await ext.toolCall({ agent: "computer-use", task: "click it" })).toBeUndefined();
	});

	test("an explicit model beats the static escalation too", async () => {
		const ext = await startExtension();
		expect(await ext.toolCall({ agent: "computer-use", task: "[escalate]", model: "acme/pinned" })).toBeUndefined();
	});

	test("mode off disables judge routing but not static escalation", async () => {
		writeConfig({ ...POOLS, mode: "off" });
		const stub = stubJudge(() => "easy");
		const ext = await startExtension();
		expect(await ext.toolCall({ agent: "worker", task: "x" })).toBeUndefined();
		const escalated = await ext.toolCall({ agent: "computer-use", task: "[escalate]" });
		expect(escalated.input.name).toMatch(/^JevR\d+$/);
		expect(stub.posts).toBe(0);
	});

	test("an OMP profile outside allowedOmpProfiles disables judge routing", async () => {
		const stub = stubJudge(() => "easy");
		const ext = await startExtension({ profile: "cyber" });
		expect(await ext.toolCall({ agent: "worker", task: "x" })).toBeUndefined();
		expect(stub.posts).toBe(0);
	});

	test("an allowed non-default profile routes", async () => {
		writeConfig({ ...POOLS, allowedOmpProfiles: ["default", "cyber"] });
		const stub = stubJudge(() => "easy");
		const ext = await startExtension({ profile: "cyber" });
		const result = await ext.toolCall({ agent: "worker", task: "x" });
		expect(result.input.name).toMatch(/^JevR\d+$/);
		expect(stub.posts).toBe(1);
	});

	test("a broken config file means no routing", async () => {
		writeFileSync(join(AGENT_DIR, "jev-subagent-pools.json"), "{ not json");
		const ext = await startExtension();
		expect(await ext.toolCall({ agent: "worker", task: "x" })).toBeUndefined();
	});

	test("spawn events without a key or with an unknown key pass through", async () => {
		stubJudge(() => "easy");
		const ext = await startExtension();
		expect(await ext.spawn(undefined, "worker")).toBeUndefined();
		expect(await ext.spawn("never-routed", "worker")).toBeUndefined();
	});

	test("a non-task spawn event neither applies nor consumes a pending route", async () => {
		stubJudge(() => "easy");
		const ext = await startExtension();
		const result = await ext.toolCall({ agent: "worker", task: "x" });
		const name = result.input.name;
		expect(await ext.spawn(name, "worker", "background")).toBeUndefined();
		const spawn = await ext.spawn(name, "worker", "task");
		expect(spawn.model).toEqual(["acme/fast:auto"]);
	});
});

describe("jev-subagent-router extension: quota balance", () => {
	const OPUS = ["anthropic/claude-opus:auto"];
	const NEON = ["antigravity-cli/gemini-neon:high"];
	const BALANCED = {
		...POOLS,
		quotaBalance: { reserve: 0.1 },
		pools: {
			work: {
				models: { opus: OPUS, neon: NEON },
				instructions: "Which kind of work is this?",
				labels: {
					easy: { criteria: "easy work", use: ["opus", "neon"] },
					hard: { criteria: "hard work", use: [["opus", "neon"]] },
				},
				fallback: "hard",
			},
		},
	};
	/**
	 * Seed the shared usage cache as just checked, so the extension reads it instead of running `omp` and `agy`.
	 * Each subscription gets a weekly window with `left` of it remaining and `timeLeft` of the week to go.
	 */
	function writeReadings(
		opus: { left: number; timeLeft: number },
		neon: { left: number; timeLeft: number; fiveHourLeft?: number },
		readAt = Date.now(),
	): void {
		const neonWindows = [weekly("gemini-weekly", neon.left, neon.timeLeft, readAt, "gemini")];
		if (neon.fiveHourLeft !== undefined) {
			neonWindows.push({ id: "gemini-5h", remaining: neon.fiveHourLeft, durationMs: 5 * HOUR, resetsAt: readAt + 2.5 * HOUR, scope: "gemini" });
		}
		writeQuota({ anthropic: [weekly("anthropic:7d", opus.left, opus.timeLeft, readAt)], "antigravity-cli": neonWindows }, readAt);
	}

	/** Route a batch of `count` spawns Jev puts under `label` and return the model each one was given. */
	async function spawnBatch(count: number, label = "hard"): Promise<string[]> {
		stubJudge(() => label);
		const ext = await startExtension();
		const result = await ext.toolCall({ tasks: Array.from({ length: count }, (_, i) => ({ agent: "worker", task: `t${i}` })) });
		const models: string[] = [];
		for (const task of result.input.tasks) models.push((await ext.spawn(task.name, "worker")).model[0]);
		return models;
	}

	function tally(models: string[]): Record<string, number> {
		const counts: Record<string, number> = {};
		for (const model of models) counts[model] = (counts[model] ?? 0) + 1;
		return counts;
	}

	test("a batch of healthy members in a shared place splits by pace", async () => {
		writeConfig(BALANCED);
		// opus: pace 1.45, neon: pace 0.96 (both healthy, neither surplus -> ~60% / 40% -> 4 / 2, away from the 3.5 tie).
		writeReadings({ left: 0.725, timeLeft: 0.5 }, { left: 0.48, timeLeft: 0.5 });
		expect(tally(await spawnBatch(6))).toEqual({ [OPUS[0]!]: 4, [NEON[0]!]: 2 });
	});

	test("a batch of all-tight members shares proportionally by pace", async () => {
		writeConfig(BALANCED);
		// opus: pace 0.8, neon: pace 0.4 (both below 0.95 -> 2:1 split -> 4 / 2).
		writeReadings({ left: 0.4, timeLeft: 0.5 }, { left: 0.2, timeLeft: 0.5 });
		expect(tally(await spawnBatch(6))).toEqual({ [OPUS[0]!]: 4, [NEON[0]!]: 2 });
	});

	test("a tight member steps aside while another candidate is healthy", async () => {
		writeConfig(BALANCED);
		// opus: pace 1.0 (healthy); neon: pace 0.5 (tight) -> opus takes every spawn.
		writeReadings({ left: 0.9, timeLeft: 0.9 }, { left: 0.25, timeLeft: 0.5 });
		expect(tally(await spawnBatch(4))).toEqual({ [OPUS[0]!]: 4 });
	});

	test("a subscription whose 5h window is at its floor takes none of the batch", async () => {
		writeConfig(BALANCED);
		// neon's week is fine, but its 5h window has 0.4% left halfway through, under the 5% floor.
		writeReadings({ left: 0.5, timeLeft: 0.9 }, { left: 0.9, timeLeft: 0.5, fiveHourLeft: 0.004 });
		expect(tally(await spawnBatch(4))).toEqual({ [OPUS[0]!]: 4 });
	});

	test("the note of a shared spawn shows the shares", async () => {
		writeConfig(BALANCED);
		writeReadings({ left: 0.4, timeLeft: 0.5 }, { left: 0.2, timeLeft: 0.5 });
		stubJudge(() => "hard");
		const ext = await startExtension();
		const result = await ext.toolCall({ agent: "worker", task: "x" });
		expect((await ext.spawn(result.input.name, "worker")).note).toBe("[jev:work] hard (0.95) -> claude-opus:auto [opus 67% neon 33%]");
	});

	test("readings too old to trust leave the members sharing evenly", async () => {
		writeConfig(BALANCED);
		writeReadings({ left: 0.9, timeLeft: 0.9 }, { left: 0.25, timeLeft: 0.5 }, Date.now() - HOUR);
		expect(tally(await spawnBatch(4))).toEqual({ [OPUS[0]!]: 2, [NEON[0]!]: 2 });
	});

	test("when all candidates are healthy, the preferred first place takes every spawn", async () => {
		writeConfig(BALANCED);
		// opus: pace 1.0, neon: pace 1.4 (both healthy, neither surplus) -> opus comes first.
		writeReadings({ left: 0.5, timeLeft: 0.5 }, { left: 0.7, timeLeft: 0.5 });
		expect(tally(await spawnBatch(4, "easy"))).toEqual({ [OPUS[0]!]: 4 });
	});

	test("a tight first member yields to a healthy backup, and surplus takes priority", async () => {
		writeConfig(BALANCED);
		// opus: pace 0.6 (tight), neon: pace 1.2 (healthy) -> neon takes over and note says opus tight.
		writeReadings({ left: 0.3, timeLeft: 0.5 }, { left: 0.6, timeLeft: 0.5 });
		stubJudge(() => "easy");
		const ext = await startExtension();
		const result = await ext.toolCall({ agent: "worker", task: "x" });
		expect((await ext.spawn(result.input.name, "worker")).note).toBe("[jev:work] easy (0.95) -> gemini-neon:high (opus tight)");

		// opus: pace 1.0 (healthy), neon: pace 2.0 (surplus >= 1.5) -> neon burns expiring quota first.
		writeReadings({ left: 0.5, timeLeft: 0.5 }, { left: 0.8, timeLeft: 0.4 });
		expect(tally(await spawnBatch(4, "easy"))).toEqual({ [NEON[0]!]: 4 });
	});

	test("a first member at its floor passes the spawns to the next one, and the note says why", async () => {
		writeConfig(BALANCED);
		// opus has 5% left with 90% of the week to go: under its 9% floor.
		writeReadings({ left: 0.05, timeLeft: 0.9 }, { left: 0.5, timeLeft: 0.5 });
		expect(tally(await spawnBatch(3, "easy"))).toEqual({ [NEON[0]!]: 3 });
		stubJudge(() => "easy");
		const ext = await startExtension();
		const result = await ext.toolCall({ agent: "worker", task: "x" });
		expect((await ext.spawn(result.input.name, "worker")).note).toBe("[jev:work] easy (0.95) -> gemini-neon:high (opus held)");
	});

	const SOL = ["openai-codex/gpt-sol:auto"];
	const REVIEWED = {
		...BALANCED,
		roles: { worker: "work", reviewer: "review" },
		pools: {
			...BALANCED.pools,
			review: { models: { opus: OPUS, neon: NEON }, use: [["opus", "neon"]], reviews: ["work"] },
		},
	};

	test("a review goes past the model that wrote the wave's code", async () => {
		writeConfig(REVIEWED);
		writeReadings({ left: 0.9, timeLeft: 0.9 }, { left: 0.5, timeLeft: 0.5 });
		stubJudge(() => "easy");
		const ext = await startExtension();
		const work = await ext.toolCall({ agent: "worker", task: "build it" });
		expect((await ext.spawn(work.input.name, "worker")).model).toEqual(OPUS);
		const review = await ext.toolCall({ agent: "reviewer", task: "review it" });
		const spawn = await ext.spawn(review.input.name, "reviewer");
		expect(spawn.model).toEqual(NEON);
		expect(spawn.note).toBe("[jev:review] -> gemini-neon:high (opus wrote the code)");
	});

	test("when two models wrote code in the same wave, review picks the third untouched model", async () => {
		writeConfig({
			...BALANCED,
			roles: { worker: "work", reviewer: "review" },
			pools: {
				work: {
					models: { opus: OPUS, neon: NEON, sol: SOL },
					instructions: "Which?",
					labels: {
						a: { criteria: "a", use: ["sol"] },
						b: { criteria: "b", use: ["neon"] },
					},
					fallback: "a",
				},
				review: { models: { opus: OPUS, neon: NEON, sol: SOL }, use: [["opus", "neon", "sol"]], reviews: ["work"] },
			},
		});
		writeReadings({ left: 0.5, timeLeft: 0.5 }, { left: 0.5, timeLeft: 0.5 });
		let calls = 0;
		stubJudge(() => (++calls === 1 ? "a" : "b"));
		const ext = await startExtension();
		const w1 = await ext.toolCall({ agent: "worker", task: "part 1" });
		expect((await ext.spawn(w1.input.name, "worker")).model).toEqual(SOL);
		const w2 = await ext.toolCall({ agent: "worker", task: "part 2" });
		expect((await ext.spawn(w2.input.name, "worker")).model).toEqual(NEON);
		const review = await ext.toolCall({ agent: "reviewer", task: "review it" });
		const spawn = await ext.spawn(review.input.name, "reviewer");
		expect(spawn.model).toEqual(OPUS);
		expect(spawn.note).toBe("[jev:review] -> claude-opus:auto (neon, sol wrote the code)");
	});

	test("the author still reviews when the other reviewer is at its floor", async () => {
		writeConfig(REVIEWED);
		// neon's 5h window has 0.4% left halfway through, under its 5% floor.
		writeReadings({ left: 0.9, timeLeft: 0.9 }, { left: 0.9, timeLeft: 0.5, fiveHourLeft: 0.004 });
		stubJudge(() => "easy");
		const ext = await startExtension();
		await ext.toolCall({ agent: "worker", task: "build it" });
		const review = await ext.toolCall({ agent: "reviewer", task: "review it" });
		expect((await ext.spawn(review.input.name, "reviewer")).model).toEqual(OPUS);
	});

	test("when no code subagent ran yet, review avoids the main session's own model", async () => {
		writeConfig(REVIEWED);
		writeReadings({ left: 0.9, timeLeft: 0.9 }, { left: 0.5, timeLeft: 0.5 });
		const ext = await startExtension({ modelId: "claude-opus" });
		const review = await ext.toolCall({ agent: "reviewer", task: "review my edits" });
		const spawn = await ext.spawn(review.input.name, "reviewer");
		expect(spawn.model).toEqual(NEON);
		expect(spawn.note).toBe("[jev:review] -> gemini-neon:high (opus wrote the code)");
	});

	test("providerReserve holds a main-session provider at its higher floor while leaving subagent-only providers open", async () => {
		writeConfig({
			...BALANCED,
			quotaBalance: { reserve: 0.1, providerReserve: { anthropic: 0.15, "antigravity-cli": 0.05 } },
		});
		// opus: 12% left with 90% week left -> floor = 13.5% (held under 15% override, would not be held under 10%).
		// neon: 8% left with 90% week left -> floor = 4.5% (open under 5% override, would be held under 10%).
		writeReadings({ left: 0.12, timeLeft: 0.9 }, { left: 0.08, timeLeft: 0.9 });
		stubJudge(() => "easy");
		const ext = await startExtension();
		const result = await ext.toolCall({ agent: "worker", task: "x" });
		const spawn = await ext.spawn(result.input.name, "worker");
		expect(spawn.model).toEqual(NEON);
		expect(spawn.note).toBe("[jev:work] easy (0.95) -> gemini-neon:high (opus held)");
	});
});

describe("jev-subagent-router extension: the shipped bug_fix pool", () => {
	const SHIPPED = JSON.parse(readFileSync(join(import.meta.dir, "../config/jev-subagent-pools.json"), "utf8"));
	const NEON = "antigravity-cli/gemini-4-neon:xhigh";
	const SOL = "openai-codex/gpt-6.2-sol:auto";

	/**
	 * Install the shipped config, clear earlier tests' logs, and seed every provider its pools read, so no reading is
	 * due and session_start runs neither `omp usage` nor `agy`. anthropic and opencode-go sit on pace.
	 */
	function seedShipped(neon: { left: number; timeLeft: number }, sol: { left: number; timeLeft: number }): void {
		writeConfig(SHIPPED);
		rmSync(LOG_DIR, { recursive: true, force: true });
		const now = Date.now();
		writeQuota({
			anthropic: [weekly("anthropic:7d", 0.5, 0.5, now)],
			"antigravity-cli": [weekly("gemini-weekly", neon.left, neon.timeLeft, now, "gemini")],
			"openai-codex": [weekly("codex:7d", sol.left, sol.timeLeft, now)],
			"opencode-go": [weekly("go:7d", 0.5, 0.5, now)],
		});
	}

	/** The `route_decision` records the router logged since the last seed. */
	function routeDecisions(): Array<Record<string, unknown>> {
		return readdirSync(LOG_DIR)
			.filter((file) => file.endsWith(".jsonl"))
			.flatMap((file) => readFileSync(join(LOG_DIR, file), "utf8").split("\n").filter(Boolean))
			.map((line) => JSON.parse(line) as Record<string, unknown>)
			.filter((record) => record.event === "route_decision");
	}

	/** Route one `poteto-bug-fix` task in its own tool call and return what its spawn is given. */
	async function spawnBugFix(ext: Awaited<ReturnType<typeof startExtension>>, task: string) {
		const result = await ext.toolCall({ agent: "poteto-bug-fix", task });
		return ext.spawn(result.input.name, "poteto-bug-fix");
	}

	test("healthy neon and sol on the same pace take turns without asking Jev", async () => {
		seedShipped({ left: 0.5, timeLeft: 0.5 }, { left: 0.5, timeLeft: 0.5 });
		const stub = stubJudge(() => "other");
		const ext = await startExtension();
		const models: string[] = [];
		for (let i = 0; i < 4; i++) models.push((await spawnBugFix(ext, `fix bug ${i}`)).model[0]);
		expect(models).toEqual([NEON, SOL, NEON, SOL]);
		expect(stub.posts).toBe(0);
		const decisions = routeDecisions();
		expect(decisions.map((record) => [record.pool, record.reason, record.label, record.model])).toEqual(
			models.map((model) => ["bug_fix", "direct", "*", model]),
		);
	});

	test("a tight sol steps aside for a healthy neon", async () => {
		// sol: pace 0.6, under 0.95 but above its 2.5% floor; neon: pace 1.0.
		seedShipped({ left: 0.5, timeLeft: 0.5 }, { left: 0.3, timeLeft: 0.5 });
		const stub = stubJudge(() => "other");
		const ext = await startExtension();
		const spawn = await spawnBugFix(ext, "fix the button");
		expect(spawn.model).toEqual([NEON]);
		expect(spawn.note).toBe("[jev:bug_fix] -> gemini-4-neon:xhigh (sol tight)");
		expect(stub.posts).toBe(0);
	});

	test("a held neon passes the fix to sol", async () => {
		// neon: 10% left with 90% of the week to go, under the 13.5% floor its 0.15 providerReserve sets
		// (the global 0.1 reserve alone would not hold it).
		seedShipped({ left: 0.1, timeLeft: 0.9 }, { left: 0.5, timeLeft: 0.5 });
		const stub = stubJudge(() => "other");
		const ext = await startExtension();
		const spawn = await spawnBugFix(ext, "fix the button");
		expect(spawn.model).toEqual([SOL]);
		expect(spawn.note).toBe("[jev:bug_fix] -> gpt-6.2-sol:auto (neon held)");
		expect(stub.posts).toBe(0);
	});
});
