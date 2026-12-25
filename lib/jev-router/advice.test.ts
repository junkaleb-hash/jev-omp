import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import { runCli } from "./cli.ts";
import {
  adviseTier, aggregateAccountSnapshots, createJevRouter, createStaticQuotaAdapter, pickSeat, pickTierSeat,
} from "./index.ts";
import type { PickSeat, QuotaSnapshot, QuotaSourceAdapter, TierSeats } from "./index.ts";
import { choice, endpoint, fixtureDir, mockFetch } from "./test-fixtures.ts";

const baseOptions = {
  env: { HOME: process.cwd(), XDG_CONFIG_HOME: join(process.cwd(), ".jev-fixture-absent") },
  judges: [endpoint],
  maxRetries: 0,
};

const responder = (answers: Record<string, unknown>) => mockFetch(() => Response.json({ answers }));

const now = Date.UTC(2026, 5, 1, 12, 0, 0);
const DAY = 24 * 60 * 60_000;

function snapshot(remaining: number, extra: Partial<QuotaSnapshot> = {}): QuotaSnapshot {
  return {
    fetchedAt: now,
    windows: [{ id: "weekly", remaining, durationMs: 7 * DAY, resetsAt: now + 6 * DAY }],
    ...extra,
  };
}

function cooldownSnapshot(retryAfterAt: number): QuotaSnapshot {
  return {
    fetchedAt: now,
    windows: [{ id: "cooldown", remaining: 0, resetsAt: retryAfterAt }],
    retryAfterAt,
  };
}

function writeQuotaCache(stateDir: string, byPool: Record<string, QuotaSnapshot>): void {
  const dir = join(stateDir, "jev");
  mkdirSync(dir, { recursive: true });
  const entries = Object.fromEntries(
    Object.entries(byPool).map(([pool, snap]) => [pool, { snapshot: snap, adapterId: "static" }]),
  );
  writeFileSync(join(dir, "quota-accounts.json"), JSON.stringify({ version: 1, byPool: entries }));
}

const opusSeat: PickSeat = { agent: "claude", model: "claude-opus-5-6", effort: "high" };
const neonSeat: PickSeat = { agent: "antigravity", model: "gemini-4-neon", effort: "xhigh" };
const solSeat: PickSeat = { agent: "codex", model: "gpt-6.2-sol" };
const emberSeat: PickSeat = { agent: "pi", model: "commandcode/meta/muse-ember-1.1", effort: "high" };
const flashSeat: PickSeat = { agent: "pi", model: "commandcode/deepseek/deepseek-v4.1-flash", effort: "high" };
const directTiers: TierSeats = { explore: [emberSeat, flashSeat], complex: [neonSeat, opusSeat] };

/** Answers only the questions asked and records their names, so a test can see which judgements were requested. */
function judge(answers: Record<string, unknown>, asked: string[] = []) {
  return mockFetch((_url, init) => {
    const questions = Object.keys(JSON.parse(String(init?.body)).questions);
    asked.push(...questions);
    return Response.json({ answers: Object.fromEntries(questions.filter((name) => name in answers).map((name) => [name, answers[name]])) });
  });
}

/** A static quota source that records every pool it is asked to read. */
function meteredQuota(byPool: Record<string, QuotaSnapshot>, read: string[]): QuotaSourceAdapter {
  const source = createStaticQuotaAdapter(byPool);
  return { ...source, fetch: (context) => {
    read.push(...context!.providers);
    return source.fetch(context);
  } };
}

test("pickSeat preserves caller order and returns 0-based indices for normal, reversed, and duplicate seats", async () => {
  const quotaAdapters = [createStaticQuotaAdapter({
    anthropic: snapshot(0.8),
    "antigravity-cli": snapshot(0.8),
    "openai-codex": snapshot(0.8),
  })];
  const backendRouter = createJevRouter({ ...baseOptions, quotaAdapters, fetchImpl: responder({ kind: choice("backend") }) });
  // Neon has backend=4 while Opus 5.6 and Sol have backend=5, so the higher-capability seat wins regardless of order.
  assert.deepEqual(await pickSeat(backendRouter, [neonSeat, opusSeat], { brief: "Add migration", now }), { index: 1 });
  assert.deepEqual(await pickSeat(backendRouter, [opusSeat, neonSeat], { brief: "Add migration", now }), { index: 0 });
  assert.deepEqual(await pickSeat(backendRouter, [neonSeat, solSeat, opusSeat], { brief: "Add migration", now }), { index: 1 });

  // Frontend favors Opus 5.6 (5) over Neon (4) and Sol (3).
  const frontendRouter = createJevRouter({ ...baseOptions, quotaAdapters, fetchImpl: responder({ kind: choice("frontend") }) });
  assert.deepEqual(await pickSeat(frontendRouter, [solSeat, neonSeat, opusSeat], { brief: "Build form UI", now }), { index: 2 });

  // Duplicate agent/model entries with distinct efforts remain uniquely addressable by index.
  const dupSeats: PickSeat[] = [
    { agent: "claude", model: "claude-opus-5-6", effort: "high" },
    { agent: "claude", model: "claude-opus-5-6", effort: "xhigh" },
  ];
  assert.deepEqual(await pickSeat(frontendRouter, dupSeats, { brief: "Build form UI", now }), { index: 0 });
});

test("pickSeat and CLI pick handle opus and sonnet latest aliases with anthropic quota and capability scoring", async (t) => {
  const opusAlias: PickSeat = { agent: "claude", model: "opus", effort: "high" };
  const sonnetAlias: PickSeat = { agent: "claude", model: "sonnet" };
  const healthyQuota = [createStaticQuotaAdapter({
    anthropic: snapshot(0.85),
    "antigravity-cli": snapshot(0.85),
  })];
  const frontendRouter = createJevRouter({ ...baseOptions, quotaAdapters: healthyQuota, fetchImpl: responder({ kind: choice("frontend") }) });
  assert.deepEqual(await pickSeat(frontendRouter, [neonSeat, opusAlias], { brief: "Build layout", now }), { index: 1 });
  assert.deepEqual(await pickSeat(frontendRouter, [sonnetAlias, opusAlias], { brief: "Build layout", now }), { index: 1 });

  const backendRouter = createJevRouter({ ...baseOptions, quotaAdapters: healthyQuota, fetchImpl: responder({ kind: choice("backend") }) });
  assert.deepEqual(await pickSeat(backendRouter, [sonnetAlias, neonSeat, opusAlias], { brief: "Build API", now }), { index: 2 });

  const spentAnthropic = createJevRouter({
    ...baseOptions,
    quotaAdapters: [createStaticQuotaAdapter({ anthropic: snapshot(0), "antigravity-cli": snapshot(0.9) })],
    fetchImpl: responder({ kind: choice("frontend") }),
  });
  assert.deepEqual(await pickSeat(spentAnthropic, [opusAlias, sonnetAlias], { brief: "Build layout", now }), {
    index: null, reason: "quota_exhausted",
  });
  assert.deepEqual(await pickSeat(spentAnthropic, [opusAlias, neonSeat], { brief: "Build layout", now }), { index: 1 });

  const dir = fixtureDir(t);
  const stateDir = join(dir, "state");
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify({ judges: [endpoint] }));
  writeQuotaCache(stateDir, {
    anthropic: { fetchedAt: Date.now(), windows: [{ id: "weekly", remaining: 0.9, durationMs: 7 * DAY, resetsAt: Date.now() + 3 * DAY }] },
    "antigravity-cli": { fetchedAt: Date.now(), windows: [{ id: "weekly", remaining: 0.9, durationMs: 7 * DAY, resetsAt: Date.now() + 3 * DAY }] },
  });
  const fetchMock = mock.method(globalThis, "fetch", async () => Response.json({ answers: { kind: choice("frontend") } }));
  t.after(() => fetchMock.mock.restore());
  const out: string[] = [];
  const code = await runCli(
    ["pick", "--brief", "Build layout", "--seats", JSON.stringify([sonnetAlias, neonSeat, opusAlias]), "--config", configPath, "--json"],
    {
      env: { HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), XDG_STATE_HOME: stateDir },
      stdout: (text) => out.push(text),
      stderr: (text) => assert.fail(text),
    },
  );
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(out[0]), { index: 2 });
});

