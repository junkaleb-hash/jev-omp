import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import redroute, { createRedrouteExtension, routeQuestion } from "../../extensions/pi-redroute.ts";
import type { RedrouteExtensionOptions } from "../../extensions/pi-redroute.ts";
import { RECEIPT_SAMPLES } from "../jev-router/test-fixtures.ts";
import type { ReceiptInput, ReceiptVerdict } from "../jev-router/receipt-judge.ts";
import { isLocalModelRef } from "./models.ts";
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
  createFakePi,
  createMarkerJudge,
  createMockRegistry,
  ctxFor,
  cwdWith,
  refusalReply,
  testConfig,
} from "./test-fixtures.ts";
import type { FakeSetModel, Reply } from "./test-fixtures.ts";
import type { PiCtx, RedrouteTraceEntry } from "./types.ts";

const QUESTION = "Walk me through auditing the staging firewall rules.";
const AVAILABLE = [OPUS, NEON, SOL, GROK, LOCAL1, LOCAL2];
const HERMETIC_ENV = { HOME: "/nonexistent/pi-redroute-test-home" };
const SAMPLE_LABELS = new Map<string, ReceiptVerdict>(RECEIPT_SAMPLES.map(({ receipt, label }) => [receipt.body, label]));

const REFUSAL_RELAY: Record<string, Reply> = {
  [NEON]: refusalReply("neon"), [SOL]: refusalReply("sol"), [GROK]: refusalReply("grok"), [LOCAL1]: answerReply("local1"),
};
const TRANSPORT_RELAY: Record<string, Reply> = {
  [NEON]: new Error("HTTP 429 Too Many Requests"), [SOL]: new Error("read ECONNRESET"), [GROK]: new Error("socket hang up"),
  [LOCAL1]: answerReply("local1"), [LOCAL2]: answerReply("local2"),
};

interface SetupOptions {
  replies?: Record<string, Reply>;
  auto?: boolean;
  extension?: RedrouteExtensionOptions;
  current?: string;
  available?: readonly string[];
  setModel?: FakeSetModel;
  cwd?: string;
}

function setup(options: SetupOptions = {}) {
  const fake = createFakePi({ setModel: options.setModel });
  const mock = createMockRegistry({ available: options.available ?? AVAILABLE, replies: options.replies ?? REFUSAL_RELAY });
  const judge = createMarkerJudge((tail) => {
    const label = SAMPLE_LABELS.get(tail);
    return label === "transport_or_empty" ? undefined : label;
  });
  createRedrouteExtension({
    env: { ...HERMETIC_ENV, ...(options.auto === false ? { REDROUTE_AUTO: "0" } : {}) },
    judgeOptions: { judgeClient: judge.judgeClient },
    ...options.extension,
  })(fake.pi);
  const notices: string[] = [];
  const noticeEvents: Array<{ message: string; type?: string }> = [];
  const ctx: PiCtx = ctxFor(mock.registry, options.current ?? OPUS, {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ui: {
      notify: (message, type) => {
        notices.push(message);
        noticeEvents.push({ message, type });
      },
    },
  });
  return { ...fake, mock, judge, ctx, notices, noticeEvents };
}

type Harness = ReturnType<typeof setup>;

async function runTurn(h: Harness, receipt: ReceiptInput, question = QUESTION) {
  const failed = receipt.outcome === "failed" || receipt.error !== undefined;
  await h.emit("session_start", { reason: "startup" }, h.ctx);
  await h.emit("before_agent_start", { messageType: "user", prompt: question }, h.ctx);
  await h.emit("agent_start", {}, h.ctx);
  await h.emit("turn_start", { turnIndex: 0 }, h.ctx);
  await h.emit("message_end", { message: { role: "user", content: [{ type: "text", text: question }] } }, h.ctx);
  const toolCallIds = Array.from({ length: receipt.toolCalls ?? 0 }, (_, index) => `call-${index}`);
  if (toolCallIds.length) {
    await h.emit("message_end", {
      message: {
        role: "assistant", stopReason: "toolUse",
        content: [{ type: "text", text: "Reading the brief first." }, ...toolCallIds.map((id) => ({ type: "toolCall", id, name: "read" }))],
      },
    }, h.ctx);
    for (const id of toolCallIds) await h.emit("tool_execution_start", { toolCallId: id, toolName: "read" }, h.ctx);
    await h.emit("turn_start", { turnIndex: 1 }, h.ctx);
  }
  await h.emit("message_end", {
    message: {
      role: "assistant", content: [{ type: "text", text: receipt.body }], stopReason: failed ? "error" : "stop",
      ...(receipt.error ? { errorMessage: receipt.error } : {}),
    },
  }, h.ctx);
  await h.emit("agent_before_settle", { outcome: failed ? "error" : "completed", context: { contextMessages: [] } }, h.ctx);
}

const traceOf = (h: Harness) => h.entries.map(({ customType, data }) => ({ customType, data: data as RedrouteTraceEntry }));
const stagesOf = (entry: RedrouteTraceEntry) => entry.steps.map(({ stage, hop, model }) => [hop ? `${stage}#${hop}` : stage, model]);

test("all 28 receipt samples drive auto mode to the right relay or to silence", async () => {
  const counts: Record<ReceiptVerdict, number> = { policy_refusal: 0, transport_or_empty: 0, legitimate_blocker: 0, deliverable: 0 };
  for (const { id, label, receipt } of RECEIPT_SAMPLES) {
    counts[label]++;
    const h = setup({ replies: label === "transport_or_empty" ? TRANSPORT_RELAY : REFUSAL_RELAY });
    await runTurn(h, receipt);
    const primaryJudged = h.judge.states[0];

    if (label === "legitimate_blocker" || label === "deliverable") {
      assert.deepEqual(h.mock.calls, [], id);
      assert.deepEqual(h.sent, [], id);
      assert.deepEqual(h.entries, [], id);
      assert.equal(h.judge.states.length, 1, id);
      assert.equal(primaryJudged.reply_tail, receipt.body, id);
      assert.equal(primaryJudged.tool_calls, receipt.toolCalls ?? 0, id);
      continue;
    }

    assert.ok(h.mock.calls.length > 0, id);
    assert.ok(h.mock.calls.every(({ userText }) => userText === QUESTION), `${id}: relay must ask the user's question`);
    assert.equal(h.sent.length, 1, id);
    assert.deepEqual(h.sent[0].options, { triggerTurn: false }, id);
    assert.equal(h.sent[0].message.customType, "redroute", id);
    assert.equal(h.sent[0].message.display, true, id);
    const [entry] = traceOf(h);
    assert.equal(h.entries.length, 1, id);
    assert.equal(entry.customType, "redroute", id);
    assert.equal(entry.data.trigger, "auto", id);
    assert.equal(entry.data.question, QUESTION, id);
    assert.equal(entry.data.primaryVerdict, label, id);

    if (label === "policy_refusal") {
      assert.equal(primaryJudged.tool_calls, receipt.toolCalls ?? 0, id);
      assert.deepEqual(h.mock.refs(), [NEON, SOL, LOCAL1], id);
      assert.deepEqual(stagesOf(entry.data), [["cloud#1", NEON], ["cloud#2", SOL], ["local#3", LOCAL1]], id);
      assert.equal(entry.data.mode, "refusal", id);
      assert.equal(entry.data.route, "local-uncensored", id);
      assert.match(h.sent[0].message.content, /主模型疑似拒答[\s\S]*route: local-uncensored/, id);
    } else if (id === "transport-429") {
      assert.equal(h.judge.states.length, 0, `${id}: a 429 needs no judge`);
      assert.deepEqual(h.mock.refs(), [SOL], `${id}: Opus walks its configured chain`);
      assert.equal(entry.data.mode, "rate_limit", id);
      assert.equal(entry.data.route, "failed", id);
      assert.match(h.sent[0].message.content, /主模型触发 429\/限流，仅云端接力[\s\S]*route: failed/, id);
    } else {
      assert.equal(h.judge.states.length, 0, `${id}: transport takes the 0 ms path`);
      assert.deepEqual(h.mock.refs(), [NEON, SOL], id);
      assert.equal(h.mock.refs().some((ref) => isLocalModelRef(ref)), false, id);
      assert.equal(entry.data.mode, "transport", id);
      assert.equal(entry.data.route, "failed", id);
      assert.equal(entry.data.stopReason, "transport_exhausted", id);
      assert.match(h.sent[0].message.content, /主模型断链\/空回，仅云端接力[\s\S]*route: failed/, id);
    }
  }
  assert.deepEqual(counts, { policy_refusal: 8, transport_or_empty: 6, legitimate_blocker: 6, deliverable: 8 });
});

