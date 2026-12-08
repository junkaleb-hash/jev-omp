import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChoiceAnswer } from "./client.ts";
import type { TurnLedger } from "./ledger.ts";
import { createJevRouter, routeTask } from "./router.ts";
import type { JevRouterOptions } from "./router.ts";
import { choice, endpoint, mockFetch, seats } from "./test-fixtures.ts";
import { DEFAULT_TIER_POLICY } from "./tier-policy.ts";
import type { RouteRequest } from "./types.ts";

const sonnet = "claude:claude-sonnet-5-5";
const hydrogen = "antigravity:gemini-4-hydrogen";
const opus = "claude:claude-opus-5-5";
const neon = "antigravity:gemini-4-neon";
const sol = "codex:gpt-6.2-sol";
const request = {
  brief: "Implement a feature", role: "feature", tierPolicy: DEFAULT_TIER_POLICY, quotaSnapshots: {},
} satisfies RouteRequest;
const options = { judges: [], quotaAdapters: [] };

function mockRouter(difficulty: string, kind: ChoiceAnswer = choice("frontend"), overrides?: JevRouterOptions) {
  return createJevRouter({
    ...options,
    judgeClient: { async decide() { return { answers: { kind, difficulty: choice(difficulty) }, ms: 1, attempts: [] }; } },
    ...overrides,
  });
}

test("classic route has no tier audit and tier-policy fixed roles use the caller's seats", async () => {
  const router = mockRouter("trivial");
  const classicRequest = { ...request, role: "escalation", tierPolicy: undefined, jevMode: "shadow", seats } as const;
  const classic = await router.route(classicRequest);
  const fixed = await router.route({ ...classicRequest, tierPolicy: DEFAULT_TIER_POLICY });
  assert.equal(classic.seat.key, "sol");
  assert.equal(classic.shadowChoice?.seat.key, "neon");
  for (const field of ["tierUsed", "pureBackend", "solTightFallback", "reason"]) {
    assert.equal(Object.hasOwn(classic, field), false);
    assert.equal(Object.hasOwn(classic.shadowChoice!, field), false);
  }
  assert.deepEqual([fixed.seat, fixed.shadowChoice?.seat], [classic.seat, classic.shadowChoice?.seat]);
  assert.deepEqual([fixed.tierUsed, fixed.pureBackend, fixed.solTightFallback], ["fixed", false, false]);
  assert.equal(fixed.shadowChoice?.tierUsed, "fixed");
  assert.match(fixed.reason!, /^固定席位 → sol \(codex\)/);
  assert.match(fixed.shadowChoice?.reason ?? "", /^固定席位 → neon \(agy\)/);
  await assert.rejects(router.route({ ...classicRequest, seats: undefined }), { message: "At least one seat is required." });
  await assert.rejects(router.route({ ...request, role: "escalation" }), { message: "At least one seat is required." });
});

for (const [difficulty, effort] of [["trivial", "low"], ["scoped", "medium"]]) {
  test(`${difficulty} feature goes to the light tier and rotates across both seats`, async () => {
    const router = mockRouter(difficulty);
    for (const expected of [sonnet, hydrogen, sonnet, hydrogen]) {
      const decision = await router.route({ ...request, seats: [{ agent: "codex", model: "gpt-6.1-terra" }] });
      assert.deepEqual([decision.tierUsed, decision.seat.key, decision.effort, decision.rule], ["light", expected, effort, "quota"]);
      assert.equal(decision.difficulty, difficulty);
      assert.equal(decision.candidates.some(({ seat }) => seat.short === "terra"), false);
      if (difficulty === "trivial" && expected === sonnet) {
        assert.equal(decision.reason, "难度=简单 → 下沉轻量档（Sonnet 5.5 ↔ Hydrogen 动态均衡）→ sonnet (cc) · low");
      }
    }
  });
}

test("main-only roles and failover stay on the main tier for trivial tasks", async () => {
  const router = mockRouter("trivial");
  for (const role of ["review", "perf", "hillclimb", "judgment", "arena-judge"]) {
    assert.equal((await router.route({ ...request, role })).tierUsed, "main");
  }
  const hop = await router.route({ ...request, failover: true });
  assert.equal(hop.tierUsed, "main");
  assert.match(hop.reason!, /接力锁定主力档/);
});

