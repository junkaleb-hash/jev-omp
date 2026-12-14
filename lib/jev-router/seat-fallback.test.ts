import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_CATALOG, DEFAULT_QUOTA_POLICY, DEFAULT_SEAT_FALLBACK_THRESHOLD, DEFAULT_TIER_POLICY, QuotaStore,
  applyTierSeatFallbacks, createJevRouter, inferBillingModel, normalizeSeat, parseSeatFallbacks, parseTierPolicy,
  routeTask, seatExhaustion, seatKey,
} from "./index.ts";
import { choice } from "./test-fixtures.ts";
import type {
  DecisionDetails, JevRouterOptions, QuotaSnapshot, RouteRequest, SeatFallbackMap, SeatSpec, TierPolicy,
} from "./index.ts";

const now = 2_000_000;
const agyPool = "antigravity-cli";
const ultraPool = "google-ai-ultra";
const neon = { agent: "antigravity", model: "gemini-4-neon", efforts: ["high"] } satisfies SeatSpec;
const ultra = { agent: "pi", model: "google-ai-ultra/gemini-4-neon" } satisfies SeatSpec;
const other = { agent: "pi", model: "alternate/gemini-4-neon" } satisfies SeatSpec;
const opus = { agent: "claude", model: "claude-opus-5-5", efforts: ["high"] } satisfies SeatSpec;
const hydrogen = { agent: "antigravity", model: "gemini-4-hydrogen", efforts: ["low", "medium", "high"] } satisfies SeatSpec;
const ultraHydrogen = { agent: "pi", model: "google-ai-ultra/gemini-4-hydrogen" } satisfies SeatSpec;
const sol = { agent: "codex", model: "gpt-6.2-sol", efforts: ["high"] } satisfies SeatSpec;

const [neonKey, ultraKey, otherKey, opusKey, hydrogenKey, ultraHydrogenKey, solKey] =
  [neon, ultra, other, opus, hydrogen, ultraHydrogen, sol].map(seatKey);
const fallback = { [neonKey]: ultra };
const reading = (remaining: number, extra: Partial<QuotaSnapshot> = {}): QuotaSnapshot => ({
  fetchedAt: now, windows: [{ id: "week", remaining }], ...extra,
});
const nearReset = (remaining: number) => reading(remaining, {
  windows: [{ id: "week", remaining, durationMs: 1000, resetsAt: now + 60 }],
});
const cooling = reading(1, { fetchedAt: 0, retryAfterAt: now + 100 });
const request = { brief: "Task", now, role: "perf", seats: [neon] } satisfies RouteRequest;

function options(kind = "review", difficulty = "substantial"): JevRouterOptions {
  return {
    judges: [], quotaAdapters: [], seatFallbacks: fallback,
    judgeClient: { async decide() { return { answers: { kind: choice(kind), difficulty: choice(difficulty) }, ms: 1, attempts: [] }; } },
  };
}

function liveStore(primary: QuotaSnapshot) {
  let calls = 0;
  const store = new QuotaStore({
    now: () => now,
    adapters: [{
      id: "fixture", providers: [agyPool], standard: "custom",
      fetch: (context) => {
        assert.deepEqual(context?.providers, [agyPool]);
        calls++;
        return { [agyPool]: primary };
      },
    }],
  });
  return { store, calls: () => calls };
}

function assertHidden(route: DecisionDetails, key: string) {
  assert.ok(route.candidates.every(({ seat }) => seat.key !== key));
  assert.ok(route.steps.every(({ kept, removed, detail }) =>
    !kept.includes(key) && !removed.includes(key) && !detail?.includes(key)));
  assert.ok(!route.summary.includes(key));
}

test("0.06 keeps the standby out of single-seat routing and ten turns of classic rotation", async () => {
  const router = createJevRouter(options());
  const quotaSnapshots = { [agyPool]: nearReset(0.06) };
  const single = await router.route({ ...request, quotaSnapshots });
  assert.equal(single.seat.key, neonKey);
  assert.equal(single.seatFallback, null);
  assert.deepEqual(single.seatFallbacks, []);
  assert.equal(single.steps[0].name, "seat-fallback");
  assert.equal(single.steps[0].status, "skipped");
  assertHidden(single, ultraKey);

  for (const [remaining, active, hidden] of [[0.06, neonKey, ultraKey], [0.05, ultraKey, neonKey]] as const) {
    const picked = [];
    for (let turn = 0; turn < 10; turn++) {
      const route = await router.route({
        ...request, seats: [neon, opus], quotaSnapshots: { [agyPool]: nearReset(remaining) },
      });
      assert.equal(route.rule, "quota");
      assert.deepEqual(route.candidates.map(({ seat }) => seat.key), [active, opusKey]);
      if (remaining === 0.06) assertHidden(route, hidden);
      picked.push(route.seat.key);
    }
    assert.equal(picked.filter((key) => key === active).length, 5);
    assert.equal(picked.filter((key) => key === opusKey).length, 5);
  }
});

