import type { BillingModel, Catalog, ModelCatalogEntry, NormalizedSeat, SeatSpec } from "./types.ts";

const kinds = {
  frontend: "User interfaces, visual layout, interaction, styling and client experience.",
  backend: "Services, APIs, storage, infrastructure, and core application logic.",
  debug: "Diagnose a failure, isolate a regression, or fix an observed defect.",
  review: "Evaluate existing work for correctness, risks, and omissions.",
  research: "Investigate a topic, compare evidence, or discover how a system works.",
  writing: "Create or revise prose, documentation, or communication.",
};

function model(short: string, scores: number[], price: number | null, billingModel: BillingModel = "subscription"): ModelCatalogEntry {
  return { short, capability: Object.fromEntries(Object.keys(kinds).map((key, i) => [key, scores[i]])), price, billingModel };
}

// Prices are output-token seed estimates in USD per million tokens (null where unknown) and can be overridden.
export const DEFAULT_CATALOG: Catalog = {
  kinds,
  difficulty: {
    trivial: "A straightforward localized change or simple answer.",
    scoped: "A bounded task with a clear implementation and limited dependencies.",
    substantial: "Multiple interacting changes or significant reasoning and validation.",
    hard: "Ambiguous, cross-cutting, or technically demanding work.",
  },
  difficultyOrder: ["trivial", "scoped", "substantial", "hard"],
  defaultDifficulty: "substantial",
  models: {
    // Anthropic Dec 2026 pricing ($20/MTok output) and Artificial Analysis benchmarks
    // (Intelligence Index #1 = 65, Terminal-Bench 4.1 ~73%, FrontierCode 2.0 ~57.6%, Terminal-Bench-Science ~78%).
    "claude-opus-5-6": model("opus", [5, 5, 5, 5, 5, 5], 20),
    "claude-opus-5-5": model("opus", [5, 4, 4, 5, 4, 5], 20),
    "claude-fable-5-2": model("fable", [5, 5, 5, 5, 5, 5], 40),
    // Anthropic Dec 2026 pricing ($2/MTok input, $10/MTok output) and Artificial Analysis benchmarks
    // (Intelligence Index 59 at Max vs Opus 5.5 55; default Medium ~49 vs Sonnet 5.5 ~28; FrontierCode 2.0 ~47-52%; CodeRabbit review eval).
    "claude-sonnet-5-6": model("sonnet", [4, 4, 4, 4, 4, 4], 10),
    "claude-sonnet-5-5": model("sonnet", [4, 3, 3, 3, 3, 4], 10),
    "claude-haiku-5-5": model("haiku", [2, 2, 2, 2, 3, 2], 0.5),
    "gpt-6.2-sol": model("sol", [3, 5, 5, 5, 4, 4], null),
    "gpt-6.3-astra": model("astra", [3, 4, 4, 4, 4, 4], null),
    "gpt-6.1-terra": model("terra", [3, 3, 3, 3, 3, 3], null),
    "gemini-4-neon": model("neon", [4, 4, 5, 5, 4, 4], 15),
    "gemini-4-carbon": model("carbon", [3, 3, 3, 3, 3, 3], 20),
    "gemini-4-hydrogen": model("hydrogen", [2, 2, 2, 2, 3, 2], 7.5),
    "deepseek-v4.1-flash": model("deepseek", [3, 3, 3, 2, 3, 3], 0.6, "payg"),
    "muse-ember-1.1": model("ember", [3, 3, 3, 3, 3, 3], 0.35, "payg"),
    "glm-5.4": model("glm", [3, 3, 3, 3, 3, 3], null, "payg"),
    "grok-4.7": model("grok", [3, 3, 3, 3, 3, 3], 6, "payg"),
    "minimax-m4": model("minimax", [3, 3, 3, 3, 3, 3], 3.1, "payg"),
  },
};

export function mergeCatalog(base: Catalog, override: Partial<Catalog> = {}): Catalog {
  const models = { ...base.models };
  for (const [name, entry] of Object.entries(override.models ?? {})) {
    const key = modelLookupKey(name);
    const original = Object.hasOwn(models, key) ? models[key] : undefined;
    Object.defineProperty(models, key, {
      value: { ...original, ...entry, capability: { ...original?.capability, ...entry.capability } },
      enumerable: true, writable: true, configurable: true,
    });
  }
  const difficulty = { ...base.difficulty, ...override.difficulty };
  const order = override.difficultyOrder ?? base.difficultyOrder ?? [];
  return {
    kinds: { ...base.kinds, ...override.kinds },
    difficulty,
    difficultyOrder: [...new Set([...order.filter((key) => Object.hasOwn(difficulty, key)), ...Object.keys(difficulty)])],
    defaultDifficulty: override.defaultDifficulty ?? base.defaultDifficulty,
    models,
  };
}

