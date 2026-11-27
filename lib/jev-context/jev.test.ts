import { afterEach, describe, expect, test } from "bun:test";
import type { Judge, JevCall, Question } from "./jev.ts";

// The OMP runtime packages jev.ts imports are stubbed in test/setup.ts.
import * as mod from "./jev.ts";

const realFetch = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = realFetch;
});

const CHOICE: Question = { type: "choice", instructions: "pick", criteria: { a: "A", b: "B" } };
const NOUL: Question = { type: "noul", instructions: "yes?" };

describe("normalizeAnswer", () => {
	test("accepts a well-formed choice and clamps numeric overshoot into [0, 1]", () => {
		const answer = mod.normalizeAnswer(CHOICE, { choice: "a", confidence: 1.2, probabilities: { a: 1.1, b: -0.1 } });
		expect(answer).toEqual({ type: "choice", choice: "a", confidence: 1, probabilities: { a: 1, b: 0 } });
	});

	test("rejects choices outside the criteria, non-finite numbers and malformed shapes", () => {
		expect(mod.normalizeAnswer(CHOICE, { choice: "z", confidence: 0.5, probabilities: {} })).toBeUndefined();
		expect(mod.normalizeAnswer(CHOICE, { choice: "a", confidence: Number.NaN, probabilities: {} })).toBeUndefined();
		expect(mod.normalizeAnswer(CHOICE, { choice: "a", confidence: 0.5, probabilities: { a: "x" } })).toBeUndefined();
		expect(mod.normalizeAnswer(CHOICE, { choice: "a", confidence: 0.5 })).toBeUndefined();
		expect(mod.normalizeAnswer(CHOICE, null)).toBeUndefined();
	});

	test("noul answers are clamped and validated", () => {
		expect(mod.normalizeAnswer(NOUL, { noul: 0.4 })).toEqual({ type: "noul", noul: 0.4 });
		expect(mod.normalizeAnswer(NOUL, { noul: 7 })).toEqual({ type: "noul", noul: 1 });
		expect(mod.normalizeAnswer(NOUL, { noul: "x" })).toBeUndefined();
	});
});

function fakeLink(label: string, reply: JevCall, seen: string[]): { label: string; judge: Judge } {
	return {
		label,
		judge: {
			async decide() {
				seen.push(label);
				return reply;
			},
		},
	};
}

describe("ChainJudge", () => {
	test("returns the first successful decision and stops", async () => {
		const seen: string[] = [];
		const chain = new mod.ChainJudge([
			fakeLink("one", { answers: {}, ms: 1, model: "m1" }, seen),
			fakeLink("two", { answers: {}, ms: 1, model: "m2" }, seen),
		]);
		const call = await chain.decide({}, { q: NOUL });
		expect(call.model).toBe("m1");
		expect(seen).toEqual(["one"]);
	});

	test("falls through failures and reports all of them when every judge fails", async () => {
		const seen: string[] = [];
		const chain = new mod.ChainJudge([
			fakeLink("one", { error: "http 429", ms: 1 }, seen),
			fakeLink("two", { error: "http 500", ms: 1 }, seen),
		]);
		const call = await chain.decide({}, { q: NOUL });
		expect(call.answers).toBeUndefined();
		expect(call.error).toBe("one: http 429 | two: http 500");
		expect(seen).toEqual(["one", "two"]);
	});

	test("a later judge answers when the first fails", async () => {
		const seen: string[] = [];
		const chain = new mod.ChainJudge([
			fakeLink("one", { error: "down", ms: 1 }, seen),
			fakeLink("two", { answers: {}, ms: 1, model: "m2" }, seen),
		]);
		expect((await chain.decide({}, { q: NOUL })).model).toBe("m2");
	});

	test("an empty chain reports that no judge is available", async () => {
		expect((await new mod.ChainJudge([]).decide({}, {})).error).toBe("no judge available");
	});
});

describe("Jev.decide (stubbed fetch)", () => {
	const transport = { url: "https://judge.invalid/v1/systemone", model: "jev-test", key: "secret", pricePerInputToken: 0.000001 };

	function stubFetch(handler: (body: any, init: RequestInit) => Response): { bodies: any[] } {
		const bodies: any[] = [];
		globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
			const body = JSON.parse(String(init.body));
			bodies.push(body);
			return handler(body, init);
		}) as typeof fetch;
		return { bodies };
	}

	const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

	test("sends state and questions with a bearer key and parses answers, tokens and price", async () => {
		const { bodies } = stubFetch(() =>
			ok({ model: "jev-test", answers: { q: { noul: 0.25 } }, usage: { input_tokens: 1000 } }),
		);
		const call = await new mod.Jev(transport).decide({ hello: "state" }, { q: NOUL });
		expect(call.error).toBeUndefined();
		expect(call.answers).toEqual({ q: { type: "noul", noul: 0.25 } });
		expect(call.inputTokens).toBe(1000);
		expect(call.cost).toBeCloseTo(0.001, 9);
		expect(bodies[0]).toEqual({ model: "jev-test", state: { hello: "state" }, questions: { q: NOUL } });
	});

	test("splits more than 20 questions into batches of at most 20 and merges the answers", async () => {
		const questions: Record<string, Question> = {};
		for (let i = 0; i < 45; i++) questions[`q${i}`] = NOUL;
		const { bodies } = stubFetch((body) =>
			ok({ answers: Object.fromEntries(Object.keys(body.questions).map((id) => [id, { noul: 0.5 }])), usage: { input_tokens: 10 } }),
		);
		const call = await new mod.Jev(transport).decide({}, questions);
		expect(bodies.map((b) => Object.keys(b.questions).length).sort((a, b) => b - a)).toEqual([20, 20, 5]);
		expect(Object.keys(call.answers!)).toHaveLength(45);
		expect(call.inputTokens).toBe(30);
	});

	test("a malformed answer fails the call open instead of throwing", async () => {
		stubFetch(() => ok({ answers: { q: { noul: "nope" } } }));
		const call = await new mod.Jev(transport).decide({}, { q: NOUL });
		expect(call.answers).toBeUndefined();
		expect(call.error).toBe("malformed answer for q");
	});

	test("a non-retryable HTTP error is reported with status and a body excerpt", async () => {
		stubFetch(() => new Response("bad request body", { status: 400 }));
		const call = await new mod.Jev(transport).decide({}, { q: NOUL });
		expect(call.answers).toBeUndefined();
		expect(call.error).toBe("http 400: bad request body");
	});

	test("a network failure is reported, not thrown", async () => {
		globalThis.fetch = (async () => {
			throw new Error("connection reset");
		}) as unknown as typeof fetch;
		const call = await new mod.Jev(transport).decide({}, { q: NOUL });
		expect(call.error).toBe("connection reset");
	});
});
