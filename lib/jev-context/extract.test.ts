import { describe, expect, test } from "bun:test";
import { estimateTokens, linePriority, notableLines, sizeClass, summarizeCall, textOf, toolEvents, truncate } from "./extract.ts";
import type { Message } from "./types.ts";

describe("extract helpers", () => {
	test("truncate keeps short strings and ends long ones with an ellipsis within n characters", () => {
		expect(truncate("abc", 5)).toBe("abc");
		expect(truncate("abcdefgh", 5)).toBe("abcd…");
	});

	test("estimateTokens is ceil(length / 4)", () => {
		expect(estimateTokens("")).toBe(0);
		expect(estimateTokens("abcde")).toBe(2);
	});

	test("sizeClass buckets", () => {
		expect([0, 3, 4, 30, 31, 150, 151, 400, 401].map(sizeClass)).toEqual([
			"tiny",
			"tiny",
			"short",
			"short",
			"medium",
			"medium",
			"long",
			"long",
			"very long",
		]);
	});

	test("textOf accepts strings and text parts only", () => {
		expect(textOf("hi")).toBe("hi");
		expect(textOf([{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }])).toBe("a\nb");
		expect(textOf(undefined)).toBe("");
	});

	test("summarizeCall describes common tools", () => {
		expect(summarizeCall("bash", { command: "npm   test" })).toBe("bash: npm test");
		expect(summarizeCall("read", { path: "a.ts", offset: 3, limit: 4 })).toBe("read a.ts (lines 3-7)");
		expect(summarizeCall("grep", { pattern: "foo" })).toBe('grep "foo" in .');
		expect(summarizeCall("custom", { a: 1 })).toBe('custom: {"a":1}');
	});

	test("linePriority ranks summaries over failures over locations over chatter", () => {
		expect(linePriority("Tests: 2 failed")).toBe(4);
		expect(linePriority("Error: boom")).toBe(3);
		expect(linePriority("at src/a.ts:12")).toBe(2);
		expect(linePriority("hello")).toBe(1);
	});

	test("notableLines reports 1-based numbers and lets lines that differ only by digits repeat at most twice", () => {
		const output = ["ok", "Error: code 1", "Error: code 2", "Error: code 3", "fine"].join("\n");
		expect(notableLines(output, 10)).toEqual([
			{ n: 2, text: "Error: code 1" },
			{ n: 3, text: "Error: code 2" },
		]);
	});

	test("notableLines over budget keeps the highest priority lines in file order", () => {
		const output = ["Warning: minor", "Tests: 1 failed", "Error: major"].join("\n");
		expect(notableLines(output, 2).map((l) => l.n)).toEqual([2, 3]);
	});

	test("toolEvents pairs results with their calls and counts user turns", () => {
		const messages: Message[] = [
			{ role: "user", content: "go" },
			{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } }] } as Message,
			{ role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "a\nb" }], isError: false },
		];
		const [event] = toolEvents(messages);
		expect(event).toMatchObject({ id: "c1", name: "bash", args: { command: "ls" }, output: "a\nb", userTurn: 1, seq: 0, index: 2 });
	});
});
