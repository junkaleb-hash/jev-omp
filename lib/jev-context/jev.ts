// Adapted from pi-heed's judge.ts, plus latency and billed-cost capture per call.

import { type ApiKey, withAuth } from "@oh-my-pi/pi-ai";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";

export interface ChoiceQuestion {
	type: "choice";
	instructions: string;
	criteria: Record<string, string>;
}

export interface NoulQuestion {
	type: "noul";
	instructions: string;
	/** Optional { true, false } descriptions of what a yes and a no mean. */
	criteria?: { true: string; false: string };
}

export type Question = ChoiceQuestion | NoulQuestion;

export interface ChoiceAnswer {
	type: "choice";
	choice: string;
	probabilities: Record<string, number>;
	confidence: number;
}

export interface NoulAnswer {
	type: "noul";
	noul: number;
}

export type Answer = ChoiceAnswer | NoulAnswer;

export interface JevCall {
	answers?: Record<string, Answer>;
	error?: string;
	ms: number;
	model?: string;
	inputTokens?: number;
	cost?: number;
}

interface Transport {
	url: string;
	model: string;
	/** Static bearer or the host's native-pool resolver; `withAuth` rotates a resolver on 401/403/usage-limit. */
	key: ApiKey;
	/** Catalog input price per token in USD; 0 for free models. */
	pricePerInputToken: number;
}

/** Non-2xx response; the host auth classifier reads `status` and the full body in `message` to decide on rotation. */
class JevHttpError extends ProviderHttpError {
	readonly body: string;
	constructor(status: number, body: string, headers: Headers) {
		super(`http ${status}: ${body}`, status, { headers });
		this.name = "JevHttpError";
		this.body = body;
	}
}

const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

/**
 * Validates an answer and clamps minor numeric overshoot into [0, 1]; anything non-finite or off-schema is
 * rejected, which fails the call open. (Ported from pi-heed v0.7, which borrowed it from thruwire/foreman, MIT.)
 */
export function normalizeAnswer(q: Question, a: any): Answer | undefined {
	if (!a || typeof a !== "object") return undefined;
	if (q.type === "noul") return finite(a.noul) ? { type: "noul", noul: clamp01(a.noul) } : undefined;
	if (typeof a.choice !== "string" || !(a.choice in q.criteria) || !finite(a.confidence) || !a.probabilities || typeof a.probabilities !== "object") return undefined;
	const probabilities: Record<string, number> = {};
	for (const [k, v] of Object.entries(a.probabilities)) {
		if (!finite(v)) return undefined;
		probabilities[k] = clamp01(v);
	}
	return { type: "choice", choice: a.choice, probabilities, confidence: clamp01(a.confidence) };
}

/** Transient statuses worth retrying (TypeSafe's SDK retries the same set). From pi-heed v0.7. */
const RETRYABLE = new Set([429, 500, 502, 503, 504]);
const MAX_RETRIES = 2;
/** Command Code's systemone endpoint rejects larger requests with 400 "at most 20 questions per call"; the chain keeps the strictest limit. */
const MAX_QUESTIONS_PER_CALL = 20;

function retryDelay(res: Response, attempt: number): number {
	const header = res.headers.get("retry-after");
	const seconds = header !== null && header !== "" ? Number(header) : Number.NaN;
	if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
	return 150 * 2 ** attempt;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) return reject(signal.reason);
		const t = setTimeout(resolve, ms);
		signal.addEventListener("abort", () => (clearTimeout(t), reject(signal.reason)), { once: true });
	});
}

/** Anything that answers Jev questions: the real client, or a fake in tests. */
export interface Judge {
	decide(state: unknown, questions: Record<string, Question>, timeoutMs?: number, signal?: AbortSignal): Promise<JevCall>;
	warm?(): void;
}

export class Jev implements Judge {
	readonly transport: Transport;
	constructor(transport: Transport) {
		this.transport = transport;
	}

	/**
	 * Opens DNS + TLS ahead of the first decision with an unauthenticated HEAD. pi-heed E13 measured this
	 * against a tiny real decision on TypeSafe's endpoint: same first-decision latency (305–382 vs 288–397 ms,
	 * cold 790–918 ms), because the cold cost is the connection, not the model. Free, never throws.
	 */
	warm(): void {
		fetch(new URL(this.transport.url).origin, { method: "HEAD", signal: AbortSignal.timeout(3000) }).then(
			(r) => r.body?.cancel(),
			() => {},
		);
	}

