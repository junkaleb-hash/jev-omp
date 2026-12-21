import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  createCommandCodeQuotaAdapter, createJevRouter, defaultConfigPath, expandEnvIndirection, normalizeSystemOneUrl, redactSecrets,
  resolveApiKey, resolveJudgeConfig, writeSampleConfig,
} from "./index.ts";
import { fixtureDir } from "./test-fixtures.ts";

test("judge resolution respects explicit, file, and environment precedence", (t) => {
  const home = fixtureDir(t);
  const direct = join(home, "direct.json");
  const envPath = join(home, "env.json");
  const configDir = join(home, "standalone");
  const env = { HOME: home, XDG_CONFIG_HOME: join(home, "xdg"), JEV_CONFIG_PATH: envPath, COMMANDCODE_API_KEY: "fixture-command", KEY: "fixture-config" };
  const defaultPath = defaultConfigPath({ ...env, JEV_CONFIG_PATH: undefined });
  mkdirSync(configDir);
  mkdirSync(join(home, "xdg", "jev"), { recursive: true });
  const config = (name: string) => ({ name, url: "https://judge.example/v1", model: "test", apiKey: "${KEY}" });
  for (const [path, name] of [[direct, "direct"], [envPath, "env"], [join(configDir, "jev.json"), "dir"], [defaultPath, "default"]]) {
    writeFileSync(path, JSON.stringify({ judges: [config(name)] }));
  }
  const byName = (options: Parameters<typeof resolveJudgeConfig>[0]) => resolveJudgeConfig(options).activeJudges.map((judge) => judge.name);
  assert.deepEqual(byName({ judges: [config("explicit")], configPath: direct, configDir, env }), ["explicit"]);
  assert.deepEqual(byName({ configPath: direct, configDir, env }), ["direct"]);
  assert.deepEqual(byName({ configDir, env }), ["env"]);
  const noPath = { ...env, JEV_CONFIG_PATH: undefined };
  assert.deepEqual(byName({ configDir, env: noPath }), ["dir"]);
  assert.deepEqual(byName({ env: noPath }), ["default"]);
  assert.deepEqual(byName({ env: { ...noPath, XDG_CONFIG_HOME: join(home, "missing") } }), ["commandcode"]);
  assert.deepEqual(byName({ judges: [], env }), []);
  assert.equal(resolveJudgeConfig({ configPath: direct, env }).activeJudges[0].apiKey, "fixture-config");
});

test("provider credentials stay scoped and legacy OMP files are ignored", (t) => {
  const home = fixtureDir(t);
  mkdirSync(join(home, ".omp", "agent"), { recursive: true });
  writeFileSync(join(home, ".omp", "agent", "models.yml"), "apiKey: fixture-legacy");
  writeFileSync(join(home, ".omp", "agent", "config.yml"), "apiKey: fixture-legacy");
  writeFileSync(join(home, ".omp", "agent", "agent.db"), "fixture-legacy");
  assert.equal(resolveJudgeConfig({ env: { HOME: home, JEV_API_KEY: "fixture-generic" } }).activeJudges.length, 0);
  const env = { HOME: home, JEV_API_KEY: "fixture-custom", JEV_URL: "https://custom.example", TYPESAFE_API_KEY: "fixture-ts" };
  assert.deepEqual(resolveJudgeConfig({ env }).activeJudges.map(({ name, apiKey }) => [name, apiKey]),
    [["typesafe", "fixture-ts"], ["custom", "fixture-custom"]]);
});

test("config helpers normalize base paths, redact secrets, and protect sample files", (t) => {
  const path = join(fixtureDir(t), "sample.json");
  for (const url of ["https://judge.example/base", "https://judge.example/base/v1/", "https://judge.example/base/v1/systemone/"]) {
    assert.equal(normalizeSystemOneUrl(url), "https://judge.example/base/v1/systemone");
  }
  assert.equal(expandEnvIndirection("$A/${B}/$MISSING", { A: "a", B: "b" }), "a/b/");
  assert.equal(redactSecrets("Bearer fixture-token and fixture%2Ftoken", ["fixture-token", "fixture/token"]), "Bearer [REDACTED] and [REDACTED]");
  writeSampleConfig(path);
  assert.match(readFileSync(path, "utf8"), /\$\{COMMANDCODE_API_KEY\}/);
  assert.throws(() => writeSampleConfig(path), { code: "EEXIST" });
  writeFileSync(path, "invalid { fixture-secret");
  const bad = resolveJudgeConfig({ configPath: path, env: {} });
  assert.equal(bad.configPathUsed, path);
  assert.ok(bad.configError);
  assert.doesNotMatch(JSON.stringify(bad), /fixture-secret/);
  const router = createJevRouter({ env: {}, judges: [{ name: "test", url: "https://judge.example/v1?token=fixture-secret", apiKey: "fixture-secret", model: "fixture-secret" }] });
  assert.doesNotMatch(JSON.stringify(router.health()), /fixture-secret/);
});

test("a judge key can come from a key command, so the config needs no plaintext copy", async (t) => {
  const home = fixtureDir(t);
  const counter = join(home, "runs");
  const judge = (name: string, apiKey: string) => ({ name, url: "https://api.commandcode.ai/provider/v1/systemone", model: "test", apiKey });
  const command = `!echo run >> '${counter}'; printf ' fixture-command-key\\n'`;
  const env = { HOME: home, PATH: process.env.PATH };
  const resolved = resolveJudgeConfig({ judges: [judge("commandcode", command)], env });
  assert.deepEqual(resolved.activeJudges.map(({ apiKey }) => apiKey), ["fixture-command-key"]);
  // The key is read once per process, however many commands resolve the config.
  assert.equal(resolveApiKey(command, env), "fixture-command-key");
  assert.equal(readFileSync(counter, "utf8"), "run\n");

  const failing = resolveJudgeConfig({
    judges: [judge("fails", "!echo fixture-leak >&2; echo fixture-leak; exit 3"), judge("empty", "!true"), judge("blank", "!  ")],
    env,
  });
  assert.deepEqual(failing.activeJudges, []);
  assert.deepEqual(failing.unconfiguredJudges.map(({ name, reason }) => [name, reason]), [
    ["fails", "Missing API key."], ["empty", "Missing API key."], ["blank", "Missing API key."],
  ]);
  assert.doesNotMatch(JSON.stringify(failing), /fixture-leak/);

  // Health hides the key, and the Command Code quota reading sends it.
  const router = createJevRouter({ env, judges: [judge("commandcode", command)], quotaAdapters: [] });
  assert.doesNotMatch(JSON.stringify(router.health()), /fixture-command-key/);
  const seen: string[] = [];
  const adapter = createCommandCodeQuotaAdapter({
    env, judges: [judge("commandcode", command)],
    fetchImpl: (async (_url: unknown, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get("authorization") ?? "");
      return Response.json({});
    }) as typeof fetch,
  });
  await adapter.fetch({ providers: ["commandcode"], now: Date.now() });
  assert.ok(seen.length > 0 && seen.every((header) => header === "Bearer fixture-command-key"), JSON.stringify(seen));
});
