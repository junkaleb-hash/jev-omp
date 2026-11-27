import type { Answer, ChoiceAnswer, JevCall, Judge, Question } from "../jev.ts";
import type { Unit } from "../trim.ts";
import type { Message } from "../types.ts";

/** `files` files with `perLine` grep-style hits each: `dataN.txt:L:value L`. */
export function grepOutput(files: number, perLine: number): string {
	const lines: string[] = [];
	for (let f = 1; f <= files; f++) {
		for (let l = 1; l <= perLine; l++) lines.push(`data${f}.txt:${l}:value ${l}`);
	}
	return lines.join("\n");
}

/** `paragraphs` paragraphs of `size` lines, separated by a blank line. */
export function prose(paragraphs: number, size: number): string {
	const out: string[] = [];
	for (let p = 1; p <= paragraphs; p++) {
		for (let l = 1; l <= size; l++) out.push(`paragraph ${p} sentence ${l}`);
		if (p < paragraphs) out.push("");
	}
	return out.join("\n");
}

export function numbered(count: number, prefix = "row"): string {
	return Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}`).join("\n");
}

export function unit(id: string, text: string, from = 1, to = 1): Unit {
	return { id, from, to, text };
}

export function need(choice: string, p: number, confidence = 0.9): ChoiceAnswer {
	return {
		type: "choice",
		choice,
		confidence,
		probabilities: { every_line: 0, specific_parts: 0, outcome_only: 0, unclear: 0, [choice]: p },
	};
}

export function userMessage(text: string): Message {
	return { role: "user", content: [{ type: "text", text }] };
}

export class ScriptedJudge implements Judge {
	readonly requests: Array<{ state: unknown; questions: Record<string, Question> }> = [];
	readonly reply: (questions: Record<string, Question>) => JevCall;
	constructor(reply: (questions: Record<string, Question>) => JevCall) {
		this.reply = reply;
	}

	async decide(state: unknown, questions: Record<string, Question>): Promise<JevCall> {
		this.requests.push({ state, questions });
		return this.reply(questions);
	}
}

/** Answers every sieve question: the given `need` choice, user_asked, and a P(needed) per block id (default `fallback`). */
export function sieveReply(opts: {
	needChoice: string;
	needP?: number;
	userAsked?: number;
	probs: Record<string, number>;
	fallback: number;
}): (questions: Record<string, Question>) => JevCall {
	return (questions) => {
		const answers: Record<string, Answer> = {};
		for (const id of Object.keys(questions)) {
			if (id === "need") answers[id] = need(opts.needChoice, opts.needP ?? 0.9);
			else if (id === "user_asked") answers[id] = { type: "noul", noul: opts.userAsked ?? 0 };
			else answers[id] = { type: "noul", noul: opts.probs[id] ?? opts.fallback };
		}
		return { answers, ms: 5 };
	};
}
