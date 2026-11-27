import type { Answer, JevCall, Judge, Question } from "../../jev-context/jev.ts";

export function choice(label: string, confidence: number): Answer {
	return { type: "choice", choice: label, confidence, probabilities: { [label]: confidence } };
}

export interface JudgeCallRecord {
	state: unknown;
	questions: Record<string, Question>;
	timeoutMs?: number;
}

/** Judge that returns a fixed reply and records every request it receives. */
export class FakeJudge implements Judge {
	readonly calls: JudgeCallRecord[] = [];
	readonly reply: JevCall;
	constructor(reply: JevCall) {
		this.reply = reply;
	}

	async decide(state: unknown, questions: Record<string, Question>, timeoutMs?: number): Promise<JevCall> {
		this.calls.push({ state, questions, timeoutMs });
		return this.reply;
	}
}

/** Judge that answers with the given choices (question id -> [label, confidence]). */
export function judgeAnswering(picks: Record<string, [string, number]>): FakeJudge {
	const answers: Record<string, Answer> = {};
	for (const [id, [label, confidence]] of Object.entries(picks)) answers[id] = choice(label, confidence);
	return new FakeJudge({ answers, ms: 7, model: "fake-jev", cost: 0.001 });
}

export function judgeFailing(error: string): FakeJudge {
	return new FakeJudge({ error, ms: 3 });
}