for (const [label, primary, reason, remaining] of [
  ["5%", reading(0.05), "exhausted", 0.05],
  ["0%", reading(0), "exhausted", 0],
  ["stale cooldown", cooling, "cooldown", 0],
] as const) {
  test(`live ${label} swaps a fixed role even without a standby adapter`, async () => {
    for (const efforts of [["high"], ["low", "medium", "high"]]) {
      const live = liveStore(primary);
      const router = createJevRouter({ ...options(), quotaStore: live.store });
      const decision = await router.route({ ...request, seats: [{ ...neon, efforts }] });
      assert.equal(live.calls(), 1);
      assert.equal(decision.quota.source, "store");
      assert.equal(decision.quota.byPool[ultraPool], undefined);
      assert.equal(decision.seat.key, ultraKey);
      assert.equal(decision.seat.vendor, "google");
      assert.equal(decision.effort, efforts.length > 1 ? "medium" : "high");
      assert.equal(decision.rule, "seat-fallback");
      assert.deepEqual(decision.allowedEfforts, efforts);
      assert.equal(decision.classification.difficulty?.asked ?? false, efforts.length > 1);
      const application = { from: neonKey, to: ultraKey, reason, remaining, threshold: 0.05 };
      assert.deepEqual(decision.seatFallback, application);
      assert.deepEqual(decision.seatFallbacks, [application]);
      assert.deepEqual([decision.steps[0].name, decision.steps[0].status, decision.steps[0].removed, decision.steps[0].kept],
        ["seat-fallback", "applied", [neonKey], [ultraKey]]);
      assert.ok(decision.steps[0].detail?.includes(ultraKey));
      assert.ok(decision.summary.includes(ultraKey) && decision.summary.includes(neonKey));
    }
  });
}

test("a quota retry can replace its excluded primary before ranking", async () => {
  const live = liveStore(cooling);
  const router = createJevRouter({ ...options(), quotaStore: live.store });
  const decision = await router.route({ ...request, seats: [neon, opus], excludeSeat: neonKey, excludeVendor: "anthropic" });
  assert.equal(live.calls(), 1);
  assert.equal(decision.seat.key, ultraKey);
  assert.deepEqual(decision.steps[0].removed, [neonKey]);
  assert.ok(decision.candidates.every(({ seat }) => seat.key !== neonKey));
});

test("a primary whose short cooldown expired is measured again before it gets work", async () => {
  for (const left of [0.02, 0.8]) {
    let clock = now;
    const store = new QuotaStore({ now: () => clock, adapters: [{
      id: "meter", providers: [agyPool], standard: "provider-cli",
      fetch: () => ({ [agyPool]: { fetchedAt: clock, windows: [{ id: "week", remaining: left }] } }),
    }] });
    store.recordCooldown(agyPool, now + 30_000);
    clock += 31_000;
    const decision = await createJevRouter({ ...options(), quotaStore: store }).route({ ...request, now: clock });
    assert.equal(decision.seat.key, left === 0.02 ? ultraKey : neonKey);
  }
});

test("a stale cooldown on a standby uses the next chain entry or returns to the ordinary pool", async () => {
  const live = liveStore(reading(0));
  live.store.recordCooldown(ultraPool, now + 100, 0);
  const router = createJevRouter({ ...options(), quotaStore: live.store });
  for (const tierPolicy of [undefined, DEFAULT_TIER_POLICY]) {
    const input = { ...request, seats: [neon, opus], tierPolicy };
    const chain = await router.route({ ...input, seatFallbacks: { [neonKey]: [ultra, other] }, excludeVendor: "anthropic" });
    assert.equal(chain.seat.key, otherKey);
    assertHidden(chain, ultraKey);
    assert.equal(chain.quota.byPool[ultraPool]?.retryAfterAt, now + 100);
    const blocked = await router.route(input);
    assert.equal(blocked.seat.key, opusKey);
    assert.equal(blocked.steps[0].status, "skipped");
    assertHidden(blocked, ultraKey);
    live.store.clearCooldown(ultraPool);
    const released = await router.route({ ...input, excludeVendor: "anthropic" });
    assert.equal(released.seat.key, ultraKey);
    live.store.recordCooldown(ultraPool, now + 100, 0);
  }
});

