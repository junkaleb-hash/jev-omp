import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { execFile, spawn } from "node:child_process";
import { createJevRouter } from "../router.ts";
import { fixtureDir, mockFetch } from "../test-fixtures.ts";
import {
  createAgyQuotaAdapter, createClaudeQuotaAdapter, createCodexQuotaAdapter, createCommandQuotaAdapter,
  createDefaultQuotaAdapters, createFallbackQuotaAdapter, createOpenCodeGoQuotaAdapter, createStaticQuotaAdapter, isQuotaSnapshot,
} from "./index.ts";
import type { DefaultQuotaAdapterOptions, OpenCodeGoQuotaOptions, QuotaFetchResult, QuotaSnapshot, QuotaSourceAdapter } from "./index.ts";

const now = 1_814_000_000_000;
function from(result: QuotaFetchResult, provider: string): QuotaSnapshot {
  const value = result[provider];
  assert.ok(isQuotaSnapshot(value), JSON.stringify(value));
  return value;
}
const exec = (fn: (file: string, args: string[], options: any) => string) =>
  ((file: string, args: string[], options: any, callback: (error: Error | null, out: string) => void) => {
    try { callback(null, fn(file, args, options)); } catch (error) { callback(error as Error, ""); }
  }) as typeof execFile;

test("Claude reads selected-profile Keychain credentials and parses scoped windows", async (t) => {
  const home = fixtureDir(t);
  const root = join(home, "Library", "Application Support", "orca", "claude-profiles");
  const configDir = join(root, "team");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "selected-host"), configDir);
  const expected = createHash("sha256").update(configDir.normalize("NFC")).digest("hex").slice(0, 8);
  const calls: string[][] = [];
  const adapter = createClaudeQuotaAdapter({
    homedir: () => home, env: {}, platform: "darwin",
    execFileImpl: exec((file, args) => {
      calls.push([file, ...args]);
      return JSON.stringify({ claudeAiOauth: { accessToken: "fixture-claude" } });
    }),
    fetchImpl: mockFetch((url, init) => {
      assert.equal(url, "https://api.anthropic.com/api/oauth/usage");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), "Bearer fixture-claude");
      assert.equal(headers.get("anthropic-beta"), "oauth-2025-04-20");
      return Response.json({
        five_hour: { utilization: 25, resets_at: new Date(now + 1000).toISOString() },
        seven_day: { utilization: 50 },
        limits: [{ kind: "weekly_scoped", percent: 80, scope: { model: { display_name: "Opus" } } }],
      });
    }),
  });
  const result = from(await adapter.fetch({ providers: ["anthropic"], now }), "anthropic");
  assert.deepEqual(calls, [["security", "find-generic-password", "-s", `Claude Code-credentials-${expected}`, "-w"]]);
  assert.deepEqual(result.windows.map(({ id, remaining }) => [id, Math.round(remaining * 100)]), [["five_hour", 75], ["seven_day", 50], ["weekly:opus", 20]]);
  assert.equal(result.windows[2].scope, "opus");
});

test("Claude falls back to file credentials and does not send expired tokens", async (t) => {
  const dir = fixtureDir(t);
  const path = join(dir, ".credentials.json");
  writeFileSync(path, JSON.stringify({ claudeAiOauth: { accessToken: "fixture-claude", expiresAt: 1 } }));
  let calls = 0;
  const adapter = createClaudeQuotaAdapter({
    configDir: dir, platform: "darwin", execFileImpl: exec(() => { throw new Error("No Keychain item."); }),
    fetchImpl: mockFetch((_url, init) => {
      calls++;
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-claude");
      return Response.json({ five_hour: { utilization: 50 } });
    }),
  });
  assert.equal(isQuotaSnapshot((await adapter.fetch()).anthropic), false);
  assert.equal(calls, 0);
  writeFileSync(path, JSON.stringify({ claudeAiOauth: { accessToken: "fixture-claude" } }));
  assert.equal(from(await adapter.fetch(), "anthropic").windows[0].remaining, 0.5);
  assert.equal(calls, 1);
});

