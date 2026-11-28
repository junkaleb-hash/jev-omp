import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { QuotaSnapshot } from "./quota-balance.ts";
import type { QuotaSource } from "./quota-sources.ts";

/** What the store holds for one provider. */
export interface QuotaEntry {
	/** When the provider was last asked, whether or not it answered. */
	checkedAt: number;
	/** Its last reading; kept when a later ask fails. */
	snapshot?: QuotaSnapshot;
	/** Why the last ask produced no reading. */
	error?: string;
}

/** Runs a command and resolves with its stdout; rejects on a non-zero exit or after `timeoutMs`. */
export type RunCommand = (
	argv: string[],
	env: Record<string, string> | undefined,
	timeoutMs: number,
) => Promise<string>;

const COMMAND_TIMEOUT_MS = 20_000;
/** A provider that failed is not asked again sooner than this, so a broken CLI is not run on every spawn. */
const RETRY_AFTER_MS = 600_000;
/** A lock older than this was left by a process that died mid-refresh. */
const LOCK_STALE_MS = 60_000;

export const runCommand: RunCommand = async (argv, env, timeoutMs) => {
	// stdin is closed so a CLI that reads piped input never waits for it.
	const child = Bun.spawn(argv, {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "ignore",
		env: env ? { ...process.env, ...env } : process.env,
		timeout: timeoutMs,
		killSignal: "SIGKILL",
	});
	const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
	if (code !== 0) throw new Error(`${argv[0]} exited with code ${code}`);
	return stdout;
};

/**
 * File-backed usage readings shared by every omp window, so one window's refresh serves the others and a
 * spawn reads the file instead of waiting on a CLI.
 */
export class QuotaStore {
	readonly path: string;
	private readonly run: RunCommand;
	private inFlight: Promise<void> | undefined;

	constructor(path: string, run: RunCommand = runCommand) {
		this.path = path;
		this.run = run;
	}

	entries(): Record<string, QuotaEntry> {
		const entries: Record<string, QuotaEntry> = {};
		try {
			const raw = JSON.parse(readFileSync(this.path, "utf8")) as Record<string, QuotaEntry | null> | null;
			for (const [provider, value] of Object.entries(raw ?? {})) {
				if (typeof value?.checkedAt !== "number") continue;
				const snapshot = value.snapshot;
				const usable = typeof snapshot?.fetchedAt === "number" && Array.isArray(snapshot.windows);
				entries[provider] = { checkedAt: value.checkedAt, snapshot: usable ? snapshot : undefined, error: value.error };
			}
		} catch {}
		return entries;
	}

	/** Each provider's reading taken no longer than `maxAgeMs` ago; older ones are left out. */
	snapshots(maxAgeMs: number, now = Date.now()): Record<string, QuotaSnapshot> {
		const snapshots: Record<string, QuotaSnapshot> = {};
		for (const [provider, entry] of Object.entries(this.entries())) {
			if (entry.snapshot && now - entry.snapshot.fetchedAt <= maxAgeMs) snapshots[provider] = entry.snapshot;
		}
		return snapshots;
	}

	/**
	 * Run every source with a provider last asked more than `olderThanMs` ago, and resolve once the file holds
	 * the answers. Never rejects. One refresh runs at a time across omp windows; a call that finds one running
	 * elsewhere resolves at once.
	 */
	refresh(sources: readonly QuotaSource[], olderThanMs: number): Promise<void> {
		if (this.inFlight) return this.inFlight;
		const entries = this.entries();
		const now = Date.now();
		const due = sources.filter((source) =>
			source.providers.some((provider) => {
				const entry = entries[provider];
				if (!entry) return true;
				return now - entry.checkedAt >= (entry.error ? Math.max(olderThanMs, RETRY_AFTER_MS) : olderThanMs);
			}),
		);
		if (due.length === 0 || !this.lock()) return Promise.resolve();

		this.inFlight = (async () => {
			try {
				const asked = await Promise.all(due.map((source) => this.ask(source)));
				const merged = this.entries();
				for (const answers of asked) {
					for (const [provider, entry] of Object.entries(answers)) {
						merged[provider] = { ...entry, snapshot: entry.snapshot ?? merged[provider]?.snapshot };
					}
				}
				const tmp = `${this.path}.${process.pid}.tmp`;
				writeFileSync(tmp, JSON.stringify(merged), "utf8");
				renameSync(tmp, this.path);
			} catch {
			} finally {
				rmSync(`${this.path}.lock`, { force: true });
				this.inFlight = undefined;
			}
		})();
		return this.inFlight;
	}

	private async ask(source: QuotaSource): Promise<Record<string, QuotaEntry>> {
		const answers: Record<string, QuotaEntry> = {};
		try {
			const stdout = await this.run(source.argv, source.env, COMMAND_TIMEOUT_MS);
			const readings = source.parse(stdout, Date.now());
			for (const provider of source.providers) {
				const reading = readings[provider] ?? `${source.id} said nothing about ${provider}`;
				answers[provider] =
					typeof reading === "string"
						? { checkedAt: Date.now(), error: reading }
						: { checkedAt: Date.now(), snapshot: reading };
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			for (const provider of source.providers) answers[provider] = { checkedAt: Date.now(), error: message };
		}
		return answers;
	}

	private lock(): boolean {
		const lockPath = `${this.path}.lock`;
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
				writeFileSync(lockPath, String(process.pid), { flag: "wx" });
				return true;
			} catch {
				try {
					if (Date.now() - statSync(lockPath).mtimeMs < LOCK_STALE_MS) return false;
					rmSync(lockPath, { force: true });
				} catch {
					return false;
				}
			}
		}
		return false;
	}
}
