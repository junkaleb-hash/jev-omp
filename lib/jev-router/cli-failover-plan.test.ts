import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { runCli } from "./cli.ts";
import type { Env } from "./config.ts";
import { POLICY, endpoint, fixtureDir } from "./test-fixtures.ts";

const privateBody = "Private worker reply: reviewed the two migrations and found both are idempotent.";
const sol = "codex:gpt-6.2-sol";
const neon = "antigravity:gemini-4-neon";
const opus = "claude:claude-opus-5-6";
const sonnet = "claude:claude-sonnet-5-5";
const ember = "pi:commandcode/meta/muse-ember-1.1";
const flash = "pi:commandcode/deepseek/deepseek-v4.1-flash";
const local = "pi:server123/qwen4-35b-uncensored";
const second = "pi:colab-g4/qwen3.8-27b-uncensored";
const seat = (key: string) => ({ agent: key.slice(0, key.indexOf(":")), model: key.slice(key.indexOf(":") + 1) });
const verdictError = "verdict must be one of deliverable, policy_refusal, transport_or_empty, legitimate_blocker.";
const policyJson = JSON.stringify(POLICY);
const fromPolicy = { cloud: "tierPolicy", uncensored: "tierPolicy" };
const noHint = " (no seats: pass --seats or --tier-policy, or set up a worker profile)";

/** The worker-profile file as the skill writes it: a tiered first profile and a flat second one. */
const PROFILES = {
  profiles: [
    {
      name: "daily",
      tiers: {
        explore: [{ ...seat(ember), effort: "high" }, { ...seat(flash), effort: "high" }],
        complex: [{ ...seat(neon), effort: "xhigh" }, { ...seat(opus), effort: "high" }],
      },
    },
    { name: "light", workers: [seat(sonnet), seat(sol)] },
  ],
};

/** A HOME with only the files given, so no test reads the real worker profiles or Pi fallback settings. */
function home(t: TestContext, files: { profiles?: unknown; piFallback?: unknown } = {}): Env {
  const dir = fixtureDir(t);
  const write = (path: string, data: unknown) => {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), typeof data === "string" ? data : JSON.stringify(data));
  };
  if (files.profiles !== undefined) write(".config/orca-worker-profile/profiles.json", files.profiles);
  if (files.piFallback !== undefined) write(".config/jev/pi-fallback.json", files.piFallback);
  return { HOME: dir };
}

async function run(env: Env, args: readonly string[], stdin?: string) {
  const output: string[] = [];
  const errors: string[] = [];
  const status = await runCli(["failover-plan", ...args], {
    env,
    stdin: async () => stdin ?? assert.fail("failover-plan must read stdin only for --input -."),
    stdout: (message) => output.push(message),
    stderr: (message) => errors.push(message),
  });
  return { status, output, errors };
}

async function plan(env: Env, args: readonly string[], stdin?: string) {
  const { status, output, errors } = await run(env, [...args, "--json"], stdin);
  assert.deepEqual(errors, []);
  assert.equal(status, 0);
  assert.equal(output.length, 1);
  return JSON.parse(output[0]);
}

const refusal = (tried: string) => ["--verdict", "policy_refusal", "--tried", tried];