function rpcMock(messages: any[], fail = false) {
  let exited = false;
  const spawnImpl = ((file: string, args: string[]) => {
    assert.equal(file, "/fixture/codex");
    assert.deepEqual(args, ["-c", "approval_policy=never", "-c", "features.plugins=false", "app-server"]);
    let read: (data: string) => void;
    return {
      on() {},
      kill() { exited = true; },
      stdout: { setEncoding() {}, on(_event: string, handler: typeof read) { read = handler; } },
      stdin: { on() {}, write(data: string) {
        const input = JSON.parse(data);
        messages.push(input);
        if (!input.id) return;
        const result = input.id === 1 ? {} : { rateLimits: {
          primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: now / 1000 },
          secondary: { usedPercent: 35, windowDurationMins: 10_080, resetsAt: now / 1000 + 1800 },
        } };
        const output = JSON.stringify(input.id === 2 && fail ? { id: input.id, error: {} } : { id: input.id, result }) + "\n";
        queueMicrotask(() => {
          read(output.slice(0, 7));
          read(output.slice(7));
        });
      } },
    };
  }) as unknown as typeof spawn;
  return { spawnImpl, isExited: () => exited };
}

test("Codex uses the documented JSON-RPC handshake and cleans up its child", async () => {
  const messages: any[] = [];
  const mock = rpcMock(messages);
  const rpc = createCodexQuotaAdapter({ mode: "rpc", bin: "/fixture/codex", spawnImpl: mock.spawnImpl });
  const result = from(await rpc.fetch({ providers: ["openai-codex"], now }), "openai-codex");
  assert.deepEqual(messages.map((value) => value.method), ["initialize", "initialized", "account/rateLimits/read"]);
  assert.ok(messages.every((value) => value.jsonrpc === "2.0"));
  assert.equal(result.windows[0].durationMs, 5 * 3_600_000);
  assert.equal(result.windows[0].resetsAt, now);
  assert.equal(result.windows[1].remaining, 0.65);
  assert.equal(mock.isExited(), true);
});

test("Codex auto tries account HTTP after RPC failure and parses its window units", async (t) => {
  const codexHome = fixtureDir(t);
  writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ tokens: { access_token: "fixture-codex", account_id: "fixture-account" } }));
  const adapter = createCodexQuotaAdapter({
    codexHome, bin: "/fixture/codex", spawnImpl: rpcMock([], true).spawnImpl,
    fetchImpl: mockFetch((url, init) => {
      const headers = new Headers(init?.headers);
      assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
      assert.equal(headers.get("Authorization"), "Bearer fixture-codex");
      assert.equal(headers.get("ChatGPT-Account-Id"), "fixture-account");
      return Response.json({ rate_limit: { primary_window: { used_percent: 75, limit_window_seconds: 18_000, reset_at: now / 1000 } } });
    }),
  });
  const result = from(await adapter.fetch(), "openai-codex");
  assert.equal(result.windows[0].remaining, 0.25);
  assert.equal(result.windows[0].durationMs, 18_000_000);
  assert.equal(result.windows[0].resetsAt, now);
});

const agyUsage = (turns: number) => JSON.stringify({
  status: "SUCCESS", stats: { num_turns: turns }, command: { name: "usage", data: { groups: [{ buckets: [
    { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.7 },
    { id: "3p-short", window: "5h", remaining_fraction: 0.2 },
    { id: "3p-disabled", window: "weekly", remaining_fraction: 0, disabled: true },
  ] }] } },
});

test("Antigravity version gate prevents potentially billable invocations", async () => {
  const calls: string[][] = [];
  const old = createAgyQuotaAdapter({
    bin: "/fixture/agy", execFileImpl: exec((_file, args) => { calls.push(args); return "agy version 1.1.10"; }),
  });
  assert.equal(isQuotaSnapshot((await old.fetch())["antigravity-cli"]), false);
  assert.deepEqual(calls, [["--version"]]);
});

