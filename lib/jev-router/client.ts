import { redactSecrets } from "./config.ts";
import { JudgeCooldowns, cooldownForAttempt } from "./judge-cooldown.ts";
import type { JudgeCooldownStore } from "./judge-cooldown.ts";
import { parseStandardRateLimitHeaders } from "./quota/headers.ts";
import type { DegradedCode, JudgeAttempt, JudgeEndpoint } from "./types.ts";

export interface ChoiceQuestion {
  type: "choice";
  instructions: string;
  criteria: Record<string, string>;
}
export interface NoulQuestion {
  type: "noul";
  instructions: string;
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
export interface JudgeCall {
  answers: Record<string, Answer>;
  questionErrors?: Record<string, { code: DegradedCode; message: string }>;
  error?: string;
  errorCode?: DegradedCode;
  ms: number;
  judgeUsed?: string;
  model?: string;
  attempts: JudgeAttempt[];
  cost?: number;
}
export interface JudgeClient {
  decide(state: unknown, questions: Record<string, Question>, timeoutMs?: number, signal?: AbortSignal): Promise<JudgeCall>;
}
export interface ClientOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
  onResponseHeaders?: (provider: string, headers: Headers, now: number) => void;
  cooldownStore?: JudgeCooldownStore;
  judgeCooldownPath?: string;
}

export const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
export const clamp01 = (value: number): number => Math.max(0, Math.min(1, value));
const clampTimeout = (value: number) => finite(value) ? Math.max(500, Math.min(30_000, Math.round(value))) : 8000;
const retryable = new Set([429, 500, 502, 503, 504]);

export function normalizeChoiceAnswer(raw: unknown, keys: readonly string[]): ChoiceAnswer | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as Partial<ChoiceAnswer>;
  if ((value.type !== undefined && value.type !== "choice") || typeof value.choice !== "string"
    || !keys.includes(value.choice) || !finite(value.confidence) || !value.probabilities
    || typeof value.probabilities !== "object" || Array.isArray(value.probabilities)) return undefined;
  const entries = Object.entries(value.probabilities);
  if (entries.some(([key, probability]) => !keys.includes(key) || !finite(probability))) return undefined;
  const probabilities = Object.fromEntries(entries.map(([key, probability]) => [key, clamp01(probability)]));
  const choice = value.choice;
  if (!(probabilities[choice] > 0) || Object.values(probabilities).some((p) => p > probabilities[choice])) return undefined;
  return { type: "choice", choice, confidence: clamp01(value.confidence), probabilities };
}

export function normalizeNoulAnswer(raw: unknown): NoulAnswer | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const { type, noul } = raw as Partial<NoulAnswer>;
  return (type === undefined || type === "noul") && finite(noul) ? { type: "noul", noul: clamp01(noul) } : undefined;
}

function withDeadline<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

type QuestionFailure = { code: DegradedCode; message: string };
type Batch = { answers: Record<string, Answer>; failures: Record<string, QuestionFailure>; status?: number; retryAfterAt?: number; cost?: number; model?: string };

export class SystemOneClient implements JudgeClient {
  readonly name: string;
  readonly #endpoint: JudgeEndpoint;
  readonly #options: ClientOptions;

  constructor(endpoint: JudgeEndpoint, options: ClientOptions = {}) {
    this.name = redactSecrets(endpoint.name, [endpoint.apiKey]);
    this.#endpoint = endpoint;
    this.#options = options;
  }

  decide(state: unknown, questions: Record<string, Question>, timeoutMs = this.#options.timeoutMs ?? 8000, signal?: AbortSignal): Promise<JudgeCall> {
    const budget = clampTimeout(timeoutMs);
    const timeout = AbortSignal.timeout(budget);
    return this.decideWithin(state, questions, signal ? AbortSignal.any([signal, timeout]) : timeout, performance.now() + budget);
  }

