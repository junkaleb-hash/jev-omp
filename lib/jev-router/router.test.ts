import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { FileLedger, createJevRouter, createRateLimitHeaderAdapter, createStaticQuotaAdapter, routeTask } from "./index.ts";
import type { RouteDecision, RouteRequest } from "./index.ts";
import { runCli } from "./cli.ts";
import { choice, endpoint, fixtureDir, mockFetch, seats } from "./test-fixtures.ts";

const request = { brief: "Fix a bug", seats, liveQuota: false } satisfies RouteRequest;
const options = { env: { HOME: process.cwd(), XDG_CONFIG_HOME: join(process.cwd(), ".jev-fixture-absent") }, judges: [endpoint], maxRetries: 0 };
const responder = (answers: Record<string, unknown>) => mockFetch(() => Response.json({ answers }));
const flat = choice("debug", { debug: 0.22, backend: 0.19, frontend: 0.17, review: 0.16, research: 0.14, writing: 0.12 });

function expectState(decision: RouteDecision, source: RouteDecision["source"], codes: string[] = []) {
  assert.equal(decision.source, source);
  assert.equal(decision.degraded, codes.length > 0);
  assert.deepEqual(decision.degradedReasons.map(({ code }) => code), codes);
}

test("routeTask returns clean and mixed picks with an effort chosen within the seat", async () => {
  for (const answer of [choice("debug"), choice("debug", { debug: 0.65, backend: 0.34 })]) {
    const decision = await routeTask(request, { ...options, fetchImpl: responder({ kind: answer, difficulty: choice("hard") }) });
    expectState(decision, "jev");
    assert.deepEqual(decision.kindDistribution, answer.probabilities);
    assert.equal(decision.effort, "max");
    assert.equal(decision.kind, "debug");
    assert.equal(decision.classification.kind?.status, answer.confidence < 0.7 ? "mixed" : "clear");
  }
});

test("low-signal or malformed primary cannot be masked by a clear difficulty answer", async () => {
  for (const [kind, code] of [[flat, "low_signal"], [undefined, "malformed_answer"]] as const) {
    const decision = await routeTask(request, { ...options, fetchImpl: responder({ kind, difficulty: choice("hard") }) });
    expectState(decision, "fallback", [code]);
    assert.equal(decision.kind, null);
    assert.equal(decision.kindDistribution, null);
    assert.equal(decision.classification.difficulty?.status, "clear");
    assert.equal(decision.effort, "max");
  }
});

test("healthy primary and missing difficulty are explicitly jev-degraded", async () => {
  const decision = await routeTask(request, { ...options, fetchImpl: responder({ kind: choice("backend") }) });
  expectState(decision, "jev-degraded", ["malformed_answer"]);
  assert.equal(decision.kind, "backend");
  assert.equal(decision.effort, "high");
  assert.equal(decision.degradedReasons[0]?.question, "difficulty");
});

test("difficulty-only failure when kind was not asked reports fallback rather than jev-degraded", async () => {
  const decision = await routeTask(
    { ...request, excludeSeat: "sol" },
    { ...options, fetchImpl: mockFetch(() => new Response("down", { status: 503 })) },
  );
  expectState(decision, "fallback", ["http_error"]);
  assert.equal(decision.seat.key, "neon");
  assert.equal(decision.rule, "exclude-seat");
  assert.equal(decision.degradedReasons[0]?.question, "difficulty");
});

test("successful kind and a timed-out difficulty keep the kind in a degraded decision", async () => {
  const router = createJevRouter({ ...options, judgeClient: { async decide() {
    return {
      answers: { kind: choice("backend") }, attempts: [], ms: 500,
      questionErrors: { difficulty: { code: "timeout", message: "Judge request timed out." } },
    };
  } } });
  const decision = await router.route(request);
  expectState(decision, "jev-degraded", ["timeout"]);
  assert.equal(decision.kind, "backend");
});

for (const [code, fetchImpl] of [
  ["network_error", mockFetch(() => { throw new Error(endpoint.apiKey); })],
  ["timeout", mockFetch(() => new Promise(() => {}))],
  ["http_error", mockFetch(() => new Response(endpoint.apiKey, { status: 500 }))],
] as const) {
  test(`judge ${code} returns explicit fallback reasons for all asked questions`, async () => {
    const decision = await routeTask({ ...request, timeoutMs: 500 }, { ...options, fetchImpl });
    expectState(decision, "fallback", [code, code]);
    assert.equal(decision.classification.attempts[0].errorCode, code);
    assert.doesNotMatch(JSON.stringify(decision), /fixture-judge-secret/);
  });
}

