import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CATALOG } from "./catalog.ts";
import { DEFAULT_TIER_POLICY, mainTierSeats, parseTierPolicy } from "./tier-policy.ts";

const keys = (seats: ReadonlyArray<{ key: string }>) => seats.map((seat) => seat.key);

test("the default tier policy has two cloud tiers without Terra and a local uncensored chain", () => {
  const policy = parseTierPolicy(DEFAULT_TIER_POLICY, DEFAULT_CATALOG);
  assert.deepEqual(keys(policy.primary), ["claude:claude-opus-5-5", "antigravity:gemini-4-neon"]);
  assert.equal(policy.backendPrimary?.key, "codex:gpt-6.2-sol");
  assert.equal(policy.backendFallback, policy.primary[1]);
  assert.deepEqual(keys(policy.light), ["claude:claude-sonnet-5-5", "antigravity:gemini-4-hydrogen"]);
  assert.deepEqual(keys(policy.uncensored), ["pi:server123/qwen4-35b-uncensored", "pi:colab-g4/qwen3.8-27b-uncensored"]);
  assert.deepEqual(policy.uncensored.map((seat) => seat.vendor), ["local", "local"]);
  assert.doesNotMatch(JSON.stringify(DEFAULT_TIER_POLICY), /terra/i);
  assert.deepEqual(keys(mainTierSeats(policy)), ["codex:gpt-6.2-sol", "claude:claude-opus-5-5", "antigravity:gemini-4-neon"]);
});

test("a minimal policy fills defaults and still accepts the routing fields older policies carry", () => {
  const policy = parseTierPolicy({
    mainTier: { primary: [{ agent: "claude", model: "claude-opus-5-5", efforts: ["high"] }] },
    tierRoles: ["feature"], reservationFloor: 0, pureBackendThreshold: 1,
  }, DEFAULT_CATALOG);
  assert.deepEqual(Object.keys(policy), ["primary", "backendPrimary", "backendFallback", "light", "uncensored"]);
  assert.equal(policy.backendPrimary, null);
  assert.equal(policy.backendFallback, null);
  assert.deepEqual(policy.light, []);
  assert.deepEqual(policy.uncensored, []);
});

test("malformed policies fail at the boundary with a tier policy error", () => {
  const opus = { agent: "claude", model: "claude-opus-5-5", efforts: ["high"] };
  const bad: unknown[] = [
    undefined,
    {},
    { mainTier: { primary: [] } },
    { mainTier: { primary: [{ agent: "claude" }] } },
    { mainTier: { primary: [opus, opus] } },
    { mainTier: { primary: [opus] }, reservationFloor: 1.5 },
    { mainTier: { primary: [opus] }, pureBackendThreshold: 0 },
    { mainTier: { primary: [opus] }, tierRoles: ["feature", ""] },
    { mainTier: { primary: [opus], backendFallback: { ...opus, efforts: ["low"] } } },
  ];
  for (const value of bad) {
    assert.throws(() => parseTierPolicy(value, DEFAULT_CATALOG), /Invalid tier policy|Each seat needs an agent and a model/);
  }
});