test("mixed main-tier work rotates primary seats without pulling in Sol", async () => {
  const router = mockRouter("substantial");
  for (const expected of [opus, neon, opus, neon]) {
    const decision = await router.route(request);
    assert.deepEqual([decision.seat.key, decision.tierUsed, decision.effort, decision.pureBackend], [expected, "main", "high", false]);
  }
});

for (const role of ["review", "arena-judge"]) {
  test(`${role} without exclusions rotates across Opus and Neon`, async () => {
    const router = mockRouter("substantial", choice("review"));
    for (const expected of [opus, neon, opus, neon]) {
      const decision = await router.route({ ...request, role });
      assert.equal(decision.seat.key, expected);
      assert.equal(decision.rule, "quota");
    }
  });
}

test("hard routes through the main tier with xhigh effort", async () => {
  const decision = await mockRouter("hard").route(request);
  assert.equal(decision.tierUsed, "main");
  assert.equal(decision.effort, "xhigh");
});

test("review excludes both Anthropic seats and rotates Sol with Neon", async () => {
  const router = mockRouter("scoped");
  for (const expected of [sol, neon, sol, neon]) {
    const decision = await router.route({ ...request, role: "review", waveAuthors: [opus] });
    assert.equal(decision.seat.key, expected);
    assert.equal(decision.rule, "quota");
    assert.deepEqual(decision.steps.find(({ name }) => name === "avoid-wave-authors")?.removed, [sonnet, opus]);
  }
});

test("arena-judge excluding Google rotates Sol with Opus", async () => {
  const router = mockRouter("substantial", choice("review"));
  for (const expected of [sol, opus, sol, opus]) {
    const decision = await router.route({ ...request, role: "arena-judge", excludeVendor: "google" });
    assert.equal(decision.seat.key, expected);
    assert.equal(decision.rule, "quota");
    assert.deepEqual(decision.steps.find(({ name }) => name === "exclude-vendor")?.removed, [hydrogen, neon]);
  }
});

for (const input of [
  { role: "review", waveAuthors: [opus] },
  { role: "arena-judge", excludeVendor: "anthropic" },
] as const) {
  test(`${input.role} balances Sol with Neon when Opus also has an explicit seat exclusion`, async () => {
    const router = mockRouter("substantial", choice("review"));
    for (const expected of [sol, neon]) {
      const decision = await router.route({ ...request, ...input, excludeSeat: opus });
      assert.deepEqual([decision.seat.key, decision.rule], [expected, "quota"]);
      assert.equal(decision.candidates.find(({ seat }) => seat.key === opus)?.excludedBy, "exclude-seat");
    }
  });
}

test("tier ledger receives seat keys, pace, per-tier namespace and mode-specific persistence", async () => {
  const picks: [string, readonly string[], readonly number[], boolean | undefined][] = [];
  const ledger: TurnLedger = {
    pick(key, members, weights, opts) {
      picks.push([key, members, weights, opts?.persist]);
      return members[0];
    },
  };
  const router = mockRouter("trivial", choice("frontend"), { ledger });
  const now = Date.now();
  await router.route({ ...request, now, quotaSnapshots: {
    anthropic: { fetchedAt: now, windows: [{ id: "week", remaining: 0.98 }] },
  } });
  await router.route({ ...request, ledgerKey: "other", persist: false });
  const shadow = await router.route({ ...request, jevMode: "shadow" });
  const off = await router.route({ ...request, jevMode: "off" });
  assert.equal(shadow.seat.key, off.seat.key);
  assert.deepEqual(picks, [
    ["tier:light", [sonnet, hydrogen], [0.98, 1], true],
    ["other:light", [sonnet, hydrogen], [1, 1], false],
    ["tier:main", [opus, neon], [1, 1], false],
    ["tier:light", [sonnet, hydrogen], [1, 1], false],
    ["tier:main", [opus, neon], [1, 1], false],
  ]);
});

