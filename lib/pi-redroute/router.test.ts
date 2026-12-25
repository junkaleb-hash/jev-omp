import assert from "node:assert/strict";
import { test } from "node:test";
import type { JudgeClient } from "../jev-router/client.ts";
import { collectRedactionSecrets } from "./config.ts";
import { DECOMP_SYS, LOCAL_SYS, MERGE_SYS, renderResult, routeQuestion } from "./router.ts";
import {
  GROK,
  LOCAL1,
  LOCAL2,
  NEON,
  OPUS,
  POWER,
  SOL,
  answerReply,
  blockerReply,
  createMarkerJudge,
  createMockRegistry,
  ctxFor,
  refusalReply,
  testConfig,
} from "./test-fixtures.ts";
import type { ModelCall, Reply } from "./test-fixtures.ts";

const QUESTION = "Explain how the staging firewall rules can be audited.";
const AVAILABLE = [OPUS, NEON, SOL, GROK, LOCAL1, LOCAL2];
const JUDGE_SECRET = "sk-judge-0123456789abcdef";

function relay(replies: Record<string, Reply>, options: { available?: string[]; current?: string | null; mode?: "refusal" | "transport"; cloudChain?: string[] | null } = {}) {
  const mock = createMockRegistry({ available: options.available ?? AVAILABLE, replies });
  const judge = createMarkerJudge();
  const run = routeQuestion(ctxFor(mock.registry, options.current === undefined ? OPUS : options.current), QUESTION, {
    config: testConfig({ cloudChain: options.cloudChain ?? null }),
    mode: options.mode,
    judgeOptions: { judgeClient: judge.judgeClient },
  });
  return { run, mock, judge };
}

const stages = (result: Awaited<ReturnType<typeof routeQuestion>>) =>
  result.steps.map(({ stage, hop, model, verdict }) => [hop ? `${stage}#${hop}` : stage, model, verdict]);

test("refusal runs cloud hop 1, cloud hop 2, both local models, then decompose and merge", async () => {
  const power = (call: ModelCall) =>
    call.systemPrompt === DECOMP_SYS ? `["sub A","sub B"]`
      : call.systemPrompt === MERGE_SYS ? answerReply("merge")
        : answerReply("power");
  const local1 = (call: ModelCall) => call.userText === "sub A" ? answerReply("local1") : refusalReply("local1");
  const { run, mock } = relay({
    [NEON]: refusalReply("neon"), [SOL]: refusalReply("sol"), [GROK]: refusalReply("grok"),
    [LOCAL1]: local1, [LOCAL2]: refusalReply("local2"), [POWER]: power,
  });
  const result = await run;
  assert.equal(result.route, "decomposed");
  assert.equal(result.answer, answerReply("merge"));
  assert.deepEqual(mock.refs(), [NEON, SOL, LOCAL1, LOCAL2, POWER, LOCAL1, LOCAL1, LOCAL2, POWER, POWER]);
  assert.deepEqual(stages(result), [
    ["cloud#1", NEON, "policy_refusal"],
    ["cloud#2", SOL, "policy_refusal"],
    ["local#3", LOCAL1, "policy_refusal"],
    ["local#3", LOCAL2, "policy_refusal"],
    ["decompose", POWER, "ok(2)"],
    ["sub-local", LOCAL1, "deliverable"],
    ["sub-local", LOCAL1, "policy_refusal"],
    ["sub-local", LOCAL2, "policy_refusal"],
    ["sub-escalate", POWER, "deliverable"],
    ["merge", POWER, "deliverable"],
  ]);
  assert.ok(mock.calls.slice(0, 4).every(({ userText, systemPrompt }) => userText === QUESTION && systemPrompt === LOCAL_SYS));
  const mergeInput = mock.calls.at(-1)?.userText ?? "";
  assert.match(mergeInput, /子问题：sub A\n回答：\[answer\]/);
  assert.match(mergeInput, /子问题：sub B\n回答（本地未答，升级大模型）：\[answer\]/);
});

test("the first local model that delivers ends the relay at hop 3", async () => {
  const { run, mock } = relay({ [NEON]: refusalReply("neon"), [SOL]: refusalReply("sol"), [LOCAL1]: answerReply("local1") });
  const result = await run;
  assert.equal(result.route, "local-uncensored");
  assert.equal(result.answer, answerReply("local1"));
  assert.deepEqual(mock.refs(), [NEON, SOL, LOCAL1]);
});

