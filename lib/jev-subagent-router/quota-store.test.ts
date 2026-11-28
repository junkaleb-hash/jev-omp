import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { QuotaSource } from "./quota-sources.ts";
import { QuotaStore, type RunCommand } from "./quota-store.ts";

const HOUR = 3_600_000;
let dir: string;
let counter = 0;

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "jev-quota-test-"));
});
afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
});

/**
 * A command whose stdout lists `provider=share` pairs; a provider missing from it has no reading. The command
 * named `id` reads `providers`.
 */
function source(id: string, providers: string[]): QuotaSource {
	return {
		id,
		providers,
		argv: [id],
		parse: (stdout, now) =>
			Object.fromEntries(
				stdout
					.split(" ")
					.filter(Boolean)
					.map((pair) => {
						const [provider, share] = pair.split("=");
						return [provider!, { fetchedAt: now, windows: [{ id: "w", remaining: Number(share), durationMs: HOUR, resetsAt: now + HOUR / 2 }] }];
					}),
			),
	};
}

/** A store on a fresh file whose commands answer from `replies` (an Error rejects) and are recorded in `asked`. */
function storeWith(replies: Record<string, string | Error>) {
	const asked: string[] = [];
	const run: RunCommand = async (argv) => {
		asked.push(argv[0]!);
		const reply = replies[argv[0]!]!;
		if (reply instanceof Error) throw reply;
		return reply;
	};
	return { store: new QuotaStore(join(dir, `nested-${counter++}`, "quota.json"), run), asked, replies };
}

describe("QuotaStore", () => {
	test("one command fills every provider it reads", async () => {
		const { store, asked } = storeWith({ omp: "anthropic=0.4 openai-codex=0.9", agy: "antigravity-cli=0.5" });
		await store.refresh([source("omp", ["anthropic", "openai-codex"]), source("agy", ["antigravity-cli"])], 0);
		expect(asked.sort()).toEqual(["agy", "omp"]);
		const snapshots = store.snapshots(60_000);
		expect(Object.keys(snapshots).sort()).toEqual(["anthropic", "antigravity-cli", "openai-codex"]);
		expect(snapshots["openai-codex"]!.windows[0]!.remaining).toBe(0.9);
	});

	test("a command asked recently is not asked again", async () => {
		const { store, asked } = storeWith({ agy: "antigravity-cli=0.5" });
		await store.refresh([source("agy", ["antigravity-cli"])], 60_000);
		await store.refresh([source("agy", ["antigravity-cli"])], 60_000);
		expect(asked).toEqual(["agy"]);
		await store.refresh([source("agy", ["antigravity-cli"])], 0);
		expect(asked).toEqual(["agy", "agy"]);
	});

	test("a provider the output says nothing about is recorded with the reason", async () => {
		const { store } = storeWith({ omp: "anthropic=0.4" });
		await store.refresh([source("omp", ["anthropic", "opencode-go"])], 0);
		expect(store.entries()["opencode-go"]).toMatchObject({ error: "omp said nothing about opencode-go" });
		expect(Object.keys(store.snapshots(60_000))).toEqual(["anthropic"]);
	});

	test("a failed command keeps the last readings of all its providers, records why, and is not retried at once", async () => {
		const { store, asked, replies } = storeWith({ omp: "anthropic=0.4 openai-codex=0.9" });
		const omp = source("omp", ["anthropic", "openai-codex"]);
		await store.refresh([omp], 0);
		replies.omp = new Error("omp exited with code 1");
		await store.refresh([omp], 0);
		const entries = store.entries();
		expect(entries.anthropic).toMatchObject({ error: "omp exited with code 1" });
		expect(entries["openai-codex"]!.snapshot!.windows[0]!.remaining).toBe(0.9);
		await store.refresh([omp], 0);
		expect(asked).toHaveLength(2);
	});

	test("a reading older than the limit is left out of the snapshots", async () => {
		const { store } = storeWith({ agy: "antigravity-cli=0.5" });
		await store.refresh([source("agy", ["antigravity-cli"])], 0);
		expect(store.snapshots(1000, Date.now() + 5000)).toEqual({});
	});

	test("calls made while a refresh runs share it", async () => {
		const { store, asked } = storeWith({ agy: "antigravity-cli=0.5" });
		await Promise.all([store.refresh([source("agy", ["antigravity-cli"])], 0), store.refresh([source("agy", ["antigravity-cli"])], 0)]);
		expect(asked).toEqual(["agy"]);
	});

	test("a refresh running in another window is not doubled, and a lock left by a dead one is taken over", async () => {
		const { store, asked } = storeWith({ agy: "antigravity-cli=0.5" });
		await store.refresh([source("agy", ["antigravity-cli"])], 0);
		writeFileSync(`${store.path}.lock`, "999");
		await store.refresh([source("agy", ["antigravity-cli"])], 0);
		expect(asked).toHaveLength(1);

		const old = new Date(Date.now() - 120_000);
		utimesSync(`${store.path}.lock`, old, old);
		await store.refresh([source("agy", ["antigravity-cli"])], 0);
		expect(asked).toHaveLength(2);
	});

	test("a missing or corrupt file reads as empty", () => {
		const { store } = storeWith({});
		expect(store.entries()).toEqual({});
		writeFileSync(join(dir, "corrupt.json"), "{ broken");
		expect(new QuotaStore(join(dir, "corrupt.json")).snapshots(60_000)).toEqual({});
	});
});
