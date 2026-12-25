import assert from "node:assert/strict";
import { test } from "node:test";
import { planFailoverHop } from "./failover-plan.ts";
import type { SeatSpec } from "./types.ts";

const sol: SeatSpec = { key: "codex:gpt-6.2-sol", agent: "codex", model: "gpt-6.2-sol" };
const neon: SeatSpec = { key: "antigravity:gemini-4-neon", agent: "antigravity", model: "gemini-4-neon" };
const opus: SeatSpec = { key: "claude:claude-opus-5-6", agent: "claude", model: "claude-opus-5-6" };
const cloud = [opus, neon, sol];

test("cloud hop 1 keeps candidate order and excludes tried seats", () => {
  assert.deepEqual(planFailoverHop({ verdict: "policy_refusal", tried: [neon], cloud }), {
    action: "failover_cloud", hop: 1, chain: [opus.key!, sol.key!],
  });
});

test("cloud hop 2 stably prefers untried vendors and keeps remaining tried vendors after them", () => {
  const astra: SeatSpec = { key: "openai-backup", agent: "codex", model: "gpt-6.3-astra" };
  const piSol: SeatSpec = { agent: "pi", model: "openai/gpt-6.2-sol" };
  assert.deepEqual(planFailoverHop({
    verdict: "policy_refusal",
    tried: [sol, piSol],
    cloud: [astra, opus, sol],
  }), {
    action: "failover_cloud", hop: 2, chain: [opus.key!, astra.key!],
  });
});

test("explicit custom vendors on seats are respected at hop 2", () => {
  const customAnthropic: SeatSpec = { key: "custom:identifier", agent: "pi", model: "base", vendor: "anthropic" };
  const customGoogle: SeatSpec = { key: "custom:google", agent: "pi", model: "base", vendor: "google" };
  const secondAnthropic: SeatSpec = { key: "custom:anthropic-2", agent: "pi", model: "other", vendor: "anthropic" };
  assert.deepEqual(planFailoverHop({
    verdict: "policy_refusal",
    tried: [customAnthropic, customGoogle],
    cloud: [secondAnthropic, sol],
  }), {
    action: "failover_cloud", hop: 2, chain: [sol.key!, secondAnthropic.key!],
  });
});

test("opus and sonnet aliases infer anthropic vendor during cloud hop 2", () => {
  const opusAlias: SeatSpec = { agent: "claude", model: "opus" };
  const sonnetAlias: SeatSpec = { agent: "claude", model: "sonnet" };
  assert.deepEqual(planFailoverHop({
    verdict: "policy_refusal",
    tried: [opusAlias, sol],
    cloud: [sonnetAlias, neon],
  }), {
    action: "failover_cloud", hop: 2, chain: [neon.key!, "claude:sonnet"],
  });
});

for (const verdict of ["transport_or_empty", "policy_refusal"] as const) {
  test(`${verdict} stops with no_cloud_seat when no cloud seat remains at hop 1 or hop 2`, () => {
    assert.deepEqual(planFailoverHop({ verdict, tried: [sol], cloud: [sol] }), {
      action: "stop", hop: 1, reason: "no_cloud_seat",
    });
    assert.deepEqual(planFailoverHop({ verdict, tried: [sol, neon], cloud: [sol, neon] }), {
      action: "stop", hop: 2, reason: "no_cloud_seat",
    });
  });
}

test("cloud failover caps at two hops and requires at least one tried seat", () => {
  assert.throws(() => planFailoverHop({ verdict: "policy_refusal", tried: [], cloud }), /tried must name the seat that produced the receipt\./);
  assert.equal(planFailoverHop({ verdict: "transport_or_empty", tried: [sol], cloud }).hop, 1);
  assert.equal(planFailoverHop({ verdict: "transport_or_empty", tried: [sol, neon], cloud }).hop, 2);
  assert.deepEqual(planFailoverHop({ verdict: "transport_or_empty", tried: [sol, neon, opus], cloud }), {
    action: "stop", hop: 3, reason: "transport_exhausted",
  });
  assert.deepEqual(planFailoverHop({ verdict: "policy_refusal", tried: [sol, neon, opus], cloud }), {
    action: "stop", hop: 3, reason: "cloud_exhausted",
  });
});

test("GLM-5.4 disabled seats never enter cloud failover chains", () => {
  const blocked: SeatSpec = { agent: "pi", model: "commandcode-2/zai-org/GLM-5.4" };
  const go: SeatSpec = { agent: "opencode-go", model: "glm-5.4-flash" };
  const coding: SeatSpec = { agent: "pi", model: "zai-coding-cn/glm-5.4" };
  for (const tried of [[sol], [sol, neon]]) {
    assert.deepEqual(planFailoverHop({ verdict: "policy_refusal", tried, cloud: [blocked, go, coding] }), {
      action: "failover_cloud", hop: tried.length as 1 | 2, chain: [`pi:${coding.model}`],
    });
    assert.deepEqual(planFailoverHop({ verdict: "policy_refusal", tried, cloud: [blocked, go] }), {
      action: "stop", hop: tried.length, reason: "no_cloud_seat",
    });
  }
});