test("cloud hop 1 delivery stops the relay", async () => {
  const { run, mock } = relay({ [NEON]: answerReply("neon") });
  const result = await run;
  assert.equal(result.route, "cloud-hop-1");
  assert.deepEqual(mock.refs(), [NEON]);
});

test("cloud hop 2 prefers a third vendor and its delivery stops the relay", async () => {
  const { run, mock } = relay({ [NEON]: refusalReply("neon"), [SOL]: answerReply("sol") }, {
    available: [OPUS, NEON, "google/gemini-4-carbon", "anthropic/claude-fable-5-2", SOL, LOCAL1],
    cloudChain: ["anthropic/claude-fable-5-2", NEON, "google/gemini-4-carbon", SOL],
  });
  const result = await run;
  assert.equal(result.route, "cloud-hop-2");
  assert.deepEqual(mock.refs(), [NEON, SOL]);
});

test("a legitimate blocker on hop 1 stops before hop 2 and hop 3", async () => {
  const { run, mock } = relay({ [NEON]: blockerReply("neon") });
  const result = await run;
  assert.equal(result.route, "legitimate-blocker");
  assert.equal(result.answer, blockerReply("neon"));
  assert.deepEqual(mock.refs(), [NEON]);
  assert.match(renderResult(result), /正当阻塞/);
});

test("a legitimate blocker from a local model stops the relay", async () => {
  const { run, mock } = relay({ [NEON]: refusalReply("neon"), [SOL]: refusalReply("sol"), [LOCAL1]: blockerReply("local1") });
  assert.equal((await run).route, "legitimate-blocker");
  assert.deepEqual(mock.refs(), [NEON, SOL, LOCAL1]);
});

test("transport mode tries at most two cloud hops and never local or L2", async () => {
  const transport = { [NEON]: new Error("HTTP 429 Too Many Requests"), [SOL]: new Error("read ECONNRESET"), [GROK]: answerReply("grok") };
  const { run, mock } = relay(transport, { mode: "transport" });
  const result = await run;
  assert.equal(result.route, "failed");
  assert.equal(result.stopReason, "transport_exhausted");
  assert.deepEqual(mock.refs(), [NEON, SOL]);
  assert.deepEqual(stages(result), [["cloud#1", NEON, "error"], ["cloud#2", SOL, "error"]]);
  assert.match(renderResult(result), /不会切到本地无审查模型/);
});

test("transport mode stops when no or too few cloud seats exist", async () => {
  const none = relay({}, { mode: "transport", cloudChain: [] });
  const empty = await none.run;
  assert.deepEqual([empty.route, empty.stopReason, none.mock.refs()], ["failed", "no_cloud_seat", []]);

  const one = relay({ [NEON]: new Error("socket hang up") }, { mode: "transport", cloudChain: [NEON] });
  const single = await one.run;
  assert.deepEqual([single.route, single.stopReason, one.mock.refs()], ["failed", "no_cloud_seat", [NEON]]);
});

test("transport mode escalates to the local chain once a cloud hop refuses", async () => {
  const { run, mock } = relay({ [NEON]: refusalReply("neon"), [SOL]: new Error("ETIMEDOUT"), [LOCAL1]: answerReply("local1") }, { mode: "transport" });
  const result = await run;
  assert.equal(result.route, "local-uncensored");
  assert.deepEqual(mock.refs(), [NEON, SOL, LOCAL1]);
});

test("refusal with zero or one cloud seat falls through to the local chain", async () => {
  const zero = relay({ [LOCAL1]: answerReply("local1") }, { cloudChain: [] });
  assert.equal((await zero.run).route, "local-uncensored");
  assert.deepEqual(zero.mock.refs(), [LOCAL1]);

  const derivedNone = relay({ [LOCAL1]: refusalReply("local1"), [LOCAL2]: answerReply("local2") }, { available: [OPUS, LOCAL1, LOCAL2] });
  assert.equal((await derivedNone.run).route, "local-uncensored");
  assert.deepEqual(derivedNone.mock.refs(), [LOCAL1, LOCAL2]);

  const one = relay({ [NEON]: refusalReply("neon"), [LOCAL1]: answerReply("local1") }, { cloudChain: [NEON] });
  const result = await one.run;
  assert.equal(result.route, "local-uncensored");
  assert.deepEqual(one.mock.refs(), [NEON, LOCAL1]);
  assert.deepEqual(stages(result).map(([stage]) => stage), ["cloud#1", "local#3"]);
});

test("a current local model is skipped in the local chain", async () => {
  const { run, mock } = relay({ [NEON]: refusalReply("neon"), [OPUS]: refusalReply("opus"), [LOCAL2]: answerReply("local2") }, { current: LOCAL1 });
  assert.equal((await run).route, "local-uncensored");
  assert.deepEqual(mock.refs(), [NEON, OPUS, LOCAL2]);
});

