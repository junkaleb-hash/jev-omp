import assert from "node:assert/strict";
import { existsSync, writeFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixtureDir } from "../test-fixtures.ts";
import {
  QuotaStore, classifyTier, createJsonFileQuotaAdapter, createRateLimitHeaderAdapter, createStaticQuotaAdapter,
  openPlace, parseAnthropicRateLimitHeaders, parseOpenAiRateLimitHeaders, parseStandardRateLimitHeaders,
  standingOf, subscriptionKeyFor, summarizeStanding, windowsForModel,
} from "./index.ts";
import type { QuotaSnapshot, QuotaSourceAdapter } from "./index.ts";

const now = 1_814_000_000_000;
const snapshot = (fetchedAt: number, remaining = 0.8): QuotaSnapshot => ({ fetchedAt, windows: [{ id: "week", remaining }] });

test("quota windows cover held, tight, healthy, surplus, and unknown", () => {
  const describe = (remaining: number, reset = 100) => standingOf([{ id: "weekly", remaining, resetsAt: now + reset, durationMs: 100 }], 0.1, now);
  assert.equal(classifyTier(undefined), "unknown");
  assert.equal(classifyTier(describe(0.1)), "held");
  assert.equal(classifyTier(describe(0.33)), "tight");
  assert.equal(classifyTier(describe(1)), "healthy");
  assert.equal(classifyTier(describe(0.9, 50)), "surplus");
  assert.equal(describe(1, 1)?.pace, 4);
  assert.equal(classifyTier(describe(0, 0)), "healthy");
  assert.deepEqual(openPlace([["held"], ["tight"], ["healthy"]], (key) => ({
    held: describe(0), tight: describe(0.3), healthy: describe(1),
  })[key]).members, ["healthy"]);
});

test("short-window pressure reduces pace and stale readings become unknown", () => {
  const windows = [{ id: "week", remaining: 0.9, durationMs: 1000, resetsAt: now + 300 },
    { id: "5h", remaining: 0.17, durationMs: 100, resetsAt: now + 100 }];
  const standing = standingOf(windows, 0.1, now);
  assert.equal(standing?.pace, 0.17);
  assert.equal(classifyTier(standing), "tight");
  assert.equal(classifyTier(standingOf(windows, 0.1, now + 100)), "surplus");
  const stale = summarizeStanding("anthropic", "claude", { fetchedAt: now - 900_001, windows }, undefined, now);
  assert.equal(stale.stale, true);
  assert.equal(stale.tier, "unknown");
  assert.equal(stale.windows.length, 2);
});

test("Antigravity and model-specific limits stay within their scope", () => {
  const val = { fetchedAt: now, windows: [
    { id: "generic", remaining: 1 }, { id: "g", remaining: 0.5, scope: "gemini" }, { id: "third", remaining: 0.7, scope: "3p" },
  ] };
  assert.equal(subscriptionKeyFor("antigravity-cli", "google/gemini-4-neon-high"), "antigravity-cli:gemini");
  assert.equal(subscriptionKeyFor("antigravity-cli", "claude-opus-5-5"), "antigravity-cli:3p");
  assert.deepEqual(windowsForModel(val, "antigravity-cli", "claude").map(({ id }) => id), ["generic", "third"]);
  assert.deepEqual(windowsForModel({ fetchedAt: now, windows: [{ id: "one", remaining: 0.2, scope: "OPUS" }] }, "anthropic", "claude-opus-5-5").map(({ id }) => id), ["one"]);
});

