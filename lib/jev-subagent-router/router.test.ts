import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { judgeAnswering, judgeFailing } from "./__fixtures__/fake-judge.ts";
import type { DirectPool, QuestionPool } from "./config.ts";
import { FileLedger } from "./ledger.ts";
import {
	applyInjectedNames,
	assignMember,
	buildJevRequest,
	claimPendingRoute,
	enqueuePendingRoute,
	extractTaskItems,
	splitAuthors,
	matchStaticEscalation,
	modelId,
	type ParsedTaskItem,
	type PendingSpawn,
	routeTaskItem,
} from "./router.ts";

/**
 * Pool under test:
 *   label "backend" -> narrower question "label.backend" (hard -> sol and neon sharing, routine -> sol)
 *   label "frontend" -> opus
 *   label "other" -> opus and neon sharing
 */
const POOL: QuestionPool = {
	models: {
		opus: ["anthropic/opus:auto"],
		neon: ["acme/neon:xhigh"],
		sol: ["openai/sol:auto"],
	},
	instructions: "Where does the code live?",
	labels: {
		backend: {
			criteria: "server side",
			then: {
				instructions: "How hard?",
				labels: {
					hard: { criteria: "hard", use: [["sol", "neon"]] },
					routine: { criteria: "routine", use: [["sol"]] },
				},
				fallback: "hard",
				minConfidence: 0.5,
			},
		},
		frontend: { criteria: "ui", use: [["opus"]] },
		other: { criteria: "docs", use: [["opus", "neon"]] },
	},
	fallback: "other",
};

const ROUTING = { timeoutMs: 1500, minConfidence: 0.7 };

let dir: string;
let ledgerCount = 0;
beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "jev-router-test-"));
});
afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
});

function freshLedger(): FileLedger {
	return new FileLedger(join(dir, `turns-${ledgerCount++}.json`));
}

function item(overrides: Partial<ParsedTaskItem> = {}): ParsedTaskItem {
	return { index: 0, batched: false, agent: "worker", explicitModel: false, task: "do the thing", ...overrides };
}

describe("modelId", () => {
	test("strips provider prefix and level suffix", () => {
		expect(modelId("anthropic/opus:auto")).toBe("opus");
		expect(modelId("opus")).toBe("opus");
		expect(modelId("openai-codex/gpt-6.2-sol:xhigh")).toBe("gpt-6.2-sol");
	});
});

describe("buildJevRequest", () => {
	test("includes requestedAgent and the assignment, defaulting the agent to `task`", () => {
		const { state } = buildJevRequest(POOL, item({ agent: undefined, task: "  write a thing  " }));
		expect(state).toEqual({ requestedAgent: "task", assignment: "write a thing" });
	});

	test("includes solutionSpace, shared context and linked briefs when present", () => {
		const briefs = [{ ref: "local://plan.md", excerpt: "the plan" }];
		const { state } = buildJevRequest(
			POOL,
			item({ solutionSpace: "one fix", context: "shared goal", linkedBriefs: briefs }),
		);
		expect(state.solutionSpace).toBe("one fix");
		expect(state.sharedContext).toBe("shared goal");
		expect(state.linkedBriefs).toEqual(briefs);
	});

	test("omits blank optional fields", () => {
		const { state } = buildJevRequest(POOL, item({ solutionSpace: "   ", context: "", linkedBriefs: [] }));
		expect(Object.keys(state).sort()).toEqual(["assignment", "requestedAgent"]);
	});

	test("truncates long text per field and marks the cut", () => {
		const { state } = buildJevRequest(
			POOL,
			item({ task: "a".repeat(20000), context: "c".repeat(20000), solutionSpace: "s".repeat(5000) }),
		);
		const assignment = state.assignment as string;
		const context = state.sharedContext as string;
		const solution = state.solutionSpace as string;
		expect(assignment.startsWith("a".repeat(7800))).toBe(true);
		expect(assignment.endsWith("\n...[truncated]")).toBe(true);
		expect(assignment.length).toBe(7800 + "\n...[truncated]".length);
		expect(context.length).toBe(3000 + "\n...[truncated]".length);
		expect(solution.length).toBe(1200 + "\n...[truncated]".length);
	});

	test("text within the limit is not marked as truncated", () => {
		const { state } = buildJevRequest(POOL, item({ task: "x".repeat(7800) }));
		expect(state.assignment).toBe("x".repeat(7800));
	});

	test("emits the root question and one question per nested `then`, keyed by path", () => {
		const { questions } = buildJevRequest(POOL, item());
		expect(Object.keys(questions).sort()).toEqual(["label", "label.backend"]);
		const root = questions.label!;
		expect(root.type).toBe("choice");
		if (root.type === "choice") {
			expect(root.instructions).toBe("Where does the code live?");
			expect(Object.keys(root.criteria)).toEqual(["backend", "frontend", "other"]);
		}
		const nested = questions["label.backend"]!;
		if (nested.type === "choice") expect(Object.keys(nested.criteria)).toEqual(["hard", "routine"]);
	});
});