test("--tier-policy plans every hop from a comma list or JSON tried, inline or from a file", async (t) => {
  const env = home(t);
  const policyFile = join(env.HOME!, "policy.json");
  writeFileSync(policyFile, policyJson);
  for (const policy of [policyJson, policyFile]) {
    const withPolicy = (args: string[]) => plan(env, [...args, "--tier-policy", policy]);
    assert.deepEqual(await withPolicy(refusal(sol)), {
      action: "failover_cloud", hop: 1, route: { excludeSeat: [sol], excludeVendor: [], failover: true }, chain: [opus, neon],
      seatSource: fromPolicy,
    });
    assert.deepEqual((await withPolicy([...refusal(sol), "--pure-backend"])).chain, [neon, opus]);
    const hop2 = {
      action: "failover_cloud", hop: 2, route: { excludeSeat: [sol, neon], excludeVendor: ["openai", "google"], failover: true }, chain: [opus],
      seatSource: fromPolicy,
    };
    assert.deepEqual(await withPolicy(refusal(`${sol}, ${neon}`)), hop2);
    assert.deepEqual(await withPolicy(refusal(JSON.stringify([seat(sol), neon]))), hop2);
    const hop3 = await withPolicy(refusal(`${sol},${neon},${opus}`));
    assert.equal(hop3.action, "failover_uncensored");
    assert.equal(hop3.hop, 3);
    assert.equal(hop3.seat.key, local);
    assert.deepEqual(hop3.chain, [local, second]);
    assert.deepEqual((await withPolicy([...refusal(`${sol},${neon},${opus}`), "--unavailable", local])).chain, [second]);
  }
});

test("each verdict and stop reason maps to one text line", async (t) => {
  const env = home(t);
  const policy = ["--tier-policy", policyJson];
  const cases: [string[], string][] = [
    [["--verdict", "deliverable", "--tried", sol], "accept"],
    [["--verdict", "legitimate_blocker", "--tried", sol], "pass_through"],
    [[...refusal(sol), "--pure-backend", ...policy], `failover_cloud hop 1: ${neon} (chain: ${neon}, ${opus})`],
    [[...refusal(`${sol},${neon},${opus}`), ...policy], `failover_uncensored hop 3: ${local} (chain: ${local}, ${second})`],
    [[...refusal(`${sol},${neon},${opus}`), "--unavailable", `${local},${second}`, ...policy], "stop hop 3: no_uncensored_seat"],
    [[...refusal(`${sol},${neon},${opus},${local}`), ...policy], "stop hop 4: refusal_exhausted"],
    [["--verdict", "transport_or_empty", "--tried", `${sol},${neon},${opus}`], "stop hop 3: transport_exhausted"],
    [[...refusal(opus), "--seats", JSON.stringify([seat(opus)])], "stop hop 1: no_cloud_seat"],
    [refusal(opus), `stop hop 1: no_cloud_seat${noHint}`],
  ];
  for (const [args, line] of cases) {
    assert.deepEqual(await run(env, args), { status: 0, output: [line], errors: [] });
  }
});

test("--input reads a file or stdin, and flags override its fields one by one", async (t) => {
  const env = home(t);
  const path = join(env.HOME!, "failover.json");
  writeFileSync(path, JSON.stringify({ verdict: "policy_refusal", tried: [sol], pureBackend: true, unavailable: [neon], tierPolicy: POLICY }));
  assert.deepEqual(await plan(env, ["--input", path]), {
    action: "failover_cloud", hop: 1, route: { excludeSeat: [sol, neon], excludeVendor: [], failover: true }, chain: [opus],
    seatSource: fromPolicy,
  });
  const stdin = JSON.stringify({ verdict: "transport_or_empty", tried: [sol, neon, opus] });
  assert.deepEqual(await plan(env, ["--input", "-"], stdin), {
    action: "stop", hop: 3, reason: "transport_exhausted", seatSource: { cloud: "none", uncensored: "default" },
  });

  // The input keeps its seats; the flags replace verdict, tried, unavailable, and pureBackend.
  writeFileSync(path, JSON.stringify({
    verdict: "deliverable", tried: [neon], unavailable: [opus], pureBackend: false, seats: [seat(opus), seat(neon), seat(sonnet)],
  }));
  assert.deepEqual(await plan(env, ["--input", path, ...refusal(sol), "--unavailable", neon, "--pure-backend"]), {
    action: "failover_cloud", hop: 1, route: { excludeSeat: [sol, neon], excludeVendor: [], failover: true }, chain: [opus, sonnet],
    seatSource: { cloud: "seats", uncensored: "default" },
  });
});

