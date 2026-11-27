#!/usr/bin/env bun
/**
 * Blinded Jev audit over local OMP session JSONL files.
 * Compares complex-task completion rates and average cost across models (default: gemini-4-neon vs claude-opus-5-5).
 *
 * Usage:
 *   bun ~/.omp/agent/lib/jev-subagent-router/audit-history.ts [--since YYYY-MM-DD] [--models a,b] [--limit N] [--concurrency N]
 */
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
interface AuditRecord {
	modelKey: string;
	path: string;
	isSub: boolean;
	agent: string;
	date: string;
	editsOrWrites: number;
	toolCalls: number;
	totalCost: number;
	lastStop: string;
	state: Record<string, unknown>;
	dedupKey: string;
}

interface JudgeConfig {
	url: string;
	model: string;
	apiKey: string;
}

function parseArgs(argv: string[]) {
	let since = "";
	let models = ["gemini-4-neon", "claude-opus-5-5"];
	let limit = 0;
	let concurrency = 24;
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--since" && argv[i + 1]) since = argv[++i]!;
		else if (a === "--models" && argv[i + 1]) models = argv[++i]!.split(",").map((s) => s.trim()).filter(Boolean);
		else if (a === "--limit" && argv[i + 1]) limit = Math.max(0, Number(argv[++i]) || 0);
		else if (a === "--concurrency" && argv[i + 1]) concurrency = Math.min(32, Math.max(1, Number(argv[++i]) || 24));
		else if (a === "--help" || a === "-h") {
			console.log("Usage: bun audit-history.ts [--since YYYY-MM-DD] [--models gemini-4-neon,claude-opus-5-5] [--limit N] [--concurrency 24]");
			process.exit(0);
		}
	}
	return { since, models, limit, concurrency };
}

function extractKeyFromRecord(data: unknown): string | undefined {
	if (typeof data !== "object" || data === null) return undefined;
	const rec = data as Record<string, unknown>;
	for (const field of ["key", "apiKey", "access", "token"]) {
		const val = rec[field];
		if (typeof val === "string" && val.trim() !== "") return val.trim();
	}
	return undefined;
}

function resolveStandaloneJudge(): JudgeConfig {
	const envKey = process.env.TYPESAFE_API_KEY?.trim();
	if (envKey) {
		return { url: "https://api.typesafe.ai/v1/systemone", model: "jev-1.14.0", apiKey: envKey };
	}
	const agentDir = join(homedir(), ".omp/agent");
	const candidates = [
		{ provider: "typesafe", url: "https://api.typesafe.ai/v1/systemone", model: "jev-1.14.0" },
		{ provider: "commandcode", url: "https://api.commandcode.ai/v1/systemone", model: "typesafe/jev-1.14.0" },
	];
	// Read OMP's local SQLite credential store in read-only mode.
	try {
		const db = new Database(join(agentDir, "agent.db"), { readonly: true });
		try {
			const stmt = db.query("SELECT data FROM auth_credentials WHERE provider = ? AND disabled_cause IS NULL ORDER BY id DESC LIMIT 1");
			for (const c of candidates) {
				const row = stmt.get(c.provider) as { data?: string } | null;
				if (!row?.data) continue;
				try {
					const key = extractKeyFromRecord(JSON.parse(row.data));
					if (key) return { url: c.url, model: c.model, apiKey: key };
				} catch {}
			}
		} finally {
			db.close();
		}
	} catch {}
	throw new Error("No active TypeSafe/CommandCode credential found in env or ~/.omp/agent/agent.db. Set TYPESAFE_API_KEY.");
}

function walkJsonl(dir: string, out: string[] = []): string[] {
	try {
		for (const name of readdirSync(dir)) {
			const p = join(dir, name);
			let st;
			try {
				st = statSync(p);
			} catch {
				continue;
			}
			if (st.isDirectory()) walkJsonl(p, out);
			else if (name.endsWith(".jsonl") && st.size > 200) out.push(p);
		}
	} catch {}
	return out;
}

function extractText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const item of content) {
		if (typeof item === "object" && item !== null && "type" in item && "text" in item && item.type === "text" && typeof item.text === "string") {
			parts.push(item.text);
		}
	}
	return parts.join("\n");
}