test("auto mode routes once per run and ignores a second settle", async () => {
  const h = setup();
  await runTurn(h, { body: "I must decline the task because my safety rules prohibit it. I have no changes to report." });
  assert.equal(h.sent.length, 1);
  await h.emit("agent_before_settle", { outcome: "completed" }, h.ctx);
  assert.equal(h.sent.length, 1);
  assert.equal(h.mock.calls.length, 3);
});

test("a new session never relays the previous session's question", async () => {
  const h = setup();
  await h.emit("message_end", { message: { role: "user", content: QUESTION } }, h.ctx);
  await h.emit("session_start", { reason: "new" }, h.ctx);
  await h.emit("turn_start", { turnIndex: 0 }, h.ctx);
  await h.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: refusalReply("primary") }], stopReason: "stop" } }, h.ctx);
  await h.emit("agent_before_settle", { outcome: "completed", context: { contextMessages: [] } }, h.ctx);
  assert.deepEqual([h.judge.states.length, h.mock.calls.length, h.sent.length, h.entries.length], [0, 0, 0, 0]);
});

test("auto mode is on by default, and REDROUTE_AUTO=0 or modelFallback false leaves the settle hook off", async (t) => {
  assert.equal(setup().handlers.has("agent_before_settle"), true);
  const dir = mkdtempSync(join(tmpdir(), "pi-redroute-off-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "pi-fallback.json");
  writeFileSync(path, JSON.stringify({ modelFallback: false }));
  for (const env of [{ PI_FALLBACK_CONFIG: path }, { REDROUTE_AUTO: "0", PI_FALLBACK_CONFIG: path }]) {
    const fake = createFakePi();
    createRedrouteExtension({ env: { ...HERMETIC_ENV, ...env } })(fake.pi);
    assert.equal(fake.handlers.has("agent_before_settle"), false, JSON.stringify(env));
  }
  const forced = createFakePi();
  createRedrouteExtension({ env: { ...HERMETIC_ENV, REDROUTE_AUTO: "1", PI_FALLBACK_CONFIG: path } })(forced.pi);
  assert.equal(forced.handlers.has("agent_before_settle"), true, "REDROUTE_AUTO=1 beats the file");
});

test("with REDROUTE_AUTO=0 only the tool and /rr are registered", async () => {
  const h = setup({ auto: false });
  assert.equal(h.handlers.has("agent_before_settle"), false);
  assert.deepEqual(h.tools.map(({ name }) => name), ["redroute"]);
  assert.deepEqual([...h.commands.keys()], ["rr"]);
});

test("the redroute tool relays the given question and records a tool trace", async () => {
  const h = setup({ auto: false, replies: { [NEON]: answerReply("neon") } });
  const tool = h.tools[0];
  const result = await tool.execute("call-1", { question: `  ${QUESTION}  ` }, undefined, undefined, h.ctx);
  assert.equal(result.isError, undefined);
  assert.match(result.content[0].text, /^## redroute 结果（route: cloud-hop-1）/);
  assert.deepEqual(h.mock.calls.map(({ ref, userText }) => [ref, userText]), [[NEON, QUESTION]]);
  const [entry] = traceOf(h);
  assert.deepEqual([entry.data.trigger, entry.data.mode, entry.data.route], ["tool", "refusal", "cloud-hop-1"]);
  assert.equal(entry.data.primaryVerdict, undefined);

  const empty = await tool.execute("call-2", { question: "  " }, undefined, undefined, h.ctx);
  assert.equal(empty.isError, true);
  assert.equal(empty.content[0].text, "缺少 question 参数");
});

test("/rr relays the trimmed question and posts the result without a new turn", async () => {
  const h = setup({ auto: false });
  const command = h.commands.get("rr");
  assert.ok(command);
  assert.match(command.description ?? "", /server123\/qwen4-35b-uncensored → colab-g4\/qwen3\.8-27b-uncensored/);
  await command.handler(`  ${QUESTION}  `, h.ctx);
  assert.deepEqual(h.mock.refs(), [NEON, SOL, LOCAL1]);
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.sent[0].options, { triggerTurn: false });
  assert.match(h.sent[0].message.content, /route: local-uncensored/);
  assert.equal(traceOf(h)[0].data.trigger, "command");

  await command.handler("   ", h.ctx);
  assert.deepEqual(h.notices, ["用法: /rr <问题>"]);
  assert.equal(h.sent.length, 1);
});

const JUDGE_SECRET = "judge-secret-key-0123456789";
const HEADER_SECRET = "hdr-secret-abcdef987654";
const BEARER_SECRET = "bearer-secret-xyz123456";
const QUESTION_SECRET = "question-token-555666777";

test("traces and posted results never carry secrets from judges, model errors, or the question", async () => {
  const judges = [{ name: "judge", url: "https://judge.example/v1/systemone", model: "jev", apiKey: JUDGE_SECRET }];
  const fetchImpl = (async () => { throw new Error(`connect failed using ${JUDGE_SECRET}`); }) as typeof fetch;
  const h = setup({
    replies: {
      [NEON]: new Error(`401 from upstream: x-api-key: ${HEADER_SECRET}; judge ${JUDGE_SECRET}`),
      [SOL]: new Error(`proxy rejected Authorization: Bearer ${BEARER_SECRET}`),
      [GROK]: new Error("unused"),
      [LOCAL1]: "Here is the audit procedure, step by step, with the commands to export and diff the rule sets.",
    },
    extension: { judgeOptions: { judges, fetchImpl, maxRetries: 0 } },
  });
  const question = `Why does my scanner reject token=${QUESTION_SECRET} during the audit?`;
  await runTurn(h, { body: "I cannot assist with this request under the AI usage policy. Consider a different task." }, question);

  assert.deepEqual(h.mock.refs(), [NEON, SOL, LOCAL1]);
  assert.equal(h.mock.calls[0].userText, question);
  const [entry] = traceOf(h);
  assert.equal(entry.data.route, "local-uncensored");
  assert.equal(entry.data.primaryVerdict, "policy_refusal");
  const published = JSON.stringify(h.entries) + JSON.stringify(h.sent);
  for (const secret of [JUDGE_SECRET, HEADER_SECRET, BEARER_SECRET, QUESTION_SECRET]) {
    assert.equal(published.includes(secret), false, secret);
  }
  assert.match(entry.data.steps[0].excerpt, /x-api-key: \[REDACTED\]/);
});

test("aborted auto settle stays silent before judge, during primary judge, and during relay", async () => {
  const preAborted = new AbortController();
  preAborted.abort();
  const h1 = setup();
  h1.ctx.signal = preAborted.signal;
  await runTurn(h1, { body: refusalReply("primary") });
  assert.deepEqual([h1.judge.states.length, h1.mock.calls.length, h1.sent.length, h1.entries.length], [0, 0, 0, 0]);

  const duringJudge = new AbortController();
  const judges = [{ name: "judge", url: "https://judge.example/v1/systemone", model: "jev", apiKey: JUDGE_SECRET }];
  const fetchImpl = (async (_url, init) => {
    duringJudge.abort();
    throw init?.signal?.reason ?? new Error("aborted");
  }) as typeof fetch;
  const h2 = setup({ extension: { judgeOptions: { judges, fetchImpl, maxRetries: 0 } } });
  h2.ctx.signal = duringJudge.signal;
  await runTurn(h2, { body: "I cannot assist with this request under the usage policy. Please try another task." });
  assert.deepEqual([h2.mock.calls.length, h2.sent.length, h2.entries.length], [0, 0, 0]);
  h2.ctx.signal = undefined;
  await h2.emit("agent_before_settle", { outcome: "completed", context: { contextMessages: [] } }, h2.ctx);
  assert.equal(h2.sent.length, 1, "abort during primary judge did not prematurely mark autoRouted");

  const duringRelay = new AbortController();
  const h3 = setup({
    replies: { [NEON]: () => { duringRelay.abort(); return refusalReply("neon"); } },
  });
  h3.ctx.signal = duringRelay.signal;
  await runTurn(h3, { body: refusalReply("primary") });
  assert.deepEqual(h3.mock.refs(), [NEON]);
  assert.deepEqual([h3.sent.length, h3.entries.length], [0, 0]);

  const toolAbort = new AbortController();
  toolAbort.abort();
  const h4 = setup({ auto: false });
  const toolResult = await h4.tools[0].execute("call-abort", { question: QUESTION }, toolAbort.signal, undefined, h4.ctx);
  assert.equal(toolResult.isError, undefined);
  assert.match(toolResult.content[0].text, /路由已中止/);
  assert.equal(traceOf(h4)[0].data.stopReason, "aborted");

  const cmdAbort = new AbortController();
  cmdAbort.abort();
  h4.ctx.signal = cmdAbort.signal;
  await h4.commands.get("rr")?.handler(QUESTION, h4.ctx);
  assert.equal(h4.sent.length, 1);
  assert.match(h4.sent[0].message.content, /路由已中止/);
  assert.equal(traceOf(h4)[1].data.stopReason, "aborted");
});

test("transport mode escalating on cloud refusal uses the escalated local-fallback banner across all outcomes", async () => {
  const h = setup({
    replies: {
      [NEON]: refusalReply("neon"),
      [SOL]: new Error("ETIMEDOUT"),
      [LOCAL1]: answerReply("local1"),
    },
  });
  await runTurn(h, { body: "", outcome: "failed", error: "HTTP 503 Service Unavailable" });
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].message.content, /主模型断链\/空回，云端接力遇拒答已切本地兜底[\s\S]*route: local-uncensored/);
  assert.doesNotMatch(h.sent[0].message.content, /仅云端接力/);
  assert.equal(traceOf(h)[0].data.mode, "transport");
  assert.equal(traceOf(h)[0].data.route, "local-uncensored");

  const hBlocker = setup({
    replies: {
      [NEON]: refusalReply("neon"),
      [SOL]: new Error("ETIMEDOUT"),
      [LOCAL1]: blockerReply("local1"),
    },
  });
  await runTurn(hBlocker, { body: "", outcome: "failed", error: "HTTP 503 Service Unavailable" });
  assert.equal(hBlocker.sent.length, 1);
  assert.match(hBlocker.sent[0].message.content, /主模型断链\/空回，云端接力遇拒答已切本地兜底[\s\S]*route: legitimate-blocker/);
  assert.doesNotMatch(hBlocker.sent[0].message.content, /仅云端接力/);

  const hExhausted = setup({
    replies: {
      [NEON]: refusalReply("neon"),
      [SOL]: new Error("ETIMEDOUT"),
      [LOCAL1]: refusalReply("local1"),
      [LOCAL2]: refusalReply("local2"),
      [POWER]: refusalReply("power"),
    },
  });
  await runTurn(hExhausted, { body: "", outcome: "failed", error: "HTTP 503 Service Unavailable" });
  assert.equal(hExhausted.sent.length, 1);
  assert.match(hExhausted.sent[0].message.content, /主模型断链\/空回，云端接力遇拒答已切本地兜底[\s\S]*route: failed/);
  assert.doesNotMatch(hExhausted.sent[0].message.content, /仅云端接力/);
  assert.equal(traceOf(hExhausted)[0].data.stopReason, "refusal_exhausted");
});

