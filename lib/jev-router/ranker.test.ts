import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_CATALOG, LATEST_MODEL_ALIASES, MemoryLedger, catalogEntry, expectedCapability, inferModelFamily, inferVendor, mergeCatalog,
  disallowedSeatError, isAllowedModelSeat, modelLookupKey, normalizeModelKey, normalizeSeat, rankCandidates,
} from "./index.ts";
import type { QuotaSnapshot, RankOptions, SeatSpec } from "./index.ts";
import { seats } from "./test-fixtures.ts";

const opus: SeatSpec = { key: "opus", agent: "claude", model: "claude-opus-5-6" };
const opus55: SeatSpec = { key: "opus-5-5", agent: "claude", model: "claude-opus-5-5" };
const haiku: SeatSpec = { key: "haiku", agent: "claude", model: "claude-haiku-5-5" };
const now = 1_814_000_000_000;
const quota = (remaining: number, time = 1): QuotaSnapshot => ({
  fetchedAt: now, windows: [{ id: "week", remaining, durationMs: 1000, resetsAt: now + 1000 * time }],
});
function rank(inputs: SeatSpec[], options: Omit<Partial<RankOptions>, "seats"> = {}) {
  return rankCandidates({ seats: inputs.map((seat) => normalizeSeat(seat, DEFAULT_CATALOG)), catalog: DEFAULT_CATALOG, now, ...options });
}

test("DEFAULT_CATALOG includes claude-opus-5-6 and claude-sonnet-5-6 while keeping 5-5 entries", () => {
  const opus56 = DEFAULT_CATALOG.models["claude-opus-5-6"];
  assert.deepEqual(opus56, {
    short: "opus",
    capability: { frontend: 5, backend: 5, debug: 5, review: 5, research: 5, writing: 5 },
    price: 20,
    billingModel: "subscription",
  });
  for (const ref of ["claude-opus-5-6", "anthropic/claude-opus-5-6", "claude-opus-5-6-high"]) {
    assert.deepEqual(catalogEntry(DEFAULT_CATALOG, ref), opus56, ref);
  }
  const legacyOpus = DEFAULT_CATALOG.models["claude-opus-5-5"];
  assert.deepEqual(legacyOpus, {
    short: "opus",
    capability: { frontend: 5, backend: 4, debug: 4, review: 5, research: 4, writing: 5 },
    price: 20,
    billingModel: "subscription",
  });
  assert.deepEqual(catalogEntry(DEFAULT_CATALOG, "claude-opus-5-5"), legacyOpus);

  const sonnet56 = DEFAULT_CATALOG.models["claude-sonnet-5-6"];
  assert.deepEqual(sonnet56, {
    short: "sonnet",
    capability: { frontend: 4, backend: 4, debug: 4, review: 4, research: 4, writing: 4 },
    price: 10,
    billingModel: "subscription",
  });
  for (const ref of ["claude-sonnet-5-6", "anthropic/claude-sonnet-5-6", "claude-sonnet-5-6-high"]) {
    assert.deepEqual(catalogEntry(DEFAULT_CATALOG, ref), sonnet56, ref);
  }
  const legacySonnet = DEFAULT_CATALOG.models["claude-sonnet-5-5"];
  assert.deepEqual(legacySonnet, {
    short: "sonnet",
    capability: { frontend: 4, backend: 3, debug: 3, review: 3, research: 3, writing: 4 },
    price: 10,
    billingModel: "subscription",
  });
  assert.deepEqual(catalogEntry(DEFAULT_CATALOG, "claude-sonnet-5-5"), legacySonnet);
});

