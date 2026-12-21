import assert from "node:assert/strict";
import type { execFile } from "node:child_process";
import { test } from "node:test";
import { DEFAULT_CATALOG, normalizeSeat, seatKey } from "../catalog.ts";
import { createJevRouter } from "../router.ts";
import type { JevRouterOptions } from "../router.ts";
import { seatExhaustion } from "../seat-fallback.ts";
import { mockFetch } from "../test-fixtures.ts";
import type { SeatSpec } from "../types.ts";
import {
  DEFAULT_QUOTA_POLICY, aggregateAccountSnapshots, createDefaultQuotaAdapters, createOrcaAccountsQuotaAdapter, isQuotaSnapshot, pickAccount, summarizeStanding,
} from "./index.ts";
import type { QuotaFetchResult, QuotaSnapshot, QuotaWindow } from "./index.ts";

const now = 1_814_000_000_000;
const HOUR = 3_600_000;
const WEEK = 168 * HOUR;
const agy = "antigravity-cli";
const neon = { agent: "antigravity", model: "gemini-4-neon", efforts: ["high"] } satisfies SeatSpec;
const ultra = { agent: "pi", model: "google-ai-ultra/gemini-4-neon" } satisfies SeatSpec;

type ExecImpl = typeof execFile;
const exec = (run: (file: string, args: string[]) => string) =>
  ((file: string, args: string[], _options: unknown, callback: (error: Error | null, out: string) => void) => {
    try { callback(null, run(file, args)); } catch (error) { callback(error as Error, ""); }
  }) as ExecImpl;

const used = (usedPercent: unknown, hours: number | null = 100, windowMinutes = 10_080) =>
  ({ usedPercent, windowMinutes, resetsAt: hours === null ? null : now + hours * HOUR });
const session = (usedPercent: number, hours: number | null = 4) => used(usedPercent, hours, 300);
const ok = (limits: object) => ({ status: "ok", error: null, ...limits });
const bucket = (id: string, usedPercent: number, hours: number | null = 100) =>
  ({ id, ...(id.endsWith("5h") ? session(usedPercent, hours === null ? null : 4) : used(usedPercent, hours)) });
const agyAccount = (accountId: string, gemini: number, thirdParty = 0, extra: object = {}) => ({
  accountId, email: `${accountId}@example.com`, rateLimits: ok({ buckets: [
    bucket("gemini-weekly", gemini), bucket("gemini-5h", 0), bucket("3p-weekly", thirdParty), bucket("3p-5h", 0, null), bucket("other-weekly", 100),
  ] }), ...extra,
});
const orcaJson = (rateLimits: object, rest: object = {}) => JSON.stringify({ ok: true, result: { rateLimits, ...rest } });

function readOrca(json: string, providers: readonly string[] = ["anthropic", "openai-codex", agy]) {
  return createOrcaAccountsQuotaAdapter({ bin: "/fixture/orca", execFileImpl: exec(() => json) }).fetch({ providers, now });
}
function from(result: QuotaFetchResult, provider: string): QuotaSnapshot {
  const value = result[provider];
  assert.ok(isQuotaSnapshot(value), JSON.stringify(value));
  return value;
}
const shares = (snapshot: QuotaSnapshot | undefined) =>
  Object.fromEntries((snapshot?.windows ?? []).map(({ id, remaining }) => [id, Math.round(remaining * 100)]));
const exhausted = (model: string, snapshot: QuotaSnapshot | undefined, quotaPool = "anthropic") => seatExhaustion(
  normalizeSeat({ agent: "any", model, quotaPool }, DEFAULT_CATALOG), snapshot, DEFAULT_QUOTA_POLICY, now).exhausted;

function routerOptions(json: string, extra: JevRouterOptions = {}): JevRouterOptions {
  return {
    env: {}, judges: [], seatFallbacks: { [seatKey(neon)]: ultra }, quotaStoreOptions: { now: () => now },
    defaultQuotaOptions: { orcaAccounts: { bin: "/fixture/orca", execFileImpl: exec(() => json) } }, ...extra,
  };
}

test("one drained Antigravity account keeps the seat while another has quota", async () => {
  const json = orcaJson({ antigravityAccounts: [agyAccount("a1", 97), agyAccount("a2", 0)] });
  assert.equal(exhausted(neon.model, from(await readOrca(json), agy), agy), false);
  const decision = await createJevRouter(routerOptions(json)).route({ brief: "task", seats: [neon], now });
  assert.equal(decision.seat.key, seatKey(neon));
  assert.equal(decision.seatFallback, null);
  assert.equal(decision.quota.byPool[agy].windows.find(({ id }) => id === "gemini-weekly")?.remaining, 1);
});

