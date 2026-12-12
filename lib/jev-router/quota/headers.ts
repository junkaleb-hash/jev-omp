import { measuredQuota } from "./types.ts";
import type { QuotaFetchResult, QuotaSnapshot, QuotaSourceAdapter, QuotaWindow } from "./types.ts";

const number = (value: string | null | undefined): number | undefined => {
  if (value == null || !value.trim()) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
};
const date = (value: string | null): number | undefined => {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
};

export function parseGoDuration(value: string | null): number | undefined {
  if (!value || !/^(?:\d+(?:\.\d+)?(?:ms|us|µs|ns|h|m|s))+$/.test(value)) return undefined;
  const units: Record<string, number> = { h: 3_600_000, m: 60_000, s: 1000, ms: 1, us: 0.001, "µs": 0.001, ns: 0.000001 };
  return [...value.matchAll(/(\d+(?:\.\d+)?)(ms|us|µs|ns|h|m|s)/g)].reduce((sum, [, amount, unit]) => sum + Number(amount) * units[unit], 0);
}

function window(id: string, limit: number | undefined, left: number | undefined, resetsAt?: number, durationMs?: number): QuotaWindow[] {
  if (!limit || left === undefined) return [];
  return [{ id, remaining: Math.min(1, left / limit), resetsAt, durationMs }];
}

function snapshot(headers: Headers, now: number, windows: QuotaWindow[]): QuotaSnapshot | undefined {
  const retry = headers.get("retry-after");
  const delay = number(retry);
  const retryAfterAt = delay === undefined ? date(retry) : now + delay * 1000;
  if (!windows.length && retryAfterAt !== undefined && retryAfterAt > now) {
    windows.push({ id: "retry-after", remaining: 0, resetsAt: retryAfterAt, durationMs: retryAfterAt - now });
  }
  return windows.length ? { fetchedAt: now, windows, retryAfterAt } : undefined;
}

export function parseAnthropicRateLimitHeaders(headers: Headers, now = Date.now()): QuotaSnapshot | undefined {
  const windows = ["requests", "tokens", "input-tokens", "output-tokens"].flatMap((id) => {
    const prefix = `anthropic-ratelimit-${id}`;
    return window(id, number(headers.get(`${prefix}-limit`)), number(headers.get(`${prefix}-remaining`)), date(headers.get(`${prefix}-reset`)), 60_000);
  });
  return windows.length ? snapshot(headers, now, windows) : parseStandardRateLimitHeaders(headers, now);
}

export function parseOpenAiRateLimitHeaders(headers: Headers, now = Date.now()): QuotaSnapshot | undefined {
  const windows = ["requests", "tokens"].flatMap((id) => {
    const reset = parseGoDuration(headers.get(`x-ratelimit-reset-${id}`));
    return window(id, number(headers.get(`x-ratelimit-limit-${id}`)), number(headers.get(`x-ratelimit-remaining-${id}`)),
      reset === undefined ? undefined : now + reset);
  });
  return windows.length ? snapshot(headers, now, windows) : parseStandardRateLimitHeaders(headers, now);
}

function fields(value: string | null): Map<string, string> {
  const entries = new Map<string, string>();
  for (const match of (value ?? "").matchAll(/(?:^|,)\s*(?:"((?:[^"\\]|\\.)*)"|([a-zA-Z*][\w.*:/-]*))((?:\s*;\s*[a-z][\w-]*(?:\s*=\s*(?:"(?:[^"\\]|\\.)*"|[^;,\s]+))?)*)/g)) {
    entries.set(match[1] ?? match[2], match[3]);
  }
  return entries;
}

function parameter(value: string | undefined, key: string): number | undefined {
  return number(value?.match(new RegExp(`(?:^|;)\\s*${key}\\s*=\\s*(\\d+)(?=\\s*(?:;|$))`))?.[1]);
}

export function parseStandardRateLimitHeaders(headers: Headers, now = Date.now()): QuotaSnapshot | undefined {
  const policies = fields(headers.get("ratelimit-policy"));
  const windows = [...fields(headers.get("ratelimit"))].flatMap(([id, value]) => {
    const policy = policies.get(id);
    const reset = parameter(value, "w") ?? parameter(value, "t");
    const duration = parameter(policy, "w");
    const available = parameter(value, "a") ?? parameter(value, "r");
    const limit = parameter(policy, "q");
    return window(id, limit ?? (available === 0 ? 1 : undefined), available,
      reset === undefined ? undefined : now + reset * 1000, duration ? duration * 1000 : undefined);
  });
  if (windows.length) return snapshot(headers, now, windows);

  const standard = headers.has("ratelimit-limit") || headers.has("ratelimit-remaining");
  const prefix = standard ? "ratelimit" : "x-ratelimit";
  const limit = number(headers.get(`${prefix}-limit`)?.split(/[;,]/)[0]);
  const left = number(headers.get(`${prefix}-remaining`));
  const resetValue = headers.get(`${prefix}-reset`);
  const reset = number(resetValue);
  const duration = number(headers.get("ratelimit-policy")?.match(/;\s*w=(\d+)/)?.[1]);
  const resetsAt = reset === undefined ? date(resetValue) : !standard && reset >= 1e12 ? reset
    : (!standard && reset >= 1e9 ? reset * 1000 : now + reset * 1000);
  return snapshot(headers, now, window("requests", limit, left, resetsAt, duration ? duration * 1000 : undefined));
}

export function parseProviderRateLimitHeaders(provider: string, headers: Headers, now = Date.now()): QuotaSnapshot | undefined {
  if (provider === "anthropic" || provider === "claude") return parseAnthropicRateLimitHeaders(headers, now);
  if (provider === "openai" || provider === "openai-codex") return parseOpenAiRateLimitHeaders(headers, now);
  return parseStandardRateLimitHeaders(headers, now);
}

export interface RateLimitHeaderAdapter extends QuotaSourceAdapter {
  record(provider: string, headers: Headers, now?: number): QuotaSnapshot | undefined;
}

export function createRateLimitHeaderAdapter(options: { id?: string; providers?: readonly string[] } = {}): RateLimitHeaderAdapter {
  const providers = new Set(options.providers ?? []);
  const readings = new Map<string, QuotaSnapshot>();
  return {
    id: options.id ?? "rate-limit-headers",
    standard: "http-headers",
    get providers() { return [...providers]; },
    record(provider, headers, now = Date.now()) {
      if (options.providers && !providers.has(provider)) return undefined;
      const parsed = parseProviderRateLimitHeaders(provider, headers, now);
      if (parsed && parsed.fetchedAt >= (readings.get(provider)?.fetchedAt ?? 0)) {
        providers.add(provider);
        readings.set(provider, parsed);
      }
      return parsed;
    },
    clearCooldown(provider) {
      const reading = readings.get(provider);
      const measured = reading && measuredQuota(reading);
      if (measured) readings.set(provider, measured);
      else readings.delete(provider);
    },
    fetch(context) {
      const result: QuotaFetchResult = Object.create(null);
      for (const provider of context?.providers ?? providers) {
        const reading = readings.get(provider);
        if (reading) result[provider] = reading;
      }
      return result;
    },
  };
}
