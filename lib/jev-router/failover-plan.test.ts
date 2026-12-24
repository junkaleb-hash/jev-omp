import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CATALOG } from "./catalog.ts";
import { planFailoverHop } from "./failover-plan.ts";
import { POLICY } from "./test-fixtures.ts";
import { parseTierPolicy } from "./tier-policy.ts";

const policy = parseTierPolicy(POLICY, DEFAULT_CATALOG);
const sol = "codex:gpt-6.2-sol";
const neon = "antigravity:gemini-4-neon";
const opus = "claude:claude-opus-5-6";
const local = "pi:server123/qwen4-35b-uncensored";
const second = "pi:colab-g4/qwen3.8-27b-uncensored";
const refusal = { verdict: "policy_refusal", policy } as const;

test("pure backend refusal goes from Sol to Neon, Opus, and one uncensored hop", () => {
  const input = { ...refusal, pureBackend: true };
  assert.deepEqual(planFailoverHop({ ...input, tried: [sol] }), {
    action: "failover_cloud", hop: 1, route: { excludeSeat: [sol], excludeVendor: [], failover: true }, chain: [neon, opus],
  });
  assert.deepEqual(planFailoverHop({ ...input, tried: [sol, neon] }), {
    action: "failover_cloud", hop: 2, route: { excludeSeat: [sol, neon], excludeVendor: ["openai", "google"], failover: true },
    chain: [opus],
  });
  assert.deepEqual(planFailoverHop({ ...input, tried: [sol, neon, opus] }), {
    action: "failover_uncensored", hop: 3, seat: policy.uncensored[0], chain: [local, second],
  });
  assert.deepEqual(planFailoverHop({ ...input, tried: [sol, neon, opus, local] }), {
    action: "stop", hop: 4, reason: "refusal_exhausted",
  });
});

test("third hop skips unavailable and previously tried uncensored seats", () => {
  for (const options of [{ tried: [sol, neon, opus], unavailable: [local] }, { tried: [sol, neon, local] }]) {
    assert.deepEqual(planFailoverHop({ ...refusal, ...options }), {
      action: "failover_uncensored", hop: 3, seat: policy.uncensored[1], chain: [second],
    });
    assert.deepEqual(planFailoverHop({ ...refusal, ...options, unavailable: [local, second] }), {
      action: "stop", hop: 3, reason: "no_uncensored_seat",
    });
  }
});

test("non-backend refusal from Neon offers Opus and Sol in order", () => {
  assert.deepEqual(planFailoverHop({ ...refusal, tried: [neon] }), {
    action: "failover_cloud", hop: 1, route: { excludeSeat: [neon], excludeVendor: [], failover: true }, chain: [opus, sol],
  });
  assert.deepEqual(planFailoverHop({ ...refusal, tried: [neon, opus] }), {
    action: "failover_cloud", hop: 2, route: { excludeSeat: [neon, opus], excludeVendor: ["google", "anthropic"], failover: true },
    chain: [sol],
  });
});

test("a non-backend cloud hop includes a backend fallback outside primary", () => {
  const customPolicy = parseTierPolicy({
    mainTier: { ...POLICY.mainTier, primary: [POLICY.mainTier.primary[0]] },
  }, DEFAULT_CATALOG);
  assert.deepEqual(planFailoverHop({ ...refusal, policy: customPolicy, pureBackend: false, tried: [opus, sol] }), {
    action: "failover_cloud", hop: 2,
    route: { excludeSeat: [opus, sol], excludeVendor: ["anthropic", "openai"], failover: true },
    chain: [neon],
  });
});

test("cloud hop two stably prefers new vendors and keeps remaining tried vendors in the chain", () => {
  const alternateOpenAI = { key: "openai-backup", agent: "codex", model: "gpt-6.3-astra" };
  const customPolicy = parseTierPolicy({
    mainTier: { primary: [alternateOpenAI, ...POLICY.mainTier.primary] },
  }, DEFAULT_CATALOG);
  assert.deepEqual(planFailoverHop({
    ...refusal, policy: customPolicy, tried: [sol, { agent: "pi", model: "openai/gpt-6.2-sol" }], unavailable: [sol, neon, neon],
  }), {
    action: "failover_cloud", hop: 2,
    route: { excludeSeat: [sol, "pi:openai/gpt-6.2-sol", neon], excludeVendor: ["openai"], failover: true },
    chain: [opus, "openai-backup"],
  });
});

