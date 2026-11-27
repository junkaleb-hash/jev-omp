import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type RouterMode = "off" | "prod";

export type CriteriaValue = string | Record<string, unknown> | unknown[];

/** One answer Jev can give to a question: it names the pool members that take such work, or asks a narrower question. */
export type LabelConfig = { criteria: CriteriaValue } & (
	| {
			/** One member, or several that take turns at this label's work. */
			use: string[];
	  }
	| { then: QuestionConfig }
);

/** A choice question put to Jev about a spawn, and what each answer leads to. */
export interface QuestionConfig {
	instructions: CriteriaValue;
	labels: Record<string, LabelConfig>;
	/** Label followed when Jev fails or is not confident at this question, so a routed role never leaves its pool. */
	fallback: string;
	/** Margin Jev needs at this question; the config-wide `minConfidence` when absent. */
	minConfidence?: number;
}

/** The closed set of models one group of roles may run on, and the questions that pick among them. */
export interface PoolConfig extends QuestionConfig {
	/** Member name -> model selector chain (`provider/model:level`, first entry preferred); a missing level loads as `auto`. */
	models: Record<string, string[]>;
}

export interface StaticEscalationConfig {
	marker: string;
	models: string[];
}

export interface RouterConfig {
	mode: RouterMode;
	allowedOmpProfiles: string[];
	timeoutMs: number;
	minConfidence: number;
	/**
	 * When several members share a label, turns each of them takes for every turn of the member that runs the
	 * spawning session's own model; 1 shares evenly.
	 */
	nonSpawnerShare: number;
	/** Agent name -> pool name. Agents not listed keep their `/agents` model. */
	roles: Record<string, string>;
	staticEscalations: Record<string, StaticEscalationConfig>;
	pools: Record<string, PoolConfig>;
}

export const CONFIG_PATH = join(homedir(), ".omp/agent/jev-subagent-pools.json");

function normalizeOmpProfileName(raw: string | undefined): string {
	const trimmed = (raw ?? "").trim().toLowerCase();
	return !trimmed || trimmed === "default" ? "default" : trimmed;
}

/** Resolve the active OMP profile name following OMP's exact precedence (--profile > OMP_PROFILE > PI_PROFILE > default). */
export function resolveActiveOmpProfile(
	argv: readonly string[] = process.argv,
	env: NodeJS.ProcessEnv = process.env,
): string {
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "--profile" && i + 1 < argv.length) {
			return normalizeOmpProfileName(argv[i + 1]);
		}
		if (arg.startsWith("--profile=")) {
			return normalizeOmpProfileName(arg.slice("--profile=".length));
		}
	}
	if (env.OMP_PROFILE !== undefined) {
		return normalizeOmpProfileName(env.OMP_PROFILE);
	}
	if (env.PI_PROFILE !== undefined) {
		return normalizeOmpProfileName(env.PI_PROFILE);
	}
	return "default";
}

/** Return true when the router is allowed to run under the given OMP profile. */
export function isOmpProfileAllowed(config: Pick<RouterConfig, "allowedOmpProfiles">, activeProfile: string): boolean {
	return config.allowedOmpProfiles.includes(normalizeOmpProfileName(activeProfile));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asStringArray(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === "string" && item.trim() !== "").map((item) => item.trim());
}

const LEVEL_SUFFIX = /:(?:off|minimal|low|medium|high|xhigh|max|auto)$/;

/** Model selectors with an explicit level: one written without a `:level` suffix runs at `auto`. */
function asModelSelectors(value: unknown): string[] {
	return asStringArray(value).map((selector) => (LEVEL_SUFFIX.test(selector) ? selector : `${selector}:auto`));
}

function asStringMap(value: unknown): Record<string, string> {
	if (!isRecord(value)) return {};
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(value)) {
		if (typeof v === "string" && v.trim() !== "") out[k.trim()] = v.trim();
	}
	return out;
}

function asCriteriaValue(value: unknown): CriteriaValue | undefined {
	if (typeof value === "string") {
		const trimmed = value.trim();
		return trimmed ? trimmed : undefined;
	}
	if (Array.isArray(value) && value.length > 0) return value;
	if (isRecord(value) && Object.keys(value).length > 0) return value;
	return undefined;
}

function clamp(value: unknown, min: number, max: number, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, value));
}

/** Parse one pool; a string result names the first problem that makes the pool unusable. */
function parsePool(raw: unknown): PoolConfig | string {
	if (!isRecord(raw)) return "must be an object";
	const models: Record<string, string[]> = {};
	if (isRecord(raw.models)) {
		for (const [member, chain] of Object.entries(raw.models)) {
			const selectors = asModelSelectors(chain);
			if (selectors.length > 0) models[member] = selectors;
		}
	}
	if (Object.keys(models).length === 0) return "has no models";

	const question = parseQuestion(raw, models);
	return typeof question === "string" ? question : { ...question, models };
}

