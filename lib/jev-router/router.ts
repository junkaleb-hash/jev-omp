import { DEFAULT_CATALOG, mergeCatalog, normalizeSeat, validateSeat } from "./catalog.ts";
import { DEFAULT_CLASSIFICATION_POLICY, buildClassificationQuestions, evaluateChoiceAnswer, pickEffortFromOutcome } from "./classifier.ts";
import { ChainJudgeClient } from "./client.ts";
import type { ClientOptions, JudgeCall, JudgeClient } from "./client.ts";
import { publicJudgeUrl, redactSecrets, resolveJudgeConfig } from "./config.ts";
import type { JudgeConfigOptions, ResolvedJudgeConfig } from "./config.ts";
import { fixedTierAudit } from "./copy-zh.ts";
import { MemoryLedger } from "./ledger.ts";
import type { TurnLedger } from "./ledger.ts";
import { DEFAULT_QUOTA_POLICY, QuotaStore, copyQuotaSnapshot, createDefaultQuotaAdapters, isQuotaSnapshot } from "./quota/index.ts";
import type { DefaultQuotaAdapterOptions, QuotaPolicy, QuotaSourceAdapter, QuotaStoreOptions, RateLimitHeaderAdapter } from "./quota/index.ts";
import { DEFAULT_RANKING_POLICY, filterCandidates, rankCandidates } from "./ranker.ts";
import type { RankOptions } from "./ranker.ts";
import {
  applySeatFallbacks, applyTierSeatFallbacks, fallbackQuotaPools, parseSeatFallbacks, withSeatFallbackTrace,
} from "./seat-fallback.ts";
import { parseTierPolicy } from "./tier-policy.ts";
import { finishTierSelection, selectTier, tierUniverse } from "./tier-select.ts";
import type { TierAssessment } from "./tier-select.ts";
import type {
  Catalog, ClassificationPolicy, DecisionDetails, DecisionState, JevMode, NormalizedSeat, RankingPolicy, ResolvedTierPolicy,
  RouteDecision, RouteRequest, RouteRule, RouterHealth, SeatFallbackMap, SeatSpec, ShadowChoice,
} from "./types.ts";

export interface JevRouterOptions extends JudgeConfigOptions, ClientOptions {
  catalog?: Partial<Catalog>;
  classificationPolicy?: Partial<ClassificationPolicy>;
  rankingPolicy?: Partial<RankingPolicy>;
  quotaPolicy?: Partial<QuotaPolicy>;
  quotaStore?: QuotaStore;
  seatFallbacks?: SeatFallbackMap;
  seatFallbackThreshold?: number;
  quotaStoreOptions?: Omit<QuotaStoreOptions, "adapters">;
  quotaAdapters?: readonly QuotaSourceAdapter[];
  defaultQuotaOptions?: DefaultQuotaAdapterOptions;
  headerQuotaAdapter?: RateLimitHeaderAdapter;
  ledger?: TurnLedger;
  judgeClient?: JudgeClient;
}

type FallbackConfig = ReturnType<typeof parseSeatFallbacks>;

