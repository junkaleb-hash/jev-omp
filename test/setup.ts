// Preload for `bun test`: keeps the suite hermetic.
// - Redirects os.homedir() to a throwaway directory so no test can read or write the real ~/.omp.
// - Stubs the OMP runtime packages the extensions import (they are only present inside OMP).
import { mock } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import * as realOs from "node:os";
import { join } from "node:path";

const fakeHome = mkdtempSync(join(realOs.tmpdir(), "jev-test-home-"));
process.env.JEV_TEST_HOME = fakeHome;
process.on("exit", () => {
	try {
		rmSync(fakeHome, { recursive: true, force: true });
	} catch {}
});

const patched = { ...realOs, homedir: () => fakeHome };
mock.module("node:os", () => ({ ...patched, default: patched }));

mock.module("@oh-my-pi/pi-ai", () => ({
	withAuth: async (key: unknown, run: (key: string) => Promise<unknown>) => run(String(key)),
	resolveApiKeyOnce: async (key: unknown) => String(key),
}));

mock.module("@oh-my-pi/pi-ai/error", () => ({
	ProviderHttpError: class extends Error {
		readonly status: number;
		constructor(message: string, status: number) {
			super(message);
			this.status = status;
		}
	},
}));
