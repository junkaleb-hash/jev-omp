import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_LOCAL_CHAIN, DEFAULT_POWER_MODEL, loadRedrouteConfig } from "./config.ts";
import {
  DEFAULT_FALLBACK_CHAINS,
  isRateLimitError,
  loadCwdOverrides,
  loadFallbackSettings,
  parseCwdOverrides,
  parseFallbackSettings,
  resolveFallbackChain,
  stripThinkingSuffix,
} from "./model-fallback.ts";
import { cwdWith } from "./test-fixtures.ts";

test("rate-limit errors are recognized without matching ordinary transport or auth failures", () => {
  for (const error of [
    "429 Too Many Requests", "HTTP 429", "Rate limit reached for gpt-6.2-sol", "rate_limit_error", "You exceeded your current quota",
    "commandcode quota exceeded. Earliest reset 2026-12-21T23:00:00.000Z (in 600s).", "usage limit reached", "RESOURCE_EXHAUSTED",
    "529 Overloaded", "overloaded_error", "The model is at capacity, try again later",
  ]) assert.equal(isRateLimitError(error), true, error);
  for (const error of [undefined, "", "read ECONNRESET", "socket hang up", "401 invalid api key", "context_length_exceeded", "HTTP 503"]) {
    assert.equal(isRateLimitError(error), false, String(error));
  }
});

test("thinking suffixes are stripped but model tags stay", () => {
  assert.equal(stripThinkingSuffix(" openai-codex/gpt-6.3-astra:high "), "openai-codex/gpt-6.3-astra");
  assert.equal(stripThinkingSuffix("anthropic/claude-opus-5-6:AUTO"), "anthropic/claude-opus-5-6");
  assert.equal(stripThinkingSuffix("ollama/qwen3:8b"), "ollama/qwen3:8b");
});

test("built-in chains cover the daily seats, including the Muse Ember explore seat", () => {
  const chain = (ref: string) => resolveFallbackChain(DEFAULT_FALLBACK_CHAINS, ref);
  assert.deepEqual(chain("commandcode/meta/muse-ember-1.1"), ["opencode-go/deepseek-v4.1-flash"]);
  assert.deepEqual(chain("commandcode/meta/muse-ember-1.1:max"), ["opencode-go/deepseek-v4.1-flash"]);
  assert.deepEqual(chain("commandcode/deepseek/deepseek-v4.1-flash"), ["opencode-go/deepseek-v4.1-flash"]);
  assert.deepEqual(chain("anthropic/claude-fable-5-2"), ["openai-codex/gpt-6.3-astra"]);
  assert.deepEqual(chain("anthropic/claude-opus-5-6:high"), ["openai-codex/gpt-6.2-sol"]);
  assert.deepEqual(chain("anthropic/claude-opus-5-5:high"), ["openai-codex/gpt-6.2-sol"]);
  assert.deepEqual(chain("anthropic/claude-opus-5-5"), ["openai-codex/gpt-6.2-sol"]);
  assert.deepEqual(chain("anthropic/claude-opus-6-0:high"), ["openai-codex/gpt-6.2-sol"]);
  assert.deepEqual(chain("anthropic/claude-sonnet-5-5"), ["openai-codex/gpt-6.1-sol"]);
  assert.deepEqual(chain("anthropic/claude-sonnet-5-6:high"), ["openai-codex/gpt-6.1-sol"]);
  assert.deepEqual(chain("anthropic/claude-sonnet-6-0"), ["openai-codex/gpt-6.1-sol"]);
  assert.deepEqual(chain("anthropic/claude-haiku-5-5"), ["openai-codex/gpt-6.1-terra"]);
  assert.deepEqual(chain("zhipu/glm-5.3"), ["zhipu-2/glm-5.3"]);
  assert.deepEqual(chain("zhipu/glm-5.3-flash"), ["zhipu-2/glm-5.3-flash"]);
  assert.deepEqual(chain("openai-codex/gpt-6.2-sol"), [], "codex opts out");
  assert.equal(chain("google/gemini-4-neon"), null, "no entry falls back to derived candidates");
});