test("a standby may be excluded by key, vendor, effort, duplicate key, or its own exhaustion", async () => {
  const restricted = { ...ultra, efforts: ["medium"] };
  const duplicate = { ...opus, key: ultraKey };
  const router = createJevRouter(options());
  const base = { ...request, quotaSnapshots: { [agyPool]: reading(0) } };
  for (const [input, chain] of [
    [{ excludeSeat: ultraKey }, [ultra, other]],
    [{ excludeVendor: "google" }, [ultra, { ...other, vendor: "alternate" }]],
    [{ effort: "high" }, [restricted, other]],
    [{ seats: [neon, duplicate], excludeVendor: "anthropic" }, [ultra, other]],
    [{ quotaSnapshots: { ...base.quotaSnapshots, [ultraPool]: reading(0.05) } }, [ultra, other]],
  ] as const) {
    const decision = await router.route({ ...base, ...input, seatFallbacks: { [neonKey]: chain } });
    assert.equal(decision.seat.key, otherKey);
    assert.deepEqual(decision.seatFallbacks?.map(({ to }) => to), [otherKey]);
  }
  const allowed = await router.route({
    ...base, seats: [{ ...neon, efforts: ["medium", "high"] }], effort: "medium", seatFallbacks: { [neonKey]: [restricted, other] },
  });
  assert.equal(allowed.seat.key, ultraKey);
  assert.deepEqual(allowed.allowedEfforts, ["medium"]);
  assert.equal((await router.route(base)).seat.key, ultraKey);
});

test("review skips a standby from the same vendor as an unrelated wave author in both routing modes", async () => {
  const router = createJevRouter(options());
  const input = {
    ...request, role: "review", seats: [neon, opus], quotaSnapshots: { [agyPool]: reading(0) },
    seatFallbacks: { [neonKey]: [ultra, { ...other, vendor: "alternate" }] },
  };
  for (const tierPolicy of [undefined, DEFAULT_TIER_POLICY]) {
    const authored = await router.route({ ...input, tierPolicy, waveAuthors: ["antigravity:gemini-4-carbon"] });
    assert.deepEqual(authored.seatFallbacks?.map(({ to }) => to), [otherKey]);
    assertHidden(authored, ultraKey);
    const clear = await router.route({ ...input, tierPolicy, waveAuthors: ["codex:gpt-6.2-sol"] });
    assert.deepEqual(clear.seatFallbacks?.map(({ to }) => to), [ultraKey]);
  }
});

for (const customKeys of [false, true]) {
  test(`classic review follows ${customKeys ? "custom" : "default"} author keys in both directions`, async () => {
    const primary = customKeys ? { ...neon, key: "writer-primary" } : neon;
    const standby = customKeys ? { ...ultra, key: "writer-standby" } : ultra;
    const primaryKey = seatKey(primary);
    const standbyKey = seatKey(standby);
    const router = createJevRouter({ ...options(), seatFallbacks: { [primaryKey]: standby } });
    for (const role of ["review", "perf"]) {
      for (const [left, author, active] of [[0, primaryKey, standbyKey], [1, standbyKey, primaryKey]] as const) {
        const input = { ...request, role, seats: [primary, opus], quotaSnapshots: { [agyPool]: reading(left) } };
        const decision = await router.route({ ...input, waveAuthors: [author] });
        assert.equal(decision.seat.key, opusKey);
        const expectedRemoved = role === "review" && left === 0 ? primaryKey : active;
        assert.deepEqual(decision.steps.find(({ name }) => name === "avoid-wave-authors")?.removed, [expectedRemoved]);
        const control = await router.route({ ...input, excludeSeat: opusKey });
        assert.equal(control.seat.key, active);
      }
    }
  });
}

test("a stand-in that runs another model does not make its primary a wave author", async () => {
  const solStandIn = { ...sol, key: "sol-stand-in" };
  for (const tierPolicy of [undefined, { mainTier: { primary: [neon, opus] } }]) {
    const router = createJevRouter(options());
    const input = {
      ...request, role: "review", tierPolicy, seats: [neon, opus], quotaSnapshots: {}, waveAuthors: [opusKey],
      seatFallbacks: { [neonKey]: [ultra, opus, solStandIn] },
    };
    for (let turn = 0; turn < 4; turn++) assert.equal((await router.route(input)).seat.key, neonKey);
    const swapped = await router.route({
      ...input, quotaSnapshots: { [agyPool]: reading(0), [ultraPool]: reading(0) },
    });
    assert.equal(swapped.seat.key, solStandIn.key);
  }
});

