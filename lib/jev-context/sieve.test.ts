import { describe, expect, test } from "bun:test";
import { grepOutput, need, numbered, prose, ScriptedJudge, sieveReply, unit, userMessage } from "./__fixtures__/outputs.ts";
import {
	DEFAULT_SIEVE,
	planSieve,
	requestTerms,
	type SieveConfig,
	sieveBlocks,
	sieveDecide,
} from "./sieve.ts";

function covers(blocks: Array<{ from: number; to: number }>, lineCount: number): boolean {
	let next = 1;
	for (const block of blocks) {
		if (block.from !== next || block.to < block.from) return false;
		next = block.to + 1;
	}
	return next === lineCount + 1;
}

describe("sieveBlocks", () => {
	test("splits path-shaped output (grep) at file boundaries", () => {
		const blocks = sieveBlocks(grepOutput(3, 30), "grep");
		expect(blocks.map((b) => [b.id, b.from, b.to])).toEqual([
			["b1", 1, 30],
			["b2", 31, 60],
			["b3", 61, 90],
		]);
		expect(blocks[1]!.text.split("\n")[0]).toBe("data2.txt:1:value 1");
	});

	test("splits prose along blank lines", () => {
		// Needs at least three blank lines for the output to count as blank-separated prose.
		const blocks = sieveBlocks(prose(4, 14), "bash");
		expect(blocks.map((b) => [b.from, b.to])).toEqual([
			[1, 15],
			[16, 30],
			[31, 45],
			[46, 59],
		]);
	});

	test("plain output is cut into blocks of the target size", () => {
		const blocks = sieveBlocks(numbered(100), "bash");
		expect(blocks).toHaveLength(5);
		expect(blocks.every((b) => b.to - b.from + 1 === 20)).toBe(true);
	});

	test("blocks are contiguous, cover every line, and have sequential ids", () => {
		for (const [text, tool] of [
			[numbered(1), "bash"],
			[numbered(7), "bash"],
			[numbered(333), "bash"],
			[grepOutput(7, 13), "grep"],
			[prose(9, 5), "bash"],
			[`${numbered(50)}\n\n\n\n${numbered(50)}`, "bash"],
		] as const) {
			const blocks = sieveBlocks(text, tool);
			expect(covers(blocks, text.split("\n").length)).toBe(true);
			expect(blocks.map((b) => b.id)).toEqual(blocks.map((_, i) => `b${i + 1}`));
		}
	});

	test("never exceeds maxBlocks, merging neighbours when needed", () => {
		const cfg: SieveConfig = { ...DEFAULT_SIEVE, maxBlocks: 4 };
		const text = grepOutput(20, 10);
		const blocks = sieveBlocks(text, "grep", cfg);
		expect(blocks.length).toBeLessThanOrEqual(4);
		expect(covers(blocks, 200)).toBe(true);
	});

	test("a block never outgrows blockChars when its lines are short", () => {
		const cfg: SieveConfig = { ...DEFAULT_SIEVE, blockChars: 200 };
		const text = Array.from({ length: 120 }, (_, i) => `line ${i} ${"z".repeat(30)}`).join("\n");
		const blocks = sieveBlocks(text, "bash", cfg);
		expect(blocks.every((b) => b.text.length <= cfg.blockChars)).toBe(true);
		expect(covers(blocks, 120)).toBe(true);
	});

	test("block text is exactly the lines of its range", () => {
		const text = numbered(60);
		const lines = text.split("\n");
		for (const b of sieveBlocks(text, "bash")) {
			expect(b.text).toBe(lines.slice(b.from - 1, b.to).join("\n"));
		}
	});

	test("is deterministic", () => {
		const text = prose(6, 12);
		expect(sieveBlocks(text, "bash")).toEqual(sieveBlocks(text, "bash"));
	});
});

describe("requestTerms", () => {
	const blocks = Array.from({ length: 10 }, (_, i) => unit(`b${i + 1}`, `generic content of block ${i + 1}`));
	blocks[2] = unit("b3", "generic content mentioning parseConfig here");
	blocks[6] = unit("b7", "see src/loader.ts for details");

	test("keeps backticked terms and identifiers that occur in few blocks", () => {
		const terms = requestTerms("Why does `parseConfig` fail in src/loader.ts?", blocks);
		expect(terms.sort()).toEqual(["parseconfig", "src/loader.ts"]);
	});

	test("drops terms that occur in no block", () => {
		expect(requestTerms("check `nowhere_to_be_found`", blocks)).toEqual([]);
	});

	test("drops terms that occur in more than 20% of the blocks", () => {
		expect(requestTerms("what about generic things", blocks)).toEqual([]);
	});

	test("drops stop words and short words", () => {
		expect(requestTerms("please check what this does", blocks)).toEqual([]);
	});
});