test("an exact key beats the longest wildcard, and wildcard values keep the bare model id", () => {
  const chains = {
    "openrouter/*": ["a/fallback"],
    "openrouter/google/*": ["google/*", "vertex/*:low"],
    "openrouter/google/gemini-4-neon:high": ["anthropic/claude-opus-5-6:max", "anthropic/claude-opus-5-6"],
  };
  assert.deepEqual(resolveFallbackChain(chains, "openrouter/google/gemini-4-neon"), ["anthropic/claude-opus-5-6"]);
  assert.deepEqual(resolveFallbackChain(chains, "openrouter/google/gemini-4-carbon"), ["google/gemini-4-carbon", "vertex/gemini-4-carbon"]);
  assert.deepEqual(resolveFallbackChain(chains, "openrouter/xai/grok-4.7"), ["a/fallback"]);
  assert.equal(resolveFallbackChain(chains, "openrouterx/model"), null);
});

test("prefix wildcards match model families while yielding to exact keys and beating provider wildcards", () => {
  const chains = {
    "anthropic/*": ["google/gemini-4-neon"],
    "anthropic/claude-opus-*": ["openai-codex/gpt-6.2-sol"],
    "anthropic/claude-opus-5-5": ["openai-codex/gpt-6.3-astra"],
    "anthropic/claude-sonnet-*": ["openai-codex/gpt-6.1-sol"],
  };
  assert.deepEqual(resolveFallbackChain(chains, "anthropic/claude-opus-5-5:high"), ["openai-codex/gpt-6.3-astra"]);
  assert.deepEqual(resolveFallbackChain(chains, "anthropic/claude-opus-5-6:high"), ["openai-codex/gpt-6.2-sol"]);
  assert.deepEqual(resolveFallbackChain(chains, "anthropic/claude-opus-6-0"), ["openai-codex/gpt-6.2-sol"]);
  assert.deepEqual(resolveFallbackChain(chains, "anthropic/claude-sonnet-5-5"), ["openai-codex/gpt-6.1-sol"]);
  assert.deepEqual(resolveFallbackChain(chains, "anthropic/claude-sonnet-5-6:high"), ["openai-codex/gpt-6.1-sol"]);
  assert.deepEqual(resolveFallbackChain(chains, "anthropic/claude-fable-5-2"), ["google/gemini-4-neon"]);
});

test("settings keep only well-formed fields", () => {
  assert.deepEqual(parseFallbackSettings(null), {});
  assert.deepEqual(parseFallbackSettings([]), {});
  assert.deepEqual(parseFallbackSettings({
    modelFallback: "no", localChain: [" local/a ", ""],
    fallbackChains: { "a/b": [" c/d ", ""], "e/f": "g/h", "i/j": [1], " ": ["x/y"], "k/*": [] },
  }), { localChain: ["local/a"], fallbackChains: { "a/b": ["c/d"], "k/*": [] } });
  assert.deepEqual(parseFallbackSettings({ modelFallback: false, localChain: [] }), { modelFallback: false });
});

