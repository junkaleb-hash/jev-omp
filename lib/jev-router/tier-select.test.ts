import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryLedger } from "./ledger.ts";
import type { QuotaSnapshot } from "./quota/types.ts";
import { routeTask } from "./router.ts";
import { choice } from "./test-fixtures.ts";
import { DEFAULT_TIER_POLICY } from "./tier-policy.ts";
import type { RouteRequest } from "./types.ts";

const now = 2_000_000;
const sol = "codex:gpt-6.2-sol";
const opus = "claude:claude-opus-5-5";
const neon = "antigravity:gemini-4-neon";
const sonnet = "claude:claude-sonnet-5-5";
const hydrogen = "antigravity:gemini-4-hydrogen";
const quota = (remaining: number, extra: Partial<QuotaSnapshot> = {}): QuotaSnapshot => ({
  fetchedAt: now, windows: [{ id: "week", remaining }], ...extra,
});
const pure = choice("backend", { backend: 0.94, frontend: 0.06 });
const frontend = choice("frontend");

function route(input: Partial<RouteRequest> = {}, kind = pure, difficulty = "substantial", ledger?: MemoryLedger) {
  return routeTask({
    brief: "Task", role: "feature", tierPolicy: DEFAULT_TIER_POLICY, now, quotaSnapshots: {}, ...input,
  }, {
    judges: [], quotaAdapters: [], ledger,
    judgeClient: { async decide() { return { answers: { kind, difficulty: choice(difficulty) }, ms: 1, attempts: [] }; } },
  });
}

test("pure backend routes to healthy Sol and explains the accepted backend share", async () => {
  const decision = await route({ quotaSnapshots: { "openai-codex": quota(1) } });
  assert.deepEqual([decision.seat.key, decision.rule, decision.tierUsed, decision.pureBackend, decision.solTightFallback],
    [sol, "pure-backend", "main", true, false]);
  assert.deepEqual(decision.kindDistribution, pure.probabilities);
  assert.match(decision.reason!, /纯后端 94%.*sol \(codex\) · high$/);
});

test("pure backend reserves 15% even when Sol's pace is high and falls back in chain order", async () => {
  const fastAtFloor = quota(0.15, { windows: [{ id: "week", remaining: 0.15, resetsAt: now + 90, durationMs: 1000 }] });
  const quotaSnapshots = { "openai-codex": fastAtFloor };
  const decision = await route({ quotaSnapshots });
  assert.equal(decision.candidates.find(({ seat }) => seat.key === sol)?.quota.tier, "surplus");
  assert.deepEqual([decision.seat.key, decision.rule, decision.solTightFallback], [neon, "backend-fallback", true]);
  assert.equal(decision.reason, "纯后端 94% + Sol 额度紧张（≤15% 保留垫或偏紧）→ 首选替换位 neon (agy) · high");
  const afterNeon = await route({ quotaSnapshots, excludeSeat: neon });
  assert.equal(afterNeon.seat.key, opus);
  assert.match(afterNeon.reason!, /后续替换位 opus/);
  const custom = await route({ quotaSnapshots, tierPolicy: { ...DEFAULT_TIER_POLICY, reservationFloor: 0.1 } });
  assert.equal(custom.seat.key, sol);
  const onlySol = await route({ quotaSnapshots, excludeSeat: [neon, opus] });
  assert.deepEqual([onlySol.seat.key, onlySol.rule, onlySol.solTightFallback], [sol, "pure-backend", false]);
});

test("Sol falls back for tight pace, a future cooldown, or a remaining share at the hard cutoff", async () => {
  for (const [snapshot, excludedBy] of [
    [quota(0.4), "backend-fallback"],
    [quota(1, { retryAfterAt: now + 100 }), "hard-unavailable"],
    [quota(0.05), "hard-unavailable"],
    [quota(1, { windows: [{ id: "week", remaining: 1 }, { id: "day", remaining: 0.03 }] }), "hard-unavailable"],
  ] as const) {
    const decision = await route({ quotaSnapshots: { "openai-codex": snapshot } });
    assert.deepEqual([decision.seat.key, decision.rule, decision.solTightFallback], [neon, "backend-fallback", true]);
    assert.equal(decision.candidates.find(({ seat }) => seat.key === sol)?.excludedBy, excludedBy);
    assert.match(decision.reason!, excludedBy === "hard-unavailable" ? /Sol 额度不可用/ : /Sol 额度紧张/);
  }
});