test("custom seats and uncensored seats set the chain order, and hop 2 demotes tried vendors", async (t) => {
  const env = home(t);
  const seatsFile = join(env.HOME!, "seats.json");
  writeFileSync(seatsFile, JSON.stringify([seat(opus), seat(sonnet), seat(neon)]));
  const uncensored = JSON.stringify([seat("pi:local/b"), seat("pi:local/a")]);
  const custom = ["--seats", seatsFile, "--uncensored", uncensored];
  assert.deepEqual(await plan(env, [...refusal("x:y"), ...custom]), {
    action: "failover_cloud", hop: 1, route: { excludeSeat: ["x:y"], excludeVendor: [], failover: true }, chain: [opus, sonnet, neon],
    seatSource: { cloud: "seats", uncensored: "uncensored" },
  });
  assert.deepEqual(await plan(env, [...refusal(`${opus},x:y`), ...custom]), {
    action: "failover_cloud", hop: 2, route: { excludeSeat: [opus, "x:y"], excludeVendor: ["anthropic", "x"], failover: true },
    chain: [neon, sonnet], seatSource: { cloud: "seats", uncensored: "uncensored" },
  });
  assert.deepEqual((await plan(env, [...refusal(`${opus},${neon},${sonnet}`), ...custom])).chain, ["pi:local/b", "pi:local/a"]);
  // Without --uncensored the third hop uses the default local seats, and --uncensored alone replaces them.
  assert.deepEqual((await plan(env, [...refusal(`${opus},${neon},${sonnet}`), "--seats", seatsFile])).chain, [local, second]);
  assert.deepEqual((await plan(env, [...refusal(`${sol},${neon},${opus}`), "--uncensored", uncensored])).chain, ["pi:local/b", "pi:local/a"]);
  // --uncensored also replaces a tier policy's own uncensored seats.
  const both = await plan(env, [...refusal(`${sol},${neon},${opus}`), "--tier-policy", policyJson, "--uncensored", uncensored]);
  assert.deepEqual([both.chain, both.seatSource], [["pi:local/b", "pi:local/a"], { cloud: "tierPolicy", uncensored: "uncensored" }]);
});

test("without seats, the first worker profile gives the cloud hops and pi-fallback.json the local chain", async (t) => {
  const piFallback = { localChain: [" ollama/a ", "ollama/b", ""], fallbackChains: {} };
  const env = home(t, { profiles: PROFILES, piFallback });
  const daily = (list: string) => ({ cloud: "profile", profile: { profile: "daily", list }, uncensored: "pi-fallback" });

  // A complex seat, or a seat in no tier, stays in the complex tier; the stale built-in pool never appears.
  for (const tried of [neon, sol]) {
    const hop = await plan(env, refusal(tried));
    assert.deepEqual([hop.action, hop.chain, hop.seatSource], ["failover_cloud", [neon, opus].filter((key) => key !== tried), daily("complex")]);
  }
  // A retry stays in the tier of the seat that failed.
  assert.deepEqual(await plan(env, refusal(ember)), {
    action: "failover_cloud", hop: 1, route: { excludeSeat: [ember], excludeVendor: [], failover: true }, chain: [flash],
    seatSource: daily("explore"),
  });
  assert.deepEqual((await plan(env, refusal(`${ember},${flash}`))).reason, "no_cloud_seat");
  const third = await plan(env, refusal(`${ember},${flash},${opus}`));
  assert.deepEqual([third.action, third.seat.key, third.chain], ["failover_uncensored", "pi:ollama/a", ["pi:ollama/a", "pi:ollama/b"]]);

  // judge-receipt envelopes use the same defaults.
  const output: string[] = [];
  assert.equal(await runCli(["judge-receipt"], {
    env, stdin: async () => JSON.stringify({ receipt: { body: privateBody, error: "HTTP 429 Too Many Requests" }, tried: [seat(ember)] }),
    stdout: (message) => output.push(message), stderr: (message) => assert.fail(message),
  }), 0);
  const { judgement, nextHop } = JSON.parse(output[0]);
  assert.equal(judgement.verdict, "transport_or_empty");
  assert.deepEqual([nextHop.chain, nextHop.seatSource], [[flash], daily("explore")]);

  // Explicit seats and tier policies still win over the profile.
  assert.deepEqual((await plan(env, [...refusal(ember), "--seats", JSON.stringify([seat(sol)])])).chain, [sol]);
  assert.deepEqual((await plan(env, [...refusal(ember), "--tier-policy", policyJson])).seatSource, fromPolicy);

  // JEV_PROFILES_PATH points at another file; a flat first profile gives its workers list.
  const flatPath = join(env.HOME!, "flat.json");
  writeFileSync(flatPath, JSON.stringify({ profiles: PROFILES.profiles.slice(1) }));
  const flat = await plan({ ...env, JEV_PROFILES_PATH: flatPath }, refusal(sonnet));
  assert.deepEqual([flat.chain, flat.seatSource.profile], [[sol], { profile: "light", list: "workers" }]);
});