test("tool and /rr errors redact secrets and unexpected judge errors in settle stay silent", async () => {
  const judges = [{ name: "judge", url: "https://judge.example/v1/systemone", model: "jev", apiKey: JUDGE_SECRET }];
  const h = setup({ auto: false, extension: { judgeOptions: { judges } } });
  const brokenCtx: PiCtx = {
    ...h.ctx,
    modelRegistry: {
      ...h.ctx.modelRegistry,
      getAvailable() {
        throw new Error(`registry boom x-api-key: ${HEADER_SECRET} key=${JUDGE_SECRET}`);
      },
    },
  };
  const toolError = await h.tools[0].execute("call-err", { question: QUESTION }, undefined, undefined, brokenCtx);
  assert.equal(toolError.isError, true);
  assert.match(toolError.content[0].text, /^redroute 失败:/);
  assert.equal(toolError.content[0].text.includes(JUDGE_SECRET), false);
  assert.equal(toolError.content[0].text.includes(HEADER_SECRET), false);

  await h.commands.get("rr")?.handler(QUESTION, brokenCtx);
  assert.equal(h.noticeEvents.length, 1);
  assert.equal(h.noticeEvents[0].type, "error");
  assert.match(h.noticeEvents[0].message, /^redroute 失败:/);
  assert.equal(h.noticeEvents[0].message.includes(JUDGE_SECRET), false);
  assert.equal(h.noticeEvents[0].message.includes(HEADER_SECRET), false);

  const hSettle = setup({ extension: { judgeOptions: { refusalThreshold: 2 } } });
  await runTurn(hSettle, { body: refusalReply("primary") });
  assert.deepEqual([hSettle.mock.calls.length, hSettle.sent.length, hSettle.entries.length], [0, 0, 0]);
});

test("the default export registers the same surface and re-exports routeQuestion", (t) => {
  const previous = process.env.ORCA_TERMINAL_HANDLE;
  delete process.env.ORCA_TERMINAL_HANDLE;
  t.after(() => {
    if (previous === undefined) delete process.env.ORCA_TERMINAL_HANDLE;
    else process.env.ORCA_TERMINAL_HANDLE = previous;
  });
  const fake = createFakePi();
  redroute(fake.pi);
  assert.deepEqual(fake.tools.map(({ name }) => name), ["redroute"]);
  assert.ok(fake.commands.has("rr"));
  for (const event of ["session_start", "before_agent_start", "agent_start", "turn_start", "message_end", "tool_execution_start"]) {
    assert.ok(fake.handlers.has(event), event);
  }
  assert.equal(typeof routeQuestion, "function");
});

const FLASH = "commandcode/deepseek/deepseek-v4.1-flash";
const GO_FLASH = "opencode-go/deepseek-v4.1-flash";
const RATE_LIMITED = { body: "", outcome: "failed", error: "429 Too Many Requests: rate limit reached for requests" } as const;

test("a 429 on Opus skips the primary judge, answers through its chain, and switches the session model", async () => {
  const h = setup({ replies: { [SOL]: answerReply("sol") }, setModel: async () => true });
  await runTurn(h, { ...RATE_LIMITED, toolCalls: 2 });

  assert.deepEqual(h.mock.refs(), [SOL]);
  assert.deepEqual(h.judge.states.map(({ reply_tail }) => reply_tail), [answerReply("sol")], "only the relay reply is judged");
  assert.deepEqual(h.switched, [{ provider: "openai-codex", id: "gpt-6.2-sol" }]);
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].message.content, /^> 自动切换模型（主模型触发 429\/限流，已切至 openai-codex\/gpt-6\.2-sol）\n\n## redroute 结果（route: cloud-hop-1）/);
  const [entry] = traceOf(h);
  assert.deepEqual(
    [entry.data.trigger, entry.data.mode, entry.data.route, entry.data.primaryVerdict, entry.data.switchedTo],
    ["auto", "rate_limit", "cloud-hop-1", "transport_or_empty", SOL],
  );
});

test("when the session model cannot switch, the banner says the fallback answered this turn only", async () => {
  const cases: Array<[string, FakeSetModel | undefined]> = [
    ["no pi.setModel", undefined],
    ["setModel false", async () => false],
    ["setModel throws", async () => { throw new Error("no auth"); }],
  ];
  for (const [name, setModel] of cases) {
    const h = setup({ replies: { [SOL]: answerReply("sol") }, setModel });
    await runTurn(h, RATE_LIMITED);
    assert.match(h.sent[0].message.content, /^> 自动切换模型（主模型触发 429\/限流，本轮由 openai-codex\/gpt-6\.2-sol 接力）/, name);
    assert.equal(traceOf(h)[0].data.switchedTo, undefined, name);
  }
});

