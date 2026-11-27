import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileLedger } from "./ledger.ts";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jev-ledger-test-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe("FileLedger", () => {
	test("next() returns the count so far and then counts this call", () => {
		const ledger = new FileLedger(join(dir, "usage.json"));
		expect(ledger.next("pool/label")).toBe(0);
		expect(ledger.next("pool/label")).toBe(1);
		expect(ledger.next("pool/label")).toBe(2);
	});

	test("keys are counted independently", () => {
		const ledger = new FileLedger(join(dir, "usage.json"));
		ledger.next("a");
		ledger.next("a");
		expect(ledger.next("b")).toBe(0);
		expect(ledger.snapshot()).toEqual({ a: 2, b: 1 });
	});

	test("counts persist across instances sharing a file", () => {
		const path = join(dir, "usage.json");
		new FileLedger(path).next("k");
		expect(new FileLedger(path).next("k")).toBe(1);
	});

	test("creates missing parent directories", () => {
		const path = join(dir, "nested", "deeper", "usage.json");
		new FileLedger(path).next("k");
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ k: 1 });
	});

	test("a missing file reads as empty", () => {
		expect(new FileLedger(join(dir, "none.json")).snapshot()).toEqual({});
	});

	test("a corrupt file reads as empty and is overwritten on the next call", () => {
		const path = join(dir, "usage.json");
		writeFileSync(path, "{ broken");
		const ledger = new FileLedger(path);
		expect(ledger.snapshot()).toEqual({});
		expect(ledger.next("k")).toBe(0);
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ k: 1 });
	});

	test("non-numeric entries and non-object files are ignored", () => {
		const path = join(dir, "usage.json");
		writeFileSync(path, JSON.stringify({ good: 3, bad: "x", worse: null }));
		expect(new FileLedger(path).snapshot()).toEqual({ good: 3 });
		writeFileSync(path, JSON.stringify([1, 2]));
		expect(new FileLedger(path).snapshot()).toEqual({});
	});

	test("a write failure never throws", () => {
		// The parent "directory" is a regular file, so mkdir/write fail.
		const blocker = join(dir, "file");
		writeFileSync(blocker, "x");
		const ledger = new FileLedger(join(blocker, "usage.json"));
		expect(ledger.next("k")).toBe(0);
	});
});