test("Anthropic and OpenAI headers preserve window ratios and reset times", () => {
  const anthropic = parseAnthropicRateLimitHeaders(new Headers({
    "anthropic-ratelimit-input-tokens-limit": "100",
    "anthropic-ratelimit-input-tokens-remaining": "20",
    "anthropic-ratelimit-input-tokens-reset": new Date(now + 5000).toISOString(),
    "retry-after": "3",
  }), now);
  assert.equal(anthropic?.windows[0].resetsAt, now + 5000);
  assert.equal(anthropic?.windows[0].remaining, 0.2);
  assert.equal(anthropic?.retryAfterAt, now + 3000);
  const openai = parseOpenAiRateLimitHeaders(new Headers({
    "x-ratelimit-limit-requests": "50", "x-ratelimit-remaining-requests": "10", "x-ratelimit-reset-requests": "1h2m3s",
    "x-ratelimit-limit-tokens": "2000", "x-ratelimit-remaining-tokens": "0", "x-ratelimit-reset-tokens": "500ms",
  }), now);
  assert.equal(openai?.windows[0].resetsAt, now + 3_723_000);
  assert.equal(openai?.windows[1].resetsAt, now + 500);
  assert.equal(openai?.windows[1].remaining, 0);
});

test("IETF current and earlier draft fields and legacy headers are accepted", () => {
  const headers = new Headers({
    "ratelimit-policy": 'burst;q=100;w=60,"daily";q=1000;w=86400',
    "ratelimit": '"burst";a=25;w=20,"daily";r=500;t=400',
  });
  const result = parseStandardRateLimitHeaders(headers, now);
  assert.deepEqual(result?.windows.map((window) => [window.id, window.remaining, window.durationMs, window.resetsAt]),
    [["burst", 0.25, 60_000, now + 20_000], ["daily", 0.5, 86_400_000, now + 400_000]]);
  const exhausted = parseStandardRateLimitHeaders(new Headers({ ratelimit: '"default";a=0;w=50' }), now);
  assert.equal(exhausted?.windows[0].remaining, 0);
  const legacy = parseStandardRateLimitHeaders(new Headers({
    "X-RateLimit-Limit": "50", "X-RateLimit-Remaining": "10", "X-RateLimit-Reset": String(now / 1000 + 10),
  }), now);
  assert.equal(legacy?.windows[0].resetsAt, now + 10_000);
  const later = new Date(now + 10_000);
  assert.equal(parseStandardRateLimitHeaders(new Headers({ "retry-after": later.toUTCString() }), now)?.retryAfterAt, later.getTime());
});

test("header adapter retains newest reading and is usable in a store", async () => {
  const adapter = createRateLimitHeaderAdapter();
  assert.equal(adapter.record("provider", new Headers(), now), undefined);
  adapter.record("provider", new Headers({ "retry-after": "20" }), now);
  adapter.record("provider", new Headers({ "retry-after": "10" }), now - 5000);
  const store = new QuotaStore({ adapters: [adapter], now: () => now });
  const result = await store.refresh(["provider"]);
  assert.equal(result.provider.retryAfterAt, now + 20_000);
  assert.equal(summarizeStanding("provider", "model", result.provider, undefined, now).tier, "held");
});

test("transient refresh failure keeps valid cache and retries after the error backoff", async () => {
  let clock = now;
  let calls = 0;
  const adapter: QuotaSourceAdapter = {
    id: "meter", providers: ["provider"], standard: "custom",
    fetch: () => {
      calls++;
      if (calls === 2) throw new Error("fixture-secret");
      return { provider: snapshot(clock, calls === 1 ? 0.7 : 0.5) };
    },
  };
  const store = new QuotaStore({ adapters: [adapter], now: () => clock, cacheTtlMs: 100, errorBackoffMs: 60 });
  await store.refresh();
  clock += 100;
  assert.equal((await store.refresh()).provider.windows[0].remaining, 0.7);
  assert.equal(store.getEntries().provider.lastErrorAt, clock);
  assert.doesNotMatch(JSON.stringify(store.getEntries()), /fixture-secret/);
  clock += 59;
  await store.refresh();
  assert.equal(calls, 2);
  clock += 1;
  assert.equal((await store.refresh()).provider.windows[0].remaining, 0.5);
  assert.equal(store.getEntries().provider.lastError, undefined);
});

