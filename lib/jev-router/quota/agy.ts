import { statSync } from "node:fs";
import { join } from "node:path";
import { DAY, HOUR, findBin, providerHome, providerSignal, quotaError, reading, runFile, timeMs } from "./provider-io.ts";
import type { ProviderIO } from "./provider-io.ts";
import type { QuotaSourceAdapter, QuotaWindow } from "./types.ts";

export interface AgyQuotaOptions extends ProviderIO {
  bin?: string;
}

const versions = new Map<string, { signature: string; supported: boolean }>();
const durations: Record<string, number> = { "5h": 5 * HOUR, weekly: 7 * DAY, "7d": 7 * DAY };

async function supported(options: AgyQuotaOptions, bin: string, signal?: AbortSignal): Promise<boolean> {
  let signature: string | undefined;
  try {
    const stat = statSync(bin);
    signature = `${stat.mtimeMs}:${stat.size}`;
  } catch {
    // The child process still reports unavailable binaries.
  }
  const cached = versions.get(bin);
  if (signature && cached?.signature === signature && !options.execFileImpl) return cached.supported;
  const version = await runFile(options, bin, ["--version"], 5000, signal);
  const match = version.trim().match(/\b(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?\b/);
  if (!match) return false;
  const [, major, minor, patch, prerelease] = match;
  const ok = Number(major) > 1 || (Number(major) === 1
    && (Number(minor) > 1 || (Number(minor) === 1 && (Number(patch) > 11 || (Number(patch) === 11 && !prerelease)))));
  if (signature && !options.execFileImpl) versions.set(bin, { signature, supported: ok });
  return ok;
}

function parseUsage(stdout: string, now: number) {
  for (const line of stdout.split(/\r?\n/)) {
    let output;
    try { output = JSON.parse(line); } catch { continue; }
    if (output?.command?.name !== "usage") continue;
    if (output.status !== "SUCCESS") return quotaError("invalid_response", "Antigravity usage command did not succeed.");
    const turns = [output.stats?.num_turns, output.num_turns, output.command.num_turns, output.command.data?.num_turns];
    if (turns.some((count) => Number(count) > 0)) {
      return quotaError("invalid_response", "Antigravity usage command reported billable turns.");
    }
    const windows: QuotaWindow[] = [];
    const groups = output.command.data?.groups;
    for (const group of Array.isArray(groups) ? groups : []) {
      for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
        if (bucket?.disabled === true || typeof bucket?.id !== "string") continue;
        const scope = bucket.id.startsWith("gemini-") ? "gemini" : bucket.id.startsWith("3p-") ? "3p" : undefined;
        const durationMs = Object.hasOwn(durations, bucket.window) ? durations[bucket.window] : undefined;
        const fraction = bucket.remaining_fraction;
        if (scope && durationMs && typeof fraction === "number" && Number.isFinite(fraction)) {
          windows.push({ id: bucket.id, scope, durationMs, remaining: Math.max(0, Math.min(1, fraction)), resetsAt: timeMs(bucket.reset_time) });
        }
      }
    }
    return reading(windows, now);
  }
  return quotaError("invalid_response", "Antigravity did not return a usage envelope.");
}

export function createAgyQuotaAdapter(options: AgyQuotaOptions = {}): QuotaSourceAdapter {
  const provider = "antigravity-cli";
  return {
    id: "agy-usage", providers: [provider], standard: "provider-cli",
    async fetch(context) {
      if (context && !context.providers.includes(provider)) return {};
      const env = options.env ?? process.env;
      const home = providerHome(options);
      const bin = findBin("agy", options.bin || env.JEV_AGY_BIN, env, [join(home, ".local", "bin", "agy"), "/opt/homebrew/bin/agy"]);
      if (!bin) return { [provider]: quotaError("unavailable", "Antigravity CLI is unavailable.") };
      const execOptions = { ...options, env: { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" } };
      try {
        if (!await supported(execOptions, bin, context?.signal)) {
          return { [provider]: quotaError("unavailable", "Antigravity CLI 1.1.11 or later is required for safe quota reads.") };
        }
        const stdout = await runFile(execOptions, bin, ["-p", "/usage", "--output-format", "json", "--print-timeout", "20s"], 30_000, context?.signal);
        return { [provider]: parseUsage(stdout, context?.now ?? Date.now()) };
      } catch (error) {
        const timeout = context?.signal?.aborted || (error as { killed?: boolean })?.killed === true;
        return { [provider]: quotaError(timeout ? "timeout" : "unavailable", timeout ? "Antigravity quota command timed out." : "Antigravity quota command failed.") };
      }
    },
  };
}