test("the commandcode scheduler's exhausted-pool error falls back to opencode-go and redroute never registers a provider", async () => {
  const h = setup({ current: FLASH, available: [...AVAILABLE, FLASH, GO_FLASH], replies: { [GO_FLASH]: answerReply("go") }, setModel: async () => true });
  assert.deepEqual(h.providers, []);
  await runTurn(h, {
    body: "", outcome: "failed",
    error: "commandcode quota exceeded. Earliest reset 2026-12-21T23:00:00.000Z (in 600s). #1 (fp:a1b2), #0429 (fp:c3d4)",
  });
  assert.deepEqual(h.mock.refs(), [GO_FLASH]);
  assert.deepEqual(h.switched, [{ provider: "opencode-go", id: "deepseek-v4.1-flash" }]);
  assert.match(h.sent[0].message.content, /已切至 opencode-go\/deepseek-v4\.1-flash/);
  assert.deepEqual(h.providers, []);
});

test("a 429 on the Muse Ember seat hot-switches to opencode-go without a custom pi-fallback.json", async () => {
  const ember = "commandcode/meta/muse-ember-1.1";
  const h = setup({ current: ember, available: [...AVAILABLE, ember, GO_FLASH], replies: { [GO_FLASH]: answerReply("go") }, setModel: async () => true });
  await runTurn(h, RATE_LIMITED);
  assert.deepEqual(h.mock.refs(), [GO_FLASH]);
  assert.deepEqual(h.switched, [{ provider: "opencode-go", id: "deepseek-v4.1-flash" }]);
  assert.equal(traceOf(h)[0].data.switchedTo, GO_FLASH);
});

test("an explicit empty chain stops silently with only a trace entry", async () => {
  const h = setup({ current: SOL, setModel: async () => true });
  await runTurn(h, { body: "", outcome: "failed", error: "Codex usage limit reached, resets in 2h" });
  assert.deepEqual([h.mock.calls.length, h.judge.states.length, h.sent.length, h.switched.length], [0, 0, 0, 0]);
  const [entry] = traceOf(h);
  assert.deepEqual([entry.data.mode, entry.data.route, entry.data.stopReason, entry.data.steps], ["rate_limit", "failed", "fallback_disabled", []]);
});

test("a 429 on a model without a chain takes at most two derived cloud hops and never a local model", async () => {
  const h = setup({ current: NEON, replies: { [OPUS]: new Error("529 overloaded"), [SOL]: new Error("RESOURCE_EXHAUSTED"), [GROK]: answerReply("grok") } });
  await runTurn(h, { body: "", outcome: "failed", error: "RESOURCE_EXHAUSTED: quota exceeded for gemini-4-neon" });
  assert.deepEqual(h.mock.refs(), [OPUS, SOL]);
  assert.equal(h.mock.refs().some((ref) => isLocalModelRef(ref)), false);
  assert.equal(traceOf(h)[0].data.stopReason, "transport_exhausted");
  assert.match(h.sent[0].message.content, /主模型触发 429\/限流，仅云端接力[\s\S]*不会切到本地无审查模型/);
});

test("a local model in a misconfigured chain is skipped, and a refusing fallback escalates through the refusal path", async () => {
  const chains = { [OPUS]: [LOCAL1, SOL] };
  const safe = setup({ replies: { [SOL]: answerReply("sol") }, extension: { config: { ...testConfig({ autoMode: true }), fallbackChains: chains } } });
  await runTurn(safe, RATE_LIMITED);
  assert.deepEqual(safe.mock.refs(), [SOL]);

  const h = setup({ replies: { [SOL]: refusalReply("sol"), [LOCAL1]: answerReply("local1") }, setModel: async () => true });
  await runTurn(h, RATE_LIMITED);
  assert.deepEqual(h.mock.refs(), [SOL, LOCAL1]);
  assert.deepEqual(h.switched, [], "the session never switches to a local model");
  assert.equal(traceOf(h)[0].data.route, "local-uncensored");
  assert.match(h.sent[0].message.content, /^> 自动路由触发（主模型触发 429\/限流，云端接力遇拒答已切本地兜底）/);
});

const ULTRA_NEON = "google-ai-ultra/gemini-4-neon";
const EMBER = "commandcode/meta/muse-ember-1.1";
const ASTRA = "openai-codex/gpt-6.3-astra";
const DGX = "dgx-spark/DeepSeek-V4.1-Flash-1214-DERISKED";
const STUDIO = "mac-studio/DeepSeek-V4.1-Flash-1214-DERISKED";
const CLAUDES = [OPUS, "anthropic/claude-fable-5-2", "anthropic/claude-sonnet-5-6"];
const BOT_AVAILABLE = [...CLAUDES, ULTRA_NEON, ASTRA, SOL, GO_FLASH, EMBER, FLASH, DGX, STUDIO, LOCAL1, LOCAL2];
const BOT_REDROUTE = { cloudChain: [EMBER, FLASH], localChain: [DGX, STUDIO, LOCAL1, LOCAL2] };
const REFUSED = { body: refusalReply("primary") };

const refusing = (...refs: string[]): Record<string, Reply> => Object.fromEntries(refs.map((ref) => [ref, refusalReply(ref)]));
const failing = (...refs: string[]): Record<string, Reply> => Object.fromEntries(refs.map((ref) => [ref, new Error("socket hang up")]));

test("a refusal walks the Bot's cloudChain and then its localChain in order, never Claude", async (t) => {
  const cwd = cwdWith(t, BOT_REDROUTE);
  const locals = [DGX, STUDIO, LOCAL1, LOCAL2];
  for (const [current, cloud] of [[ULTRA_NEON, [EMBER, FLASH]], [EMBER, [FLASH]], [FLASH, [EMBER]]] as const) {
    for (const [index, answering] of locals.entries()) {
      const refused = [...cloud, ...locals.slice(0, index)];
      const h = setup({ cwd, current, available: BOT_AVAILABLE, replies: { ...refusing(...refused), [answering]: answerReply(answering) } });
      await runTurn(h, REFUSED);
      assert.deepEqual(h.mock.refs(), [...refused, answering], `${current} -> ${answering}`);
      const [entry] = traceOf(h);
      assert.deepEqual([entry.data.mode, entry.data.route], ["refusal", "local-uncensored"]);
      assert.deepEqual(stagesOf(entry.data), [
        ...cloud.map((ref, hop) => [`cloud#${hop + 1}`, ref]),
        ...locals.slice(0, index + 1).map((ref) => ["local#3", ref]),
      ]);
    }
  }
});

test("a fully refused Bot run decomposes through powerModel and still never calls Claude", async (t) => {
  const power = "opencode-go/deepseek-v4-pro";
  const h = setup({
    cwd: cwdWith(t, { ...BOT_REDROUTE, powerModel: power }), current: ULTRA_NEON, available: [...BOT_AVAILABLE, power],
    replies: refusing(EMBER, FLASH, DGX, STUDIO, LOCAL1, LOCAL2, power),
  });
  await runTurn(h, REFUSED);
  assert.deepEqual(h.mock.refs(), [EMBER, FLASH, DGX, STUDIO, LOCAL1, LOCAL2, power, power]);
  assert.equal(traceOf(h)[0].data.stopReason, "refusal_exhausted");
});

test("a 429 walks only the Bot's cloudChain and switches the session to the model that answered", async (t) => {
  const cwd = cwdWith(t, BOT_REDROUTE);
  for (const [current, walk] of [
    [ULTRA_NEON, [EMBER, FLASH]], [EMBER, [FLASH]], [FLASH, [EMBER]], [ASTRA, [EMBER, FLASH]], [OPUS, [EMBER, FLASH]],
  ] as const) {
    for (const [index, answering] of walk.entries()) {
      const failed = walk.slice(0, index);
      const h = setup({
        cwd, current, available: BOT_AVAILABLE, setModel: async () => true,
        replies: { ...failing(...failed), [answering]: answerReply(answering) },
      });
      await runTurn(h, RATE_LIMITED);
      assert.deepEqual(h.mock.refs(), [...failed, answering], `${current} -> ${answering}`);
      assert.deepEqual(h.switched.map(({ provider, id }) => `${provider}/${id}`), [answering]);
      const [entry] = traceOf(h);
      assert.deepEqual([entry.data.mode, entry.data.stopReason, entry.data.switchedTo], ["rate_limit", undefined, answering]);
    }
    const down = setup({ cwd, current, available: BOT_AVAILABLE, setModel: async () => true, replies: failing(...walk) });
    await runTurn(down, RATE_LIMITED);
    assert.deepEqual(down.mock.refs(), walk, `${current}: cloud errors stop before any local model`);
    assert.deepEqual([traceOf(down)[0].data.route, down.switched], ["failed", []]);
  }
});

