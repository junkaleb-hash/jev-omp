import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { resolveApiKeyOnce } from "@oh-my-pi/pi-ai";
import { ChainJudge, Jev } from "../lib/jev-context/jev.ts";
import { loadJudgeChain } from "../lib/jev-context/chain.ts";
import { planSieve } from "../lib/jev-context/sieve.ts";
import { shouldConsider } from "../lib/jev-context/trim.ts";
import { textOf, estimateTokens } from "../lib/jev-context/extract.ts";
import type { Message } from "../lib/jev-context/types.ts";

type Mode = "off" | "shadow" | "on";
type Sample = { id: string; original: string; proposed: string; applied: boolean };
type AuditRecord = {
	kind: string;
	originalEstimatedTokens?: number;
	proposedEstimatedTokens?: number;
	estimatedUsd?: number;
	[key: string]: unknown;
};
const ROOT = join(homedir(), ".omp/agent");
const ENTRY = "omp-jev-context-sample";
const BUILD = /\b(?:test|tests|build|check|lint|pytest|vitest|jest|tsc|nextest)\b/;

export default function jevContext(pi: ExtensionAPI) {
	pi.setLabel("Jev tool-output observation");
	let defaultMode: Mode = "shadow";
	try {
		const config: unknown = JSON.parse(readFileSync(join(ROOT, "jev-context.json"), "utf8"));
		if (config && typeof config === "object" && "mode" in config && (config.mode === "off" || config.mode === "shadow" || config.mode === "on")) defaultMode = config.mode;
	} catch {}
	let mode = defaultMode;
	let judge: ChainJudge | undefined;
	let samples = new Map<string, Sample>();
	let records: AuditRecord[] = [];
	let generation = 0;
	let logPath = "";
	const pending = new Set<Promise<void>>();

	function audit(record: AuditRecord, path = logPath) {
		if (!path) throw new Error("Jev audit log unavailable");
		appendFileSync(path, JSON.stringify({ time: new Date().toISOString(), ...record }) + "\n", { mode: 0o600 });
		if (path === logPath) records.push(record);
	}

	pi.on("session_start", async (_event, ctx) => {
		const chain = loadJudgeChain(ctx.modelRegistry, ctx.sessionManager.getSessionId());
		const credentials = await Promise.all(chain.map(candidate => resolveApiKeyOnce(candidate.key).catch(() => undefined)));
		const links = chain
			.filter((_, index) => credentials[index])
			.map(candidate => ({ label: candidate.label, judge: new Jev({ url: candidate.url, model: candidate.model, key: candidate.key, pricePerInputToken: candidate.pricePerInputToken }) }));
		judge = links.length ? new ChainJudge(links) : undefined;
		generation++;
		mode = defaultMode;
		samples = new Map();
		records = [];
		const dir = join(ROOT, "logs/jev-context");
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		logPath = join(dir, `${Date.now()}-${randomUUID()}.jsonl`);
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === ENTRY) {
				const sample = entry.data as Sample;
				samples.set(sample.id, sample);
			}
		}
		audit({ kind: "start", mode, credential: !!judge, scope: "bash build/test/check/lint only", timeoutMs: 10000 });
	});
	pi.on("session_tree", (_event, ctx) => {
		generation++;
		samples = new Map();
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === ENTRY) {
				const sample = entry.data as Sample;
				samples.set(sample.id, sample);
			}
		}
	});
	pi.on("session_shutdown", async () => { await Promise.allSettled([...pending]); });

	pi.on("tool_result", async (event, ctx) => {
		if (mode === "off" || event.toolName !== "bash") return;
		const input = event.input as Record<string, unknown>;
		if (!BUILD.test(String(input.command ?? "")) || !event.content.every(part => part.type === "text")) return;
		const original = textOf(event.content);
		if (!shouldConsider("bash", input, original)) return;
		const path = logPath;
		const token = generation;
		const chosenMode = mode;
		const id = randomUUID();
		if (!judge || pending.size >= 2) {
			try { audit({ kind: "skip", id, reason: judge ? "busy" : "no-key" }, path); } catch {}
			return;
		}
		const context = ctx.sessionManager.getBranch()
			.filter(entry => entry.type === "message" && ["user", "assistant"].includes(entry.message?.role))
			.map(entry => entry.message as Message).slice(-8);
		const run = async () => {
			try {
				const started = performance.now();
				const plan = await planSieve(judge, context, {
					toolCallId: event.toolCallId, toolName: "bash", input, text: original, isError: event.isError,
				}, id, { timeoutMs: 10000 });
				const proposed = plan.trimmed?.text ?? original;
				const applied = chosenMode === "on" && mode === "on" && !!plan.trimmed && generation === token;
				const sample: Sample = { id, original, proposed, applied };
				if (generation === token && plan.trimmed) {
					pi.appendEntry(ENTRY, sample);
					samples.set(id, sample);
				}
				audit({ kind: "decision", id, mode: chosenMode, applied, toolCallId: event.toolCallId,
					original, proposed, originalLines: original.split("\n").length,
					originalEstimatedTokens: estimateTokens(original), proposedEstimatedTokens: estimateTokens(proposed),
					ms: Math.round(performance.now() - started), inputTokens: plan.call.inputTokens,
					estimatedUsd: plan.call.cost, model: plan.call.model, skip: plan.skip,
					error: plan.call.error, probabilities: plan.probs,
					candidateHiddenRanges: plan.hidden.map(block => [block.from, block.to]),
				}, path);
				if (generation !== token) return;
				if (applied) return { content: [{ type: "text" as const, text: proposed }] };
			} catch {
				try { audit({ kind: "error", id, reason: "evaluation-or-storage-failed", applied: false }, path); } catch {}
			}
		};
		const result = run();
		const job = result.then(() => {});
		pending.add(job);
		void job.finally(() => pending.delete(job)).catch(() => {});
		if (chosenMode === "on") return await result;
	});

	pi.registerTool({
		name: "context_recall",
		label: "Original tool output",
		description: "Retrieve original verbatim output hidden by Jev. Use the id in the shortened output header. Also retrieves shadow-mode samples. This is not long-term memory.",
		parameters: pi.zod.object({
			id: pi.zod.string(),
			offset: pi.zod.number().int().min(1).optional(),
			limit: pi.zod.number().int().min(1).max(2000).optional(),
		}),
		async execute(_callId, params) {
			const sample = samples.get(params.id);
			try { audit({ kind: "recall", id: params.id, found: !!sample }); } catch {}
			if (!sample) return { content: [{ type: "text", text: "Unknown output id on this session branch." }], isError: true };
			const lines = sample.original.split("\n");
			const offset = params.offset ?? 1;
			const end = Math.min(lines.length, offset - 1 + (params.limit ?? 200));
			return { content: [{ type: "text", text: `[Original ${params.id}] lines ${offset}-${end} of ${lines.length}\n${lines.slice(offset - 1, end).join("\n")}` }] };
		},
	});

	pi.registerCommand("jev-context", {
		description: "Jev output filtering: report | mode off/shadow/on | label ID good/bad [note]",
		async handler(args, ctx) {
			const [command = "report", ...rest] = args.trim().split(/\s+/);
			if (command === "mode") {
				if (!["off", "shadow", "on"].includes(rest[0])) return ctx.ui.notify("Use /jev-context mode off|shadow|on", "warning");
				mode = rest[0] as Mode;
				audit({ kind: "mode", mode });
				return ctx.ui.notify(`Jev: ${mode}; applies to this session only.`, "info");
			}
			if (command === "label") {
				const [id, label, ...note] = rest;
				if (!records.some(record => record.kind === "decision" && record.id === id) || !["good", "bad"].includes(label)) return ctx.ui.notify("Use /jev-context label ID good|bad [note]", "warning");
				audit({ kind: "label", id, label, note: note.join(" ") });
				return ctx.ui.notify("Evaluation label saved.", "info");
			}
			await Promise.allSettled([...pending]);
			const decisions = records.filter(record => record.kind === "decision");
			const proposed = decisions.filter(record => (record.proposedEstimatedTokens ?? 0) < (record.originalEstimatedTokens ?? 0));
			const saved = proposed.reduce((sum, record) => sum + (record.originalEstimatedTokens ?? 0) - (record.proposedEstimatedTokens ?? 0), 0);
			const cost = decisions.reduce((sum, record) => sum + (record.estimatedUsd ?? 0), 0);
			ctx.ui.notify(`Jev context: ${mode}; key ${judge ? "present" : "missing"}\nEvaluated ${decisions.length}; would shorten ${proposed.length}; applied ${decisions.filter(record => record.applied).length}\nPotential tokens saved (estimate): ${saved}; known cost estimate: $${cost.toFixed(6)}\nErrors: ${decisions.filter(record => record.error).length}; timeout usage may be unknown\nLog: ${logPath}`, "info");
		},
	});
}
