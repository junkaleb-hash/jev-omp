import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadRedrouteConfig } from "./config.ts";
import {
  DEFAULT_FALLBACK_CHAINS,
  isRateLimitError,
  loadFallbackSettings,
  parseFallbackSettings,
  resolveFallbackChain,
  stripThinkingSuffix,
} from "./model-fallback.ts";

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