test("a missing or unusable profile file means no cloud seats, never a built-in pool", async (t) => {
  const unusable = [
    undefined,
    "{not json",
    { profiles: [] },
    { profiles: [{ name: "broken", tiers: { explore: [seat(ember)], complex: [] } }, PROFILES.profiles[1]] },
    { profiles: [{ name: "broken", workers: [{ agent: "claude" }] }] },
    { profiles: [{ name: "broken", workers: [{ ...seat(opus), effort: 5 }] }] },
  ];
  for (const profiles of unusable) {
    const env = home(t, { profiles });
    assert.deepEqual(await plan(env, refusal(sol)), {
      action: "stop", hop: 1, reason: "no_cloud_seat", seatSource: { cloud: "none", uncensored: "default" },
    });
    assert.deepEqual((await plan(env, refusal(`${sol},${neon},${opus}`))).chain, [local, second]);
  }
  // A pi-fallback.json without a usable localChain keeps the default local seats.
  for (const piFallback of [{ localChain: [] }, { localChain: "ollama/a" }, "{not json"]) {
    const hop = await plan(home(t, { piFallback }), refusal(`${sol},${neon},${opus}`));
    assert.deepEqual([hop.chain, hop.seatSource.uncensored], [[local, second], "default"]);
  }
});

test("invalid input exits 1 with one short stderr line that never echoes the input", async (t) => {
  const env = home(t);
  const invalidPolicy = {
    mainTier: {
      primary: [{ agent: "pi", model: "test-a", key: endpoint.apiKey }, { agent: "pi", model: "test-b", key: endpoint.apiKey }],
    },
  };
  const cases: [string[], string | undefined, string][] = [
    [["--tried", sol], undefined, verdictError],
    [["--verdict", privateBody, "--tried", sol], undefined, verdictError],
    [["--verdict", "policy_refusal", "--tried", " , "], undefined, "tried must be a non-empty array of seats or seat keys."],
    [refusal("[]"), undefined, "tried must be a non-empty array of seats or seat keys."],
    [refusal(`[${privateBody}`), undefined, "--tried must be a JSON array or a comma list."],
    [[...refusal(sol), "--seats", join("missing", "seats.json")], undefined, "--seats must be a JSON array or a readable JSON file."],
    [[...refusal(sol), "--tier-policy", join("missing", "policy.json")], undefined, "--tier-policy must be a JSON object or a readable JSON file."],
    [[...refusal(sol), "--tier-policy", `{${privateBody}`], undefined, "--tier-policy must be a JSON object or a readable JSON file."],
    [[...refusal(sol), "--tier-policy", JSON.stringify(invalidPolicy)], undefined, "tierPolicy is invalid."],
    [[...refusal(sol), "--tier-policy", policyJson, "--seats", JSON.stringify([seat(opus)])], undefined, "Pass either seats or tierPolicy."],
    [[...refusal(sol), "--uncensored", '[{"agent":"pi"}]'], undefined, "Each seat needs an agent and a model."],
    [["--input", "-"], `{${privateBody}`, "Failover input must be valid JSON."],
    [["--input", "-"], JSON.stringify([privateBody]), "Failover input must be a JSON object."],
    [["--input", "-"], JSON.stringify({ verdict: "policy_refusal", tried: [sol], seats: [], tierPolicy: POLICY }),
      "Pass either seats or tierPolicy."],
    [["--input", "-"], JSON.stringify({ verdict: "policy_refusal", tried: [sol], tierPolicy: invalidPolicy }), "tierPolicy is invalid."],
    [["--input", join("missing", "failover.json")], undefined, "Could not read failover input."],
    [["--verdict"], undefined, "Missing value for --verdict."],
    [["--config", "jev.json"], undefined, "Unknown option. Run jev-route --help."],
  ];
  for (const [args, stdin, error] of cases) {
    const result = await run(env, args, stdin);
    assert.deepEqual(result, { status: 1, output: [], errors: [error] });
    assert.ok(!error.includes(privateBody) && !error.includes(endpoint.apiKey));
  }
});