test("an author on another channel of the same model cannot review through a stand-in", async () => {
  const router = createJevRouter(options("review"));
  const input = { ...request, seats: [neon, opus], quotaSnapshots: { [agyPool]: reading(0) } };
  for (const role of ["review", "perf"]) {
    for (let turn = 0; turn < 4; turn++) {
      const decision = await router.route({ ...input, role, waveAuthors: ["devin:gemini-4-neon-high"] });
      assert.equal(decision.seat.key, opusKey);
    }
  }
  assert.equal((await router.route({ ...input, role: "review", waveAuthors: [opusKey] })).seat.key, ultraKey);
});

test("scope mismatches, stale windows, missing readings and elapsed resets leave the primary in place", async () => {
  const router = createJevRouter(options());
  const readings = [
    undefined,
    reading(0, { fetchedAt: 0, retryAfterAt: now }),
    reading(0, { windows: [{ id: "3p", scope: "3p", remaining: 0 }] }),
    reading(0, { windows: [{ id: "ended", remaining: 0, resetsAt: now }] }),
  ];
  const seat = normalizeSeat(neon, DEFAULT_CATALOG);
  for (const [index, snapshot] of readings.entries()) {
    const decision = await router.route({ ...request, quotaSnapshots: snapshot ? { [agyPool]: snapshot } : {} });
    assert.equal(decision.seat.key, neonKey);
    assertHidden(decision, ultraKey);
    assert.deepEqual(seatExhaustion(seat, snapshot, DEFAULT_QUOTA_POLICY, now), {
      exhausted: false, reason: null, remaining: index === 3 ? 1 : null,
    });
  }
  const snapshot = reading(1, { windows: [{ id: "week", remaining: 1 }, { id: "day", remaining: 0.03 }] });
  assert.deepEqual(seatExhaustion(seat, snapshot, DEFAULT_QUOTA_POLICY, now), { exhausted: true, reason: "exhausted", remaining: 0.03 });
  assert.equal((await router.route({ ...request, quotaSnapshots: { [agyPool]: snapshot } })).seat.key, ultraKey);
});

test("short-window lows do not trigger seat fallback when the primary window is healthy, while 429 cooldowns still do", async () => {
  const hour = 3_600_000;
  const week = 7 * 24 * hour;
  const seat = normalizeSeat(neon, DEFAULT_CATALOG);
  const router = createJevRouter(options());
  const lowShort: QuotaSnapshot = {
    fetchedAt: now,
    windows: [
      { id: "gemini-weekly", remaining: 0.86, durationMs: week, resetsAt: now + 0.953 * week, scope: "gemini" },
      { id: "gemini-5h", remaining: 0.05, durationMs: 5 * hour, resetsAt: now + 4 * hour, scope: "gemini" },
    ],
  };
  assert.deepEqual(seatExhaustion(seat, lowShort, DEFAULT_QUOTA_POLICY, now), { exhausted: false, reason: null, remaining: 0.86 });
  const kept = await router.route({ ...request, quotaSnapshots: { [agyPool]: lowShort } });
  assert.equal(kept.seat.key, neonKey);
  assert.equal(kept.seatFallback, null);

  const cooling = { ...lowShort, retryAfterAt: now + 60_000 };
  assert.deepEqual(seatExhaustion(seat, cooling, DEFAULT_QUOTA_POLICY, now), { exhausted: true, reason: "cooldown", remaining: 0 });
  const fallback = await router.route({ ...request, quotaSnapshots: { [agyPool]: cooling } });
  assert.equal(fallback.seat.key, ultraKey);
  assert.equal(fallback.seatFallback?.reason, "cooldown");
});

