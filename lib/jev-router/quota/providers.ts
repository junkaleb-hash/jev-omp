import { join } from "node:path";
import type { Env } from "../config.ts";
import { createAgyQuotaAdapter } from "./agy.ts";
import type { AgyQuotaOptions } from "./agy.ts";
import { createClaudeQuotaAdapter } from "./claude.ts";
import type { ClaudeQuotaOptions } from "./claude.ts";
import { createCodexQuotaAdapter } from "./codex.ts";
import type { CodexQuotaOptions } from "./codex.ts";
import { DAY, HOUR, getJson, providerHome, providerSignal, quotaError, readJson, reading, remainingAfterPercent, runFile, timeMs } from "./provider-io.ts";
import type { ProviderIO } from "./provider-io.ts";
import { copyQuotaSnapshot, isQuotaSnapshot } from "./types.ts";
import type { QuotaFetchContext, QuotaFetchResult, QuotaSnapshot, QuotaSourceAdapter } from "./types.ts";

export { createAgyQuotaAdapter, createClaudeQuotaAdapter, createCodexQuotaAdapter };
export type { AgyQuotaOptions, ClaudeQuotaOptions, CodexQuotaOptions, ProviderIO };

export interface OpenCodeGoQuotaOptions extends ProviderIO {
  apiKey?: string;
}

export function createOpenCodeGoQuotaAdapter(options: OpenCodeGoQuotaOptions = {}): QuotaSourceAdapter {
  const provider = "opencode-go";
  return {
    id: "opencode-go-usage", providers: [provider], standard: "provider-api",
    async fetch(context) {
      if (context && !context.providers.includes(provider)) return {};
      const env = options.env ?? process.env;
      const path = join(env.XDG_DATA_HOME || join(providerHome(options), ".local", "share"), "opencode", "auth.json");
      const token = options.apiKey || env.OPENCODE_API_KEY || readJson(path)?.[provider]?.key;
      if (typeof token !== "string" || !token.trim()) return { [provider]: quotaError("unavailable", "OpenCode Go API key is unavailable.") };
      const result = await getJson(options, "https://opencode.ai/zen/go/v1/usage",
        { Authorization: `Bearer ${token}`, Accept: "application/json" }, providerSignal(10_000, context), (value) => {
          const usage = value?.usage ?? value;
          const windows = Object.entries({ rolling: 5 * HOUR, weekly: 7 * DAY, monthly: 30 * DAY }).flatMap(([id, durationMs]) => {
            const raw = usage?.[id];
            const remaining = remainingAfterPercent(raw?.percent ?? raw?.used_percent ?? raw?.utilization);
            return remaining === undefined ? [] : [{ id, remaining, durationMs, resetsAt: timeMs(raw?.resetsAt ?? raw?.resets_at) }];
          });
          return reading(windows, context?.now ?? Date.now());
        });
      return { [provider]: result };
    },
  };
}

function validReadings(value: unknown, providers: Iterable<string>): QuotaFetchResult {
  const result: QuotaFetchResult = Object.create(null);
  if (!value || typeof value !== "object") return result;
  const map = value as Record<string, unknown>;
  for (const provider of providers) {
    const raw = Object.hasOwn(map, provider) ? map[provider] : undefined;
    const candidate = isQuotaSnapshot(raw)
      ? raw
      : raw && typeof raw === "object" && "snapshot" in raw ? (raw as { snapshot?: unknown }).snapshot : undefined;
    if (isQuotaSnapshot(candidate)) result[provider] = copyQuotaSnapshot(candidate);
  }
  return result;
}

export function createStaticQuotaAdapter(snapshots: Readonly<Record<string, QuotaSnapshot>>, id = "static"): QuotaSourceAdapter {
  const providers = Object.keys(snapshots);
  return { id, providers, standard: "custom", fetch: (context) => validReadings(snapshots, context?.providers ?? providers) };
}

export function createJsonFileQuotaAdapter(options: { filePath: string; providers: readonly string[]; id?: string }): QuotaSourceAdapter {
  const { filePath, providers, id = "json-file" } = options;
  return {
    id, providers, standard: "custom",
    fetch(context) {
      const value = readJson(filePath);
      return validReadings(value?.byPool ?? value, context?.providers ?? providers);
    },
  };
}

export interface CommandQuotaOptions extends ProviderIO {
  id: string;
  providers: readonly string[];
  command: string;
  args: readonly string[];
  env?: Env;
  timeoutMs?: number;
  parse: (stdout: string, context: QuotaFetchContext) => QuotaFetchResult;
}

export function createCommandQuotaAdapter(options: CommandQuotaOptions): QuotaSourceAdapter {
  const { id, providers, command, args, timeoutMs = 10_000, parse } = options;
  return {
    id, providers, standard: "custom",
    async fetch(context = { providers, now: Date.now() }) {
      try {
        const output = await runFile(options, command, args, timeoutMs, context.signal);
        return validReadings(parse(output, context), context.providers);
      } catch (error) {
        const timeout = context.signal?.aborted || (error as { killed?: boolean })?.killed === true;
        return Object.fromEntries(context.providers.map((provider) => [provider, quotaError(timeout ? "timeout" : "unavailable", "Quota command failed.")]));
      }
    },
  };
}

export function createFallbackQuotaAdapter(adapters: readonly QuotaSourceAdapter[]): QuotaSourceAdapter {
  const providers = [...new Set(adapters.flatMap((adapter) => [...adapter.providers]))];
  return {
    id: "fallback", providers, standard: "custom",
    async fetch(context = { providers, now: Date.now() }) {
      const result: QuotaFetchResult = Object.create(null);
      for (const adapter of adapters) {
        if (context.signal?.aborted) break;
        const pending = context.providers.filter((provider) => adapter.providers.includes(provider) && !isQuotaSnapshot(result[provider]));
        if (!pending.length) continue;
        try {
          const values = await adapter.fetch({ ...context, providers: pending });
          for (const provider of pending) {
            const value = values[provider];
            if (isQuotaSnapshot(value)) result[provider] = copyQuotaSnapshot(value);
            else if (value?.code) result[provider] = quotaError(value.code, "Quota adapter did not return a valid snapshot.");
          }
        } catch {
          for (const provider of pending) result[provider] = quotaError("unavailable", "Quota adapter failed.");
        }
      }
      return result;
    },
  };
}

export interface DefaultQuotaAdapterOptions extends ProviderIO {
  claude?: ClaudeQuotaOptions;
  codex?: CodexQuotaOptions;
  agy?: AgyQuotaOptions;
  openCodeGo?: OpenCodeGoQuotaOptions;
}

export function createDefaultQuotaAdapters(options: DefaultQuotaAdapterOptions = {}): QuotaSourceAdapter[] {
  return [
    createClaudeQuotaAdapter({ ...options, ...options.claude }),
    createCodexQuotaAdapter({ ...options, ...options.codex }),
    createAgyQuotaAdapter({ ...options, ...options.agy }),
    createOpenCodeGoQuotaAdapter({ ...options, ...options.openCodeGo }),
  ];
}