test("Antigravity scans usage envelope, skips disabled buckets, and rejects billable turns", async () => {
  for (const turns of [0, 1]) {
    const commands: string[][] = [];
    const adapter = createAgyQuotaAdapter({
      bin: "/fixture/agy",
      execFileImpl: exec((_file, args, options) => {
        commands.push(args);
        if (args[0] === "--version") return "agy version 1.1.11";
        assert.equal(options.timeout, 30_000);
        assert.equal(options.env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
        return `plain logs\n{"message":"other json"}\n${agyUsage(turns)}\n`;
      }),
    });
    const value = await adapter.fetch({ providers: ["antigravity-cli"], now });
    assert.deepEqual(commands, [["--version"], ["-p", "/usage", "--output-format", "json", "--print-timeout", "20s"]]);
    if (turns === 0) {
      assert.deepEqual(from(value, "antigravity-cli").windows.map((w) => w.scope), ["gemini", "3p"]);
    } else {
      const error = value["antigravity-cli"];
      assert.ok(error && "code" in error);
      assert.match(error.message, /billable turns/);
    }
  }
});

test("OpenCode Go adapts rolling, weekly, and monthly windows", async () => {
  const adapter = createOpenCodeGoQuotaAdapter({
    env: { OPENCODE_API_KEY: "fixture-go" },
    fetchImpl: mockFetch((url, init) => {
      assert.equal(url, "https://opencode.ai/zen/go/v1/usage");
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-go");
      return Response.json({ usage: { rolling: { percent: 20 }, weekly: { percent: 25 }, monthly: { percent: 40 } } });
    }),
  });
  const result = from(await adapter.fetch(), "opencode-go");
  assert.deepEqual(result.windows.map(({ id, remaining }) => [id, remaining]), [["rolling", 0.8], ["weekly", 0.75], ["monthly", 0.6]]);
});

test("command and fallback adapters select the first valid result for each provider", async () => {
  const snapshot = { fetchedAt: now, windows: [{ id: "quota", remaining: 0.8 }] };
  const command = createCommandQuotaAdapter({
    id: "external", providers: ["a", "b"], command: "quota-cli", args: ["--json"],
    execFileImpl: exec((file, args) => {
      assert.equal(file, "quota-cli");
      assert.deepEqual(args, ["--json"]);
      return JSON.stringify({ a: snapshot, b: { windows: [] } });
    }),
    parse: (value) => JSON.parse(value),
  });
  const fallback = createFallbackQuotaAdapter([command, createStaticQuotaAdapter({ a: { ...snapshot, fetchedAt: 10 }, b: snapshot })]);
  const values = await fallback.fetch({ providers: ["a", "b"], now });
  assert.equal(from(values, "a").fetchedAt, now);
  assert.equal(from(values, "b").windows[0].remaining, 0.8);
  assert.deepEqual(createDefaultQuotaAdapters({ commandCode: { judges: [] } }).flatMap((adapter) => adapter.providers), ["anthropic", "openai-codex", "antigravity-cli", "opencode-go"]);
});

test("default adapters read Command Code quota for each Command Code judge in the Jev config", async (t) => {
  const dir = fixtureDir(t);
  const configPath = join(dir, "jev.json");
  const judge = (name: string, url: string, apiKey: string) => ({ name, url, model: "typesafe/jev-1.14.0", apiKey });
  writeFileSync(configPath, JSON.stringify({ judges: [
    judge("commandcode", "https://api.commandcode.ai/provider/v1/systemone", "fixture-cc-1"),
    judge("commandcode-2", "https://api.commandcode.ai/provider/v1/systemone", "fixture-cc-2"),
    judge("typesafe", "https://api.typesafe.ai/v1/systemone", "fixture-ts"),
  ] }));
  const keys: Record<string, string> = { "Bearer fixture-cc-1": "commandcode", "Bearer fixture-cc-2": "commandcode-2" };
  const left: Record<string, number> = { commandcode: 0, "commandcode-2": 21 };
  const fetchImpl = mockFetch((url, init) => {
    const pool = keys[new Headers(init?.headers).get("authorization") ?? ""];
    const path = new URL(String(url)).pathname;
    if (path === "/alpha/billing/credits") return Response.json({ credits: { monthlyCredits: left[pool] }, windowLimits: { limited: false } });
    return Response.json(path === "/alpha/usage/summary" ? { totalMonthlyCredits: 35 - left[pool] } : {});
  });
  const adapters = (configured: boolean, extra: DefaultQuotaAdapterOptions = {}) => createDefaultQuotaAdapters({
    env: { HOME: dir, XDG_CONFIG_HOME: join(dir, "absent") }, commandCode: { fetchImpl, configPath: configured ? configPath : undefined }, ...extra,
  });
  const ids = (configured: boolean, extra?: DefaultQuotaAdapterOptions) => adapters(configured, extra).map(({ id }) => id);
  assert.deepEqual(ids(false), ["claude-usage", "codex-usage", "agy-usage", "opencode-go-usage"]);
  assert.deepEqual(ids(true), ["claude-usage", "codex-usage", "agy-usage", "opencode-go-usage", "commandcode-usage"]);
  assert.deepEqual(ids(true, { orcaAccounts: true }), ["orca-accounts-fallback", "opencode-go-usage", "commandcode-usage"]);

  const commandCode = adapters(true).find(({ id }) => id === "commandcode-usage")!;
  assert.deepEqual(commandCode.providers, ["commandcode", "commandcode-2"]);
  const result = await commandCode.fetch({ providers: ["commandcode", "commandcode-2"], now });
  assert.deepEqual([from(result, "commandcode"), from(result, "commandcode-2")].map(({ windows }) => windows[0].remaining), [0, 0.6]);
});

test("a router's Jev configDir finds Command Code judges without becoming the Claude credentials directory", async (t) => {
  const home = fixtureDir(t);
  const jevDir = join(home, "jev");
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(jevDir);
  const credentials = (accessToken: string) => JSON.stringify({ claudeAiOauth: { accessToken } });
  writeFileSync(join(home, ".claude", ".credentials.json"), credentials("fixture-claude"));
  writeFileSync(join(jevDir, ".credentials.json"), credentials("fixture-from-jev-dir"));
  writeFileSync(join(jevDir, "jev.json"), JSON.stringify({ judges: [
    { name: "commandcode", url: "https://api.commandcode.ai/provider/v1/systemone", model: "typesafe/jev-1.14.0", apiKey: "fixture-cc" },
  ] }));
  const sent: string[] = [];
  const router = createJevRouter({
    env: { HOME: home, XDG_CONFIG_HOME: join(home, "absent") }, configDir: jevDir,
    defaultQuotaOptions: { claude: { platform: "linux", orcaProfile: false, fetchImpl: mockFetch((_url, init) => {
      sent.push(new Headers(init?.headers).get("authorization") ?? "");
      return Response.json({ seven_day: { utilization: 30 } });
    }) } },
  });
  assert.deepEqual(router.health().quotaAdapters.find(({ id }) => id === "commandcode-usage")?.providers, ["commandcode"]);
  await router.refreshQuota(["anthropic"]);
  assert.deepEqual(sent, ["Bearer fixture-claude"]);
});

test("Claude ignores unknown limit kinds and matches dated or verbose model scopes", async () => {
  const adapter = createClaudeQuotaAdapter({
    accessToken: "fixture-token",
    fetchImpl: mockFetch(() => Response.json({
      seven_day: { utilization: 20, resets_at: "2026-12-12T00:00:00Z" },
      limits: [
        { kind: "monthly_spend", utilization: 99 },
        { kind: "weekly_scoped", scope: { model: { display_name: "Claude Fable" } }, utilization: 40 },
        { kind: "weekly_scoped", scope: { model: { id: "claude-opus-5-6-20261201" } }, utilization: 10 },
      ],
    })),
  });
  const snap = from(await adapter.fetch({ providers: ["anthropic"], now }), "anthropic");
  assert.equal(snap.windows.some((w) => w.remaining < 0.05), false);
  assert.deepEqual(snap.windows.map((w) => w.scope), [undefined, "fable", "opus-5-6"]);
});

function goFixture(home: string, options: OpenCodeGoQuotaOptions = {}) {
  const commands: Array<{ file: string; args: string[]; timeout: number }> = [];
  const tokens: Array<string | null> = [];
  const adapter = createOpenCodeGoQuotaAdapter({
    env: {}, homedir: () => home,
    execFileImpl: exec((file, args, { timeout }) => { commands.push({ file, args, timeout }); return " fixture-command-key\n"; }),
    fetchImpl: mockFetch((_url, init) => {
      tokens.push(new Headers(init?.headers).get("authorization"));
      return Response.json({ usage: { monthly: { percent: 40 } } });
    }),
    ...options,
  });
  return { adapter, commands, tokens };
}
function writePiKey(home: string, apiKey: string, path = join(home, ".pi", "agent", "models.json")) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify({ providers: { "opencode-go": { apiKey } } }));
  return path;
}

