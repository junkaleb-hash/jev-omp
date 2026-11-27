import { describe, expect, test } from "bun:test";
import { numbered, unit } from "./__fixtures__/outputs.ts";
import { DEFAULT_TRIM, isCandidateCommand, looksLikeCode, renderTrimmed, shouldConsider } from "./trim.ts";

const LONG = numbered(200, "PASS test");

describe("shouldConsider", () => {
	test("never considers tools whose output the agent needs verbatim", () => {
		for (const tool of ["read", "edit", "write", "context_recall"]) {
			expect(shouldConsider(tool, {}, LONG)).toBe(false);
		}
	});

	test("considers long build/test output from bash", () => {
		expect(shouldConsider("bash", { command: "npm test" }, LONG)).toBe(true);
	});

	test("short output is left alone", () => {
		expect(shouldConsider("bash", { command: "npm test" }, numbered(149))).toBe(false);
		expect(shouldConsider("bash", { command: "npm test" }, numbered(150))).toBe(true);
	});

	test("file and diff viewer commands are never trimmed", () => {
		for (const command of [
			"cat src/app.ts",
			"sed -n 1,200p src/app.ts",
			"cd repo && sed -n 1,200p f.txt",
			"git diff HEAD~1",
			"git show abc123",
			"git log -p -3",
			"ssh host 'sed -n 1,50p /etc/hosts'",
			"jq . data.json",
			"awk '{print}' file",
			"nl -ba file",
		]) {
			expect(shouldConsider("bash", { command }, LONG)).toBe(false);
		}
	});

	test("head/tail of a log source is fine to trim", () => {
		expect(shouldConsider("bash", { command: "tail -n 500 app.log" }, LONG)).toBe(true);
		expect(shouldConsider("bash", { command: "docker logs web | tail -300" }, LONG)).toBe(true);
		expect(shouldConsider("bash", { command: "journalctl -u svc | head -300" }, LONG)).toBe(true);
	});

	test("other viewers stay excluded even on a log source", () => {
		expect(shouldConsider("bash", { command: "cat app.log" }, LONG)).toBe(false);
		expect(shouldConsider("bash", { command: "sed -n 1,500p app.log" }, LONG)).toBe(false);
	});

	test("head/tail of something that is not a log is a viewer", () => {
		expect(shouldConsider("bash", { command: "head -n 400 notes.txt" }, LONG)).toBe(false);
	});

	test("viewer-looking words inside other words do not count", () => {
		expect(isCandidateCommand("npm run ahead-of-time")).toBe(true);
		expect(isCandidateCommand("bun test --bail")).toBe(true);
	});

	test("output that looks like source code is not trimmed, except for grep", () => {
		const code = Array.from({ length: 100 }, (_, i) => `function f${i}() {\n  return ${i};\n}`).join("\n");
		expect(looksLikeCode(code)).toBe(true);
		expect(shouldConsider("bash", { command: "node run.js" }, code)).toBe(false);
		expect(shouldConsider("grep", { pattern: "f" }, code)).toBe(true);
	});

	test("looksLikeCode needs at least 20 non-empty lines", () => {
		expect(looksLikeCode("function a() {\n}\n")).toBe(false);
	});

	test("respects a custom minLines", () => {
		const cfg = { ...DEFAULT_TRIM, minLines: 10 };
		expect(shouldConsider("bash", { command: "make" }, numbered(10), cfg)).toBe(true);
	});

	test("a missing command counts as a candidate", () => {
		expect(shouldConsider("bash", {}, LONG)).toBe(true);
	});
});

describe("renderTrimmed", () => {
	const rows = numbered(100);

	test("lines mode keeps head, tail and the selected line with context, and marks omissions", () => {
		const out = renderTrimmed(rows, "lines", [unit("line_50", "row 50", 50, 50)], "abc");
		const body = out.text.split("\n").slice(1);
		expect(body).toEqual([
			...numbered(5).split("\n"),
			"… [42 lines omitted] …",
			"row 48",
			"row 49",
			"row 50",
			"row 51",
			"row 52",
			"… [40 lines omitted] …",
			...Array.from({ length: 8 }, (_, i) => `row ${93 + i}`),
		]);
		expect(out.keptLines).toBe(18);
		expect(out.totalLines).toBe(100);
		expect(out.text.split("\n")[0]).toContain('call context_recall with id "abc"');
		expect(out.text.split("\n")[0]).toContain("18 of 100 lines kept verbatim");
	});

	test("failures and summary lines survive whatever was selected", () => {
		const lines = numbered(100).split("\n");
		lines[69] = "FAILED test_login";
		lines[84] = "Tests: 1 failed, 99 passed";
		const out = renderTrimmed(lines.join("\n"), "lines", [], "abc");
		expect(out.text).toContain("FAILED test_login");
		expect(out.text).toContain("row 69");
		expect(out.text).toContain("row 71");
		expect(out.text).toContain("Tests: 1 failed, 99 passed");
	});

	test("blocks mode keeps each unselected block's first line as a skeleton", () => {
		const all = [unit("b1", "x", 1, 30), unit("b2", "x", 31, 60), unit("b3", "x", 61, 100)];
		const out = renderTrimmed(rows, "blocks", [all[0]!], "abc", DEFAULT_TRIM, all);
		expect(out.text).toContain("\nrow 31\n");
		expect(out.text).toContain("\nrow 61\n");
		expect(out.text).not.toContain("\nrow 40\n");
	});

	test("same input always gives byte-identical output", () => {
		const all = [unit("b1", "x", 1, 30), unit("b2", "x", 31, 60), unit("b3", "x", 61, 100)];
		const first = renderTrimmed(rows, "blocks", [all[2]!, all[0]!], "abc", DEFAULT_TRIM, all);
		const second = renderTrimmed(rows, "blocks", [all[2]!, all[0]!], "abc", DEFAULT_TRIM, all);
		expect(second.text).toBe(first.text);
		expect(second).toEqual(first);
	});

	test("output does not depend on selection order or on object identity", () => {
		const a = [unit("l10", "x", 10, 10), unit("l60", "x", 60, 60)];
		const b = [unit("l60", "x", 60, 60), unit("l10", "x", 10, 10)];
		expect(renderTrimmed(rows, "lines", a, "abc").text).toBe(renderTrimmed(rows, "lines", b, "abc").text);
	});

	test("selecting everything keeps every line and omits nothing", () => {
		const out = renderTrimmed(numbered(20), "lines", [unit("all", "x", 1, 20)], "abc");
		expect(out.keptLines).toBe(20);
		expect(out.text).not.toContain("lines omitted]");
	});

	test("out-of-range selections are ignored", () => {
		const out = renderTrimmed(numbered(20), "lines", [unit("bad", "x", 500, 600)], "abc");
		expect(out.totalLines).toBe(20);
		expect(out.keptLines).toBe(13);
	});
});
