import { join } from "node:path";
import type { Env } from "../config.ts";
import { createAgyQuotaAdapter } from "./agy.ts";
import type { AgyQuotaOptions } from "./agy.ts";
import { createClaudeQuotaAdapter } from "./claude.ts";
import type { ClaudeQuotaOptions } from "./claude.ts";
import { createCodexQuotaAdapter } from "./codex.ts";
import type { CodexQuotaOptions } from "./codex.ts";
import { createCommandCodeQuotaAdapter } from "./commandcode.ts";
import type { CommandCodeQuotaOptions } from "./commandcode.ts";
import { createOrcaAccountsQuotaAdapter } from "./orca-accounts.ts";
import type { OrcaAccountsQuotaOptions } from "./orca-accounts.ts";
import {
  DAY, HOUR, followingError, getJson, groupByAdapter, liveReset, onHttpsHost, providerHome, providerSignal, quotaError, readJson, reading,
  remainingAfterPercent, resolveKey, runFile,
} from "./provider-io.ts";
import type { KeyOptions, ProviderIO } from "./provider-io.ts";
import { copyQuotaSnapshot, isQuotaSnapshot } from "./types.ts";
import type { QuotaFetchContext, QuotaFetchError, QuotaFetchResult, QuotaSnapshot, QuotaSourceAdapter } from "./types.ts";

export { createAgyQuotaAdapter, createClaudeQuotaAdapter, createCodexQuotaAdapter };
export type { AgyQuotaOptions, ClaudeQuotaOptions, CodexQuotaOptions, ProviderIO };

export interface OpenCodeGoQuotaOptions extends KeyOptions {
  apiKey?: string;
  piModelsPath?: string;
}

export function createOpenCodeGoQuotaAdapter(options: OpenCodeGoQuotaOptions = {}): QuotaSourceAdapter {
  const provider = "opencode-go";
  return {
    id: "opencode-go-usage", providers: [provider], standard: "provider-api",
    async fetch(context) {
      if (context && !context.providers.includes(provider)) return {};
      const env = options.env ?? process.env;
      const home = providerHome(options);
      const path = join(env.XDG_DATA_HOME || join(home, ".local", "share"), "opencode", "auth.json");
      const own = options.apiKey || env.OPENCODE_API_KEY || readJson(path)?.[provider]?.key;
      const pi = readJson(options.piModelsPath ?? join(home, ".pi", "agent", "models.json"))?.providers?.[provider];
      const piKey = pi?.baseUrl === undefined || onHttpsHost(pi.baseUrl, "opencode.ai") ? pi?.apiKey : undefined;
      const token = typeof own === "string" && own.trim() ? own : await resolveKey(options, piKey, context?.signal);
      if (!token) return { [provider]: quotaError("unavailable", "OpenCode Go API key is unavailable.") };
      const result = await getJson(options, "https://opencode.ai/zen/go/v1/usage",
        { Authorization: `Bearer ${token}`, Accept: "application/json" }, providerSignal(10_000, context), (value) => {
          const now = context?.now ?? Date.now();
          const usage = value?.usage ?? value;
          const windows = Object.entries({ rolling: 5 * HOUR, weekly: 7 * DAY, monthly: 30 * DAY }).flatMap(([id, durationMs]) => {
            const raw = usage?.[id];
            const remaining = remainingAfterPercent(raw?.percent ?? raw?.used_percent ?? raw?.utilization);
            return remaining === undefined ? [] : [{ id, remaining, durationMs, resetsAt: liveReset(raw?.resetsAt ?? raw?.resets_at, remaining, now) }];
          });
          return reading(windows, now);
        }, context?.now);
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

export function createFallbackQuotaAdapter(adapters: readonly QuotaSourceAdapter[], id = "fallback"): QuotaSourceAdapter {
  const providers = [...new Set(adapters.flatMap((adapter) => [...adapter.providers]))];
  return {
    id, providers, standard: "custom",
    async fetch(context = { providers, now: Date.now() }) {
      const readings = new Map<string, QuotaSnapshot>();
      const errors = new Map<string, QuotaFetchError>();
      const fail = (provider: string, error: QuotaFetchError) => errors.set(provider, followingError(errors.get(provider), error));
      for (let level = 0; !context.signal?.aborted; level++) {
        const groups = groupByAdapter(context.providers.filter((provider) => !readings.has(provider)),
          (provider) => adapters.filter((adapter) => adapter.providers.includes(provider))[level]);
        if (!groups.size) break;
        await Promise.all([...groups].map(async ([adapter, pending]) => {
          try {
            const values = await adapter.fetch({ ...context, providers: pending });
            for (const provider of pending) {
              const value = values[provider];
              if (isQuotaSnapshot(value)) readings.set(provider, copyQuotaSnapshot(value));
              else if (value && "code" in value) fail(provider, value);
            }
          } catch {
            for (const provider of pending) fail(provider, quotaError("unavailable", "Quota adapter failed."));
          }
        }));
      }
      return Object.fromEntries([...errors, ...readings]);
    },
  };
}

export interface DefaultQuotaAdapterOptions extends ProviderIO {
  /** Reads every account Orca manages first. The single-account adapters stay as the fallback. */
  orcaAccounts?: boolean | OrcaAccountsQuotaOptions;
  claude?: ClaudeQuotaOptions;
  codex?: CodexQuotaOptions;
  agy?: AgyQuotaOptions;
  openCodeGo?: OpenCodeGoQuotaOptions;
  /** Its judge options name the Jev config whose Command Code judges get a quota reading. */
  commandCode?: CommandCodeQuotaOptions;
}

export function createDefaultQuotaAdapters(options: DefaultQuotaAdapterOptions = {}): QuotaSourceAdapter[] {
  const { orcaAccounts } = options;
  const accounts = [
    createClaudeQuotaAdapter({ ...options, ...options.claude }),
    createCodexQuotaAdapter({ ...options, ...options.codex }),
    createAgyQuotaAdapter({ ...options, ...options.agy }),
  ];
  const commandCode = createCommandCodeQuotaAdapter({ ...options, ...options.commandCode });
  const others = [createOpenCodeGoQuotaAdapter({ ...options, ...options.openCodeGo }), ...(commandCode.providers.length ? [commandCode] : [])];
  if (!orcaAccounts) return [...accounts, ...others];
  const orca = createOrcaAccountsQuotaAdapter({ ...options, ...(orcaAccounts === true ? undefined : orcaAccounts) });
  return [createFallbackQuotaAdapter([orca, ...accounts], "orca-accounts-fallback"), ...others];
}