test("the stand-in takes over once every Antigravity account is drained", async () => {
  const json = orcaJson({ antigravityAccounts: [agyAccount("a1", 97), agyAccount("a2", 96)] });
  assert.equal(exhausted(neon.model, from(await readOrca(json), agy), agy), true);
  const decision = await createJevRouter(routerOptions(json)).route({ brief: "task", seats: [neon], now });
  assert.equal(decision.seat.key, seatKey(ultra));
  assert.equal(decision.seatFallback?.reason, "exhausted");
});

const weeklyAccounts = (...accounts: Array<[used: number, hours: number]>) => orcaJson({
  antigravityAccounts: accounts.map(([share, hours], index) => ({ accountId: `a${index}`, rateLimits: ok({ buckets: [bucket("gemini-weekly", share, hours)] }) })),
});
const opus = { agent: "claude", model: "claude-opus-5-5", efforts: ["high"] } satisfies SeatSpec;

test("a request's own threshold judges every account in a reading that another request cached", async () => {
  const router = createJevRouter(routerOptions(weeklyAccounts([88, 1], [80, 100])));
  const route = async (seatFallbackThreshold?: number) =>
    (await router.route({ brief: "task", seats: [neon], now, seatFallbackThreshold })).seat.key;
  assert.deepEqual([await route(), await route(0.15), await route(0.2)], [seatKey(neon), seatKey(neon), seatKey(ultra)]);
});

test("a tier policy's own reservation floor judges every account in a cached reading", async () => {
  const router = createJevRouter(routerOptions(weeklyAccounts([80, 10], [20, 120])));
  const route = async (reservationFloor: number) => (await router.route({
    brief: "task", role: "feature", now, tierPolicy: { mainTier: { primary: [neon, opus] }, reservationFloor },
  })).candidates.find(({ seat }) => seat.key === seatKey(neon));
  assert.equal((await route(0.15))?.excludedBy, undefined);
  const kept = await route(0.25);
  assert.equal(kept?.excludedBy, undefined);
  assert.equal(kept?.quota.windows[0].remaining, 0.8);
  assert.equal((await route(0.9))?.excludedBy, "quota-tier");
});

test("tiered routing keeps a seat with a 60% account when the threshold is below five percent", async () => {
  const router = createJevRouter(routerOptions(weeklyAccounts([96, 1], [40, 120]), { seatFallbackThreshold: 0.02 }));
  const decision = await router.route({ brief: "task", role: "feature", now, tierPolicy: { mainTier: { primary: [neon, opus] } } });
  assert.notEqual(decision.candidates.find(({ seat }) => seat.key === seatKey(neon))?.excludedBy, "hard-unavailable");
});

test("a low threshold still lets seat-list routing spend an account that is about to reset", async () => {
  const router = createJevRouter(routerOptions(weeklyAccounts([97, 1], [95.1, 100]), { seatFallbackThreshold: 0.02 }));
  const decision = await router.route({ brief: "task", seats: [neon, opus], now });
  assert.equal(decision.seat.key, seatKey(neon));
  assert.equal(decision.candidates[0].quota.tier, "surplus");
});

test("an account at exactly the threshold counts as drained", async () => {
  const decision = await createJevRouter(routerOptions(weeklyAccounts([97, 100], [95, 100]))).route({ brief: "task", seats: [neon], now });
  assert.equal(decision.seat.key, seatKey(ultra));
});

test("Antigravity scopes pick their accounts independently and ignore other buckets", async () => {
  const snapshot = from(await readOrca(orcaJson({ antigravityAccounts: [agyAccount("a1", 97, 10), agyAccount("a2", 20, 98)] })), agy);
  assert.deepEqual(snapshot.windows.map(({ id, scope }) => [id, scope]),
    [["gemini-weekly", "gemini"], ["gemini-5h", "gemini"], ["3p-weekly", "3p"], ["3p-5h", "3p"]]);
  assert.deepEqual(shares(snapshot), { "gemini-weekly": 80, "gemini-5h": 100, "3p-weekly": 90, "3p-5h": 100 });
  assert.equal(snapshot.windows[1].durationMs, 5 * HOUR);
});

