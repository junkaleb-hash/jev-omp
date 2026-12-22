import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Env } from "../jev-router/config.ts";
import { piFallbackPath, selectorList } from "../jev-router/configured-seats.ts";

/**
 * Keys are `provider/model` selectors or trailing-`*` prefix wildcards (`provider/*`, `provider/prefix*`), values are
 * ordered full Pi model selectors, in the shape of OMP's `retry.fallbackChains`. An explicit `[]` turns fallback off
 * for the matching models.
 */
export type FallbackChains = Readonly<Record<string, readonly string[]>>;

export const DEFAULT_FALLBACK_CHAINS: FallbackChains = {
  "commandcode/meta/muse-ember-1.1": ["opencode-go/deepseek-v4.1-flash"],
  "commandcode/deepseek/deepseek-v4.1-flash": ["opencode-go/deepseek-v4.1-flash"],
  "anthropic/claude-fable-5-2": ["openai-codex/gpt-6.3-astra"],
  "anthropic/claude-opus-*": ["openai-codex/gpt-6.2-sol"],
  "anthropic/claude-sonnet-*": ["openai-codex/gpt-6.1-sol"],
  "anthropic/claude-haiku-5-5": ["openai-codex/gpt-6.1-terra"],
  "zhipu/glm-5.3": ["zhipu-2/glm-5.3"],
  "zhipu/glm-5.3-flash": ["zhipu-2/glm-5.3-flash"],
  "openai-codex/*": [],
};

const RATE_LIMIT_ERRORS = [
  /\b429\b/, /\b529\b/, /rate[ _-]?limit/i, /too many requests/i, /quota/i, /usage[ _-]?limit/i,
  /resource[ _-]?exhausted/i, /overloaded/i, /\bcapacity\b/i,
];

/** A provider error that another account or model could serve: 429, quota, overload, or capacity. */
export function isRateLimitError(errorMessage: string | undefined): boolean {
  return !!errorMessage && RATE_LIMIT_ERRORS.some((pattern) => pattern.test(errorMessage));
}

const THINKING_SUFFIX = /:(?:off|none|minimal|low|medium|high|xhigh|max|auto)$/i;

/** Drops an OMP thinking suffix (`:high`, `:auto`) but keeps model tags such as Ollama's `qwen3:8b`. */
export function stripThinkingSuffix(selector: string): string {
  return selector.trim().replace(THINKING_SUFFIX, "");
}

/**
 * The fallback refs configured for `currentRef`, or null when no key matches. An exact key beats the longest matching
 * trailing-`*` prefix wildcard. A wildcard value (`provider/*`) keeps the failing model's bare id and swaps the prefix.
 */
export function resolveFallbackChain(chains: FallbackChains, currentRef: string): string[] | null {
  const ref = stripThinkingSuffix(currentRef);
  const keys = Object.keys(chains);
  const key = keys.find((candidate) => stripThinkingSuffix(candidate) === ref)
    ?? keys
      .filter((candidate) => {
        const trimmed = candidate.trim();
        return trimmed.endsWith("*") && ref.startsWith(trimmed.slice(0, -1));
      })
      .sort((a, b) => b.trim().length - a.trim().length)[0];
  if (key === undefined) return null;
  const bareId = ref.slice(ref.lastIndexOf("/") + 1);
  return [...new Set(chains[key].map((selector) => {
    const target = stripThinkingSuffix(selector);
    return target.endsWith("/*") ? target.slice(0, -1) + bareId : target;
  }))];
}

export interface FallbackSettings {
  modelFallback?: boolean;
  fallbackChains?: FallbackChains;
  localChain?: string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Keeps only well-formed fields, so a hand-edited file can never break the extension. */
export function parseFallbackSettings(raw: unknown): FallbackSettings {
  if (!isRecord(raw)) return {};
  const settings: FallbackSettings = {};
  if (typeof raw.modelFallback === "boolean") settings.modelFallback = raw.modelFallback;
  if (isRecord(raw.fallbackChains)) {
    const chains: Record<string, string[]> = {};
    for (const [key, value] of Object.entries(raw.fallbackChains)) {
      const chain = selectorList(value);
      if (key.trim() && chain) chains[key.trim()] = chain;
    }
    settings.fallbackChains = chains;
  }
  const localChain = selectorList(raw.localChain);
  if (localChain?.length) settings.localChain = localChain;
  return settings;
}

/** `PI_FALLBACK_CONFIG` or `~/.config/jev/pi-fallback.json`. A missing or broken file means built-in defaults. */
export function loadFallbackSettings(env: Env = process.env): FallbackSettings {
  try {
    return parseFallbackSettings(JSON.parse(readFileSync(piFallbackPath(env), "utf8")));
  } catch {
    return {};
  }
}

/** What one working directory may override in `.pi/redroute.json`. An absent field defers to the global settings. */
export interface CwdOverrides extends FallbackSettings {
  /** An ordered cloud allowlist; `[]` disables cloud hops. */
  cloudChain?: string[];
  powerModel?: string;
  refusalThreshold?: number;
}

export const isRefusalThreshold = (value: unknown): value is number =>
  typeof value === "number" && value > 0 && value <= 1;

/** Keeps only well-formed fields, like `parseFallbackSettings`. */
export function parseCwdOverrides(raw: unknown): CwdOverrides {
  if (!isRecord(raw)) return {};
  const overrides: CwdOverrides = parseFallbackSettings(raw);
  const cloudChain = selectorList(raw.cloudChain);
  if (cloudChain) overrides.cloudChain = cloudChain;
  if (typeof raw.powerModel === "string" && raw.powerModel.trim()) overrides.powerModel = raw.powerModel.trim();
  if (isRefusalThreshold(raw.refusalThreshold)) overrides.refusalThreshold = raw.refusalThreshold;
  return overrides;
}

/** `<cwd>/.pi/redroute.json`, by default under `process.cwd()`. A missing or broken file overrides nothing. */
export function loadCwdOverrides(cwd?: string): CwdOverrides {
  try {
    return parseCwdOverrides(JSON.parse(readFileSync(join(cwd ?? process.cwd(), ".pi", "redroute.json"), "utf8")));
  } catch {
    return {};
  }
}
