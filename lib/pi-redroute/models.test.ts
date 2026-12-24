import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_LOCAL_CHAIN,
  DEFAULT_POWER_MODEL,
  collectRedactionSecrets,
  loadRedrouteConfig,
  sanitizeText,
  sanitizeTraceEntry,
} from "./config.ts";
import { DEFAULT_FALLBACK_CHAINS } from "./model-fallback.ts";
import { FLAGSHIP_MODEL_PRIORITY, callModel, inferPiModelVendor, isLocalModelRef, parseModelRef, resolveCloudCandidates } from "./models.ts";
import { GROK, LOCAL1, LOCAL2, NEON, OPUS, SOL, createMockRegistry, ctxFor, testConfig } from "./test-fixtures.ts";
import type { RedrouteTraceEntry } from "./types.ts";

const HERMETIC_ENV = { HOME: "/nonexistent/pi-redroute-test-home" };

test("config defaults derive cloud seats, turn auto mode on, and keep the legacy local chain and power model", () => {
  assert.deepEqual(loadRedrouteConfig(HERMETIC_ENV), {
    cloudChain: null, localChain: [...DEFAULT_LOCAL_CHAIN], powerModel: DEFAULT_POWER_MODEL,
    autoMode: true, fallbackChains: DEFAULT_FALLBACK_CHAINS, refusalThreshold: 0.65, configPath: undefined,
  });
  assert.deepEqual(DEFAULT_LOCAL_CHAIN, ["server123/qwen4-35b-uncensored", "colab-g4/qwen3.8-27b-uncensored"]);
  assert.equal(DEFAULT_POWER_MODEL, "commandcode/deepseek/deepseek-v4-pro");
});

test("REDROUTE_CLOUD accepts a list, none/off, or blank", () => {
  assert.deepEqual(loadRedrouteConfig({ ...HERMETIC_ENV, REDROUTE_CLOUD: ` ${NEON}, ${SOL},,${NEON} ` }).cloudChain, [NEON, SOL]);
  for (const off of ["none", "off", "NONE", " Off "]) assert.deepEqual(loadRedrouteConfig({ ...HERMETIC_ENV, REDROUTE_CLOUD: off }).cloudChain, [], off);
  assert.equal(loadRedrouteConfig({ ...HERMETIC_ENV, REDROUTE_CLOUD: "   " }).cloudChain, null);
});

test("local chain, power model, auto mode, threshold, and config path parse from the environment", () => {
  const config = loadRedrouteConfig({
    ...HERMETIC_ENV,
    REDROUTE_LOCAL: " ollama/llama-uncensored , vllm/x ", REDROUTE_POWER: " openrouter/deepseek/deepseek-v4-pro ",
    REDROUTE_AUTO: "1", REDROUTE_REFUSAL_THRESHOLD: "0.8", JEV_CONFIG_PATH: "/tmp/jev.json",
  });
  assert.deepEqual(config.localChain, ["ollama/llama-uncensored", "vllm/x"]);
  assert.equal(config.powerModel, "openrouter/deepseek/deepseek-v4-pro");
  assert.equal(config.autoMode, true);
  assert.equal(config.refusalThreshold, 0.8);
  assert.equal(config.configPath, "/tmp/jev.json");
  assert.deepEqual(loadRedrouteConfig({ ...HERMETIC_ENV, REDROUTE_LOCAL: " , " }).localChain, [...DEFAULT_LOCAL_CHAIN]);
  for (const flag of ["0", "false", " OFF ", "no"]) assert.equal(loadRedrouteConfig({ ...HERMETIC_ENV, REDROUTE_AUTO: flag }).autoMode, false, flag);
  for (const flag of ["1", "true", "on", "yes", "", "maybe"]) assert.equal(loadRedrouteConfig({ ...HERMETIC_ENV, REDROUTE_AUTO: flag }).autoMode, true, flag);
  assert.equal(loadRedrouteConfig({ ...HERMETIC_ENV, REDROUTE_REFUSAL_THRESHOLD: "1" }).refusalThreshold, 1);
  for (const bad of ["0", "-0.2", "1.5", "abc", "NaN", "Infinity"]) {
    assert.equal(loadRedrouteConfig({ ...HERMETIC_ENV, REDROUTE_REFUSAL_THRESHOLD: bad }).refusalThreshold, 0.65, bad);
  }
});