test("missing credentials and explicit empty config have distinct fallback codes", async () => {
  const oneQuestion = { ...request, seats: seats.map((seat) => ({ ...seat, efforts: ["high"] })) };
  expectState(await routeTask(oneQuestion, { ...options, judges: [{ ...endpoint, apiKey: "" }] }), "fallback", ["missing_api_key"]);
  expectState(await routeTask(oneQuestion, { ...options, judges: [] }), "fallback", ["no_judge_configured"]);
});

test("filtering excludes held, vendor or seat choices before deciding what to ask", async () => {
  const captured: string[][] = [];
  const router = createJevRouter({ ...options, fetchImpl: mockFetch((_url, init) => {
    captured.push(Object.keys(JSON.parse(String(init?.body)).questions));
    return Response.json({ answers: { difficulty: choice("hard") } });
  }) });
  const known = Date.now();
  const excluded = [
    { excludeSeat: "sol" },
    { excludeVendor: "openai", crossVendorJudge: true },
    { quotaSnapshots: { "openai-codex": { fetchedAt: known, windows: [{ id: "week", remaining: 0 }] } } },
  ];
  for (const filter of excluded) {
    const decision = await router.route({ ...request, ...filter, now: known });
    assert.equal(decision.seat.key, "neon");
    assert.equal(decision.classification.kind?.status, "skipped");
    expectState(decision, "jev");
  }
  assert.deepEqual(captured, [["difficulty"], ["difficulty"], ["difficulty"]]);
});

test("off, single and shadow modes give distinct public results", async () => {
  let calls = 0;
  const router = createJevRouter({ ...options, fetchImpl: mockFetch(() => {
    calls++;
    return Response.json({ answers: { kind: choice("frontend"), difficulty: choice("hard") } });
  }) });
  const off = await router.route({ ...request, jevMode: "off" });
  expectState(off, "static");
  assert.equal(off.seat.key, "sol");
  const single = await router.route({ ...request, seats: [{ agent: "codex", model: "gpt-6.2-sol", efforts: ["low"] }] });
  expectState(single, "single");
  assert.equal(single.effort, "low");
  assert.equal(calls, 0);
  const shadow = await router.route({ ...request, jevMode: "shadow" });
  expectState(shadow, "shadow");
  assert.equal(shadow.seat.key, "sol");
  assert.equal(shadow.shadowChoice?.source, "jev");
  assert.equal(shadow.shadowChoice?.seat.key, "neon");
  assert.equal(calls, 1);
});

test("review queries quota before excluding authors when the only non-author is held", async () => {
  const now = Date.now();
  const router = createJevRouter({
    ...options,
    quotaAdapters: [createStaticQuotaAdapter({
      "antigravity-cli": { fetchedAt: now, windows: [{ id: "week", remaining: 0 }] },
    })],
  });
  const decision = await router.route({
    brief: "Review the patch", seats: seats.map((seat) => ({ ...seat, efforts: ["high"] })),
    role: "review", waveAuthors: ["sol"], now,
  });
  expectState(decision, "single");
  assert.equal(decision.seat.key, "sol");
  assert.equal(decision.candidates.find(({ seat }) => seat.key === "neon")?.quota.tier, "held");
});

test("an avoided family is refreshed and picked when the only other seat is held", async () => {
  const now = Date.now();
  const router = createJevRouter({
    ...options, fetchImpl: responder({}),
    quotaAdapters: [createStaticQuotaAdapter({
      "openai-codex": { fetchedAt: now, windows: [{ id: "week", remaining: 0.9 }] },
      "antigravity-cli": { fetchedAt: now, windows: [{ id: "week", remaining: 0 }] },
    })],
  });
  const decision = await router.route({
    brief: "Summarize the docs", seats: seats.map((seat) => ({ ...seat, efforts: ["high"] })), avoidModelFamily: "gpt", now,
  });
  expectState(decision, "single");
  assert.equal(decision.seat.key, "sol");
  assert.equal(decision.quota.byPool["openai-codex"]?.windows[0].remaining, 0.9);
});

test("routed calls rotate across families only when asked", async () => {
  const router = createJevRouter({ ...options, fetchImpl: responder({ kind: choice("research") }) });
  const light = ["opencode-go/deepseek-v4.1-flash", "commandcode/deepseek-v4.1-flash", "meta/muse-ember-1.1"].map((model) => (
    { key: model, agent: "pi", model, efforts: ["high"], billingModel: "subscription" as const }));
  const turns = async (diversifyFamily?: boolean) => {
    const picked: string[] = [];
    for (let turn = 0; turn < 2; turn++) {
      picked.push((await router.route({ ...request, seats: light, ledgerKey: `turns-${diversifyFamily}`, diversifyFamily })).seat.vendor);
    }
    return picked;
  };
  assert.deepEqual(await turns(), ["deepseek", "deepseek"]);
  assert.deepEqual(await turns(true), ["deepseek", "meta"]);
});