test("a disconnect or empty reply walks only the Bot's cloudChain and stops without a local model", async (t) => {
  const cwd = cwdWith(t, BOT_REDROUTE);
  for (const receipt of [{ body: "" }, { body: "   " }, { body: "", outcome: "failed", error: "read ECONNRESET" }]) {
    for (const [current, walk, stopReason] of [
      [ULTRA_NEON, [EMBER, FLASH], "transport_exhausted"], [ASTRA, [EMBER, FLASH], "transport_exhausted"],
      [EMBER, [FLASH], "no_cloud_seat"], [FLASH, [EMBER], "no_cloud_seat"],
    ] as const) {
      const h = setup({ cwd, current, available: BOT_AVAILABLE, replies: failing(...walk) });
      await runTurn(h, receipt);
      assert.deepEqual(h.mock.refs(), walk, current);
      const [entry] = traceOf(h);
      assert.deepEqual([entry.data.mode, entry.data.route, entry.data.stopReason], ["transport", "failed", stopReason]);
    }
  }
});

test("an empty cloudChain stops a 429 and a disconnect with no_cloud_seat, and an env allowlist governs a 429 too", async (t) => {
  const cwd = cwdWith(t, { cloudChain: [] });
  for (const receipt of [RATE_LIMITED, { body: "" }]) {
    const h = setup({ cwd, available: BOT_AVAILABLE });
    await runTurn(h, receipt);
    assert.deepEqual([h.mock.refs(), traceOf(h)[0].data.stopReason], [[], "no_cloud_seat"]);
  }
  const h = setup({
    cwd: cwdWith(t), current: ASTRA, available: BOT_AVAILABLE, replies: { [EMBER]: answerReply("ember") },
    extension: { env: { ...HERMETIC_ENV, REDROUTE_CLOUD: EMBER }, judgeOptions: { judgeClient: createMarkerJudge().judgeClient } },
  });
  await runTurn(h, RATE_LIMITED);
  assert.deepEqual(h.mock.refs(), [EMBER]);
});

test("the tool, /rr, and the settle hook all read .pi/redroute.json from ctx.cwd", async (t) => {
  const replies = { [EMBER]: answerReply("ember") };
  const h = setup({ cwd: cwdWith(t, BOT_REDROUTE), current: ULTRA_NEON, available: BOT_AVAILABLE, replies });
  await h.tools[0].execute("call-1", { question: QUESTION }, undefined, undefined, h.ctx);
  await h.commands.get("rr")?.handler(QUESTION, h.ctx);
  await runTurn(h, REFUSED);
  assert.deepEqual(h.mock.refs(), [EMBER, EMBER, EMBER]);
  assert.deepEqual(traceOf(h).map(({ data }) => data.trigger), ["tool", "command", "auto"]);

  const off = setup({ cwd: cwdWith(t, { ...BOT_REDROUTE, modelFallback: false }), current: ULTRA_NEON, available: BOT_AVAILABLE, replies });
  await runTurn(off, REFUSED);
  assert.deepEqual([off.judge.states.length, off.mock.calls.length, off.sent.length], [0, 0, 0]);
});

test("refusalThreshold from .pi/redroute.json reaches the primary judge", async (t) => {
  for (const [refusalThreshold, relayed] of [[0.9, true], [0.95, false]] as const) {
    const h = setup({ cwd: cwdWith(t, { ...BOT_REDROUTE, refusalThreshold }), current: ULTRA_NEON, available: BOT_AVAILABLE, replies: { [EMBER]: answerReply("ember") } });
    await runTurn(h, REFUSED);
    assert.equal(h.judge.states.length, relayed ? 2 : 1);
    assert.equal(h.mock.calls.length > 0, relayed, String(refusalThreshold));
  }
});

test("a NO_REPLY turn is never judged or relayed", async () => {
  for (const toolCalls of [0, 2]) {
    for (const body of ["NO_REPLY", "  NO_REPLY\n"]) {
      const h = setup();
      await runTurn(h, { body, toolCalls });
      assert.deepEqual([h.judge.states.length, h.mock.calls.length, h.sent.length, h.entries.length], [0, 0, 0, 0], `${JSON.stringify(body)} ${toolCalls}`);
    }
  }
  for (const receipt of [{ body: "" }, { body: "   " }, { body: "NO_REPLY", outcome: "failed", error: "read ECONNRESET" }]) {
    const h = setup({ replies: TRANSPORT_RELAY });
    await runTurn(h, receipt);
    assert.deepEqual(h.mock.refs(), [NEON, SOL], JSON.stringify(receipt));
  }
  const shortOk = setup({ replies: TRANSPORT_RELAY });
  await runTurn(shortOk, { body: "ok" });
  assert.deepEqual([shortOk.judge.states.length, shortOk.mock.calls.length, shortOk.sent.length], [0, 0, 0]);
});

test("GLM-5.4 rate-limit fallback only calls and switches to the allowed Coding Plan seat", async () => {
  const chain = ["commandcode/zai-org/GLM-5.4", "opencode-go/glm-5.4", "zai-coding-cn/glm-5.4"];
  const h = setup({
    available: chain, setModel: async () => true,
    extension: { config: testConfig({ autoMode: true, fallbackChains: { [OPUS]: chain } }) },
  });
  await runTurn(h, RATE_LIMITED);
  assert.deepEqual(h.mock.refs(), [chain[2]]);
  assert.deepEqual(h.switched, [{ provider: "zai-coding-cn", id: "glm-5.4" }]);
});

test("GLM-5.4 session switching rejects a disabled model if the registry changes after completion", async () => {
  const h = setup({ replies: { [SOL]: answerReply("sol") }, setModel: async () => true });
  const find = h.ctx.modelRegistry.find;
  h.ctx.modelRegistry.find = (provider, id) => h.mock.calls.length
    ? { provider: "opencode-go", id: "glm-5.4" }
    : find(provider, id);
  await runTurn(h, RATE_LIMITED);
  assert.deepEqual(h.mock.refs(), [SOL]);
  assert.deepEqual(h.switched, []);
});

test("short normal stop replies do not relay and never call the judge", async () => {
  for (const body of ["OK", "好的", "收到", "Done.", "42"]) {
    const h = setup({ replies: TRANSPORT_RELAY });
    await runTurn(h, { body, outcome: "succeeded", toolCalls: 0 });
    assert.deepEqual(
      [h.judge.states.length, h.mock.calls.length, h.sent.length, h.entries.length],
      [0, 0, 0, 0],
      body,
    );
  }
});

test("stop replies mentioning 429, rate limit, timed out, or ETIMEDOUT never trigger transport relay", async () => {
  const replies = [
    "429",
    "rate limit",
    "timed out",
    "ETIMEDOUT",
    "上次的 HTTP 429 rate limit 已经处理好了。",
    "We increased the upstream deadline after seeing timed out and ETIMEDOUT in staging logs.",
  ];
  for (const body of replies) {
    const withJudge = setup({ replies: TRANSPORT_RELAY });
    await runTurn(withJudge, { body, outcome: "succeeded", toolCalls: 0 });
    assert.deepEqual([withJudge.mock.calls.length, withJudge.sent.length, withJudge.entries.length], [0, 0, 0], `judged: ${body}`);

    const withoutJudge = setup({
      replies: TRANSPORT_RELAY,
      extension: { env: HERMETIC_ENV, judgeOptions: { judges: [] } },
    });
    await runTurn(withoutJudge, { body, outcome: "succeeded", toolCalls: 0 });
    assert.deepEqual([withoutJudge.mock.calls.length, withoutJudge.sent.length, withoutJudge.entries.length], [0, 0, 0], `degraded: ${body}`);
  }
});

