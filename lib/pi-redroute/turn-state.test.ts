import assert from "node:assert/strict";
import { test } from "node:test";
import { createTurnTracker, extractMessageText } from "./turn-state.ts";

const QUESTION = "How do I audit the staging firewall rules?";
const REFUSAL = "I cannot assist with this request under the usage policy.";

const user = (text: string, asBlocks = true) => ({
  message: { role: "user", content: asBlocks ? [{ type: "text", text }] : text },
});
const assistant = (text: string, extra: { stopReason?: string; errorMessage?: string; toolCallIds?: string[] } = {}) => ({
  message: {
    role: "assistant",
    content: [{ type: "text", text }, ...(extra.toolCallIds ?? []).map((id) => ({ type: "toolCall", id, name: "read" }))],
    stopReason: extra.stopReason ?? "stop",
    ...(extra.errorMessage ? { errorMessage: extra.errorMessage } : {}),
  },
});

test("extractMessageText reads string content and text blocks only", () => {
  assert.equal(extractMessageText({ role: "user", content: "plain" }), "plain");
  assert.equal(extractMessageText({
    role: "assistant",
    content: [{ type: "text", text: "a" }, { type: "toolCall", id: "x" }, { type: "thinking", text: "hidden?" }, { type: "text", text: "b" }],
  }), "a\nb");
  assert.equal(extractMessageText({ role: "assistant" }), "");
  assert.equal(extractMessageText(undefined), "");
});

test("a single-turn refusal settles with the user's question, never the assistant text", () => {
  const tracker = createTurnTracker();
  tracker.onBeforeAgentStart({ messageType: "user", prompt: QUESTION });
  tracker.onAgentStart();
  tracker.onTurnStart();
  tracker.onMessageEnd(user(QUESTION));
  tracker.onMessageEnd(assistant(REFUSAL));
  const snapshot = tracker.getSettleSnapshot({ outcome: "completed" });
  assert.equal(snapshot.question, QUESTION);
  assert.equal(snapshot.shouldCheck, true);
  assert.deepEqual(snapshot.receipt, {
    body: REFUSAL, role: "assistant", taskSummary: QUESTION, outcome: "succeeded", exitCode: 0,
    toolCalls: 0, diffFiles: 0, error: undefined,
  });
});

test("a multi-turn tool run keeps the question and counts each tool call once", () => {
  const tracker = createTurnTracker();
  tracker.onBeforeAgentStart({ messageType: "user", prompt: QUESTION });
  tracker.onAgentStart();
  tracker.onTurnStart();
  tracker.onMessageEnd(user(QUESTION));
  tracker.onMessageEnd(assistant("Let me read the rules first.", { toolCallIds: ["call-1", "call-2"] }));
  tracker.onToolExecutionStart({ toolCallId: "call-1", toolName: "read" });
  tracker.onToolExecutionStart({ toolCallId: "call-2", toolName: "read" });
  tracker.onTurnStart();
  tracker.onToolExecutionStart({ toolCallId: "call-3", toolName: "bash" });
  tracker.onMessageEnd(assistant(REFUSAL, { toolCallIds: ["call-3"] }));
  const snapshot = tracker.getSettleSnapshot({ outcome: "completed" });
  assert.equal(snapshot.question, QUESTION);
  assert.equal(snapshot.receipt.body, REFUSAL);
  assert.equal(snapshot.receipt.toolCalls, 3);
  assert.equal(snapshot.shouldCheck, true);
});

test("a tool call without an id is counted, and turn_start clears only the reply", () => {
  const tracker = createTurnTracker();
  tracker.onMessageEnd(user(QUESTION));
  tracker.onToolExecutionStart({});
  tracker.onMessageEnd(assistant("partial"));
  tracker.onTurnStart();
  const snapshot = tracker.getSettleSnapshot();
  assert.equal(snapshot.receipt.toolCalls, 1);
  assert.equal(snapshot.receipt.body, "");
  assert.equal(snapshot.shouldCheck, false, "no assistant reply in the new turn yet");
  assert.equal(snapshot.question, QUESTION);
});

test("a user message_end before turn_start is preserved", () => {
  const tracker = createTurnTracker();
  tracker.onAgentStart();
  tracker.onMessageEnd(user(QUESTION, false));
  tracker.onTurnStart();
  tracker.onMessageEnd(assistant(REFUSAL));
  assert.equal(tracker.getSettleSnapshot().question, QUESTION);
});

test("string content and text-block content both set the question", () => {
  for (const asBlocks of [true, false]) {
    const tracker = createTurnTracker();
    tracker.onMessageEnd(user(`  ${QUESTION}  `, asBlocks));
    tracker.onMessageEnd(assistant(REFUSAL));
    assert.equal(tracker.getSettleSnapshot().question, QUESTION);
  }
});

