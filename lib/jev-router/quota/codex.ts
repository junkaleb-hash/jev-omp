import { spawn } from "node:child_process";
import { join } from "node:path";
import { findBin, getJson, providerHome, providerSignal, quotaError, readJson, reading, remainingAfterPercent, timeMs } from "./provider-io.ts";
import type { ProviderIO } from "./provider-io.ts";
import { isQuotaSnapshot } from "./types.ts";
import type { QuotaFetchContext, QuotaFetchError, QuotaSnapshot, QuotaSourceAdapter, QuotaWindow } from "./types.ts";

export interface CodexQuotaOptions extends ProviderIO {
  bin?: string;
  codexHome?: string;
  mode?: "auto" | "rpc" | "http";
}

function windowsOf(value: any, scope?: string): QuotaWindow[] {
  return (["primary", "secondary"] as const).flatMap((id) => {
    const window = value?.[id] ?? value?.[`${id}_window`];
    const remaining = remainingAfterPercent(window?.usedPercent ?? window?.used_percent);
    if (remaining === undefined) return [];
    const duration = typeof window.windowDurationMins === "number" ? window.windowDurationMins * 60_000 : window.limit_window_seconds * 1000;
    return [{
      id: scope ? `${scope}:${id}` : id, remaining, durationMs: duration > 0 && Number.isFinite(duration) ? duration : undefined,
      resetsAt: timeMs(window.resetsAt ?? window.reset_at ?? window.resets_at), scope,
    }];
  });
}

function rpcRead(options: CodexQuotaOptions, bin: string, signal: AbortSignal): Promise<any> {
  const launch = options.spawnImpl ?? spawn;
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const child = launch(bin, ["-c", "approval_policy=never", "-c", "features.plugins=false", "app-server"], {
      env: options.env, stdio: ["pipe", "pipe", "ignore"],
    });
    let buffer = "";
    let initialized = false;
    let settled = false;
    const finish = (error?: Error, result?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      child.kill();
      if (error) reject(error);
      else resolve(result);
    };
    const abort = () => finish(new Error("Codex quota RPC timed out."));
    const timer = setTimeout(abort, 8000);
    const send = (message: object) => {
      if (!settled) child.stdin?.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
    };
    signal.addEventListener("abort", abort, { once: true });
    child.on("error", () => finish(new Error("Codex app-server could not start.")));
    child.on("close", () => finish(new Error("Codex app-server closed before returning quota.")));
    child.stdin?.on("error", () => finish(new Error("Codex app-server input closed.")));
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (settled) return;
      buffer += chunk;
      if (buffer.length > 1_048_576) {
        finish(new Error("Codex app-server output exceeded the quota response limit."));
        return;
      }
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message?.id === 1 && !initialized) {
          if (message.error) { finish(new Error("Codex app-server initialization failed.")); return; }
          initialized = true;
          send({ method: "initialized" });
          send({ id: 2, method: "account/rateLimits/read" });
        } else if (message?.id === 2 && initialized) {
          if (message.error) finish(new Error("Codex app-server quota request failed."));
          else finish(undefined, message.result);
          return;
        }
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "jev-router", version: "0.1.0" } } });
    if (signal.aborted) abort();
  });
}

async function rpcQuota(options: CodexQuotaOptions, context?: QuotaFetchContext): Promise<QuotaSnapshot | QuotaFetchError> {
  const env = options.env ?? process.env;
  const bin = findBin("codex", options.bin || env.JEV_CODEX_BIN, env);
  if (!bin) return quotaError("unavailable", "Codex CLI is unavailable.");
  const signal = providerSignal(8000, context);
  try {
    const value = await rpcRead(options, bin, signal);
    const windows = windowsOf(value?.rateLimits ?? value?.rateLimitsByLimitId?.codex ?? value);
    if (!windows.length) windows.push(...windowsOf(value?.rateLimitsByLimitId?.codex));
    return reading(windows, context?.now ?? Date.now());
  } catch {
    return signal.aborted ? quotaError("timeout", "Codex quota RPC timed out.") : quotaError("unavailable", "Codex quota RPC failed.");
  }
}

async function httpQuota(options: CodexQuotaOptions, context?: QuotaFetchContext): Promise<QuotaSnapshot | QuotaFetchError> {
  const env = options.env ?? process.env;
  const home = options.codexHome || env.CODEX_HOME || join(providerHome(options), ".codex");
  const tokens = readJson(join(home, "auth.json"))?.tokens;
  if (typeof tokens?.access_token !== "string" || !tokens.access_token.trim()) return quotaError("unavailable", "Codex OAuth credential is unavailable.");
  const headers: Record<string, string> = {
    Authorization: `Bearer ${tokens.access_token}`, Accept: "application/json", "User-Agent": "codex-cli", Originator: "codex_cli_rs",
  };
  if (typeof tokens.account_id === "string") headers["ChatGPT-Account-Id"] = tokens.account_id;
  return getJson(options, "https://chatgpt.com/backend-api/wham/usage", headers, providerSignal(10_000, context),
    (value) => reading(windowsOf(value?.rate_limit), context?.now ?? Date.now()), context?.now);
}

export function createCodexQuotaAdapter(options: CodexQuotaOptions = {}): QuotaSourceAdapter {
  const provider = "openai-codex";
  return {
    id: "codex-usage", providers: [provider], standard: "provider-cli",
    async fetch(context) {
      if (context && !context.providers.includes(provider)) return {};
      if (options.mode !== "http") {
        const env = options.env ?? process.env;
        const rpcOptions = options.codexHome ? { ...options, env: { ...env, CODEX_HOME: options.codexHome } } : options;
        const rpc = await rpcQuota(rpcOptions, context);
        if (options.mode === "rpc" || isQuotaSnapshot(rpc) || context?.signal?.aborted) return { [provider]: rpc };
        const http = await httpQuota(options, context);
        return { [provider]: "code" in http && http.code === "unavailable" && rpc.code !== "unavailable" ? rpc : http };
      }
      return { [provider]: await httpQuota(options, context) };
    },
  };
}