test("Antigravity uses the active reading when Orca manages no account", async () => {
  const active = ok({ buckets: [bucket("gemini-weekly", 25)] });
  for (const antigravityAccounts of [[], undefined]) {
    assert.deepEqual(shares(from(await readOrca(orcaJson({ antigravity: active, antigravityAccounts })), agy)), { "gemini-weekly": 75 });
  }
  const accounts = { antigravity: active, antigravityAccounts: [agyAccount("a1", 60)] };
  assert.equal(shares(from(await readOrca(orcaJson(accounts)), agy))["gemini-weekly"], 40);
});

test("Claude skips API-key and paused accounts and keeps the single-account window ids", async () => {
  const account = (accountId: string, weekly: number, extra: object = {}) =>
    ({ accountId, rateLimits: ok({ session: session(10), weekly: used(weekly) }), ...extra });
  const rateLimits = {
    claude: ok({ session: session(12), weekly: used(60), fableWeekly: used(40) }),
    inactiveClaudeAccounts: [
      { accountId: "system", rateLimits: { status: "unavailable", error: "No subscription plan — API key billing", session: null, weekly: used(0) } },
      account("p1", 0, { paused: true }), account("p2", 0, { autoSwitchPaused: true }),
      { accountId: "p3", rateLimits: ok({ weekly: used(0), paused: true }) }, account("p4", 0),
      { accountId: "empty", rateLimits: ok({ session: null, weekly: used("n/a") }) },
    ],
  };
  const claude = { activeAccountId: "c1", accounts: [{ id: "c1" }, { id: "p4", autoSwitchPaused: true }] };
  const snapshot = from(await readOrca(orcaJson(rateLimits, { claude })), "anthropic");
  assert.deepEqual(snapshot.windows.map(({ id, scope, remaining, durationMs }) => [id, scope, Math.round(remaining * 100), durationMs]), [
    ["five_hour", undefined, 88, 5 * HOUR], ["seven_day", undefined, 40, WEEK], ["weekly:fable", "fable", 60, WEEK],
  ]);
  assert.equal(snapshot.fetchedAt, now);

  const activePaused = { claude: { activeAccountId: "c1", accounts: [{ id: "c1", paused: true }] } };
  const other = { ...rateLimits, inactiveClaudeAccounts: [account("c2", 70)] };
  assert.equal(shares(from(await readOrca(orcaJson(other, activePaused)), "anthropic")).seven_day, 30);
});

test("Codex reads the active and the inactive accounts", async () => {
  const limits = (active: number, inactive: number) => orcaJson({
    codex: ok({ session: null, weekly: used(active), monthly: null }),
    inactiveCodexAccounts: [{ accountId: "x2", rateLimits: ok({ session: session(5), weekly: used(inactive), monthly: used(30, 400, 43_200) }) }],
  }, { codex: { accounts: [{ id: "x2" }], activeAccountId: null } });
  assert.deepEqual(shares(from(await readOrca(limits(98, 1)), "openai-codex")), { session: 95, weekly: 99, monthly: 70 });
  assert.deepEqual(shares(from(await readOrca(limits(1, 98)), "openai-codex")), { weekly: 99 });
});

test("a listed window that already reset counts as full and sets no past reset", async () => {
  const json = orcaJson({ codex: ok({ session: session(100, 0), weekly: used(30, 50) }) });
  const snapshot = from(await readOrca(json), "openai-codex");
  assert.deepEqual(shares(snapshot), { session: 100, weekly: 70 });
  assert.deepEqual(snapshot.windows.map(({ resetsAt }) => resetsAt), [undefined, now + 50 * HOUR]);
});