test("model refs split on the first slash", () => {
  assert.deepEqual(parseModelRef(DEFAULT_POWER_MODEL), { provider: "commandcode", modelId: "deepseek/deepseek-v4-pro" });
  assert.deepEqual(parseModelRef(SOL), { provider: "openai-codex", modelId: "gpt-6.2-sol" });
  for (const bad of ["noslash", "/model", "provider/"]) assert.equal(parseModelRef(bad), null, bad);
});

test("local models are recognized by chain, provider, or uncensored id", () => {
  assert.ok(isLocalModelRef(LOCAL1));
  assert.ok(isLocalModelRef("custom/private", ["custom/private"]));
  assert.ok(isLocalModelRef("mac-studio/DeepSeek-V4.1-Flash-1214-DERISKED"), "local without being in localChain");
  for (const ref of ["dgx-spark/qwen", "ollama/llama4", "LMStudio/x", "vllm/x", "local/x", "openrouter/vendor/model-uncensored"]) {
    assert.ok(isLocalModelRef(ref), ref);
  }
  for (const ref of [OPUS, NEON, SOL, DEFAULT_POWER_MODEL]) assert.equal(isLocalModelRef(ref), false, ref);
});

test("vendors come from the model family, across direct providers and aggregators", () => {
  const cases: Record<string, string> = {
    [OPUS]: "anthropic", "devin/claude-opus-5.6": "anthropic", "antigravity/claude-opus-5-6": "anthropic",
    "anthropic/claude-opus-5-5": "anthropic", "devin/claude-opus-5.5": "anthropic", "anthropic/claude-opus-6-0": "anthropic",
    "anthropic/opus": "anthropic", "anthropic/sonnet": "anthropic", "anthropic/claude-sonnet-5-6": "anthropic",
    [NEON]: "google", "devin/gemini-4-neon": "google", "antigravity/gemini-4-neon-xhigh": "google",
    [SOL]: "openai", "devin/gpt-6.2-sol": "openai",
    [DEFAULT_POWER_MODEL]: "deepseek", "openrouter/deepseek/deepseek-v4.1-flash": "deepseek",
    [GROK]: "xai", [LOCAL1]: "local", [LOCAL2]: "local",
  };
  for (const [ref, vendor] of Object.entries(cases)) assert.equal(inferPiModelVendor(ref), vendor, ref);
});

test("derived cloud seats skip the current and local models and put other vendors first", () => {
  const { registry } = createMockRegistry({
    available: [OPUS, "anthropic/claude-sonnet-5-5", NEON, SOL, LOCAL1, LOCAL2, "ollama/claude-opus-5-6"],
  });
  assert.deepEqual(resolveCloudCandidates({ modelRegistry: registry }, testConfig(), OPUS), [NEON, SOL, "anthropic/claude-sonnet-5-5"]);
  assert.deepEqual(resolveCloudCandidates({ modelRegistry: registry }, testConfig(), NEON), [OPUS, SOL]);
  assert.deepEqual(resolveCloudCandidates({ modelRegistry: registry }, testConfig(), null), [NEON, OPUS, SOL]);
});

test("derived cloud seats work through an aggregator such as devin", () => {
  const { registry } = createMockRegistry({ available: ["devin/claude-opus-5.6", "devin/gemini-4-neon", "devin/gpt-6.2-sol"] });
  assert.deepEqual(
    resolveCloudCandidates({ modelRegistry: registry }, testConfig(), "devin/claude-opus-5.6"),
    ["devin/gemini-4-neon", "devin/gpt-6.2-sol"],
  );
});