  async decideWithin(state: unknown, questions: Record<string, Question>, signal: AbortSignal, deadline: number): Promise<JudgeCall> {
    const started = performance.now();
    const entries = Object.entries(questions);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(0, Math.ceil(deadline - started)));
    const activeSignal = AbortSignal.any([signal, controller.signal]);
    const batches: Array<Promise<Batch>> = [];
    for (let index = 0; index < entries.length; index += 20) {
      batches.push(this.post(state, entries.slice(index, index + 20), activeSignal, deadline));
    }
    const results = await Promise.all(batches).finally(() => clearTimeout(timer));
    const answers = Object.assign(Object.create(null), ...results.map((result) => result.answers)) as Record<string, Answer>;
    const questionErrors = Object.assign(Object.create(null), ...results.map((result) => result.failures)) as Record<string, QuestionFailure>;
    const failure = Object.values(questionErrors)[0];
    const failedBatch = results.find((result) => Object.keys(result.failures).length);
    const ms = Math.round(performance.now() - started);
    const { name, label = name, model, apiKey } = this.#endpoint;
    const safe = (value: string) => redactSecrets(value, [apiKey]);
    return {
      answers, questionErrors, ms, judgeUsed: this.name, model: safe(results.find((result) => result.model)?.model ?? model),
      error: failure?.message,
      errorCode: failure && (Object.keys(answers).length ? "partial_answer" : failure.code),
      attempts: results.length ? [{
        name: this.name, label: safe(label), ok: !failure, ms,
        status: failedBatch?.status ?? results[0].status,
        error: failure?.message, errorCode: failure?.code, retryAfterAt: failedBatch?.retryAfterAt,
      }] : [],
      cost: results.length && results.every((result) => result.cost !== undefined)
        ? results.reduce((sum, result) => sum + (result.cost ?? 0), 0) : undefined,
    };
  }

  private async post(state: unknown, entries: Array<[string, Question]>, signal: AbortSignal, deadline: number): Promise<Batch> {
    const failed = (code: DegradedCode, message: string, status?: number): Batch => ({
      answers: {}, failures: Object.fromEntries(entries.map(([key]) => [key, { code, message }])), status,
    });
    const { apiKey, model, url, name } = this.#endpoint;
    if (!apiKey.trim()) return failed("missing_api_key", "Judge API key is missing.");
    const send = this.#options.fetchImpl ?? fetch;
    const retries = this.#options.maxRetries ?? 2;
    try {
      const payload = JSON.stringify({ model, state, questions: Object.fromEntries(entries) });
      for (let attempt = 0; ; attempt++) {
        if (signal.aborted) return failed("timeout", "Judge request timed out.");
        const response = await withDeadline(send(url, {
          method: "POST", redirect: "error", signal,
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" }, body: payload,
        }), signal);
        try {
          this.#options.onResponseHeaders?.(name, response.headers, Date.now());
        } catch {
          // Quota observers do not affect the judge response.
        }
        if (response.ok) {
          let body: { answers?: Record<string, unknown>; usage?: { cost?: number }; model?: string } | null;
          try {
            body = await withDeadline(response.json(), signal);
          } catch {
            if (signal.aborted) return failed("timeout", "Judge response timed out.", response.status);
            return failed("malformed_answer", "Judge response is not valid JSON.", response.status);
          }
          const answers: Record<string, Answer> = Object.create(null);
          const failures: Record<string, QuestionFailure> = Object.create(null);
          for (const [key, question] of entries) {
            const raw = body?.answers && Object.hasOwn(body.answers, key) ? body.answers[key] : undefined;
            const answer = question.type === "choice" ? normalizeChoiceAnswer(raw, Object.keys(question.criteria)) : normalizeNoulAnswer(raw);
            if (answer) answers[key] = answer;
            else failures[key] = { code: "malformed_answer", message: "Judge answer was missing or malformed." };
          }
          return {
            answers, failures, status: response.status,
            cost: finite(body?.usage?.cost) ? body.usage.cost : undefined,
            model: typeof body?.model === "string" && body.model.trim() ? body.model : undefined,
          };
        }
        void response.body?.cancel().catch(() => {});
        const httpFailure = {
          ...failed("http_error", `Judge returned HTTP ${response.status}.`, response.status),
          retryAfterAt: parseStandardRateLimitHeaders(response.headers, Date.now())?.retryAfterAt,
        };
        if (!retryable.has(response.status) || attempt >= retries) return httpFailure;
        const header = response.headers.get("retry-after")?.trim();
        const seconds = header ? Number(header) : NaN;
        const delay = finite(seconds) && seconds >= 0 ? seconds * 1000 : 150 * 2 ** attempt;
        if (delay >= deadline - performance.now()) return httpFailure;
        await wait(delay, signal);
      }
    } catch {
      return signal.aborted ? failed("timeout", "Judge request timed out.") : failed("network_error", "Judge request failed.");
    }
  }
}