describe("routeTaskItem", () => {
	test("confident answer allows the label's members and records the path", async () => {
		const judge = judgeAnswering({ label: ["frontend", 0.9] });
		const decision = await routeTaskItem(judge, "work", POOL, item(), ROUTING);
		expect(decision.reason).toBe("routed");
		expect(decision.label).toBe("frontend");
		expect(decision.use).toEqual([["opus"]]);
		expect(decision.confidence).toBe(0.9);
		expect(decision.steps).toHaveLength(1);
		expect(decision.judgeModel).toBe("fake-jev");
		expect(decision.cost).toBe(0.001);
		expect(decision.ms).toBe(7);
	});

	test("one judge call carries every question of the pool and the configured timeout", async () => {
		const judge = judgeAnswering({ label: ["frontend", 0.9] });
		await routeTaskItem(judge, "work", POOL, item(), ROUTING);
		expect(judge.calls).toHaveLength(1);
		expect(Object.keys(judge.calls[0]!.questions).sort()).toEqual(["label", "label.backend"]);
		expect(judge.calls[0]!.timeoutMs).toBe(1500);
	});

	test("low margin at the root follows the fallback label", async () => {
		const judge = judgeAnswering({ label: ["frontend", 0.4] });
		const decision = await routeTaskItem(judge, "work", POOL, item(), ROUTING);
		expect(decision.reason).toBe("fallback: low confidence in frontend (0.40 < 0.7)");
		expect(decision.label).toBe("other");
		expect(decision.use).toEqual([["opus", "neon"]]);
		expect(decision.steps![0]!.choice).toBe("frontend");
		expect(decision.steps![0]!.label).toBe("other");
	});

	test("a margin exactly at the threshold is accepted", async () => {
		const judge = judgeAnswering({ label: ["frontend", 0.7] });
		const decision = await routeTaskItem(judge, "work", POOL, item(), ROUTING);
		expect(decision.reason).toBe("routed");
		expect(decision.label).toBe("frontend");
	});

	test("judge error follows the fallback label and reports the error", async () => {
		const judge = judgeFailing("http 503: down");
		const decision = await routeTaskItem(judge, "work", POOL, item(), ROUTING);
		expect(decision.reason).toBe("fallback: http 503: down");
		expect(decision.label).toBe("other");
		expect(decision.confidence).toBeUndefined();
	});

	test("an answer naming an unknown label counts as unusable", async () => {
		const judge = judgeAnswering({ label: ["nonsense", 0.99] });
		const decision = await routeTaskItem(judge, "work", POOL, item(), ROUTING);
		expect(decision.reason).toBe("fallback: no usable answer");
		expect(decision.label).toBe("other");
	});

	test("nested question: both answers confident follow the `then` path", async () => {
		const judge = judgeAnswering({ label: ["backend", 0.9], "label.backend": ["routine", 0.8] });
		const decision = await routeTaskItem(judge, "work", POOL, item(), ROUTING);
		expect(decision.reason).toBe("routed");
		expect(decision.label).toBe("backend/routine");
		expect(decision.use).toEqual([["sol"]]);
		expect(decision.steps!.map((step) => step.question)).toEqual(["label", "label.backend"]);
		expect(decision.confidence).toBe(0.9);
	});

	test("nested question uses its own minConfidence (0.5) instead of the global one", async () => {
		const judge = judgeAnswering({ label: ["backend", 0.9], "label.backend": ["routine", 0.55] });
		const decision = await routeTaskItem(judge, "work", POOL, item(), ROUTING);
		expect(decision.reason).toBe("routed");
		expect(decision.label).toBe("backend/routine");
	});

	test("nested question below its floor follows the nested fallback", async () => {
		const judge = judgeAnswering({ label: ["backend", 0.9], "label.backend": ["routine", 0.3] });
		const decision = await routeTaskItem(judge, "work", POOL, item(), ROUTING);
		expect(decision.reason).toBe("fallback: low confidence in routine (0.30 < 0.5)");
		expect(decision.label).toBe("backend/hard");
		expect(decision.steps).toHaveLength(2);
	});

	test("nested question missing from the answers follows the nested fallback", async () => {
		const judge = judgeAnswering({ label: ["backend", 0.9] });
		const decision = await routeTaskItem(judge, "work", POOL, item(), ROUTING);
		expect(decision.reason).toBe("fallback: no usable answer");
		expect(decision.label).toBe("backend/hard");
	});

	test("a failed root answer keeps the first failure reason even when the fallback has a `then`", async () => {
		const pool: QuestionPool = { ...POOL, fallback: "backend" };
		const judge = judgeFailing("timeout");
		const decision = await routeTaskItem(judge, "work", pool, item(), ROUTING);
		expect(decision.reason).toBe("fallback: timeout");
		expect(decision.label).toBe("backend/hard");
	});

	test("a pool that asks no question allows all its members without calling Jev", async () => {
		const pool: DirectPool = { models: { astra: ["openai/astra:auto"], neon: ["acme/neon:xhigh"] }, use: [["astra"], ["neon"]] };
		const judge = judgeAnswering({});
		const decision = await routeTaskItem(judge, "bug_fix", pool, item(), ROUTING);
		expect(judge.calls).toHaveLength(0);
		expect(decision).toEqual({ reason: "direct", poolName: "bug_fix", label: "*", use: [["astra"], ["neon"]], ms: 0 });
	});
});