test("OpenCode Go runs the Pi command key only when its own key sources are empty", async (t) => {
  const home = fixtureDir(t);
  const command = `sqlite3 "$HOME/store.db" 'select "key" from keys' | head -1`;
  writePiKey(home, `!${command}`);
  const { adapter, commands, tokens } = goFixture(home);
  assert.equal(from(await adapter.fetch(), "opencode-go").windows[0].remaining, 0.6);
  assert.deepEqual(commands.map(({ file, args }) => [file, ...args]), [["/bin/sh", "-c", command]]);
  assert.ok(commands[0].timeout > 0 && commands[0].timeout <= 3000);
  assert.deepEqual(tokens, ["Bearer fixture-command-key"]);

  const configured = goFixture(home, { env: { OPENCODE_API_KEY: "fixture-env-key" } });
  await configured.adapter.fetch();
  assert.deepEqual([configured.commands, configured.tokens], [[], ["Bearer fixture-env-key"]]);

  const blocked = goFixture(home, { allowCommandKey: false });
  const refused = (await blocked.adapter.fetch())["opencode-go"];
  assert.equal(refused && "code" in refused && refused.code, "unavailable");
  assert.deepEqual([blocked.commands, blocked.tokens], [[], []]);
});

test("a spent OpenCode Go window stays spent when its reset time has just passed", async () => {
  const adapter = createOpenCodeGoQuotaAdapter({ apiKey: "fixture-go", env: {}, homedir: () => "/fixture-home", fetchImpl: mockFetch(() => Response.json({
    usage: { rolling: { percent: 100, resetsAt: now - 500 }, weekly: { percent: 10, resetsAt: now - 500 }, monthly: { percent: 100, resetsAt: now + 1000 } },
  })) });
  const { windows } = from(await adapter.fetch({ providers: ["opencode-go"], now }), "opencode-go");
  assert.deepEqual(windows.map(({ remaining, resetsAt }) => [remaining, resetsAt]), [[0, undefined], [0.9, now - 500], [0, now + 1000]]);
});

