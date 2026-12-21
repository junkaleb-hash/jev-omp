import { expandEnvIndirection, redactSecrets, resolveJudgeConfig } from "../jev-router/config.ts";
import type { Env, JudgeConfigOptions } from "../jev-router/config.ts";
import { DEFAULT_LOCAL_SEATS } from "../jev-router/configured-seats.ts";
import { DEFAULT_FALLBACK_CHAINS, loadFallbackSettings } from "./model-fallback.ts";
import type { RedrouteConfig, RedrouteTraceEntry } from "./types.ts";

export const DEFAULT_LOCAL_CHAIN: readonly string[] = DEFAULT_LOCAL_SEATS.map(({ model }) => model);
export const DEFAULT_POWER_MODEL = "commandcode/deepseek/deepseek-v4-pro";
export const DEFAULT_REFUSAL_THRESHOLD = 0.65;
export const QUESTION_MAX_CHARS = 400;
export const EXCERPT_MAX_CHARS = 200;

const KEY_ENV_VARS = ["COMMANDCODE_API_KEY", "TYPESAFE_API_KEY", "JEV_API_KEY"];
const MIN_EXACT_REDACTION_SECRET_LENGTH = 6;

function refList(raw: string | undefined): string[] {
  return [...new Set((raw ?? "").split(",").map((ref) => ref.trim()).filter(Boolean))];
}

function threshold(raw: string | undefined): number {
  if (raw === undefined || !raw.trim()) return DEFAULT_REFUSAL_THRESHOLD;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 && value <= 1 ? value : DEFAULT_REFUSAL_THRESHOLD;
}

/** `REDROUTE_AUTO` wins, then the settings file's `modelFallback`; auto mode is on by default. */
function autoMode(raw: string | undefined, modelFallback: boolean | undefined): boolean {
  const flag = raw?.trim().toLowerCase() ?? "";
  if (/^(?:0|false|off|no)$/.test(flag)) return false;
  if (/^(?:1|true|on|yes)$/.test(flag)) return true;
  return modelFallback ?? true;
}

export function loadRedrouteConfig(env: Env = process.env): RedrouteConfig {
  const cloud = env.REDROUTE_CLOUD?.trim() ?? "";
  const local = refList(env.REDROUTE_LOCAL);
  const settings = loadFallbackSettings(env);
  return {
    cloudChain: !cloud ? null : /^(?:none|off)$/i.test(cloud) ? [] : refList(cloud),
    localChain: local.length ? local : settings.localChain ?? [...DEFAULT_LOCAL_CHAIN],
    powerModel: env.REDROUTE_POWER?.trim() || DEFAULT_POWER_MODEL,
    autoMode: autoMode(env.REDROUTE_AUTO, settings.modelFallback),
    fallbackChains: settings.fallbackChains ?? DEFAULT_FALLBACK_CHAINS,
    refusalThreshold: threshold(env.REDROUTE_REFUSAL_THRESHOLD),
    configPath: env.JEV_CONFIG_PATH || undefined,
  };
}

/** Collects judge keys for redaction. Never throws and never returns the keys anywhere but to the caller. */
export function collectRedactionSecrets(options: JudgeConfigOptions = {}): string[] {
  const env = options.env ?? process.env;
  const secrets: string[] = KEY_ENV_VARS.map((name) => env[name] ?? "");
  try {
    secrets.push(...resolveJudgeConfig(options).activeJudges.map(({ apiKey }) => apiKey));
  } catch {
  }
  for (const judge of options.judges ?? []) {
    if (typeof judge?.apiKey === "string") secrets.push(expandEnvIndirection(judge.apiKey, env));
  }
  return [...new Set(secrets.map((secret) => secret.trim()).filter((secret) => secret.length >= MIN_EXACT_REDACTION_SECRET_LENGTH))];
}

const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(x-api-key|authorization|api[_-]?key|access[_-]?token|token)(\s*["']?\s*[:=]\s*["']?)(?:(?:Bearer|Basic|Token)\s+)?[^\s"',;&]+/gi, "$1$2[REDACTED]"],
  [/\bsk-[A-Za-z0-9_-]{8,}/g, "[REDACTED]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, "[REDACTED]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "[REDACTED]"],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, "[REDACTED]"],
];

/** Replaces only exact configured secrets (and URL-encoded forms) without rewriting ordinary prose or code. */
export function redactExactSecrets(text: string, secrets: readonly string[]): string {
  let safe = String(text ?? "");
  for (const secret of [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length)) {
    safe = safe.replaceAll(secret, "[REDACTED]").replaceAll(encodeURIComponent(secret), "[REDACTED]");
  }
  return safe;
}

/** Redacts before truncating so a cut can never leave half a secret behind. */
export function sanitizeText(text: string, secrets: readonly string[], maxLen?: number): string {
  let safe = redactSecrets(String(text ?? ""), secrets);
  for (const [pattern, replacement] of SECRET_PATTERNS) safe = safe.replace(pattern, replacement);
  return maxLen !== undefined && safe.length > maxLen ? safe.slice(0, maxLen) : safe;
}

export function sanitizeTraceEntry(entry: RedrouteTraceEntry, secrets: readonly string[]): RedrouteTraceEntry {
  return {
    ...entry,
    question: sanitizeText(entry.question, secrets, QUESTION_MAX_CHARS),
    steps: entry.steps.map((step) => ({
      ...step,
      model: sanitizeText(step.model, secrets),
      verdict: sanitizeText(step.verdict, secrets),
      excerpt: sanitizeText(step.excerpt, secrets, EXCERPT_MAX_CHARS),
    })),
  };
}