describe("assignMember", () => {
	const only = (member: string) => ({ members: [member], weights: [1], held: [] });

	test("a single candidate takes the spawn", async () => {
		const decision = await routeTaskItem(judgeAnswering({ label: ["frontend", 0.9] }), "work", POOL, item(), ROUTING);
		const assignment = assignMember(decision, POOL, only("opus"), freshLedger());
		expect(assignment.member).toBe("opus");
		expect(assignment.models).toEqual(["anthropic/opus:auto"]);
		expect(assignment.note).toBe("[jev:work] frontend (0.90) -> opus:auto");
	});

	test("the note shows every question's margin, or that the route fell back", async () => {
		const nested = await routeTaskItem(
			judgeAnswering({ label: ["backend", 0.9], "label.backend": ["routine", 0.8] }),
			"work",
			POOL,
			item(),
			ROUTING,
		);
		expect(assignMember(nested, POOL, only("sol"), freshLedger()).note).toBe("[jev:work] backend/routine (0.90, 0.80) -> sol:auto");
		const fallback = await routeTaskItem(judgeFailing("down"), "work", POOL, item(), ROUTING);
		const shared = { members: ["opus", "neon"], weights: [1, 1], held: [] };
		expect(assignMember(fallback, POOL, shared, freshLedger()).note).toBe("[jev:work] other (fallback) -> opus:auto [opus 50% neon 50%]");
	});

	test("candidates sharing a place split the spawns by weight, and the note shows the shares", async () => {
		const decision = await routeTaskItem(judgeAnswering({ label: ["other", 0.9] }), "work", POOL, item(), ROUTING);
		const ledger = freshLedger();
		const shared = { members: ["opus", "neon"], weights: [3, 1], held: [] };
		const picked = Array.from({ length: 4 }, () => assignMember(decision, POOL, shared, ledger));
		expect(picked.map((assignment) => assignment.member)).toEqual(["opus", "opus", "neon", "opus"]);
		expect(picked[0]!.note).toBe("[jev:work] other (0.90) -> opus:auto [opus 75% neon 25%]");
		expect(ledger.snapshot()["work/other"]!.picks).toEqual({ opus: 3, neon: 1 });
	});

	test("the note names the members passed over and why", () => {
		const pool: DirectPool = { models: { astra: ["openai/astra:auto"], neon: ["acme/neon:xhigh"] }, use: [["astra", "neon"]] };
		const decision = { reason: "direct", poolName: "review", label: "*", use: pool.use, ms: 0 };
		expect(assignMember(decision, pool, { ...only("neon"), held: ["astra"] }, freshLedger()).note).toBe(
			"[jev:review] -> neon:xhigh (astra held)",
		);
		expect(assignMember(decision, pool, { ...only("neon"), tight: ["astra"] }, freshLedger()).note).toBe(
			"[jev:review] -> neon:xhigh (astra tight)",
		);
		expect(assignMember(decision, pool, { ...only("neon"), authors: ["astra"] }, freshLedger()).note).toBe(
			"[jev:review] -> neon:xhigh (astra wrote the code)",
		);
		expect(assignMember(decision, pool, { ...only("astra"), held: ["neon"], authors: ["astra"] }, freshLedger()).note).toBe(
			"[jev:review] -> astra:auto (neon held)",
		);
	});

	test("a pool that asks no question keys its turns by pool and shows no label", () => {
		const pool: DirectPool = { models: { astra: ["openai/astra:auto"], neon: ["acme/neon:xhigh"] }, use: [["astra", "neon"]] };
		const ledger = freshLedger();
		const decision = { reason: "direct", poolName: "bug_fix", label: "*", use: pool.use, ms: 0 };
		const assignment = assignMember(decision, pool, { members: ["astra", "neon"], weights: [0, 1], held: [] }, ledger);
		expect(assignment.member).toBe("neon");
		expect(assignment.note).toBe("[jev:bug_fix] -> neon:xhigh [astra 0% neon 100%]");
		expect(Object.keys(ledger.snapshot())).toEqual(["bug_fix/*"]);
	});
});