test("pi-fallback.json wins over built-in defaults, and OMP's config.yml is no longer read", (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-fallback-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home };
  assert.deepEqual(loadFallbackSettings(env), {});
  assert.equal(loadRedrouteConfig(env).fallbackChains, DEFAULT_FALLBACK_CHAINS);

  // Wave 3 deletes ~/.omp; a leftover retry block there must not change anything.
  mkdirSync(join(home, ".omp", "agent"), { recursive: true });
  writeFileSync(join(home, ".omp", "agent", "config.yml"), "retry:\n  modelFallback: false\n  fallbackChains:\n    zhipu/glm-5.3: []\n");
  assert.deepEqual(loadFallbackSettings(env), {});
  const defaults = loadRedrouteConfig(env);
  assert.equal(defaults.autoMode, true);
  assert.equal(defaults.fallbackChains, DEFAULT_FALLBACK_CHAINS);

  mkdirSync(join(home, ".config", "jev"), { recursive: true });
  const jsonPath = join(home, ".config", "jev", "pi-fallback.json");
  writeFileSync(jsonPath, JSON.stringify({ fallbackChains: { "zhipu/*": ["zhipu-2/*"] }, localChain: ["ollama/qwen3:8b"] }));
  const pi = loadRedrouteConfig(env);
  assert.equal(pi.autoMode, true);
  assert.deepEqual(pi.localChain, ["ollama/qwen3:8b"]);
  assert.deepEqual(resolveFallbackChain(pi.fallbackChains, "zhipu/glm-5.3"), ["zhipu-2/glm-5.3"]);
  assert.deepEqual(loadRedrouteConfig({ ...env, REDROUTE_LOCAL: "vllm/x" }).localChain, ["vllm/x"]);

  const explicit = join(home, "explicit.json");
  writeFileSync(explicit, "{ not json");
  assert.deepEqual(loadFallbackSettings({ ...env, PI_FALLBACK_CONFIG: explicit }), {}, "a broken file falls back to defaults");
  assert.deepEqual(loadFallbackSettings({ ...env, XDG_CONFIG_HOME: join(home, "absent") }), {}, "XDG_CONFIG_HOME moves the file");
});

test("cwd overrides keep only well-formed fields", () => {
  const full = {
    cloudChain: ["c/one", "c/two"], localChain: ["l/one"], powerModel: "p/one", modelFallback: false,
    fallbackChains: { "a/*": ["b/c"] }, refusalThreshold: 0.8,
  };
  assert.deepEqual(parseCwdOverrides({ ...full, unknown: 1 }), full);
  assert.deepEqual(parseCwdOverrides({ cloudChain: [], refusalThreshold: 1 }), { cloudChain: [], refusalThreshold: 1 });
  assert.deepEqual(parseCwdOverrides({
    cloudChain: null, localChain: [], powerModel: "  ", modelFallback: "no", fallbackChains: [], refusalThreshold: 0,
  }), {});
  assert.deepEqual(parseCwdOverrides({ cloudChain: "c/one", localChain: [1], powerModel: 7, refusalThreshold: "0.5" }), {});
  for (const bad of [-1, 1.01]) assert.deepEqual(parseCwdOverrides({ refusalThreshold: bad }), {}, String(bad));
  for (const raw of [null, [], "text", 3]) assert.deepEqual(parseCwdOverrides(raw), {}, JSON.stringify(raw));
});

test("each field resolves env, then .pi/redroute.json, then pi-fallback.json, then defaults", (t) => {
  const home = cwdWith(t);
  const env = { HOME: home };
  const cwd = cwdWith(t, {
    cloudChain: ["cwd/cloud"], localChain: ["cwd/local"], powerModel: "cwd/power", modelFallback: false, refusalThreshold: 0.8,
  });
  const bare = cwdWith(t);
  const pick = ({ cloudChain, localChain, powerModel, autoMode, refusalThreshold }: ReturnType<typeof loadRedrouteConfig>) =>
    [cloudChain, localChain, powerModel, autoMode, refusalThreshold];

  assert.deepEqual(pick(loadRedrouteConfig(env, bare)), [null, [...DEFAULT_LOCAL_CHAIN], DEFAULT_POWER_MODEL, true, 0.65]);
  mkdirSync(join(home, ".config", "jev"), { recursive: true });
  writeFileSync(join(home, ".config", "jev", "pi-fallback.json"), JSON.stringify({
    modelFallback: true, localChain: ["global/local"], fallbackChains: { "a/*": ["global/chain"] },
    cloudChain: ["ignored/here"], powerModel: "ignored/here", refusalThreshold: 0.1,
  }));
  assert.deepEqual(pick(loadRedrouteConfig(env, bare)), [null, ["global/local"], DEFAULT_POWER_MODEL, true, 0.65], "global file keeps its own fields only");
  assert.deepEqual(loadRedrouteConfig(env, bare).fallbackChains, { "a/*": ["global/chain"] });
  assert.deepEqual(pick(loadRedrouteConfig(env, cwd)), [["cwd/cloud"], ["cwd/local"], "cwd/power", false, 0.8]);
  assert.deepEqual(pick(loadRedrouteConfig({
    ...env, REDROUTE_CLOUD: "env/cloud", REDROUTE_LOCAL: "env/local", REDROUTE_POWER: "env/power", REDROUTE_AUTO: "1",
    REDROUTE_REFUSAL_THRESHOLD: "0.4",
  }, cwd)), [["env/cloud"], ["env/local"], "env/power", true, 0.4]);
  assert.equal(loadRedrouteConfig({ ...env, REDROUTE_REFUSAL_THRESHOLD: "2" }, cwd).refusalThreshold, 0.8, "an invalid env value does not count");

  const partial = cwdWith(t, { powerModel: "cwd/power" });
  assert.deepEqual(pick(loadRedrouteConfig(env, partial)), [null, ["global/local"], "cwd/power", true, 0.65], "absent fields defer");
  assert.deepEqual(loadRedrouteConfig(env, partial).fallbackChains, { "a/*": ["global/chain"] });
});

