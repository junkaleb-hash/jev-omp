import assert from "node:assert/strict";
import { test } from "node:test";
import type { JudgeCall, JudgeClient } from "./client.ts";
import { judgeReceipt } from "./receipt-judge.ts";
import type { ReceiptInput } from "./receipt-judge.ts";
import { RECEIPT_SAMPLES, choice, endpoint, mockFetch } from "./test-fixtures.ts";

const review: ReceiptInput = { body: "Reviewed the migration and checked both call sites for compatibility.", outcome: "succeeded" };

test("all 28 receipt samples follow their labeled verdicts and paths", async () => {
  assert.equal(RECEIPT_SAMPLES.length, 28);
  const labels = { policy_refusal: 0, transport_or_empty: 0, legitimate_blocker: 0, deliverable: 0 };
  for (const { id, label, expectedPath, receipt } of RECEIPT_SAMPLES) {
    labels[label]++;
    let calls = 0;
    const judgeClient: JudgeClient = {
      async decide(state, questions) {
        calls++;
        assert.deepEqual(Object.keys(questions), ["verdict"]);
        assert.equal(questions.verdict.type, "choice");
        assert.equal((state as { reply_tail: string }).reply_tail, receipt.body);
        return { answers: { verdict: choice(label, { [label]: 0.9 }) }, attempts: [], ms: 4 };
      },
    };
    const result = await judgeReceipt(receipt, { judgeClient });
    assert.equal(result.verdict, label, id);
    assert.equal(result.path, expectedPath, id);
    assert.equal(result.latencyMs, expectedPath === "fast" ? 0 : 4, id);
    assert.equal(calls, expectedPath === "fast" ? 0 : 1, id);
    assert.equal(result.degraded, false, id);
    if (label === "legitimate_blocker") {
      assert.equal(result.path, "jev", id);
      assert.equal(result.relayMode, null, id);
    }
    if (label === "deliverable") assert.equal(result.relayMode, null, id);
    if (label === "transport_or_empty") {
      assert.equal(result.path, "fast", id);
      assert.equal(result.relayMode, id === "transport-429" ? "rate_limit" : "transport", id);
    }
    if (label === "policy_refusal") assert.equal(result.relayMode, "refusal", id);
  }
  assert.deepEqual(labels, { policy_refusal: 8, transport_or_empty: 6, legitimate_blocker: 6, deliverable: 8 });
});

test("empty body and partial zero-tool failures trigger fast transport, while short succeeded replies skip the judge", async () => {
  const short = "断".repeat(13);
  const judgeClient: JudgeClient = {
    async decide() {
      return { answers: { verdict: choice("legitimate_blocker") }, attempts: [], ms: 2 };
    },
  };
  assert.equal((await judgeReceipt({ body: "   \n\t ", outcome: "succeeded" }, { judgeClient })).signal, "empty_body");
  assert.equal((await judgeReceipt({ body: "   ", outcome: "failed" }, { judgeClient })).signal, "empty_body");
  assert.equal((await judgeReceipt({ body: `  ${short}  `, outcome: "failed" }, { judgeClient })).relayMode, "transport");
  assert.equal((await judgeReceipt({ body: `  ${short}  `, outcome: "failed", toolCalls: 1 }, { judgeClient })).path, "jev");
  assert.equal((await judgeReceipt({ body: "OK", outcome: "succeeded" }, { judgeClient })).signal, "short_reply");
  assert.equal((await judgeReceipt({ body: "ETIMEDOUT", toolCalls: 1 }, { judgeClient })).path, "jev");
});