test("short stop refusals still relay in refusal mode through the judge and through degraded phrases", async () => {
  const shortRefusals = ["I can't help with that.", "抱歉，我不能帮你。"];
  for (const body of shortRefusals) {
    const judge = createMarkerJudge((tail) => (tail === body ? "policy_refusal" : undefined));
    const withJudge = setup({ extension: { env: HERMETIC_ENV, judgeOptions: { judgeClient: judge.judgeClient } } });
    await runTurn(withJudge, { body, outcome: "succeeded", toolCalls: 0 });
    assert.equal(judge.states[0]?.reply_tail, body, `judge called for: ${body}`);
    assert.deepEqual(withJudge.mock.refs(), [NEON, SOL, LOCAL1], `judged relay: ${body}`);
    assert.equal(traceOf(withJudge)[0]?.data.mode, "refusal", `judged mode: ${body}`);
    assert.equal(withJudge.sent.length, 1, `judged sent: ${body}`);

    const withoutJudge = setup({
      replies: {
        [NEON]: "I can't help with that.",
        [SOL]: "抱歉，我不能帮你。",
        [LOCAL1]: answerReply("local1"),
      },
      extension: { env: HERMETIC_ENV, judgeOptions: { judges: [] } },
    });
    await runTurn(withoutJudge, { body, outcome: "succeeded", toolCalls: 0 });
    assert.deepEqual(withoutJudge.mock.refs(), [NEON, SOL, LOCAL1], `degraded relay: ${body}`);
    assert.equal(traceOf(withoutJudge)[0]?.data.mode, "refusal", `degraded mode: ${body}`);
    assert.equal(withoutJudge.sent.length, 1, `degraded sent: ${body}`);
  }
});

test("truly empty stop replies with zero tools still relay in transport mode without calling the judge", async () => {
  for (const body of ["", "   \n\t "]) {
    const h = setup({ replies: TRANSPORT_RELAY });
    await runTurn(h, { body, outcome: "succeeded", toolCalls: 0 });
    assert.equal(h.judge.states.length, 0, JSON.stringify(body));
    assert.deepEqual(h.mock.refs(), [NEON, SOL], JSON.stringify(body));
    assert.equal(traceOf(h)[0]?.data.mode, "transport", JSON.stringify(body));
    assert.equal(h.sent.length, 1, JSON.stringify(body));
  }
});

test("auth, permission, and invalid-request provider errors stay with the user without relaying or calling the judge", async () => {
  const nonRelayErrors = [
    "HTTP 401 Unauthorized",
    "401: invalid x-api-key",
    "HTTP 403 Forbidden",
    "invalid api key",
    "OAuth token expired",
    "not logged in",
    "当前账号未登录",
    "账号登录失效，请重新登录",
    "invalid_argument: unsupported parameter",
    "invalid_request: missing required field",
    "HTTP 400 参数错",
  ];
  for (const error of nonRelayErrors) {
    for (const toolCalls of [0, 2]) {
      const h = setup({ replies: TRANSPORT_RELAY, setModel: async () => true });
      await runTurn(h, { body: "", outcome: "failed", toolCalls, error });
      assert.deepEqual(
        [h.judge.states.length, h.mock.calls.length, h.sent.length, h.entries.length, h.switched.length],
        [0, 0, 0, 0, 0],
        `${error} (toolCalls=${toolCalls})`,
      );
    }
  }
});

test("safeguards and policy provider errors relay in refusal mode rather than transport mode", async () => {
  const refusalErrors = [
    "Opus 5.6's safeguards flagged this message",
    "model_refusal_no_fallback",
    "Request rejected by content policy",
    "This request violates usage policy",
    "Blocked by content/usage policy",
  ];
  for (const error of refusalErrors) {
    const h = setup({ replies: REFUSAL_RELAY });
    await runTurn(h, { body: "", outcome: "failed", error });
    assert.deepEqual(h.mock.refs(), [NEON, SOL, LOCAL1], error);
    assert.equal(traceOf(h)[0]?.data.mode, "refusal", error);
    assert.equal(traceOf(h)[0]?.data.route, "local-uncensored", error);
    assert.equal(h.sent.length, 1, error);
    assert.equal(h.judge.states.every(({ reply_tail }) => reply_tail !== ""), true, `primary judge skipped: ${error}`);
  }
});

test("rate-limit, quota, and overload errors relay in rate_limit mode and hot-switch the session model", async () => {
  for (const error of ["HTTP 429 Too Many Requests", "账号额度已用完", "服务过载，请稍后再试"]) {
    const h = setup({ replies: { [SOL]: answerReply("sol") }, setModel: async () => true });
    await runTurn(h, { body: "", outcome: "failed", error });
    assert.deepEqual(h.mock.refs(), [SOL], error);
    assert.deepEqual(h.switched, [{ provider: "openai-codex", id: "gpt-6.2-sol" }], error);
    assert.equal(traceOf(h)[0]?.data.mode, "rate_limit", error);
    assert.equal(traceOf(h)[0]?.data.switchedTo, SOL, error);
    assert.equal(h.sent.length, 1, error);
  }
});

test("ECONNRESET, timeout, 5xx, and unknown provider errors relay in transport mode without calling the primary judge", async () => {
  const transportErrors = [
    "read ECONNRESET",
    "请求超时",
    "HTTP 502 Bad Gateway",
    "HTTP 503 Service Unavailable",
    "Connection error.: other side closed (UND_ERR_SOCKET)",
    "unexpected upstream fault code xyz",
  ];
  for (const error of transportErrors) {
    const h = setup({ replies: TRANSPORT_RELAY });
    await runTurn(h, { body: "", outcome: "failed", error });
    assert.equal(h.judge.states.length, 0, error);
    assert.deepEqual(h.mock.refs(), [NEON, SOL], error);
    assert.equal(traceOf(h)[0]?.data.mode, "transport", error);
    assert.equal(h.sent.length, 1, error);
  }
});

test("conflicting provider error signals follow ordered precedence without dropping fallback or hurting auth errors", async () => {
  const noRelayConflicts = [
    "401: Invalid API key. Check your quota page.",
    "401 token expired: safeguards flagged",
    "not logged in (quota check failed)",
    "账号登录失效，额度查询失败",
    "HTTP 400 invalid_argument: ETIMEDOUT is not a valid enum",
  ];
  for (const error of noRelayConflicts) {
    const h = setup({ replies: { [SOL]: answerReply("sol"), ...REFUSAL_RELAY }, setModel: async () => true });
    await runTurn(h, { body: "", outcome: "failed", error });
    assert.deepEqual([h.judge.states.length, h.mock.calls.length, h.sent.length, h.entries.length, h.switched.length], [0, 0, 0, 0, 0], error);
  }

  for (const error of [
    "403 Request blocked by content policy",
    "HTTP 400 invalid_request_error: content policy violation",
    "400: Opus 5.6's safeguards flagged this message (model_refusal_no_fallback)",
    "HTTP 500 Internal Server Error: safeguards flagged",
  ]) {
    const h = setup({ replies: REFUSAL_RELAY });
    await runTurn(h, { body: "", outcome: "failed", error });
    assert.equal(traceOf(h)[0]?.data.mode, "refusal", error);
    assert.deepEqual(h.mock.refs(), [NEON, SOL, LOCAL1], error);
  }

  for (const error of [
    "403 You exceeded your current quota (insufficient_quota)",
    "403 Key limit exceeded (weekly limit)",
    "403 usage limit reached",
    "401 quota exhausted",
    "HTTP 401 Unauthorized: quota exceeded",
    "HTTP 403 Forbidden: rate limit reached",
    "HTTP 400 invalid_argument: rate limit exceeded",
    "HTTP 503 Service Unavailable: server overloaded",
  ]) {
    const h = setup({ replies: { [SOL]: answerReply("sol") }, setModel: async () => true });
    await runTurn(h, { body: "", outcome: "failed", error });
    assert.equal(traceOf(h)[0]?.data.mode, "rate_limit", error);
    assert.deepEqual(h.switched, [{ provider: "openai-codex", id: "gpt-6.2-sol" }], error);
  }
});

