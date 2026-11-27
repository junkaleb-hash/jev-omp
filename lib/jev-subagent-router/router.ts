import type { Judge, Question } from "../jev-context/jev.ts";
import type { LocalBriefExcerpt } from "./briefs.ts";
import type { CriteriaValue, PoolConfig, QuestionConfig, RouterConfig, StaticEscalationConfig } from "./config.ts";
import type { UsageLedger } from "./ledger.ts";

export interface ParsedTaskItem {
	index: number;
	batched: boolean;
	agent?: string;
	name?: string;
	explicitModel: boolean;
	task: string;
	solutionSpace?: string;
	context?: string;
	linkedBriefs?: LocalBriefExcerpt[];
}

/** One question on the path a route followed. */
export interface RouteStep {
	/** "label" for the pool's first question, plus one ".<label>" for each narrower question below it. */
	question: string;
	/** Jev's pick, its margin over the runner-up, and its probabilities; absent when the answer was unusable. */
	choice?: string;
	confidence?: number;
	probabilities?: Record<string, number>;
	/** Label the route followed: Jev's pick, or the question's fallback. */
	label: string;
}

export interface RouteDecision {
	/** "routed", "static_escalation", or "fallback: <why Jev's answer was not used>". */
	reason: string;
	poolName: string;
	/** Labels followed from the pool's first question down, joined by "/". */
	label: string;
	models: string[];
	note: string;
	/** Jev's margin at the pool's first question. */
	confidence?: number;
	/** One entry per question on the path; absent for a static escalation. */
	steps?: RouteStep[];
	ms: number;
	cost?: number;
	judgeModel?: string;
}

export interface PendingSpawn {
	name: string;
	agent: string;
	models: string[];
	note: string;
	createdAt: number;
}

const MAX_STATE_CHARS = 12000;
const PENDING_TTL_MS = 120_000;
const MAX_PENDING = 64;

