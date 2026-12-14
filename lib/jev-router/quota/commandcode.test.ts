import assert from "node:assert/strict";
import type { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixtureDir, mockFetch } from "../test-fixtures.ts";
import { createCommandCodeQuotaAdapter, isQuotaSnapshot, summarizeStanding } from "./index.ts";
import type { CommandCodeQuotaOptions, QuotaFetchResult, QuotaSnapshot } from "./index.ts";

const now = 1_814_000_000_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const start = now - 8 * DAY;
const end = now + 23 * DAY;

const limits = {
  limited: true, exceeded: null,
  fiveHour: { used: 3.5, cap: 14, exceeded: false, resetAt: now + HOUR },
  weekly: { used: 7, cap: 35, exceeded: false, resetAt: now + 2 * DAY },
};
const credits = (monthlyCredits: unknown = 52.5, windowLimits: object | undefined = limits) =>
  ({ credits: { monthlyCredits, purchasedCredits: 0, freeCredits: 0 }, windowLimits });
const subscription = (from = start, to = end) =>
  ({ success: true, data: { status: "active", currentPeriodStart: new Date(from).toISOString(), currentPeriodEnd: new Date(to).toISOString() } });
const summary = { totalCredits: 17.5, totalMonthlyCredits: 17.5, periodBasis: "billing-period", periodStart: new Date(start).toISOString(), daily: [] };