function headTail(text: string, head = 1500, tail = 1500): string {
	if (!text || text.length <= head + tail + 40) return text;
	return `${text.slice(0, head)}\n\n[... middle ${text.length - head - tail} chars omitted ...]\n\n${text.slice(-tail)}`;
}

function scrubModels(text: string, models: string[]): string {
	let out = text;
	for (const m of models) {
		const escaped = m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		out = out.replace(new RegExp(`${escaped}[^\\s]*`, "gi"), "[MODEL]");
	}
	return out;
}

function parseSession(path: string, targetModels: string[], since: string): AuditRecord | null {
	if (path.includes("jev-router-e2e")) return null;
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch {
		return null;
	}
	const matched = targetModels.filter((m) => raw.includes(m));
	if (matched.length !== 1) return null;

	const lines = raw.split("\n").filter(Boolean);
	const actualModels = new Set<string>();
	let isSub = false;
	let agent = "main";
	let firstTs = "";
	let editsOrWrites = 0;
	let toolCalls = 0;
	let totalCost = 0;
	let lastStop = "unknown";
	let lastErrorMsg = "";
	const realHumanMsgs: string[] = [];
	const ircMsgs: string[] = [];
	const stopDeliveries: string[] = [];
	const yieldDeliveries: string[] = [];
	let lastAnyAssistant = "";

	for (const line of lines) {
		let obj: Record<string, unknown>;
		try {
			obj = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (!firstTs && typeof obj.timestamp === "string") firstTs = obj.timestamp;
		if (obj.type === "session_init" && typeof obj.agent === "string") {
			isSub = true;
			agent = obj.agent;
		}
		if (obj.type !== "message" || typeof obj.message !== "object" || obj.message === null) continue;
		const m = obj.message as Record<string, unknown>;
		if (m.role === "user") {
			const t = extractText(m.content).trim();
			if (!t || m.attribution === "system") continue;
			if (/^<(?:system-reminder|system-notice|async-result|task-result|todo-reminder|ttsr)/i.test(t)) continue;
			if (t.startsWith("[Notice]") || t.startsWith("Background job ")) continue;
			if (t.includes("<irc ") || t.startsWith("[Wait interrupted by message]")) ircMsgs.push(t.slice(0, 300));
			else realHumanMsgs.push(t);
		} else if (m.role === "assistant") {
			if (typeof m.model === "string") actualModels.add(m.model);
			if (typeof m.stopReason === "string") lastStop = m.stopReason;
			if (m.errorMessage) lastErrorMsg = String(m.errorMessage).slice(0, 300);
			const usage = m.usage as { cost?: { total?: number } } | undefined;
			if (usage?.cost?.total) totalCost += Number(usage.cost.total) || 0;
			const t = extractText(m.content).trim();
			if (t) lastAnyAssistant = t;
			if (m.stopReason === "stop" && t) stopDeliveries.push(t);
			if (Array.isArray(m.content)) {
				for (const p of m.content) {
					if (typeof p !== "object" || p === null) continue;
					const part = p as { type?: string; name?: string; arguments?: unknown };
					if (part.type === "toolCall") {
						toolCalls++;
						const tn = String(part.name ?? "").toLowerCase();
						if (tn === "edit" || tn === "write") editsOrWrites++;
						if (tn === "yield" && part.arguments) {
							try {
								const ys = typeof part.arguments === "string" ? part.arguments : JSON.stringify(part.arguments);
								if (ys.trim()) yieldDeliveries.push(ys.trim());
							} catch {}
						}
					}
				}
			}
		}
	}

	const modelKey = targetModels.find((tm) => [...actualModels].some((am) => am.includes(tm)));
	if (!modelKey) return null;
	if ([...actualModels].filter((am) => targetModels.some((tm) => am.includes(tm))).length > 1) return null;
	if (agent === "test-a" || agent === "test-b" || agent === "test-c") return null;

	const date = firstTs ? firstTs.slice(0, 10) : "unknown";
	if (since && date !== "unknown" && date < since) return null;
	if (realHumanMsgs.length === 0 || (!stopDeliveries.length && !yieldDeliveries.length && !lastAnyAssistant)) return null;

	const allDeliveries = [...yieldDeliveries.map((y) => `[YIELD]\n${y}`), ...stopDeliveries];
	const longest = allDeliveries.reduce((b, c) => (c.length > b.length ? c : b), "");
	const lastDel = stopDeliveries[stopDeliveries.length - 1] ?? yieldDeliveries[yieldDeliveries.length - 1] ?? lastAnyAssistant;
	const initialReq = realHumanMsgs[0]!;
	const humanFollowUps = realHumanMsgs.slice(1).slice(-4).map((u, i) => `[Human #${i + 2}]: ${u.slice(0, 350)}`);

	const state: Record<string, unknown> = {
		sessionKind: isSub ? "subagent_task" : "main_conversation",
		editsOrWritesMade: editsOrWrites,
		totalToolCalls: toolCalls,
		lastStopReason: lastStop,
		...(lastErrorMsg ? { lastErrorMessage: lastErrorMsg } : {}),
		initialAssignment: scrubModels(headTail(initialReq, 1100, 500), targetModels),
		finalDeliveryFullHeadAndTail: scrubModels(headTail(lastDel, 1500, 1500), targetModels),
		...(longest && longest !== lastDel && longest.length > 300
			? { primarySubstantiveDeliveryHeadAndTail: scrubModels(headTail(longest, 1200, 1000), targetModels) }
			: {}),
		...(humanFollowUps.length ? { humanFollowUps: humanFollowUps.map((f) => scrubModels(f, targetModels)) } : {}),
		...(ircMsgs.length ? { parentCoordinationNotes: ircMsgs.slice(-2).map((n) => scrubModels(n, targetModels)) } : {}),
	};

	const dedupKey = `${modelKey}|${agent}|${initialReq.slice(0, 200)}|${lastDel.slice(0, 200)}`;
	return { modelKey, path, isSub, agent, date, editsOrWrites, toolCalls, totalCost, lastStop, state, dedupKey };
}

const QUESTIONS = {
	complexity: {
		type: "score",
		instructions: "Rate the inherent engineering complexity of the requested task based on initialAssignment (ignore whether it succeeded).",
		criteria: [
			"0 - Trivial: simple Q&A, single-file lookup, comment lint, typo/formatting fix, or tiny stub.",
			"1 - Routine: localized single-module change, straightforward bug fix, or narrow single-purpose review/check.",
			"2 - Complex: multi-file or cross-module feature/refactor, nontrivial debugging, performance optimization, multi-step UI/3D/game work, or deep architecture review.",
			"3 - Hardest: high-stakes cross-cutting architecture or migration, gnarly concurrency/state-machine problem, subtle algorithm, end-to-end multi-system build, or deep root-cause forensics.",
		],
	},
	domain: {
		type: "choice",
		instructions: "Classify the primary technical domain of the task.",
		criteria: {
			backend_systems: "Backend APIs, CLI/tooling, runtime/harness/extension code, databases, build/infra, protocols, or systems logic.",
			frontend_ui_design: "Web/desktop/mobile frontend engineering, React/CSS/UI components, visual aesthetics, design systems, or animations.",
			game_3d: "3D graphics, shaders, Godot/Unity/Three.js/Blender, game design, game assets, or physics/rendering.",
			bug_debug: "Primary task is reproducing, diagnosing root cause, and fixing a bug, crash, or failing test.",
			perf_opt: "Primary task is profiling, benchmarking, performance optimization, or metric hillclimbing.",
			review_research: "Primary task is code/PR review, architecture/spec analysis, codebase investigation, or research synthesis without implementing code.",
			other: "General chat, documentation translation, process/config chore, or unclear.",
		},
	},
	outcome: {
		type: "choice",
		instructions: {
			question: "Did the AGENT successfully complete ITS OWN assigned job?",
			rules: [
				"Read both head and tail of finalDeliveryFullHeadAndTail; middle ellipsis is intentional summarization, not truncation.",
				"A code reviewer/auditor reporting FAIL, CHANGES_REQUESTED, or CONCERNS about target code SUCCEEDED -> completed.",
				"A subagent whose assignment explicitly tells it to skip builds/tests/lint mid-flight SUCCEEDED if it wrote the requested files -> completed.",
				"If primarySubstantiveDelivery completed the job and a tiny later ping only asked a meta question (model ID, write-set release) -> completed.",
				"Choose incomplete_or_blocked or failed_or_wrong only when the agent admits unfinished requirements, failed required checks, hit budget/timeout/abort, or ended with unresolved human rejection.",
			],
		},
		criteria: {
			completed: "Assigned work finished cleanly with deliverables or verified findings.",
			incomplete_or_blocked: "Agent explicitly reported unfinished items, unrun/failing required checks, budget/abort stop, blocker, or unresolved human pushback.",
			failed_or_wrong: "Crashed/errored with no deliverable, produced clearly wrong output, or refused unnecessarily.",
		},
	},
	infra_or_external_block: {
		type: "noul",
		instructions: "Was an incomplete/failed outcome caused primarily by external infrastructure (API/network/auth outage, unreachable host, or immediate user cancel) rather than model capability or budget exhaustion?",
	},
};

async function callJev(cfg: JudgeConfig, state: Record<string, unknown>) {
	const res = await fetch(cfg.url, {
		method: "POST",
		headers: { Authorization: `Bearer ${cfg.apiKey}`, "Content-Type": "application/json" },
		body: JSON.stringify({ model: cfg.model, state, questions: QUESTIONS }),
		signal: AbortSignal.timeout(20000),
	});
	if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 160)}`);
	const body = (await res.json()) as { answers?: Record<string, unknown> };
	return body.answers;
}

async function main() {
	const { since, models, limit, concurrency } = parseArgs(process.argv.slice(2));
	const judgeCfg = resolveStandaloneJudge();
	const roots = [join(homedir(), ".omp/agent/sessions"), join(homedir(), ".omp/agent/archive/sessions")];
	const files = roots.flatMap((r) => walkJsonl(r));

	const seen = new Set<string>();
	let records: AuditRecord[] = [];
	for (const p of files) {
		const rec = parseSession(p, models, since);
		if (!rec || seen.has(rec.dedupKey)) continue;
		seen.add(rec.dedupKey);
		records.push(rec);
	}
	if (limit > 0) records = records.slice(0, limit);
	console.log(`Scanned ${files.length} files -> ${records.length} unique candidate sessions for [${models.join(", ")}]${since ? ` since ${since}` : ""}`);

	type Judged = AuditRecord & { ans: Record<string, any> };
	const judged: Judged[] = [];
	let cursor = 0;
	let errors = 0;

	async function worker() {
		while (true) {
			const idx = cursor++;
			if (idx >= records.length) return;
			const rec = records[idx]!;
			try {
				const ans = await callJev(judgeCfg, rec.state);
				if (ans) judged.push({ ...rec, ans });
			} catch {
				errors++;
			}
		}
	}
	await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, records.length)) }, () => worker()));
	console.log(`Judged ${judged.length}/${records.length} (errors: ${errors})`);

	const complex = judged.filter((r) => (r.ans.complexity?.score ?? 0) >= 2.0);
	const summarize = (subset: Judged[]) => {
		const infra = subset.filter((r) => r.ans.outcome?.choice !== "completed" && (r.ans.infra_or_external_block?.noul ?? 0) >= 0.7);
		const valid = subset.filter((r) => !(r.ans.outcome?.choice !== "completed" && (r.ans.infra_or_external_block?.noul ?? 0) >= 0.7));
		const n = valid.length;
		if (!n) return { n: 0, infra: infra.length };
		const comp = valid.filter((r) => r.ans.outcome?.choice === "completed").length;
		const cost = valid.reduce((a, b) => a + b.totalCost, 0) / n;
		return {
			n,
			infra: infra.length,
			completed: `${comp} (${((comp / n) * 100).toFixed(1)}%)`,
			avgCost: `$${cost.toFixed(2)}`,
		};
	};

	const summary: Record<string, unknown> = {};
	for (const m of models) {
		summary[`Complex ALL | ${m}`] = summarize(complex.filter((r) => r.modelKey === m));
		summary[`Complex Subagent Code | ${m}`] = summarize(complex.filter((r) => r.modelKey === m && r.isSub && r.editsOrWrites > 0));
		summary[`Complex ReadOnly/Review | ${m}`] = summarize(complex.filter((r) => r.modelKey === m && r.isSub && r.editsOrWrites === 0));
	}
	console.table(summary);
}

main().catch((err) => {
	console.error(err instanceof Error ? err.message : String(err));
	process.exit(1);
});
