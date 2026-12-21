// Preload for `bun test`: keeps the suite hermetic.
// Redirects os.homedir() to a throwaway directory so no test can read or write the real home directory.
import { mock } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import * as realOs from "node:os";
import { join } from "node:path";

const fakeHome = mkdtempSync(join(realOs.tmpdir(), "jev-test-home-"));
process.on("exit", () => {
	try {
		rmSync(fakeHome, { recursive: true, force: true });
	} catch {}
});

const patched = { ...realOs, homedir: () => fakeHome };
mock.module("node:os", () => ({ ...patched, default: patched }));