type Reply = object | Response;
function fixture(replies: { credits?: Reply; subscriptions?: Reply; summary?: Reply } = {}, options: CommandCodeQuotaOptions = {}) {
  const requests: Array<{ url: string; key: string | null }> = [];
  const load = { running: 0, peak: 0 };
  const bodies: Record<string, Reply> = {
    "/alpha/billing/credits": replies.credits ?? credits(),
    "/alpha/billing/subscriptions": replies.subscriptions ?? subscription(),
    "/alpha/usage/summary": replies.summary ?? summary,
  };
  const adapter = createCommandCodeQuotaAdapter({
    env: {}, accounts: { commandcode: { apiKey: "fixture-key-1" } },
    fetchImpl: mockFetch(async (url, init) => {
      requests.push({ url: String(url), key: new Headers(init?.headers).get("authorization") });
      assert.equal(init?.redirect, "error");
      assert.ok(init?.signal);
      load.peak = Math.max(load.peak, ++load.running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      load.running--;
      const body = bodies[new URL(String(url)).pathname];
      return body instanceof Response ? body.clone() : Response.json(body);
    }),
    ...options,
  });
  return { adapter, requests, load };
}
const failed = (status = 500, headers = {}) => new Response("fixture-body fixture-key-1 one@example.com", { status, headers });
function from(result: QuotaFetchResult, provider = "commandcode"): QuotaSnapshot {
  const value = result[provider];
  assert.ok(isQuotaSnapshot(value), JSON.stringify(value));
  return value;
}
const windowsFor = async (...args: Parameters<typeof fixture>) => from(await fixture(...args).adapter.fetch({ providers: ["commandcode"], now })).windows;
const shares = (windows: QuotaSnapshot["windows"]) => Object.fromEntries(windows.map(({ id, remaining }) => [id, remaining]));

test("Command Code reads two accounts as separate pools with one concurrent batch", async () => {
  const { adapter, requests, load } = fixture({}, { accounts: {
    commandcode: { apiKey: "${CC_KEY}" }, "commandcode-2": { apiKey: "fixture-key-2", baseUrl: "https://second.example/provider/v1" },
  }, env: { CC_KEY: "fixture-key-1" } });
  assert.deepEqual([adapter.id, adapter.standard, adapter.providers], ["commandcode-usage", "provider-api", ["commandcode", "commandcode-2"]]);
  const result = await adapter.fetch({ providers: ["commandcode", "commandcode-2", "other"], now });
  assert.deepEqual(Object.keys(result), ["commandcode", "commandcode-2"]);
  assert.deepEqual(from(result), { fetchedAt: now, windows: [
    { id: "five_hour", remaining: 0.75, durationMs: 5 * HOUR, resetsAt: now + HOUR },
    { id: "weekly", remaining: 0.8, durationMs: 7 * DAY, resetsAt: now + 2 * DAY },
    { id: "monthly", remaining: 0.75, durationMs: end - start, resetsAt: end },
  ] });
  assert.equal(load.peak, 6);
  const paths = ["/alpha/billing/credits", "/alpha/billing/subscriptions", "/alpha/usage/summary"];
  for (const [origin, key] of [["https://api.commandcode.ai", "Bearer fixture-key-1"], ["https://second.example", "Bearer fixture-key-2"]]) {
    assert.deepEqual(requests.filter((request) => request.key === key).map(({ url }) => url).sort(), paths.map((path) => origin + path));
  }
  requests.length = 0;
  assert.deepEqual(Object.keys(await adapter.fetch({ providers: ["commandcode-2"], now })), ["commandcode-2"]);
  assert.equal(requests.length, 3);
});

test("Command Code accounts come from judges on its own host only", async (t) => {
  const configPath = join(fixtureDir(t), "config.json");
  const judge = (name: string, url: string, apiKey = `key$1-${name}`) => ({ name, url, model: "jev", apiKey });
  writeFileSync(configPath, JSON.stringify({ judges: [
    judge("commandcode", "https://api.commandcode.ai/provider/v1/systemone"), judge("bare", "https://commandcode.ai/v1"),
    judge("lookalike", "https://commandcode.ai.example.com/v1"), judge("suffix", "https://evilcommandcode.ai/v1"),
    judge("path", "https://judge.example/commandcode.ai"), judge("plain", "http://api.commandcode.ai/v1"), judge("keyless", "https://api.commandcode.ai/v1", ""),
    judge("referenced", "https://eu.commandcode.ai/v1", "${CC_KEY}"),
  ] }));
  const { adapter, requests } = fixture({}, { accounts: undefined, configPath, env: { CC_KEY: "!fixture$literal" } });
  assert.deepEqual(adapter.providers, ["commandcode", "bare", "referenced"]);
  const result = await adapter.fetch();
  assert.deepEqual(Object.keys(result), [...adapter.providers]);
  assert.deepEqual([...new Set(requests.map(({ url, key }) => `${new URL(url).origin} ${key}`))].sort(), [
    "https://api.commandcode.ai Bearer key$1-commandcode", "https://commandcode.ai Bearer key$1-bare",
    "https://eu.commandcode.ai Bearer !fixture$literal",
  ]);
});

test("Command Code runs key commands with or without the Pi marker unless they are disabled", async () => {
  const commands: string[][] = [];
  const execFileImpl = ((file: string, args: string[], _options: unknown, callback: (error: Error | null, out: string) => void) => {
    commands.push([file, ...args]);
    callback(null, "fixture-command-key\n");
  }) as typeof execFile;
  for (const account of [{ apiKeyCommand: "print-key | head -1" }, { apiKeyCommand: "!print-key | head -1" }, { apiKey: "!print-key | head -1" }]) {
    const { adapter, requests } = fixture({}, { accounts: { commandcode: account }, execFileImpl });
    from(await adapter.fetch({ providers: ["commandcode"], now }));
    assert.deepEqual(commands.splice(0), [["/bin/sh", "-c", "print-key | head -1"]]);
    assert.equal(requests[0].key, "Bearer fixture-command-key");
    const blocked = fixture({}, { accounts: { commandcode: account }, execFileImpl, allowCommandKey: false });
    assert.deepEqual(await blocked.adapter.fetch(), { commandcode: { code: "unavailable", message: "Command Code API key is unavailable." } });
    assert.deepEqual([commands, blocked.requests], [[], []]);
  }
});

test("Command Code errors follow the credits call and reveal no key, account, or body", async () => {
  const read = async (reply: Response | object, options?: CommandCodeQuotaOptions) =>
    (await fixture({ credits: reply }, options).adapter.fetch({ providers: ["commandcode"], now })).commandcode;
  for (const status of [401, 403]) {
    assert.deepEqual(await read(failed(status)), { code: "http_error", message: `Quota endpoint returned HTTP ${status}.` });
  }
  assert.deepEqual(await read(failed(429, { "retry-after": "120" })),
    { code: "http_error", message: "Quota endpoint returned HTTP 429.", retryAfterAt: now + 120_000 });
  assert.deepEqual(await read({}), { code: "invalid_response", message: "No valid quota windows were reported." });
  assert.deepEqual(await read(credits(), { accounts: { commandcode: { apiKey: "fixture-key-1", baseUrl: "fixture-key-1" } } }),
    { code: "unavailable", message: "Command Code base URL is invalid." });
});

test("Command Code keeps usable windows when the subscription or the summary fails", async () => {
  const monthly = (windows: QuotaSnapshot["windows"]) => windows.find(({ id }) => id === "monthly");
  for (const subscriptions of [failed(), { success: false }, subscription(start, now - 1), subscription(end + DAY, end)]) {
    const window = monthly(await windowsFor({ subscriptions }));
    assert.deepEqual([window?.remaining, window?.durationMs, window?.resetsAt], [0.75, 30 * DAY, undefined]);
  }
  for (const summary of [failed(), {}, { totalMonthlyCredits: "n/a" }]) {
    assert.deepEqual(shares(await windowsFor({ summary })), { five_hour: 0.75, weekly: 0.8 });
    const accounts = { commandcode: { apiKey: "fixture-key-1", monthlyCap: 210 } };
    assert.equal(monthly(await windowsFor({ summary }, { accounts }))?.remaining, 0.25);
    assert.equal(monthly(await windowsFor({ summary, credits: credits(0) }))?.remaining, 0);
    assert.equal(monthly(await windowsFor({ summary, credits: credits(-2) }, { accounts }))?.remaining, 0);
  }
  assert.equal(monthly(await windowsFor({}, { accounts: { commandcode: { apiKey: "fixture-key-1", monthlyCap: 9999 } } }))?.remaining, 0.75);
});

test("a live Command Code limit stays spent when its reset time has just passed", async () => {
  const pastWeekly = (exceeded: boolean) => credits(52.5, { limited: true, weekly: { used: exceeded ? 35 : 0, cap: 35, exceeded, resetAt: now - 500 }, fiveHour: limits.fiveHour });
  const standing = async (exceeded: boolean) => summarizeStanding(
    "commandcode", "deepseek-v4.1-flash", from(await fixture({ credits: pastWeekly(exceeded), summary: failed() }).adapter.fetch({ providers: ["commandcode"], now })), undefined, now);
  assert.deepEqual([(await standing(true)).tier, (await standing(false)).tier], ["held", "healthy"]);

  const pastFiveHour = credits(52.5, { limited: true, weekly: limits.weekly, fiveHour: { used: 14, cap: 14, exceeded: true, resetAt: now - 500 } });
  const withMonthly = summarizeStanding(
    "commandcode", "deepseek-v4.1-flash", from(await fixture({ credits: pastFiveHour }).adapter.fetch({ providers: ["commandcode"], now })), undefined, now);
  assert.equal(withMonthly.tier, "healthy");
  assert.equal(withMonthly.windows.find(({ id }) => id === "five_hour")?.remaining, 0);
  assert.equal(withMonthly.windows.find(({ id }) => id === "five_hour")?.refilled, false);
});

test("Command Code limit windows honor unlimited plans, exceeded flags, and missing resets", async () => {
  assert.deepEqual(shares(await windowsFor({ credits: credits(52.5, { ...limits, limited: false }) })), { monthly: 0.75 });
  const edge = await windowsFor({ credits: credits(52.5, {
    limited: true, fiveHour: { used: 0, cap: 14, exceeded: false, resetAt: 0 }, weekly: { used: 1, cap: 35, exceeded: true, resetAt: now + DAY },
  }) });
  assert.deepEqual(shares(edge), { five_hour: 1, weekly: 0, monthly: 0.75 });
  assert.equal(edge[0].resetsAt, undefined);
  const broken = await windowsFor({ credits: credits(52.5, { limited: true, fiveHour: { used: 0, cap: 0 }, weekly: { used: 40, cap: 35 } }) });
  assert.deepEqual(shares(broken), { weekly: 0, monthly: 0.75 });
  assert.deepEqual(shares(await windowsFor({ credits: credits(null) })), { five_hour: 0.75, weekly: 0.8 });
});