test("known custom seat keys use their policy vendor", () => {
  const customPolicy = parseTierPolicy({
    mainTier: { primary: [
      { key: "custom:identifier", agent: "pi", model: "base", vendor: "anthropic" },
      { key: sol, agent: "codex", model: "gpt-6.2-sol" },
    ] },
    lightTier: [{ key: "formerly-light", agent: "pi", model: "base", vendor: "google" }],
  }, DEFAULT_CATALOG);
  assert.deepEqual(planFailoverHop({ ...refusal, policy: customPolicy, tried: ["custom:identifier", "formerly-light"] }), {
    action: "failover_cloud", hop: 2,
    route: { excludeSeat: ["custom:identifier", "formerly-light"], excludeVendor: ["anthropic", "google"], failover: true },
    chain: [sol],
  });
});

for (const verdict of ["transport_or_empty", "policy_refusal"] as const) {
  test(`${verdict} stops when no cloud seat remains at either cloud hop`, () => {
    assert.deepEqual(planFailoverHop({ verdict, policy, tried: [sol], unavailable: [neon, opus] }), {
      action: "stop", hop: 1, reason: "no_cloud_seat",
    });
    assert.deepEqual(planFailoverHop({ verdict, policy, tried: [sol, neon], unavailable: [opus] }), {
      action: "stop", hop: 2, reason: "no_cloud_seat",
    });
  });
}

test("a cloud hop with one available seat still offers that seat", () => {
  assert.deepEqual(planFailoverHop({ ...refusal, tried: [sol], unavailable: [neon] }), {
    action: "failover_cloud", hop: 1, route: { excludeSeat: [sol, neon], excludeVendor: [], failover: true },
    chain: [opus],
  });
});

test("transport allows exactly two cloud hops and single receipts settle at hop zero", () => {
  assert.throws(() => planFailoverHop({ ...refusal, tried: [] }), /tried must name the seat that produced the receipt\./);
  assert.equal(planFailoverHop({ verdict: "transport_or_empty", tried: [sol], policy }).hop, 1);
  assert.equal(planFailoverHop({ verdict: "transport_or_empty", tried: [sol, neon], policy }).hop, 2);
  assert.deepEqual(planFailoverHop({ verdict: "transport_or_empty", tried: [sol, neon, opus], policy }), {
    action: "stop", hop: 3, reason: "transport_exhausted",
  });
  assert.deepEqual(planFailoverHop({ verdict: "deliverable", tried: [sol], policy }), { action: "accept", hop: 0 });
  assert.deepEqual(planFailoverHop({ verdict: "legitimate_blocker", tried: [sol], policy }), { action: "pass_through", hop: 0 });
});

test("opus and sonnet aliases infer anthropic vendor during failover", () => {
  const aliasPolicy = parseTierPolicy({
    mainTier: {
      primary: [
        { agent: "claude", model: "opus", efforts: ["high"] },
        { agent: "claude", model: "sonnet", efforts: ["high"] },
        { agent: "antigravity", model: "gemini-4-neon", efforts: ["high"] },
      ],
      backendPrimary: { agent: "codex", model: "gpt-6.2-sol", efforts: ["high"] },
    },
  }, DEFAULT_CATALOG);
  assert.deepEqual(planFailoverHop({
    verdict: "policy_refusal",
    policy: aliasPolicy,
    tried: ["claude:opus", sol],
  }), {
    action: "failover_cloud",
    hop: 2,
    route: { excludeSeat: ["claude:opus", sol], excludeVendor: ["anthropic", "openai"], failover: true },
    chain: [neon, "claude:sonnet"],
  });
});

test("GLM-5.4 disabled seats never enter cloud, backend or third-hop failover chains", () => {
  const blocked = { agent: "pi", model: "commandcode-2/zai-org/GLM-5.4" };
  const go = { agent: "opencode-go", model: "glm-5.4-flash" };
  const coding = { agent: "pi", model: "zai-coding-cn/glm-5.4" };
  const allowed = { agent: "pi", model: "opencode-go/glm-5.3" };
  const mixed = parseTierPolicy({
    mainTier: { primary: [blocked, coding], backendPrimary: go, backendFallback: blocked },
    uncensoredFallback: [go, blocked, allowed],
  }, DEFAULT_CATALOG);
  const input = { ...refusal, policy: mixed, pureBackend: true };
  for (const tried of [[sol], [sol, neon]]) {
    const plan = planFailoverHop({ ...input, tried });
    assert.ok(plan.action === "failover_cloud");
    assert.deepEqual(plan.chain, [`pi:${coding.model}`]);
    assert.equal(planFailoverHop({ ...input, tried, unavailable: plan.chain }).action, "stop");
  }
  const third = planFailoverHop({ ...input, tried: [sol, neon, opus] });
  assert.ok(third.action === "failover_uncensored");
  assert.equal(third.seat.model, allowed.model);
  assert.deepEqual(third.chain, [`pi:${allowed.model}`]);
});