describe("sieveDecide", () => {
	const six = Array.from({ length: 6 }, (_, i) => unit(`b${i + 1}`, `block ${i + 1} text`));
	const specific = need("specific_parts", 0.9);

	test("hides blocks Jev is confident are not needed", () => {
		const probs = { b1: 0.9, b2: 0.8, b3: 0.7, b4: 0.05, b5: 0.1, b6: 0.6 };
		const out = sieveDecide(specific, 0, six, probs);
		expect(out.hidden.map((b) => b.id)).toEqual(["b4", "b5"]);
		expect(out.skip).toBeUndefined();
	});

	test("uncertain blocks are kept (the drop bound is exclusive)", () => {
		const probs = { b1: 0.9, b2: 0.8, b3: 0.7, b4: 0.15, b5: 0.3, b6: 0.5 };
		const out = sieveDecide(specific, 0, six, probs);
		expect(out.hidden).toEqual([]);
		expect(out.skip).toBe("nothing confidently unneeded");
	});

	test("a block without a probability is treated as needed", () => {
		const out = sieveDecide(specific, 0, six, { b1: 0.9, b2: 0.9, b3: 0.9 });
		expect(out.hidden).toEqual([]);
	});

	test("the three most likely blocks are never hidden when Jev says specific_parts", () => {
		const probs = Object.fromEntries(six.map((b, i) => [b.id, 0.01 + i * 0.001]));
		const out = sieveDecide(specific, 0, six, probs);
		expect(out.hidden.map((b) => b.id).sort()).toEqual(["b1", "b2", "b3"]);
		expect(out.protectedIds!.sort()).toEqual(["b4", "b5", "b6"]);
	});

	test("outcome_only protects nothing by rank", () => {
		const probs = Object.fromEntries(six.map((b) => [b.id, 0.01]));
		const out = sieveDecide(need("outcome_only", 0.9), 0, six, probs);
		expect(out.hidden).toHaveLength(6);
	});

	test("a confident every_line vetoes any hiding", () => {
		const probs = Object.fromEntries(six.map((b) => [b.id, 0]));
		const out = sieveDecide(need("every_line", 0.8), 0, six, probs);
		expect(out).toEqual({ hidden: [], skip: "jev every_line" });
	});

	test("an unsure every_line does not veto", () => {
		const probs = Object.fromEntries(six.map((b) => [b.id, 0]));
		const out = sieveDecide(need("every_line", 0.4), 0, six, probs);
		expect(out.skip).toBeUndefined();
		expect(out.hidden.length).toBeGreaterThan(0);
	});

	test("the user asking for the full output vetoes any hiding", () => {
		const probs = Object.fromEntries(six.map((b) => [b.id, 0]));
		expect(sieveDecide(specific, 0.5, six, probs)).toEqual({ hidden: [], skip: "user asked for this output" });
		expect(sieveDecide(specific, 0.49, six, probs).skip).toBeUndefined();
	});

	test("a block containing a distinctive request term is never hidden", () => {
		const blocks = six.map((b) => (b.id === "b5" ? unit("b5", "boom in zebra_error handler") : b));
		const probs = Object.fromEntries(blocks.map((b) => [b.id, 0.01]));
		const out = sieveDecide(specific, 0, blocks, probs, DEFAULT_SIEVE, "investigate zebra_error");
		expect(out.hidden.map((b) => b.id)).not.toContain("b5");
		expect(out.protectedIds).toContain("b5");
	});

	test("a block longer than blockChars (seen only in part) is never hidden", () => {
		const cfg: SieveConfig = { ...DEFAULT_SIEVE, blockChars: 100 };
		const blocks = six.map((b) => (b.id === "b6" ? unit("b6", "q".repeat(200)) : b));
		const probs = Object.fromEntries(blocks.map((b) => [b.id, 0.01]));
		const out = sieveDecide(specific, 0, blocks, probs, cfg);
		expect(out.hidden.map((b) => b.id)).not.toContain("b6");
	});

	test("a missing `need` answer still hides confidently unneeded blocks", () => {
		const probs = Object.fromEntries(six.map((b, i) => [b.id, i < 3 ? 0.9 : 0.01]));
		const out = sieveDecide(undefined, 0, six, probs);
		expect(out.hidden.map((b) => b.id)).toEqual(["b4", "b5", "b6"]);
	});
});

