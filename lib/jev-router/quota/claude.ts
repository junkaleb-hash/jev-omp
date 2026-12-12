import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { DAY, HOUR, getJson, providerHome, providerSignal, quotaError, readJson, reading, remainingAfterPercent, runFile, timeMs } from "./provider-io.ts";
import type { ProviderIO } from "./provider-io.ts";
import type { QuotaSourceAdapter, QuotaWindow } from "./types.ts";

export interface ClaudeQuotaOptions extends ProviderIO {
  accessToken?: string;
  configDir?: string;
  orcaProfile?: boolean;
  platform?: NodeJS.Platform;
}

function activeProfile(home: string): string | undefined {
  const root = join(home, "Library", "Application Support", "orca", "claude-profiles");
  try {
    const value = readFileSync(join(root, "selected-host"), "utf8").trim();
    if (isAbsolute(value)) return value;
    if (/^[\w.-]+$/.test(value) && value !== ".." && value !== ".") return join(root, value);
    return undefined;
  } catch {
    return undefined;
  }
}

function credentialToken(value: any): string | undefined {
  const auth = value?.claudeAiOauth;
  const expiresAt = timeMs(auth?.expiresAt);
  if (expiresAt !== undefined && expiresAt <= Date.now()) return undefined;
  return typeof auth?.accessToken === "string" && auth.accessToken.trim() ? auth.accessToken.trim() : undefined;
}

async function accessToken(options: ClaudeQuotaOptions, signal: AbortSignal): Promise<string | undefined> {
  if (options.accessToken?.trim()) return options.accessToken.trim();
  const env = options.env ?? process.env;
  const home = providerHome(options);
  const defaultDir = join(home, ".claude");
  const selected = options.orcaProfile === false ? undefined : activeProfile(home);
  const dir = resolve(options.configDir || env.CLAUDE_CONFIG_DIR || selected || defaultDir).normalize("NFC");
  if ((options.platform ?? process.platform) === "darwin") {
    const hash = createHash("sha256").update(dir).digest("hex").slice(0, 8);
    const services = [`Claude Code-credentials-${hash}`];
    if (dir === resolve(defaultDir).normalize("NFC")) services.push("Claude Code-credentials");
    for (const service of services) {
      try {
        const stdout = await runFile(options, "security", ["find-generic-password", "-s", service, "-w"], 2000, signal);
        const token = credentialToken(JSON.parse(stdout));
        if (token) return token;
      } catch {
        // A missing Keychain item can still have a file-based credential.
      }
    }
  }
  return credentialToken(readJson(join(dir, ".credentials.json")));
}

function parseUsage(value: any, now: number) {
  const windows: QuotaWindow[] = [];
  const add = (id: string, raw: any, durationMs: number, scope?: string) => {
    const remaining = remainingAfterPercent(raw?.utilization ?? raw?.percent ?? raw?.used_percent);
    if (remaining === undefined && !raw?.locked_reason) return;
    windows.push({
      id, durationMs, scope, remaining: raw?.locked_reason ? 0 : remaining!,
      resetsAt: timeMs(raw?.resets_at ?? raw?.resetsAt),
    });
  };
  add("five_hour", value?.five_hour, 5 * HOUR);
  add("seven_day", value?.seven_day, 7 * DAY);
  for (const raw of Array.isArray(value?.limits) ? value.limits : []) {
    const kind = raw?.kind;
    if (kind !== "session" && kind !== "weekly_all" && kind !== "weekly_scoped") continue;
    const model = raw?.scope?.model;
    const name = typeof raw?.scope === "string" ? raw.scope : model?.id ?? model?.display_name ?? raw?.model;
    const cleaned = typeof name === "string" ? name.trim().toLowerCase().replace(/^claude[\s-]+/, "").replace(/-\d{8}$/, "").replace(/[\s.]+/g, "-") : "";
    const scope = kind === "weekly_scoped" && cleaned ? cleaned : undefined;
    const duration = kind === "session" ? 5 * HOUR : 7 * DAY;
    if ((kind === "session" && windows.some((w) => w.id === "five_hour"))
      || (kind === "weekly_all" && windows.some((w) => w.id === "seven_day"))
      || (kind === "weekly_scoped" && !scope)) continue;
    add(scope ? `weekly:${scope}` : kind === "session" ? "five_hour" : "seven_day", raw, duration, scope);
  }
  for (const scope of ["opus", "sonnet", "fable", "haiku"]) {
    if (!windows.some((window) => window.scope?.includes(scope))) add(`weekly:${scope}`, value?.[`seven_day_${scope}`], 7 * DAY, scope);
  }
  return reading(windows, now);
}

export function createClaudeQuotaAdapter(options: ClaudeQuotaOptions = {}): QuotaSourceAdapter {
  const provider = "anthropic";
  return {
    id: "claude-usage", providers: [provider], standard: "provider-api",
    async fetch(context) {
      if (context && !context.providers.includes(provider)) return {};
      const signal = providerSignal(10_000, context);
      const token = await accessToken(options, signal);
      return { [provider]: token
        ? await getJson(options, "https://api.anthropic.com/api/oauth/usage", {
          Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20", "User-Agent": "claude-code/2.1.0",
        }, signal, (value) => parseUsage(value, context?.now ?? Date.now()), context?.now)
        : quotaError(signal.aborted ? "timeout" : "unavailable", "Claude OAuth credential is unavailable.") };
    },
  };
}