test("shadow surfaces degradation on the live choice while keeping the static selection", async () => {
  const decision = await routeTask({ ...request, jevMode: "shadow" }, { ...options, fetchImpl: responder({ kind: flat }) });
  expectState(decision, "shadow");
  assert.equal(decision.shadowChoice?.source, "fallback");
  assert.equal(decision.shadowChoice?.degraded, true);
});

test("router refresh and client header hook use the attached quota store", async () => {
  const headerQuotaAdapter = createRateLimitHeaderAdapter();
  const router = createJevRouter({
    ...options, quotaAdapters: [], headerQuotaAdapter,
    fetchImpl: mockFetch(() => Response.json({ answers: { kind: choice("backend"), difficulty: choice("hard") } },
      { headers: { "x-ratelimit-limit": "100", "x-ratelimit-remaining": "20" } })),
  });
  assert.equal(router.health().status, "ready");
  await router.route(request);
  assert.equal((await router.refreshQuota(["judge"])).judge.windows[0].remaining, 0.2);
  assert.equal(router.getQuota(["judge"]).judge.windows[0].remaining, 0.2);
});

test("CLI no-log executes a quota pick without creating or changing the ledger", async (t) => {
  const home = fixtureDir(t);
  const env = { HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state") };
  const path = join(home, "state", "jev", "turns.json");
  const args = ["route", "--brief", "task", "--seats", JSON.stringify([
    { agent: "codex", model: "one" }, { agent: "claude", model: "two" },
  ]), "--no-live-quota", "--json"];
  const out: string[] = [];
  const io = { env, stdout: (text: string) => out.push(text), stderr: (text: string) => assert.fail(text) };
  assert.equal(await runCli([...args, "--no-log"], io), 0);
  assert.equal(JSON.parse(out[0]).rule, "quota");
  assert.equal(existsSync(path), false);
  assert.equal(await runCli(args, io), 0);
  const before = readFileSync(path, "utf8");
  assert.equal(await runCli([...args, "--no-log"], io), 0);
  assert.equal(readFileSync(path, "utf8"), before);
  assert.equal(new FileLedger(path).pick("other", ["a", "b"], [1, 1], { persist: false }), "a");
});

test("an empty HOME can import the package and run the CLI without OMP", (t) => {
  const home = fixtureDir(t);
  const env = { HOME: home, PATH: process.env.PATH };
  const runtime = process.execPath;
  const imported = spawnSync(runtime, ["-e", 'import("jev-omp").then(async m=>{const d=await m.routeTask({brief:"smoke",seats:[{agent:"codex",model:"gpt-6.2-sol"}]}); console.log(d.source)})'], { env, encoding: "utf8" });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout.trim(), "single");
  const direct = spawnSync(runtime, ["-e", 'import("./lib/jev-router/index.ts").then(m=>console.log(typeof m.createJevRouter))'], { env, encoding: "utf8" });
  assert.equal(direct.status, 0, direct.stderr);
  assert.equal(direct.stdout.trim(), "function");
  const health = spawnSync(runtime, ["bin/jev-route.mjs", "health", "--json"], { env, encoding: "utf8" });
  assert.equal(health.status, 0, health.stderr);
  assert.equal(JSON.parse(health.stdout).status, "degraded");
  assert.equal(existsSync(join(home, ".omp")), false);
});

test("CLI --exclude-vendor works standalone and invalid --effort returns a clear input error", async () => {
  const out: string[] = [];
  const errors: string[] = [];
  const io = {
    env: { HOME: process.cwd(), XDG_CONFIG_HOME: join(process.cwd(), ".jev-fixture-absent") },
    stdout: (text: string) => out.push(text),
    stderr: (text: string) => errors.push(text),
  };
  const code = await runCli([
    "route", "--brief", "task", "--seats", JSON.stringify(seats),
    "--exclude-vendor", "openai", "--jev", "off", "--no-live-quota", "--no-log", "--json",
  ], io);
  assert.equal(code, 0, errors.join("\n"));
  assert.equal(JSON.parse(out[0]).seat.key, "neon");
  const badEffort = await runCli([
    "route", "--brief", "task", "--seats", JSON.stringify(seats),
    "--effort", "ultra", "--jev", "off", "--no-live-quota", "--no-log",
  ], io);
  assert.equal(badEffort, 1);
  assert.match(errors[0] ?? "", /Requested effort is not allowed/);
});