test("excluding a healthy Sol triggers a fallback without reporting quota pressure", async () => {
  for (const [input, excludedBy] of [
    [{ excludeSeat: sol }, "exclude-seat"],
    [{ excludeVendor: "openai" }, "exclude-vendor"],
    [{ role: "review", waveAuthors: [sol] }, "avoid-wave-authors"],
  ] as const) {
    const decision = await route({ quotaSnapshots: { "openai-codex": quota(1) }, ...input });
    assert.equal(decision.seat.key, neon);
    assert.equal(decision.rule, "backend-fallback");
    assert.equal(decision.solTightFallback, false, excludedBy);
    assert.equal(decision.candidates.find(({ seat }) => seat.key === sol)?.excludedBy, excludedBy);
    assert.match(decision.reason!, /Sol 未通过筛选/);
  }
});

test("stale windows are unknown while a future cooldown still applies", async () => {
  const stale = quota(0.03, { fetchedAt: 0 });
  assert.equal((await route({ quotaSnapshots: { "openai-codex": stale } })).seat.key, sol);
  assert.equal((await route({ quotaSnapshots: { "openai-codex": { ...stale, retryAfterAt: now + 10 } } })).seat.key, neon);
  const refilled = quota(0.03, { windows: [{ id: "week", remaining: 0.03, resetsAt: now }] });
  assert.equal((await route({ quotaSnapshots: { "openai-codex": refilled } })).seat.key, sol);
});

test("when all seats are cooling down a stale snapshot does not make its seat healthy", async () => {
  const cooling = { retryAfterAt: now + 100 };
  const decision = await route({ quotaSnapshots: {
    anthropic: quota(0.01, { ...cooling, fetchedAt: 0 }),
    "antigravity-cli": quota(0.90, cooling),
    "openai-codex": quota(0.90, cooling),
  } }, frontend);
  assert.equal(decision.steps.find(({ name }) => name === "hard-unavailable")?.status, "skipped");
  assert.equal(decision.rule, "highest-remaining");
  assert.equal(decision.seat.key, neon);
});

for (const [label, neonQuota] of [
  ["stale", quota(0.01, { fetchedAt: 0 })],
  ["scope-mismatched", quota(0.90, { windows: [{ id: "week", remaining: 0.90, scope: "3p" }] })],
] as const) {
  test(`when all seats are cooling down fresh Opus ranks ahead of ${label} Neon`, async () => {
    const retryAfterAt = now + 100;
    const decision = await route({ quotaSnapshots: {
      anthropic: quota(0.90, { retryAfterAt }),
      "antigravity-cli": { ...neonQuota, retryAfterAt },
      "openai-codex": quota(0.90, { retryAfterAt }),
    } }, frontend);
    assert.deepEqual([decision.seat.key, decision.rule], [opus, "highest-remaining"]);
  });
}

test("bugfix combines backend and debug only below the frontend ceiling", async () => {
  const decision = await route({ role: "bugfix" }, choice("debug", { backend: 0.35, debug: 0.45, frontend: 0.10 }));
  assert.equal(decision.kind, "debug");
  assert.equal(decision.pureBackend, true);
  assert.equal(decision.seat.key, sol);
  for (const frontend of [0.15, 0.2]) {
    const mixed = await route({ role: "bugfix" }, choice("backend", { backend: 0.55, debug: 0.25, frontend }));
    assert.equal(mixed.pureBackend, false);
    assert.notEqual(mixed.seat.key, sol);
  }
});

test("a backend feature at the frontend ceiling uses the main balance group", async () => {
  const decision = await route({}, choice("backend", { backend: 0.85, frontend: 0.15 }));
  assert.equal(decision.kind, "backend");
  assert.equal(decision.pureBackend, false);
  assert.equal(decision.rule, "quota");
  assert.notEqual(decision.seat.key, sol);
});

test("the primary group favors healthy quota, then highest remaining with stable ties", async () => {
  const routeWith = (opusRemaining: number, neonRemaining: number) => route({
    quotaSnapshots: { anthropic: quota(opusRemaining), "antigravity-cli": quota(neonRemaining) },
  }, frontend);
  const healthy = await routeWith(0.4, 1);
  assert.deepEqual([healthy.seat.key, healthy.rule], [neon, "quota-tier"]);
  const tight = await routeWith(0.3, 0.4);
  assert.deepEqual([tight.seat.key, tight.rule], [neon, "highest-remaining"]);
  assert.equal((await routeWith(0.4, 0.4)).seat.key, opus);
  assert.equal((await route({ excludeSeat: [neon, opus] }, frontend)).seat.key, sol);
});