test("one Orca call serves every requested provider and unusable output names nothing private", async () => {
  const calls: string[][] = [];
  const read = (run: () => string, providers = ["anthropic", "openai-codex"]) => createOrcaAccountsQuotaAdapter({
    env: { ORCA_CLI_COMMAND: "/fixture/orca" }, execFileImpl: exec((file, args) => { calls.push([file, ...args]); return run(); }),
  }).fetch({ providers, now });
  const partial = await read(() => orcaJson({ codex: ok({ weekly: used(10) }) }));
  assert.deepEqual(calls, [["/fixture/orca", "account", "list", "--json"]]);
  assert.equal(isQuotaSnapshot(partial["openai-codex"]), true);
  assert.deepEqual(partial.anthropic, { code: "unavailable", message: "Orca reports no usable account." });
  assert.deepEqual(await read(() => "", ["opencode-go"]), {});
  assert.equal(calls.length, 1);

  const failures: Array<[() => string, string]> = [
    [() => { throw new Error("stderr one@example.com"); }, "unavailable"],
    [() => { throw Object.assign(new Error("one@example.com"), { killed: true }); }, "timeout"],
    [() => "not json one@example.com", "unavailable"],
    [() => JSON.stringify({ ok: false, error: "one@example.com" }), "unavailable"],
    [() => orcaJson({ codex: null, inactiveCodexAccounts: "one@example.com", inactiveClaudeAccounts: [null, {}] }), "unavailable"],
  ];
  for (const [run, code] of failures) {
    const result = await read(run);
    for (const provider of ["anthropic", "openai-codex"]) assert.equal((result[provider] as { code: string }).code, code);
    assert.doesNotMatch(JSON.stringify(result), /example\.com/);
  }
});

test("an Orca read that first refreshes idle accounts is not cut short", async () => {
  const limits: number[] = [];
  const read = (timeoutMs?: number) => createOrcaAccountsQuotaAdapter({
    bin: "/fixture/orca", timeoutMs,
    execFileImpl: ((_file: string, _args: string[], options: { timeout: number }, callback: (error: Error | null, out: string) => void) => {
      limits.push(options.timeout);
      callback(null, orcaJson({ codex: ok({ weekly: used(10) }) }));
    }) as unknown as ExecImpl,
  }).fetch({ providers: ["openai-codex"], now });
  await read();
  await read(700);
  assert.ok(limits[0] >= 12_000, `a refresh can take 9 s, but the limit was ${limits[0]}ms`);
  assert.equal(limits[1], 700);
});

const window = (id: string, remaining: number, hours = 100, scope?: string): QuotaWindow =>
  ({ id, remaining, durationMs: WEEK, resetsAt: now + hours * HOUR, scope });
const account = (windows: QuotaWindow[], extra: Partial<QuotaSnapshot> = {}): QuotaSnapshot => ({ fetchedAt: now, windows, ...extra });
const pick = (...accounts: QuotaSnapshot[]) => aggregateAccountSnapshots("anthropic", accounts, DEFAULT_QUOTA_POLICY, now);

test("a nearly empty account about to reset does not outrank a full one", () => {
  const draining = account([window("week", 0.04, 1)]);
  assert.equal(summarizeStanding("anthropic", "claude-opus-5-5", draining, undefined, now).tier, "surplus");
  const picked = pick(draining, account([window("week", 1)]));
  assert.deepEqual(shares(picked), { week: 100 });
  assert.equal(exhausted("claude-opus-5-5", picked), false);
});

test("accounts rank by tier, then pace, then remaining share, then input order", () => {
  const best = (...accounts: QuotaSnapshot[]) => shares(pick(...accounts)).week;
  assert.equal(best(account([window("week", 1, 168)]), account([window("week", 0.9, 24)])), 90, "surplus first");
  assert.equal(best(account([window("week", 0.15, 10)]), account([window("week", 0.96, 168)])), 96, "the reservation floor caps at tight");
  assert.equal(best(account([window("week", 0.2, 168)]), account([window("week", 0.16, 40)])), 16, "within a tier the higher pace beats the larger share");
  assert.equal(best(account([window("week", 0.07, 100)]), account([window("week", 0.45, 160)])), 45, "held after tight");
  assert.equal(best(account([window("week", 0.04, 60)]), account([window("week", 0.06, 168)])), 6, "exhausted after held");
  assert.equal(best(account([window("week", 0.01, 1)]), account([window("week", 0.04, 100)])), 4, "among exhausted accounts the larger share");
  assert.equal(best(account([window("week", 0.6, 168)]), account([window("week", 0.8, 168)])), 80, "within a tier and pace the larger primary share wins");
  const short = (remaining: number) => ({ ...window("5h", remaining), durationMs: 5 * HOUR, resetsAt: now + 5 * HOUR });
  assert.equal(shares(pick(account([window("week", 0.86, 0.953 * 168), short(0.03)]), account([window("week", 0.4, 0.953 * 168), short(1)]))).week, 86);
  assert.equal(pick(account([window("first", 0.5)]), account([window("second", 0.5)]))?.windows[0].id, "first");
});