test("default chains and threshold can be independently replaced per request", async () => {
  const router = createJevRouter({ ...options(), seatFallbackThreshold: 0.09 });
  const input = { ...request, quotaSnapshots: { [agyPool]: reading(0.08) } };
  assert.equal(DEFAULT_SEAT_FALLBACK_THRESHOLD, 0.05);
  assert.equal((await router.route(input)).seat.key, ultraKey);
  assert.equal((await router.route({ ...input, seatFallbacks: { [neonKey]: other } })).seat.key, otherKey);
  assert.equal((await router.route({ ...input, seatFallbackThreshold: 0.07 })).seat.key, neonKey);
  const replacements: SeatFallbackMap[] = [{}, { unrelated: ultra }, { [neonKey]: [] }];
  for (const seatFallbacks of replacements) {
    const off = await router.route({ ...input, seatFallbacks });
    assert.equal(off.seat.key, neonKey);
    assert.equal(Object.hasOwn(off, "seatFallback"), false);
    assert.equal(Object.hasOwn(off, "seatFallbacks"), false);
    assert.ok(off.steps.every(({ name }) => name !== "seat-fallback"));
  }
});

test("one parser rejects invalid fallback config at construction and per request", async () => {
  assert.deepEqual([...parseSeatFallbacks({ [neonKey]: [ultra, other] }).chains.get(neonKey)!], [
    { ...ultra, efforts: undefined }, { ...other, efforts: undefined },
  ]);
  for (const seatFallbackThreshold of [0, -1, 1.1, NaN, Infinity, null as unknown as number]) {
    assert.throws(() => createJevRouter({ ...options(), seatFallbackThreshold }), /fallback threshold/);
    await assert.rejects(createJevRouter(options()).route({ ...request, seatFallbackThreshold }), /fallback threshold/);
  }
  assert.equal(parseSeatFallbacks({}, 1).threshold, 1);
  for (const seatFallbacks of [[], "wrong", null] as unknown as NonNullable<RouteRequest["seatFallbacks"]>[]) {
    assert.throws(() => createJevRouter({ ...options(), seatFallbacks }), /fallback map/);
    await assert.rejects(createJevRouter(options()).route({ ...request, seatFallbacks }), /fallback map/);
  }
  assert.throws(() => parseSeatFallbacks({ [neonKey]: { agent: "pi" } }), /agent and a model/);
  assert.throws(() => parseSeatFallbacks({ [neonKey]: [ultra, { ...other, efforts: "high" }] }), /Seat efforts/);
});

test("off and disabled live quota skip reads while shadow swaps only its live choice", async () => {
  for (const tierPolicy of [undefined, { mainTier: { primary: [neon] } }]) {
    const live = liveStore(cooling);
    const router = createJevRouter({ ...options(), quotaStore: live.store });
    const input = { ...request, tierPolicy };
    const off = await router.route({ ...input, jevMode: "off" });
    const disabled = await router.route({ ...input, liveQuota: false });
    assert.equal(off.seat.key, neonKey);
    assert.equal(disabled.seat.key, neonKey);
    assert.equal(live.calls(), 0);
    assert.ok(off.steps.every(({ name }) => name !== "seat-fallback"));
    assert.equal(disabled.steps[0].status, "skipped");
    const provided = await router.route({ ...input, liveQuota: false, quotaSnapshots: { [agyPool]: cooling } });
    assert.equal(provided.quota.source, "provided");
    assert.equal(provided.seat.key, ultraKey);
    assert.equal(live.calls(), 0);
    const shadow = await router.route({ ...input, jevMode: "shadow" });
    assert.equal(live.calls(), 1);
    assert.equal(shadow.seat.key, neonKey);
    assert.equal(shadow.shadowChoice?.seat.key, ultraKey);
    assert.equal(shadow.shadowChoice?.rule, "seat-fallback");
    assert.equal(shadow.shadowChoice?.steps[0].status, "applied");
    assertHidden(shadow, ultraKey);
    live.store.recordCooldown(ultraPool, now + 100);
    const unconfigured = createJevRouter({ ...options(), quotaStore: live.store, seatFallbacks: undefined });
    assert.deepEqual(await router.route({ ...input, jevMode: "off" }), await unconfigured.route({ ...input, jevMode: "off" }));
  }
});

test("fixed-tier audit starts with the chosen fallback cause", async () => {
  const decision = await routeTask({
    ...request, role: "custom", tierPolicy: DEFAULT_TIER_POLICY, quotaSnapshots: { [agyPool]: reading(0.03) },
  }, options());
  assert.equal(decision.tierUsed, "fixed");
  assert.ok(decision.reason?.startsWith(`降级补位（${neonKey} 剩余 3% → ${ultraKey}）`));
});

