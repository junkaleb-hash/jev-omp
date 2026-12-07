import { DEFAULT_CATALOG, mergeCatalog, normalizeSeat } from "./catalog.ts";
import { DEFAULT_CLASSIFICATION_POLICY, buildClassificationQuestions, evaluateChoiceAnswer, pickEffortFromOutcome } from "./classifier.ts";
import { ChainJudgeClient } from "./client.ts";
import type { ClientOptions, JudgeCall, JudgeClient } from "./client.ts";
import { publicJudgeUrl, redactSecrets, resolveJudgeConfig } from "./config.ts";
import type { JudgeConfigOptions, ResolvedJudgeConfig } from "./config.ts";
import { MemoryLedger } from "./ledger.ts";
import type { TurnLedger } from "./ledger.ts";
import { DEFAULT_QUOTA_POLICY, QuotaStore, copyQuotaSnapshot, createDefaultQuotaAdapters, isQuotaSnapshot } from "./quota/index.ts";
import type { DefaultQuotaAdapterOptions, QuotaPolicy, QuotaSourceAdapter, QuotaStoreOptions, RateLimitHeaderAdapter } from "./quota/index.ts";
import { DEFAULT_RANKING_POLICY, filterCandidates, rankCandidates } from "./ranker.ts";
import type { RankOptions } from "./ranker.ts";
import type {
  Catalog, ClassificationPolicy, DecisionDetails, DecisionState, NormalizedSeat, RankingPolicy, RouteClassification,
  RouteDecision, RouteRequest, RouteRule, RouterHealth, SeatSpec, ShadowChoice,
} from "./types.ts";

export interface JevRouterOptions extends JudgeConfigOptions, ClientOptions {
  catalog?: Partial<Catalog>;
  classificationPolicy?: Partial<ClassificationPolicy>;
  rankingPolicy?: Partial<RankingPolicy>;
  quotaPolicy?: Partial<QuotaPolicy>;
  quotaStore?: QuotaStore;
  quotaStoreOptions?: Omit<QuotaStoreOptions, "adapters">;
  quotaAdapters?: readonly QuotaSourceAdapter[];
  defaultQuotaOptions?: DefaultQuotaAdapterOptions;
  headerQuotaAdapter?: RateLimitHeaderAdapter;
  ledger?: TurnLedger;
  judgeClient?: JudgeClient;
}

function validateSeat(value: SeatSpec): void {
  if (!value || typeof value.agent !== "string" || !value.agent.trim() || typeof value.model !== "string" || !value.model.trim()) {
    throw new Error("Each seat needs an agent and a model.");
  }
  for (const field of ["key", "vendor", "quotaPool", "label", "short", "channel"] as const) {
    if (value[field] !== undefined && (typeof value[field] !== "string" || !value[field].trim())) {
      throw new Error("Optional seat labels and identifiers must be non-empty strings.");
    }
  }
  if (value.mode !== undefined && value.mode !== "native" && value.mode !== "headless") throw new Error("Unsupported seat mode.");
  if (value.billingModel !== undefined && !["subscription", "payg", "free"].includes(value.billingModel)) throw new Error("Unsupported seat billing model.");
  if (value.efforts !== undefined && (!Array.isArray(value.efforts) || value.efforts.some((effort) => typeof effort !== "string" || !effort.trim()))) {
    throw new Error("Seat efforts must be an array of non-empty strings.");
  }
}

export class JevRouter {
  readonly quotaStore: QuotaStore;
  readonly ledger: TurnLedger;
  readonly catalog: Catalog;
  readonly classificationPolicy: ClassificationPolicy;
  readonly rankingPolicy: RankingPolicy;
  readonly quotaPolicy: QuotaPolicy;
  readonly #config: ResolvedJudgeConfig;
  readonly #judgeClient: JudgeClient;
  private readonly customJudge: boolean;

