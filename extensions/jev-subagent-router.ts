import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { resolveApiKeyOnce } from "@oh-my-pi/pi-ai";
import { loadJudgeChain } from "../lib/jev-context/chain.ts";
import { ChainJudge, Jev } from "../lib/jev-context/jev.ts";
import { expandLocalBriefs, resolveSessionLocalDir } from "../lib/jev-subagent-router/briefs.ts";
import {
	CONFIG_PATH,
	isOmpProfileAllowed,
	loadRouterConfig,
	resolveActiveOmpProfile,
	updateRouterMode,
} from "../lib/jev-subagent-router/config.ts";
import { FileLedger } from "../lib/jev-subagent-router/ledger.ts";
import {
	applyInjectedNames,
	claimPendingRoute,
	enqueuePendingRoute,
	extractTaskItems,
	matchStaticEscalation,
	modelId,
	type ParsedTaskItem,
	type RouteDecision,
	type PendingSpawn,
	routeTaskItem,
} from "../lib/jev-subagent-router/router.ts";

const LOG_DIR = join(homedir(), ".omp/agent/logs/jev-subagent-router");

interface RecentRecord {
	ts: string;
	agent: string;
	name: string;
	pool: string;
	label: string;
	confidence?: number;
	model: string;
	reason: string;
	ms: number;
	cost?: number;
}