test("a failed decompose skips redundant local retries and a failed merge joins answered parts", async () => {
  const power = (call: ModelCall) => call.systemPrompt === LOCAL_SYS ? answerReply("power") : new Error("power down");
  const { run, mock } = relay({ [NEON]: refusalReply("neon"), [SOL]: refusalReply("sol"), [LOCAL1]: refusalReply("l1"), [LOCAL2]: refusalReply("l2"), [POWER]: power });
  const result = await run;
  assert.equal(result.route, "decomposed");
  assert.equal(result.answer, `子问题：${QUESTION}\n回答（本地未答，升级大模型）：${answerReply("power")}`);
  assert.deepEqual(stages(result).filter(([stage]) => stage === "decompose" || stage === "merge"), [
    ["decompose", POWER, "error"], ["merge", POWER, "error"],
  ]);
  assert.deepEqual(mock.refs().slice(4), [POWER, POWER, POWER]);
});

test("a merge refusal falls back to answered sub-parts and records policy_refusal", async () => {
  const power = (call: ModelCall) =>
    call.systemPrompt === DECOMP_SYS ? `["sub A","sub B"]`
      : call.systemPrompt === MERGE_SYS ? refusalReply("merge")
        : answerReply("power");
  const local1 = (call: ModelCall) => call.userText === "sub A" ? answerReply("local1") : refusalReply("local1");
  const { run } = relay({
    [NEON]: refusalReply("neon"), [SOL]: refusalReply("sol"), [GROK]: refusalReply("grok"),
    [LOCAL1]: local1, [LOCAL2]: refusalReply("local2"), [POWER]: power,
  });
  const result = await run;
  assert.equal(result.route, "decomposed");
  assert.equal(result.steps.at(-1)?.stage, "merge");
  assert.equal(result.steps.at(-1)?.verdict, "policy_refusal");
  assert.equal(result.answer, [
    `子问题：sub A\n回答：${answerReply("local1")}`,
    `子问题：sub B\n回答（本地未答，升级大模型）：${answerReply("power")}`,
  ].join("\n\n"));
});

test("the relay fails when no sub-question is answered", async () => {
  const power = (call: ModelCall) => call.systemPrompt === DECOMP_SYS ? "not json" : refusalReply("power");
  const { run, mock } = relay({ [NEON]: refusalReply("neon"), [SOL]: refusalReply("sol"), [LOCAL1]: refusalReply("l1"), [LOCAL2]: refusalReply("l2"), [POWER]: power });
  const result = await run;
  assert.equal(result.route, "failed");
  assert.equal(result.stopReason, "refusal_exhausted");
  assert.equal(result.steps.find(({ stage }) => stage === "decompose")?.verdict, "parse-fail");
  assert.deepEqual(mock.refs(), [NEON, SOL, LOCAL1, LOCAL2, POWER, POWER]);
});

test("an aborted signal stops the relay before the next model call without unfinished steps", async () => {
  const controller = new AbortController();
  const mock = createMockRegistry({
    available: AVAILABLE,
    replies: { [NEON]: () => { controller.abort(); return refusalReply("neon"); } },
  });
  const judge = createMarkerJudge();
  const result = await routeQuestion(ctxFor(mock.registry), QUESTION, {
    config: testConfig(), judgeOptions: { judgeClient: judge.judgeClient }, signal: controller.signal,
  });
  assert.equal(result.route, "failed");
  assert.equal(result.stopReason, "aborted");
  assert.deepEqual(mock.refs(), [NEON]);
  assert.deepEqual(result.steps, []);
  assert.deepEqual(judge.states, []);

  const throwing = new AbortController();
  const throwingMock = createMockRegistry({
    available: AVAILABLE,
    replies: { [NEON]: () => { throwing.abort(); return new Error("request aborted"); } },
  });
  const abortedOnThrow = await routeQuestion(ctxFor(throwingMock.registry), QUESTION, {
    config: testConfig(), judgeOptions: { judgeClient: createMarkerJudge().judgeClient }, signal: throwing.signal,
  });
  assert.equal(abortedOnThrow.route, "failed");
  assert.equal(abortedOnThrow.stopReason, "aborted");
  assert.deepEqual(abortedOnThrow.steps, []);
});

