import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { JudgeEndpoint, RouterHealth } from "./types.ts";

export type Env = Record<string, string | undefined>;
export type JudgeConfig = Omit<JudgeEndpoint, "apiKey"> & { apiKey?: string };
export interface JudgeConfigOptions {
  judges?: readonly JudgeConfig[];
  configPath?: string;
  configDir?: string;
  env?: Env;
}
export interface ResolvedJudgeConfig {
  activeJudges: JudgeEndpoint[];
  unconfiguredJudges: RouterHealth["unconfiguredJudges"];
  configPathUsed: string | null;
  configError: string | null;
}

export function normalizeSystemOneUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Judge URL must use HTTP(S) without embedded credentials.");
  }
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith("/systemone") ? path : `${path}${path.endsWith("/v1") ? "" : "/v1"}/systemone`;
  url.hash = "";
  return url.toString();
}

export function expandEnvIndirection(value: string, env: Env = process.env): string {
  return value.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (_, braced, bare) => env[braced ?? bare] ?? "");
}

const commandKeys = new Map<string, string>();

/**
 * A judge key as written in the config: `${VAR}` or `$VAR` reads the environment, and a leading `!` runs the rest as a
 * shell command and uses its output, as Pi does, so the key can stay in a keychain or another tool's credential file.
 * A command's key is kept for the life of the process. A failing command yields no key and never surfaces its output.
 */
export function resolveApiKey(value: string | undefined, env: Env = process.env): string {
  const raw = value ?? "";
  if (!raw.startsWith("!")) return expandEnvIndirection(raw, env).trim();
  const command = raw.slice(1).trim();
  const known = commandKeys.get(command);
  if (!command || known !== undefined) return known ?? "";
  try {
    const key = execFileSync("/bin/sh", ["-c", command], {
      env, encoding: "utf8", timeout: 5000, maxBuffer: 65_536, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (key) commandKeys.set(command, key);
    return key;
  } catch {
    return "";
  }
}

export function redactSecrets(text: string, secrets: readonly string[]): string {
  let safe = text;
  for (const secret of [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length)) {
    safe = safe.replaceAll(secret, "[REDACTED]").replaceAll(encodeURIComponent(secret), "[REDACTED]");
  }
  return safe.replace(/\bBearer\s+(?!\[REDACTED\])[^\s,;"']+/gi, "Bearer [REDACTED]");
}

export function publicJudgeUrl(value: string): string {
  try {
    const url = new URL(value);
    return url.origin + url.pathname;
  } catch {
    return "";
  }
}

export function defaultConfigPath(env: Env = process.env): string {
  return env.JEV_CONFIG_PATH || join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config"), "jev", "config.json");
}

function envJudges(env: Env): JudgeConfig[] {
  const judges = [
    { name: "commandcode", label: "Command Code", url: env.COMMANDCODE_BASE_URL || "https://api.commandcode.ai/provider/v1/systemone", model: "typesafe/jev-1.14.0", apiKey: env.COMMANDCODE_API_KEY, keySource: "COMMANDCODE_API_KEY" },
    { name: "typesafe", label: "TypeSafe", url: env.TYPESAFE_BASE_URL || "https://api.typesafe.ai/v1/systemone", model: "jev-1.14.0", apiKey: env.TYPESAFE_API_KEY, keySource: "TYPESAFE_API_KEY" },
  ];
  if (env.JEV_URL && env.JEV_API_KEY) {
    judges.push({ name: "custom", label: "Custom", url: env.JEV_URL, model: env.JEV_MODEL || "jev-1.14.0", apiKey: env.JEV_API_KEY, keySource: "JEV_API_KEY" });
  }
  return judges;
}

function isJudgeConfig(value: unknown): value is JudgeConfig {
  if (!value || typeof value !== "object") return false;
  const judge = value as Record<string, unknown>;
  return ["name", "url", "model"].every((field) => typeof judge[field] === "string" && judge[field].length > 0)
    && ["label", "apiKey", "keySource", "urlSource"].every((field) => judge[field] === undefined || typeof judge[field] === "string");
}

export function resolveJudgeConfig(options: JudgeConfigOptions = {}): ResolvedJudgeConfig {
  const env = options.env ?? process.env;
  const result: ResolvedJudgeConfig = {
    activeJudges: [], unconfiguredJudges: [], configPathUsed: null, configError: null,
  };
  let judges = options.judges;
  if (judges === undefined) {
    const paths = [...new Set([
      options.configPath, env.JEV_CONFIG_PATH, options.configDir && join(options.configDir, "jev.json"),
      defaultConfigPath({ ...env, JEV_CONFIG_PATH: undefined }),
    ].filter((path): path is string => !!path))];
    for (const path of paths) {
      try {
        const data = JSON.parse(readFileSync(path, "utf8"));
        result.configPathUsed = path;
        const list = Array.isArray(data) ? data : data?.judges;
        if (!Array.isArray(list) || !list.every(isJudgeConfig)) {
          result.configError = "Judge config must contain a valid judges array.";
          judges = [];
        } else {
          judges = list;
        }
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT" && path !== options.configPath) continue;
        result.configPathUsed = path;
        result.configError = "Judge config could not be read or parsed.";
        judges = [];
        break;
      }
    }
  }
  const configured = judges ?? envJudges(env);
  const keys = new Map(configured.filter(isJudgeConfig).map((judge) => [judge, resolveApiKey(judge.apiKey, env)]));
  const secrets = [...keys.values()].filter(Boolean);
  for (const input of configured) {
    if (!isJudgeConfig(input)) {
      result.configError = "Judge config contains an invalid endpoint.";
      continue;
    }
    const apiKey = keys.get(input) ?? "";
    const name = redactSecrets(input.name, secrets);
    const label = redactSecrets(input.label ?? input.name, secrets);
    const model = expandEnvIndirection(input.model, env).trim();
    let url = "";
    try {
      url = normalizeSystemOneUrl(expandEnvIndirection(input.url, env));
    } catch {
      // Invalid endpoints are reported without exposing input.
    }
    if (url && model && apiKey) {
      result.activeJudges.push({ ...input, url, name, label, model, apiKey });
    } else {
      result.unconfiguredJudges.push({
        name, label, url: redactSecrets(publicJudgeUrl(url), secrets), model: redactSecrets(model, secrets),
        reason: !url || !model ? "Invalid judge URL or model." : "Missing API key.",
      });
    }
  }
  return result;
}

export function writeSampleConfig(path: string, options: { force?: boolean } = {}): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const sample = { judges: [{
    name: "commandcode", url: "https://api.commandcode.ai/provider/v1/systemone",
    model: "typesafe/jev-1.14.0", apiKey: "${COMMANDCODE_API_KEY}",
  }] };
  writeFileSync(path, JSON.stringify(sample, null, 2) + "\n", { flag: options.force ? "w" : "wx", mode: 0o600 });
}