test("replace immediately refreshes the provider even while a prior reading is fresh", async () => {
  const first = createStaticQuotaAdapter({ a: snapshot(now), b: snapshot(now) }, "original");
  const second = createStaticQuotaAdapter({ a: snapshot(now + 1, 0.55) }, "replacement");
  const store = new QuotaStore({ adapters: [first], now: () => now + 1 });
  await store.refresh();
  store.replace("a", second);
  const readings = await store.refresh(["a", "b"]);
  assert.equal(readings.a.windows[0].remaining, 0.55);
  assert.equal(readings.b.windows[0].remaining, 0.8);
  store.replace("replacement", createStaticQuotaAdapter({ a: snapshot(now + 1, 0.65) }, "new-id"));
  assert.equal((await store.refresh(["a"])).a.windows[0].remaining, 0.65);
});

test("a timed-out refresh records the timeout and keeps the valid reading", async () => {
  let clock = now;
  const adapter: QuotaSourceAdapter = {
    id: "slow", providers: ["a"], standard: "custom",
    fetch: () => clock === now ? { a: snapshot(clock) } : new Promise(() => {}),
  };
  const store = new QuotaStore({ adapters: [adapter], now: () => clock, timeoutMs: 30, cacheTtlMs: 1 });
  await store.refresh();
  clock++;
  assert.equal((await store.refresh()).a.fetchedAt, now);
  assert.equal(store.getEntries().a.lastError?.code, "timeout");
});

test("a superseded refresh cannot overwrite a replacement adapter's result", async () => {
  let finish: (value: Record<string, QuotaSnapshot>) => void = () => {};
  const result = new Promise<Record<string, QuotaSnapshot>>((resolve) => { finish = resolve; });
  const original: QuotaSourceAdapter = { id: "slow", providers: ["a"], standard: "custom", fetch: () => result };
  const store = new QuotaStore({ adapters: [original], now: () => now });
  const pending = store.refresh();
  store.replace("slow", createStaticQuotaAdapter({ a: snapshot(now, 0.6) }, "replacement"));
  assert.equal((await store.refresh()).a.windows[0].remaining, 0.6);
  finish({ a: snapshot(now + 1, 0.95) });
  assert.equal((await pending).a.windows[0].remaining, 0.6);
});

test("replacing an adapter by ID preserves its priority over existing fallbacks", async () => {
  const store = new QuotaStore({ adapters: [
    createStaticQuotaAdapter({ a: snapshot(now, 0.5) }, "old-primary"),
    createStaticQuotaAdapter({ a: snapshot(now, 0.9) }, "secondary"),
  ], now: () => now });
  await store.refresh();
  store.replace("old-primary", createStaticQuotaAdapter({ a: snapshot(now, 0.4) }, "new-primary"));
  assert.equal((await store.refresh()).a.windows[0].remaining, 0.4);
});

test("concurrent stores deduplicate an overlapping file refresh and release stale locks", async (t) => {
  const path = join(fixtureDir(t), "quota.json");
  const lockPath = path + ".lock";
  writeFileSync(lockPath, "");
  utimesSync(lockPath, new Date(Date.now() - 60_100), new Date(Date.now() - 60_100));
  let calls = 0;
  const adapter: QuotaSourceAdapter = { id: "meter", providers: ["a"], standard: "custom", async fetch() {
    calls++;
    await new Promise((resolve) => setTimeout(resolve, 50));
    return { a: snapshot(now) };
  } };
  const options = { adapters: [adapter], cachePath: path, now: () => now };
  const store = new QuotaStore(options);
  const peer = new QuotaStore(options);
  const readings = await Promise.all([store.refresh(), store.refresh(), peer.refresh()]);
  assert.equal(calls, 1);
  assert.ok(readings.every((result) => result.a?.fetchedAt === now));
  assert.equal(existsSync(lockPath), false);
  assert.equal(peer.getQuota().a.fetchedAt, now);
});