export class ChainJudgeClient implements JudgeClient {
  readonly #links: readonly SystemOneClient[];
  readonly #options: ClientOptions;
  readonly #cooldowns: JudgeCooldownStore;

  constructor(endpoints: readonly JudgeEndpoint[], options: ClientOptions = {}) {
    this.#links = endpoints.map((endpoint) => new SystemOneClient(endpoint, options));
    this.#options = options;
    this.#cooldowns = options.cooldownStore ?? new JudgeCooldowns(options.judgeCooldownPath);
  }

  async decide(state: unknown, questions: Record<string, Question>, timeoutMs = this.#options.timeoutMs ?? 8000, signal?: AbortSignal): Promise<JudgeCall> {
    if (!Object.keys(questions).length) return { answers: {}, attempts: [], ms: 0 };
    const started = performance.now();
    const budget = clampTimeout(timeoutMs);
    const deadline = started + budget;
    const attempts: JudgeAttempt[] = [];
    let best: JudgeCall | undefined;
    const totalSignal = AbortSignal.timeout(budget);
    const cooldowns = this.#cooldowns.read();
    const now = Date.now();
    const coolingUntil = ({ name }: SystemOneClient) => Object.hasOwn(cooldowns, name) && cooldowns[name].until > now ? cooldowns[name].until : 0;
    const links = [...this.#links].sort((a, b) => coolingUntil(a) - coolingUntil(b));
    for (const [index, link] of links.entries()) {
      const remaining = deadline - performance.now();
      if (remaining <= 0 || signal?.aborted) break;
      const linksLeft = links.length - index;
      const fairCap = budget <= 3500 ? Math.floor(remaining * 0.65) : Math.max(2500, Math.floor(budget * 0.65));
      const share = links.length > 2
        ? Math.floor(remaining * (linksLeft === 2 ? 0.65 : Math.max(0.4, 1 / linksLeft + 0.15)))
        : Math.min(fairCap, remaining - Math.min(250, remaining / linksLeft));
      const cap = linksLeft > 1 ? share : remaining;
      const signals = [totalSignal, AbortSignal.timeout(Math.max(1, Math.floor(cap)))];
      if (signal) signals.push(signal);
      const call = await link.decideWithin(state, questions, AbortSignal.any(signals), Math.min(deadline, performance.now() + cap));
      attempts.push(...call.attempts);
      if (!call.errorCode) {
        if (Object.hasOwn(cooldowns, link.name)) this.#cooldowns.clear(link.name);
        return { ...call, attempts, ms: Math.round(performance.now() - started) };
      }
      const cooldown = signal?.aborted ? undefined : cooldownForAttempt(call.attempts[0], Date.now());
      if (cooldown) this.#cooldowns.set(link.name, cooldown);
      const count = Object.keys(call.answers).length;
      const bestCount = Object.keys(best?.answers ?? {}).length;
      if (!best || count > bestCount || (count === bestCount && Object.hasOwn(call.answers, "kind") && !Object.hasOwn(best.answers, "kind"))) best = call;
    }
    const code = this.#links.length ? "timeout" : "no_judge_configured";
    return {
      ...(best ?? { answers: {}, errorCode: code, error: this.#links.length ? "Judge request timed out." : "No judge is configured." }),
      attempts, ms: Math.round(performance.now() - started),
    };
  }
}