describe("splitAuthors", () => {
	test("separates every author from the preferred places, dropping emptied places", () => {
		expect(splitAuthors([["opus", "neon", "sol"]], ["sol", "neon"])).toEqual({
			preferred: [["opus"]],
			excluded: [["neon", "sol"]],
			matched: ["neon", "sol"],
		});
		expect(splitAuthors([["opus"], ["neon"]], ["opus"])).toEqual({
			preferred: [["neon"]],
			excluded: [["opus"]],
			matched: ["opus"],
		});
	});

	test("authors outside the order leave it untouched", () => {
		const order = [["sol", "neon"]];
		expect(splitAuthors(order, ["opus"])).toEqual({ preferred: order, excluded: [], matched: [] });
	});
});

describe("matchStaticEscalation", () => {
	const rule = { marker: "[escalate]", models: ["openai/sol:auto"] };

	test("matches the marker in the task, case-insensitively", () => {
		const decision = matchStaticEscalation(item({ agent: "browser", task: "Fix it [ESCALATE] please" }), rule);
		expect(decision).toBeDefined();
		expect(decision!.reason).toBe("static_escalation");
		expect(decision!.models).toEqual(["openai/sol:auto"]);
		expect(decision!.note).toBe("[escalate] browser -> sol:auto");
		expect(decision!.ms).toBe(0);
	});

	test("also matches the marker in solutionSpace", () => {
		const decision = matchStaticEscalation(item({ task: "plain", solutionSpace: "needs [escalate]" }), rule);
		expect(decision).toBeDefined();
	});

	test("no marker, no rule, or an empty rule means no escalation", () => {
		expect(matchStaticEscalation(item({ task: "plain" }), rule)).toBeUndefined();
		expect(matchStaticEscalation(item({ task: "[escalate]" }), undefined)).toBeUndefined();
		expect(matchStaticEscalation(item({ task: "[escalate]" }), { marker: "[escalate]", models: [] })).toBeUndefined();
		expect(matchStaticEscalation(item({ task: "[escalate]" }), { marker: "", models: ["x/y"] })).toBeUndefined();
	});
});