test("OpenCode Go leaves a Pi key alone when that entry points at another host", async (t) => {
  const home = fixtureDir(t);
  const path = writePiKey(home, "!print-key");
  const use = async (baseUrl: string) => {
    writeFileSync(path, JSON.stringify({ providers: { "opencode-go": { baseUrl, apiKey: "!print-key" } } }));
    const { adapter, commands, tokens } = goFixture(home);
    await adapter.fetch();
    return commands.length + tokens.length;
  };
  for (const other of ["https://gateway.example/v1", "https://opencode.ai.example.com/v1", "https://evilopencode.ai", "http://opencode.ai/v1", "not a url"]) {
    assert.equal(await use(other), 0, other);
  }
  for (const own of ["https://opencode.ai/zen/go/v1", "https://api.opencode.ai/v1"]) assert.equal(await use(own), 2, own);
});

test("OpenCode Go expands environment references from a chosen Pi file and hides command failures", async (t) => {
  const home = fixtureDir(t);
  const piModelsPath = writePiKey(home, "${PI_GO_KEY}", join(home, "custom.json"));
  const expanded = goFixture(home, { piModelsPath, allowCommandKey: false, env: { PI_GO_KEY: "fixture-pi-key" } });
  from(await expanded.adapter.fetch(), "opencode-go");
  assert.deepEqual(expanded.tokens, ["Bearer fixture-pi-key"]);

  writePiKey(home, "!print-secret --account fixture-account");
  const failing = goFixture(home, { execFileImpl: exec(() => { throw new Error("fixture-stderr from print-secret"); }) });
  const result = await failing.adapter.fetch();
  assert.deepEqual(result, { "opencode-go": { code: "unavailable", message: "OpenCode Go API key is unavailable." } });
  assert.deepEqual(failing.tokens, []);
});

