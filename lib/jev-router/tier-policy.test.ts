import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CATALOG } from "./catalog.ts";
import { DEFAULT_TIER_POLICY, canStepDown, isCrossVendorTierRole, mainTierSeats, parseTierPolicy } from "./tier-policy.ts";

const keys = (seats: ReadonlyArray<{ key: string }>) => seats.map((seat) => seat.key);

test("the default tier policy has two cloud tiers without Terra and a local uncensored chain", () => {
  const policy = parseTierPolicy(DEFAULT_TIER_POLICY, DEFAULT_CATALOG);
  assert.deepEqual(keys(policy.primary), ["claude:claude-opus-5-5", "antigravity:gemini-4-neon"]);
  assert.equal(policy.backendPrimary?.key, "codex:gpt-6.2-sol");
  assert.equal(policy.backendFallback, policy.primary[1]);
  assert.deepEqual(keys(policy.light), ["claude:claude-sonnet-5-5", "antigravity:gemini-4-hydrogen"]);
  assert.deepEqual(keys(policy.uncensored), ["pi:server123/qwen4-35b-uncensored", "pi:colab-g4/qwen3.8-27b-uncensored"]);
  assert.deepEqual(policy.uncensored.map((seat) => seat.vendor), ["local", "local"]);
  assert.equal(policy.reservationFloor, 0.15);
  assert.equal(policy.pureBackendThreshold, 0.8);
  assert.doesNotMatch(JSON.stringify(DEFAULT_TIER_POLICY), /terra/i);
  assert.deepEqual(keys(mainTierSeats(policy)), ["codex:gpt-6.2-sol", "claude:claude-opus-5-5", "antigravity:gemini-4-neon"]);
});

test("tier roles split into step-down roles and main-only roles", () => {
  const policy = parseTierPolicy(DEFAULT_TIER_POLICY, DEFAULT_CATALOG);
  for (const role of ["main", "feature", "bugfix", "readonly", "research-1", "research-4", "swarm"]) {
    assert.ok(policy.tierRoles.has(role), role);
    assert.equal(canStepDown(role), true, role);
  }
  for (const role of ["review", "perf", "hillclimb", "judgment", "arena-judge"]) {
    assert.ok(policy.tierRoles.has(role), role);
    assert.equal(canStepDown(role), false, role);
  }
  for (const role of ["escalation", "arena-claude", "interrogate-gpt", "grill-critic", "comment-sicko"]) {
    assert.equal(policy.tierRoles.has(role), false, role);
  }
  assert.equal(canStepDown(undefined), false);
  assert.deepEqual(["review", "arena-judge", "feature"].map(isCrossVendorTierRole), [true, true, false]);
});

test("a minimal policy fills defaults and custom tier roles replace the default list", () => {
  const policy = parseTierPolicy({
    mainTier: { primary: [{ agent: "claude", model: "claude-opus-5-5", efforts: ["high"] }] },
    tierRoles: ["feature"],
  }, DEFAULT_CATALOG);
  assert.equal(policy.backendPrimary, null);
  assert.equal(policy.backendFallback, null);
  assert.deepEqual(policy.light, []);
  assert.deepEqual(policy.uncensored, []);
  assert.equal(policy.reservationFloor, 0.15);
  assert.deepEqual([...policy.tierRoles], ["feature"]);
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