describe("planSieve (fake judge)", () => {
	const text = grepOutput(10, 20);
	const result = { toolCallId: "t1", toolName: "bash", input: { command: "npm test" }, text, isError: false };
	const context = [userMessage("please look at data1.txt")];

	test("asks need, user_asked and one question per block in a single call", async () => {
		const judge = new ScriptedJudge(sieveReply({ needChoice: "specific_parts", probs: {}, fallback: 0.9 }));
		await planSieve(judge, context, result, "alias1");
		expect(judge.requests).toHaveLength(1);
		const ids = Object.keys(judge.requests[0]!.questions);
		expect(ids).toEqual(["need", "user_asked", ...Array.from({ length: 10 }, (_, i) => `b${i + 1}`)]);
	});

	test("hides confidently unneeded blocks and renders a trimmed output with the recall alias", async () => {
		const probs = { b1: 0.9, b2: 0.9, b3: 0.9 };
		const judge = new ScriptedJudge(sieveReply({ needChoice: "specific_parts", probs, fallback: 0.02 }));
		const plan = await planSieve(judge, context, result, "alias1");
		expect(plan.skip).toBeUndefined();
		expect(plan.hidden.map((b) => b.id)).toEqual(["b4", "b5", "b6", "b7", "b8", "b9", "b10"]);
		expect(plan.trimmed).toBeDefined();
		expect(plan.trimmed!.text).toContain('context_recall with id "alias1"');
		expect(plan.trimmed!.text).toContain("lines omitted");
		expect(plan.trimmed!.keptTokens).toBeLessThan(plan.trimmed!.originalTokens);
		// Kept lines are original lines, never rewritten.
		expect(plan.trimmed!.text).toContain("data2.txt:7:value 7");
	});

	test("does not rewrite when too little would be hidden (minHiddenShare)", async () => {
		const probs = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`b${i + 1}`, 0.9]));
		const judge = new ScriptedJudge(sieveReply({ needChoice: "specific_parts", probs: { ...probs, b10: 0.01 }, fallback: 0.9 }));
		const plan = await planSieve(judge, context, result, "alias1");
		expect(plan.trimmed).toBeUndefined();
		expect(plan.skip).toStartWith("would hide only");
	});

	test("every_line from Jev leaves the output untouched", async () => {
		const judge = new ScriptedJudge(sieveReply({ needChoice: "every_line", needP: 0.9, probs: {}, fallback: 0 }));
		const plan = await planSieve(judge, context, result, "alias1");
		expect(plan.trimmed).toBeUndefined();
		expect(plan.skip).toBe("jev every_line");
	});

	test("a judge failure fails open", async () => {
		const judge = new ScriptedJudge(() => ({ error: "http 500", ms: 2 }));
		const plan = await planSieve(judge, context, result, "alias1");
		expect(plan.trimmed).toBeUndefined();
		expect(plan.skip).toBe("jev unavailable: http 500");
	});

	test("an oversized request is skipped without calling Jev", async () => {
		const judge = new ScriptedJudge(sieveReply({ needChoice: "specific_parts", probs: {}, fallback: 0 }));
		const plan = await planSieve(judge, context, result, "alias1", { cfg: { ...DEFAULT_SIEVE, maxRequestTokens: 50 } });
		expect(judge.requests).toHaveLength(0);
		expect(plan.skip).toStartWith("too large for one Jev call");
	});

	test("the state sent to Jev carries the request, status and blocks", async () => {
		const judge = new ScriptedJudge(sieveReply({ needChoice: "specific_parts", probs: {}, fallback: 0.9 }));
		await planSieve(judge, context, { ...result, isError: true }, "alias1");
		const state = judge.requests[0]!.state as Record<string, any>;
		expect(state.latest_user_request).toBe("please look at data1.txt");
		expect(state.status).toBe("error");
		expect(state.tool_call).toBe("bash: npm test");
		expect(Object.keys(state.blocks)).toHaveLength(10);
		expect(state.blocks.b1).toStartWith("lines 1-20:\n");
	});
});