export default function jevSubagentRouter(pi: ExtensionAPI): void {
	pi.setLabel("Jev subagent model router");
	const activeOmpProfile = resolveActiveOmpProfile();
	const ledger = new FileLedger(join(LOG_DIR, "usage.json"));
	let judge: ChainJudge | undefined;
	let judgeLabels: string[] = [];
	let logPath = "";
	let logDirReady = false;
	let nameSeq = 0;
	const pending: PendingSpawn[] = [];
	const recent: RecentRecord[] = [];
	const writeLog = (record: Record<string, unknown>) => {
		if (!logPath) return;
		try {
			if (!logDirReady) {
				mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 });
				logDirReady = true;
			}
			appendFileSync(logPath, `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`, "utf8");
		} catch {}
	};

	const initSession = async (ctx: ExtensionContext) => {
		pending.length = 0;
		const loaded = loadRouterConfig();
		const sessionId = ctx.sessionManager.getSessionId();
		logPath = join(LOG_DIR, `${Date.now()}-${sessionId.slice(0, 8)}.jsonl`);
		if (loaded.config && !isOmpProfileAllowed(loaded.config, activeOmpProfile)) {
			judge = undefined;
			judgeLabels = [];
			return;
		}
		const chain = loadJudgeChain(ctx.modelRegistry, sessionId);
		const credentials = await Promise.all(chain.map((candidate) => resolveApiKeyOnce(candidate.key).catch(() => undefined)));
		const links = chain
			.filter((_, index) => credentials[index])
			.map((candidate) => ({
				label: candidate.label,
				judge: new Jev({
					url: candidate.url,
					model: candidate.model,
					key: candidate.key,
					pricePerInputToken: candidate.pricePerInputToken,
				}),
			}));
		judge = links.length ? new ChainJudge(links) : undefined;
		judgeLabels = links.map((link) => link.label);
		judge?.warm();

		if (ctx.agent.kind === "main") {
			writeLog({
				event: "session_start",
				ompProfile: activeOmpProfile,
				mode: loaded.config?.mode ?? "error",
				configError: loaded.error,
				configWarnings: loaded.warnings,
				judges: judgeLabels,
			});
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		await initSession(ctx);
	});
	pi.on("session_switch", async (_event, ctx) => {
		await initSession(ctx);
	});

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "task") return undefined;

		const { config, error } = loadRouterConfig();
		if (error || !config) {
			writeLog({ event: "config_error", error });
			return undefined;
		}

		const items = extractTaskItems(event.input);
		if (items.length === 0) return undefined;

		const jevAllowed = isOmpProfileAllowed(config, activeOmpProfile) && config.mode === "prod" && Boolean(judge);
		const localDir = jevAllowed ? resolveSessionLocalDir(ctx.sessionManager) : undefined;

		const staticMatches: Array<{ item: ParsedTaskItem; decision: RouteDecision }> = [];
		const jevCandidates: Array<{ item: ParsedTaskItem; poolName: string }> = [];

		for (const item of items) {
			if (item.explicitModel || !item.agent) continue;
			const staticDecision = matchStaticEscalation(item, config.staticEscalations[item.agent]);
			if (staticDecision) {
				staticMatches.push({ item, decision: staticDecision });
				continue;
			}
			if (!jevAllowed) continue;
			const poolName = config.roles[item.agent];
			if (!poolName) continue;
			const linkedBriefs = expandLocalBriefs([item.task, item.context], localDir);
			jevCandidates.push({ item: linkedBriefs.length ? { ...item, linkedBriefs } : item, poolName });
		}

		if (staticMatches.length === 0 && jevCandidates.length === 0) return undefined;

		const usedNames = new Set(items.map((item) => item.name?.toLowerCase()).filter((name): name is string => Boolean(name)));
		const injectedNames = new Map<number, string>();

		const spawnerModel = ctx.model ? modelId(ctx.model.id) : undefined;
		const jevDecisions = await Promise.all(
			jevCandidates.map(async ({ item, poolName }) => ({
				item,
				decision: await routeTaskItem(judge!, poolName, config.pools[poolName]!, item, config, ledger, spawnerModel),
			})),
		);

		const summaries: string[] = [];
		for (const { item, decision } of [...staticMatches, ...jevDecisions]) {
			let routeName = item.name;
			if (!routeName) {
				do {
					nameSeq += 1;
					routeName = `JevR${nameSeq}`;
				} while (usedNames.has(routeName.toLowerCase()));
				usedNames.add(routeName.toLowerCase());
				injectedNames.set(item.index, routeName);
			}
			enqueuePendingRoute(pending, {
				name: routeName,
				agent: item.agent!,
				models: decision.models,
				note: decision.note,
				createdAt: Date.now(),
			});
			const confTag = decision.confidence !== undefined ? `(${decision.confidence.toFixed(2)})` : "";
			summaries.push(`${item.agent}/${routeName}: ${decision.label}${confTag} -> ${decision.models[0]}`);

			const rec: RecentRecord = {
				ts: new Date().toISOString(),
				agent: item.agent!,
				name: routeName,
				pool: decision.poolName,
				label: decision.label,
				confidence: decision.confidence,
				model: decision.models[0]!,
				reason: decision.reason,
				ms: decision.ms,
				cost: decision.cost,
			};
			recent.push(rec);
			if (recent.length > 20) recent.shift();
			writeLog({ event: "route_decision", ...rec, spawner: spawnerModel, steps: decision.steps });
		}

		if (ctx.hasUI) {
			try {
				ctx.ui.notify(`jev-router: ${summaries.join(" | ")}`, "info");
			} catch {}
		}

		const rewritten = applyInjectedNames(event.input, items[0]!.batched, injectedNames);
		return rewritten ? { input: rewritten } : undefined;
	});

	pi.on("before_subagent_spawn", async (event) => {
		if (event.invocationKind !== "task" || !event.spawnKey) return undefined;
		const claimed = claimPendingRoute(pending, event.spawnKey, event.agent);
		if (!claimed) return undefined;
		writeLog({
			event: "spawn_applied",
			agent: event.agent,
			spawnKey: event.spawnKey,
			models: claimed.models,
			note: claimed.note,
		});
		return {
			model: claimed.models,
			note: claimed.note,
		};
	});

	pi.registerCommand("jev-router", {
		description: "查看或开关 Jev 子代理模型路由（status / prod / off）",
		getArgumentCompletions: (prefix) => {
			const clean = prefix.trim().toLowerCase();
			return [
				{ value: "status", label: "status", description: "查看当前模式、各角色的模型池、共用标签的轮流次数和最近记录" },
				{ value: "prod", label: "prod", description: "开启：按角色在各自的模型池里选模型" },
				{ value: "off", label: "off", description: "关闭：所有角色用 /agents 里的固定模型" },
			].filter((item) => item.value.startsWith(clean));
		},
		handler: async (args, ctx) => {
			const arg = (args ?? "").trim().toLowerCase();
			if (arg === "prod" || arg === "off") {
				const res = updateRouterMode(arg);
				if (!res.ok) {
					ctx.ui.notify(`切换失败: ${res.error}`, "error");
					return;
				}
				ctx.ui.notify(`jev-subagent-router 已切到 ${arg} 模式（配置文件: ${CONFIG_PATH}）`, "info");
				return;
			}
			const { config, error, warnings } = loadRouterConfig();
			if (error || !config) {
				ctx.ui.notify(`读取配置失败: ${error}`, "error");
				return;
			}
			const allowed = isOmpProfileAllowed(config, activeOmpProfile);
			const turns = Object.entries(ledger.snapshot());
			const poolLines = Object.entries(config.pools).map(([poolName, pool]) => {
				const roles = Object.entries(config.roles)
					.filter(([, target]) => target === poolName)
					.map(([agent]) => agent);
				const shared = turns
					.filter(([key]) => key.startsWith(`${poolName}/`))
					.map(([key, count]) => `${key.slice(poolName.length + 1)}=${count}`);
				const sharedTag = shared.length ? ` | shared labels so far: ${shared.join(" ")}` : "";
				return `  - ${poolName} [${roles.join(", ") || "no roles"}]: ${Object.keys(pool.models).join(" ")}${sharedTag}`;
			});
			const last = recent.slice(-5).map((r) => `${r.agent}[${r.pool}] ${r.label} (${r.confidence?.toFixed(2) ?? "-"}) -> ${r.model} (${r.ms}ms)`);
			const lines = [
				`omp profile: ${activeOmpProfile} (${allowed ? "active" : `inactive; allowed: ${config.allowedOmpProfiles.join(", ")}`})`,
				`mode: ${config.mode} | judges: ${judgeLabels.join(", ") || "none"}`,
				"pools:",
				...poolLines,
				`static escalations: ${Object.entries(config.staticEscalations).map(([a, r]) => `${a}[${r.marker}]->${r.models[0]}`).join(", ") || "(none)"}`,
				...(warnings.length ? ["config warnings:", ...warnings.map((w) => `  - ${w}`)] : []),
				`config: ${CONFIG_PATH}`,
				...(last.length ? ["recent:", ...last.map((l) => `  - ${l}`)] : ["recent: (none)"]),
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
