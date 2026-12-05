import { type QuotaSnapshot, type QuotaWindow, type Standing, standingOf } from "./quota-balance.ts";

/** A command that reports what is left of one or more providers' subscriptions. */
export interface QuotaSource {
	/** Short name for logs. */
	id: string;
	/** Providers whose readings the command's output holds. */
	providers: string[];
	argv: string[];
	/** Variables added to the command's environment. */
	env?: Record<string, string>;
	/** Each provider's reading in the command's stdout, or why there is none. */
	parse(stdout: string, now: number): Record<string, QuotaSnapshot | string>;
}

/** Providers read through `omp usage`. Antigravity is read through the agy CLI, since its omp login is off. */
const OMP_PROVIDERS: Record<string, true> = { anthropic: true, "openai-codex": true, "opencode-go": true };
const AGY_PROVIDER = "antigravity-cli";

const HOUR_MS = 3_600_000;

/** Window names `agy -p "/usage"` reports, with their lengths. */
const AGY_WINDOW_MS: Record<string, number> = { "5h": 5 * HOUR_MS, weekly: 7 * 24 * HOUR_MS };

/** The fields of `omp usage --json` read here. */
interface OmpUsageOutput {
	reports?: Array<{
		provider?: string;
		fetchedAt?: number;
		limits?: Array<{
			id?: string;
			scope?: { tier?: string };
			window?: { durationMs?: number | null; resetsAt?: number };
			amount?: { remainingFraction?: number };
		} | null>;
	} | null>;
}

/** The fields of `agy -p "/usage" --output-format json` read here. */
interface AgyUsageOutput {
	command?: {
		data?: {
			groups?: Array<{
				buckets?: Array<{ id?: string; window?: string; remaining_fraction?: number; reset_time?: string } | null>;
			} | null>;
		};
	};
}

/** Provider and model of a selector, without its `:level`; none for a selector without a provider. */
export function parseSelector(selector: string): { provider: string; model: string } | undefined {
	const slash = selector.indexOf("/");
	if (slash <= 0) return undefined;
	return { provider: selector.slice(0, slash), model: selector.slice(slash + 1).replace(/:[a-z]+$/, "") };
}

/**
 * Read `omp usage --json` for each of `providers`. A window scoped to a tier keeps the tier as its scope. With
 * several accounts on a provider, the one with the most left in its emptiest shared window, since omp moves to
 * it when another runs out.
 */
export function parseOmpUsage(stdout: string, providers: readonly string[], now: number): Record<string, QuotaSnapshot | string> {
	const readings: Record<string, QuotaSnapshot | string> = {};
	let output: OmpUsageOutput | null;
	try {
		output = JSON.parse(stdout) as OmpUsageOutput | null;
	} catch {
		for (const provider of providers) readings[provider] = "omp usage output could not be read";
		return readings;
	}
	for (const provider of providers) {
		let best: QuotaSnapshot | undefined;
		let bestLeft = -1;
		for (const report of output?.reports ?? []) {
			if (report?.provider !== provider) continue;
			const windows: QuotaWindow[] = [];
			for (const limit of report.limits ?? []) {
				const remaining = limit?.amount?.remainingFraction;
				if (typeof remaining !== "number") continue;
				const durationMs = limit!.window?.durationMs;
				const resetsAt = limit!.window?.resetsAt;
				const tier = limit!.scope?.tier;
				windows.push({
					id: String(limit!.id),
					remaining: Math.min(1, Math.max(0, remaining)),
					durationMs: typeof durationMs === "number" && durationMs > 0 ? durationMs : undefined,
					resetsAt: typeof resetsAt === "number" && resetsAt > 0 ? resetsAt : undefined,
					scope: typeof tier === "string" ? tier : undefined,
				});
			}
			if (windows.length === 0) continue;
			const shared = windows.filter((window) => window.scope === undefined);
			const left = Math.min(...(shared.length > 0 ? shared : windows).map((window) => window.remaining));
			if (left > bestLeft) {
				bestLeft = left;
				best = { fetchedAt: typeof report.fetchedAt === "number" ? report.fetchedAt : now, windows };
			}
		}
		readings[provider] = best ?? `omp reported no usage windows for ${provider}`;
	}
	return readings;
}

/**
 * Read `agy -p "/usage" --output-format json`. agy counts its Gemini models against one allowance and the Claude
 * and GPT models it serves against another; each window's scope names its allowance, "gemini" or "3p".
 */