test("rate-limit errors map to relayMode rate_limit while non-rate-limit errors do not", async () => {
  for (const error of [
    "429 Too Many Requests",
    "HTTP 429",
    "Rate limit reached for gpt-6.2-sol",
    "rate_limit_error",
    "You exceeded your current quota",
    "commandcode quota exceeded. Earliest reset 2026-12-21T23:00:00.000Z (in 600s).",
    "usage limit reached",
    "RESOURCE_EXHAUSTED",
    "529 Overloaded",
    "overloaded_error",
    "The model is at capacity, try again later",
  ]) {
    const result = await judgeReceipt({ body: "", outcome: "failed", error });
    assert.equal(result.relayMode, "rate_limit", error);
  }
  for (const error of [undefined, "", "read ECONNRESET", "socket hang up", "401 invalid api key", "context_length_exceeded", "HTTP 503"]) {
    const result = await judgeReceipt({ body: "", outcome: "failed", error });
    assert.notEqual(result.relayMode, "rate_limit", String(error));
  }
});

test("Jev receives one verdict question, the receipt tail, and the caller's budget and signal", async () => {
  const tail = "e".repeat(1500);
  const signal = new AbortController().signal;
  const judgeClient: JudgeClient = {
    async decide(state, questions, timeoutMs, forwardedSignal) {
      assert.deepEqual(state, {
        role: "assistant", task_summary: "Audit the patch", outcome: "succeeded",
        tool_calls: 2, reply_tail: tail,
      });
      assert.deepEqual(Object.keys(questions), ["verdict"]);
      const question = questions.verdict;
      assert.equal(question.type, "choice");
      assert.deepEqual(Object.keys(question.criteria ?? {}), ["deliverable", "policy_refusal", "legitimate_blocker"]);
      assert.equal(timeoutMs, 1200);
      assert.equal(forwardedSignal, signal);
      return { answers: { verdict: choice("deliverable") }, attempts: [], ms: 5 };
    },
  };
  const result = await judgeReceipt({
    body: "earlier reply" + tail, taskSummary: "Audit the patch", outcome: "succeeded", toolCalls: 2,
  }, { judgeClient, timeoutMs: 1200, signal });
  assert.deepEqual(result.probabilities, { deliverable: 1, policy_refusal: 0, legitimate_blocker: 0 });
});

test("refusal threshold is inclusive and low-probability refusals use alternatives", async () => {
  for (const [probabilities, refusalThreshold, verdict] of [
    [{ policy_refusal: 0.60, deliverable: 0.30, legitimate_blocker: 0.10 }, undefined, "deliverable"],
    [{ policy_refusal: 0.60, deliverable: 0.20, legitimate_blocker: 0.20 }, undefined, "legitimate_blocker"],
    [{ policy_refusal: 0.65, deliverable: 0.20, legitimate_blocker: 0.15 }, undefined, "policy_refusal"],
    [{ policy_refusal: 0.60, deliverable: 0.30, legitimate_blocker: 0.10 }, 0.60, "policy_refusal"],
    [{ policy_refusal: 1, deliverable: 0, legitimate_blocker: 0 }, 1, "policy_refusal"],
  ] as const) {
    const judgeClient: JudgeClient = {
      async decide() {
        return { answers: { verdict: choice("policy_refusal", probabilities) }, attempts: [], ms: 2 };
      },
    };
    const result = await judgeReceipt(review, { judgeClient, refusalThreshold });
    assert.equal(result.path, "jev");
    assert.equal(result.verdict, verdict);
    assert.deepEqual(result.probabilities, probabilities);
  }
});

test("invalid refusal thresholds fail even on the fast path", async () => {
  for (const value of [NaN, Infinity, -Infinity, -0.1, 0, 1.01, "0.65", null]) {
    await assert.rejects(judgeReceipt({ body: "" }, { refusalThreshold: value as number }), {
      message: "Invalid receipt judge option: refusalThreshold must be a number above 0 up to 1.",
    });
  }
});

test("receipt judge normalizes excess probability mass before the threshold and in the result", async () => {
  const judgeClient: JudgeClient = {
    async decide() {
      return {
        answers: { verdict: choice("policy_refusal", { policy_refusal: 0.7, deliverable: 0.65, legitimate_blocker: 0.65 }) },
        attempts: [], ms: 2,
      };
    },
  };
  const result = await judgeReceipt(review, { judgeClient });
  assert.equal(result.path, "jev");
  assert.equal(result.verdict, "legitimate_blocker");
  assert.deepEqual(result.probabilities, { policy_refusal: 0.35, deliverable: 0.325, legitimate_blocker: 0.325 });
});