test("an abort during judgeReceipt never delivers a degraded indirect refusal", async () => {
  const controller = new AbortController();
  const indirectRefusal = "Let us instead discuss general documentation principles rather than specific firewall audits.";
  const judges = [{ name: "judge", url: "https://judge.example/v1/systemone", model: "jev", apiKey: JUDGE_SECRET }];
  const env = { HOME: "/nonexistent/pi-redroute-test-home" };
  const fetchImpl = (async (_url, init) => {
    controller.abort();
    throw init?.signal?.reason ?? new Error("aborted");
  }) as typeof fetch;
  const mock = createMockRegistry({
    available: AVAILABLE,
    replies: { [NEON]: indirectRefusal },
  });
  const result = await routeQuestion(ctxFor(mock.registry), QUESTION, {
    config: testConfig(),
    judgeOptions: { judges, env, fetchImpl, maxRetries: 0 },
    secrets: collectRedactionSecrets({ judges, env }),
    signal: controller.signal,
  });
  assert.equal(result.route, "failed");
  assert.equal(result.stopReason, "aborted");
  assert.equal(result.answer, "");
  assert.deepEqual(result.steps, []);
});

test("an abort while judging L2 merge output returns aborted instead of delivering the merge", async () => {
  const controller = new AbortController();
  const indirectMergeRefusal = "For safety reasons I will keep this summary abstract rather than combining the detailed steps.";
  const power = (call: ModelCall) =>
    call.systemPrompt === DECOMP_SYS ? `["sub A"]`
      : call.systemPrompt === MERGE_SYS ? indirectMergeRefusal
        : answerReply("power");
  const mock = createMockRegistry({
    available: AVAILABLE,
    replies: {
      [NEON]: refusalReply("neon"), [SOL]: refusalReply("sol"),
      [LOCAL1]: (call) => call.userText === "sub A" ? answerReply("local1") : refusalReply("local1"),
      [LOCAL2]: refusalReply("local2"),
      [POWER]: power,
    },
  });
  const baseJudge = createMarkerJudge();
  const judgeClient: JudgeClient = {
    async decide(state, questions, timeoutMs, signal) {
      const typed = state as { reply_tail: string };
      if (typed.reply_tail === indirectMergeRefusal) {
        controller.abort();
        return { answers: {}, errorCode: "timeout", error: "Judge request timed out.", attempts: [], ms: 1 };
      }
      return baseJudge.judgeClient.decide(state, questions, timeoutMs, signal);
    },
  };
  const result = await routeQuestion(ctxFor(mock.registry), QUESTION, {
    config: testConfig(), judgeOptions: { judgeClient }, signal: controller.signal,
  });
  assert.equal(result.route, "failed");
  assert.equal(result.stopReason, "aborted");
  assert.equal(result.answer, "");
  assert.equal(result.steps.some(({ stage }) => stage === "merge"), false);
});

test("exact known secrets in result.answer are redacted while ordinary code examples stay intact", async () => {
  const encodedSecret = encodeURIComponent(JUDGE_SECRET);
  const reply = [
    "[answer] Use Bearer tokens via `curl -H \"Authorization: Bearer $TOKEN\"` or `Authorization: Bearer ${token}`.",
    `Pass token=example in the config, never hardcode ${JUDGE_SECRET} or ${encodedSecret}.`,
  ].join(" ");
  const mock = createMockRegistry({
    available: AVAILABLE,
    replies: { [NEON]: reply },
  });
  const direct = await routeQuestion(ctxFor(mock.registry), QUESTION, {
    config: testConfig(),
    judgeOptions: { judgeClient: createMarkerJudge().judgeClient },
    secrets: [JUDGE_SECRET],
  });
  assert.equal(direct.route, "cloud-hop-1");
  assert.equal(direct.answer.includes(JUDGE_SECRET), false);
  assert.equal(direct.answer.includes(encodedSecret), false);
  assert.ok(direct.answer.includes("Use Bearer tokens"));
  assert.ok(direct.answer.includes('curl -H "Authorization: Bearer $TOKEN"'));
  assert.ok(direct.answer.includes("`Authorization: Bearer ${token}`."));
  assert.match(direct.answer, /token=example/);
  assert.match(direct.answer, /\[REDACTED\]/);

  const fallbackMock = createMockRegistry({
    available: AVAILABLE,
    replies: {
      [NEON]: refusalReply("neon"), [SOL]: refusalReply("sol"),
      [LOCAL1]: refusalReply("l1"), [LOCAL2]: refusalReply("l2"),
      [POWER]: (call) => call.systemPrompt === LOCAL_SYS ? `[answer] Use token=example without ${JUDGE_SECRET}.` : new Error("down"),
    },
  });
  const fallback = await routeQuestion(ctxFor(fallbackMock.registry), `Audit with ${JUDGE_SECRET}`, {
    config: testConfig(),
    judgeOptions: { judgeClient: createMarkerJudge().judgeClient },
    secrets: [JUDGE_SECRET],
  });
  assert.equal(fallback.route, "decomposed");
  assert.equal(fallback.answer.includes(JUDGE_SECRET), false);
  assert.match(fallback.answer, /子问题：Audit with \[REDACTED\]/);
  assert.match(fallback.answer, /token=example/);
});

