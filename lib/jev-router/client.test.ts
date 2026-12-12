import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ChainJudgeClient, SystemOneClient } from "./index.ts";
import type { ClientOptions, JudgeCooldown, JudgeCooldownStore, Question } from "./index.ts";
import { choice, endpoint, fixtureDir, mockFetch } from "./test-fixtures.ts";

const questions: Record<string, Question> = {
  kind: { type: "choice", instructions: "Classify", criteria: { backend: "Backend", debug: "Debug" } },
};
const success = () => Response.json({ answers: { kind: choice("backend") }, model: "served-model", usage: { cost: 0.01 } });

test("System One posts its schema, reads cost, and records headers from every retry", async () => {
  const codes = [429, 503, 200];
  const observed: string[] = [];
  const client = new SystemOneClient(endpoint, {
    fetchImpl: mockFetch((url, init) => {
      assert.equal(url, endpoint.url);
      assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${endpoint.apiKey}`);
      assert.deepEqual(JSON.parse(String(init?.body)), { state: "brief", model: endpoint.model, questions });
      const code = codes.shift();
      return code === 200 ? success() : new Response("fixture-judge-secret", { status: code, headers: { "retry-after": "0" } });
    }),
    onResponseHeaders: (provider, headers, now) => {
      assert.equal(provider, "judge");
      assert.ok(now > 0);
      observed.push(headers.get("retry-after") ?? "ok");
    },
  });
  const call = await client.decide("brief", questions);
  assert.equal(call.error, undefined);
  assert.deepEqual(call.answers.kind, choice("backend"));
  assert.equal(call.model, "served-model");
  assert.equal(call.cost, 0.01);
  assert.deepEqual(observed, ["0", "0", "ok"]);
});

for (const status of [401, 403, 429]) {
  test(`HTTP ${status} gives the next judge a chance without waiting out the total budget`, async () => {
    const hosts: string[] = [];
    const client = new ChainJudgeClient([endpoint, { ...endpoint, name: "backup", url: "https://backup.example" }], {
      timeoutMs: 500,
      fetchImpl: mockFetch((url) => {
        hosts.push(String(url));
        return hosts.length === 1 ? new Response(endpoint.apiKey, { status, headers: { "retry-after": "60" } }) : success();
      }),
    });
    const call = await client.decide(".", questions);
    assert.equal(hosts.length, 2);
    assert.equal(call.judgeUsed, "backup");
    assert.equal(call.attempts[0].status, status);
    assert.equal(call.attempts[0].errorCode, "http_error");
    assert.doesNotMatch(JSON.stringify(call), /fixture-judge-secret/);
  });
}

test("a hung primary cannot take the backup judge's share of the total timeout", async () => {
  const client = new ChainJudgeClient([endpoint, { ...endpoint, name: "backup", url: "https://backup.example" }], {
    timeoutMs: 700,
    fetchImpl: mockFetch((url) => String(url) === endpoint.url ? new Promise(() => {}) : success()),
  });
  const result = await client.decide(".", questions);
  assert.equal(result.judgeUsed, "backup");
  assert.equal(result.attempts[0].errorCode, "timeout");
  assert.ok(result.ms < 700, `total call took ${result.ms}ms`);
});

test("two hung judges leave the third a real share of the total timeout", async () => {
  const budget = 3600;
  const third = 652; // 3600 ms less 48.3% for the first judge, less 65% of the rest for the second.
  let left = 0;
  const started = performance.now();
  const client = new ChainJudgeClient(["one", "two", "three"].map((name) => ({ ...endpoint, name, url: `https://${name}.example/` })), {
    timeoutMs: budget,
    fetchImpl: mockFetch(async (url) => {
      if (!String(url).includes("three")) return new Promise(() => {});
      left = budget - (performance.now() - started);
      await new Promise((resolve) => setTimeout(resolve, 300));
      return success();
    }),
  });
  const { judgeUsed, attempts } = await client.decide(".", questions);
  assert.equal(judgeUsed, "three");
  assert.deepEqual(attempts.map(({ errorCode }) => errorCode), ["timeout", "timeout", undefined]);
  assert.ok(Math.abs(left - third) < 150, `the third judge had ${left}ms left, expected about ${third}ms`);
});

test("the first of five judges gets at least forty percent and two judges keep their split", async () => {
  const firstShare = async (count: number, timeoutMs: number) => {
    const names = Array.from({ length: count }, (_, i) => `judge${i}`);
    const client = new ChainJudgeClient(names.map((name) => ({ ...endpoint, name, url: `https://${name}.example/` })), {
      timeoutMs, fetchImpl: mockFetch((url) => String(url).includes("judge0") ? new Promise(() => {}) : success()),
    });
    return (await client.decide(".", questions)).attempts[0].ms;
  };
  const five = await firstShare(5, 1000);
  assert.ok(five >= 390 && five < 500, `the first of five judges had ${five}ms`);
  const two = await firstShare(2, 500);
  assert.ok(two >= 240 && two < 315, `the first of two judges had ${two}ms`);
});

test("network and malformed responses produce explicit redacted attempt errors", async () => {
  const network = new SystemOneClient(endpoint, { fetchImpl: mockFetch(() => { throw new Error(endpoint.apiKey); }) });
  const networkResult = await network.decide(".", questions);
  assert.equal(networkResult.errorCode, "network_error");
  assert.doesNotMatch(JSON.stringify(networkResult), /fixture-judge-secret/);
  const malformed = new SystemOneClient(endpoint, { fetchImpl: mockFetch(() => new Response("broken json")) });
  assert.equal((await malformed.decide(".", questions)).errorCode, "malformed_answer");
  const missing = new SystemOneClient({ ...endpoint, apiKey: "" }, { fetchImpl: mockFetch(() => { assert.fail("Unexpected fetch"); }) });
  assert.equal((await missing.decide(".", questions)).attempts[0].errorCode, "missing_api_key");
});

test("large question sets are split and a malformed question preserves its peers", async () => {
  const bulk = Object.fromEntries(Array.from({ length: 41 }, (_, i) => [`q${i}`, { type: "noul", instructions: "Check" } as const]));
  const counts: number[] = [];
  const client = new SystemOneClient(endpoint, {
    fetchImpl: mockFetch((_url, init) => {
      const keys = Object.keys(JSON.parse(String(init?.body)).questions);
      counts.push(keys.length);
      return Response.json({ answers: Object.fromEntries(keys.map((key) => [key, { noul: key === "q40" ? "broken" : 0.6 }])) });
    }),
  });
  const result = await client.decide(".", bulk);
  assert.deepEqual(counts, [20, 20, 1]);
  assert.equal(Object.keys(result.answers).length, 40);
  assert.equal(result.errorCode, "partial_answer");
  assert.equal(result.questionErrors?.q40.code, "malformed_answer");
});

type Reply = Response | Error | "hang";
const status = (code: number, headers?: HeadersInit) => new Response(null, { status: code, headers });
function chain(names: string[], reply: (name: string) => Reply, options: ClientOptions = {}) {
  const asked: string[] = [];
  const client = new ChainJudgeClient(names.map((name) => ({ ...endpoint, name, url: `https://${name}.example/` })), {
    timeoutMs: 500, maxRetries: 0, ...options,
    fetchImpl: mockFetch((url) => {
      const name = new URL(String(url)).hostname.split(".")[0];
      asked.push(name);
      const result = reply(name);
      if (result instanceof Error) throw result;
      return result === "hang" ? new Promise(() => {}) : result;
    }),
  });
  return {
    async ask(signal?: AbortSignal) {
      asked.length = 0;
      const call = await client.decide(".", questions, undefined, signal);
      return { call, asked: [...asked] };
    },
  };
}
function recordingStore(initial: Record<string, JudgeCooldown> = {}) {
  const entries = { ...initial };
  const cleared: string[] = [];
  const store: JudgeCooldownStore = {
    read: () => ({ ...entries }),
    set: (judge, cooldown) => { entries[judge] = cooldown; },
    clear: (judge) => { cleared.push(judge); delete entries[judge]; },
  };
  return { store, entries, cleared };
}

test("a rate-limited judge drops behind its backup on the next call", async () => {
  const { ask } = chain(["one", "two"], (name) => name === "one" ? status(429) : success());
  assert.deepEqual((await ask()).asked, ["one", "two"]);
  const second = await ask();
  assert.deepEqual(second.asked, ["two"]);
  assert.equal(second.call.judgeUsed, "two");
});

test("cooling judges are still tried last, the earliest expiry first", async () => {
  const now = Date.now();
  const cooling = (ms: number) => ({ until: now + ms, reason: "http_429" });
  const { store } = recordingStore({ one: cooling(90_000), two: cooling(30_000), three: { until: now - 1, reason: "timeout" } });
  const { ask } = chain(["one", "two", "three", "four"], (name) => name === "one" ? success() : status(400), { cooldownStore: store });
  const { asked, call } = await ask();
  assert.deepEqual(asked, ["three", "four", "two", "one"]);
  assert.equal(call.judgeUsed, "one");
});

for (const [reason, reply, seconds] of [
  ["http_429", () => status(429), 60],
  ["http_401", () => status(401), 300],
  ["http_403", () => status(403), 300],
  ["http_503", () => status(503), 30],
  ["timeout", () => "hang", 30],
  ["network_error", () => new Error("fixture-judge-secret"), 30],
  ["http_429", () => status(429, { "retry-after": "7" }), 7],
  ["http_429", () => status(429, { "retry-after": new Date(Date.now() + 900_000).toUTCString() }), 900],
  ["http_429", () => status(429, { "retry-after": "0" }), 60],
  ["http_503", () => status(503, { "retry-after": "120" }), 120],
] as Array<[string, () => Reply, number]>) {
  test(`judge failure ${reason} cools it down for ${seconds} seconds`, async () => {
    const { store, entries } = recordingStore();
    const before = Date.now();
    await chain(["one"], reply, { cooldownStore: store }).ask();
    const late = Date.now() - before;
    assert.equal(entries.one.reason, reason);
    const wait = entries.one.until - before - seconds * 1000;
    assert.ok(wait >= -1000 && wait <= late, `cooldown missed ${seconds}s by ${wait}ms`);
  });
}

test("failures that say nothing about judge health leave no cooldown", async () => {
  const { store, entries } = recordingStore();
  const replies = [status(400, { "retry-after": "60" }), new Response("broken json"), Response.json({ answers: {} })];
  for (const reply of replies) await chain(["one"], () => reply, { cooldownStore: store }).ask();
  assert.deepEqual(entries, {});
});

test("an aborted caller leaves no cooldown behind", async () => {
  const { store, entries } = recordingStore();
  const controller = new AbortController();
  const { ask } = chain(["one", "two"], () => {
    setTimeout(() => controller.abort(), 10);
    return "hang";
  }, { cooldownStore: store });
  const { asked, call } = await ask(controller.signal);
  assert.deepEqual(asked, ["one"]);
  assert.equal(call.attempts[0].ok, false);
  assert.deepEqual(entries, {});
});

test("a full success clears only a judge that had an entry", async () => {
  const { store, entries, cleared } = recordingStore({ one: { until: Date.now() + 60_000, reason: "http_429" } });
  const { ask } = chain(["one"], success, { cooldownStore: store });
  await ask();
  assert.deepEqual(entries, {});
  await ask();
  assert.deepEqual(cleared, ["one"]);
});

test("a cooldown file is shared between clients and stores only redacted names and codes", async (t) => {
  const judgeCooldownPath = join(fixtureDir(t), "state", "cooldowns.json");
  let down = true;
  const reply = (name: string) => down && name === "one" ? status(429, { "x-note": endpoint.apiKey }) : success();
  await chain(["two"], reply, { judgeCooldownPath }).ask();
  assert.equal(existsSync(judgeCooldownPath), false);
  await chain(["one", "two"], reply, { judgeCooldownPath }).ask();
  const { byJudge } = JSON.parse(readFileSync(judgeCooldownPath, "utf8"));
  assert.deepEqual(Object.keys(byJudge), ["one"]);
  assert.deepEqual(Object.keys(byJudge.one).sort(), ["reason", "until"]);
  assert.equal(byJudge.one.reason, "http_429");
  const other = chain(["one", "two"], reply, { judgeCooldownPath });
  assert.deepEqual((await other.ask()).asked, ["two"]);
  down = false;
  await chain(["one"], reply, { judgeCooldownPath }).ask();
  assert.deepEqual((await other.ask()).asked, ["one"]);

  const leaky = new ChainJudgeClient([{ ...endpoint, name: `judge ${endpoint.apiKey}` }], {
    judgeCooldownPath, fetchImpl: mockFetch(() => status(401)),
  });
  const attempt = (await leaky.decide(".", questions)).attempts[0];
  const text = readFileSync(judgeCooldownPath, "utf8");
  assert.deepEqual(Object.keys(JSON.parse(text).byJudge), [attempt.name]);
  assert.doesNotMatch(text, /fixture-judge-secret/);
});

test("writing a cooldown prunes the expired ones", async (t) => {
  const judgeCooldownPath = join(fixtureDir(t), "cooldowns.json");
  const live = { until: Date.now() + 60_000, reason: "timeout" };
  writeFileSync(judgeCooldownPath, JSON.stringify({ byJudge: { old: { until: 1, reason: "timeout" }, live } }));
  await chain(["one"], () => status(429), { judgeCooldownPath }).ask();
  const { byJudge } = JSON.parse(readFileSync(judgeCooldownPath, "utf8"));
  assert.deepEqual(Object.keys(byJudge).sort(), ["live", "one"]);
  assert.deepEqual(byJudge.live, live);
});

test("an unwritable or corrupt cooldown file never blocks the judges and memory takes over", async (t) => {
  const home = fixtureDir(t);
  const reply = (name: string) => name === "one" ? status(429) : success();
  const blocker = join(home, "blocker");
  writeFileSync(blocker, "a file where the folder should be");
  const unwritable = chain(["one", "two"], reply, { judgeCooldownPath: join(blocker, "cooldowns.json") });
  assert.equal((await unwritable.ask()).call.judgeUsed, "two");
  assert.deepEqual((await unwritable.ask()).asked, ["two"]);

  const judgeCooldownPath = join(home, "cooldowns.json");
  const corrupted = chain(["one", "two"], reply, { judgeCooldownPath });
  for (const text of ["broken json", "null", '{"byJudge":[]}', '{"byJudge":{"two":null}}', '{"byJudge":{"two":{"until":"soon","reason":"x"}}}']) {
    writeFileSync(judgeCooldownPath, text);
    assert.equal((await corrupted.ask()).call.judgeUsed, "two", text);
    writeFileSync(judgeCooldownPath, text);
    assert.deepEqual((await corrupted.ask()).asked, ["two"], text);
  }
});