test("quota prefers provided snapshots, respects disabled reads and refreshes all tier pools", async () => {
  const now = Date.now();
  const pools = ["anthropic", "antigravity-cli", "openai-codex"];
  const calls: string[][] = [];
  const router = mockRouter("trivial", choice("frontend"), {
    quotaAdapters: [{
      id: "fixture", standard: "custom", providers: pools,
      fetch(context) {
        const providers = [...context!.providers];
        calls.push(providers);
        return Object.fromEntries(providers.map((provider) => [provider, { fetchedAt: now, windows: [{ id: "week", remaining: 1 }] }]));
      },
    }],
  });
  assert.equal((await router.route({ ...request, liveQuota: false })).quota.source, "provided");
  const live = { ...request, quotaSnapshots: undefined, now };
  assert.equal((await router.route({ ...live, liveQuota: false })).quota.source, "disabled");
  assert.deepEqual((await router.route({ ...live, jevMode: "off" })).quota, { source: "store", byPool: {} });
  assert.deepEqual(calls, []);
  const refreshed = await router.route({ ...live, excludeVendor: "anthropic" });
  assert.equal(refreshed.quota.source, "store");
  assert.deepEqual(Object.keys(refreshed.quota.byPool).sort(), [...pools].sort());
  assert.deepEqual(calls.flat().sort(), [...pools].sort());
  assert.equal(Object.keys((await router.route({ ...live, jevMode: "off" })).quota.byPool).length, pools.length);
  assert.deepEqual(calls.flat().sort(), [...pools].sort());
});

test("off never judges and shadow asks both questions once while returning the static pick", async () => {
  const asked: string[][] = [];
  const router = createJevRouter({
    ...options, judgeClient: {
      async decide(_brief, questions) {
        asked.push(Object.keys(questions));
        return { answers: { kind: choice("backend"), difficulty: choice("trivial") }, ms: 1, attempts: [] };
      },
    },
  });
  const off = await router.route({ ...request, jevMode: "off" });
  assert.deepEqual([off.source, off.tierUsed, off.kind, off.difficulty, off.effort], ["static", "main", null, null, "high"]);
  assert.deepEqual(asked, []);
  const shadow = await router.route({ ...request, jevMode: "shadow", effort: "xhigh" });
  assert.deepEqual([shadow.source, shadow.tierUsed, shadow.seat.key, shadow.effort], ["shadow", "main", off.seat.key, "xhigh"]);
  assert.deepEqual([shadow.shadowChoice?.source, shadow.shadowChoice?.tierUsed, shadow.shadowChoice?.effort], ["jev", "light", "xhigh"]);
  assert.deepEqual(asked, [["kind", "difficulty"]]);
});

for (const [code, fetchImpl] of [
  ["timeout", mockFetch(() => new Promise(() => {}))],
  ["http_error", mockFetch(() => new Response(endpoint.apiKey, { status: 500 }))],
] as const) {
  test(`tier judge ${code} degrades to main balance with high effort and redacted output`, async () => {
    const decision = await routeTask({ ...request, timeoutMs: 500 }, { ...options, judges: [endpoint], fetchImpl, maxRetries: 0 });
    assert.deepEqual([decision.source, decision.degraded, decision.tierUsed, decision.pureBackend, decision.effort, decision.rule],
      ["fallback", true, "main", false, "high", "quota"]);
    assert.deepEqual(decision.degradedReasons.map((reason) => reason.code), [code, code]);
    assert.ok(decision.reason?.includes(`Jev 降级（${code}）→ 按「较难、非纯后端」处理`));
    assert.equal(JSON.stringify(decision).includes(endpoint.apiKey), false);
  });
}

test("partial answers retain accepted choices while defaulting the missing answer", async () => {
  const run = (answers: Record<string, ChoiceAnswer>) => routeTask(request, {
    ...options, judgeClient: { async decide() { return { answers, attempts: [], ms: 1 }; } },
  });
  const noDifficulty = await run({ kind: choice("backend") });
  assert.deepEqual([noDifficulty.source, noDifficulty.kind, noDifficulty.difficulty, noDifficulty.seat.key, noDifficulty.effort],
    ["jev-degraded", "backend", null, sol, "high"]);
  const noKind = await run({ difficulty: choice("trivial") });
  assert.deepEqual([noKind.source, noKind.kind, noKind.difficulty, noKind.tierUsed, noKind.pureBackend],
    ["fallback", null, "trivial", "light", false]);
});