test("standalone CLI reads --input - from process stdin and lets flags override it", (t) => {
  const env = home(t, { profiles: PROFILES });
  const spawn = (args: string[], input: unknown) => spawnSync(process.execPath, ["bin/jev-route.mjs", "failover-plan", ...args], {
    input: JSON.stringify(input), encoding: "utf8", env: { PATH: process.env.PATH, ...env },
  });
  const policy = spawn(["--input", "-", "--pure-backend"], { verdict: "policy_refusal", tried: [sol], pureBackend: false, tierPolicy: POLICY });
  assert.equal(policy.status, 0, policy.stderr);
  assert.equal(policy.stderr, "");
  assert.equal(policy.stdout, `failover_cloud hop 1: ${neon} (chain: ${neon}, ${opus})\n`);
  const profile = spawn(["--input", "-", "--json"], { verdict: "transport_or_empty", tried: [neon] });
  assert.equal(profile.status, 0, profile.stderr);
  assert.deepEqual(JSON.parse(profile.stdout).chain, [opus]);
});

test("judge-receipt envelopes accept the same seats and uncensored fields", async (t) => {
  const output: string[] = [];
  const status = await runCli(["judge-receipt"], {
    env: home(t, { profiles: PROFILES }),
    stdin: async () => JSON.stringify({
      receipt: { body: privateBody, error: "ECONNRESET" }, tried: [neon], seats: [seat(neon), seat(sol)], uncensored: [seat("pi:local/a")],
    }),
    stdout: (message) => output.push(message),
    stderr: (message) => assert.fail(message),
  });
  assert.equal(status, 0);
  const { judgement, nextHop } = JSON.parse(output[0]);
  assert.equal(judgement.verdict, "transport_or_empty");
  assert.deepEqual(nextHop, {
    action: "failover_cloud", hop: 1, route: { excludeSeat: [neon], excludeVendor: [], failover: true }, chain: [sol],
    seatSource: { cloud: "seats", uncensored: "uncensored" },
  });
  assert.ok(!output[0].includes(privateBody));
});

test("GLM-5.4 CLI failover preserves channel and quota pool restrictions from worker profiles", async (t) => {
  const coding = "pi:zai-coding-cn/glm-5.4";
  const workers = [
    { agent: "pi", model: "glm-5.4", quotaPool: "commandcode-2" },
    { agent: "pi", model: "glm-5.4-flash", channel: "opencode-go" },
    seat(coding),
  ];
  const env = home(t, { profiles: { profiles: [{ workers }] } });
  assert.deepEqual((await plan(env, refusal(sol))).chain, [coding]);
});