export function validateSeat(value: SeatSpec): void {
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

export function seatKey(seat: SeatSpec): string {
  return seat.key ?? `${seat.agent}:${seat.model}`;
}

export const LATEST_MODEL_ALIASES: Readonly<Record<string, string>> = {
  opus: "claude-opus-5-6",
  "claude-opus": "claude-opus-5-6",
  sonnet: "claude-sonnet-5-6",
  "claude-sonnet": "claude-sonnet-5-6",
};

export function normalizeModelKey(model: string): string {
  return (model.split("/").at(-1) ?? model).toLowerCase().replace(/-(?:(?:low|medium|high|xhigh|max|ultra)(?:-fast)?|fast)$/, "");
}

/** Drops an OMP thinking suffix but keeps model tags such as Ollama's qwen3:8b. */
export function stripThinkingSuffix(selector: string): string {
  return selector.trim().replace(/:(?:off|none|minimal|low|medium|high|xhigh|max|auto)$/i, "");
}

/** A full Pi ref identifies its own provider. Bare models can carry the channel in seat metadata. */
export function disallowedSeatError(seat: SeatSpec | string): string | undefined {
  const model = stripThinkingSuffix(typeof seat === "string" ? seat : seat.model);
  const key = normalizeModelKey(model);
  if (key !== "glm-5.4" && !key.startsWith("glm-5.4-")) return;
  const sources = model.includes("/") ? [model.split("/")[0]]
    : typeof seat === "string" ? [] : [seat.agent, seat.channel, seat.quotaPool];
  const provider = sources.find((source) => source && /^(?:opencode-go$|commandcode(?:$|[-_]))/i.test(source.trim()));
  if (provider) return `GLM-5.4 is disabled on ${provider.trim()}; use zai-coding-cn/glm-5.4 (Coding Plan) instead.`;
}

export function isAllowedModelSeat(seat: SeatSpec | string): boolean {
  return disallowedSeatError(seat) === undefined;
}

/** Routing and standalone ranking both promise a concrete seat. */
export function requireAllowedSeats(seats: readonly NormalizedSeat[]): NormalizedSeat[] {
  const allowed = seats.filter(isAllowedModelSeat);
  if (!allowed.length) throw new Error(seats.length ? disallowedSeatError(seats[0]) : "At least one seat is required.");
  return allowed;
}

export function modelLookupKey(model: string): string {
  const key = normalizeModelKey(model);
  return Object.hasOwn(LATEST_MODEL_ALIASES, key) ? LATEST_MODEL_ALIASES[key] : key;
}

export function inferModelFamily(seatOrModel: SeatSpec | string): string {
  return modelLookupKey(typeof seatOrModel === "string" ? seatOrModel : seatOrModel.model).split(/[-:]/)[0];
}

export function inferVendor(seat: SeatSpec): string {
  if (seat.vendor) return seat.vendor;
  const model = modelLookupKey(seat.model);
  const families = { claude: "anthropic", gpt: "openai", gemini: "google", deepseek: "deepseek", glm: "zhipu", grok: "xai", minimax: "minimax", muse: "meta" };
  const match = Object.entries(families).find(([prefix]) => model.startsWith(`${prefix}-`));
  return match?.[1] ?? (seat.model.split("/").slice(0, -1).join("/") || seat.agent);
}

export function inferQuotaPool(seat: SeatSpec): string {
  if (seat.quotaPool) return seat.quotaPool;
  const prefix = seat.model.includes("/") ? seat.model.split("/")[0] : undefined;
  if (prefix && ["opencode-go", "antigravity-cli", "openai-codex", "anthropic"].includes(prefix)) return prefix;
  if (["antigravity", "antigravity-cli", "agy"].includes(seat.agent)) return "antigravity-cli";
  if (seat.agent === "codex") return "openai-codex";
  if (seat.agent === "claude") return "anthropic";
  if (!prefix && ["zai-coding-cn", "zai"].includes(seat.agent)) return seat.agent;
  return prefix ?? inferVendor(seat);
}

export function quotaPoolFamily(pool: string): string {
  return /^commandcode(?:$|[-_])/.test(pool) ? "commandcode" : pool;
}

export function inferBillingModel(seat: SeatSpec, entry?: ModelCatalogEntry): BillingModel {
  if (seat.billingModel) return seat.billingModel;
  const pool = quotaPoolFamily(inferQuotaPool(seat));
  if (["anthropic", "openai-codex", "antigravity-cli", "opencode-go", "google-ai-ultra", "commandcode", "zai-coding-cn", "zai"].includes(pool)) return "subscription";
  return entry?.billingModel ?? "payg";
}

export function catalogEntry(catalog: Catalog, model: string): ModelCatalogEntry | undefined {
  const key = modelLookupKey(model);
  return Object.hasOwn(catalog.models, key) ? catalog.models[key] : undefined;
}

export function normalizeSeat(seat: SeatSpec, catalog: Catalog): NormalizedSeat {
  const entry = catalogEntry(catalog, seat.model);
  return {
    agent: seat.agent, model: seat.model, label: seat.label, channel: seat.channel, mode: seat.mode,
    key: seatKey(seat),
    vendor: inferVendor(seat),
    quotaPool: inferQuotaPool(seat),
    billingModel: inferBillingModel(seat, entry),
    short: seat.short ?? entry?.short,
    efforts: [...new Set(seat.efforts ?? [])],
  };
}

export function expectedCapability(
  entry: ModelCatalogEntry | undefined, probabilities: Record<string, number> | null | undefined,
  kind: string | null, kinds: Record<string, string> | readonly string[],
): number {
  const keys: readonly string[] = Array.isArray(kinds) ? kinds : Object.keys(kinds);
  const score = (key: string) => {
    const value = entry?.capability[key];
    return typeof value === "number" && Number.isFinite(value) ? value : 3;
  };
  if (probabilities) {
    const mass = keys.reduce((sum, key) => sum + (probabilities[key] > 0 ? probabilities[key] : 0), 0);
    if (mass > 0) return keys.reduce((sum, key) => sum + (probabilities[key] > 0 ? probabilities[key] * score(key) : 0), 0) / mass;
  }
  if (kind && keys.includes(kind)) return score(kind);
  return keys.length ? keys.reduce((sum, key) => sum + score(key), 0) / keys.length : 3;
}
