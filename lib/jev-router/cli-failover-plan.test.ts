import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runCli } from "./cli.ts";
import { endpoint, fixtureDir } from "./test-fixtures.ts";
import { DEFAULT_TIER_POLICY } from "./tier-policy.ts";

const privateBody = "Private worker reply: reviewed the two migrations and found both are idempotent.";
const sol = "codex:gpt-6.2-sol";
const neon = "antigravity:gemini-4-neon";
const opus = "claude:claude-opus-5-5";
const sonnet = "claude:claude-sonnet-5-5";
const local = "pi:server123/qwen4-35b-uncensored";
const second = "pi:colab-g4/qwen3.8-27b-uncensored";
const seat = (key: string) => ({ agent: key.slice(0, key.indexOf(":")), model: key.slice(key.indexOf(":") + 1) });
const verdictError = "verdict must be one of deliverable, policy_refusal, transport_or_empty, legitimate_blocker.";

async function run(args: readonly string[], stdin?: string) {
  const output: string[] = [];
  const errors: string[] = [];
  const status = await runCli(["failover-plan", ...args], {
    stdin: async () => stdin ?? assert.fail("failover-plan must read stdin only for --input -."),
    stdout: (message) => output.push(message),
    stderr: (message) => errors.push(message),
  });
  return { status, output, errors };
}

async function plan(args: readonly string[], stdin?: string) {
  const { status, output, errors } = await run([...args, "--json"], stdin);
  assert.deepEqual(errors, []);
  assert.equal(status, 0);
  assert.equal(output.length, 1);
  return JSON.parse(output[0]);
}

const refusal = (tried: string) => ["--verdict", "policy_refusal", "--tried", tried];

test("flags alone plan every hop of the default policy from a comma list or JSON tried", async () => {
  assert.deepEqual(await plan(refusal(sol)), {
    action: "failover_cloud", hop: 1, route: { excludeSeat: [sol], excludeVendor: [], failover: true }, chain: [opus, neon],
  });
  assert.deepEqual(await plan([...refusal(sol), "--pure-backend"]), {
    action: "failover_cloud", hop: 1, route: { excludeSeat: [sol], excludeVendor: [], failover: true }, chain: [neon, opus],
  });
  const hop2 = {
    action: "failover_cloud", hop: 2, route: { excludeSeat: [sol, neon], excludeVendor: ["openai", "google"], failover: true }, chain: [opus],
  };
  assert.deepEqual(await plan(refusal(`${sol}, ${neon}`)), hop2);
  assert.deepEqual(await plan(refusal(JSON.stringify([seat(sol), neon]))), hop2);
  const hop3 = await plan(refusal(`${sol},${neon},${opus}`));
  assert.equal(hop3.action, "failover_uncensored");
  assert.equal(hop3.hop, 3);
  assert.equal(hop3.seat.key, local);
  assert.deepEqual(hop3.chain, [local, second]);
  assert.deepEqual((await plan([...refusal(`${sol},${neon},${opus}`), "--unavailable", local])).chain, [second]);
});

test("each verdict and stop reason maps to one text line", async () => {
  const cases: [string[], string][] = [
    [["--verdict", "deliverable", "--tried", sol], "accept"],
    [["--verdict", "legitimate_blocker", "--tried", sol], "pass_through"],
    [[...refusal(sol), "--pure-backend"], `failover_cloud hop 1: ${neon} (chain: ${neon}, ${opus})`],
    [refusal(`${sol},${neon},${opus}`), `failover_uncensored hop 3: ${local} (chain: ${local}, ${second})`],
    [[...refusal(`${sol},${neon},${opus}`), "--unavailable", `${local},${second}`], "stop hop 3: no_uncensored_seat"],
    [refusal(`${sol},${neon},${opus},${local}`), "stop hop 4: refusal_exhausted"],
    [["--verdict", "transport_or_empty", "--tried", `${sol},${neon},${opus}`], "stop hop 3: transport_exhausted"],
    [[...refusal(opus), "--seats", JSON.stringify([seat(opus)])], "stop hop 1: no_cloud_seat"],
  ];
  for (const [args, line] of cases) {
    assert.deepEqual(await run(args), { status: 0, output: [line], errors: [] });
  }
});

