import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ApiKey } from "@oh-my-pi/pi-ai";

/** The minimal shape of the host ModelRegistry that this module uses. */
interface RegistryLike {
	find(provider: string, id: string): { provider: string; id: string; baseUrl?: string; cost?: { input?: number } } | undefined;
	resolver(model: never, sessionId: string): ApiKey;
}

export interface JudgeCandidate {
	/** `provider/id`, used for logging only. */
	label: string;
	/** Full System One URL. */
	url: string;
	/** Value of the request body's `model` field. */
	model: string;
	/** Estimated cost per input token, in USD. */
	pricePerInputToken: number;
	/** Resolver for the native account pool of the provider this candidate belongs to. */
	key: ApiKey;
}

/**
 * Builds the candidate chain in the order of `modelRoles.judge` + `retry.fallbackChains.judge` from config.yml,
 * so it follows the same configuration as the host's own judge role chain. Models that cannot be found are skipped.
 */
export function loadJudgeChain(registry: RegistryLike, sessionId: string): JudgeCandidate[] {
	let selectors: string[];
	try {
		const config = Bun.YAML.parse(readFileSync(join(homedir(), ".omp/agent/config.yml"), "utf8")) as {
			modelRoles?: { judge?: string };
			retry?: { fallbackChains?: { judge?: unknown } };
		};
		const chain = config.retry?.fallbackChains?.judge;
		selectors = [config.modelRoles?.judge, ...(Array.isArray(chain) ? chain : [])]
			.filter((s): s is string => typeof s === "string" && s.trim() !== "")
			.map(s => s.trim().replace(/:(off|minimal|low|medium|high|xhigh|max|auto|inherit)$/, ""));
	} catch {
		return [];
	}
	const out: JudgeCandidate[] = [];
	for (const selector of new Set(selectors)) {
		const slash = selector.indexOf("/");
		if (slash < 0) continue;
		const model = registry.find(selector.slice(0, slash), selector.slice(slash + 1));
		if (!model?.baseUrl) continue;
		out.push({
			label: selector,
			url: `${model.baseUrl.replace(/\/+$/, "")}/v1/systemone`,
			model: model.id,
			pricePerInputToken: (model.cost?.input ?? 0) / 1_000_000,
			key: registry.resolver(model as never, sessionId),
		});
	}
	return out;
}