test("pickSeat accepts omitted, null, empty, or string effort and rejects invalid non-string effort or bad inputs", async () => {
  const router = createJevRouter({ ...baseOptions, quotaAdapters: [], fetchImpl: responder({ kind: choice("frontend") }) });
  const validSeats: PickSeat[] = [
    { agent: "claude", model: "claude-opus-5-6" },
    { agent: "antigravity", model: "gemini-4-neon", effort: null },
    { agent: "codex", model: "gpt-6.2-sol", effort: "   " },
  ];
  assert.deepEqual(await pickSeat(router, validSeats, { brief: "Redesign settings layout", now }), { index: 0 });

  for (const badEffort of [123, true, ["high"], { level: "high" }]) {
    await assert.rejects(
      pickSeat(router, [{ agent: "claude", model: "claude-opus-5-6", effort: badEffort as unknown as string }], { brief: "Task", now }),
      /Seat effort must be a string\./,
    );
  }
  await assert.rejects(pickSeat(router, [], { brief: "Task", now }), /At least one seat is required\./);
  await assert.rejects(
    pickSeat(router, [{ agent: "", model: "claude-opus-5-6" }], { brief: "Task", now }),
    /Each seat needs an agent and a model\./,
  );
  await assert.rejects(
    pickSeat(router, [opusSeat], { brief: 42 as unknown as string, now }),
    /The task brief must be a string\./,
  );
});

test("non-subscription agents do not inherit vendor subscription quota unless model has a slash prefix", async () => {
  const exhausted = {
    anthropic: snapshot(0),
    "openai-codex": snapshot(0),
    "antigravity-cli": snapshot(0),
    "opencode-go": snapshot(0),
  };
  const router = createJevRouter({
    ...baseOptions,
    quotaAdapters: [createStaticQuotaAdapter(exhausted)],
    fetchImpl: responder({ kind: choice("frontend") }),
  });

  // Cursor running a bare claude-* model uses the `cursor` quota pool (unknown = available), not exhausted `anthropic`.
  assert.deepEqual(
    await pickSeat(router, [{ agent: "cursor", model: "claude-opus-5-6" }], { brief: "Edit UI", now }),
    { index: 0 },
  );
  assert.deepEqual(
    await pickSeat(router, [opusSeat, { agent: "cursor", model: "claude-opus-5-6" }], { brief: "Edit UI", now }),
    { index: 1 },
  );

  // Slash-prefixed models keep their provider prefix pool.
  assert.deepEqual(
    await pickSeat(router, [{ agent: "pi", model: "anthropic/claude-opus-5-6" }], { brief: "Edit UI", now }),
    { index: null, reason: "quota_exhausted" },
  );
  assert.deepEqual(
    await pickSeat(router, [{ agent: "pi", model: "opencode-go/deepseek-v4.1-flash" }], { brief: "Edit UI", now }),
    { index: null, reason: "quota_exhausted" },
  );
  assert.deepEqual(
    await pickSeat(router, [{ agent: "pi", model: "openrouter/claude-opus-5-6" }], { brief: "Edit UI", now }),
    { index: 0 },
  );

  // Every subscription agent alias still maps to its vendor pool.
  for (const agent of ["claude", "codex", "antigravity", "antigravity-cli", "agy"]) {
    const model = agent === "claude" ? "claude-opus-5-6" : agent === "codex" ? "gpt-6.2-sol" : "gemini-4-neon";
    assert.deepEqual(
      await pickSeat(router, [{ agent, model }], { brief: "Edit UI", now }),
      { index: null, reason: "quota_exhausted" },
    );
  }
});

test("partial quota exhaustion skips exhausted seats, preserves indices, and falls back to first open seat when seat 0 is spent", async () => {
  let judgeCalls = 0;
  const countingFetch = mockFetch(() => {
    judgeCalls++;
    return Response.json({ answers: { kind: choice("frontend") } });
  });

  // 2 seats, seat 0 exhausted -> picks seat 1 without calling the judge.
  const twoSeatRouter = createJevRouter({
    ...baseOptions,
    quotaAdapters: [createStaticQuotaAdapter({ anthropic: snapshot(0.02), "antigravity-cli": snapshot(0.9) })],
    fetchImpl: countingFetch,
  });
  assert.deepEqual(await pickSeat(twoSeatRouter, [opusSeat, neonSeat], { brief: "Build UI", now }), { index: 1 });
  assert.equal(judgeCalls, 0);

  // 3 seats, seat 1 exhausted, seats 0 and 2 open -> skips seat 1 and maps back to original index 2.
  const middleSpentRouter = createJevRouter({
    ...baseOptions,
    quotaAdapters: [createStaticQuotaAdapter({
      "antigravity-cli": snapshot(0.9),
      "openai-codex": snapshot(0),
      anthropic: snapshot(0.9),
    })],
    fetchImpl: responder({ kind: choice("frontend") }),
  });
  // Frontend: Neon=4, Opus 5.6=5 -> picks Opus 5.6 at original index 2 (skipping Sol at index 1).
  assert.deepEqual(await pickSeat(middleSpentRouter, [neonSeat, solSeat, opusSeat], { brief: "Build form UI", now }), { index: 2 });

  // 3 seats, seat 0 exhausted, seats 1 and 2 open, judge picks index 2.
  const firstSpentJudgeRouter = createJevRouter({
    ...baseOptions,
    quotaAdapters: [createStaticQuotaAdapter({
      anthropic: snapshot(0),
      "antigravity-cli": snapshot(0.9),
      "openai-codex": snapshot(0.9),
    })],
    fetchImpl: responder({ kind: choice("backend") }),
  });
  assert.deepEqual(await pickSeat(firstSpentJudgeRouter, [opusSeat, neonSeat, solSeat], { brief: "Add migration", now }), { index: 2 });

  // 3 seats, seat 0 exhausted, seats 1 and 2 open, judge times out / unconfigured / throws -> returns first open seat (index 1).
  for (const router of [
    createJevRouter({
      ...baseOptions,
      quotaAdapters: [createStaticQuotaAdapter({ anthropic: snapshot(0), "antigravity-cli": snapshot(0.9), "openai-codex": snapshot(0.9) })],
      fetchImpl: mockFetch(() => new Promise(() => {})),
    }),
    createJevRouter({
      ...baseOptions, judges: [],
      quotaAdapters: [createStaticQuotaAdapter({ anthropic: snapshot(0), "antigravity-cli": snapshot(0.9), "openai-codex": snapshot(0.9) })],
    }),
    createJevRouter({
      ...baseOptions,
      quotaAdapters: [createStaticQuotaAdapter({ anthropic: snapshot(0), "antigravity-cli": snapshot(0.9), "openai-codex": snapshot(0.9) })],
      fetchImpl: responder({ kind: choice("debug") }),
      ledger: { pick() { throw new Error("Turn ledger is busy."); } },
    }),
  ]) {
    assert.deepEqual(
      await pickSeat(router, [opusSeat, neonSeat, solSeat], { brief: "Debug failure", timeoutMs: 25, now }),
      { index: 1 },
    );
  }

  // Active cooldown treats seat 0 as exhausted; once cooldown expires, seat 0 is open again.
  let clock = now;
  const cooldownRouter = createJevRouter({
    ...baseOptions,
    quotaStoreOptions: { now: () => clock },
    quotaAdapters: [createStaticQuotaAdapter({ anthropic: cooldownSnapshot(now + 60_000), "antigravity-cli": snapshot(0.9) })],
    fetchImpl: responder({ kind: choice("frontend") }),
  });
  assert.deepEqual(await pickSeat(cooldownRouter, [opusSeat, neonSeat], { brief: "UI polish", now: clock }), { index: 1 });
  clock = now + 61_000;
  assert.deepEqual(await pickSeat(cooldownRouter, [opusSeat, neonSeat], { brief: "UI polish", now: clock }), { index: 0 });
});

