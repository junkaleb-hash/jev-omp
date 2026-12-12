import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CATALOG, MemoryLedger, expectedCapability, inferModelFamily, normalizeSeat, rankCandidates } from "./index.ts";
import type { QuotaSnapshot, RankOptions, SeatSpec } from "./index.ts";
import { seats } from "./test-fixtures.ts";

const opus: SeatSpec = { key: "opus", agent: "claude", model: "claude-opus-5-5" };
const haiku: SeatSpec = { key: "haiku", agent: "claude", model: "claude-haiku-5-5" };
const now = 1_814_000_000_000;
const quota = (remaining: number, time = 1): QuotaSnapshot => ({
  fetchedAt: now, windows: [{ id: "week", remaining, durationMs: 1000, resetsAt: now + 1000 * time }],
});
function rank(inputs: SeatSpec[], options: Omit<Partial<RankOptions>, "seats"> = {}) {
  return rankCandidates({ seats: inputs.map((seat) => normalizeSeat(seat, DEFAULT_CATALOG)), catalog: DEFAULT_CATALOG, now, ...options });
}

test("healthy backend leader wins on capability before price", () => {
  const result = rank(seats, {
    kind: "backend", quotaSnapshots: { "openai-codex": quota(1), "antigravity-cli": quota(0.97) },
  });
  assert.equal(result.picked.key, "sol");
  assert.equal(result.candidates.find((c) => c.seat.key === "neon")?.excludedBy, "quota-tier");
});

test("tight leader yields to a qualified healthy seat and keeps weak models outside the floor", () => {
  const result = rank([...seats, opus, haiku], {
    kind: "backend", quotaSnapshots: { "openai-codex": quota(0.33), "antigravity-cli": quota(1), anthropic: quota(1) },
  });
  assert.notEqual(result.picked.key, "sol");
  assert.notEqual(result.picked.key, "haiku");
  assert.ok(result.steps.some((step) => step.name === "quota-relief" && step.removed.includes("sol")));
  assert.equal(result.candidates.find((c) => c.seat.key === "haiku")?.excludedBy, "capability-floor");
});

test("mixed debug and backend probabilities are normalized for expected capability", () => {
  const result = rank([...seats, opus], {
    kind: "debug", probabilities: { debug: 0.65, backend: 0.34 },
    quotaSnapshots: { "openai-codex": quota(0.33), "antigravity-cli": quota(1), anthropic: quota(1) },
  });
  assert.equal(result.picked.key, "neon");
  assert.equal(result.candidates.find((c) => c.seat.key === "neon")?.capability.toFixed(2), "4.66");
  assert.equal(result.candidates.find((c) => c.seat.key === "opus")?.capability, 4);
  assert.equal(expectedCapability(undefined, null, null, DEFAULT_CATALOG.kinds), 3);
});

test("subscription price is skipped and smooth rotation follows pool pace", () => {
  const ledger = new MemoryLedger();
  const counts = { opus: 0, neon: 0 };
  for (let turn = 0; turn < 110; turn++) {
    const result = rank([opus, seats[1], { ...opus, key: "opus-2" }], {
      kind: "backend", ledger, role: "main",
      quotaSnapshots: { "antigravity-cli": quota(1), anthropic: quota(0.96, 0.8) },
    });
    assert.equal(result.rule, "quota");
    assert.equal(result.steps.find(({ name }) => name === "price")?.status, "skipped");
    counts[result.picked.key as keyof typeof counts]++;
  }
  assert.deepEqual(counts, { opus: 60, neon: 50 });
});

test("price applies between pools for pay-as-you-go and free seats", () => {
  const paid = { ...opus, billingModel: "payg" as const };
  const neon = { ...seats[1], billingModel: "payg" as const };
  assert.equal(rank([paid, neon], { kind: "backend" }).picked.key, "neon");
  assert.equal(rank([{ ...paid, billingModel: "free" }, neon], { kind: "backend" }).picked.key, "opus");
});

test("review avoids wave authors until every other candidate is held", () => {
  const context = { role: "review", waveAuthors: ["opus"] };
  const healthy = rank([opus, seats[1]], { ...context, quotaSnapshots: { "antigravity-cli": quota(1) } });
  assert.equal(healthy.picked.key, "neon");
  const held = rank([opus, seats[1]], { ...context, quotaSnapshots: { "antigravity-cli": quota(0) } });
  assert.equal(held.picked.key, "opus");
});

test("surplus pool spends expiring allowance within the capability gap", () => {
  const result = rank(seats, {
    kind: "backend", quotaSnapshots: { "openai-codex": quota(1), "antigravity-cli": quota(0.9, 0.5) },
  });
  assert.equal(result.picked.key, "neon");
  assert.equal(result.candidates[1].quota.tier, "surplus");
});

test("tight pools in the capability band share turns in proportion to their pace", () => {
  const ledger = new MemoryLedger();
  const counted = { opus: 0, neon: 0 };
  for (let turn = 0; turn < 30; turn++) {
    const result = rank([opus, seats[1]], { kind: "backend", ledger, quotaSnapshots: { "antigravity-cli": quota(0.6), anthropic: quota(0.3) } });
    counted[result.picked.key as keyof typeof counted]++;
  }
  assert.deepEqual(counted, { opus: 10, neon: 20 });
});

test("frontend prefers opus when healthy and yields to neon when opus is tight", () => {
  const healthy = rank([opus, ...seats], {
    kind: "frontend",
    quotaSnapshots: { anthropic: quota(0.96), "antigravity-cli": quota(0.96), "openai-codex": quota(0.96) },
  });
  assert.equal(healthy.picked.key, "opus");
  assert.equal(healthy.rule, "quota-tier");
  const tightOpus = rank([opus, ...seats], {
    kind: "frontend",
    quotaSnapshots: { anthropic: quota(0.75), "antigravity-cli": quota(0.96), "openai-codex": quota(0.96) },
  });
  assert.equal(tightOpus.picked.key, "neon");
  assert.equal(tightOpus.rule, "quota-relief");
});

test("excludeVendor applies directly and same-pool tie favors higher capability", () => {
  const excluded = rank(seats, { kind: "backend", excludeVendor: "openai" });
  assert.equal(excluded.picked.key, "neon");
  assert.equal(excluded.steps.find((step) => step.name === "exclude-vendor")?.status, "applied");
  const fable: SeatSpec = { key: "fable", agent: "claude", model: "claude-fable-5-2" };
  const samePool = rank([opus, fable], { kind: "frontend", probabilities: { frontend: 0.8, backend: 0.2 } });
  assert.equal(samePool.picked.key, "fable");
  assert.equal(samePool.candidates.find((c) => c.seat.key === "fable")?.weight, 1);
  assert.equal(samePool.candidates.find((c) => c.seat.key === "opus")?.weight, 0);
});

test("model families match across channels, vendors, letter case and effort suffixes", () => {
  for (const [model, family] of [
    ["deepseek-v4.1-flash", "deepseek"], ["opencode-go/deepseek-v4.1-flash", "deepseek"],
    ["commandcode/deepseek/deepseek-v4.1-flash", "deepseek"], ["meta/muse-ember-1.1:free", "muse"],
    ["GLM-5.3", "glm"], ["glm-5.3-high", "glm"], ["claude-opus-5-5", "claude"], ["gpt-6.2-sol", "gpt"],
    ["gemini-4-neon", "gemini"], ["acme/novel-9-mini", "novel"], ["solo:free", "solo"], ["deepseek", "deepseek"],
  ]) {
    assert.equal(inferModelFamily(model), family, model);
    assert.equal(inferModelFamily({ agent: "pi", model }), family, model);
  }
});