/** Parse a question and the narrower questions under its labels; a string result names the first problem. */
function parseQuestion(raw: Record<string, unknown>, models: Record<string, string[]>): QuestionConfig | string {
	const instructions = asCriteriaValue(raw.instructions);
	if (!instructions) return "has no instructions";

	const labels: Record<string, LabelConfig> = {};
	if (isRecord(raw.labels)) {
		for (const [label, rawLabel] of Object.entries(raw.labels)) {
			if (!isRecord(rawLabel)) return `label "${label}" must be an object`;
			const criteria = asCriteriaValue(rawLabel.criteria);
			if (!criteria) return `label "${label}" has no criteria`;
			if (rawLabel.then !== undefined) {
				if (rawLabel.use !== undefined) return `label "${label}" has both "use" and "then"`;
				if (!isRecord(rawLabel.then)) return `label "${label}" has a "then" that is not an object`;
				const then = parseQuestion(rawLabel.then, models);
				if (typeof then === "string") return `label "${label}": its narrower question ${then}`;
				labels[label] = { criteria, then };
				continue;
			}
			const use = typeof rawLabel.use === "string" ? asStringArray([rawLabel.use]) : asStringArray(rawLabel.use);
			if (use.length === 0) return `label "${label}" has no "use"`;
			const unknown = use.find((member) => !models[member]);
			if (unknown) return `label "${label}" uses "${unknown}", which is not in models`;
			labels[label] = { criteria, use };
		}
	}
	if (Object.keys(labels).length < 2) return "needs at least two labels";

	const fallback = typeof raw.fallback === "string" ? raw.fallback.trim() : "";
	if (!labels[fallback]) return `fallback "${fallback}" is not one of its labels`;
	const question: QuestionConfig = { instructions, labels, fallback };
	if (typeof raw.minConfidence === "number") question.minConfidence = clamp(raw.minConfidence, 0, 1, 0);
	return question;
}

/** Load the config; `warnings` lists pools and roles that were dropped because they cannot route. */
export function loadRouterConfig(path = CONFIG_PATH): { config?: RouterConfig; error?: string; warnings: string[] } {
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		return { error: `failed to read ${path}: ${error instanceof Error ? error.message : String(error)}`, warnings: [] };
	}
	if (!isRecord(raw)) {
		return { error: `${path} must contain a JSON object`, warnings: [] };
	}

	const mode: RouterMode = raw.mode === "prod" ? "prod" : "off";
	const rawAllowed = asStringArray(raw.allowedOmpProfiles).map((name) => normalizeOmpProfileName(name));
	const allowedOmpProfiles = rawAllowed.length > 0 ? Array.from(new Set(rawAllowed)) : ["default"];
	const timeoutMs = clamp(raw.timeoutMs, 500, 30000, 6000);
	const minConfidence = clamp(raw.minConfidence, 0, 1, 0.7);
	const nonSpawnerShare = Math.round(clamp(raw.nonSpawnerShare, 1, 10, 1));
	const warnings: string[] = [];

	const staticEscalations: Record<string, StaticEscalationConfig> = {};
	if (isRecord(raw.staticEscalations)) {
		for (const [agentName, rawRule] of Object.entries(raw.staticEscalations)) {
			if (!isRecord(rawRule)) continue;
			const marker = typeof rawRule.marker === "string" ? rawRule.marker.trim() : "";
			const models = asModelSelectors(rawRule.models);
			if (agentName.trim() && marker && models.length > 0) {
				staticEscalations[agentName.trim()] = { marker, models };
			}
		}
	}

	const pools: Record<string, PoolConfig> = {};
	if (isRecord(raw.pools)) {
		for (const [poolName, rawPool] of Object.entries(raw.pools)) {
			const parsed = parsePool(rawPool);
			if (typeof parsed === "string") warnings.push(`pool "${poolName}" ${parsed}`);
			else pools[poolName] = parsed;
		}
	}

	const roles: Record<string, string> = {};
	for (const [agentName, poolName] of Object.entries(asStringMap(raw.roles))) {
		if (pools[poolName]) roles[agentName] = poolName;
		else warnings.push(`role "${agentName}" points at pool "${poolName}", which is missing or unusable`);
	}

	return {
		config: { mode, allowedOmpProfiles, timeoutMs, minConfidence, nonSpawnerShare, roles, staticEscalations, pools },
		warnings,
	};
}

export function updateRouterMode(mode: RouterMode, path = CONFIG_PATH): { ok: boolean; error?: string } {
	try {
		const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
		raw.mode = mode;
		writeFileSync(path, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
		return { ok: true };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}