test("opus and sonnet aliases resolve catalog entries, vendors, families, and catalog overrides", () => {
  assert.deepEqual(LATEST_MODEL_ALIASES, {
    opus: "claude-opus-5-6",
    "claude-opus": "claude-opus-5-6",
    sonnet: "claude-sonnet-5-6",
    "claude-sonnet": "claude-sonnet-5-6",
  });
  assert.equal(normalizeModelKey("anthropic/opus-high"), "opus");
  assert.equal(normalizeModelKey("claude-opus-xhigh"), "claude-opus");
  assert.equal(normalizeModelKey("anthropic/sonnet-high"), "sonnet");
  assert.equal(normalizeModelKey("claude-sonnet-high"), "claude-sonnet");

  const opusCases = ["opus", "anthropic/opus", "opus-high", "claude-opus-xhigh", "claude-opus-5-6"];
  const sonnetCases = ["sonnet", "anthropic/sonnet", "sonnet-high", "claude-sonnet-high", "claude-sonnet-5-6"];
  for (const ref of opusCases) {
    assert.equal(modelLookupKey(ref), "claude-opus-5-6", ref);
    assert.deepEqual(catalogEntry(DEFAULT_CATALOG, ref), DEFAULT_CATALOG.models["claude-opus-5-6"], ref);
    assert.equal(inferVendor({ agent: "claude", model: ref }), "anthropic", ref);
    assert.equal(inferVendor({ agent: "antigravity", model: ref }), "anthropic", ref);
    assert.equal(inferModelFamily(ref), "claude", ref);
  }
  for (const ref of sonnetCases) {
    assert.equal(modelLookupKey(ref), "claude-sonnet-5-6", ref);
    assert.deepEqual(catalogEntry(DEFAULT_CATALOG, ref), DEFAULT_CATALOG.models["claude-sonnet-5-6"], ref);
    assert.equal(inferVendor({ agent: "claude", model: ref }), "anthropic", ref);
    assert.equal(inferVendor({ agent: "antigravity", model: ref }), "anthropic", ref);
    assert.equal(inferModelFamily(ref), "claude", ref);
  }
  for (const [legacy, expected] of [
    ["claude-opus-5-5", DEFAULT_CATALOG.models["claude-opus-5-5"]],
    ["claude-sonnet-5-5", DEFAULT_CATALOG.models["claude-sonnet-5-5"]],
  ] as const) {
    assert.equal(modelLookupKey(legacy), legacy);
    assert.deepEqual(catalogEntry(DEFAULT_CATALOG, legacy), expected);
    assert.equal(inferVendor({ agent: "claude", model: legacy }), "anthropic");
    assert.equal(inferModelFamily(legacy), "claude");
  }

  const merged = mergeCatalog(DEFAULT_CATALOG, {
    models: {
      opus: { price: 25 },
      sonnet: { capability: { backend: 5 } },
    },
  });
  assert.equal(merged.models["claude-opus-5-6"].price, 25);
  assert.deepEqual(merged.models["claude-opus-5-6"].capability, DEFAULT_CATALOG.models["claude-opus-5-6"].capability);
  assert.equal(merged.models["claude-sonnet-5-6"].capability.backend, 5);
  assert.equal(merged.models["claude-sonnet-5-6"].price, 10);
  assert.equal(Object.hasOwn(merged.models, "opus"), false);
  assert.equal(Object.hasOwn(merged.models, "sonnet"), false);

  const opusAlias: SeatSpec = { key: "opus-alias", agent: "claude", model: "opus", efforts: ["high"] };
  const sonnetAlias: SeatSpec = { key: "sonnet-alias", agent: "claude", model: "sonnet" };
  const excluded = rank([opusAlias, sonnetAlias, seats[1]], { kind: "frontend", excludeVendor: "anthropic" });
  assert.equal(excluded.picked.key, "neon");
  assert.equal(excluded.candidates.find((c) => c.seat.key === "opus-alias")?.excludedBy, "exclude-vendor");
  assert.equal(excluded.candidates.find((c) => c.seat.key === "sonnet-alias")?.excludedBy, "exclude-vendor");
});

test("healthy backend leader wins on capability before price", () => {
  const result = rank(seats, {
    kind: "backend", quotaSnapshots: { "openai-codex": quota(1), "antigravity-cli": quota(0.97) },
  });
  assert.equal(result.picked.key, "sol");
  assert.equal(result.candidates.find((c) => c.seat.key === "neon")?.excludedBy, "quota-tier");
});

test("tight leader yields to a qualified healthy seat and keeps weak models outside the floor", () => {
  const result = rank([...seats, opus, haiku], {
    kind: "backend", quotaSnapshots: { "openai-codex": quota(0.33), "antigravity-cli": quota(1), anthropic: quota(0.33) },
  });
  assert.notEqual(result.picked.key, "sol");
  assert.notEqual(result.picked.key, "opus");
  assert.notEqual(result.picked.key, "haiku");
  assert.ok(result.steps.some((step) => step.name === "quota-relief" && step.removed.includes("sol") && step.removed.includes("opus")));
  assert.equal(result.candidates.find((c) => c.seat.key === "haiku")?.excludedBy, "capability-floor");
});