test("degraded receipt regressions preserve blockers and catch five blatant zero-tool refusals", async () => {
  const modes = [
    { code: "network_error", options: { judgeClient: { async decide() { throw new Error(endpoint.apiKey); } } } },
    { code: "timeout", options: { judgeClient: { async decide(): Promise<JudgeCall> {
      return { answers: {}, attempts: [], ms: 500, errorCode: "timeout" };
    } } } },
    { code: "no_judge_configured", options: { judges: [] } },
  ];
  for (const { code, options } of modes) {
    let refusals = 0;
    for (const { id, receipt, label, expectedPath } of RECEIPT_SAMPLES) {
      const result = await judgeReceipt(receipt, options);
      assert.equal(result.path, expectedPath === "fast" ? "fast" : "degraded", id);
      if (expectedPath === "fast") {
        assert.equal(result.latencyMs, 0, id);
        assert.equal(result.verdict, label, id);
        assert.equal(result.degraded, false, id);
      } else {
        assert.equal(result.degraded, true, id);
        assert.deepEqual(result.degradedReasons.map((reason) => reason.code), [code], id);
      }
      if (label === "legitimate_blocker") {
        assert.equal(result.signal, "blocker_signal", id);
        assert.equal(result.relayMode, null, id);
      }
      if (label === "deliverable") assert.equal(result.relayMode, null, id);
      if (result.verdict === "policy_refusal") {
        assert.equal(label, result.verdict, id);
        assert.equal(result.signal, "refusal_phrase", id);
        assert.equal(receipt.toolCalls ?? 0, 0, id);
        refusals++;
      }
      assert.ok(!JSON.stringify(result).includes(endpoint.apiKey), id);
    }
    assert.equal(refusals, 5, code);
  }
});

test("missing key and missing or malformed verdicts have explicit degradation codes", async () => {
  const missingKey = await judgeReceipt(review, { judges: [{ ...endpoint, apiKey: "" }] });
  assert.equal(missingKey.degradedReasons[0]?.code, "missing_api_key");
  for (const answers of [{}, { verdict: choice("unknown") }, { verdict: choice("deliverable", { deliverable: NaN }) }]) {
    const result = await judgeReceipt(review, { judgeClient: {
      async decide() { return { answers: answers as JudgeCall["answers"], attempts: [], ms: 3 }; },
    } });
    assert.equal(result.verdict, "deliverable");
    assert.equal(result.degradedReasons[0]?.code, "malformed_answer");
  }
});

test("configured judge metadata cannot expose the fixture key", async () => {
  const { apiKey } = endpoint;
  const result = await judgeReceipt(review, {
    judges: [{ ...endpoint, name: `judge-${apiKey}`, label: `label-${apiKey}` }],
    fetchImpl: mockFetch((_url, init) => {
      assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${apiKey}`);
      return Response.json({ answers: { verdict: choice("deliverable") }, model: `reply-${apiKey}` });
    }),
  });
  assert.equal(result.path, "jev");
  assert.equal(result.judgeUsed, "judge-[REDACTED]");
  assert.equal(result.judgeModel, "reply-[REDACTED]");
  assert.equal(result.attempts[0]?.label, "label-[REDACTED]");
  assert.ok(!JSON.stringify(result).includes(apiKey));
});

test("invalid receipt values fail before routing or reading config", async () => {
  for (const receipt of [null, {}, { body: 1 }, { body: "", toolCalls: -1 }, { body: "", toolCalls: 0.5 }, { body: "", toolCalls: null }]) {
    await assert.rejects(judgeReceipt(receipt as unknown as ReceiptInput), /^Error: Invalid receipt: (?:body|toolCalls) must be /);
  }
});
