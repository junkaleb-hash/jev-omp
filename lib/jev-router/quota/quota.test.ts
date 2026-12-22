import assert from "node:assert/strict";
import { existsSync, writeFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_CATALOG, catalogEntry, normalizeSeat } from "../catalog.ts";
import { rankCandidates } from "../ranker.ts";
import { createJevRouter } from "../router.ts";
import { fixtureDir } from "../test-fixtures.ts";
import {
  DEFAULT_QUOTA_POLICY, QuotaStore, classifyTier, createJsonFileQuotaAdapter, createRateLimitHeaderAdapter, createStaticQuotaAdapter,
  isQuotaSnapshot, openPlace, parseAnthropicRateLimitHeaders, parseOpenAiRateLimitHeaders, parseStandardRateLimitHeaders,
  resolveProviderSetting, standingOf, subscriptionKeyFor, summarizeStanding, windowsForModel,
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

test("short windows do not reduce pace or hold the pool and stale readings become unknown", () => {
  const windows = [{ id: "week", remaining: 0.9, durationMs: 1000, resetsAt: now + 300 },
    { id: "5h", remaining: 0.05, durationMs: 100, resetsAt: now + 100 }];
  const standing = standingOf(windows, 0.1, now);
  assert.equal(standing?.pace, 3);
  assert.equal(standing?.held, false);
  assert.equal(standing?.windows[1].held, true);
  assert.equal(classifyTier(standing), "surplus");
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
  assert.equal(subscriptionKeyFor("antigravity-cli", "claude-opus-5-6"), "antigravity-cli:3p");
  assert.deepEqual(windowsForModel(val, "antigravity-cli", "claude").map(({ id }) => id), ["generic", "third"]);
  assert.deepEqual(windowsForModel({ fetchedAt: now, windows: [{ id: "one", remaining: 0.2, scope: "OPUS" }] }, "anthropic", "claude-opus-5-6").map(({ id }) => id), ["one"]);
});

test("opus and sonnet aliases match family-wide scopes without breaking version-specific scopes", () => {
  assert.equal(subscriptionKeyFor("antigravity-cli", "opus"), "antigravity-cli:3p");
  assert.equal(subscriptionKeyFor("antigravity-cli", "sonnet"), "antigravity-cli:3p");

  const scoped: QuotaSnapshot = {
    fetchedAt: now,
    windows: [
      { id: "all", remaining: 0.9 },
      { id: "family-opus", remaining: 0.5, scope: "OPUS" },
      { id: "family-sonnet", remaining: 0.6, scope: "sonnet" },
      { id: "opus-5-5", remaining: 0.2, scope: "opus-5-5" },
      { id: "dated-5-5", remaining: 0.1, scope: "claude-opus-5-5-20260501" },
      { id: "dated-5-6", remaining: 0.4, scope: "claude-opus-5-6-20261201" },
    ],
  };
  const ids = (model: string) => windowsForModel(scoped, "anthropic", model).map(({ id }) => id);
  assert.deepEqual(ids("claude-opus-5-5"), ["all", "family-opus", "opus-5-5", "dated-5-5"]);
  assert.deepEqual(ids("claude-opus-5-6"), ["all", "family-opus", "dated-5-6"]);
  assert.deepEqual(ids("opus"), ["all", "family-opus", "dated-5-6"]);
  assert.deepEqual(ids("claude-sonnet-5-5"), ["all", "family-sonnet"]);
  assert.deepEqual(ids("claude-sonnet-5-6"), ["all", "family-sonnet"]);
  assert.deepEqual(ids("sonnet"), ["all", "family-sonnet"]);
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

test("a replacement adapter that fails keeps the last valid reading", async () => {
  const store = new QuotaStore({ adapters: [createStaticQuotaAdapter({ a: snapshot(now, 0.7) }, "original")], now: () => now });
  await store.refresh();
  store.replace("original", { id: "down", providers: ["a"], standard: "custom", fetch: () => { throw new Error("down"); } });
  assert.equal((await store.refresh(["a"])).a.windows[0].remaining, 0.7);
  assert.equal(store.getEntries().a.lastError?.code, "unavailable");
  store.replace("down", createStaticQuotaAdapter({ a: snapshot(now - 1, 0.4) }, "older"));
  assert.equal((await store.refresh(["a"])).a.windows[0].remaining, 0.4);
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

test("a cooldown holds stale, fresh and out-of-scope readings until expiry", () => {
  for (const fetchedAt of [now, now - 900_001]) {
    for (const windows of [[], [{ id: "claude", scope: "3p", remaining: 0 }], [{ id: "week", remaining: 1 }]]) {
      const reading = { fetchedAt, windows, retryAfterAt: now + 1 };
      const held = summarizeStanding("antigravity-cli", "gemini-4-neon", reading, undefined, now);
      assert.equal(held.stale, fetchedAt !== now);
      assert.equal(held.held, true);
      assert.equal(held.tier, "held");
      assert.equal(held.pace, 0);
      const released = summarizeStanding("antigravity-cli", "gemini-4-neon", reading, undefined, now + 1);
      assert.equal(released.held, false);
      assert.equal(released.tier, fetchedAt === now && windows[0]?.id === "week" ? "healthy" : "unknown");
    }
  }
});

test("explicit cooldowns round-trip without adapters and clear only cooldown windows", async (t) => {
  const provider = "google-ai-ultra";
  const cachePath = join(fixtureDir(t), "quota.json");
  const options = { cachePath, now: () => now };
  const store = new QuotaStore(options);
  store.clearCooldown(provider);
  assert.equal(existsSync(cachePath), false);
  assert.throws(() => store.recordCooldown(provider, Infinity), /expiry must be finite/);

  const peer = new QuotaStore(options);
  const recorded = store.recordCooldown(provider, now + 900_002);
  assert.deepEqual((await peer.refresh([provider]))[provider], recorded);
  assert.equal(peer.getEntries()[provider].adapterId, "cooldown");
  peer.clearCooldown(provider);
  assert.deepEqual(store.getQuota(), {});

  store.ingest(provider, { fetchedAt: now, retryAfterAt: now + 10, windows: [
    { id: "week", remaining: 1 }, { id: "retry-after", remaining: 0, resetsAt: now + 10 },
  ] });
  peer.recordCooldown(provider, now + 20, now + 1);
  assert.deepEqual(store.getQuota()[provider].windows.map(({ id }) => id), ["week", "retry-after", "cooldown"]);
  assert.equal(store.getQuota()[provider].fetchedAt, now);
  assert.equal(store.getQuota()[provider].retryAfterAt, now + 20);
  peer.clearCooldown(provider);
  assert.deepEqual(store.getQuota()[provider].windows.map(({ id, remaining }) => ({ id, remaining })), [{ id: "week", remaining: 1 }]);
  assert.equal(store.getQuota()[provider].retryAfterAt, undefined);
});

test("explicit cooldown writes fail under lock contention while ingest stays best effort", (t) => {
  const cachePath = join(fixtureDir(t), "quota.json");
  const store = new QuotaStore({ cachePath, lockWaitMs: 15, now: () => now });
  store.recordCooldown("a", now + 100);
  writeFileSync(cachePath + ".lock", "");
  assert.throws(() => store.recordCooldown("a", now + 200), /Quota cache is busy/);
  assert.throws(() => store.clearCooldown("a"), /Quota cache is busy/);
  store.ingest("a", snapshot(now));
  assert.equal(store.getQuota().a.retryAfterAt, now + 100);
  utimesSync(cachePath + ".lock", new Date(0), new Date(0));
  assert.equal(store.recordCooldown("a", now + 200).retryAfterAt, now + 200);
  store.clearCooldown("a");
  assert.deepEqual(store.getQuota(), {});
});

for (const persist of [false, true]) {
  test(`adapter refresh respects cooldown commits ${persist ? "on disk" : "in memory"}`, async (t) => {
    const cachePath = persist ? join(fixtureDir(t), "quota.json") : undefined;
    let clock = now;
    let retryAfterAt: number | undefined;
    const adapter: QuotaSourceAdapter = {
      id: "meter", providers: ["a"], standard: "custom",
      fetch: () => ({ a: { ...snapshot(clock, 1), retryAfterAt } }),
    };
    const options = { cachePath, now: () => clock };
    const store = new QuotaStore({ ...options, adapters: [adapter], cacheTtlMs: 120_000 });
    const writer = persist ? new QuotaStore(options) : store;
    await store.refresh();
    writer.recordCooldown("a", now + 300_000);
    retryAfterAt = now + 240_000;
    clock += 120_000;
    const during = (await store.refresh()).a;
    assert.equal(during.fetchedAt, clock);
    assert.equal(during.retryAfterAt, now + 300_000);
    assert.equal(summarizeStanding("a", "model", during, undefined, clock).held, true);
    retryAfterAt = now + 360_000;
    clock += 120_000;
    assert.equal((await store.refresh()).a.retryAfterAt, retryAfterAt);
    retryAfterAt = undefined;
    clock += 120_000;
    const after = (await store.refresh()).a;
    assert.equal(after.retryAfterAt, undefined);
    assert.equal(summarizeStanding("a", "model", after, undefined, clock).tier, "healthy");
    writer.recordCooldown("a", clock + 100);
    store.replace("a", createStaticQuotaAdapter({ a: snapshot(clock, 0.9) }, "replacement"));
    const replaced = (await store.refresh()).a;
    assert.equal(replaced.windows[0].remaining, 0.9);
    assert.equal(replaced.retryAfterAt, clock + 100);
  });
}

for (const measuredBefore of [false, true]) {
  test(`a cooldown recorded mid-refresh keeps the incoming reading ${measuredBefore ? "over an older one" : "of an unread pool"}`, async () => {
    let clock = now;
    let remaining = 0.5;
    let duringFetch = () => {};
    const store = new QuotaStore({ now: () => clock, adapters: [{
      id: "meter", providers: ["a"], standard: "provider-cli",
      fetch: (context) => {
        duringFetch();
        return { a: snapshot(context!.now, remaining) };
      },
    }] });
    if (measuredBefore) await store.refresh();
    clock += 1000;
    const startedAt = clock;
    remaining = 0.02;
    duringFetch = () => {
      clock += 10;
      store.recordCooldown("a", clock + 30_000);
    };
    const reading = (await store.refresh(["a"], { force: true })).a;
    assert.deepEqual(reading.windows.map((window) => [window.id, window.remaining]), [["week", 0.02]]);
    assert.equal(reading.fetchedAt, startedAt);
    assert.equal(reading.retryAfterAt, startedAt + 30_010);
  });
}

test("a cleared header cooldown stays cleared until the next 429", async () => {
  const adapter = createRateLimitHeaderAdapter({ providers: ["a", "b"] });
  const store = new QuotaStore({ adapters: [adapter], now: () => now });
  adapter.record("a", new Headers({ "retry-after": "30" }), now);
  adapter.record("b", new Headers({ "retry-after": "30", "x-ratelimit-limit": "100", "x-ratelimit-remaining": "40" }), now);
  const held = await store.refresh();
  assert.deepEqual([held.a.retryAfterAt, held.b.retryAfterAt], [now + 30_000, now + 30_000]);
  adapter.record("b", new Headers({ "retry-after": "30", "x-ratelimit-limit": "100", "x-ratelimit-remaining": "30" }), now + 1);
  store.clearCooldown("a");
  store.clearCooldown("b");
  const cleared = await store.refresh();
  assert.equal(cleared.a, undefined);
  assert.deepEqual([cleared.b.retryAfterAt, cleared.b.windows[0].remaining], [undefined, 0.3]);
  adapter.record("a", new Headers({ "retry-after": "60" }), now);
  assert.equal((await store.refresh()).a.retryAfterAt, now + 60_000);
});

test("a refresh preserves cooldown writes made while its adapter is running", async (t) => {
  const cachePath = join(fixtureDir(t), "quota.json");
  let reply: (value: Record<string, QuotaSnapshot>) => void;
  let started: () => void;
  const adapter: QuotaSourceAdapter = {
    id: "delayed", providers: ["a"], standard: "custom",
    fetch: () => new Promise((resolve) => { reply = resolve; started(); }),
  };
  const options = { cachePath, now: () => now };
  const store = new QuotaStore({ ...options, adapters: [adapter] });
  const peer = new QuotaStore(options);
  for (const writeCooldown of [true, false]) {
    const fetching = new Promise<void>((resolve) => { started = resolve; });
    const pending = store.refresh(["a"], { force: true });
    await fetching;
    if (writeCooldown) {
      peer.recordCooldown("a", now + 100);
      reply!({ a: snapshot(now, 1) });
    } else {
      peer.clearCooldown("a");
      reply!({});
    }
    const reading = (await pending).a;
    assert.equal(reading.retryAfterAt, writeCooldown ? now + 100 : undefined);
    assert.equal(reading.windows[0].id, "week");
  }
});

const HOUR = 3_600_000;

test("provider settings prefer the exact pool, then the family wildcard, then the family", () => {
  const values = { "commandcode-2": 1, "commandcode-*": 2, commandcode: 3, "opencode-go": 4 };
  const resolve = (pool: string, from: Record<string, number> = values) => resolveProviderSetting(from, pool, 9);
  assert.deepEqual(["commandcode-2", "commandcode-3", "commandcode_4", "opencode-go", "commandcodex", "toString"].map((pool) => resolve(pool)),
    [1, 2, 2, 4, 9, 9]);
  assert.equal(resolve("commandcode-3", { commandcode: 3 }), 3);
  assert.equal(resolveProviderSetting(undefined, "commandcode", 9), 9);
});

test("a six-hour pool stays fresh while other pools still expire after fifteen minutes", () => {
  const policy = { ...DEFAULT_QUOTA_POLICY, providerMaxAgeMs: { "opencode-go": 6 * HOUR, commandcode: 6 * HOUR } };
  const stale = (pool: string, age: number) => summarizeStanding(pool, "model", snapshot(now - age), policy, now).stale;
  for (const pool of ["opencode-go", "commandcode", "commandcode-2"]) {
    assert.equal(stale(pool, 2 * HOUR), false);
    assert.equal(stale(pool, 6 * HOUR + 1), true);
  }
  assert.equal(stale("anthropic", 2 * HOUR), true);
});

test("Command Code accounts keep no reserve unless the caller sets one", () => {
  const low = { fetchedAt: now, windows: [{ id: "monthly", remaining: 0.08, durationMs: 100, resetsAt: now + 100 }] };
  const held = (pool: string, policy = DEFAULT_QUOTA_POLICY) => summarizeStanding(pool, "model", low, policy, now).held;
  assert.deepEqual(["commandcode", "commandcode-2", "other"].map((pool) => held(pool)), [false, false, true]);
  const providerReserve = { ...DEFAULT_QUOTA_POLICY.providerReserve, "commandcode-*": 0.1 };
  assert.equal(held("commandcode-2", { ...DEFAULT_QUOTA_POLICY, providerReserve }), true);
});

test("a router with a six-hour pool does not read the provider again after two hours", async () => {
  let clock = now;
  const reads: string[] = [];
  const pool = "commandcode-2";
  const router = createJevRouter({
    env: {}, judges: [], quotaPolicy: { providerMaxAgeMs: { commandcode: 6 * HOUR } },
    quotaStoreOptions: { cacheTtlMs: { commandcode: 6 * HOUR, other: 6 * HOUR }, now: () => clock },
    quotaAdapters: [{
      id: "meter", providers: [pool, "other"], standard: "custom",
      fetch: (context) => {
        reads.push(...context!.providers);
        return Object.fromEntries(context!.providers.map((provider) => [provider, snapshot(clock)]));
      },
    }],
  });
  const route = () => router.route({ brief: "task", now: clock, seats: [
    { agent: "pi", model: `${pool}/deepseek-v4.1-flash` }, { agent: "pi", model: "other/deepseek-v4.1-flash" },
  ] });
  await route();
  assert.deepEqual(reads.splice(0).sort(), [pool, "other"]);
  clock += 2 * HOUR;
  const later = await route();
  assert.deepEqual(reads.splice(0), ["other"]);
  assert.equal(later.candidates.find(({ seat }) => seat.quotaPool === pool)?.quota.stale, false);
  clock += 4 * HOUR;
  await route();
  assert.deepEqual(reads.sort(), [pool, "other"]);
});

test("Command Code subscriptions survive the price step next to a free model", () => {
  const seats = [
    { agent: "pi", model: "commandcode/deepseek/deepseek-v4.1-flash" },
    { agent: "pi", model: "commandcode-2/deepseek/deepseek-v4.1-flash" },
    { agent: "pi", model: "opencode-free/muse-ember-1.1:free", billingModel: "free" as const },
  ].map((seat) => normalizeSeat(seat, DEFAULT_CATALOG));
  const billing = (model: string) => normalizeSeat({ agent: "pi", model }, DEFAULT_CATALOG).billingModel;
  assert.deepEqual(seats.map(({ billingModel }) => billingModel), ["subscription", "subscription", "free"]);
  assert.equal(billing("commandcodex/deepseek-v4.1-flash"), "payg");
  const { steps } = rankCandidates({ seats, catalog: DEFAULT_CATALOG, kind: "backend", now });
  assert.deepEqual(steps.find(({ name }) => name === "price"), {
    name: "price", status: "skipped", kept: seats.map(({ key }) => key), removed: [], detail: "Subscription pools are balanced by quota.",
  });
});

test("Muse Ember 1.1 on Command Code is a known Meta model billed to the commandcode subscription", () => {
  const seat = (model: string) => normalizeSeat({ agent: "pi", model }, DEFAULT_CATALOG);
  const { vendor, quotaPool, billingModel, short } = seat("commandcode/meta/muse-ember-1.1");
  assert.deepEqual({ vendor, quotaPool, billingModel, short }, { vendor: "meta", quotaPool: "commandcode", billingModel: "subscription", short: "ember" });
  assert.deepEqual(catalogEntry(DEFAULT_CATALOG, "muse-ember-1.1-high"), DEFAULT_CATALOG.models["muse-ember-1.1"]);
  assert.equal(seat("meta/muse-ember-1.1").billingModel, "payg");
});

for (const untilReset of [30_000, HOUR]) test(`a window that passes its reset ${untilReset / 1000} s after a read is read again at once`, async () => {
  let clock = now;
  let calls = 0;
  const store = new QuotaStore({ now: () => clock, cacheTtlMs: 6 * HOUR, maxAgeMs: 6 * HOUR, errorBackoffMs: 60_000, adapters: [{
    id: "meter", providers: ["a"], standard: "custom",
    fetch: () => {
      calls++;
      if (calls === 2) throw new Error("down");
      return { a: { fetchedAt: clock, windows: [
        { id: "monthly", remaining: 0.5 }, { id: "five_hour", remaining: calls === 1 ? 0.2 : 0.9, resetsAt: clock + untilReset },
      ] } };
    },
  }] });
  await store.refresh();
  clock += untilReset - 1;
  await store.refresh();
  assert.equal(calls, 1);
  clock += 1;
  assert.equal((await store.refresh()).a.windows[1].remaining, 0.2);
  assert.equal(calls, 2);
  clock += 59_999;
  await store.refresh();
  assert.equal(calls, 2);
  clock += 1;
  assert.equal((await store.refresh()).a.windows[1].remaining, 0.9);
  assert.equal(calls, 3);
});

for (const [name, window] of [["a passed reset", { remaining: 1, resetsAt: now - 1000 }], ["an empty window without a reset", { remaining: 0 }]] as const)
test(`a source that keeps reporting ${name} is read again every two minutes, not on every call`, async () => {
  let clock = now;
  let calls = 0;
  const store = new QuotaStore({ now: () => clock, cacheTtlMs: 6 * HOUR, maxAgeMs: 6 * HOUR, adapters: [{
    id: "meter", providers: ["a"], standard: "custom",
    fetch: () => { calls++; return { a: { fetchedAt: clock, windows: [{ id: "five_hour", ...window }] } }; },
  }] });
  for (const wait of [0, 1000, 118_999]) {
    clock += wait;
    await store.refresh();
    assert.equal(calls, 1);
  }
  clock += 1;
  await store.refresh();
  assert.equal(calls, 2);
});

test("the cache keeps each account, and headers and cooldowns apply to all of them", async (t) => {
  const cachePath = join(fixtureDir(t), "quota.json");
  const week = (remaining: number) => ({ id: "week", remaining });
  const reading = { fetchedAt: now, windows: [week(0.9)], accounts: [[week(0.02)], [week(0.9)]] };
  const open = () => new QuotaStore({ cachePath, now: () => now, adapters: [{ id: "meter", providers: ["a"], standard: "custom", fetch: () => ({ a: reading }) }] });
  const ids = () => open().getQuota().a.accounts?.map((windows) => windows.map(({ id, remaining }) => `${id}=${remaining}`));
  await open().refresh();
  assert.deepEqual(ids(), [["week=0.02"], ["week=0.9"]]);
  open().ingest("a", { fetchedAt: now + 1, windows: [{ id: "requests", remaining: 0.3 }] });
  open().recordCooldown("a", now + 100);
  assert.deepEqual(ids(), [["week=0.02", "requests=0.3", "cooldown=0"], ["week=0.9", "requests=0.3", "cooldown=0"]]);
  open().clearCooldown("a");
  assert.deepEqual(ids(), [["week=0.02", "requests=0.3"], ["week=0.9", "requests=0.3"]]);
  for (const accounts of [[], [[]], [[{ id: "week", remaining: 2 }]], "x"]) assert.equal(isQuotaSnapshot({ ...reading, accounts }), false);
});

test("a store that waited for a peer keeps the peer's newer full reading", async (t) => {
  const cachePath = join(fixtureDir(t), "quota.json");
  let release = () => {};
  let started = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const fetching = new Promise<void>((resolve) => { started = resolve; });
  const open = (fetch: QuotaSourceAdapter["fetch"]) =>
    new QuotaStore({ cachePath, now: () => now + 1000, adapters: [{ id: "meter", providers: ["a"], standard: "custom", fetch }] });
  const first = open(async () => { started(); await gate; return { a: snapshot(now + 500, 0.02) }; }).refresh(["a"], { force: true });
  await fetching;
  const second = open(() => ({ a: snapshot(now + 100, 0.9) })).refresh(["a"], { force: true });
  release();
  await first;
  assert.equal((await second).a.windows[0].remaining, 0.02);
});

test("a full reading replaces windows that a mid-refresh header added or the provider dropped", async () => {
  let clock = now;
  let fetched: QuotaSnapshot = { fetchedAt: now, windows: [{ id: "weekly", remaining: 0.5 }, { id: "promo", remaining: 0.01 }] };
  let duringFetch = () => {};
  const store = new QuotaStore({ now: () => clock, adapters: [{
    id: "meter", providers: ["a"], standard: "custom", fetch: () => { duringFetch(); return { a: fetched }; },
  }] });
  await store.refresh();
  store.ingest("a", { fetchedAt: now + 1, windows: [{ id: "requests", remaining: 0.3 }] });
  const ids = () => store.getQuota().a.windows.map(({ id }) => id);
  assert.deepEqual(ids(), ["weekly", "promo", "requests"]);

  clock += 10_000;
  duringFetch = () => store.ingest("a", { fetchedAt: clock + 5, windows: [{ id: "requests", remaining: 0.1 }], retryAfterAt: clock + 500 });
  fetched = { fetchedAt: clock, windows: [{ id: "weekly", remaining: 0.4 }] };
  const replaced = (await store.refresh(["a"], { force: true })).a;
  assert.deepEqual(replaced.windows.map(({ id, remaining }) => [id, remaining]), [["weekly", 0.4]]);
  assert.equal(replaced.retryAfterAt, clock + 500);

  duringFetch = () => {};
  fetched = { fetchedAt: now - 1, windows: [{ id: "weekly", remaining: 1 }] };
  assert.equal((await store.refresh(["a"], { force: true })).a.windows[0].remaining, 0.4);
});

test("a rate-limited source waits for its retry time, across stores and later sources, unless forced", async (t) => {
  const cachePath = join(fixtureDir(t), "quota.json");
  let clock = now;
  let calls = 0;
  let retryAfterAt: number | undefined = now + 300_000;
  const limited: QuotaSourceAdapter = {
    id: "limited", providers: ["a"], standard: "provider-api",
    fetch: () => { calls++; return { a: { code: "http_error", message: "Quota endpoint returned HTTP 429.", retryAfterAt } }; },
  };
  const silent: QuotaSourceAdapter = { id: "silent", providers: ["a"], standard: "custom", fetch: () => ({}) };
  const open = () => new QuotaStore({ adapters: [limited, silent], cachePath, now: () => clock, errorBackoffMs: 60_000 });
  await open().refresh();
  assert.equal(open().getEntries().a.lastError?.retryAfterAt, now + 300_000);
  clock += 299_999;
  await open().refresh();
  assert.equal(calls, 1);
  const askedFor = retryAfterAt;
  retryAfterAt = undefined;
  await open().refresh(["a"], { force: true });
  assert.equal(calls, 2);
  assert.equal(open().getEntries().a.lastError?.retryAfterAt, askedFor, "a later plain failure keeps the wait");
  clock += 1;
  retryAfterAt = clock + 1;
  await open().refresh(["a"], { force: true });
  clock += 59_999;
  await open().refresh();
  assert.equal(calls, 3);
  clock += 1;
  const lastFinite = retryAfterAt;
  retryAfterAt = Infinity;
  await open().refresh();
  assert.equal(calls, 4);
  assert.equal(open().getEntries().a.lastError?.retryAfterAt, lastFinite);
});

const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const MONTH = 30 * DAY;

test("long-window comfort zone keeps high-remaining windows healthy, ignores short windows, and preserves surplus, tight, held, and 429 cooldowns", () => {
  const win = (id: string, remaining: number, timeLeft: number, durationMs = WEEK) =>
    ({ id, remaining, durationMs, resetsAt: now + timeLeft * durationMs });

  for (const [label, windows, reserve, expectedRawPace] of [
    ["7d 86% / 95.3%", [win("gemini-weekly", 0.86, 0.953)], 0.15, 0.86 / 0.953],
    ["7d 77% / 86.1%", [win("seven_day", 0.77, 0.861)], 0.15, 0.77 / 0.861],
    ["7d 94% / 99.4%", [win("seven_day", 0.94, 0.994)], 0.15, 0.94 / 0.994],
    ["30d 88% / 96.7%", [win("monthly", 0.88, 0.967, MONTH)], 0, 0.88 / 0.967],
  ] as const) {
    const standing = standingOf(windows, reserve, now);
    assert.equal(classifyTier(standing), "healthy", label);
    assert.ok(standing!.pace >= DEFAULT_QUOTA_POLICY.healthyPace, label);
    assert.ok(Math.abs(standing!.windows[0].pace - expectedRawPace) < 1e-9, `${label} keeps raw window pace`);
  }

  assert.equal(classifyTier(standingOf([win("weekly", 0.5, 1)], 0.15, now)), "healthy");
  assert.equal(classifyTier(standingOf([win("weekly", 0.49, 1)], 0.15, now)), "tight");

  const place = openPlace([["primary"], ["backup"]], (member) =>
    member === "primary" ? standingOf([win("gemini-weekly", 0.86, 0.953)], 0.15, now) : standingOf([win("seven_day", 1, 1)], 0.15, now));
  assert.deepEqual(place, { members: ["primary"], tier: "healthy", held: [], tight: [] });

  const surplus = standingOf([win("weekly", 0.6, 0.3)], 0.15, now);
  assert.equal(classifyTier(surplus), "surplus");
  assert.equal(surplus?.pace, 2);

  assert.equal(classifyTier(standingOf([win("weekly", 0.45, 0.9)], 0.15, now)), "tight");
  assert.equal(classifyTier(standingOf([win("weekly", 0.45, 0.45)], 0.15, now)), "healthy");
  assert.equal(classifyTier(standingOf([win("weekly", 0.1, 0.9)], 0.15, now)), "held");

  for (const shortRemaining of [0.1, 0.05]) {
    const withLowShort = standingOf([win("weekly", 0.8, 0.95), win("five_hour", shortRemaining, 0.8, 5 * HOUR)], 0.15, now);
    assert.equal(classifyTier(withLowShort), "healthy");
    assert.equal(withLowShort?.held, false);
    assert.equal(withLowShort?.windows.length, 2);
  }

  const cooling = summarizeStanding("anthropic", "claude-opus-5-6", {
    fetchedAt: now, retryAfterAt: now + 60_000,
    windows: [win("seven_day", 0.86, 0.953), win("five_hour", 0.05, 0.8, 5 * HOUR)],
  }, DEFAULT_QUOTA_POLICY, now);
  assert.equal(cooling.tier, "held");
  assert.equal(cooling.held, true);
  assert.equal(cooling.pace, 0);

  const highHealthy = { ...DEFAULT_QUOTA_POLICY, healthyPace: 1.1, surplusPace: 1.5 };
  assert.equal(classifyTier(standingOf([win("weekly", 0.8, 1)], 0.15, now, highHealthy), highHealthy), "healthy");
  const lowSurplus = { ...DEFAULT_QUOTA_POLICY, healthyPace: 0.8, surplusPace: 0.9 };
  assert.equal(classifyTier(standingOf([win("weekly", 0.6, 1)], 0.15, now, lowSurplus), lowSurplus), "healthy");
});
