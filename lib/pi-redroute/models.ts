import { disallowedSeatError, inferVendor, isAllowedModelSeat, normalizeModelKey } from "../jev-router/catalog.ts";
import { extractMessageText } from "./turn-state.ts";
import type { PiCtx, PiModelLike, RedrouteConfig } from "./types.ts";

export const LOCAL_PROVIDERS: ReadonlySet<string> = new Set(["server123", "colab-g4", "dgx-spark", "mac-studio", "ollama", "lmstudio", "vllm", "local"]);

export const FLAGSHIP_MODEL_PRIORITY: readonly string[] = [
  "gemini-4-neon",
  "claude-opus",
  "gpt-6.2-sol",
  "gpt-6.3-astra",
  "claude-fable-5-2",
  "claude-sonnet",
  "gemini-4-carbon",
  "gemini-4-hydrogen",
  "deepseek-v4-pro",
  "grok-4.7",
  "deepseek-v4.1-flash",
  "glm-5.4",
  "minimax-m4",
];

export const DIRECT_PROVIDER_PRIORITY: readonly string[] = [
  "anthropic", "openai", "openai-codex", "google", "antigravity-cli", "antigravity",
  "zai-coding-cn", "zai", "devin", "openrouter", "opencode-go", "commandcode",
];

const rawFamilyKey = (modelId: string) => normalizeModelKey(modelId).replaceAll(".", "-");
const FLAGSHIP_RANK = new Map(FLAGSHIP_MODEL_PRIORITY.map((model, index) => [rawFamilyKey(model), index]));
const PROVIDER_RANK = new Map(DIRECT_PROVIDER_PRIORITY.map((provider, index) => [provider, index]));
const VERSIONED_CLAUDE_FAMILY = /^claude-(opus|sonnet)-(\d+(?:-\d+)*)$/;

function resolveFlagshipRank(modelId: string): { family: number; version: number[] } | null {
  const key = rawFamilyKey(modelId);
  const exact = FLAGSHIP_RANK.get(key);
  if (exact !== undefined) return { family: exact, version: [] };
  const match = VERSIONED_CLAUDE_FAMILY.exec(key);
  if (!match) return null;
  const family = FLAGSHIP_RANK.get(`claude-${match[1]}`);
  if (family === undefined) return null;
  return { family, version: match[2].split("-").map(Number) };
}

function compareVersionDesc(a: readonly number[], b: readonly number[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = (b[i] ?? 0) - (a[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export interface ModelRef {
  provider: string;
  modelId: string;
}

/** Splits on the first slash, so `commandcode/deepseek/deepseek-v4-pro` keeps its nested model id. */
export function parseModelRef(ref: string): ModelRef | null {
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash === ref.length - 1) return null;
  return { provider: ref.slice(0, slash), modelId: ref.slice(slash + 1) };
}

export function formatModelRef(model: PiModelLike): string {
  return `${model.provider}/${model.id}`;
}

export function isLocalModelRef(ref: string, localChain: readonly string[] = []): boolean {
  if (localChain.includes(ref)) return true;
  const { provider, modelId } = parseModelRef(ref) ?? { provider: "", modelId: ref };
  return LOCAL_PROVIDERS.has(provider.toLowerCase()) || /uncensored/i.test(modelId);
}

export function inferPiModelVendor(ref: string, localChain: readonly string[] = []): string {
  if (isLocalModelRef(ref, localChain)) return "local";
  const { provider, modelId } = parseModelRef(ref) ?? { provider: ref, modelId: ref };
  return inferVendor({ agent: provider, model: modelId });
}

interface RankedRef {
  ref: string;
  vendor: string;
  family: number;
  version: number[];
  provider: number;
}

const byRank = (a: RankedRef, b: RankedRef) =>
  a.family - b.family
  || compareVersionDesc(a.version, b.version)
  || a.provider - b.provider
  || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0);

function rankAvailable(models: readonly PiModelLike[], localChain: readonly string[], currentRef: string | null): RankedRef[] {
  const ranked: RankedRef[] = [];
  for (const model of models) {
    if (typeof model?.provider !== "string" || typeof model.id !== "string") continue;
    const ref = formatModelRef(model);
    const rank = resolveFlagshipRank(model.id);
    if (ref === currentRef || rank === null || !isAllowedModelSeat(ref) || isLocalModelRef(ref, localChain)) continue;
    ranked.push({
      ref, family: rank.family, version: rank.version, vendor: inferPiModelVendor(ref, localChain),
      provider: PROVIDER_RANK.get(model.provider.toLowerCase()) ?? DIRECT_PROVIDER_PRIORITY.length,
    });
  }
  return ranked;
}

/** Cloud refs to relay through: other vendors first, then the current vendor. Never the current or a local model. */
export function resolveCloudCandidates(ctx: Pick<PiCtx, "modelRegistry">, config: RedrouteConfig, currentRef: string | null): string[] {
  const currentVendor = currentRef ? inferPiModelVendor(currentRef, config.localChain) : null;
  const crossVendorFirst = (refs: string[]) => [
    ...refs.filter((ref) => inferPiModelVendor(ref, config.localChain) !== currentVendor),
    ...refs.filter((ref) => inferPiModelVendor(ref, config.localChain) === currentVendor),
  ];
  if (config.cloudChain !== null) {
    const refs = [...new Set(config.cloudChain)].filter((ref) =>
      ref !== currentRef && isAllowedModelSeat(ref) && !isLocalModelRef(ref, config.localChain));
    return crossVendorFirst(refs);
  }
  const available = ctx.modelRegistry.getAvailable?.() ?? [];
  const bestByVendor = new Map<string, RankedRef>();
  for (const candidate of rankAvailable(available, config.localChain, currentRef).sort(byRank)) {
    if (!bestByVendor.has(candidate.vendor)) bestByVendor.set(candidate.vendor, candidate);
  }
  return crossVendorFirst([...bestByVendor.values()].sort(byRank).map(({ ref }) => ref));
}

export async function callModel(
  ctx: Pick<PiCtx, "modelRegistry">,
  ref: string,
  systemPrompt: string,
  userText: string,
  signal?: AbortSignal,
): Promise<string> {
  const error = disallowedSeatError(ref);
  if (error) throw new Error(error);
  const parsed = parseModelRef(ref);
  if (!parsed) throw new Error(`模型引用格式应为 provider/model: ${ref}`);
  const model = ctx.modelRegistry.find(parsed.provider, parsed.modelId);
  if (!model) throw new Error(`模型未找到或未启用: ${ref}`);
  const resolvedError = disallowedSeatError(formatModelRef(model));
  if (resolvedError) throw new Error(resolvedError);
  const reply = await ctx.modelRegistry.complete(
    model,
    { systemPrompt, messages: [{ role: "user", content: userText, timestamp: Date.now() }] },
    signal ? { signal } : undefined,
  );
  if (reply?.stopReason === "error" || reply?.stopReason === "aborted") {
    throw new Error(`模型 ${ref} 返回 ${reply.stopReason}${reply.errorMessage ? `: ${reply.errorMessage}` : ""}`);
  }
  const text = extractMessageText(reply);
  if (!text.trim()) throw new Error(`模型 ${ref} 返回空文本`);
  return text;
}
