import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import jevSubagentRouter from "./jev-subagent-router.ts";

// Drives the extension end to end with a fake `pi`, a fake model registry and a stubbed `fetch`.
// os.homedir() points at a throwaway directory (see test/setup.ts), so no real OMP state is touched.

const AGENT_DIR = join(homedir(), ".omp/agent");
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

async function startExtension(options: { profile?: string } = {}) {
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
		model: { id: "spawner-model" },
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