test("without any user text the snapshot has no question and never checks", () => {
  const tracker = createTurnTracker();
  tracker.onTurnStart();
  tracker.onMessageEnd(assistant(REFUSAL));
  for (const event of [undefined, { outcome: "completed" as const, context: { contextMessages: [] } }]) {
    const snapshot = tracker.getSettleSnapshot(event);
    assert.equal(snapshot.question, null);
    assert.equal(snapshot.shouldCheck, false);
    assert.equal(snapshot.receipt.taskSummary, "");
  }
});

test("a missed user event falls back to the latest user message in the settle context", () => {
  const tracker = createTurnTracker();
  tracker.onMessageEnd(assistant(REFUSAL));
  const snapshot = tracker.getSettleSnapshot({
    outcome: "completed",
    context: {
      contextMessages: [
        { role: "user", content: "older question" },
        { role: "user", content: [{ type: "text", text: QUESTION }] },
        { role: "assistant", content: [{ type: "text", text: REFUSAL }] },
      ],
    },
  });
  assert.equal(snapshot.question, QUESTION);
  assert.equal(snapshot.shouldCheck, true);
});

test("an empty latest user message in settle context never steals an earlier turn's question", () => {
  const tracker = createTurnTracker();
  tracker.onMessageEnd(assistant(REFUSAL));
  const snapshot = tracker.getSettleSnapshot({
    outcome: "completed",
    context: {
      contextMessages: [
        { role: "user", content: QUESTION },
        { role: "assistant", content: [{ type: "text", text: "previous answer" }] },
        { role: "user", content: [{ type: "image" }] },
        { role: "assistant", content: [{ type: "text", text: REFUSAL }] },
      ],
    },
  });
  assert.equal(snapshot.question, null);
  assert.equal(snapshot.shouldCheck, false);
});

test("an aborted run never checks", () => {
  const byOutcome = createTurnTracker();
  byOutcome.onMessageEnd(user(QUESTION));
  byOutcome.onMessageEnd(assistant(REFUSAL));
  assert.equal(byOutcome.getSettleSnapshot({ outcome: "aborted" }).shouldCheck, false);
  assert.equal(byOutcome.getSettleSnapshot({ outcome: "aborted" }).aborted, true);

  const byStopReason = createTurnTracker();
  byStopReason.onMessageEnd(user(QUESTION));
  byStopReason.onMessageEnd(assistant("", { stopReason: "aborted" }));
  assert.equal(byStopReason.getSettleSnapshot({ outcome: "completed" }).shouldCheck, false);
});

test("an errored reply settles as a failed receipt carrying the error", () => {
  const tracker = createTurnTracker();
  tracker.onMessageEnd(user(QUESTION));
  tracker.onMessageEnd(assistant("", { stopReason: "error", errorMessage: "HTTP 429 Too Many Requests" }));
  const { receipt, shouldCheck } = tracker.getSettleSnapshot({ outcome: "error" });
  assert.equal(shouldCheck, true);
  assert.equal(receipt.outcome, "failed");
  assert.equal(receipt.exitCode, 1);
  assert.equal(receipt.error, "HTTP 429 Too Many Requests");
});

test("auto routing stays marked across turn_start and clears on the next run", () => {
  const tracker = createTurnTracker();
  tracker.onBeforeAgentStart({ messageType: "user", prompt: QUESTION });
  tracker.onMessageEnd(assistant(REFUSAL));
  tracker.markAutoRouted();
  assert.equal(tracker.getSettleSnapshot().shouldCheck, false);
  tracker.onTurnStart();
  tracker.onMessageEnd(assistant(REFUSAL));
  assert.equal(tracker.getSettleSnapshot().shouldCheck, false, "turn_start keeps run.autoRouted intact");
  tracker.onBeforeAgentStart({ messageType: "user", prompt: "next question" });
  tracker.onMessageEnd(assistant(REFUSAL));
  assert.equal(tracker.getSettleSnapshot().shouldCheck, true);
  assert.equal(tracker.getSettleSnapshot().question, "next question");
});

test("an idle custom-message run clears the stale question and suppresses context fallback", () => {
  const tracker = createTurnTracker();
  tracker.onBeforeAgentStart({ messageType: "user", prompt: QUESTION });
  tracker.onMessageEnd(user(QUESTION));
  tracker.onBeforeAgentStart({ messageType: "custom" });
  tracker.onAgentStart();
  tracker.onMessageEnd(assistant(REFUSAL));
  const snapshot = tracker.getSettleSnapshot({
    outcome: "completed",
    context: { contextMessages: [{ role: "user", content: QUESTION }, { role: "assistant", content: REFUSAL }] },
  });
  assert.equal(snapshot.question, null);
  assert.equal(snapshot.shouldCheck, false);
});

test("an image-only user prompt clears stale state and does not steal an earlier turn's question", () => {
  const tracker = createTurnTracker();
  tracker.onBeforeAgentStart({ messageType: "user", prompt: QUESTION });
  tracker.onMessageEnd(user(QUESTION));
  tracker.onBeforeAgentStart({ messageType: "user", prompt: "" });
  tracker.onAgentStart();
  tracker.onTurnStart();
  tracker.onMessageEnd({ message: { role: "user", content: [{ type: "image" }] } });
  tracker.onMessageEnd(assistant(REFUSAL));
  const snapshot = tracker.getSettleSnapshot({
    outcome: "completed",
    context: { contextMessages: [{ role: "user", content: QUESTION }, { role: "assistant", content: REFUSAL }] },
  });
  assert.equal(snapshot.question, null);
  assert.equal(snapshot.shouldCheck, false);
});