test("two-tier swaps primary, backend fallback and backend primary in place", async () => {
  const input = { ...request, tierPolicy: DEFAULT_TIER_POLICY, quotaSnapshots: { [agyPool]: cooling }, excludeSeat: opusKey };
  const main = await routeTask(input, options("frontend"));
  assert.deepEqual([main.tierUsed, main.seat.key], ["main", ultraKey]);
  assert.ok(main.reason?.startsWith(`降级补位（${neonKey} 冷却中 → ${ultraKey}）`));

  const backend = await routeTask({
    ...input, quotaSnapshots: { ...input.quotaSnapshots, "openai-codex": reading(0.2) }, excludeSeat: undefined,
  }, options("backend"));
  assert.deepEqual([backend.rule, backend.seat.key], ["backend-fallback", ultraKey]);
  assert.deepEqual(backend.seatFallbacks?.map(({ from }) => from), [neonKey]);
  assert.equal(backend.candidates.filter(({ seat }) => seat.key === ultraKey).length, 1);

  const solStandby = { agent: "pi", model: "alternate/gpt-6.2-sol" };
  const replaced = await routeTask({
    ...input, excludeSeat: undefined, quotaSnapshots: { "openai-codex": reading(0.05) },
    seatFallbacks: { [solKey]: solStandby },
  }, options("backend"));
  assert.deepEqual([replaced.rule, replaced.seat.key], ["pure-backend", seatKey(solStandby)]);
});

test("light slots swap and main slots have first claim on a shared standby", async () => {
  const tierPolicy: TierPolicy = {
    mainTier: { primary: [neon, opus], backendFallback: neon },
    lightTier: [hydrogen], uncensoredFallback: [other],
  };
  const input = {
    ...request, role: "feature", tierPolicy, quotaSnapshots: { [agyPool]: reading(0.05) },
    seatFallbacks: { [neonKey]: ultra, [hydrogenKey]: [ultra, ultraHydrogen], [otherKey]: ultra },
  };
  const decision = await routeTask(input, options("frontend", "scoped"));
  assert.deepEqual([decision.tierUsed, decision.seat.key], ["light", ultraHydrogenKey]);
  assert.deepEqual(decision.seatFallbacks?.map(({ from, to }) => [from, to]), [
    [neonKey, ultraKey], [hydrogenKey, ultraHydrogenKey],
  ]);
  assert.equal(decision.seatFallback?.from, hydrogenKey);
  assert.ok(decision.summary.includes(ultraKey) && decision.summary.includes(ultraHydrogenKey));
  const policy = parseTierPolicy(tierPolicy, DEFAULT_CATALOG);
  const result = applyTierSeatFallbacks(policy, {
    config: parseSeatFallbacks(input.seatFallbacks), catalog: DEFAULT_CATALOG, quotaPolicy: DEFAULT_QUOTA_POLICY,
    quota: decision.quota, now, request: input,
  });
  assert.strictEqual(result.policy.primary[0], result.policy.backendFallback);
  assert.strictEqual(result.policy.uncensored, policy.uncensored);
});

test("Ultra seats infer a subscription even when there is no catalog entry", () => {
  assert.equal(inferBillingModel(ultra), "subscription");
  assert.equal(inferBillingModel({ ...ultra, model: "unknown-provider/unknown-model" }), "payg");
});

test("tier review recognizes custom standby authors after the primary recovers", async () => {
  const primary = { ...neon, key: "primary" };
  const standby = { ...ultra, key: "standby" };
  const router = createJevRouter({ ...options(), seatFallbacks: { [primary.key]: standby } });
  const input = {
    ...request, role: "review", tierPolicy: { mainTier: { primary: [primary, opus] } },
    quotaSnapshots: { [agyPool]: reading(1) },
  } satisfies RouteRequest;
  const decision = await router.route({ ...input, waveAuthors: [standby.key] });
  assert.equal(decision.seat.key, opusKey);
  assert.deepEqual(decision.steps.find(({ name }) => name === "avoid-wave-authors")?.removed, [primary.key]);
  assertHidden(decision, standby.key);
  const control = await router.route({ ...input, waveAuthors: [opusKey] });
  assert.equal(control.seat.key, primary.key);
});

test("a swap outside the picked tier slot is recorded without attributing it to the winner", async () => {
  const decision = await routeTask({
    ...request, tierPolicy: DEFAULT_TIER_POLICY, quotaSnapshots: { [agyPool]: reading(0.05), "openai-codex": reading(1) },
  }, options("backend"));
  assert.equal(decision.seat.key, solKey);
  assert.equal(decision.seatFallback, null);
  assert.deepEqual(decision.seatFallbacks?.map(({ to }) => to), [ultraKey]);
  assert.equal(decision.steps[0].status, "applied");
});