test("FLAGSHIP_MODEL_PRIORITY and cloud derivation rank claude-opus and claude-sonnet families by descending version", () => {
  const rankOf = (model: string) => FLAGSHIP_MODEL_PRIORITY.indexOf(model);
  assert.ok(rankOf("gemini-4-neon") >= 0);
  assert.ok(rankOf("gemini-4-neon") < rankOf("claude-opus"));
  assert.ok(rankOf("claude-opus") < rankOf("gpt-6.2-sol"));
  assert.ok(rankOf("gpt-6.2-sol") < rankOf("claude-fable-5-2"));
  assert.ok(rankOf("claude-fable-5-2") < rankOf("claude-sonnet"));

  const direct = createMockRegistry({ available: ["anthropic/claude-opus-5-5", SOL, OPUS] });
  assert.deepEqual(resolveCloudCandidates({ modelRegistry: direct.registry }, testConfig(), NEON), [OPUS, SOL]);

  const futureOpus = createMockRegistry({
    available: ["anthropic/claude-opus-5-5", OPUS, "anthropic/claude-opus-6-0", SOL],
  });
  assert.deepEqual(
    resolveCloudCandidates({ modelRegistry: futureOpus.registry }, testConfig(), NEON),
    ["anthropic/claude-opus-6-0", SOL],
  );

  const legacyOpus = createMockRegistry({
    available: ["anthropic/claude-opus-4.8", "anthropic/claude-opus-5", "anthropic/claude-opus-5-5", SOL],
  });
  assert.deepEqual(
    resolveCloudCandidates({ modelRegistry: legacyOpus.registry }, testConfig(), NEON),
    ["anthropic/claude-opus-5-5", SOL],
  );

  const aggregator = createMockRegistry({ available: ["devin/claude-opus-5.5", "devin/gpt-6.2-sol", "devin/claude-opus-5.6"] });
  assert.deepEqual(
    resolveCloudCandidates({ modelRegistry: aggregator.registry }, testConfig(), "devin/gemini-4-neon"),
    ["devin/claude-opus-5.6", "devin/gpt-6.2-sol"],
  );

  const sameVersionDirectWins = createMockRegistry({ available: ["devin/claude-opus-5.6", OPUS] });
  assert.deepEqual(resolveCloudCandidates({ modelRegistry: sameVersionDirectWins.registry }, testConfig(), NEON), [OPUS]);

  const newerVersionWinsOverProvider = createMockRegistry({ available: [OPUS, "devin/claude-opus-6.0"] });
  assert.deepEqual(
    resolveCloudCandidates({ modelRegistry: newerVersionWinsOverProvider.registry }, testConfig(), NEON),
    ["devin/claude-opus-6.0"],
  );

  const sonnet = createMockRegistry({
    available: [OPUS, "anthropic/claude-sonnet-5-5", "anthropic/claude-sonnet-5-6", NEON, SOL],
  });
  assert.deepEqual(
    resolveCloudCandidates({ modelRegistry: sonnet.registry }, testConfig(), OPUS),
    [NEON, SOL, "anthropic/claude-sonnet-5-6"],
  );

  const futureSonnet = createMockRegistry({
    available: [OPUS, "anthropic/claude-sonnet-5-5", "anthropic/claude-sonnet-5-6", "anthropic/claude-sonnet-5-7", NEON, SOL],
  });
  assert.deepEqual(
    resolveCloudCandidates({ modelRegistry: futureSonnet.registry }, testConfig(), OPUS),
    [NEON, SOL, "anthropic/claude-sonnet-5-7"],
  );
});

test("derivation prefers flagships and direct providers, and drops unranked models", () => {
  const { registry } = createMockRegistry({
    available: [
      "devin/gemini-4-neon", "google/gemini-4-hydrogen", "google/gemini-4-neon",
      "openrouter/openai/gpt-6.2-sol", "openai/gpt-6.2-sol", "openai/gpt-6.1-terra",
      "commandcode/deepseek/deepseek-v4-pro", "openrouter/deepseek/deepseek-v4.1-flash", "acme/unknown-model",
    ],
  });
  assert.deepEqual(
    resolveCloudCandidates({ modelRegistry: registry }, testConfig(), OPUS),
    ["google/gemini-4-neon", "openai/gpt-6.2-sol", "commandcode/deepseek/deepseek-v4-pro"],
  );
});

test("derivation tolerates a registry without getAvailable", () => {
  const { registry } = createMockRegistry();
  const { getAvailable: _drop, ...bare } = registry;
  assert.deepEqual(resolveCloudCandidates({ modelRegistry: bare }, testConfig(), OPUS), []);
});

test("an explicit cloud list is deduplicated, filtered, and reordered by vendor only", () => {
  const { registry } = createMockRegistry({ available: [NEON, SOL] });
  const config = testConfig({ cloudChain: ["anthropic/claude-fable-5-2", NEON, NEON, LOCAL1, OPUS, GROK, "ollama/x"] });
  assert.deepEqual(resolveCloudCandidates({ modelRegistry: registry }, config, OPUS), [NEON, GROK, "anthropic/claude-fable-5-2"]);
  assert.deepEqual(resolveCloudCandidates({ modelRegistry: registry }, testConfig({ cloudChain: [] }), OPUS), []);
});

