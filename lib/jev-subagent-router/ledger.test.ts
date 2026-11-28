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

function picks(ledger: FileLedger, key: string, members: string[], weights: number[], count: number): Record<string, number> {
	const counts: Record<string, number> = {};
	for (let i = 0; i < count; i++) {
		const member = ledger.pick(key, members, weights);
		counts[member] = (counts[member] ?? 0) + 1;
	}
	return counts;
}

describe("FileLedger.pick", () => {
	test("a batch of six spreads by weight: one member three times the others' pace takes half", () => {
		const ledger = new FileLedger(join(dir, "turns.json"));
		const members = ["a", "b", "c", "d"];
		expect(picks(ledger, "light/text", members, [0.98, 0.7, 0.98, 3.04], 6)).toEqual({ d: 3, a: 1, b: 1, c: 1 });
	});

	test("an even batch of six over three equal-ish members gives two each", () => {
		const ledger = new FileLedger(join(dir, "turns.json"));
		expect(picks(ledger, "work/both", ["opus", "neon", "sol"], [0.98, 0.7, 0.98], 6)).toEqual({ opus: 2, neon: 2, sol: 2 });
	});

	test("over many spawns each member's share matches its weight", () => {
		const ledger = new FileLedger(join(dir, "turns.json"));
		const counts = picks(ledger, "k", ["a", "b", "c"], [1, 2, 7], 100);
		expect(counts).toEqual({ a: 10, b: 20, c: 70 });
	});

	test("turns carry over between calls and windows sharing the file", () => {
		const path = join(dir, "turns.json");
		// Alone, a 1:1 pair alternates; a second ledger on the same file continues where the first left off.
		expect(new FileLedger(path).pick("k", ["a", "b"], [1, 1])).toBe("a");
		expect(new FileLedger(path).pick("k", ["a", "b"], [1, 1])).toBe("b");
		expect(new FileLedger(path).snapshot().k!.picks).toEqual({ a: 1, b: 1 });
	});

	test("a member with no weight takes no turn, and does not rush back with turns it was owed", () => {
		const ledger = new FileLedger(join(dir, "turns.json"));
		picks(ledger, "k", ["a", "b"], [1, 3], 1); // a is now owed most of a turn
		expect(picks(ledger, "k", ["a", "b"], [0, 1], 5)).toEqual({ b: 5 });
		expect(ledger.snapshot().k!.credit.a).toBeLessThanOrEqual(0);
		expect(picks(ledger, "k", ["a", "b"], [1, 1], 2)).toEqual({ a: 1, b: 1 });
	});

	test("with no weight at all the members share evenly", () => {
		const ledger = new FileLedger(join(dir, "turns.json"));
		expect(picks(ledger, "k", ["a", "b"], [0, 0], 4)).toEqual({ a: 2, b: 2 });
	});

	test("labels keep separate turns, and a single member needs no turn", () => {
		const ledger = new FileLedger(join(dir, "turns.json"));
		ledger.pick("x", ["a", "b"], [1, 1]);
		expect(ledger.pick("solo", ["c"], [5])).toBe("c");
		expect(Object.keys(ledger.snapshot())).toEqual(["x"]);
	});

	test("creates missing parent directories", () => {
		const path = join(dir, "nested", "deeper", "turns.json");
		new FileLedger(path).pick("k", ["a", "b"], [1, 1]);
		expect(JSON.parse(readFileSync(path, "utf8")).k.picks).toEqual({ a: 1 });
	});

	test("a corrupt file or an entry of another shape reads as empty", () => {
		const path = join(dir, "turns.json");
		writeFileSync(path, "{ broken");
		expect(new FileLedger(path).snapshot()).toEqual({});
		writeFileSync(path, JSON.stringify({ old: 3, good: { credit: { a: 0.5 }, picks: { a: 2 } } }));
		expect(new FileLedger(path).snapshot()).toEqual({ good: { credit: { a: 0.5 }, picks: { a: 2 } } });
	});

	test("a write failure never throws", () => {
		// The parent "directory" is a regular file, so mkdir/write fail.
		const blocker = join(dir, "file");
		writeFileSync(blocker, "x");
		expect(new FileLedger(join(blocker, "turns.json")).pick("k", ["a", "b"], [1, 1])).toBe("a");
	});
});
