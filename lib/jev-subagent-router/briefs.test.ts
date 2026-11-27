import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expandLocalBriefs, extractLocalRefs, resolveSessionLocalDir } from "./briefs.ts";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "jev-briefs-test-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe("extractLocalRefs", () => {
	test("finds local:// references in order and de-duplicates", () => {
		const refs = extractLocalRefs(["see local://a.md and local://b/c.txt", "again local://a.md"]);
		expect(refs).toEqual(["a.md", "b/c.txt"]);
	});

	test("strips trailing punctuation", () => {
		expect(extractLocalRefs(["(local://a.md), then local://b.md."])).toEqual(["a.md", "b.md"]);
		expect(extractLocalRefs(["`local://plan.md`:"])).toEqual(["plan.md"]);
	});

	test("ignores undefined and empty entries", () => {
		expect(extractLocalRefs([undefined, "", "local://x.md"])).toEqual(["x.md"]);
	});

	test("returns at most three references", () => {
		expect(extractLocalRefs(["local://1.md local://2.md local://3.md local://4.md"])).toEqual(["1.md", "2.md", "3.md"]);
	});

	test("repeated calls are independent (global regex state is reset)", () => {
		expect(extractLocalRefs(["local://a.md"])).toEqual(["a.md"]);
		expect(extractLocalRefs(["local://a.md"])).toEqual(["a.md"]);
	});
});

describe("expandLocalBriefs", () => {
	test("reads referenced text files", () => {
		writeFileSync(join(dir, "plan.md"), "  the plan  \n");
		const out = expandLocalBriefs(["use local://plan.md"], dir);
		expect(out).toEqual([{ ref: "local://plan.md", excerpt: "the plan" }]);
	});

	test("no local dir or no references gives nothing", () => {
		expect(expandLocalBriefs(["local://plan.md"], undefined)).toEqual([]);
		expect(expandLocalBriefs(["no refs here"], dir)).toEqual([]);
	});

	test("skips missing, empty, directory and non-text files", () => {
		writeFileSync(join(dir, "empty.md"), "");
		writeFileSync(join(dir, "image.png"), "binary-ish");
		mkdirSync(join(dir, "folder.md"));
		const out = expandLocalBriefs(["local://missing.md local://empty.md local://image.png local://folder.md"], dir);
		expect(out).toEqual([]);
	});

	test("a `..` path that escapes the local directory is skipped", () => {
		const local = join(dir, "local");
		mkdirSync(local);
		writeFileSync(join(dir, "secret.md"), "top secret");
		expect(expandLocalBriefs(["local://../secret.md"], local)).toEqual([]);
	});

	test("a symlink inside the local directory that points outside it is skipped", () => {
		const local = join(dir, "local");
		mkdirSync(local);
		writeFileSync(join(dir, "secret.md"), "top secret");
		symlinkSync(join(dir, "secret.md"), join(local, "link.md"));
		expect(expandLocalBriefs(["local://link.md"], local)).toEqual([]);
	});

	test("a symlink that stays inside the local directory is followed", () => {
		const local = join(dir, "local");
		mkdirSync(local);
		writeFileSync(join(local, "real.md"), "real content");
		symlinkSync(join(local, "real.md"), join(local, "alias.md"));
		expect(expandLocalBriefs(["local://alias.md"], local)).toEqual([{ ref: "local://alias.md", excerpt: "real content" }]);
	});

	test("a local directory that is itself reached through a symlink still works", () => {
		const real = join(dir, "real-local");
		mkdirSync(real);
		writeFileSync(join(real, "plan.md"), "the plan");
		const viaLink = join(dir, "link-local");
		symlinkSync(real, viaLink);
		expect(expandLocalBriefs(["local://plan.md"], viaLink)).toEqual([{ ref: "local://plan.md", excerpt: "the plan" }]);
	});

	test("a long file is cut to a bounded excerpt with a marker", () => {
		writeFileSync(join(dir, "big.md"), "x".repeat(10000));
		const [brief] = expandLocalBriefs(["local://big.md"], dir);
		expect(brief!.excerpt).toBe(`${"x".repeat(3200)}\n...[truncated]`);
	});

	test("total excerpt size is bounded across files", () => {
		for (const name of ["a.md", "b.md", "c.md"]) writeFileSync(join(dir, name), "y".repeat(10000));
		const out = expandLocalBriefs(["local://a.md local://b.md local://c.md"], dir);
		expect(out.map((brief) => brief.ref)).toEqual(["local://a.md", "local://b.md"]);
		const total = out.reduce((sum, brief) => sum + brief.excerpt.length, 0);
		expect(total).toBeLessThanOrEqual(6400 + 2 * "\n...[truncated]".length);
	});
});

describe("resolveSessionLocalDir", () => {
	test("undefined session manager", () => {
		expect(resolveSessionLocalDir(undefined)).toBeUndefined();
	});

	test("derives the directory from the session file", () => {
		const sessionFile = join(dir, "2026_abc.jsonl");
		mkdirSync(join(dir, "2026_abc", "local"), { recursive: true });
		expect(resolveSessionLocalDir({ getSessionFile: () => sessionFile })).toBe(join(dir, "2026_abc", "local"));
	});

	test("falls back to session dir + id suffix", () => {
		mkdirSync(join(dir, "2026-01-01_sess123", "local"), { recursive: true });
		writeFileSync(join(dir, "2026-01-01_sess123.jsonl"), "");
		const found = resolveSessionLocalDir({
			getSessionFile: () => undefined,
			getSessionDir: () => dir,
			getSessionId: () => "sess123",
		});
		expect(found).toBe(join(dir, "2026-01-01_sess123", "local"));
	});

	test("returns undefined when nothing matches", () => {
		expect(
			resolveSessionLocalDir({
				getSessionFile: () => join(dir, "nope.jsonl"),
				getSessionDir: () => dir,
				getSessionId: () => "unknown",
			}),
		).toBeUndefined();
	});
});