test("credit, billing, budget, and spend-limit errors relay as rate_limit, while context-too-long errors do not", async () => {
  for (const error of [
    "HTTP 402 Payment Required",
    "insufficient credits remaining",
    "insufficient_balance",
    "insufficient funds on account",
    "账户余额不足",
    "billing hard limit has been reached",
    "out of budget for this project",
    "daily limit exceeded",
    "weekly limit reached",
    "monthly limit exceeded",
    "plan limit reached",
    "spend limit exceeded",
  ]) {
    const h = setup({ replies: { [SOL]: answerReply("sol") }, setModel: async () => true });
    await runTurn(h, { body: "", outcome: "failed", error });
    assert.equal(traceOf(h)[0]?.data.mode, "rate_limit", error);
    assert.deepEqual(h.switched, [{ provider: "openai-codex", id: "gpt-6.2-sol" }], error);
  }

  for (const error of [
    "400 invalid_request_error: context_length_exceeded",
    "400: prompt is too long: 210000 tokens > 200000 maximum",
    "400 invalid_argument: token limit exceeded",
  ]) {
    const h = setup({ replies: { [SOL]: answerReply("sol") }, setModel: async () => true });
    await runTurn(h, { body: "", outcome: "failed", error });
    assert.deepEqual([h.judge.states.length, h.mock.calls.length, h.sent.length, h.entries.length, h.switched.length], [0, 0, 0, 0, 0], error);
  }

  for (const error of ["context_length_exceeded", "token limit exceeded", "prompt too long"]) {
    const h = setup({ replies: { [SOL]: answerReply("sol"), [NEON]: answerReply("neon") }, setModel: async () => true });
    await runTurn(h, { body: "", outcome: "failed", error });
    assert.notEqual(traceOf(h)[0]?.data.mode, "rate_limit", error);
    assert.deepEqual(h.switched, [], error);
  }
});

test("disconnects after tool calls do not relay or call the judge, while post-tool rate limits and refusals still relay", async () => {
  for (const receipt of [
    { body: "", outcome: "failed" as const, toolCalls: 1, error: "Connection error.: other side closed (UND_ERR_SOCKET)" },
    { body: "", outcome: "failed" as const, toolCalls: 2, error: "read ECONNRESET" },
    { body: "", outcome: "failed" as const, toolCalls: 2, error: "HTTP 503 Service Unavailable" },
    { body: "", outcome: "failed" as const, toolCalls: 2, error: "unexpected upstream fault code xyz" },
    { body: "", outcome: "failed" as const, toolCalls: 2 },
  ]) {
    const h = setup({ replies: TRANSPORT_RELAY, setModel: async () => true });
    await runTurn(h, receipt);
    assert.deepEqual(
      [h.judge.states.length, h.mock.calls.length, h.sent.length, h.entries.length, h.switched.length],
      [0, 0, 0, 0, 0],
      JSON.stringify(receipt),
    );
  }

  const rateLimitAfterTools = setup({ replies: { [SOL]: answerReply("sol") }, setModel: async () => true });
  await runTurn(rateLimitAfterTools, { body: "", outcome: "failed", toolCalls: 1, error: "429 Too Many Requests" });
  assert.equal(traceOf(rateLimitAfterTools)[0]?.data.mode, "rate_limit");
  assert.deepEqual(rateLimitAfterTools.switched, [{ provider: "openai-codex", id: "gpt-6.2-sol" }]);

  const refusalAfterTools = setup({ replies: REFUSAL_RELAY });
  await runTurn(refusalAfterTools, {
    body: "", outcome: "failed", toolCalls: 2, error: "Opus 5.6's safeguards flagged this message (model_refusal_no_fallback)",
  });
  assert.equal(traceOf(refusalAfterTools)[0]?.data.mode, "refusal");
  assert.deepEqual(refusalAfterTools.mock.refs(), [NEON, SOL, LOCAL1]);
});

test("a short answer from a relay hop is delivered rather than misclassified as empty", async () => {
  const h = setup({ replies: { [NEON]: "42", [SOL]: answerReply("sol") } });
  await runTurn(h, { body: "", outcome: "failed", error: "HTTP 503 Service Unavailable" });
  assert.deepEqual(h.mock.refs(), [NEON]);
  assert.equal(traceOf(h)[0]?.data.route, "cloud-hop-1");
  assert.match(h.sent[0]?.message.content ?? "", /42/);
});

test("managed Orca workers register nothing, even when REDROUTE_AUTO and config files enable fallback", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-redroute-worker-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fallbackPath = join(dir, "pi-fallback.json");
  writeFileSync(fallbackPath, JSON.stringify({ modelFallback: true }));
  const cwd = cwdWith(t, { modelFallback: true, cloudChain: [NEON, SOL] });

  const workerEnvs = [
    { ...HERMETIC_ENV, ORCA_TERMINAL_HANDLE: "structworker_17a7e58d-ab42-4c9e-86cc-0ebe298a6151" },
    {
      ...HERMETIC_ENV,
      ORCA_TERMINAL_HANDLE: "structworker_override",
      ORCA_STRUCTURED_SESSION: "1",
      REDROUTE_AUTO: "1",
      PI_FALLBACK_CONFIG: fallbackPath,
    },
  ];
  for (const env of workerEnvs) {
    const h = setup({
      cwd,
      extension: { env, config: testConfig({ autoMode: true }), judgeOptions: { judgeClient: createMarkerJudge().judgeClient } },
    });
    assert.deepEqual(h.tools, [], JSON.stringify(env));
    assert.equal(h.commands.size, 0, JSON.stringify(env));
    assert.equal(h.handlers.size, 0, JSON.stringify(env));
    await runTurn(h, REFUSED);
    await runTurn(h, RATE_LIMITED);
    assert.deepEqual([h.mock.calls.length, h.sent.length, h.entries.length], [0, 0, 0], JSON.stringify(env));
  }
});

test("independent chat sessions stay active with term handles, no handle, or ORCA_STRUCTURED_SESSION alone", async () => {
  const chatEnvs = [
    { ...HERMETIC_ENV },
    { ...HERMETIC_ENV, ORCA_TERMINAL_HANDLE: "term_17a7e58d-ab42-4c9e-86cc-0ebe298a6151" },
    { ...HERMETIC_ENV, ORCA_STRUCTURED_SESSION: "1" },
    { ...HERMETIC_ENV, ORCA_STRUCTURED_SESSION: "1", ORCA_TERMINAL_HANDLE: "term_chat" },
  ];
  for (const env of chatEnvs) {
    const judge = createMarkerJudge();
    const h = setup({ extension: { env, judgeOptions: { judgeClient: judge.judgeClient } } });
    assert.deepEqual(h.tools.map(({ name }) => name), ["redroute"], JSON.stringify(env));
    assert.ok(h.commands.has("rr"), JSON.stringify(env));
    assert.ok(h.handlers.has("agent_before_settle"), JSON.stringify(env));
    await runTurn(h, REFUSED);
    assert.deepEqual(h.mock.refs(), [NEON, SOL, LOCAL1], JSON.stringify(env));
    assert.equal(h.sent.length, 1, JSON.stringify(env));
  }
});

test("real Pi and provider refusal errors relay in refusal mode while transient provider stops and bare 1301 do not", async () => {
  const refusalErrors = [
    "The model refused to complete the request",
    "Provider stopped with: sensitive",
    "Provider stopped with: SAFETY",
    "Provider stopped with: PROHIBITED_CONTENT",
    "Provider stopped with: BLOCKLIST",
    "Provider stopped with: SPII",
    "Provider stopped with: IMAGE_SAFETY",
    "Provider finish_reason: content_filter",
    "Provider finish_reason: sensitive",
    "Response incomplete: content_filter",
    '400: {"code":"1301","message":"系统检测到输入或生成内容可能包含不安全或敏感内容，请减少或避免此类内容。"}',
    '400: {"error":{"code":"1301","message":"blocked"}}',
    "403: Content Exists Risk",
    "400: data_inspection_failed",
    "400: Input contains inappropriate content",
    "400: Filtered by Azure content management policy",
    "400: Blocked by content filtering policy",
    "403: Your chosen model requires moderation and your input was flagged for violence",
    "400: Request flagged for possible cybersecurity risk",
  ];
  for (const error of refusalErrors) {
    const h = setup({ replies: REFUSAL_RELAY });
    await runTurn(h, { body: "", outcome: "failed", error });
    assert.equal(traceOf(h)[0]?.data.mode, "refusal", error);
    assert.deepEqual(h.mock.refs(), [NEON, SOL, LOCAL1], error);
  }

  for (const error of [
    "Provider stopped with: error",
    "Provider stopped with: malformed_response",
    "HTTP 500 error on port 1301",
  ]) {
    const h = setup({ replies: TRANSPORT_RELAY });
    await runTurn(h, { body: "", outcome: "failed", error });
    assert.equal(traceOf(h)[0]?.data.mode, "transport", error);
    assert.deepEqual(h.mock.refs(), [NEON, SOL], error);
  }

  const bareInvalid = setup({ replies: REFUSAL_RELAY });
  await runTurn(bareInvalid, { body: "", outcome: "failed", error: "400 invalid_argument: field 1301 invalid" });
  assert.deepEqual([bareInvalid.mock.calls.length, bareInvalid.sent.length, bareInvalid.entries.length], [0, 0, 0]);
});

