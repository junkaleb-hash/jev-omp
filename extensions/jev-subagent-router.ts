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
	type PoolConfig,
	resolveActiveOmpProfile,
	updateRouterMode,
} from "../lib/jev-subagent-router/config.ts";
import { FileLedger } from "../lib/jev-subagent-router/ledger.ts";
import { DEFAULT_QUOTA_POLICY, openPlace, type QuotaPolicy, type QuotaTier, type Standing } from "../lib/jev-subagent-router/quota-balance.ts";
import { describePoolShares, describeQuota } from "../lib/jev-subagent-router/quota-report.ts";
import {
	parseSelector,
	placeWeights,
	type QuotaSource,
	quotaSourcesFor,
	standingsFor,
} from "../lib/jev-subagent-router/quota-sources.ts";
import { QuotaStore } from "../lib/jev-subagent-router/quota-store.ts";
import {
	applyInjectedNames,
	assignMember,
	claimPendingRoute,
	enqueuePendingRoute,
	extractTaskItems,
	splitAuthors,
	matchStaticEscalation,
	modelId,
	type ParsedTaskItem,
	type PendingSpawn,
	type RouteStep,
	routeTaskItem,
	type StaticRoute,
} from "../lib/jev-subagent-router/router.ts";

const LOG_DIR = join(homedir(), ".omp/agent/logs/jev-subagent-router");
/** A usage reading older than this is asked for again, without holding the spawn that noticed. */
const QUOTA_REFRESH_AFTER_MS = 120_000;
/** A usage reading older than this no longer says where a subscription stands. */
const QUOTA_MAX_AGE_MS = 900_000;
/** Longest a spawn or the status command waits for a missing reading. */
const QUOTA_WAIT_MS = 15_000;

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

/** A spawn the router places: the task item, the route that allowed its model, and the model chain it runs on. */
interface Placement {
	item: ParsedTaskItem;
	reason: string;
	poolName: string;
	label: string;
	models: string[];
	note: string;
	ms: number;
	confidence?: number;
	cost?: number;
	steps?: RouteStep[];
	/** The members that could take the spawn when it was placed and the weight each had; absent for a static escalation. */
	weights?: Record<string, number>;
	/** Active quota tier that produced the candidates. */
	tier?: QuotaTier;
	/** Members passed over because their quota was at a floor. */
	held?: string[];
	/** Members passed over because their pace fell below `healthyPace`. */
	tight?: string[];
	/** Members moved behind the others because they wrote the code under review. */
	authors?: string[];
}

/** A refresh of usage readings under way: the commands it runs, and its end. */
interface QuotaRefresh {
	sources: QuotaSource[];
	done: Promise<void>;
}

/** First selector of every member of the given pools: the models whose subscriptions set the shares. */
function poolSelectors(pools: Iterable<PoolConfig>): string[] {
	const selectors = new Set<string>();
	for (const pool of pools) for (const chain of Object.values(pool.models)) selectors.add(chain[0]!);
	return [...selectors];
}