test("main-tier skips a filter that clears main seats even if light seats survive it", async () => {
  const decision = await route({ excludeSeat: [sol, neon, opus] }, frontend);
  const step = decision.steps.find(({ name }) => name === "exclude-seat");
  assert.equal(step?.status, "skipped");
  assert.match(step?.detail ?? "", /remove every candidate/);
  assert.equal(decision.seat.key, opus);
});

test("main-tier skips vendor exclusion if it would clear all main seats", async () => {
  const decision = await route({ role: "arena-judge", excludeVendor: ["anthropic", "google", "openai"] }, frontend);
  assert.equal(decision.steps.find(({ name }) => name === "exclude-vendor")?.status, "skipped");
  assert.equal(decision.seat.key, opus);
  const afterSeatExclusion = await route({
    role: "arena-judge", excludeVendor: ["anthropic", "google", "openai"], excludeSeat: opus,
  }, frontend);
  assert.equal(afterSeatExclusion.steps.find(({ name }) => name === "exclude-vendor")?.status, "skipped");
  assert.deepEqual(afterSeatExclusion.steps.find(({ name }) => name === "primary-group")?.kept, [neon]);
  assert.equal(afterSeatExclusion.seat.key, neon);
});

test("light selection requires a strict survivor and records step zero before tier choice", async () => {
  for (const input of [
    { excludeSeat: [sonnet, hydrogen] },
    { quotaSnapshots: { anthropic: quota(0.03), "antigravity-cli": quota(0.03) } },
  ]) {
    const decision = await route(input, frontend, "trivial");
    assert.equal(decision.tierUsed, "main");
    assert.deepEqual(decision.steps.slice(0, 5).map(({ name }) => name),
      ["exclude-seat", "exclude-vendor", "avoid-wave-authors", "hard-unavailable", "tier"]);
    assert.deepEqual(decision.candidates.map(({ seat }) => seat.key), [sonnet, hydrogen, sol, opus, neon]);
    assert.deepEqual(decision.candidates.filter(({ eligible }) => eligible).map(({ seat }) => seat.key), [decision.seat.key]);
  }
});

test("light tier respects the reservation floor and chooses higher remaining when both seats are tight", async () => {
  for (const [sonnetRemaining, hydrogenRemaining, seat, rule] of [
    [0.15, 1, hydrogen, "quota-tier"],
    [0.13, 0.15, hydrogen, "highest-remaining"],
    [0.15, 0.13, sonnet, "highest-remaining"],
  ] as const) {
    const decision = await route({ quotaSnapshots: {
      anthropic: quota(sonnetRemaining),
      "antigravity-cli": quota(hydrogenRemaining),
    } }, frontend, "scoped");
    assert.equal(decision.tierUsed, "light");
    assert.equal(decision.seat.key, seat);
    assert.equal(decision.rule, rule);
  }
});

test("review excludes the author vendor even for a seat outside the policy universe", async () => {
  const decision = await route({ role: "review", waveAuthors: ["antigravity:claude-fable-5-2"] }, frontend);
  const step = decision.steps.find(({ name }) => name === "avoid-wave-authors");
  assert.deepEqual(step?.removed, [sonnet, opus]);
});

test("explicit effort can prevent light routing and main effort filters never skip", async () => {
  const custom = { ...DEFAULT_TIER_POLICY, lightTier: [{ agent: "pi", model: "local/compact", efforts: ["off"] }] };
  const decision = await route({ tierPolicy: custom, effort: "xhigh" }, frontend, "trivial");
  assert.deepEqual([decision.tierUsed, decision.effort], ["main", "xhigh"]);
  await assert.rejects(route({ tierPolicy: custom, effort: "off", failover: true }, frontend, "trivial"),
    { message: "Requested effort is not allowed by any eligible seat." });
  await assert.rejects(route({ tierPolicy: custom, effort: "ultra" }),
    { message: "Requested effort is not allowed by any seat." });
});

const surplusQuota = (pace: number): QuotaSnapshot => quota(1, {
  windows: [{ id: "week", remaining: 1, durationMs: 100, resetsAt: now + 100 / pace }],
});