test("mixed debug and backend probabilities are normalized for expected capability", () => {
  const result = rank([...seats, opus, opus55], {
    kind: "debug", probabilities: { debug: 0.65, backend: 0.34 },
    quotaSnapshots: { "openai-codex": quota(0.33), "antigravity-cli": quota(1), anthropic: quota(0.33) },
  });
  assert.equal(result.picked.key, "neon");
  assert.equal(result.candidates.find((c) => c.seat.key === "neon")?.capability.toFixed(2), "4.66");
  assert.equal(result.candidates.find((c) => c.seat.key === "opus")?.capability, 5);
  assert.equal(result.candidates.find((c) => c.seat.key === "opus-5-5")?.capability, 4);
  assert.equal(expectedCapability(undefined, null, null, DEFAULT_CATALOG.kinds), 3);
});

test("subscription price is skipped and smooth rotation follows pool pace", () => {
  const ledger = new MemoryLedger();
  const counts = { opus: 0, neon: 0 };
  for (let turn = 0; turn < 110; turn++) {
    const result = rank([opus, seats[1], { ...opus, key: "opus-2" }], {
      kind: "debug", ledger, role: "main",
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
  assert.equal(rank([paid, neon], { kind: "debug" }).picked.key, "neon");
  assert.equal(rank([{ ...paid, billingModel: "free" }, neon], { kind: "debug" }).picked.key, "opus");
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
    const result = rank([opus, seats[1]], { kind: "debug", ledger, quotaSnapshots: { "antigravity-cli": quota(0.4), anthropic: quota(0.2) } });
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
    quotaSnapshots: { anthropic: quota(0.45), "antigravity-cli": quota(0.96), "openai-codex": quota(0.96) },
  });
  assert.equal(tightOpus.picked.key, "neon");
  assert.equal(tightOpus.rule, "quota-relief");
});

test("excludeVendor applies directly and same-pool tie favors higher capability", () => {
  const excluded = rank(seats, { kind: "backend", excludeVendor: "openai" });
  assert.equal(excluded.picked.key, "neon");
  assert.equal(excluded.steps.find((step) => step.name === "exclude-vendor")?.status, "applied");
  const samePool = rank([opus55, opus], { kind: "frontend", probabilities: { frontend: 0.8, backend: 0.2 } });
  assert.equal(samePool.picked.key, "opus");
  assert.equal(samePool.candidates.find((c) => c.seat.key === "opus")?.weight, 1);
  assert.equal(samePool.candidates.find((c) => c.seat.key === "opus-5-5")?.weight, 0);
});

test("model families match across channels, vendors, letter case and effort suffixes", () => {
  for (const [model, family] of [
    ["deepseek-v4.1-flash", "deepseek"], ["opencode-go/deepseek-v4.1-flash", "deepseek"],
    ["commandcode/deepseek/deepseek-v4.1-flash", "deepseek"], ["meta/muse-ember-1.1:free", "muse"],
    ["GLM-5.3", "glm"], ["glm-5.3-high", "glm"], ["claude-opus-5-6", "claude"], ["claude-opus-5-5", "claude"], ["gpt-6.2-sol", "gpt"],
    ["gemini-4-neon", "gemini"], ["acme/novel-9-mini", "novel"], ["solo:free", "solo"], ["deepseek", "deepseek"],
  ]) {
    assert.equal(inferModelFamily(model), family, model);
    assert.equal(inferModelFamily({ agent: "pi", model }), family, model);
  }
});

const subscription = (key: string, quotaPool: string, model: string): SeatSpec => ({ key, agent: "pi", model, quotaPool, billingModel: "subscription" });
const deepseekGo = subscription("deepseek-go", "opencode-go", "opencode-go/deepseek-v4.1-flash");
const deepseekOne = subscription("deepseek-1", "commandcode", "commandcode/deepseek/deepseek-v4.1-flash");
const deepseekTwo = subscription("deepseek-2", "commandcode-2", "commandcode-2/deepseek/deepseek-v4.1-flash");
const muse = subscription("muse", "meta", "meta/muse-ember-1.1:free");
const glm = subscription("glm", "zhipu", "zhipu/GLM-5.3");
const light = [deepseekGo, deepseekOne, deepseekTwo, muse, glm];
const research = (inputs: SeatSpec[], options: Parameters<typeof rank>[1]) => rank(inputs, { kind: "research", ...options });

test("an avoided family yields to the others by name or by model id", () => {
  for (const avoidModelFamily of ["deepseek", "DeepSeek", "opencode-go/deepseek-v4.1-flash", ["glm", "deepseek-v4.1-flash"]]) {
    const result = research([deepseekGo, muse, glm], { avoidModelFamily });
    assert.notEqual(result.picked.key, "deepseek-go");
    assert.equal(result.candidates.find(({ seat }) => seat.key === "deepseek-go")?.excludedBy, "avoid-model-family");
  }
  assert.equal(research([deepseekGo, muse, glm], { avoidModelFamily: ["glm", "deepseek"] }).rule, "avoid-model-family");
});

test("avoiding the only family left never blocks the call", () => {
  const only = research([deepseekGo], { avoidModelFamily: "deepseek" });
  assert.equal(only.picked.key, "deepseek-go");
  assert.equal(only.steps.find(({ name }) => name === "avoid-model-family")?.status, "skipped");
  const othersHeld = research([deepseekGo, muse], { avoidModelFamily: "deepseek", quotaSnapshots: { meta: quota(0) } });
  assert.equal(othersHeld.picked.key, "deepseek-go");
});

test("requests without a family preference keep their trace and turn order", () => {
  const names = (options: Parameters<typeof rank>[1]) => research(light, options).steps.map(({ name }) => name);
  for (const options of [{}, { avoidModelFamily: [] }, { diversifyFamily: false }]) {
    assert.ok(!names(options).some((name) => name.includes("family")));
  }
  const ledger = new MemoryLedger();
  assert.equal(research(light, { ledger, ledgerKey: "light" }).picked.key, "deepseek-go");
  assert.equal(ledger.pick("light", light.map(({ quotaPool }) => quotaPool!), [1, 1, 1, 1, 1]), "commandcode");
  assert.equal(research(light, { ledger, ledgerKey: "light" }).picked.key, "deepseek-2");
});

test("diversified calls cover every family and use the DeepSeek pool with the highest pace", () => {
  const ledger = new MemoryLedger();
  const quotaSnapshots = { "opencode-go": quota(0.97), commandcode: quota(1, 0.8), "commandcode-2": quota(1), meta: quota(1), zhipu: quota(1) };
  const turns = Array.from({ length: 3 }, () => research(light, { ledger, ledgerKey: "light", diversifyFamily: true, quotaSnapshots }));
  assert.deepEqual(turns.map(({ picked }) => picked.key), ["deepseek-1", "muse", "glm"]);
  assert.equal(turns.find(({ picked }) => picked.key === "deepseek-1")?.rule, "quota");
  assert.equal(turns.find(({ picked }) => picked.key === "muse")?.rule, "model-family");
});

test("a minor share of a family's weakest kind does not end its turns", () => {
  const families = (options: Parameters<typeof rank>[1]) => {
    const ledger = new MemoryLedger();
    const inputs = [deepseekGo, muse, glm];
    return Array.from({ length: 3 }, () => rank(inputs, { ledger, ...options }).picked.key).sort();
  };
  const mixed = { kind: "research", probabilities: { research: 0.8, backend: 0.08, review: 0.12 } };
  const all = ["deepseek-go", "glm", "muse"];
  assert.deepEqual(families({ ...mixed, diversifyFamily: true }), all);
  assert.deepEqual(families({ degraded: true, diversifyFamily: true }), all);
  assert.ok(!families(mixed).includes("deepseek-go"));
  const reviewing = { kind: "review", probabilities: { review: 0.9, research: 0.1 } };
  assert.ok(!families({ ...reviewing, diversifyFamily: true }).includes("deepseek-go"));
});

test("pools of one family share its turns even when another family has pools of its own", () => {
  const ledger = new MemoryLedger();
  const glmTwo = subscription("glm-2", "zhipu-2", "zhipu-2/glm-5.3");
  const counts: Record<string, number> = {};
  for (let turn = 0; turn < 24; turn++) {
    const { key } = research([deepseekGo, deepseekOne, deepseekTwo, glm, glmTwo], { ledger, ledgerKey: "light", diversifyFamily: true }).picked;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  assert.deepEqual(counts, { "deepseek-go": 4, "deepseek-1": 4, "deepseek-2": 4, glm: 6, "glm-2": 6 });
});

test("a dry run of a diversified pick does not use up the family's turn", () => {
  const ledger = new MemoryLedger();
  const turn = (persist: boolean) => research([muse, glm], { ledger, diversifyFamily: true, persist }).picked.key;
  assert.deepEqual([turn(false), turn(false), turn(true), turn(true)], ["muse", "muse", "muse", "glm"]);
});

test("an expiring pool is spent before families rotate", () => {
  const ledger = new MemoryLedger();
  const quotaSnapshots = { commandcode: quota(0.9, 0.5), "commandcode-2": quota(1), meta: quota(1), zhipu: quota(1) };
  for (let turn = 0; turn < 3; turn++) {
    const result = research(light, { ledger, diversifyFamily: true, quotaSnapshots });
    assert.equal(result.picked.key, "deepseek-1");
    assert.equal(result.rule, "quota-tier");
  }
});

test("classic routing keeps high-remaining long-window leaders instead of triggering quota relief", () => {
  const backend = rank(seats, {
    kind: "backend",
    quotaSnapshots: { "openai-codex": quota(0.86, 0.953), "antigravity-cli": quota(1) },
  });
  assert.equal(backend.picked.key, "sol");
  assert.equal(backend.rule, "quota-tier");
  assert.equal(backend.candidates.find(({ seat }) => seat.key === "sol")?.quota.tier, "healthy");
  assert.equal(backend.steps.some(({ name }) => name === "quota-relief"), false);

  const ui = rank([opus, ...seats], {
    kind: "frontend",
    quotaSnapshots: { anthropic: quota(0.77, 0.861), "antigravity-cli": quota(1), "openai-codex": quota(1) },
  });
  assert.equal(ui.picked.key, "opus");
  assert.equal(ui.rule, "quota-tier");
  assert.equal(ui.candidates.find(({ seat }) => seat.key === "opus")?.quota.tier, "healthy");

  const month = 30 * 24 * 3_600_000;
  const monthly: QuotaSnapshot = { fetchedAt: now, windows: [{ id: "monthly", remaining: 0.88, durationMs: month, resetsAt: now + 0.967 * month }] };
  const researchPick = research([deepseekOne, deepseekTwo], {
    quotaSnapshots: { commandcode: monthly, "commandcode-2": quota(1) },
  });
  assert.equal(researchPick.candidates.find(({ seat }) => seat.key === "deepseek-1")?.quota.tier, "healthy");
});

test("GLM-5.4 standalone ranking never revives disabled seats through soft exclusions", () => {
  const disabled = { agent: "pi", model: "opencode-go/glm-5.4" };
  const coding = { agent: "pi", model: "zai-coding-cn/glm-5.4" };
  assert.equal(rank([disabled, coding], { excludeSeat: "pi:zai-coding-cn/glm-5.4" }).picked.model, coding.model);
  assert.throws(() => rank([disabled]), /zai-coding-cn\/glm-5\.4/);
});

test("GLM-5.4 catalog policy uses the provider first and recognizes bare seat sources", () => {
  for (const model of [
    "opencode-go/glm-5.4", "OpenCode-Go/GLM-5.4-high-fast", "commandcode/zai-org/GLM-5.4",
    "commandcode-2/z-ai/glm-5.4-flash", "COMMANDCODE_alt/zai-org/GLM-5.4-preview",
  ]) {
    const seat = { agent: "zai", model, quotaPool: "zai-coding-cn" };
    assert.equal(isAllowedModelSeat(seat), false, model);
    assert.equal(disallowedSeatError(seat), `GLM-5.4 is disabled on ${model.split("/")[0]}; use zai-coding-cn/glm-5.4 (Coding Plan) instead.`);
  }
  for (const source of [{ agent: "COMMANDCODE" }, { quotaPool: "commandcode_3" }, { channel: "opencode-go" }]) {
    assert.equal(isAllowedModelSeat({ agent: "pi", model: "glm-5.4", ...source }), false);
  }
  for (const model of [
    "zai-coding-cn/glm-5.4", "zai/glm-5.4", "opencode-go/glm-5.3", "opencode-go/glm-5.3-flash",
    "commandcode/zai-org/GLM-5.3", "commandcode/z-ai/glm-5.3-flash", "commandcode/deepseek/deepseek-v4.1-flash",
    "commandcode/meta/muse-ember-1.1", "commandcoder/glm-5.4", "opencode-go/glm-5.40",
  ]) assert.equal(isAllowedModelSeat({ agent: "commandcode", quotaPool: "opencode-go", model }), true, model);
});

test("GLM-5.4 Coding Plan seats use subscription billing", () => {
  for (const provider of ["zai-coding-cn", "zai"]) {
    const seat = normalizeSeat({ agent: "pi", model: `${provider}/glm-5.4` }, DEFAULT_CATALOG);
    assert.equal(seat.billingModel, "subscription");
    assert.equal(seat.quotaPool, provider);
    assert.equal(normalizeSeat({ agent: provider, model: "glm-5.4" }, DEFAULT_CATALOG).billingModel, "subscription");
  }
});