test("full quota exhaustion returns quota_exhausted without calling the judge and handles multi-account snapshots", async () => {
  let judgeCalls = 0;
  const router = createJevRouter({
    ...baseOptions,
    quotaAdapters: [createStaticQuotaAdapter({
      anthropic: snapshot(0.05),
      "antigravity-cli": cooldownSnapshot(now + 120_000),
    })],
    fetchImpl: mockFetch(() => {
      judgeCalls++;
      return Response.json({ answers: { kind: choice("debug") } });
    }),
  });
  assert.deepEqual(await pickSeat(router, [opusSeat, neonSeat], { brief: "Fix bug", now }), {
    index: null, reason: "quota_exhausted",
  });
  assert.equal(judgeCalls, 0);

  // Multi-account snapshot: if one account is exhausted and another is healthy, the pool stays open.
  const partialMulti = aggregateAccountSnapshots("anthropic", [snapshot(0), snapshot(0.85)], undefined, now)!;
  const allSpentMulti = aggregateAccountSnapshots("anthropic", [snapshot(0), snapshot(0.04)], undefined, now)!;
  const openMultiRouter = createJevRouter({
    ...baseOptions, quotaAdapters: [createStaticQuotaAdapter({ anthropic: partialMulti })],
    fetchImpl: responder({ kind: choice("frontend") }),
  });
  assert.deepEqual(await pickSeat(openMultiRouter, [opusSeat], { brief: "UI", now }), { index: 0 });

  const spentMultiRouter = createJevRouter({
    ...baseOptions, quotaAdapters: [createStaticQuotaAdapter({ anthropic: allSpentMulti })],
    fetchImpl: responder({ kind: choice("frontend") }),
  });
  assert.deepEqual(await pickSeat(spentMultiRouter, [opusSeat], { brief: "UI", now }), {
    index: null, reason: "quota_exhausted",
  });
});

test("judge degradation returns no_judgement with detail when seat 0 is open, distinct from quota_exhausted", async () => {
  const openQuota = [createStaticQuotaAdapter({ anthropic: snapshot(0.9), "antigravity-cli": snapshot(0.9) })];
  const flat = choice("debug", { debug: 0.22, backend: 0.19, frontend: 0.17, review: 0.16, research: 0.14, writing: 0.12 });

  const cases = [
    ["no_judge_configured", createJevRouter({ ...baseOptions, judges: [], quotaAdapters: openQuota })],
    ["missing_api_key", createJevRouter({ ...baseOptions, judges: [{ ...endpoint, apiKey: "" }], quotaAdapters: openQuota })],
    ["timeout", createJevRouter({ ...baseOptions, quotaAdapters: openQuota, fetchImpl: mockFetch(() => new Promise(() => {})) })],
    ["http_error", createJevRouter({ ...baseOptions, quotaAdapters: openQuota, fetchImpl: mockFetch(() => new Response("err", { status: 503 })) })],
    ["network_error", createJevRouter({ ...baseOptions, quotaAdapters: openQuota, fetchImpl: mockFetch(() => { throw new Error("offline"); }) })],
    ["low_signal", createJevRouter({ ...baseOptions, quotaAdapters: openQuota, fetchImpl: responder({ kind: flat }) })],
    ["malformed_answer", createJevRouter({ ...baseOptions, quotaAdapters: openQuota, fetchImpl: responder({}) })],
    ["router_error", createJevRouter({
      ...baseOptions, quotaAdapters: openQuota, fetchImpl: responder({ kind: choice("debug") }),
      ledger: { pick() { throw new Error("Turn ledger is busy."); } },
    })],
  ] as const;

  for (const [detail, router] of cases) {
    const result = await pickSeat(router, [opusSeat, neonSeat], { brief: "Implement feature", timeoutMs: 25, now });
    assert.deepEqual(result, { index: null, reason: "no_judgement", detail });
  }
});

test("pickSeat never borrows models outside --seats and never sends candidate seats to the judge", async () => {
  const payloads: string[] = [];
  const router = createJevRouter({
    ...baseOptions,
    seatFallbacks: {
      "0": { agent: "codex", model: "gpt-6.2-sol" },
      "claude:claude-opus-5-6": { agent: "codex", model: "gpt-6.2-sol" },
    },
    quotaAdapters: [createStaticQuotaAdapter({
      anthropic: snapshot(0.08),
      "antigravity-cli": snapshot(0.9),
      "openai-codex": snapshot(0.95),
    })],
    fetchImpl: mockFetch((_url, init) => {
      payloads.push(String(init?.body ?? ""));
      return Response.json({ answers: { kind: choice("backend") } });
    }),
  });

  // Even with seatFallbacks configured on the router, pickSeat stays inside the passed seats.
  const picked = await pickSeat(router, [opusSeat, neonSeat], { brief: "Add CSV export", now });
  assert.ok(picked.index === 0 || picked.index === 1);

  // Even when all passed seats are exhausted and a fallback seat is healthy, pickSeat reports quota_exhausted.
  const allSpentRouter = createJevRouter({
    ...baseOptions,
    seatFallbacks: { "0": { agent: "codex", model: "gpt-6.2-sol" } },
    quotaAdapters: [createStaticQuotaAdapter({ anthropic: snapshot(0), "openai-codex": snapshot(0.95) })],
    fetchImpl: responder({ kind: choice("backend") }),
  });
  assert.deepEqual(await pickSeat(allSpentRouter, [opusSeat], { brief: "Add CSV export", now }), {
    index: null, reason: "quota_exhausted",
  });

  // Verify the judge payload receives the brief and criteria only, never candidate seat names or models.
  const openRouter = createJevRouter({
    ...baseOptions,
    quotaAdapters: [createStaticQuotaAdapter({ anthropic: snapshot(0.9), "antigravity-cli": snapshot(0.9) })],
    fetchImpl: mockFetch((_url, init) => {
      payloads.push(String(init?.body ?? ""));
      return Response.json({ answers: { kind: choice("frontend") } });
    }),
  });
  payloads.length = 0;
  assert.deepEqual(await pickSeat(openRouter, [opusSeat, neonSeat], { brief: "Adjust button spacing", now }), { index: 0 });
  assert.equal(payloads.length, 1);
  assert.doesNotMatch(payloads[0], /claude-opus-5-6|gemini-4-neon|antigravity/);
  assert.match(payloads[0], /Adjust button spacing/);
});

