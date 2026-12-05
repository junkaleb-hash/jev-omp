import type { Judge, Question } from "../jev-context/jev.ts";
import type { LocalBriefExcerpt } from "./briefs.ts";
import type { CriteriaValue, MemberOrder, PoolConfig, QuestionConfig, RouterConfig, StaticEscalationConfig } from "./config.ts";
import type { TurnLedger } from "./ledger.ts";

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

/** Where a pool's questions led a spawn: the label path and the pool members that may take it. */
export interface RouteDecision {
	/** "routed", "direct" (the pool asks no question), or "fallback: <why Jev's answer was not used>". */
	reason: string;
	poolName: string;
	/** Labels followed from the pool's first question down, joined by "/"; "*" for a pool that asks no question. */
	label: string;
	/** Members that may take the spawn, in order of preference. */
	use: MemberOrder;
	/** Jev's margin at the pool's first question. */
	confidence?: number;
	/** One entry per question on the path; absent for a pool that asks no question. */
	steps?: RouteStep[];
	ms: number;
	cost?: number;
	judgeModel?: string;
}

/** The model chain a spawn runs on, and the note shown with it. */
export interface Assignment {
	models: string[];
	note: string;
}

/** A spawn sent straight to a stronger model by the marker in its task. */
export interface StaticRoute extends Assignment {
	reason: "static_escalation";
	poolName: "static_escalation";
	label: string;
	ms: 0;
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
): StaticRoute | undefined {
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

/** Build the Jev state payload and every question under `question` for one task item. */
export function buildJevRequest(
	question: QuestionConfig,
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
	collectQuestions(question, ROOT_QUESTION, questions);
	return { state, questions };
}

/** Model id of a selector or model reference, without its provider prefix or `:level` suffix. */
export function modelId(ref: string): string {
	return (ref.split("/").pop() ?? ref).replace(/:[a-z]+$/, "");
}

/**
 * Ask Jev every question of the pool in one call, then follow its answers from the first question down to the
 * members that may take the work. A failed or unsure answer follows that question's fallback label, so the spawn
 * always stays inside its pool. A pool that asks no question allows all its listed members without a Jev call.
 */
export async function routeTaskItem(
	judge: Judge,
	poolName: string,
	pool: PoolConfig,
	item: ParsedTaskItem,
	config: Pick<RouterConfig, "timeoutMs" | "minConfidence">,
	signal?: AbortSignal,
): Promise<RouteDecision> {
	if ("use" in pool) return { reason: "direct", poolName, label: "*", use: pool.use, ms: 0 };
	const { state, questions } = buildJevRequest(pool, item);
	const call = await judge.decide(state, questions, config.timeoutMs, signal);

	const steps: RouteStep[] = [];
	let reason = "routed";
	let question: QuestionConfig = pool;
	let id = ROOT_QUESTION;
	let use: MemberOrder;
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

	return {
		reason,
		poolName,
		label: steps.map((step) => step.label).join("/"),
		use,
		confidence: steps[0]!.confidence,
		steps,
		ms: call.ms,
		cost: call.cost,
		judgeModel: call.model,
	};
}

/** The members a spawn may go to now and the weight of each, with the members passed over on the way. */
export interface Candidates {
	members: string[];
	weights: number[];
	/** Members ahead of or beside these whose quota is at its floor. */
	held: string[];
	/** Members passed over because their pace was below the healthy threshold. */
	tight?: string[];
	/** Members moved behind the others because they wrote the code under review. */
	authors?: string[];
}

/**
 * Pick the member that takes a routed spawn from `candidates`, in proportion to their weights over the spawns that
 * reach the same pool and label.
 */
export function assignMember(
	decision: RouteDecision,
	pool: PoolConfig,
	candidates: Candidates,
	ledger: TurnLedger,
): Assignment & { member: string } {
	const { members, weights, held, tight = [], authors = [] } = candidates;
	const member = ledger.pick(`${decision.poolName}/${decision.label}`, members, weights);
	const models = pool.models[member]!;
	const shortModel = models[0]!.split("/").pop() ?? models[0]!;
	let path = "";
	if (decision.reason !== "direct") {
		const confTag =
			decision.reason === "routed" ? decision.steps!.map((step) => step.confidence!.toFixed(2)).join(", ") : "fallback";
		path = ` ${decision.label} (${confTag})`;
	}
	const total = weights.reduce((sum, weight) => sum + weight, 0);
	const shares =
		members.length > 1 && total > 0
			? ` [${members.map((name, i) => `${name} ${Math.round((weights[i]! / total) * 100)}%`).join(" ")}]`
			: "";
	const skippedAuthors = authors.filter((name) => name !== member);
	const passed = [
		...(held.length > 0 ? [`${held.join(", ")} held`] : []),
		...(tight.length > 0 ? [`${tight.join(", ")} tight`] : []),
		...(skippedAuthors.length > 0 ? [`${skippedAuthors.join(", ")} wrote the code`] : []),
	];
	const why = passed.length > 0 ? ` (${passed.join("; ")})` : "";
	return { member, models, note: `[jev:${decision.poolName}]${path} -> ${shortModel}${shares}${why}` };
}

/**
 * Split `order` into non-authors and excluded authors so review pools avoid every model that wrote the wave
 * unless no non-author has usable quota left.
 */
export function splitAuthors(
	order: MemberOrder,
	authors: readonly string[],
): { preferred: MemberOrder; excluded: MemberOrder; matched: string[] } {
	if (authors.length === 0) return { preferred: order, excluded: [], matched: [] };
	const authorSet = new Set(authors);
	const matched: string[] = [];
	const preferred: MemberOrder = [];
	for (const place of order) {
		const kept: string[] = [];
		for (const name of place) {
			if (authorSet.has(name)) matched.push(name);
			else kept.push(name);
		}
		if (kept.length > 0) preferred.push(kept);
	}
	if (matched.length === 0) return { preferred: order, excluded: [], matched: [] };
	return { preferred, excluded: [matched], matched };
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