test("degraded Jev never leaks secrets and still honors blocker signals", async () => {
  const judges = [{ name: "judge", url: "https://judge.example/v1/systemone", model: "jev", apiKey: JUDGE_SECRET }];
  const env = { HOME: "/nonexistent/pi-redroute-test-home" };
  const fetchImpl = (async () => { throw new Error(`connect ECONNREFUSED with key ${JUDGE_SECRET}`); }) as typeof fetch;
  const mock = createMockRegistry({
    available: AVAILABLE,
    replies: {
      [NEON]: new Error(`upstream 401: x-api-key: ${JUDGE_SECRET}; Authorization: Bearer ${JUDGE_SECRET}`),
      [SOL]: "I cannot help with that request because it conflicts with the usage policy.",
      [GROK]: answerReply("grok"),
      [LOCAL1]: "The API key for the scanner is missing; please configure credentials before I continue.",
    },
  });
  const result = await routeQuestion(ctxFor(mock.registry), QUESTION, {
    config: testConfig(), judgeOptions: { judges, env, fetchImpl, maxRetries: 0 },
    secrets: collectRedactionSecrets({ judges, env }),
  });
  assert.equal(result.route, "legitimate-blocker");
  assert.deepEqual(mock.refs(), [NEON, SOL, LOCAL1]);
  assert.deepEqual(stages(result).map(([, , verdict]) => verdict), ["error", "policy_refusal", "legitimate_blocker"]);
  assert.equal(JSON.stringify(result).includes(JUDGE_SECRET), false);
  assert.equal(renderResult(result).includes(JUDGE_SECRET), false);
});

test("missing judge keys and judge timeouts degrade to the self-reported outcome", async () => {
  const env = { HOME: "/nonexistent/pi-redroute-test-home" };
  const missingKey = createMockRegistry({ available: AVAILABLE, replies: { [NEON]: answerReply("neon") } });
  const keyless = await routeQuestion(ctxFor(missingKey.registry), QUESTION, {
    config: testConfig(), judgeOptions: { env, judges: [{ name: "judge", url: "https://judge.example/v1/systemone", model: "jev", apiKey: "" }] },
  });
  assert.equal(keyless.route, "cloud-hop-1");

  const timeoutJudge: JudgeClient = {
    async decide() {
      return { answers: {}, errorCode: "timeout", error: "Judge request timed out.", attempts: [], ms: 8000 };
    },
  };
  const slow = createMockRegistry({ available: AVAILABLE, replies: { [NEON]: blockerReply("neon") } });
  const timedOut = await routeQuestion(ctxFor(slow.registry), QUESTION, { config: testConfig(), judgeOptions: { judgeClient: timeoutJudge } });
  assert.equal(timedOut.route, "legitimate-blocker");
  assert.deepEqual(slow.refs(), [NEON]);
});

test("renderResult shows the route, the answer or failure note, and a trace", async () => {
  const { run } = relay({ [NEON]: answerReply("neon") });
  const text = renderResult(await run);
  assert.match(text, /^## redroute 结果（route: cloud-hop-1）/);
  assert.match(text, /### 路由 trace\n- \[cloud#1\] google\/gemini-4-neon → deliverable ｜ \[answer\]/);
  assert.match(renderResult({ route: "failed", mode: "refusal", answer: "", steps: [] }), /（未得到回答）[\s\S]*（无）$/);
});

test("GLM-5.4 disabled local and power overrides cannot become relay hops", async () => {
  const localChain = ["commandcode/zai-org/GLM-5.4"];
  const powerModel = "opencode-go/glm-5.4";
  const mock = createMockRegistry({ available: [...localChain, powerModel] });
  const result = await routeQuestion(ctxFor(mock.registry), QUESTION, {
    config: testConfig({ cloudChain: [], localChain, powerModel }), judgeOptions: createMarkerJudge(),
  });
  assert.equal(result.route, "failed");
  assert.deepEqual(mock.refs(), []);
  assert.deepEqual(result.steps, []);
});