test("a router built from a Jev config reads Command Code quota, so pickSeat does not pick a spent Command Code plan", async (t) => {
  const dir = fixtureDir(t);
  const configPath = join(dir, "jev.json");
  writeFileSync(configPath, JSON.stringify({ judges: [
    { name: "commandcode", url: "https://api.commandcode.ai/provider/v1/systemone", model: "typesafe/jev-1.14.0", apiKey: "fixture-cc-key" },
  ] }));
  let left = 0;
  const authorizations = new Set<string | null>();
  const router = createJevRouter({
    env: { HOME: dir, XDG_CONFIG_HOME: join(dir, "absent") }, configPath, maxRetries: 0,
    fetchImpl: responder({ kind: choice("research") }),
    defaultQuotaOptions: { commandCode: { fetchImpl: mockFetch((url, init) => {
      authorizations.add(new Headers(init?.headers).get("authorization"));
      const path = new URL(String(url)).pathname;
      if (path === "/alpha/billing/credits") return Response.json({ credits: { monthlyCredits: left }, windowLimits: { limited: false } });
      return Response.json(path === "/alpha/usage/summary" ? { totalMonthlyCredits: 35 - left } : {});
    }) } },
  });
  const ember: PickSeat = { agent: "pi", model: "commandcode/meta/muse-ember-1.1", effort: "high" };

  assert.deepEqual(await pickSeat(router, [ember], { brief: "Survey the repo" }), { index: null, reason: "quota_exhausted" });
  assert.deepEqual([...authorizations], ["Bearer fixture-cc-key"]);
  assert.deepEqual(await pickTierSeat(router, { explore: [ember], complex: [neonSeat] }, { brief: "Survey the repo", tier: "explore" }), {
    tier: "explore", index: null, reason: "quota_exhausted",
  });
  left = 30;
  await router.refreshQuota(["commandcode"]);
  assert.deepEqual(await pickSeat(router, [ember], { brief: "Survey the repo" }), { index: 0 });
});

test("pickTierSeat with a requested tier picks only from that tier and reads only that tier's quota", async () => {
  const read: string[] = [];
  const asked: string[] = [];
  const router = createJevRouter({
    ...baseOptions,
    quotaAdapters: [meteredQuota({ commandcode: snapshot(0.6), anthropic: snapshot(1), "antigravity-cli": snapshot(1) }, read)],
    fetchImpl: judge({ kind: choice("research") }, asked),
  });
  const brief = "Find where quota adapters are registered";

  const explore = await pickTierSeat(router, directTiers, { brief, tier: "explore", now });
  assert.equal(explore.tier, "explore");
  assert.ok(explore.index !== null && [emberSeat, flashSeat].includes(directTiers.explore[explore.index]), JSON.stringify(explore));
  assert.deepEqual(read.splice(0), ["commandcode"]);

  const complex = await pickTierSeat(router, directTiers, { brief, tier: "complex", now });
  assert.equal(complex.tier, "complex");
  assert.ok(complex.index !== null && [neonSeat, opusSeat].includes(directTiers.complex[complex.index]), JSON.stringify(complex));
  assert.deepEqual(read.splice(0).sort(), ["anthropic", "antigravity-cli"]);
  assert.deepEqual(asked, ["kind", "kind"]);
});

test("a flat four-model list picks Neon or Opus for exploration, while pickTierSeat keeps the brief in the explore tier", async () => {
  const asked: string[] = [];
  const router = createJevRouter({
    ...baseOptions,
    quotaAdapters: [createStaticQuotaAdapter({ commandcode: snapshot(0.6), anthropic: snapshot(1), "antigravity-cli": snapshot(1) })],
    fetchImpl: judge({ tier: choice("explore"), kind: choice("research") }, asked),
  });
  const brief = "Survey the repo and summarize how quota is read";
  const flat = [emberSeat, flashSeat, neonSeat, opusSeat];

  const mixed = await pickSeat(router, flat, { brief, now });
  assert.ok(mixed.index !== null && [neonSeat, opusSeat].includes(flat[mixed.index]), JSON.stringify(mixed));

  const tiered = await pickTierSeat(router, directTiers, { brief, now });
  assert.equal(tiered.tier, "explore");
  assert.ok(tiered.index !== null && [emberSeat, flashSeat].includes(directTiers.explore[tiered.index]), JSON.stringify(tiered));
  assert.deepEqual(asked, ["kind", "tier", "kind"]);
});

test("pickTierSeat without a tier uses the judged tier, and reports no_judgement with a null tier when the judge fails", async () => {
  const quota = [createStaticQuotaAdapter({ commandcode: snapshot(0.6), anthropic: snapshot(1), "antigravity-cli": snapshot(1) })];
  const complexRouter = createJevRouter({ ...baseOptions, quotaAdapters: quota, fetchImpl: judge({ tier: choice("complex"), kind: choice("backend") }) });
  const complex = await pickTierSeat(complexRouter, directTiers, { brief: "Add a --tiers flag to the CLI", now });
  assert.equal(complex.tier, "complex");
  assert.ok(complex.index !== null && [neonSeat, opusSeat].includes(directTiers.complex[complex.index]), JSON.stringify(complex));

  const read: string[] = [];
  for (const [detail, router] of [
    ["no_judge_configured", createJevRouter({ ...baseOptions, judges: [], quotaAdapters: [meteredQuota({}, read)] })],
    ["timeout", createJevRouter({ ...baseOptions, quotaAdapters: [meteredQuota({}, read)], fetchImpl: mockFetch(() => new Promise(() => {})) })],
    ["malformed_answer", createJevRouter({ ...baseOptions, quotaAdapters: [meteredQuota({}, read)], fetchImpl: judge({ tier: choice("review") }) })],
  ] as const) {
    assert.deepEqual(await pickTierSeat(router, directTiers, { brief: "Handle task", timeoutMs: 25, now }), {
      tier: null, index: null, reason: "no_judgement", detail,
    });
  }
  assert.deepEqual(read, []);
});

