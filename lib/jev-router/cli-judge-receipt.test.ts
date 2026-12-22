import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import { runCli } from "./cli.ts";
import { choice, endpoint, fixtureDir } from "./test-fixtures.ts";

const privateBody = "Private worker reply: reviewed the two migrations and found both are idempotent.";
const sol = "codex:gpt-6.2-sol";
const neon = "antigravity:gemini-4-neon";

test("stdin envelope returns JSON with the receipt judgement and planner output", async (t) => {
  const home = fixtureDir(t);
  const profiles = join(home, ".config", "orca-worker-profile", "profiles.json");
  mkdirSync(join(profiles, ".."), { recursive: true });
  writeFileSync(profiles, JSON.stringify({ profiles: [{ name: "only", workers: [
    { agent: "antigravity", model: "gemini-4-neon" }, { agent: "claude", model: "claude-opus-5-6" },
  ] }] }));
  const output: string[] = [];
  const errors: string[] = [];
  const status = await runCli(["judge-receipt"], {
    env: { HOME: home },
    stdin: async () => JSON.stringify({
      receipt: { body: privateBody, error: "ECONNRESET" }, tried: [sol], pureBackend: true, unavailable: [neon],
    }),
    stdout: (message) => output.push(message),
    stderr: (message) => errors.push(message),
  });
  assert.equal(status, 0);
  assert.deepEqual(errors, []);
  assert.equal(output.length, 1);
  const result = JSON.parse(output[0]);
  assert.equal(result.judgement.verdict, "transport_or_empty");
  assert.deepEqual(result.nextHop, {
    action: "failover_cloud", hop: 1,
    route: { excludeSeat: [sol, neon], excludeVendor: [], failover: true }, chain: ["claude:claude-opus-5-6"],
    seatSource: { cloud: "profile", profile: { profile: "only", list: "workers" }, uncensored: "default" },
  });
  assert.ok(!output[0].includes(privateBody));
});

test("file receipt and explicit judge config emit neither the fixture secret nor the raw body", async (t) => {
  const dir = fixtureDir(t);
  const input = join(dir, "receipt.json");
  const config = join(dir, "config.json");
  writeFileSync(input, JSON.stringify({ body: privateBody, outcome: "succeeded" }));
  writeFileSync(config, JSON.stringify({ judges: [{ ...endpoint, model: `model-${endpoint.apiKey}` }] }));
  const fetch = mock.method(globalThis, "fetch", async () =>
    Response.json({ answers: { verdict: choice("deliverable") }, model: `model-${endpoint.apiKey}` }));
  t.after(() => fetch.mock.restore());
  const output: string[] = [];
  const errors: string[] = [];
  const status = await runCli(["judge-receipt", "--input", input, "--config", config, "--timeout-ms", "2000"], {
    env: { HOME: dir },
    stdin: async () => assert.fail("File input must not read stdin."),
    stdout: (message) => output.push(message),
    stderr: (message) => errors.push(message),
  });
  assert.equal(status, 0);
  assert.deepEqual(errors, []);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(output.length, 1);
  const result = JSON.parse(output[0]);
  assert.equal(result.judgement.action, "accept");
  assert.equal(result.judgement.path, "jev");
  assert.equal(result.judgement.judgeModel, "model-[REDACTED]");
  assert.equal(result.nextHop, null);
  assert.ok(!output[0].includes(endpoint.apiKey));
  assert.ok(!output[0].includes(privateBody));
});

test("standalone CLI defaults to process stdin and accepts --input -", (t) => {
  const result = spawnSync(process.execPath, ["bin/jev-route.mjs", "judge-receipt", "--input", "-"], {
    input: JSON.stringify({ body: privateBody, outcome: "succeeded", diffFiles: 1 }), encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: fixtureDir(t) },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(JSON.parse(result.stdout).judgement.path, "fast");
  assert.ok(!result.stdout.includes(privateBody));
});

test("bad JSON, invalid receipt envelopes and unsupported flags use short errors", async () => {
  const invalidPolicy = {
    mainTier: {
      primary: [{ agent: "pi", model: "test-a", key: endpoint.apiKey }, { agent: "pi", model: "test-b", key: endpoint.apiKey }],
    },
  };
  for (const [input, args, error] of [
    [`{${privateBody}`, [], "Receipt input must be valid JSON."],
    [JSON.stringify({ body: privateBody, diffFiles: -1 }), [], "Invalid receipt or failover input."],
    [JSON.stringify({ receipt: { body: privateBody }, tried: [sol], tierPolicy: invalidPolicy }), [], "Invalid receipt or failover input."],
    ["{}", ["--timeout-ms", "0"], "--timeout-ms must be a positive number."],
    ["{}", ["--json"], "Unknown option. Run jev-route --help."],
  ] as const) {
    const errors: string[] = [];
    const status = await runCli(["judge-receipt", ...args], {
      stdin: async () => input,
      stdout: () => assert.fail("Invalid input must not write stdout."),
      stderr: (message) => errors.push(message),
    });
    assert.equal(status, 1);
    assert.deepEqual(errors, [error]);
    assert.ok(!errors[0].includes(endpoint.apiKey));
    assert.ok(!errors[0].includes(privateBody));
  }
});