describe("extractTaskItems", () => {
	test("batched input: shared context, per-entry fields, original indexes", () => {
		const items = extractTaskItems({
			context: "shared",
			tasks: [
				{ agent: " worker ", name: "A", task: "first", solutionSpace: "one fix" },
				"not an object",
				{ task: "second", model: "acme/big" },
				{ agent: "reviewer", steps: ["step one", 2, "step two"] },
			],
		});
		expect(items).toEqual([
			{
				index: 0,
				batched: true,
				agent: "worker",
				name: "A",
				explicitModel: false,
				task: "first",
				solutionSpace: "one fix",
				context: "shared",
			},
			{
				index: 2,
				batched: true,
				agent: undefined,
				name: undefined,
				explicitModel: true,
				task: "second",
				solutionSpace: undefined,
				context: "shared",
			},
			{
				index: 3,
				batched: true,
				agent: "reviewer",
				name: undefined,
				explicitModel: false,
				task: "step one\nstep two",
				solutionSpace: undefined,
				context: "shared",
			},
		]);
	});

	test("single input: not batched, no shared context", () => {
		const items = extractTaskItems({ agent: "worker", name: " N ", task: "do it", model: "  ", solutionSpace: "s" });
		expect(items).toEqual([
			{
				index: 0,
				batched: false,
				agent: "worker",
				name: "N",
				explicitModel: false,
				task: "do it",
				solutionSpace: "s",
			},
		]);
	});

	test("a blank model string is not an explicit model", () => {
		expect(extractTaskItems({ task: "x", model: "" })[0]!.explicitModel).toBe(false);
		expect(extractTaskItems({ task: "x", model: "acme/m" })[0]!.explicitModel).toBe(true);
	});

	test("single input without a task yields nothing", () => {
		expect(extractTaskItems({ agent: "worker" })).toEqual([]);
		expect(extractTaskItems({ agent: "worker", task: "" })).toEqual([]);
	});

	test("non-object inputs yield nothing", () => {
		expect(extractTaskItems(null)).toEqual([]);
		expect(extractTaskItems("task")).toEqual([]);
		expect(extractTaskItems([{ task: "x" }])).toEqual([]);
		expect(extractTaskItems(undefined)).toEqual([]);
	});

	test("an empty tasks array yields nothing", () => {
		expect(extractTaskItems({ tasks: [] })).toEqual([]);
	});
});

describe("applyInjectedNames", () => {
	test("batched: names the chosen entries without mutating the input", () => {
		const input = { context: "c", tasks: [{ task: "a" }, { task: "b" }] };
		const out = applyInjectedNames(input, true, new Map([[1, "JevR1"]]));
		expect(out).toEqual({ context: "c", tasks: [{ task: "a" }, { task: "b", name: "JevR1" }] });
		expect(input.tasks[1]).toEqual({ task: "b" });
	});

	test("single: sets the name on the root", () => {
		expect(applyInjectedNames({ task: "a" }, false, new Map([[0, "JevR2"]]))).toEqual({ task: "a", name: "JevR2" });
	});

	test("nothing to inject returns undefined", () => {
		expect(applyInjectedNames({ task: "a" }, false, new Map())).toBeUndefined();
		expect(applyInjectedNames({ task: "a" }, false, new Map([[3, "x"]]))).toBeUndefined();
		expect(applyInjectedNames(null, false, new Map([[0, "x"]]))).toBeUndefined();
	});
});