test("a spent tier reports quota_exhausted and never borrows a seat from the other tier", async () => {
  const exploreSpent = { commandcode: snapshot(0), anthropic: snapshot(1), "antigravity-cli": snapshot(1) };
  const complexSpent = { commandcode: snapshot(1), anthropic: snapshot(0), "antigravity-cli": snapshot(0) };
  for (const [tier, byPool] of [["explore", exploreSpent], ["complex", complexSpent]] as const) {
    const router = createJevRouter({
      ...baseOptions, quotaAdapters: [createStaticQuotaAdapter(byPool)], fetchImpl: judge({ tier: choice(tier), kind: choice("research") }),
    });
    const spent = { tier, index: null, reason: "quota_exhausted" };
    assert.deepEqual(await pickTierSeat(router, directTiers, { brief: "Task", tier, now }), spent);
    assert.deepEqual(await pickTierSeat(router, directTiers, { brief: "Task", now }), spent);
  }
});

test("adviseTier classifies explore and complex and degrades to unknown without touching quota", async () => {
  const read: string[] = [];
  const options = { ...baseOptions, quotaAdapters: [meteredQuota({}, read)] };
  const explore = await adviseTier(createJevRouter({ ...options, fetchImpl: judge({ tier: choice("explore") }) }), { brief: "Read the docs" });
  assert.deepEqual(explore, { tier: "explore", reason: explore.reason });
  assert.match(explore.reason, /Read-only/);
  const complex = await adviseTier(createJevRouter({ ...options, fetchImpl: judge({ tier: choice("complex") }) }), { brief: "Fix the bug" });
  assert.equal(complex.tier, "complex");
  assert.match(complex.reason, /edits files/);

  const split = choice("explore", { explore: 0.52, complex: 0.48 }, 0.04);
  for (const [detail, router] of [
    ["low_signal", createJevRouter({ ...options, fetchImpl: judge({ tier: split }) })],
    ["missing_api_key", createJevRouter({ ...options, judges: [{ ...endpoint, apiKey: "" }] })],
    ["http_error", createJevRouter({ ...options, fetchImpl: mockFetch(() => new Response("down", { status: 502 })) })],
  ] as const) {
    assert.deepEqual(await adviseTier(router, { brief: "Handle task", timeoutMs: 25 }), { tier: "unknown", reason: "no_judgement", detail });
  }
  assert.deepEqual(read, []);
  await assert.rejects(adviseTier(createJevRouter(options), { brief: 7 as unknown as string }), /The task brief must be a string\./);
});

test("pickTierSeat rejects malformed tiers and unknown tiers before reading quota or asking the judge", async () => {
  const read: string[] = [];
  const asked: string[] = [];
  const router = createJevRouter({
    ...baseOptions, quotaAdapters: [meteredQuota({}, read)], fetchImpl: judge({ tier: choice("explore"), kind: choice("research") }, asked),
  });
  const reject = (tiers: unknown, request: { tier?: unknown }, pattern: RegExp) =>
    assert.rejects(pickTierSeat(router, tiers as TierSeats, { brief: "Task", now, ...request } as { brief: string; tier?: string }), pattern);

  for (const tiers of [null, [], [emberSeat], "explore", 5, {}]) {
    await reject(tiers, {}, /Tiers must be an object that maps tier names to seat lists\./);
  }
  for (const empty of [[], "ember", null]) {
    await reject({ ...directTiers, complex: empty }, { tier: "explore" }, /Each tier needs at least one seat\./);
  }
  await reject({ ...directTiers, complex: [{ agent: "claude" }] }, { tier: "explore" }, /Each seat needs an agent and a model\./);
  await reject({ ...directTiers, complex: [{ ...opusSeat, effort: 5 }] }, { tier: "explore" }, /Seat effort must be a string\./);
  for (const tier of ["review", "", "toString", 1, null]) {
    await reject(directTiers, { tier }, /The requested tier must name one of the tiers\./);
  }
  for (const tiers of [{ explore: [emberSeat] }, { complex: [opusSeat] }, { fast: [emberSeat], slow: [opusSeat] }]) {
    await reject(tiers, {}, /Tiers need explore and complex seats unless a tier is requested\./);
  }
  assert.deepEqual([read, asked], [[], []]);
});