test("--input reads a file or stdin, and flags override its fields one by one", async (t) => {
  const dir = fixtureDir(t);
  const path = join(dir, "failover.json");
  writeFileSync(path, JSON.stringify({ verdict: "policy_refusal", tried: [sol], pureBackend: true, unavailable: [neon] }));
  assert.deepEqual(await plan(["--input", path]), {
    action: "failover_cloud", hop: 1, route: { excludeSeat: [sol, neon], excludeVendor: [], failover: true }, chain: [opus],
  });
  const stdin = JSON.stringify({ verdict: "transport_or_empty", tried: [sol, neon, opus] });
  assert.deepEqual(await plan(["--input", "-"], stdin), { action: "stop", hop: 3, reason: "transport_exhausted" });

  // The input keeps its seats; the flags replace verdict, tried, unavailable, and pureBackend.
  writeFileSync(path, JSON.stringify({
    verdict: "deliverable", tried: [neon], unavailable: [opus], pureBackend: false, seats: [seat(opus), seat(neon), seat(sonnet)],
  }));
  assert.deepEqual(await plan(["--input", path, ...refusal(sol), "--unavailable", neon, "--pure-backend"]), {
    action: "failover_cloud", hop: 1, route: { excludeSeat: [sol, neon], excludeVendor: [], failover: true }, chain: [opus, sonnet],
  });
});

test("custom seats and uncensored seats set the chain order, and hop 2 demotes tried vendors", async (t) => {
  const dir = fixtureDir(t);
  const seatsFile = join(dir, "seats.json");
  writeFileSync(seatsFile, JSON.stringify([seat(opus), seat(sonnet), seat(neon)]));
  const uncensored = JSON.stringify([seat("pi:local/b"), seat("pi:local/a")]);
  const custom = ["--seats", seatsFile, "--uncensored", uncensored];
  assert.deepEqual(await plan([...refusal("x:y"), ...custom]), {
    action: "failover_cloud", hop: 1, route: { excludeSeat: ["x:y"], excludeVendor: [], failover: true }, chain: [opus, sonnet, neon],
  });
  assert.deepEqual(await plan([...refusal(`${opus},x:y`), ...custom]), {
    action: "failover_cloud", hop: 2, route: { excludeSeat: [opus, "x:y"], excludeVendor: ["anthropic", "x"], failover: true },
    chain: [neon, sonnet],
  });
  assert.deepEqual((await plan([...refusal(`${opus},${neon},${sonnet}`), ...custom])).chain, ["pi:local/b", "pi:local/a"]);
  // Without --uncensored the third hop keeps the default policy's uncensored seats, and --uncensored alone replaces them.
  assert.deepEqual((await plan([...refusal(`${opus},${neon},${sonnet}`), "--seats", seatsFile])).chain, [local, second]);
  assert.deepEqual((await plan([...refusal(`${sol},${neon},${opus}`), "--uncensored", uncensored])).chain, ["pi:local/b", "pi:local/a"]);
});

test("invalid input exits 1 with one short stderr line that never echoes the input", async () => {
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
    [[...refusal(sol), "--uncensored", '[{"agent":"pi"}]'], undefined, "Each seat needs an agent and a model."],
    [["--input", "-"], `{${privateBody}`, "Failover input must be valid JSON."],
    [["--input", "-"], JSON.stringify([privateBody]), "Failover input must be a JSON object."],
    [["--input", "-"], JSON.stringify({ verdict: "policy_refusal", tried: [sol], seats: [], tierPolicy: DEFAULT_TIER_POLICY }),
      "Pass either seats or tierPolicy."],
    [["--input", "-"], JSON.stringify({ verdict: "policy_refusal", tried: [sol], tierPolicy: invalidPolicy }), "tierPolicy is invalid."],
    [["--input", join("missing", "failover.json")], undefined, "Could not read failover input."],
    [["--verdict"], undefined, "Missing value for --verdict."],
    [["--config", "jev.json"], undefined, "Unknown option. Run jev-route --help."],
  ];
  for (const [args, stdin, error] of cases) {
    const result = await run(args, stdin);
    assert.deepEqual(result, { status: 1, output: [], errors: [error] });
    assert.ok(!error.includes(privateBody) && !error.includes(endpoint.apiKey));
  }
});

test("standalone CLI reads --input - from process stdin and lets flags override it", () => {
  const result = spawnSync(process.execPath, ["bin/jev-route.mjs", "failover-plan", "--input", "-", "--pure-backend"], {
    input: JSON.stringify({ verdict: "policy_refusal", tried: [sol], pureBackend: false }), encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout, `failover_cloud hop 1: ${neon} (chain: ${neon}, ${opus})\n`);
});

test("judge-receipt envelopes accept the same seats and uncensored fields", async () => {
  const output: string[] = [];
  const status = await runCli(["judge-receipt"], {
    stdin: async () => JSON.stringify({
      receipt: { body: privateBody, error: "ECONNRESET" }, tried: [neon], seats: [seat(neon), seat(opus)], uncensored: [seat("pi:local/a")],
    }),
    stdout: (message) => output.push(message),
    stderr: (message) => assert.fail(message),
  });
  assert.equal(status, 0);
  const { judgement, nextHop } = JSON.parse(output[0]);
  assert.equal(judgement.verdict, "transport_or_empty");
  assert.deepEqual(nextHop, {
    action: "failover_cloud", hop: 1, route: { excludeSeat: [neon], excludeVendor: [], failover: true }, chain: [opus],
  });
  assert.ok(!output[0].includes(privateBody));
});