test("callModel finds nested refs and rejects missing models, errors, and empty replies", async () => {
  const { registry, calls } = createMockRegistry({
    replies: {
      [DEFAULT_POWER_MODEL]: "decomposed",
      [NEON]: { role: "assistant", content: [], stopReason: "error", errorMessage: "HTTP 500" },
      [SOL]: { role: "assistant", content: [{ type: "text", text: "  " }], stopReason: "stop" },
    },
  });
  const ctx = { modelRegistry: registry };
  assert.equal(await callModel(ctx, DEFAULT_POWER_MODEL, "sys", "question"), "decomposed");
  assert.deepEqual(calls[0], { ref: DEFAULT_POWER_MODEL, systemPrompt: "sys", userText: "question" });
  await assert.rejects(callModel(ctx, "missing/model", "sys", "q"), /模型未找到或未启用: missing\/model/);
  await assert.rejects(callModel(ctx, "noslash", "sys", "q"), /provider\/model/);
  await assert.rejects(callModel(ctx, NEON, "sys", "q"), /返回 error: HTTP 500/);
  await assert.rejects(callModel(ctx, SOL, "sys", "q"), /返回空文本/);
});

const SECRET = "judge-key-0123456789";

test("sanitizeText scrubs known secrets and common credential shapes", () => {
  const raw = [
    `key ${SECRET} and ${encodeURIComponent(SECRET)}`,
    "x-api-key: abcdef0123456789", "Authorization: Bearer abc.def.ghi", "authorization=\"Basic Zm9vOmJhcg==\"",
    "url?api_key=abc123secret&x=1", "token=tok_live_998877", "access_token: \"zzz-111\"",
    "sk-ant-api03-abcdefghijklmnop", "ghp_abcdefghijklmnopqrstuvwxyz0123", "github_pat_11ABCDEFG0123456789_abcdefghij",
    "AIzaSyA1234567890abcdefghijklmnopqrstu",
  ].join("\n");
  const safe = sanitizeText(raw, [SECRET]);
  for (const leaked of [
    SECRET, "abcdef0123456789", "abc.def.ghi", "Zm9vOmJhcg==", "abc123secret", "tok_live_998877", "zzz-111",
    "sk-ant-api03", "ghp_abcdef", "github_pat_11", "AIzaSyA123",
  ]) {
    assert.equal(safe.includes(leaked), false, leaked);
  }
  assert.match(safe, /x-api-key: \[REDACTED\]/);
  assert.match(safe, /url\?api_key=\[REDACTED\]&x=1/);
  assert.equal(sanitizeText("max_tokens=100 and tokens=5 stay", []), "max_tokens=100 and tokens=5 stay");
});

test("sanitizeText redacts before it truncates", () => {
  const text = `${"x".repeat(190)}${SECRET}`;
  const safe = sanitizeText(text, [SECRET], 200);
  assert.equal(safe.length, 200);
  assert.equal(safe.includes(SECRET.slice(0, 10)), false);
});

test("sanitizeTraceEntry bounds the question and excerpts and scrubs every step", () => {
  const entry: RedrouteTraceEntry = {
    at: 1, trigger: "auto", question: `${SECRET} ${"q".repeat(600)}`, mode: "refusal", route: "failed",
    steps: [{ stage: "cloud", hop: 1, model: NEON, verdict: "error", excerpt: `x-api-key: ${SECRET} ${"e".repeat(400)}` }],
  };
  const safe = sanitizeTraceEntry(entry, [SECRET]);
  assert.equal(JSON.stringify(safe).includes(SECRET), false);
  assert.ok(safe.question.length <= 400);
  assert.ok(safe.steps[0].excerpt.length <= 200);
  assert.equal(safe.steps[0].hop, 1);
  assert.equal(entry.question.includes(SECRET), true, "input is not mutated");
});