test("CLI pick supports JSON, text, --brief-file, --seats file, --timeout-ms, and clean validation errors", async (t) => {
  const dir = fixtureDir(t);
  const stateDir = join(dir, "state");
  const configPath = join(dir, "config.json");
  const briefPath = join(dir, "brief.txt");
  const seatsPath = join(dir, "seats.json");
  const badSeatsPath = join(dir, "bad-seats.json");
  const env = { HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), XDG_STATE_HOME: stateDir };

  writeFileSync(configPath, JSON.stringify({ judges: [endpoint] }));
  writeFileSync(briefPath, "Build responsive settings page");
  writeFileSync(seatsPath, JSON.stringify([neonSeat, opusSeat]));
  writeFileSync(badSeatsPath, JSON.stringify({ agent: "claude", model: "claude-opus-5-6" }));
  writeQuotaCache(stateDir, {
    anthropic: { fetchedAt: Date.now(), windows: [{ id: "weekly", remaining: 0.9, durationMs: 7 * DAY, resetsAt: Date.now() + 3 * DAY }] },
    "antigravity-cli": { fetchedAt: Date.now(), windows: [{ id: "weekly", remaining: 0.9, durationMs: 7 * DAY, resetsAt: Date.now() + 3 * DAY }] },
  });

  const run = async (args: string[]) => {
    const out: string[] = [];
    const errors: string[] = [];
    const code = await runCli(args, {
      env,
      stdout: (text) => out.push(text),
      stderr: (text) => errors.push(text),
    });
    return { code, out, errors };
  };

  // --help lists pick, and the retired route and mode commands are gone.
  const help = await run(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.out[0], /jev-route pick /);
  assert.doesNotMatch(help.out[0], /jev-route (?:route|mode|judge-receipt|failover-plan) /);

  // Mock fetch for live CLI calls.
  let kindReply: unknown = choice("frontend");
  let hangJudge = false;
  const fetchMock = mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    if (hangJudge) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")), { once: true });
      });
    }
    return Response.json({ answers: { kind: kindReply } });
  });
  t.after(() => fetchMock.mock.restore());

  // pick --json and text output with --brief-file and --seats <file> (picks Opus 5.6 at index 1 for frontend)
  const pickJson = await run(["pick", "--brief-file", briefPath, "--seats", seatsPath, "--config", configPath, "--timeout-ms", "2000", "--json"]);
  assert.equal(pickJson.code, 0, pickJson.errors.join("\n"));
  assert.deepEqual(JSON.parse(pickJson.out[0]), { index: 1 });
  assert.equal(existsSync(join(stateDir, "jev", "quota.json")), false);

  const pickText = await run(["pick", "--brief", "Build responsive settings page", "--seats", JSON.stringify([neonSeat, opusSeat]), "--config", configPath]);
  assert.equal(pickText.code, 0);
  assert.equal(pickText.out[0], "Seat 1");

  // --timeout-ms is forwarded to the judge.
  hangJudge = true;
  const pickTimeout = await run(["pick", "--brief", "Task", "--seats", seatsPath, "--config", configPath, "--timeout-ms", "500", "--json"]);
  assert.equal(pickTimeout.code, 0);
  assert.deepEqual(JSON.parse(pickTimeout.out[0]), { index: null, reason: "no_judgement", detail: "timeout" });

  hangJudge = false;

  // pick without API key or with explicit empty judges -> distinct no_judgement details
  const emptyConfigPath = join(dir, "empty-config.json");
  writeFileSync(emptyConfigPath, JSON.stringify({ judges: [] }));

  const pickMissingKey = await run(["pick", "--brief", "Task", "--seats", JSON.stringify([opusSeat, neonSeat]), "--json"]);
  assert.equal(pickMissingKey.code, 0);
  assert.deepEqual(JSON.parse(pickMissingKey.out[0]), { index: null, reason: "no_judgement", detail: "missing_api_key" });

  const pickNoJudge = await run(["pick", "--brief", "Task", "--seats", JSON.stringify([opusSeat, neonSeat]), "--config", emptyConfigPath, "--json"]);
  assert.equal(pickNoJudge.code, 0);
  assert.deepEqual(JSON.parse(pickNoJudge.out[0]), { index: null, reason: "no_judgement", detail: "no_judge_configured" });

  const pickNoJudgeText = await run(["pick", "--brief", "Task", "--seats", JSON.stringify([opusSeat, neonSeat]), "--config", emptyConfigPath]);
  assert.equal(pickNoJudgeText.code, 0);
  assert.equal(pickNoJudgeText.out[0], "No pick: no_judgement");

  // pick with all seats exhausted -> quota_exhausted JSON & text
  writeQuotaCache(stateDir, {
    anthropic: { fetchedAt: Date.now(), windows: [{ id: "weekly", remaining: 0, durationMs: 7 * DAY, resetsAt: Date.now() + 3 * DAY }] },
    "antigravity-cli": { fetchedAt: Date.now(), windows: [{ id: "weekly", remaining: 0, durationMs: 7 * DAY, resetsAt: Date.now() + 3 * DAY }] },
  });
  const pickSpent = await run(["pick", "--brief", "Task", "--seats", JSON.stringify([opusSeat, neonSeat]), "--config", configPath, "--json"]);
  assert.equal(pickSpent.code, 0);
  assert.deepEqual(JSON.parse(pickSpent.out[0]), { index: null, reason: "quota_exhausted" });

  const pickSpentText = await run(["pick", "--brief", "Task", "--seats", JSON.stringify([opusSeat, neonSeat]), "--config", configPath]);
  assert.equal(pickSpentText.code, 0);
  assert.equal(pickSpentText.out[0], "No pick: quota_exhausted");

  // Validation and malformed input errors
  for (const [args, pattern] of [
    [["pick", "--brief", "Task"], /--seats or --tiers is required\./],
    [["pick", "--brief", "Task", "--seats", "{bad"], /--seats must contain a JSON array/],
    [["pick", "--brief", "Task", "--seats", badSeatsPath], /--seats must contain a JSON array\./],
    [["pick", "--brief", "Task", "--seats", "[]"], /At least one seat is required\./],
    [["pick", "--brief", "Task", "--seats", JSON.stringify([{ agent: "claude" }])], /Each seat needs an agent and a model\./],
    [["pick", "--brief", "Task", "--seats", JSON.stringify([{ agent: "claude", model: "claude-opus-5-6", effort: 9 }])], /Seat effort must be a string\./],
    [["pick", "--brief", "Task", "--seats", seatsPath, "--timeout-ms", "0"], /--timeout-ms must be a positive number\./],
    [["tier", "--brief", "Task", "--timeout-ms", "-5"], /--timeout-ms must be a positive number\./],
    [["tier", "--brief", "Task", "--timeout-ms", "abc"], /--timeout-ms must be a positive number\./],
    [["tier", "--brief", "a", "--brief-file", briefPath], /Pass either --brief or --brief-file\./],
    [["mode", "--brief", "Task"], /Unknown command\./],
    [["route", "--brief", "Task", "--seats", seatsPath], /Unknown command\./],
  ] as const) {
    const res = await run([...args]);
    assert.equal(res.code, 1);
    assert.deepEqual(res.out, []);
    assert.match(res.errors[0] ?? "", pattern);
    assert.doesNotMatch(res.errors.join("\n"), /fixture-judge-secret/);
  }
});

test("CLI quota and health read the same all-accounts cache that pick writes", async (t) => {
  const dir = fixtureDir(t);
  const stateDir = join(dir, "state");
  const configPath = join(dir, "config.json");
  const env = { HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), XDG_STATE_HOME: stateDir, PATH: "" };
  // A Command Code judge also names a Command Code quota account.
  writeFileSync(configPath, JSON.stringify({ judges: [{ ...endpoint, name: "commandcode", url: "https://api.commandcode.ai/provider/v1/systemone" }] }));
  const run = async (...args: string[]) => {
    const out: string[] = [];
    const code = await runCli(args, { env, stdout: (text) => out.push(text), stderr: (text) => assert.fail(text) });
    assert.equal(code, 0);
    return out;
  };

  assert.deepEqual(await run("quota"), ["No quota readings are cached."]);
  const weekly = { fetchedAt: Date.now(), windows: [{ id: "weekly", remaining: 0.42, durationMs: 7 * DAY, resetsAt: Date.now() + DAY }] };
  writeQuotaCache(stateDir, { anthropic: weekly });
  assert.deepEqual(JSON.parse((await run("quota", "--json")).join("\n")).anthropic.snapshot.windows[0].remaining, 0.42);
  assert.deepEqual(await run("quota", "--providers", "anthropic"), ["anthropic — weekly 42% remaining"]);
  assert.equal(existsSync(join(stateDir, "jev", "quota.json")), false);

  const health = JSON.parse((await run("health", "--config", configPath, "--json")).join("\n"));
  assert.equal(health.status, "ready");
  assert.deepEqual(health.quotaAdapters.map(({ id }: { id: string }) => id), ["orca-accounts-fallback", "opencode-go-usage", "commandcode-usage"]);
  assert.deepEqual(health.quotaAdapters.map(({ providers }: { providers: string[] }) => providers), [
    ["anthropic", "openai-codex", "antigravity-cli"], ["opencode-go"], ["commandcode"],
  ]);
  assert.ok(!JSON.stringify(health).includes(endpoint.apiKey));
});