test("a Fable seat sees the account that holds the Fable window", () => {
  const onlyFable = pick(account([window("seven_day", 0.9), window("weekly:fable", 0.02, 100, "fable")]), account([window("seven_day", 0.02)]));
  assert.equal(exhausted("claude-opus-5-5", onlyFable), false);
  assert.equal(exhausted("claude-fable-5-2", onlyFable), true);

  const drained = pick(
    account([window("seven_day", 0.02), window("weekly:fable", 0.9, 100, "fable")], { fetchedAt: now - 50 }), account([window("seven_day", 0.9)]));
  assert.deepEqual(shares(drained), { seven_day: 90, "weekly:fable": 90 });
  assert.equal(exhausted("claude-opus-5-5", drained), false);
  assert.equal(exhausted("claude-fable-5-2", drained), true);
  assert.equal(drained?.fetchedAt, now - 50);

  const balanced = pick(
    account([window("seven_day", 0.02), window("weekly:fable", 0.9, 100, "fable")]),
    account([window("seven_day", 0.9), window("weekly:fable", 0.5, 100, "fable")]));
  assert.deepEqual(shares(balanced), { seven_day: 90, "weekly:fable": 50 });

  const expiring = pick(
    account([window("five_hour", 1), window("seven_day", 0.96, 168), window("weekly:fable", 0.02, 168, "fable")]),
    account([window("five_hour", 1), window("seven_day", 0.12, 1), window("weekly:fable", 1, 1, "fable")]));
  const fable = summarizeStanding("anthropic", "claude-fable-5-2", expiring, undefined, now);
  assert.equal(fable.tier, "surplus");
  assert.deepEqual(fable.windows.map(({ remaining }) => remaining), [1, 0.12, 1]);
});

test("cooling accounts are skipped and the first to be released stands in when all cool down", () => {
  const cooling = (remaining: number, ms: number) => account([window("week", remaining)], { retryAfterAt: now + ms });
  const released = account([window("week", 0.5)], { retryAfterAt: now });
  const picked = pick(cooling(1, 10), released);
  assert.deepEqual([shares(picked).week, picked?.retryAfterAt], [50, undefined]);
  const first = cooling(0.2, 10);
  assert.equal(pick(cooling(1, 20), first, cooling(1, 30)), first);
  assert.equal(pick(), undefined);
});

test("Orca accounts are opt-in and fall back to the single-account adapters", async () => {
  const single = ["claude-usage", "codex-usage", "agy-usage", "opencode-go-usage"];
  const ids = (orcaAccounts?: boolean) => createDefaultQuotaAdapters({ commandCode: { judges: [] }, orcaAccounts }).map(({ id }) => id);
  assert.deepEqual([ids(), ids(false)], [single, single]);
  assert.deepEqual(ids(true), ["orca-accounts-fallback", "opencode-go-usage"]);

  const [fallback] = createDefaultQuotaAdapters({
    env: {}, orcaAccounts: { bin: "/fixture/orca", execFileImpl: exec(() => { throw new Error("no runtime"); }) },
    claude: { accessToken: "fixture-claude", fetchImpl: mockFetch(() => Response.json({ seven_day: { utilization: 30 } })) },
    agy: { bin: "/fixture/agy", execFileImpl: exec(() => "agy version 1.1.10") },
  });
  const result = await fallback.fetch({ providers: ["anthropic", agy], now });
  assert.deepEqual(shares(from(result, "anthropic")), { seven_day: 70 });
  assert.match((result[agy] as { message: string }).message, /1\.1\.11 or later/);
});

test("pickAccount ranks a high-remaining long-window account as healthy over a tight account even with a low short window", () => {
  const shortLow = { id: "gemini-5h", remaining: 0.05, durationMs: 5 * HOUR, resetsAt: now + 4 * HOUR, scope: "gemini" };
  const highRemaining = [window("gemini-weekly", 0.86, 0.953 * 168, "gemini"), shortLow];
  const lowRemaining = [window("gemini-weekly", 0.4, 0.953 * 168, "gemini")];
  for (const pair of [[highRemaining, lowRemaining], [lowRemaining, highRemaining]]) {
    const picked = pickAccount(pair, 0.15, now, DEFAULT_QUOTA_POLICY);
    assert.equal(picked[0].remaining, 0.86);
    const summary = summarizeStanding(agy, neon.model, { fetchedAt: now, windows: pair[0], accounts: pair }, DEFAULT_QUOTA_POLICY, now);
    assert.equal(summary.tier, "healthy");
    assert.equal(summary.held, false);
    assert.equal(summary.windows[0].remaining, 0.86);
  }
});
