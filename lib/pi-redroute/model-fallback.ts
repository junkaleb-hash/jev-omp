import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Env } from "../jev-router/config.ts";

/**
 * OMP-compatible `retry.fallbackChains`: keys are `provider/model` selectors or `provider/*` wildcards, values are
 * ordered selectors. An explicit `[]` turns fallback off for the matching models.
 */
export type FallbackChains = Readonly<Record<string, readonly string[]>>;

export const DEFAULT_FALLBACK_CHAINS: FallbackChains = {
  "commandcode/deepseek/deepseek-v4.1-flash": ["opencode-go/deepseek-v4.1-flash"],
  "anthropic/claude-fable-5-2": ["openai-codex/gpt-6.3-astra"],
  "anthropic/claude-opus-5-5": ["openai-codex/gpt-6.2-sol"],
  "anthropic/claude-sonnet-5-5": ["openai-codex/gpt-6.1-sol"],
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
 * wildcard. A wildcard value (`provider/*`) keeps the failing model's bare id and swaps the prefix.
 */
export function resolveFallbackChain(chains: FallbackChains, currentRef: string): string[] | null {
  const ref = stripThinkingSuffix(currentRef);
  const keys = Object.keys(chains);
  const key = keys.find((candidate) => stripThinkingSuffix(candidate) === ref)
    ?? keys
      .filter((candidate) => candidate.endsWith("/*") && ref.startsWith(candidate.slice(0, -1)))
      .sort((a, b) => b.length - a.length)[0];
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

function selectorList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return undefined;
  return value.map((item: string) => item.trim()).filter(Boolean);
}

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

function scalar(raw: string): string {
  const text = raw.trim();
  if (text.startsWith('"')) return text.slice(1, text.lastIndexOf('"')).replace(/\\(.)/g, "$1");
  if (text.startsWith("'")) return text.slice(1, text.lastIndexOf("'")).replaceAll("''", "'");
  return text.replace(/\s+#.*$/, "");
}

function flowList(raw: string): string[] {
  const inner = raw.trim().replace(/\s+#.*$/, "").slice(1, -1).trim();
  return inner ? inner.split(",").map(scalar) : [];
}

const KEY_LINE = /^(\s*)(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)'|([^\s#'"-][^#]*?))\s*:(?:\s+(.*))?$/;
const indentOf = (line: string) => line.length - line.trimStart().length;
const keyOf = (match: RegExpMatchArray) =>
  match[4] ?? match[2]?.replace(/\\(.)/g, "$1") ?? (match[3] as string).replaceAll("''", "'");

/**
 * Reads `retry.modelFallback` and `retry.fallbackChains` from OMP's `config.yml`. It understands the block maps, block or
 * flow lists, and plain or quoted scalars OMP writes there, and ignores everything else.
 */
export function readOmpRetrySettings(yaml: string): Record<string, unknown> {
  const lines = yaml.split(/\r?\n/).filter((line) => line.trim() && !line.trimStart().startsWith("#"));
  const start = lines.findIndex((line) => /^retry:\s*(?:#.*)?$/.test(line));
  if (start < 0) return {};
  const block: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (indentOf(line) === 0) break;
    block.push(line);
  }
  const retry: Record<string, unknown> = {};
  const fieldIndent = block.length ? indentOf(block[0]) : 0;
  for (let index = 0; index < block.length; index++) {
    const match = block[index].match(KEY_LINE);
    if (!match || indentOf(block[index]) !== fieldIndent) continue;
    const value = scalar(match[5] ?? "");
    const name = keyOf(match);
    if (name === "modelFallback" && /^(?:true|false)$/.test(value)) retry.modelFallback = value === "true";
    if (name !== "fallbackChains" || (value && value !== "{}")) continue;
    const chains: Record<string, string[]> = {};
    let blockKey: string | undefined;
    for (index++; index < block.length && indentOf(block[index]) > fieldIndent; index++) {
      const item = block[index].trimStart();
      if (item.startsWith("- ")) {
        if (blockKey !== undefined) (chains[blockKey] ??= []).push(scalar(item.slice(2)));
        continue;
      }
      const entry = block[index].match(KEY_LINE);
      blockKey = undefined;
      if (!entry) continue;
      const key = keyOf(entry);
      const rest = (entry[5] ?? "").trim();
      if (rest.startsWith("[")) chains[key] = flowList(rest);
      else if (!rest) blockKey = key;
    }
    index--;
    retry.fallbackChains = chains;
  }
  return retry;
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * `PI_FALLBACK_CONFIG` or `~/.config/jev/pi-fallback.json` wins; without it, OMP's `retry` settings in
 * `~/.omp/agent/config.yml` apply. Neither file means built-in defaults.
 */
export function loadFallbackSettings(env: Env = process.env): FallbackSettings {
  const home = env.HOME || homedir();
  const jsonPath = env.PI_FALLBACK_CONFIG || join(env.XDG_CONFIG_HOME || join(home, ".config"), "jev", "pi-fallback.json");
  const json = readText(jsonPath);
  if (json !== undefined) {
    try {
      return parseFallbackSettings(JSON.parse(json));
    } catch {
      return {};
    }
  }
  const yaml = readText(join(home, ".omp", "agent", "config.yml"));
  return yaml === undefined ? {} : parseFallbackSettings(readOmpRetrySettings(yaml));
}