describe("pending routes", () => {
	const T0 = 1_000_000;
	const spawn = (name: string, agent = "worker", createdAt = T0): PendingSpawn => ({
		name,
		agent,
		models: ["acme/m:auto"],
		note: `note ${name}`,
		createdAt,
	});

	test("claims by exact name (case-insensitive) and consumes the entry", () => {
		const queue = [spawn("JevR1")];
		expect(claimPendingRoute(queue, "jevr1", "worker", T0 + 10)?.name).toBe("JevR1");
		expect(queue).toHaveLength(0);
		expect(claimPendingRoute(queue, "jevr1", "worker", T0 + 10)).toBeUndefined();
	});

	test("the agent must match", () => {
		const queue = [spawn("JevR1", "worker")];
		expect(claimPendingRoute(queue, "JevR1", "reviewer", T0)).toBeUndefined();
		expect(queue).toHaveLength(1);
	});

	test("matches the last dotted segment of the spawn key", () => {
		const queue = [spawn("JevR1")];
		expect(claimPendingRoute(queue, "0.parent.JevR1", "worker", T0)?.name).toBe("JevR1");
	});

	test("strips a trailing -N dedupe suffix from the leaf", () => {
		const queue = [spawn("JevR1")];
		expect(claimPendingRoute(queue, "JevR1-2", "worker", T0)?.name).toBe("JevR1");
	});

	test("an exact match is preferred over a looser one", () => {
		const queue = [spawn("JevR1"), spawn("JevR1-2")];
		expect(claimPendingRoute(queue, "JevR1-2", "worker", T0)?.name).toBe("JevR1-2");
		expect(queue.map((entry) => entry.name)).toEqual(["JevR1"]);
	});

	test("missing spawn key or empty queue claims nothing", () => {
		expect(claimPendingRoute([spawn("A")], undefined, "worker", T0)).toBeUndefined();
		expect(claimPendingRoute([], "A", "worker", T0)).toBeUndefined();
	});

	test("unrelated names claim nothing", () => {
		expect(claimPendingRoute([spawn("A")], "B", "worker", T0)).toBeUndefined();
	});

	test("entries expire after two minutes", () => {
		const queue = [spawn("A")];
		expect(claimPendingRoute(queue, "A", "worker", T0 + 120_001)).toBeUndefined();
		expect(queue).toHaveLength(0);

		const fresh = [spawn("A")];
		expect(claimPendingRoute(fresh, "A", "worker", T0 + 120_000)?.name).toBe("A");
	});

	test("enqueue prunes expired entries", () => {
		const queue = [spawn("old", "worker", T0)];
		enqueuePendingRoute(queue, spawn("new", "worker", T0 + 200_000), T0 + 200_000);
		expect(queue.map((entry) => entry.name)).toEqual(["new"]);
	});

	test("enqueue keeps at most 64 entries, dropping the oldest", () => {
		const queue: PendingSpawn[] = [];
		for (let i = 0; i < 70; i++) enqueuePendingRoute(queue, spawn(`n${i}`), T0);
		expect(queue).toHaveLength(64);
		expect(queue[0]!.name).toBe("n6");
		expect(queue.at(-1)!.name).toBe("n69");
	});
});

describe("routing is a no-op for roles the router does not own", () => {
	// The extension decides this with extractTaskItems + config.roles; verify the pieces it relies on.
	test("an item with an explicit model is flagged so the extension skips it", () => {
		const [parsed] = extractTaskItems({ agent: "worker", task: "x", model: "acme/pinned" });
		expect(parsed!.explicitModel).toBe(true);
	});

	test("an item without an agent has nothing to route", () => {
		const [parsed] = extractTaskItems({ task: "x" });
		expect(parsed!.agent).toBeUndefined();
	});
});