function routeMode(request: RouteRequest): JevMode {
  const mode = request.jevMode ?? "on";
  if (!["off", "shadow", "on"].includes(mode)) throw new Error("Unsupported Jev mode.");
  return mode;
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
  private readonly seatFallbackConfig: FallbackConfig;

  constructor(options: JevRouterOptions = {}) {
    this.seatFallbackConfig = parseSeatFallbacks(options.seatFallbacks, options.seatFallbackThreshold);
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
    const config = this.fallbackConfig(request);
    const policy = request.tierPolicy === undefined ? undefined : parseTierPolicy(request.tierPolicy, this.catalog);
    if (policy && request.role !== undefined && policy.tierRoles.has(request.role)) return this.routeTier(request, policy, config);
    const decision = await this.routeClassic(request, config);
    if (!policy) return decision;
    const { seat, effort, seatFallbacks, shadowChoice } = decision;
    return {
      ...decision, ...fixedTierAudit(seat, effort, seatFallbacks),
      shadowChoice: shadowChoice && {
        ...shadowChoice, ...fixedTierAudit(shadowChoice.seat, shadowChoice.effort, shadowChoice.seatFallbacks),
      },
    };
  }

  private fallbackConfig(request: RouteRequest): FallbackConfig {
    const { seatFallbacks, seatFallbackThreshold } = request;
    const defaults = this.seatFallbackConfig;
    if (seatFallbacks === undefined && seatFallbackThreshold === undefined) return defaults;
    const parsed = parseSeatFallbacks(seatFallbacks, seatFallbackThreshold === undefined ? defaults.threshold : seatFallbackThreshold);
    return seatFallbacks === undefined ? { ...parsed, chains: defaults.chains } : parsed;
  }

  private async routeTier(request: RouteRequest, policy: ResolvedTierPolicy, config: FallbackConfig): Promise<RouteDecision> {
    const seats = tierUniverse(policy);
    const jevMode = routeMode(request);
    const fallbackPools = jevMode === "off" ? [] : fallbackQuotaPools(seats, config);
    const { effort } = request;
    if (effort !== undefined && !fallbackPools.length && !seats.some((seat) => seat.efforts.includes(effort))) {
      throw new Error("Requested effort is not allowed by any seat.");
    }
    const quota = await this.routeQuota(request, [...seats.map(({ quotaPool }) => quotaPool), ...fallbackPools], jevMode !== "off");
    const now = request.now ?? Date.now();
    const choose = (assessment: TierAssessment, fallback?: ReturnType<typeof applyTierSeatFallbacks>) => {
      const activePolicy = fallback?.policy ?? policy;
      const activeSeats = tierUniverse(activePolicy);
      if (effort !== undefined && !activeSeats.some((seat) => seat.efforts.includes(effort))) {
        throw new Error("Requested effort is not allowed by any seat.");
      }
      const selection = selectTier({
        policy: activePolicy, request: fallback ? { ...request, waveAuthors: fallback.waveAuthors } : request,
        quota, now, assessment, catalog: this.catalog, quotaPolicy: this.quotaPolicy, authorSeats: fallback?.authorSeats,
      });
      const picked = selection.rule === "quota" ? this.ledger.pick(
        `${request.ledgerKey ?? "tier"}:${selection.tierUsed}`, selection.finalists.map(({ seat }) => seat.key),
        selection.finalists.map(({ quota }) => quota.pace), { persist: jevMode === "on" && request.persist !== false },
      ) : undefined;
      const choice = finishTierSelection(selection, picked, fallback?.applications);
      return fallback ? withSeatFallbackTrace(choice, activeSeats, fallback.applications) : choice;
    };
    const staticChoice = jevMode === "on" ? null : choose({
      source: jevMode === "shadow" ? "shadow" : "static", degraded: false, degradedReasons: [],
      kind: null, kindDistribution: null, difficulty: null,
      classification: { judgeUsed: null, judgeModel: null, latencyMs: 0, attempts: [] },
    });
    if (staticChoice && jevMode === "off") return { ...staticChoice, jevMode, shadowChoice: null };
    const fallback = fallbackPools.length ? applyTierSeatFallbacks(policy, {
      config, catalog: this.catalog, quotaPolicy: this.quotaPolicy, quota, now, request,
    }) : undefined;
    const questions = buildClassificationQuestions({ needKind: true, needDifficulty: true, catalog: this.catalog });
    const live = choose(await this.assess(request, questions), fallback);
    return staticChoice ? { ...staticChoice, jevMode, shadowChoice: live } : { ...live, jevMode, shadowChoice: null };
  }

  private async routeClassic(request: RouteRequest, config: FallbackConfig): Promise<RouteDecision> {
    if (!Array.isArray(request.seats) || !request.seats.length) throw new Error("At least one seat is required.");
    const seats = request.seats.map((seat): NormalizedSeat => {
      validateSeat(seat);
      return normalizeSeat(seat, this.catalog);
    });
    if (new Set(seats.map((seat) => seat.key)).size !== seats.length) throw new Error("Seat keys must be unique.");
    const jevMode = routeMode(request);
    const fallbackPools = jevMode === "off" ? [] : fallbackQuotaPools(seats, config);
    if (request.effort && !fallbackPools.length && !seats.some((seat) => seat.efforts.includes(request.effort!))) {
      throw new Error("Requested effort is not allowed by any seat.");
    }
    const base = { ...request, seats, catalog: this.catalog, quotaPolicy: this.quotaPolicy };
    const early = filterCandidates({ ...base, waveAuthors: undefined, quotaSnapshots: undefined });
    const pools = [...early.eligible.map(({ seat }) => seat.quotaPool), ...fallbackPools];
    const quota = await this.routeQuota(request, pools, jevMode !== "off" && (early.eligible.length > 1 || fallbackPools.length > 0));
    const now = request.now ?? Date.now();
    const rank: RankOptions = { ...base, quotaSnapshots: quota.byPool, now };
    const eligibleFor = (options: RankOptions) => {
      if (request.effort && !options.seats.some((seat) => seat.efforts.includes(request.effort!))) {
        throw new Error("Requested effort is not allowed by any seat.");
      }
      const eligible = filterCandidates(options);
      if (request.effort && !eligible.eligible.some(({ seat }) => seat.efforts.includes(request.effort!))) {
        throw new Error("Requested effort is not allowed by any eligible seat.");
      }
      return eligible;
    };
    const fixedChoice = (eligible: ReturnType<typeof filterCandidates>, source: "static" | "shadow" | "single"): ShadowChoice => {
      const seat = eligible.eligible[0].seat;
      const filterRule = [...eligible.steps].reverse().find((step) => step.status === "applied")?.name as RouteRule | undefined;
      const rule = source === "single" ? (seats.length > 1 && filterRule ? filterRule : "single") : "static";
      return {
        source, degraded: false, degradedReasons: [], rule, seat,
        effort: request.effort ?? pickEffortFromOutcome(seat.efforts, undefined, this.catalog),
        allowedEfforts: seat.efforts, kind: null, kindDistribution: null, difficulty: null,
        classification: { judgeUsed: null, judgeModel: null, latencyMs: 0, attempts: [] },
        quota, steps: eligible.steps, candidates: eligible.candidates,
        summary: `Selected ${seat.key} (${source}).`,
      };
    };
    const staticChoice = jevMode === "on" ? null : fixedChoice(eligibleFor(rank), jevMode === "off" ? "static" : "shadow");
    if (staticChoice && jevMode === "off") return { ...staticChoice, jevMode, shadowChoice: null };

    const fallback = fallbackPools.length ? applySeatFallbacks(seats, {
      config, catalog: this.catalog, quotaPolicy: this.quotaPolicy, quota, now, request,
    }) : undefined;
    const liveRank = fallback ? { ...rank, seats: fallback.seats, waveAuthors: fallback.waveAuthors } : rank;
    const eligible = eligibleFor(liveRank);
    const needKind = eligible.eligible.length > 1;
    const needDifficulty = !request.effort && eligible.eligible.some(({ seat }) => seat.efforts.length > 1);
    const choice = needKind || needDifficulty
      ? await this.rankClassic(request, liveRank, jevMode, needKind, needDifficulty, quota)
      : fixedChoice(eligible, "single");
    const live = fallback ? withSeatFallbackTrace(choice, fallback.seats, fallback.applications) : choice;
    return staticChoice ? { ...staticChoice, jevMode, shadowChoice: live } : { ...live, jevMode, shadowChoice: null };
  }

  private async rankClassic(
    request: RouteRequest, rank: RankOptions, jevMode: JevMode, needKind: boolean, needDifficulty: boolean, quota: DecisionDetails["quota"],
  ): Promise<ShadowChoice> {
    const questions = buildClassificationQuestions({ needKind, needDifficulty, catalog: this.catalog });
    const { kind, kindDistribution, difficulty, classification, ...state } = await this.assess(request, questions);
    const result = rankCandidates({
      ...rank, degraded: state.degraded, kind, probabilities: kindDistribution, policy: this.rankingPolicy,
      ledger: this.ledger, persist: jevMode === "on" && request.persist !== false,
    });
    const effort = request.effort ?? pickEffortFromOutcome(result.picked.efforts, classification.difficulty, this.catalog);
    const primary = state.degradedReasons[0];
    return {
      ...state, seat: result.picked, effort, allowedEfforts: result.picked.efforts, rule: result.rule,
      kind, kindDistribution, difficulty, classification, quota, candidates: result.candidates, steps: result.steps,
      summary: `Selected ${result.picked.key} (${state.source}${primary ? `: ${primary.code}` : ""}).`,
    };
  }

  private async routeQuota(request: RouteRequest, pools: readonly string[], useLive: boolean): Promise<DecisionDetails["quota"]> {
    if (request.quotaSnapshots) return { source: "provided", byPool: Object.fromEntries(Object.entries(request.quotaSnapshots)
      .filter(([, snapshot]) => isQuotaSnapshot(snapshot)).map(([pool, snapshot]) => [pool, copyQuotaSnapshot(snapshot)])) };
    if (request.liveQuota === false) return { source: "disabled", byPool: {} };
    const snapshots = useLive ? await this.quotaStore.refresh(pools) : this.quotaStore.getQuota([...new Set(pools)]);
    return { source: "store", byPool: snapshots };
  }

  private async assess(request: RouteRequest, questions: ReturnType<typeof buildClassificationQuestions>): Promise<TierAssessment> {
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
    return {
      ...state, kind: kind.acceptedChoice, kindDistribution: kind.acceptedChoice ? kind.probabilities : null,
      difficulty: difficulty.acceptedChoice,
      classification: { kind, difficulty, judgeUsed: call.judgeUsed ?? null, judgeModel: call.model ?? null,
        latencyMs: call.ms, attempts: call.attempts, cost: call.cost },
    };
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