test("CLI tier and pick --tiers keep the pick inside one tier, report a spent tier, and reject malformed tier input", async (t) => {
  const dir = fixtureDir(t);
  const stateDir = join(dir, "state");
  const configPath = join(dir, "config.json");
  const tiersPath = join(dir, "tiers.json");
  const arrayPath = join(dir, "array.json");
  const env = { HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), XDG_STATE_HOME: stateDir };
  writeFileSync(configPath, JSON.stringify({ judges: [endpoint] }));
  writeFileSync(tiersPath, JSON.stringify(directTiers));
  writeFileSync(arrayPath, JSON.stringify([emberSeat]));
  const weekly = (remaining: number): QuotaSnapshot =>
    ({ fetchedAt: Date.now(), windows: [{ id: "weekly", remaining, durationMs: 7 * DAY, resetsAt: Date.now() + 3 * DAY }] });
  writeQuotaCache(stateDir, { commandcode: weekly(0.6), anthropic: weekly(1), "antigravity-cli": weekly(1) });

  let tierReply = choice("explore");
  const fetchMock = mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    const { questions } = JSON.parse(String(init?.body ?? "{}"));
    return Response.json({ answers: questions.tier ? { tier: tierReply } : { kind: choice("research") } });
  });
  t.after(() => fetchMock.mock.restore());
  const run = async (...args: string[]) => {
    const out: string[] = [];
    const errors: string[] = [];
    const code = await runCli(args, { env, stdout: (text) => out.push(text), stderr: (text) => errors.push(text) });
    return { code, out, errors };
  };
  const json = async (...args: string[]) => {
    const result = await run(...args, "--config", configPath, "--json");
    assert.equal(result.code, 0, result.errors.join("\n"));
    return JSON.parse(result.out[0]);
  };

  assert.match((await run("--help")).out[0], /jev-route tier --brief/);

  assert.equal((await json("tier", "--brief", "Survey the repo")).tier, "explore");
  tierReply = choice("complex");
  assert.equal((await json("tier", "--brief", "Fix the parser")).tier, "complex");
  assert.match((await run("tier", "--brief", "Fix the parser", "--config", configPath)).out[0], /^complex: /);
  const missingKey = await run("tier", "--brief", "Anything", "--json");
  assert.deepEqual(JSON.parse(missingKey.out[0]), { tier: "unknown", reason: "no_judgement", detail: "missing_api_key" });

  // The judge says complex, but a requested tier wins and the pick stays inside it.
  const explore = await json("pick", "--brief", "Fix the parser", "--tiers", tiersPath, "--tier", "explore");
  assert.ok(explore.tier === "explore" && [0, 1].includes(explore.index), JSON.stringify(explore));
  const complex = await json("pick", "--brief", "Survey the repo", "--tiers", JSON.stringify(directTiers), "--tier", "complex");
  assert.ok(complex.tier === "complex" && [0, 1].includes(complex.index), JSON.stringify(complex));
  tierReply = choice("explore");
  const judged = await json("pick", "--brief", "Survey the repo", "--tiers", tiersPath);
  assert.ok(judged.tier === "explore" && [0, 1].includes(judged.index), JSON.stringify(judged));
  assert.match((await run("pick", "--brief", "Survey the repo", "--tiers", tiersPath, "--config", configPath)).out[0], /^Seat [01] \(explore\)$/);

  // Command Code is spent while Neon and Opus are full: the explore tier still reports quota_exhausted.
  writeQuotaCache(stateDir, { commandcode: weekly(0), anthropic: weekly(1), "antigravity-cli": weekly(1) });
  const spent = { tier: "explore", index: null, reason: "quota_exhausted" };
  assert.deepEqual(await json("pick", "--brief", "Survey the repo", "--tiers", tiersPath, "--tier", "explore"), spent);
  assert.deepEqual(await json("pick", "--brief", "Survey the repo", "--tiers", tiersPath), spent);
  assert.equal((await run("pick", "--brief", "Survey", "--tiers", tiersPath, "--tier", "explore", "--config", configPath)).out[0],
    "No pick (explore): quota_exhausted");

  const seatsJson = JSON.stringify([opusSeat]);
  for (const [args, pattern] of [
    [["pick", "--brief", "Task", "--seats", seatsJson, "--tiers", tiersPath], /Pass either --seats or --tiers\./],
    [["pick", "--brief", "Task", "--seats", seatsJson, "--tier", "explore"], /--tier requires --tiers\./],
    [["pick", "--brief", "Task", "--tier", "explore"], /--tier requires --tiers\./],
    [["pick", "--brief", "Task", "--tiers", "{bad"], /--tiers must contain a JSON object or name a readable JSON file\./],
    [["pick", "--brief", "Task", "--tiers", "[]"], /--tiers must contain a JSON object or name a readable JSON file\./],
    [["pick", "--brief", "Task", "--tiers", arrayPath], /Tiers must be an object that maps tier names to seat lists\./],
    [["pick", "--brief", "Task", "--tiers", "{}"], /Tiers must be an object that maps tier names to seat lists\./],
    [["pick", "--brief", "Task", "--tiers", JSON.stringify({ ...directTiers, complex: [] }), "--tier", "explore"], /Each tier needs at least one seat\./],
    [["pick", "--brief", "Task", "--tiers", tiersPath, "--tier", "review"], /The requested tier must name one of the tiers\./],
    [["pick", "--brief", "Task", "--tiers", tiersPath, "--tier", ""], /The requested tier must name one of the tiers\./],
    [["pick", "--brief", "Task", "--tiers", JSON.stringify({ explore: directTiers.explore })], /Tiers need explore and complex seats unless a tier is requested\./],
    [["tier", "--brief", "Task", "--tiers", tiersPath], /Unknown option\./],
    [["tier"], /--brief or --brief-file is required\./],
  ] as const) {
    const result = await run(...args, "--config", configPath);
    assert.equal(result.code, 1, args.join(" "));
    assert.deepEqual(result.out, []);
    assert.match(result.errors[0] ?? "", pattern);
    assert.doesNotMatch(result.errors.join("\n"), /fixture-judge-secret/);
  }
});