export default function jevSubagentRouter(pi: ExtensionAPI): void {
	pi.setLabel("Jev subagent model router");
	const activeOmpProfile = resolveActiveOmpProfile();
	const ledger = new FileLedger(join(LOG_DIR, "turns.json"));
	const quotaStore = new QuotaStore(join(LOG_DIR, "quota.json"));
	let judge: ChainJudge | undefined;
	let judgeLabels: string[] = [];
	let logPath = "";
	let logDirReady = false;
	let nameSeq = 0;
	const pending: PendingSpawn[] = [];
	const recent: RecentRecord[] = [];
	/** Spawn counts per code model in this session since its last review, and whether a review has come since. */
	const wave = { counts: new Map<string, number>(), reviewed: false };
	/** Count a code spawn's model toward the wave the next review looks at; the first code spawn after a review starts a new wave. */
	const noteCodeSpawn = (model: string) => {
		if (wave.reviewed) {
			wave.counts.clear();
			wave.reviewed = false;
		}
		wave.counts.set(model, (wave.counts.get(model) ?? 0) + 1);
	};
	/**
	 * Members of a reviewing pool to avoid because they wrote this wave's code.
	 * When every member wrote code, avoid only those with more spawns than the minimum;
	 * when no code subagent ran yet, avoid the main session's own model.
	 */
	const authorsIn = (pool: PoolConfig, spawner: string | undefined): string[] => {
		const entries = Object.keys(pool.models).map((member) => ({
			member,
			model: modelId(pool.models[member]![0]!),
		}));
		if (wave.counts.size === 0) {
			return spawner ? entries.filter((entry) => entry.model === spawner).map((entry) => entry.member) : [];
		}
		const authored = entries.filter((entry) => wave.counts.has(entry.model));
		if (authored.length === 0) return [];
		if (authored.length < entries.length) return authored.map((entry) => entry.member);
		const minCount = Math.min(...authored.map((entry) => wave.counts.get(entry.model)!));
		return authored.filter((entry) => wave.counts.get(entry.model)! > minCount).map((entry) => entry.member);
	};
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

	/** Start asking for readings of `selectors` that are due; `done` settles once they are in the cache. */
	const refreshQuota = (selectors: readonly string[]): QuotaRefresh => {
		const providers = selectors.map((selector) => parseSelector(selector)?.provider).filter((p): p is string => !!p);
		const sources = quotaSourcesFor(providers, activeOmpProfile);
		return { sources, done: quotaStore.refresh(sources, QUOTA_REFRESH_AFTER_MS) };
	};

	/**
	 * Where `selectors` stand. A provider without a fresh reading makes this wait for the refresh, up to
	 * QUOTA_WAIT_MS, since the floors cannot be kept without one.
	 */
	const readQuota = async (
		selectors: readonly string[],
		reserve: number,
		refresh: QuotaRefresh,
		providerReserve?: Readonly<Record<string, number>>,
	): Promise<Map<string, Standing | undefined>> => {
		const fresh = quotaStore.snapshots(QUOTA_MAX_AGE_MS);
		if (refresh.sources.some((source) => source.providers.some((provider) => !fresh[provider]))) {
			await Promise.race([refresh.done, Bun.sleep(QUOTA_WAIT_MS)]);
		}
		const now = Date.now();
		return standingsFor(selectors, quotaStore.snapshots(QUOTA_MAX_AGE_MS, now), reserve, now, providerReserve);
	};

	const initSession = async (ctx: ExtensionContext) => {
		pending.length = 0;
		wave.counts.clear();
		wave.reviewed = false;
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
			if (judge && loaded.config?.mode === "prod" && loaded.config.quotaBalance) {
				void refreshQuota(poolSelectors(Object.values(loaded.config.pools))).done;
			}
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

		const staticMatches: Array<{ item: ParsedTaskItem; route: StaticRoute }> = [];
		const jevCandidates: Array<{ item: ParsedTaskItem; poolName: string }> = [];

		for (const item of items) {
			if (item.explicitModel || !item.agent) continue;
			const staticRoute = matchStaticEscalation(item, config.staticEscalations[item.agent]);
			if (staticRoute) {
				staticMatches.push({ item, route: staticRoute });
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

		// Readings are refreshed while Jev answers, so a due refresh rarely holds the spawn.
		const balance = jevCandidates.length > 0 ? config.quotaBalance : undefined;
		const selectors = balance ? poolSelectors(new Set(jevCandidates.map(({ poolName }) => config.pools[poolName]!))) : [];
		const quotaRefresh = balance ? refreshQuota(selectors) : undefined;
		const decisions = await Promise.all(
			jevCandidates.map(async ({ item, poolName }) => ({
				item,
				decision: await routeTaskItem(judge!, poolName, config.pools[poolName]!, item, config),
			})),
		);
		const standings =
			balance && quotaRefresh ? await readQuota(selectors, balance.reserve, quotaRefresh, balance.providerReserve) : undefined;
		if (standings) writeLog({ event: "quota_standings", standings: Object.fromEntries(standings) });

		// Members are picked one spawn after another, so a batch spreads over them by quota weight.
		const spawnerModel = ctx.model ? modelId(ctx.model.id) : undefined;
		const reviewedPools = new Set(Object.values(config.pools).flatMap((pool) => pool.reviews ?? []));
		const policy: QuotaPolicy = balance
			? { surplusPace: balance.surplusPace, healthyPace: balance.healthyPace }
			: DEFAULT_QUOTA_POLICY;
		const placements: Placement[] = [
			...staticMatches.map(({ item, route }) => ({ item, ...route })),
			...decisions.map(({ item, decision }) => {
				const pool = config.pools[decision.poolName]!;
				const selectorOf = (member: string) => pool.models[member]![0]!;
				const standingForMember = (member: string) => standings?.get(selectorOf(member));
				const authors = pool.reviews ? authorsIn(pool, spawnerModel) : [];
				const { preferred, excluded, matched } = splitAuthors(decision.use, authors);
				let place: { members: string[]; tier?: QuotaTier; held: string[]; tight: string[] };
				if (!standings) {
					place = { members: (preferred[0] ?? excluded[0] ?? decision.use[0])!, held: [], tight: [] };
				} else if (preferred.length > 0) {
					const first = openPlace(preferred, standingForMember, policy);
					if (first.tier === "held" && excluded.length > 0) {
						const fallback = openPlace(excluded, standingForMember, policy);
						place = { ...fallback, held: [...first.held, ...fallback.held] };
					} else {
						place = first;
					}
				} else {
					place = openPlace(decision.use, standingForMember, policy);
				}
				const weights = standings ? placeWeights(place.members.map(selectorOf), standings) : place.members.map(() => 1);
				const assignment = assignMember(decision, pool, { ...place, weights, authors: matched }, ledger);
				if (pool.reviews) wave.reviewed = true;
				else if (reviewedPools.has(decision.poolName)) noteCodeSpawn(modelId(assignment.models[0]!));
				return {
					item,
					reason: decision.reason,
					poolName: decision.poolName,
					label: decision.label,
					models: assignment.models,
					note: assignment.note,
					ms: decision.ms,
					confidence: decision.confidence,
					cost: decision.cost,
					steps: decision.steps,
					weights: Object.fromEntries(place.members.map((member, i) => [member, weights[i]!])),
					tier: place.tier,
					held: place.held,
					tight: place.tight,
					authors: matched,
				};
			}),
		];

		const summaries: string[] = [];
		for (const placement of placements) {
			const { item } = placement;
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
				models: placement.models,
				note: placement.note,
				createdAt: Date.now(),
			});
			const confTag = placement.confidence !== undefined ? `(${placement.confidence.toFixed(2)})` : "";
			summaries.push(`${item.agent}/${routeName}: ${placement.label}${confTag} -> ${placement.models[0]}`);

			const rec: RecentRecord = {
				ts: new Date().toISOString(),
				agent: item.agent!,
				name: routeName,
				pool: placement.poolName,
				label: placement.label,
				confidence: placement.confidence,
				model: placement.models[0]!,
				reason: placement.reason,
				ms: placement.ms,
				cost: placement.cost,
			};
			recent.push(rec);
			if (recent.length > 20) recent.shift();
			writeLog({
				event: "route_decision",
				...rec,
				spawner: spawnerModel,
				steps: placement.steps,
				weights: placement.weights,
				tier: placement.tier,
				held: placement.held?.length ? placement.held : undefined,
				tight: placement.tight?.length ? placement.tight : undefined,
				authors: placement.authors?.length ? placement.authors : undefined,
			});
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
				{ value: "status", label: "status", description: "查看当前模式、各家额度、每类活现在怎么分和已派次数、最近记录" },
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
			const selectors = poolSelectors(Object.values(config.pools));
			let standings = new Map<string, Standing | undefined>();
			let quotaLines: string[] = [];
			const statusPolicy: QuotaPolicy = config.quotaBalance
				? { surplusPace: config.quotaBalance.surplusPace, healthyPace: config.quotaBalance.healthyPace }
				: DEFAULT_QUOTA_POLICY;
			if (config.quotaBalance) {
				await Promise.race([refreshQuota(selectors).done, Bun.sleep(QUOTA_WAIT_MS)]);
				const now = Date.now();
				standings = standingsFor(
					selectors,
					quotaStore.snapshots(QUOTA_MAX_AGE_MS, now),
					config.quotaBalance.reserve,
					now,
					config.quotaBalance.providerReserve,
				);
				quotaLines = describeQuota(
					selectors,
					quotaStore.entries(),
					standings,
					config.quotaBalance.reserve,
					now,
					statusPolicy,
					config.quotaBalance.providerReserve,
				);
			}
			const turns = ledger.snapshot();
			const poolLines = Object.entries(config.pools).map(([poolName, pool]) => {
				const roles = Object.entries(config.roles)
					.filter(([, target]) => target === poolName)
					.map(([agent]) => agent);
				return `  - ${poolName} [${roles.join(", ") || "no roles"}]: ${describePoolShares(poolName, pool, standings, turns, statusPolicy)}`;
			});
			const last = recent.slice(-5).map((r) => `${r.agent}[${r.pool}] ${r.label} (${r.confidence?.toFixed(2) ?? "-"}) -> ${r.model} (${r.ms}ms)`);
			const lines = [
				`omp profile: ${activeOmpProfile} (${allowed ? "active" : `inactive; allowed: ${config.allowedOmpProfiles.join(", ")}`})`,
				`mode: ${config.mode} | judges: ${judgeLabels.join(", ") || "none"}`,
				...quotaLines,
				"pools (who takes the next spawn now, then the backups; spawns taken so far):",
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