test("JSON adapter imports a selected provider snapshot without copying extra fields", async (t) => {
  const path = join(fixtureDir(t), "snapshots.json");
  writeFileSync(path, JSON.stringify({ a: { ...snapshot(now), extra: "fixture-secret" }, b: snapshot(now) }));
  const adapter = createJsonFileQuotaAdapter({ filePath: path, providers: ["a"] });
  const result = await adapter.fetch();
  assert.deepEqual(Object.keys(result), ["a"]);
  assert.doesNotMatch(JSON.stringify(result), /fixture-secret/);

  const cachePath = join(fixtureDir(t), "quota-cache.json");
  const store = new QuotaStore({ adapters: [createStaticQuotaAdapter({ a: snapshot(now, 0.7) })], cachePath, now: () => now });
  await store.refresh(["a"]);
  const fromCache = await createJsonFileQuotaAdapter({ filePath: cachePath, providers: ["a"] }).fetch();
  assert.equal("windows" in (fromCache.a ?? {}) && (fromCache.a as QuotaSnapshot).windows[0].remaining, 0.7);
});

test("force refresh is not swallowed, slow provider does not block peers, header 429 ingests immediately, and replace drops orphans", async (t) => {
  const path = join(fixtureDir(t), "concurrent.json");
  let count = 0;
  let releaseFirst = () => {};
  const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const gated: QuotaSourceAdapter = {
    id: "gated", providers: ["a"], standard: "custom",
    async fetch() {
      count++;
      if (count === 1) await gate;
      return { a: snapshot(now + count, count === 1 ? 0.5 : 0.9) };
    },
  };
  const forceStore = new QuotaStore({ adapters: [gated], now: () => now + count });
  const first = forceStore.refresh(["a"]);
  const forced = forceStore.refresh(["a"], { force: true });
  releaseFirst();
  await first;
  assert.equal((await forced).a.windows[0].remaining, 0.9);
  assert.equal(count, 2);

  let releaseSlow = () => {};
  const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });
  const slowAgy: QuotaSourceAdapter = { id: "slow-agy", providers: ["antigravity-cli"], standard: "custom", async fetch() { await slowGate; return { "antigravity-cli": snapshot(now) }; } };
  const fastClaude: QuotaSourceAdapter = { id: "fast-claude", providers: ["anthropic"], standard: "custom", fetch: () => ({ anthropic: snapshot(now, 0.75) }) };
  const storeA = new QuotaStore({ adapters: [slowAgy, fastClaude], cachePath: path, lockWaitMs: 200, now: () => now });
  const storeB = new QuotaStore({ adapters: [slowAgy, fastClaude], cachePath: path, lockWaitMs: 200, now: () => now });
  const pendingA = storeA.refresh(["antigravity-cli"]);
  const fastResult = await storeB.refresh(["anthropic"]);
  assert.equal(fastResult.anthropic?.windows[0].remaining, 0.75);
  releaseSlow();
  assert.equal((await pendingA)["antigravity-cli"]?.windows[0].remaining, 0.8);

  const headerAdapter = createRateLimitHeaderAdapter({ id: "headers", providers: ["anthropic"] });
  const liveStore = new QuotaStore({ adapters: [fastClaude, headerAdapter], cacheTtlMs: 300_000, now: () => now + 10 });
  await liveStore.refresh(["anthropic"]);
  headerAdapter.record("anthropic", new Headers({ "retry-after": "30" }), now + 20);
  const after429 = await liveStore.refresh(["anthropic"]);
  assert.equal(after429.anthropic?.retryAfterAt, now + 30_020);

  liveStore.replace("anthropic", createStaticQuotaAdapter({ anthropic: snapshot(now, 0.4) }, "override-1"));
  liveStore.replace("anthropic", createStaticQuotaAdapter({ anthropic: snapshot(now, 0.6) }, "override-2"));
  assert.equal(liveStore.listAdapters().some((adapter) => adapter.id === "override-1"), false);
  assert.equal(liveStore.listAdapters().some((adapter) => adapter.id === "override-2"), true);
});