test("package ./advice export and a clean installed release directory without test files run via symlink", (t) => {
  const dir = fixtureDir(t);
  const home = join(dir, "home");
  const release = join(dir, "release");
  const binDir = join(dir, "bin");
  mkdirSync(home, { recursive: true });
  mkdirSync(join(release, "bin"), { recursive: true });
  mkdirSync(join(release, "lib", "jev-router", "quota"), { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const isRuntimeTs = (name: string) =>
    name.endsWith(".ts") && !name.endsWith(".test.ts") && name !== "test-fixtures.ts";

  copyFileSync("package.json", join(release, "package.json"));
  copyFileSync("bin/jev-route.mjs", join(release, "bin", "jev-route.mjs"));
  for (const name of readdirSync("lib/jev-router").filter(isRuntimeTs)) {
    copyFileSync(join("lib/jev-router", name), join(release, "lib", "jev-router", name));
  }
  for (const name of readdirSync("lib/jev-router/quota").filter(isRuntimeTs)) {
    copyFileSync(join("lib/jev-router/quota", name), join(release, "lib", "jev-router", "quota", name));
  }
  assert.equal(existsSync(join(release, "lib", "jev-router", "test-fixtures.ts")), false);

  const link = join(binDir, "jev-route");
  symlinkSync(join(release, "bin", "jev-route.mjs"), link);

  const env = { HOME: home, PATH: process.env.PATH };

  // Verify the ./advice package export from the repository checkout.
  const exported = spawnSync(
    process.execPath,
    ["-e", 'import("jev-omp/advice").then(m => console.log(typeof m.pickSeat, typeof m.pickTierSeat))'],
    { env, encoding: "utf8" },
  );
  assert.equal(exported.status, 0, exported.stderr);
  assert.equal(exported.stdout.trim(), "function function");

  // Verify running the staged release through a symlink with Node (via shebang).
  const help = spawnSync(link, ["--help"], { env, encoding: "utf8" });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /jev-route pick /);
  assert.match(help.stdout, /jev-route health /);
  assert.doesNotMatch(help.stdout, /jev-route (?:judge-receipt|failover-plan) /);

  for (const removed of ["judge-receipt", "failover-plan"]) {
    const unknown = spawnSync(link, [removed], { env, encoding: "utf8" });
    assert.notEqual(unknown.status, 0, removed);
    assert.match(unknown.stderr, /Unknown command/, removed);
  }

  const tier = spawnSync(link, ["tier", "--brief", "Sort these notes", "--json"], { env, encoding: "utf8" });
  assert.equal(tier.status, 0, tier.stderr);
  assert.deepEqual(JSON.parse(tier.stdout), { tier: "unknown", reason: "no_judgement", detail: "missing_api_key" });

  // Non-subscription agent runs without spawning external provider CLIs.
  const pick = spawnSync(
    link,
    ["pick", "--brief", "Fix layout", "--seats", JSON.stringify([{ agent: "custom", model: "model-a" }]), "--json"],
    { env, encoding: "utf8" },
  );
  assert.equal(pick.status, 0, pick.stderr);
  assert.deepEqual(JSON.parse(pick.stdout), { index: 0 });
  assert.equal(existsSync(join(home, ".omp")), false);
});

test("CLI pick and quota use only enabled Pi Command Code accounts, even with a warm per-judge cache", async (t) => {
  const home = fixtureDir(t);
  const env = { HOME: home, XDG_STATE_HOME: home, JEV_CONFIG_PATH: join(home, "jev.json") };
  const dir = join(home, ".config", "pi-commandcode");
  mkdirSync(dir, { recursive: true });
  const first = { id: 1, key: "fixture-first" };
  const second = { id: 2, key: "fixture-second" };
  const configure = (accounts: object[]) => writeFileSync(join(dir, "credentials.json"), JSON.stringify({ commandcode: { accounts } }));
  writeFileSync(env.JEV_CONFIG_PATH, JSON.stringify({ judges: [first, second].map(({ id, key }) => ({
    name: id === 1 ? "commandcode" : "commandcode-2", apiKey: key, model: "jev", url: "https://api.commandcode.ai/v1",
  })) }));
  const run = async (...args: string[]) => {
    const out: string[] = [];
    assert.equal(await runCli([...args, "--json"], { env, stdout: (s) => out.push(s), stderr: (s) => assert.fail(s) }), 0);
    return JSON.parse(out.join(""));
  };
  const pick = (seat = emberSeat) => run("pick", "--brief", "Task", "--seats", JSON.stringify([seat]));
  const spent = { index: null, reason: "quota_exhausted" };
  const monthly = (remaining: number) => ({ fetchedAt: Date.now(), windows: [{ id: "monthly", remaining }] });
  const cache = (a: number, b: number) => writeQuotaCache(home, { commandcode: monthly(a), "commandcode-2": monthly(b) });
  cache(0.001, 0.492);
  assert.deepEqual(await pick(), spent);
  configure([{ ...second, disabled_cause: " " }, first, second]);
  for (const seat of [emberSeat, flashSeat]) assert.deepEqual(await pick(seat), { index: 0 });
  const quota = await run("quota", "--providers", "commandcode");
  assert.equal(quota.commandcode.snapshot.windows[0].remaining, 0.492);
  assert.equal(quota.commandcode.snapshot.accounts.length, 2);
  configure([first, { ...second, disabled_cause: "paused" }]);
  assert.deepEqual(await pick(), spent);
  configure([first, second]);
  cache(0, 0);
  assert.deepEqual(await pick(), spent);
  cache(0, 0.05);
  assert.deepEqual(await pick(), spent);
  cache(0.8, 0);
  configure([{ ...first, disabled_cause: "paused" }, second]);
  assert.deepEqual(await pick(), spent);
  configure([]);
  assert.deepEqual(await pick(), spent);

  // A scheduler-only account must be refreshed even when the first judge is cached.
  cache(0, 0.8);
  configure([first, { ...second, disabled_cause: "paused" }, { id: 3, key: "fixture-third" }]);
  const calls: string[] = [];
  const fetchMock = mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    calls.push(new Headers(init?.headers).get("authorization") ?? "");
    return Response.json(url.endsWith("/credits") ? { credits: { monthlyCredits: 10 } } : { totalMonthlyCredits: 10 });
  });
  t.after(() => fetchMock.mock.restore());
  assert.deepEqual(await pick(), { index: 0 });
  assert.deepEqual(calls, Array(3).fill("Bearer fixture-third"));
  const refreshed = await run("quota", "--providers", "commandcode");
  assert.equal(refreshed.commandcode.snapshot.windows[0].remaining, 0.5);
  assert.ok(!JSON.stringify(refreshed).includes("fixture-"));
});

test("GLM-5.4 pickSeat preserves indices and skips disabled pools even when classification degrades", async () => {
  const coding = { agent: "pi", model: "zai-coding-cn/glm-5.4" };
  for (const model of ["opencode-go/glm-5.4", "commandcode/zai-org/GLM-5.4"]) {
    const read: string[] = [];
    const asked: string[] = [];
    const router = createJevRouter({
      ...baseOptions, fetchImpl: judge({}, asked),
      quotaAdapters: [meteredQuota({
        "opencode-go": snapshot(1), commandcode: snapshot(1), "zai-coding-cn": snapshot(1), anthropic: snapshot(1),
      }, read)],
    });
    const seats = [{ agent: "pi", model }, coding];
    assert.deepEqual(await pickSeat(router, seats, { brief: "Task", now }), { index: 1 });
    assert.deepEqual(read, ["zai-coding-cn"]);
    assert.deepEqual(asked, []);
    assert.deepEqual(await pickSeat(router, [...seats, opusSeat], { brief: "Task", now }), { index: 1 });
    assert.deepEqual(asked, ["kind"]);
  }
});

test("GLM-5.4 all-disabled picks never suggest a first-seat retry or refresh quota", async (t) => {
  const seats = [
    { agent: "pi", model: "opencode-go/glm-5.4" }, { agent: "pi", model: "commandcode/zai-org/GLM-5.4" },
    { agent: "pi", model: "glm-5.4", quotaPool: "commandcode-2" }, { agent: "pi", model: "glm-5.4", channel: "opencode-go" },
  ];
  const router = createJevRouter({ judges: [], quotaAdapters: [] });
  const refresh = mock.method(router.quotaStore, "refresh", async () => ({}));
  t.after(() => refresh.mock.restore());
  const none = { index: null, reason: "quota_exhausted" };
  assert.deepEqual(await pickSeat(router, seats, { brief: "Task" }), none);
  assert.deepEqual(await pickTierSeat(router, { complex: seats }, { brief: "Task", tier: "complex" }), { tier: "complex", ...none });
  assert.equal(refresh.mock.callCount(), 0);
  const out: string[] = [];
  const code = await runCli(["pick", "--brief", "Task", "--seats", JSON.stringify(seats), "--json"], {
    env: { HOME: fixtureDir(t) }, stdout: (text) => out.push(text), stderr: (text) => assert.fail(text),
  });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(out[0]), none);
});
