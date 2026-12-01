import type { MemberOrder, PoolConfig, QuestionConfig } from "./config.ts";
import type { LabelTurns } from "./ledger.ts";
import { openPlace, type Standing } from "./quota-balance.ts";
import { parseSelector, placeWeights } from "./quota-sources.ts";
import type { QuotaEntry } from "./quota-store.ts";

function span(ms: number): string {
	const minutes = Math.max(0, Math.round(ms / 60_000));
	const days = Math.floor(minutes / 1440);
	const hours = Math.floor((minutes % 1440) / 60);
	if (days > 0) return `${days}d${hours}h`;
	return hours > 0 ? `${hours}h${minutes % 60}m` : `${minutes}m`;
}

/** Whole percent, with one decimal below 10% so a floor near the refill does not read as 0%. */
function percent(fraction: number): string {
	const value = fraction * 100;
	return value > 0 && value < 10 ? `${value.toFixed(1)}%` : `${Math.round(value)}%`;
}

/** Status lines per subscription: each window's share left, refill and floor, then the pace that weights its models. */
export function describeQuota(
	selectors: readonly string[],
	entries: Record<string, QuotaEntry>,
	standings: Map<string, Standing | undefined>,
	reserve: number,
	now: number,
): string[] {
	const lines = [
		`quota: a member at or under a floor passes its spawns to the next place | members sharing a place split by pace = share left of the longest window / share of it still to run | floor = ${percent(reserve)} of a window, shrinking to 0 at its refill`,
	];
	// Models counted by the same windows of one provider share a line.
	const groups = new Map<string, string[]>();
	for (const selector of selectors) {
		const provider = parseSelector(selector)?.provider ?? selector;
		const key = `${provider}|${standings.get(selector)?.windows.map((window) => window.id).join(",") ?? ""}`;
		groups.set(key, [...(groups.get(key) ?? []), selector]);
	}
	for (const members of groups.values()) {
		const provider = parseSelector(members[0]!)?.provider ?? members[0]!;
		const names = members.map((selector) => parseSelector(selector)?.model ?? selector).join(", ");
		const standing = standings.get(members[0]!);
		const entry = entries[provider];
		if (!standing) {
			lines.push(`  - ${provider} (${names}): no usable reading (${entry?.error ?? "not read yet, or older than 15 minutes"})`);
			continue;
		}
		const windows = standing.windows.map((window) => {
			const refill = window.resetsAt === undefined ? "full window ahead" : `refill in ${span(window.resetsAt - now)}`;
			return `${window.id} ${percent(window.remaining)} left, ${refill}, floor ${percent(window.floor)}${window.held ? " (held)" : ""}`;
		});
		const read = entry?.snapshot ? ` | read ${span(now - entry.snapshot.fetchedAt)} ago` : "";
		const held = standing.held ? " | held back" : "";
		lines.push(`  - ${provider} (${names}): ${windows.join(" | ")} | pace ${standing.pace.toFixed(2)}${held}${read}`);
	}
	return lines;
}

/** Every label path of a pool that ends in members, with their order; "*" for a pool that asks no question. */
function labelUses(pool: PoolConfig): Array<[string, MemberOrder]> {
	if ("use" in pool) return [["*", pool.use]];
	const out: Array<[string, MemberOrder]> = [];
	const walk = (question: QuestionConfig, prefix: string) => {
		for (const [label, config] of Object.entries(question.labels)) {
			const path = prefix ? `${prefix}/${label}` : label;
			if ("use" in config) out.push([path, config.use]);
			else walk(config.then, path);
		}
	};
	walk(pool, "");
	return out;
}

/**
 * Per label of a pool: who takes the next spawn right now and at what share, the members held at a floor, the places
 * behind them, and how many spawns each member has taken there so far.
 */
export function describePoolShares(
	poolName: string,
	pool: PoolConfig,
	standings: Map<string, Standing | undefined>,
	turns: Record<string, LabelTurns>,
): string {
	const selectorOf = (member: string) => pool.models[member]![0]!;
	return labelUses(pool)
		.map(([label, order]) => {
			const { members, held } = openPlace(order, (member) => standings.get(selectorOf(member)));
			const weights = placeWeights(members.map(selectorOf), standings);
			const total = weights.reduce((sum, weight) => sum + weight, 0);
			const picks = turns[`${poolName}/${label}`]?.picks ?? {};
			const now = members.map((member, i) => {
				const share = members.length > 1 ? ` ${total > 0 ? percent(weights[i]! / total) : percent(1 / members.length)}` : "";
				return `${member}${share}${picks[member] ? ` (${picks[member]} taken)` : ""}`;
			});
			const allHeld = held.length === order.flat().length;
			const at = order.findIndex((place) => place.some((member) => members.includes(member)));
			const backups = allHeld ? [] : order.slice(at + 1).map((place) => place.join("/"));
			const heldNote = held.length > 0 ? ` [${held.join(", ")} held]` : "";
			return `${label}: ${now.join(" ")}${heldNote}${backups.length > 0 ? ` then ${backups.join(" then ")}` : ""}`;
		})
		.join(" · ");
}