test("collectRedactionSecrets gathers judge and environment keys without throwing", () => {
  const env = { ...HERMETIC_ENV, MY_JUDGE_KEY: "expanded-key-123", COMMANDCODE_API_KEY: "commandcode-key-456" };
  const secrets = collectRedactionSecrets({
    env,
    judges: [
      { name: "judge", url: "https://judge.example/v1/systemone", model: "m", apiKey: "${MY_JUDGE_KEY}" },
      { name: "broken", url: "not a url", model: "m", apiKey: "broken-url-key-789" },
      { name: "tiny", url: "https://judge.example", model: "m", apiKey: "abc" },
    ],
  });
  assert.deepEqual(secrets.sort(), ["broken-url-key-789", "commandcode-key-456", "expanded-key-123"]);
  assert.deepEqual(collectRedactionSecrets({ env: HERMETIC_ENV }), []);
  assert.deepEqual(collectRedactionSecrets({ env: HERMETIC_ENV, configPath: "/nonexistent/jev.json" }), []);
});

test("the Bot allowlist keeps its order for every primary", () => {
  const ember = "commandcode/meta/muse-ember-1.1";
  const flash = "commandcode/deepseek/deepseek-v4.1-flash";
  assert.deepEqual([ember, flash].map((ref) => inferPiModelVendor(ref)), ["meta", "deepseek"]);
  const { registry } = createMockRegistry({ available: [OPUS, NEON, ember, flash] });
  const walk = (current: string) => resolveCloudCandidates(ctxFor(registry), testConfig({ cloudChain: [ember, flash] }), current);
  for (const current of ["google-ai-ultra/gemini-4-neon", "openai-codex/gpt-6.3-astra", "opencode-go/deepseek-v4.1-flash"]) {
    assert.deepEqual(walk(current), [ember, flash], current);
  }
  assert.deepEqual(walk(ember), [flash]);
  assert.deepEqual(walk(flash), [ember]);
});

test("GLM-5.4 discovery prefers Coding Plan, then zai, and excludes disabled providers even without either", () => {
  const coding = "zai-coding-cn/glm-5.4";
  const zai = "zai/glm-5.4";
  const other = "openrouter/z-ai/glm-5.4";
  const blocked = ["opencode-go/glm-5.4", "commandcode/zai-org/GLM-5.4", "CommandCode_2/z-ai/glm-5.4-high"];
  const derive = (...refs: string[]) =>
    resolveCloudCandidates(ctxFor(createMockRegistry({ available: [...blocked, ...refs] }).registry), testConfig(), OPUS);
  assert.deepEqual(derive(), []);
  assert.deepEqual(derive(other, zai), [zai]);
  assert.deepEqual(derive(other, zai, coding), [coding]);
  const allowed = [coding, "opencode-go/glm-5.3", "commandcode/z-ai/glm-5.3-flash"];
  const config = testConfig({ cloudChain: [...blocked, "opencode-go/glm-5.4:high", ...allowed] });
  assert.deepEqual(resolveCloudCandidates(ctxFor(createMockRegistry().registry), config, OPUS), allowed);
});

test("GLM-5.4 callModel rejects disabled refs before registry lookup or completion", async () => {
  const blocked = ["opencode-go/glm-5.4", "commandcode/zai-org/GLM-5.4", "CommandCode-2/z-ai/GLM-5.4-flash"];
  const allowed = ["zai-coding-cn/glm-5.4", "commandcode/zai-org/GLM-5.3"];
  const mock = createMockRegistry({ available: [...blocked, ...allowed] });
  const lookups: string[] = [];
  const ctx = ctxFor({ ...mock.registry, find(provider, id) {
    lookups.push(provider);
    return mock.registry.find(provider, id);
  } });
  for (const ref of blocked) {
    await assert.rejects(callModel(ctx, ref, "sys", "q"), {
      message: `GLM-5.4 is disabled on ${ref.split("/")[0]}; use zai-coding-cn/glm-5.4 (Coding Plan) instead.`,
    });
  }
  assert.deepEqual(lookups, []);
  for (const ref of allowed) await callModel(ctx, ref, "sys", "q");
  assert.deepEqual(mock.refs(), allowed);
});

test("GLM-5.4 callModel rechecks the model resolved by a registry alias", async () => {
  const mock = createMockRegistry();
  const ctx = ctxFor({ ...mock.registry, find: () => ({ provider: "commandcode-2", id: "zai-org/GLM-5.4" }) });
  await assert.rejects(callModel(ctx, "alias/default", "sys", "q"), /disabled on commandcode-2/);
  assert.deepEqual(mock.refs(), []);
});