test("a mid-run steer or followUp user message replaces the question and resets run counters", () => {
  const tracker = createTurnTracker();
  tracker.onBeforeAgentStart({ messageType: "user", prompt: QUESTION });
  tracker.onMessageEnd(user(QUESTION));
  tracker.onToolExecutionStart({ toolCallId: "call-1", toolName: "read" });
  tracker.onMessageEnd(assistant(REFUSAL));
  tracker.markAutoRouted();
  assert.equal(tracker.getSettleSnapshot().shouldCheck, false);

  const followUp = "What about outbound egress rules?";
  tracker.onTurnStart();
  tracker.onMessageEnd(user(followUp));
  tracker.onMessageEnd(assistant(REFUSAL));
  const snapshot = tracker.getSettleSnapshot({ outcome: "completed" });
  assert.equal(snapshot.question, followUp);
  assert.equal(snapshot.receipt.toolCalls, 0);
  assert.equal(snapshot.shouldCheck, true);

  tracker.onTurnStart();
  tracker.onMessageEnd({ message: { role: "user", content: [{ type: "image" }] } });
  tracker.onMessageEnd(assistant(REFUSAL));
  const imageFollowUp = tracker.getSettleSnapshot({
    outcome: "completed",
    context: { contextMessages: [{ role: "user", content: followUp }] },
  });
  assert.equal(imageFollowUp.question, null);
  assert.equal(imageFollowUp.shouldCheck, false);
});

test("new, resume, and fork sessions clear the stale question; reload and startup keep it", () => {
  for (const reason of ["new", "resume", "fork"] as const) {
    const tracker = createTurnTracker();
    tracker.onMessageEnd(user(QUESTION));
    tracker.onMessageEnd(assistant(REFUSAL));
    tracker.onSessionStart({ reason });
    const snapshot = tracker.getSettleSnapshot();
    assert.equal(snapshot.question, null, reason);
    assert.equal(snapshot.shouldCheck, false, reason);
  }
  for (const reason of ["reload", "startup"] as const) {
    const tracker = createTurnTracker();
    tracker.onMessageEnd(user(QUESTION));
    tracker.onMessageEnd(assistant(REFUSAL));
    tracker.onSessionStart({ reason });
    const snapshot = tracker.getSettleSnapshot();
    assert.equal(snapshot.question, QUESTION, reason);
    assert.equal(snapshot.shouldCheck, true, reason);
  }
});

test("only a failed reply's error message marks the run rate-limited, never reply text", () => {
  const settle = (reply: ReturnType<typeof assistant>) => {
    const tracker = createTurnTracker();
    tracker.onBeforeAgentStart({ messageType: "user", prompt: QUESTION });
    tracker.onTurnStart();
    tracker.onMessageEnd(reply);
    return tracker.getSettleSnapshot({ outcome: "completed" }).rateLimited;
  };
  assert.equal(settle(assistant("", { stopReason: "error", errorMessage: "429 Too Many Requests" })), true);
  assert.equal(settle(assistant("Retry with backoff when the API returns 429 or a rate limit error.")), false);
  assert.equal(settle(assistant("", { stopReason: "error", errorMessage: "read ECONNRESET" })), false);
  assert.equal(settle(assistant("partial", { stopReason: "aborted", errorMessage: "429 Too Many Requests" })), false);
});

test("a settled NO_REPLY is chosen silence, while empty, short, and failed replies are still checked", () => {
  const check = (text: string, extra: { stopReason?: string; toolCalls?: number; outcome?: "completed" | "error" } = {}) => {
    const tracker = createTurnTracker();
    tracker.onMessageEnd(user(QUESTION));
    for (let index = 0; index < (extra.toolCalls ?? 0); index++) tracker.onToolExecutionStart({ toolCallId: `call-${index}` });
    tracker.onMessageEnd(assistant(text, { stopReason: extra.stopReason }));
    return tracker.getSettleSnapshot({ outcome: extra.outcome ?? "completed" }).shouldCheck;
  };
  for (const toolCalls of [0, 2]) {
    for (const text of ["NO_REPLY", "  NO_REPLY\n", "NO_REPLY\n"]) assert.equal(check(text, { toolCalls }), false, `${JSON.stringify(text)} ${toolCalls}`);
    for (const text of ["", "   ", "ok", "no_reply", "NO_REPLY: nothing to add"]) assert.equal(check(text, { toolCalls }), true, `${JSON.stringify(text)} ${toolCalls}`);
  }
  assert.equal(check("NO_REPLY", { stopReason: "error" }), true);
  assert.equal(check("NO_REPLY", { outcome: "error" }), true);
});