test("main and light routes spend surplus before healthy slots", async () => {
  const ledger = new MemoryLedger();
  for (const [difficulty, expected, removed] of [["substantial", opus, neon], ["scoped", sonnet, hydrogen]]) {
    for (let turn = 0; turn < 5; turn++) {
      const decision = await route({ quotaSnapshots: { anthropic: surplusQuota(2), "antigravity-cli": quota(1) } },
        frontend, difficulty, ledger);
      assert.deepEqual([decision.seat.key, decision.rule], [expected, "quota-tier"]);
      assert.deepEqual(decision.steps.find(({ name }) => name === "quota-tier")?.removed, [removed]);
      assert.match(decision.reason!, /富余冲刺/);
    }
  }
});

test("two surplus seats rotate at their quota pace without reporting a narrowed sprint", async () => {
  const ledger = new MemoryLedger();
  const picked = [];
  for (let turn = 0; turn < 9; turn++) {
    const decision = await route({ quotaSnapshots: { anthropic: surplusQuota(4), "antigravity-cli": surplusQuota(2) } },
      frontend, "substantial", ledger);
    assert.equal(decision.rule, "quota");
    assert.deepEqual(decision.steps.find(({ name }) => name === "quota-tier")?.kept, [opus, neon]);
    assert.doesNotMatch(decision.reason!, /富余冲刺/);
    picked.push(decision.seat.key);
  }
  assert.equal(picked.filter((key) => key === opus).length, 6);
  assert.equal(picked.filter((key) => key === neon).length, 3);
});

test("pure backend prefers healthy Sol over surplus Opus", async () => {
  const decision = await route({ quotaSnapshots: { anthropic: surplusQuota(2), "openai-codex": quota(1) } });
  assert.deepEqual([decision.seat.key, decision.rule], [sol, "pure-backend"]);
  assert.doesNotMatch(decision.reason!, /富余冲刺/);
});

test("high-remaining long windows stay healthy in tiered routing even with a low short window, while 429 cooldowns fall back", async () => {
  const hour = 3_600_000;
  const week = 7 * 24 * hour;
  const weekly = (remaining: number, timeLeft: number, extra: Partial<QuotaSnapshot> = {}): QuotaSnapshot => ({
    fetchedAt: now, windows: [{ id: "weekly", remaining, durationMs: week, resetsAt: now + timeLeft * week }], ...extra,
  });

  const backend = await route({ quotaSnapshots: { "openai-codex": weekly(0.86, 0.953), "antigravity-cli": quota(1) } });
  assert.deepEqual([backend.seat.key, backend.rule, backend.solTightFallback], [sol, "pure-backend", false]);
  assert.equal(backend.candidates.find(({ seat }) => seat.key === sol)?.quota.tier, "healthy");

  const primary = await route({
    quotaSnapshots: { anthropic: weekly(0.77, 0.861), "antigravity-cli": weekly(0.86, 0.953) },
  }, frontend);
  assert.equal(primary.rule, "quota");
  assert.deepEqual(
    primary.candidates.filter(({ seat }) => seat.key === opus || seat.key === neon).map(({ quota: q }) => q.tier),
    ["healthy", "healthy"],
  );

  const lowShort: QuotaSnapshot = {
    fetchedAt: now,
    windows: [
      { id: "weekly", remaining: 0.86, durationMs: week, resetsAt: now + 0.953 * week },
      { id: "5h", remaining: 0.05, durationMs: 5 * hour, resetsAt: now + 4 * hour },
    ],
  };
  const withShortLow = await route({ quotaSnapshots: { "openai-codex": lowShort, "antigravity-cli": quota(1) } });
  assert.deepEqual([withShortLow.seat.key, withShortLow.rule, withShortLow.solTightFallback], [sol, "pure-backend", false]);
  assert.equal(withShortLow.candidates.find(({ seat }) => seat.key === sol)?.quota.tier, "healthy");

  const cooling = await route({ quotaSnapshots: { "openai-codex": { ...lowShort, retryAfterAt: now + 60_000 }, "antigravity-cli": quota(1) } });
  assert.deepEqual([cooling.seat.key, cooling.rule, cooling.solTightFallback], [neon, "backend-fallback", true]);
  assert.equal(cooling.candidates.find(({ seat }) => seat.key === sol)?.excludedBy, "hard-unavailable");
});