  constructor(options: JevRouterOptions = {}) {
    this.#config = resolveJudgeConfig(options);
    this.catalog = mergeCatalog(DEFAULT_CATALOG, options.catalog);
    this.classificationPolicy = { ...DEFAULT_CLASSIFICATION_POLICY, ...options.classificationPolicy };
    this.rankingPolicy = { ...DEFAULT_RANKING_POLICY, ...options.rankingPolicy };
    this.quotaPolicy = { ...DEFAULT_QUOTA_POLICY, ...options.quotaPolicy, providerReserve: { ...DEFAULT_QUOTA_POLICY.providerReserve, ...options.quotaPolicy?.providerReserve } };
    const adapters = options.quotaAdapters ?? createDefaultQuotaAdapters({ env: options.env, ...options.defaultQuotaOptions });
    this.quotaStore = options.quotaStore ?? new QuotaStore({ maxAgeMs: this.quotaPolicy.maxAgeMs, ...options.quotaStoreOptions, adapters });
    if (options.headerQuotaAdapter && !this.quotaStore.listAdapters().some((adapter) => adapter.id === options.headerQuotaAdapter?.id)) {
      this.quotaStore.register(options.headerQuotaAdapter);
    }
    this.customJudge = !!options.judgeClient;
    this.#judgeClient = options.judgeClient ?? new ChainJudgeClient(this.#config.activeJudges, {
      ...options, onResponseHeaders: (provider, headers, now) => {
        const parsed = options.headerQuotaAdapter?.record(provider, headers, now);
        if (parsed && options.headerQuotaAdapter) this.quotaStore.ingest(provider, parsed, options.headerQuotaAdapter.id);
        options.onResponseHeaders?.(provider, headers, now);
      },
    });
    this.ledger = options.ledger ?? new MemoryLedger();
  }

  refreshQuota(providers?: readonly string[]) {
    return this.quotaStore.refresh(providers, { force: true });
  }

  getQuota(providers?: readonly string[]) {
    return this.quotaStore.getQuota(providers);
  }

  health(): RouterHealth {
    const secrets = this.#config.activeJudges.map((judge) => judge.apiKey);
    return {
      status: this.customJudge || this.#config.activeJudges.length ? "ready" : "degraded",
      activeJudges: this.#config.activeJudges.map(({ name, label, url, model }) => ({
        name, label: label ?? name, url: redactSecrets(publicJudgeUrl(url), secrets), model: redactSecrets(model, secrets),
      })),
      unconfiguredJudges: this.#config.unconfiguredJudges,
      configPathUsed: this.#config.configPathUsed && redactSecrets(this.#config.configPathUsed, secrets),
      configError: this.#config.configError,
      quotaAdapters: this.quotaStore.listAdapters().map(({ id, providers, standard }) => ({ id, providers, standard })),
    };
  }

  async route(request: RouteRequest): Promise<RouteDecision> {
    if (typeof request.brief !== "string") throw new Error("The task brief must be a string.");
    if (!Array.isArray(request.seats) || !request.seats.length) throw new Error("At least one seat is required.");
    const seats = request.seats.map((seat): NormalizedSeat => {
      validateSeat(seat);
      return normalizeSeat(seat, this.catalog);
    });
    if (new Set(seats.map((seat) => seat.key)).size !== seats.length) throw new Error("Seat keys must be unique.");
    if (request.effort && !seats.some((seat) => seat.efforts.includes(request.effort!))) throw new Error("Requested effort is not allowed by any seat.");
    const jevMode = request.jevMode ?? "on";
    if (!["off", "shadow", "on"].includes(jevMode)) throw new Error("Unsupported Jev mode.");
    const base = { ...request, seats, catalog: this.catalog, quotaPolicy: this.quotaPolicy };
    const early = filterCandidates({ ...base, waveAuthors: undefined, quotaSnapshots: undefined });
    const providers = [...new Set(early.eligible.map(({ seat }) => seat.quotaPool))];
    const useLive = jevMode !== "off" && request.liveQuota !== false && early.eligible.length > 1;
    const provided = request.quotaSnapshots && Object.fromEntries(Object.entries(request.quotaSnapshots)
      .filter(([, snapshot]) => isQuotaSnapshot(snapshot)).map(([pool, snapshot]) => [pool, copyQuotaSnapshot(snapshot)]));
    const snapshots = provided ?? (useLive
      ? await this.quotaStore.refresh(providers)
      : request.liveQuota === false ? undefined : this.quotaStore.getQuota(providers));
    const rank: RankOptions = { ...base, quotaSnapshots: snapshots, now: request.now ?? Date.now() };
    const quota: DecisionDetails["quota"] = {
      source: request.quotaSnapshots ? "provided" : request.liveQuota === false ? "disabled" : "store",
      byPool: snapshots ?? {},
    };
    const eligible = filterCandidates(rank);
    if (request.effort && !eligible.eligible.some((candidate) => candidate.seat.efforts.includes(request.effort!))) {
      throw new Error("Requested effort is not allowed by any eligible seat.");
    }
    const first = eligible.eligible[0].seat;
    const needKind = eligible.eligible.length > 1;
    const needDifficulty = !request.effort && eligible.eligible.some((candidate) => candidate.seat.efforts.length > 1);
    const baseClassification: RouteClassification = { judgeUsed: null, judgeModel: null, latencyMs: 0, attempts: [] };
    const staticChoice = (source: "static" | "shadow" | "single"): RouteDecision => {
      const filterRule = [...eligible.steps].reverse().find((step) => step.status === "applied")?.name as RouteRule | undefined;
      const rule: RouteRule = source === "single" ? (seats.length > 1 && filterRule ? filterRule : "single") : "static";
      return {
        jevMode, source, degraded: false, degradedReasons: [], rule,
        seat: first, effort: request.effort ?? pickEffortFromOutcome(first.efforts, undefined, this.catalog),
        allowedEfforts: first.efforts, kind: null, kindDistribution: null, difficulty: null,
        classification: baseClassification, quota, steps: eligible.steps, candidates: eligible.candidates, shadowChoice: null,
        summary: `Selected ${first.key} (${source}).`,
      };
    };
    if (jevMode === "off") return staticChoice("static");
    if (!needKind && !needDifficulty) {
      if (jevMode === "shadow") {
        const { jevMode: _mode, shadowChoice: _shadow, ...live } = staticChoice("single");
        return { ...staticChoice("shadow"), shadowChoice: live };
      }
      return staticChoice("single");
    }

    const questions = buildClassificationQuestions({ needKind, needDifficulty, catalog: this.catalog });
    const call = await this.classify(request, questions);
    const outcome = (name: string) => {
      const answer = Object.hasOwn(call.answers, name) ? call.answers[name] : undefined;
      const failure = call.questionErrors?.[name];
      return evaluateChoiceAnswer(answer, Object.keys(questions[name]?.criteria ?? {}), this.classificationPolicy, {
        asked: Object.hasOwn(questions, name), required: Object.hasOwn(questions, name), questionName: name,
        callError: failure?.message ?? (answer ? undefined : call.error),
        callErrorCode: failure?.code ?? (answer ? undefined : call.errorCode),
      });
    };
    const kind = outcome("kind");
    const difficulty = outcome("difficulty");
    const primary = kind.degradedReason ?? difficulty.degradedReason;
    const anySucceeded = (kind.asked && !kind.degradedReason) || (difficulty.asked && !difficulty.degradedReason);
    const state: DecisionState = primary ? {
      source: kind.degradedReason || !anySucceeded ? "fallback" : "jev-degraded",
      degraded: true,
      degradedReasons: kind.degradedReason && difficulty.degradedReason ? [kind.degradedReason, difficulty.degradedReason] : [primary],
    } : { source: "jev", degraded: false, degradedReasons: [] };
    const probabilities = kind.acceptedChoice ? kind.probabilities : null;
    const result = rankCandidates({
      ...rank, degraded: state.degraded, kind: kind.acceptedChoice, probabilities, policy: this.rankingPolicy,
      ledger: this.ledger, persist: jevMode === "on" && request.persist !== false,
    });
    const effort = request.effort ?? pickEffortFromOutcome(result.picked.efforts, difficulty, this.catalog);
    const choice: ShadowChoice = {
      ...state, seat: result.picked, effort, allowedEfforts: result.picked.efforts, rule: result.rule,
      kind: kind.acceptedChoice, kindDistribution: probabilities, difficulty: difficulty.acceptedChoice,
      classification: { kind, difficulty, judgeUsed: call.judgeUsed ?? null, judgeModel: call.model ?? null,
        latencyMs: call.ms, attempts: call.attempts, cost: call.cost },
      quota, candidates: result.candidates, steps: result.steps,
      summary: `Selected ${result.picked.key} (${state.source}${primary ? `: ${primary.code}` : ""}).`,
    };
    return jevMode === "shadow"
      ? { ...staticChoice("shadow"), shadowChoice: choice }
      : { ...choice, jevMode, shadowChoice: null };
  }

  private async classify(request: RouteRequest, questions: ReturnType<typeof buildClassificationQuestions>): Promise<JudgeCall> {
    if (!this.customJudge && !this.#config.activeJudges.length) {
      const missingKey = this.#config.unconfiguredJudges.some((judge) => judge.reason === "Missing API key.");
      return {
        answers: {}, attempts: [], ms: 0,
        errorCode: missingKey ? "missing_api_key" : "no_judge_configured",
        error: missingKey ? "Judge API key is missing." : "No judge is configured.",
      };
    }
    try {
      return await this.#judgeClient.decide(request.brief, questions, request.timeoutMs, request.signal);
    } catch {
      return { answers: {}, attempts: [], ms: 0, errorCode: "network_error", error: "Judge request failed." };
    }
  }
}

export function createJevRouter(options?: JevRouterOptions): JevRouter {
  return new JevRouter(options);
}

export function routeTask(request: RouteRequest, options?: JevRouterOptions): Promise<RouteDecision> {
  return createJevRouter(options).route(request);
}