export function parseAgyUsage(stdout: string, now: number): QuotaSnapshot | string {
	const windows: QuotaWindow[] = [];
	try {
		const output = JSON.parse(stdout) as AgyUsageOutput | null;
		for (const group of output?.command?.data?.groups ?? []) {
			for (const bucket of group?.buckets ?? []) {
				if (typeof bucket?.id !== "string") continue;
				const scope = bucket.id.startsWith("gemini-") ? "gemini" : bucket.id.startsWith("3p-") ? "3p" : undefined;
				const durationMs = typeof bucket.window === "string" ? AGY_WINDOW_MS[bucket.window] : undefined;
				const remaining = bucket.remaining_fraction;
				if (!scope || !durationMs || typeof remaining !== "number") continue;
				// A window agy has not started counting reports the Unix epoch as its refill time.
				const resetsAt = typeof bucket.reset_time === "string" ? Date.parse(bucket.reset_time) : Number.NaN;
				windows.push({
					id: bucket.id,
					remaining: Math.min(1, Math.max(0, remaining)),
					durationMs,
					resetsAt: resetsAt > 0 ? resetsAt : undefined,
					scope,
				});
			}
		}
	} catch {
		return "agy usage output could not be read";
	}
	return windows.length > 0 ? { fetchedAt: now, windows } : "agy returned no usage windows";
}

/** The allowance a model counts against: one per provider, and on agy one for Gemini and one for its other models. */
function subscriptionOf(provider: string, model: string): string {
	return provider === AGY_PROVIDER ? (model.startsWith("gemini") ? "gemini" : "3p") : provider;
}

/** The windows of a provider's reading that count `model`. */
export function windowsFor(snapshot: QuotaSnapshot, provider: string, model: string): QuotaWindow[] {
	const group = provider === AGY_PROVIDER ? subscriptionOf(provider, model) : undefined;
	return snapshot.windows.filter((window) => {
		if (window.scope === undefined) return true;
		return group ? window.scope === group : model.includes(window.scope);
	});
}

/**
 * Weight of each selector sharing a place: its subscription's pace, split evenly among the place's selectors on the
 * same subscription, so two models on one subscription take no more than one would. A selector without a reading
 * counts as on pace.
 */
export function placeWeights(selectors: readonly string[], standings: Map<string, Standing | undefined>): number[] {
	const subscriptions = selectors.map((selector) => {
		const parsed = parseSelector(selector);
		return parsed ? subscriptionOf(parsed.provider, parsed.model) : selector;
	});
	const counts: Record<string, number> = {};
	for (const subscription of subscriptions) counts[subscription] = (counts[subscription] ?? 0) + 1;
	return selectors.map((selector, i) => (standings.get(selector)?.pace ?? 1) / counts[subscriptions[i]!]!);
}

/** Where each selector's subscription stands, from the providers' readings; none for a selector without one. */
export function standingsFor(
	selectors: Iterable<string>,
	snapshots: Record<string, QuotaSnapshot>,
	reserve: number,
	now: number,
	providerReserve?: Readonly<Record<string, number>>,
): Map<string, Standing | undefined> {
	const standings = new Map<string, Standing | undefined>();
	for (const selector of selectors) {
		const parsed = parseSelector(selector);
		const snapshot = parsed ? snapshots[parsed.provider] : undefined;
		const effectiveReserve = parsed ? (providerReserve?.[parsed.provider] ?? reserve) : reserve;
		standings.set(
			selector,
			parsed && snapshot ? standingOf(windowsFor(snapshot, parsed.provider, parsed.model), effectiveReserve, now) : undefined,
		);
	}
	return standings;
}

/**
 * The commands that read the given providers, or none for providers without a reading. omp is asked under the
 * profile this session runs on; agy's slash command answers without starting a model turn.
 */
export function quotaSourcesFor(providers: Iterable<string>, ompProfile = "default"): QuotaSource[] {
	const wanted = new Set(providers);
	const ompProviders = [...wanted].filter((provider) => OMP_PROVIDERS[provider]).sort();
	const sources: QuotaSource[] = [];
	if (ompProviders.length > 0) {
		sources.push({
			id: "omp",
			providers: ompProviders,
			argv: [process.execPath, "usage", "--json", "--no-extensions"],
			env: ompProfile === "default" ? undefined : { OMP_PROFILE: ompProfile },
			parse: (stdout, now) => parseOmpUsage(stdout, ompProviders, now),
		});
	}
	if (wanted.has(AGY_PROVIDER)) {
		sources.push({
			id: "agy",
			providers: [AGY_PROVIDER],
			argv: ["agy", "-p", "/usage", "--output-format", "json"],
			parse: (stdout, now) => ({ [AGY_PROVIDER]: parseAgyUsage(stdout, now) }),
		});
	}
	return sources;
}
