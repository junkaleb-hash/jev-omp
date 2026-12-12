import { execFile, spawn } from "node:child_process";
import { accessSync, constants, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { expandEnvIndirection } from "../config.ts";
import type { Env } from "../config.ts";
import { parseStandardRateLimitHeaders } from "./headers.ts";
import type { QuotaFetchContext, QuotaFetchError, QuotaSnapshot, QuotaSourceAdapter, QuotaWindow } from "./types.ts";

export interface ProviderIO {
  fetchImpl?: typeof fetch;
  execFileImpl?: typeof execFile;
  spawnImpl?: typeof spawn;
  env?: Env;
  homedir?: () => string;
}

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const providerHome = (options: ProviderIO) => options.homedir?.() ?? options.env?.HOME ?? homedir();

// Provider wire data is decoded and normalized at the adapter boundary.
export function readJson(path: string): any {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

export function timeMs(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? (value < 1e12 ? value * 1000 : value)
    : typeof value === "string" && value.trim() ? (Number.isFinite(Number(value)) ? timeMs(Number(value)) : Date.parse(value)) : undefined;
  return parsed !== undefined && Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** The reset of a live window. A spent one keeps no reset that already passed, or `standingOf` would read it as full. */
export function liveReset(value: unknown, remaining: number, now: number): number | undefined {
  const resetsAt = timeMs(value);
  return remaining === 0 && resetsAt !== undefined && resetsAt <= now ? undefined : resetsAt;
}

export function remainingAfterPercent(used: unknown): number | undefined {
  return typeof used === "number" && Number.isFinite(used) ? Math.max(0, Math.min(1, (100 - used) / 100)) : undefined;
}

export function quotaError(code: QuotaFetchError["code"], message: string, retryAfterAt?: number): QuotaFetchError {
  return Number.isFinite(retryAfterAt) ? { code, message, retryAfterAt } : { code, message };
}

/** The newest error, still waiting for the latest retry time any source asked for. */
export function followingError(prior: QuotaFetchError | undefined, next: QuotaFetchError): QuotaFetchError {
  return quotaError(next.code, next.message, Math.max(prior?.retryAfterAt ?? -Infinity, next.retryAfterAt ?? -Infinity));
}

export function groupByAdapter(
  providers: Iterable<string>, adapterFor: (provider: string) => QuotaSourceAdapter | undefined,
): Map<QuotaSourceAdapter, string[]> {
  const groups = new Map<QuotaSourceAdapter, string[]>();
  for (const provider of providers) {
    const adapter = adapterFor(provider);
    if (adapter) groups.set(adapter, [...(groups.get(adapter) ?? []), provider]);
  }
  return groups;
}

export function reading(windows: QuotaWindow[], now: number): QuotaSnapshot | QuotaFetchError {
  return windows.length ? { fetchedAt: now, windows } : quotaError("invalid_response", "No valid quota windows were reported.");
}

export function providerSignal(timeoutMs: number, context?: QuotaFetchContext): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return context?.signal ? AbortSignal.any([timeout, context.signal]) : timeout;
}

export function runFile(
  options: ProviderIO, file: string, args: readonly string[], timeout: number, signal?: AbortSignal,
): Promise<string> {
  const run = options.execFileImpl ?? execFile;
  return new Promise((resolve, reject) => {
    run(file, [...args], { env: options.env, timeout, signal, maxBuffer: 1_048_576, encoding: "utf8" }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

export function findBin(command: string, explicit: string | undefined, env: Env, fallback: readonly string[] = []): string | undefined {
  if (explicit) return explicit;
  const paths = (env.PATH ?? "").split(delimiter).filter(Boolean).map((dir) => join(dir, command));
  return [...paths, ...fallback].find((path) => {
    try {
      accessSync(path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/** Whether a key configured for this URL may be sent to the domain. A lookalike host or plain HTTP does not count. */
export function onHttpsHost(url: unknown, domain: string): boolean {
  if (typeof url !== "string" || !URL.canParse(url)) return false;
  const { protocol, hostname } = new URL(url);
  return protocol === "https:" && (hostname === domain || hostname.endsWith(`.${domain}`));
}

export interface KeyOptions extends ProviderIO {
  allowCommandKey?: boolean;
}

/** Reads a configured key. A leading `!` runs the rest as a shell command, as Pi does. Failures carry no detail. */
export async function resolveKey(options: KeyOptions, value: unknown, signal?: AbortSignal): Promise<string | undefined> {
  if (typeof value !== "string" || (value.startsWith("!") && options.allowCommandKey === false)) return undefined;
  try {
    const key = value.startsWith("!")
      ? await runFile(options, "/bin/sh", ["-c", value.slice(1)], 3000, signal) : expandEnvIndirection(value, options.env);
    return key.trim() || undefined;
  } catch {
    return undefined;
  }
}

export async function getJson<T>(
  options: ProviderIO, url: string, headers: Record<string, string>, signal: AbortSignal,
  parse: (value: any) => T | QuotaFetchError, now = Date.now(),
): Promise<T | QuotaFetchError> {
  let response: Response;
  try {
    response = await (options.fetchImpl ?? fetch)(url, { method: "GET", headers, signal, redirect: "error" });
  } catch {
    return signal.aborted ? quotaError("timeout", "Quota request timed out.") : quotaError("network_error", "Quota request failed.");
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    return quotaError("http_error", `Quota endpoint returned HTTP ${response.status}.`,
      response.status === 429 ? parseStandardRateLimitHeaders(response.headers, now)?.retryAfterAt : undefined);
  }
  try {
    return parse(await response.json());
  } catch {
    return signal.aborted ? quotaError("timeout", "Quota response timed out.") : quotaError("invalid_response", "Quota response could not be parsed.");
  }
}
