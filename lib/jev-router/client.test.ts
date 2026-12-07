import assert from "node:assert/strict";
import { test } from "node:test";
import { ChainJudgeClient, SystemOneClient } from "./index.ts";
import type { Question } from "./index.ts";
import { choice, endpoint, mockFetch } from "./test-fixtures.ts";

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