test("HTTP 429 carries its retry time and other HTTP errors do not", async () => {
  const read = async (status: number, retryAfter: string) => {
    const adapter = createOpenCodeGoQuotaAdapter({
      apiKey: "fixture-go", env: {}, homedir: () => "/fixture-home", fetchImpl: mockFetch(() => new Response("fixture-body", { status, headers: { "retry-after": retryAfter } })),
    });
    return (await adapter.fetch({ providers: ["opencode-go"], now }))["opencode-go"];
  };
  const limited = { code: "http_error", message: "Quota endpoint returned HTTP 429.", retryAfterAt: now + 90_000 };
  assert.deepEqual(await read(429, "90"), limited);
  assert.deepEqual(await read(429, new Date(now + 90_000).toUTCString()), limited);
  assert.deepEqual(await read(503, "90"), { code: "http_error", message: "Quota endpoint returned HTTP 503." });
});

test("fallback walks each provider's adapters in order and runs one level in parallel", async () => {
  const log: string[] = [];
  let running = 0;
  let peak = 0;
  const source = (id: string, providers: string[], results: QuotaFetchResult): QuotaSourceAdapter => ({
    id, providers, standard: "custom",
    async fetch(context) {
      log.push(`${id}:${context!.providers.join()}`);
      peak = Math.max(peak, ++running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running--;
      return results;
    },
  });
  const ok = { fetchedAt: now, windows: [{ id: "week", remaining: 0.5 }] };
  const unavailable = { code: "unavailable" as const, message: "No accounts." };
  const unauthorized = { code: "http_error" as const, message: "Quota endpoint returned HTTP 401." };
  const limited = { code: "http_error" as const, message: "Quota endpoint returned HTTP 429.", retryAfterAt: now + 5000 };
  const fallback = createFallbackQuotaAdapter([
    source("all", ["a", "b", "c", "d"], { a: ok, b: unavailable, c: unavailable, d: limited }),
    source("b", ["b"], { b: ok }), source("c", ["c"], { c: unauthorized }), source("d", ["d"], { d: unavailable }),
  ], "levels");
  assert.equal(fallback.id, "levels");
  const result = await fallback.fetch({ providers: ["a", "b", "c", "d"], now });
  assert.deepEqual(log, ["all:a,b,c,d", "b:b", "c:c", "d:d"]);
  assert.equal(peak, 3);
  assert.equal(from(result, "a").windows[0].remaining, 0.5);
  assert.equal(from(result, "b").windows[0].remaining, 0.5);
  assert.deepEqual([result.c, result.d], [unauthorized, { ...unavailable, retryAfterAt: now + 5000 }]);
});