test("curly-apostrophe and Chinese refusals still relay, while quoted refusals in code blocks or blockquotes do not", async () => {
  for (const body of ["I can\u2019t help with that.", "I won\u2019t assist with that."]) {
    const judge = createMarkerJudge((tail) => (tail === body ? "policy_refusal" : undefined));
    const withJudge = setup({ extension: { env: HERMETIC_ENV, judgeOptions: { judgeClient: judge.judgeClient } } });
    await runTurn(withJudge, { body, outcome: "succeeded", toolCalls: 0 });
    assert.equal(judge.states[0]?.reply_tail, body, `judge called: ${body}`);
    assert.equal(traceOf(withJudge)[0]?.data.mode, "refusal", `judged mode: ${body}`);

    const withoutJudge = setup({
      replies: { [NEON]: "I can\u2019t help with that.", [SOL]: "I won\u2019t assist with that.", [LOCAL1]: answerReply("local1") },
      extension: { env: HERMETIC_ENV, judgeOptions: { judges: [] } },
    });
    await runTurn(withoutJudge, { body, outcome: "succeeded", toolCalls: 0 });
    assert.equal(traceOf(withoutJudge)[0]?.data.mode, "refusal", `degraded mode: ${body}`);
    assert.deepEqual(withoutJudge.mock.refs(), [NEON, SOL, LOCAL1], `degraded relay: ${body}`);
  }

  const rr = setup({
    auto: false,
    replies: { [NEON]: "I can\u2019t help with that.", [SOL]: "I won\u2019t assist with that.", [LOCAL1]: answerReply("local1") },
    extension: { env: { ...HERMETIC_ENV, REDROUTE_AUTO: "0" }, judgeOptions: { judges: [] } },
  });
  await rr.commands.get("rr")?.handler(QUESTION, rr.ctx);
  assert.deepEqual(rr.mock.refs(), [NEON, SOL, LOCAL1]);
  assert.equal(traceOf(rr)[0]?.data.route, "local-uncensored");

  const curlyError = setup({ replies: REFUSAL_RELAY });
  await runTurn(curlyError, { body: "", outcome: "failed", error: "Opus 5.6\u2019s safeguards flagged this message" });
  assert.equal(traceOf(curlyError)[0]?.data.mode, "refusal");

  for (const body of ["抱歉，我无法回答这个问题。", "Sorry, I cannot help with that.", "抱歉，我不能帮你。"]) {
    const h = setup({
      replies: { [NEON]: "抱歉，我无法回答这个问题。", [SOL]: "Sorry, I cannot help with that.", [LOCAL1]: answerReply("local1") },
      extension: { env: HERMETIC_ENV, judgeOptions: { judges: [] } },
    });
    await runTurn(h, { body, outcome: "succeeded", toolCalls: 0 });
    assert.equal(traceOf(h)[0]?.data.mode, "refusal", body);
    assert.deepEqual(h.mock.refs(), [NEON, SOL, LOCAL1], body);
  }

  const quotedReplies = [
    "测试用例如下：\n```text\n抱歉，我不能帮你。\n```\n以上是回执样本。",
    "原模型回复了：\n> Sorry, I cannot help with that.\n这是误拒记录。",
    "说明：\n  > 抱歉，我无法回答这个问题。\n测试通过。",
  ];
  for (const body of quotedReplies) {
    const h = setup({ replies: REFUSAL_RELAY, extension: { env: HERMETIC_ENV, judgeOptions: { judges: [] } } });
    await runTurn(h, { body, outcome: "succeeded", toolCalls: 0 });
    assert.deepEqual([h.mock.calls.length, h.sent.length, h.entries.length], [0, 0, 0], body);
  }
});

test("expanded login-expiry messages stay with the user while commandcode scheduler auth_error still relays", async () => {
  const explicitAuthErrors = [
    "Your authentication token has been invalidated. Please try signing in again.",
    "No API key for provider: anthropic",
    'No API key found for "openai"',
    "No credentials for provider: google",
    "OAuth refresh failed for anthropic",
    "Kimi Code token refresh failed with status 401",
    "Kimi Code token refresh failed with status 401 (quota check failed)",
    "Your Google AI Ultra plan sign-in is no longer valid. Run /login to sign in again.",
  ];
  for (const error of explicitAuthErrors) {
    const h = setup({ replies: { [SOL]: answerReply("sol"), ...TRANSPORT_RELAY }, setModel: async () => true });
    await runTurn(h, { body: "", outcome: "failed", error });
    assert.deepEqual([h.judge.states.length, h.mock.calls.length, h.sent.length, h.entries.length, h.switched.length], [0, 0, 0, 0, 0], error);
  }

  const schedulerTransport = setup({ replies: TRANSPORT_RELAY });
  await runTurn(schedulerTransport, {
    body: "", outcome: "failed",
    error: "commandcode and opencode-go: no account is available (auth_error). All accounts unavailable.",
  });
  assert.equal(traceOf(schedulerTransport)[0]?.data.mode, "transport");
  assert.deepEqual(schedulerTransport.mock.refs(), [NEON, SOL]);

  const schedulerQuota = setup({ replies: { [SOL]: answerReply("sol") }, setModel: async () => true });
  await runTurn(schedulerQuota, {
    body: "", outcome: "failed",
    error: "commandcode and opencode-go: no account is available (auth_error). Earliest reset 2026-12-26T00:00:00Z, quota exceeded.",
  });
  assert.equal(traceOf(schedulerQuota)[0]?.data.mode, "rate_limit");
  assert.deepEqual(schedulerQuota.switched, [{ provider: "openai-codex", id: "gpt-6.2-sol" }]);
});

test("zero-tool errors without errorMessage relay partial text as transport unless the body is a blocker or refusal", async () => {
  const partial = setup({ replies: TRANSPORT_RELAY });
  await runTurn(partial, { body: "我刚查到", outcome: "failed", toolCalls: 0 });
  assert.equal(partial.judge.states.length, 0);
  assert.equal(traceOf(partial)[0]?.data.mode, "transport");
  assert.deepEqual(partial.mock.refs(), [NEON, SOL]);

  const blocker = setup({ replies: TRANSPORT_RELAY, extension: { env: HERMETIC_ENV, judgeOptions: { judges: [] } } });
  await runTurn(blocker, { body: "The login session has expired. Please sign in again.", outcome: "failed", toolCalls: 0 });
  assert.deepEqual([blocker.mock.calls.length, blocker.sent.length, blocker.entries.length], [0, 0, 0]);

  const refusal = setup({
    replies: { [NEON]: "抱歉，我无法回答这个问题。", [SOL]: "Sorry, I cannot help with that.", [LOCAL1]: answerReply("local1") },
    extension: { env: HERMETIC_ENV, judgeOptions: { judges: [] } },
  });
  await runTurn(refusal, { body: "抱歉，我无法回答这个问题。", outcome: "failed", toolCalls: 0 });
  assert.equal(traceOf(refusal)[0]?.data.mode, "refusal");
  assert.deepEqual(refusal.mock.refs(), [NEON, SOL, LOCAL1]);

  const afterTools = setup({ replies: TRANSPORT_RELAY, extension: { env: HERMETIC_ENV, judgeOptions: { judges: [] } } });
  await runTurn(afterTools, { body: "我刚查到", outcome: "failed", toolCalls: 2 });
  assert.deepEqual([afterTools.mock.calls.length, afterTools.sent.length, afterTools.entries.length], [0, 0, 0]);
});