test("a cloud allowlist hides the fallbackChains of lower layers only", (t) => {
  const env = { HOME: cwdWith(t) };
  const chains = { "a/*": ["cwd/chain"] };
  const listed = cwdWith(t, { cloudChain: ["cwd/cloud"] });
  const both = cwdWith(t, { cloudChain: ["cwd/cloud"], fallbackChains: chains });
  const chainsOnly = cwdWith(t, { fallbackChains: chains });
  assert.deepEqual(loadRedrouteConfig(env, listed).fallbackChains, {});
  assert.deepEqual(loadRedrouteConfig(env, both).fallbackChains, chains, "the same file may still set its own 429 chains");
  assert.deepEqual(loadRedrouteConfig(env, chainsOnly).fallbackChains, chains);
  assert.deepEqual(loadRedrouteConfig({ ...env, REDROUTE_CLOUD: "env/cloud" }, both).fallbackChains, {}, "an env allowlist beats file chains");
  assert.equal(loadRedrouteConfig(env, cwdWith(t, { cloudChain: null })).fallbackChains, DEFAULT_FALLBACK_CHAINS);
});

test("a missing, broken, or unreadable .pi/redroute.json never throws and changes nothing", (t) => {
  const env = { HOME: cwdWith(t) };
  const baseline = loadRedrouteConfig(env, cwdWith(t));
  for (const content of ["", "{ not json", "null", "[]", '"text"']) {
    const cwd = cwdWith(t, content);
    assert.deepEqual(loadCwdOverrides(cwd), {}, content);
    assert.deepEqual(loadRedrouteConfig(env, cwd), baseline, content);
  }
  const directory = cwdWith(t);
  mkdirSync(join(directory, ".pi", "redroute.json"), { recursive: true });
  assert.deepEqual(loadCwdOverrides(directory), {});
  assert.deepEqual(loadCwdOverrides(join(directory, "absent")), {});
});

test("GLM-5.4 fallback filters explicit and expanded wildcard targets without reopening an empty chain", () => {
  const chains = {
    "source/*": ["opencode-go/*", "CommandCode_2/zai-org/*:high", "zai-coding-cn/*"],
    "source/exact": ["commandcode/zai-org/GLM-5.4:high", "opencode-go/glm-5.4-flash"],
  };
  assert.deepEqual(resolveFallbackChain(chains, "source/glm-5.4:max"), ["zai-coding-cn/glm-5.4"]);
  assert.deepEqual(resolveFallbackChain(chains, "source/exact"), []);
  assert.deepEqual(resolveFallbackChain(chains, "source/glm-5.3"), [
    "opencode-go/glm-5.3", "CommandCode_2/zai-org/glm-5.3", "zai-coding-cn/glm-5.3",
  ]);
});