function truncate(text: string | undefined, maxChars: number): string | undefined {
	if (!text) return undefined;
	const trimmed = text.trim();
	if (!trimmed) return undefined;
	return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars)}\n...[truncated]`;
}

function taskTextOf(raw: Record<string, unknown>): string {
	if (typeof raw.task === "string") return raw.task;
	if (Array.isArray(raw.steps)) {
		return raw.steps.filter((s): s is string => typeof s === "string").join("\n");
	}
	return "";
}

/** Extract individual spawn items from either batch (`{ context, tasks[] }`) or flat `task` tool inputs. */
export function extractTaskItems(input: unknown): ParsedTaskItem[] {
	if (typeof input !== "object" || input === null || Array.isArray(input)) return [];
	const root = input as Record<string, unknown>;
	if (Array.isArray(root.tasks)) {
		const context = typeof root.context === "string" ? root.context : undefined;
		const items: ParsedTaskItem[] = [];
		for (let i = 0; i < root.tasks.length; i++) {
			const rawEntry = root.tasks[i];
			if (typeof rawEntry !== "object" || rawEntry === null || Array.isArray(rawEntry)) continue;
			const entry = rawEntry as Record<string, unknown>;
			items.push({
				index: i,
				batched: true,
				agent: typeof entry.agent === "string" && entry.agent.trim() ? entry.agent.trim() : undefined,
				name: typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : undefined,
				explicitModel: typeof entry.model === "string" && entry.model.trim() !== "",
				task: taskTextOf(entry),
				solutionSpace: typeof entry.solutionSpace === "string" ? entry.solutionSpace : undefined,
				context,
			});
		}
		return items;
	}

	const task = taskTextOf(root);
	if (!task) return [];
	return [
		{
			index: 0,
			batched: false,
			agent: typeof root.agent === "string" && root.agent.trim() ? root.agent.trim() : undefined,
			name: typeof root.name === "string" && root.name.trim() ? root.name.trim() : undefined,
			explicitModel: typeof root.model === "string" && root.model.trim() !== "",
			task,
			solutionSpace: typeof root.solutionSpace === "string" ? root.solutionSpace : undefined,
		},
	];
}

/** Deterministically escalate an agent when its task carries the configured marker (zero Jev calls). */
export function matchStaticEscalation(
	item: ParsedTaskItem,
	rule: StaticEscalationConfig | undefined,
): RouteDecision | undefined {
	if (!rule || rule.models.length === 0) return undefined;
	const needle = rule.marker.toLowerCase();
	if (!needle) return undefined;
	const haystack = `${item.task}\n${item.solutionSpace ?? ""}`.toLowerCase();
	if (!haystack.includes(needle)) return undefined;
	const shortModel = rule.models[0]!.split("/").pop() ?? rule.models[0]!;
	return {
		reason: "static_escalation",
		poolName: "static_escalation",
		label: rule.marker,
		models: rule.models,
		note: `[escalate] ${item.agent ?? "task"} -> ${shortModel}`,
		ms: 0,
	};
}

/** Id of a pool's first question; each narrower question appends ".<label that leads to it>". */
const ROOT_QUESTION = "label";

/** Add a question and every narrower question under its labels, so one Jev call answers the whole path. */
function collectQuestions(question: QuestionConfig, id: string, out: Record<string, Question>): void {
	const criteria: Record<string, CriteriaValue> = {};
	for (const [label, config] of Object.entries(question.labels)) {
		criteria[label] = config.criteria;
		if ("then" in config) collectQuestions(config.then, `${id}.${label}`, out);
	}
	// TypeSafe's System One wire API natively accepts structured JSON objects in `instructions` and `criteria`.
	out[id] = {
		type: "choice",
		instructions: question.instructions as unknown as string,
		criteria: criteria as unknown as Record<string, string>,
	};
}

/** Build the Jev state payload and every question of the pool for one task item. */
export function buildJevRequest(
	pool: PoolConfig,
	item: ParsedTaskItem,
): { state: Record<string, unknown>; questions: Record<string, Question> } {
	const state: Record<string, unknown> = {
		requestedAgent: item.agent ?? "task",
		assignment: truncate(item.task, Math.floor(MAX_STATE_CHARS * 0.65)) ?? "",
	};
	const sol = truncate(item.solutionSpace, 1200);
	if (sol) state.solutionSpace = sol;
	const ctx = truncate(item.context, Math.floor(MAX_STATE_CHARS * 0.25));
	if (ctx) state.sharedContext = ctx;
	if (item.linkedBriefs?.length) {
		state.linkedBriefs = item.linkedBriefs;
	}

	const questions: Record<string, Question> = {};
	collectQuestions(pool, ROOT_QUESTION, questions);
	return { state, questions };
}

/** Model id of a selector or model reference, without its provider prefix or `:level` suffix. */
export function modelId(ref: string): string {
	return (ref.split("/").pop() ?? ref).replace(/:[a-z]+$/, "");
}

/** Member whose turn it is at a shared label: each round a member takes `weights[i]` turns, spread evenly through the round. */
function memberAtTurn(members: readonly string[], weights: readonly number[], turn: number): string {
	const total = weights.reduce((sum, weight) => sum + weight, 0);
	const credit = weights.map(() => 0);
	let pick = 0;
	for (let step = turn % total; step >= 0; step--) {
		pick = 0;
		for (let i = 0; i < credit.length; i++) {
			credit[i] = credit[i]! + weights[i]!;
			if (credit[i]! > credit[pick]!) pick = i;
		}
		credit[pick] = credit[pick]! - total;
	}
	return members[pick]!;
}

/**
 * Ask Jev every question of the pool in one call, then follow its answers from the first question down to
 * the pool members that take the work. A failed or unsure answer follows that question's fallback label, so
 * the spawn always stays inside its pool. Members sharing the final label take turns, and one that runs
 * `spawnerModel` (the model id of the session making the spawn) takes fewer of them.
 */
export async function routeTaskItem(
	judge: Judge,
	poolName: string,
	pool: PoolConfig,
	item: ParsedTaskItem,
	config: Pick<RouterConfig, "timeoutMs" | "minConfidence" | "nonSpawnerShare">,
	ledger: UsageLedger,
	spawnerModel: string | undefined,
	signal?: AbortSignal,
): Promise<RouteDecision> {
	const { state, questions } = buildJevRequest(pool, item);
	const call = await judge.decide(state, questions, config.timeoutMs, signal);

	const steps: RouteStep[] = [];
	let reason = "routed";
	let question: QuestionConfig = pool;
	let id = ROOT_QUESTION;
	let use: string[];
	for (;;) {
		const answer = call.answers?.[id];
		const choice = answer?.type === "choice" && question.labels[answer.choice] ? answer : undefined;
		const floor = question.minConfidence ?? config.minConfidence;
		let label = question.fallback;
		if (!choice) {
			if (reason === "routed") reason = `fallback: ${call.error ?? "no usable answer"}`;
		} else if (choice.confidence < floor) {
			if (reason === "routed") {
				reason = `fallback: low confidence in ${choice.choice} (${choice.confidence.toFixed(2)} < ${floor})`;
			}
		} else {
			label = choice.choice;
		}
		steps.push({
			question: id,
			choice: choice?.choice,
			confidence: choice?.confidence,
			probabilities: choice?.probabilities,
			label,
		});
		const next = question.labels[label]!;
		if ("use" in next) {
			use = next.use;
			break;
		}
		question = next.then;
		id = `${id}.${label}`;
	}

	const label = steps.map((step) => step.label).join("/");
	let member = use[0]!;
	if (use.length > 1) {
		const weights = use.map((name) => (modelId(pool.models[name]![0]!) === spawnerModel ? 1 : config.nonSpawnerShare));
		member = memberAtTurn(use, weights, ledger.next(`${poolName}/${label}`));
	}
	const models = pool.models[member]!;
	const shortModel = models[0]!.split("/").pop() ?? models[0]!;
	const confTag = reason === "routed" ? steps.map((step) => step.confidence!.toFixed(2)).join(", ") : "fallback";

	return {
		reason,
		poolName,
		label,
		models,
		note: `[jev:${poolName}] ${label} (${confTag}) -> ${shortModel}`,
		confidence: steps[0]!.confidence,
		steps,
		ms: call.ms,
		cost: call.cost,
		judgeModel: call.model,
	};
}

/** Immutably attach generated names onto unnamed task items so `before_subagent_spawn` can correlate via `spawnKey`. */
export function applyInjectedNames(
	input: unknown,
	batched: boolean,
	injectedNames: Map<number, string>,
): Record<string, unknown> | undefined {
	if (typeof input !== "object" || input === null || Array.isArray(input) || injectedNames.size === 0) return undefined;
	const root = input as Record<string, unknown>;
	if (batched && Array.isArray(root.tasks)) {
		const nextTasks = root.tasks.map((entry, index) => {
			const injected = injectedNames.get(index);
			if (!injected || typeof entry !== "object" || entry === null || Array.isArray(entry)) return entry;
			return { ...(entry as Record<string, unknown>), name: injected };
		});
		return { ...root, tasks: nextTasks };
	}
	const injected = injectedNames.get(0);
	if (!injected) return undefined;
	return { ...root, name: injected };
}

/** Add a pending route while pruning expired or excess entries. */
export function enqueuePendingRoute(queue: PendingSpawn[], entry: PendingSpawn, now = Date.now()): void {
	prunePending(queue, now);
	queue.push(entry);
	while (queue.length > MAX_PENDING) queue.shift();
}

function prunePending(queue: PendingSpawn[], now: number): void {
	for (let i = queue.length - 1; i >= 0; i--) {
		if (now - queue[i]!.createdAt > PENDING_TTL_MS) queue.splice(i, 1);
	}
}

/** Match and consume a pending route for a `before_subagent_spawn` event using `spawnKey` and `agent`. */
export function claimPendingRoute(
	queue: PendingSpawn[],
	spawnKey: string | undefined,
	agent: string,
	now = Date.now(),
): PendingSpawn | undefined {
	prunePending(queue, now);
	if (!spawnKey || queue.length === 0) return undefined;

	const keyLower = spawnKey.toLowerCase();
	let idx = queue.findIndex((item) => item.agent === agent && item.name.toLowerCase() === keyLower);
	if (idx >= 0) return queue.splice(idx, 1)[0];

	const leaf = spawnKey.split(".").pop() ?? spawnKey;
	const leafLower = leaf.toLowerCase();
	const stripped = leafLower.replace(/-\d+$/, "");
	idx = queue.findIndex((item) => {
		if (item.agent !== agent) return false;
		const nameLower = item.name.toLowerCase();
		return nameLower === leafLower || nameLower === stripped;
	});
	if (idx >= 0) return queue.splice(idx, 1)[0];

	return undefined;
}
