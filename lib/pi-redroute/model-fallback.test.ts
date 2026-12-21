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
  readOmpRetrySettings,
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
  assert.equal(stripThinkingSuffix("anthropic/claude-opus-5-5:AUTO"), "anthropic/claude-opus-5-5");
  assert.equal(stripThinkingSuffix("ollama/qwen3:8b"), "ollama/qwen3:8b");
});

test("built-in chains match the OMP chains in daily use", () => {
  const chain = (ref: string) => resolveFallbackChain(DEFAULT_FALLBACK_CHAINS, ref);
  assert.deepEqual(chain("commandcode/deepseek/deepseek-v4.1-flash"), ["opencode-go/deepseek-v4.1-flash"]);
  assert.deepEqual(chain("anthropic/claude-fable-5-2"), ["openai-codex/gpt-6.3-astra"]);
  assert.deepEqual(chain("anthropic/claude-opus-5-5:high"), ["openai-codex/gpt-6.2-sol"]);
  assert.deepEqual(chain("anthropic/claude-sonnet-5-5"), ["openai-codex/gpt-6.1-sol"]);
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
    "openrouter/google/gemini-4-neon:high": ["anthropic/claude-opus-5-5:max", "anthropic/claude-opus-5-5"],
  };
  assert.deepEqual(resolveFallbackChain(chains, "openrouter/google/gemini-4-neon"), ["anthropic/claude-opus-5-5"]);
  assert.deepEqual(resolveFallbackChain(chains, "openrouter/google/gemini-4-carbon"), ["google/gemini-4-carbon", "vertex/gemini-4-carbon"]);
  assert.deepEqual(resolveFallbackChain(chains, "openrouter/xai/grok-4.7"), ["a/fallback"]);
  assert.equal(resolveFallbackChain(chains, "openrouterx/model"), null);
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

const OMP_CONFIG = `# OMP agent settings
browser:
  relay: true
retry:
  maxRetries: 3 # inline comment
  modelFallback: false
  fallbackChains:
    commandcode/deepseek/deepseek-v4.1-flash:
      - opencode-go/deepseek-v4.1-flash
    "anthropic/claude-opus-5-5":
      - 'openai-codex/gpt-6.2-sol:high' # keep effort
      - openai-codex/gpt-6.3-astra
    anthropic/claude-fable-5-2: ["openai-codex/gpt-6.3-astra", zhipu/glm-5.3]
    openai-codex/*: []
    dangling/key:
  fallbackOn: any
computer:
  enabled: true
`;

test("the OMP reader takes retry.modelFallback and retry.fallbackChains and nothing else", () => {
  const expected = {
    modelFallback: false,
    fallbackChains: {
      "commandcode/deepseek/deepseek-v4.1-flash": ["opencode-go/deepseek-v4.1-flash"],
      "anthropic/claude-opus-5-5": ["openai-codex/gpt-6.2-sol:high", "openai-codex/gpt-6.3-astra"],
      "anthropic/claude-fable-5-2": ["openai-codex/gpt-6.3-astra", "zhipu/glm-5.3"],
      "openai-codex/*": [],
    },
  };
  assert.deepEqual(readOmpRetrySettings(OMP_CONFIG), expected);
  assert.deepEqual(readOmpRetrySettings("browser:\n  relay: true\n"), {});
  assert.deepEqual(readOmpRetrySettings("retry:\n  fallbackChains: {}\n"), { fallbackChains: {} });

  // Under Bun, check the reader against a real YAML parser; a null chain is dropped by both after parsing.
  const parseYaml = (globalThis as { Bun?: { YAML?: { parse(text: string): unknown } } }).Bun?.YAML?.parse;
  if (parseYaml) {
    const { retry } = parseYaml(OMP_CONFIG) as { retry: Record<string, unknown> };
    assert.deepEqual(parseFallbackSettings(retry), parseFallbackSettings(readOmpRetrySettings(OMP_CONFIG)));
  }
});

test("pi-fallback.json wins over OMP's config.yml, which wins over built-in defaults", (t) => {
  const home = mkdtempSync(join(tmpdir(), "pi-fallback-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home };
  assert.deepEqual(loadFallbackSettings(env), {});
  assert.equal(loadRedrouteConfig(env).fallbackChains, DEFAULT_FALLBACK_CHAINS);

  mkdirSync(join(home, ".omp", "agent"), { recursive: true });
  writeFileSync(join(home, ".omp", "agent", "config.yml"), OMP_CONFIG);
  const omp = loadRedrouteConfig(env);
  assert.equal(omp.autoMode, false, "OMP modelFallback: false turns auto mode off");
  assert.deepEqual(resolveFallbackChain(omp.fallbackChains, "anthropic/claude-opus-5-5"), ["openai-codex/gpt-6.2-sol", "openai-codex/gpt-6.3-astra"]);
  assert.equal(resolveFallbackChain(omp.fallbackChains, "zhipu/glm-5.3"), null, "a file's chains replace the defaults");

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
  assert.deepEqual(
    loadFallbackSettings({ ...env, XDG_CONFIG_HOME: join(home, "absent") }).modelFallback, false,
    "without the JSON file, OMP's settings apply",
  );
});