	/**
	 * Never throws: failures come back as `error` (callers fail open). Questions are sent in parallel batches of
	 * at most MAX_QUESTIONS_PER_CALL sharing one deadline; any failed batch fails the whole decision. 429 and
	 * transient 5xx are retried (up to twice, honouring Retry-After) inside the deadline.
	 */
	async decide(state: unknown, questions: Record<string, Question>, timeoutMs = 15000, signal?: AbortSignal): Promise<JevCall> {
		const started = performance.now();
		const deadline = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
		const entries = Object.entries(questions);
		const batches: Record<string, Question>[] = [];
		for (let i = 0; i < entries.length; i += MAX_QUESTIONS_PER_CALL) batches.push(Object.fromEntries(entries.slice(i, i + MAX_QUESTIONS_PER_CALL)));
		const calls = await Promise.all(batches.map((batch) => this.post(state, batch, deadline)));
		const ms = Math.round(performance.now() - started);
		const failed = calls.find((c) => c.error !== undefined);
		if (failed) return { error: failed.error, ms };
		const tokens = calls.map((c) => c.inputTokens);
		const costs = calls.map((c) => c.cost);
		return {
			answers: Object.assign({}, ...calls.map((c) => c.answers)),
			ms,
			model: calls[0]?.model,
			inputTokens: tokens.every((t) => t !== undefined) ? tokens.reduce((a, b) => a! + b!, 0) : undefined,
			cost: costs.every((c) => c !== undefined) ? costs.reduce((a, b) => a! + b!, 0) : undefined,
		};
	}

	private async post(state: unknown, questions: Record<string, Question>, deadline: AbortSignal): Promise<Omit<JevCall, "ms">> {
		const payload = JSON.stringify({ model: this.transport.model, state, questions });
		try {
			const res = await withAuth(this.transport.key, (key) => this.send(payload, key, deadline), { signal: deadline });
			const body = (await res.json()) as { model?: string; answers?: Record<string, unknown>; usage?: { input_tokens?: number; cost?: number } };
			const answers: Record<string, Answer> = {};
			for (const [key, q] of Object.entries(questions)) {
				const a = normalizeAnswer(q, body.answers?.[key]);
				if (!a) return { error: `malformed answer for ${key}` };
				answers[key] = a;
			}
			const inputTokens = body.usage?.input_tokens;
			// OpenRouter reports cost; TypeSafe-style endpoints report tokens only, so price comes from the transport's catalog rate.
			const cost = body.usage?.cost ?? (inputTokens !== undefined ? inputTokens * this.transport.pricePerInputToken : undefined);
			return { answers, model: body.model, inputTokens, cost };
		} catch (e) {
			if (e instanceof JevHttpError) return { error: `http ${e.status}: ${e.body.slice(0, 200)}` };
			return { error: String((e as Error)?.message ?? e) };
		}
	}

	/** One credential's attempt: POST with 429/5xx retried (Retry-After honoured) inside the deadline; non-2xx throws JevHttpError. */
	private async send(payload: string, key: string, deadline: AbortSignal): Promise<Response> {
		let res: Response;
		for (let attempt = 0; ; attempt++) {
			res = await fetch(this.transport.url, {
				method: "POST",
				headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-Title": "pi-jev-context" },
				body: payload,
				signal: deadline,
			});
			if (res.ok || !RETRYABLE.has(res.status) || attempt >= MAX_RETRIES) break;
			await res.body?.cancel().catch(() => {});
			await sleep(retryDelay(res, attempt), deadline);
		}
		if (!res.ok) throw new JevHttpError(res.status, await res.text(), res.headers);
		return res;
	}
}

/**
 * Tries judges in order and returns the first successful decision. Every attempt shares the caller's single
 * deadline, so a slow first judge cannot multiply the total wait; failures (HTTP, quota, malformed) fall through.
 */
export class ChainJudge implements Judge {
	readonly links: { label: string; judge: Judge }[];
	constructor(links: { label: string; judge: Judge }[]) {
		this.links = links;
	}

	warm(): void {
		this.links[0]?.judge.warm?.();
	}

	async decide(state: unknown, questions: Record<string, Question>, timeoutMs = 15000, signal?: AbortSignal): Promise<JevCall> {
		const started = performance.now();
		const failures: string[] = [];
		for (const { label, judge } of this.links) {
			const remaining = timeoutMs - (performance.now() - started);
			if (remaining <= 0 || signal?.aborted) break;
			const call = await judge.decide(state, questions, remaining, signal);
			if (!call.error) return { ...call, ms: Math.round(performance.now() - started) };
			failures.push(`${label}: ${call.error}`);
		}
		return { error: failures.length ? failures.join(" | ") : "no judge available", ms: Math.round(performance.now() - started) };
	}
}
