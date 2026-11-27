import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ApiKey } from "@oh-my-pi/pi-ai";

/** 宿主 ModelRegistry 中本模块用到的最小形状。 */
interface RegistryLike {
	find(provider: string, id: string): { provider: string; id: string; baseUrl?: string; cost?: { input?: number } } | undefined;
	resolver(model: never, sessionId: string): ApiKey;
}

export interface JudgeCandidate {
	/** `provider/id`，仅用于日志。 */
	label: string;
	/** 完整的 System One 地址。 */
	url: string;
	/** 请求体里的 model 字段。 */
	model: string;
	/** 每个输入 token 的估算成本（美元）。 */
	pricePerInputToken: number;
	/** 该候选所属提供商的原生账号池解析器。 */
	key: ApiKey;
}

/**
 * 按 config.yml 的 `modelRoles.judge` + `retry.fallbackChains.judge` 顺序生成候选链，
 * 与宿主自身的 judge 角色链保持同一份配置。找不到的模型直接跳过。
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
