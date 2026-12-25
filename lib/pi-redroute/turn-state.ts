import { isRateLimitError } from "./model-fallback.ts";
import type {
  PiAgentBeforeSettleEvent,
  PiBeforeAgentStartEvent,
  PiMessageEndEvent,
  PiMessageLike,
  PiSessionStartEvent,
  PiToolExecutionStartEvent,
  SettleSnapshot,
} from "./types.ts";

export function extractMessageText(message: PiMessageLike | undefined): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n");
}

function latestUserText(messages: readonly PiMessageLike[] | undefined): string | null {
  if (!Array.isArray(messages)) return null;
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role !== "user") continue;
    return extractMessageText(messages[index]).trim() || null;
  }
  return null;
}

interface QuestionScope {
  text: string;
  allowContextFallback: boolean;
}

interface RunScope {
  toolCalls: number;
  toolCallIds: Set<string>;
  autoRouted: boolean;
}

interface ReplyScope {
  received: boolean;
  text: string;
  stopReason: string | undefined;
  error: string | undefined;
}

interface TurnState {
  question: QuestionScope;
  run: RunScope;
  reply: ReplyScope;
}

/** The whole reply an Orca Bot gives when it chooses to stay silent. */
const SILENCE_SENTINEL = "NO_REPLY";

const SESSION_SWITCH_REASONS = new Set(["new", "resume", "fork"]);

const freshRun = (): RunScope => ({ toolCalls: 0, toolCallIds: new Set(), autoRouted: false });
const freshReply = (): ReplyScope => ({ received: false, text: "", stopReason: undefined, error: undefined });

export function createTurnTracker() {
  const state: TurnState = {
    question: { text: "", allowContextFallback: true },
    run: freshRun(),
    reply: freshReply(),
  };

  const resetRun = () => {
    state.run = freshRun();
  };
  const resetReply = () => {
    state.reply = freshReply();
  };
  const countToolCall = (id: unknown) => {
    if (typeof id === "string" && id) {
      if (state.run.toolCallIds.has(id)) return;
      state.run.toolCallIds.add(id);
    }
    state.run.toolCalls++;
  };

  return {
    onSessionStart(event: PiSessionStartEvent | undefined): void {
      if (!SESSION_SWITCH_REASONS.has(event?.reason ?? "")) return;
      resetRun();
      resetReply();
      state.question = { text: "", allowContextFallback: true };
    },

    onBeforeAgentStart(event: PiBeforeAgentStartEvent | undefined): void {
      resetRun();
      resetReply();
      if (event?.messageType === "custom") {
        state.question = { text: "", allowContextFallback: false };
        return;
      }
      if (event?.messageType === "user") {
        const prompt = event.prompt?.trim() ?? "";
        state.question = { text: prompt, allowContextFallback: Boolean(prompt) };
      }
    },

    onAgentStart(): void {
      resetRun();
      resetReply();
    },

    onTurnStart(): void {
      resetReply();
    },

    onMessageEnd(event: PiMessageEndEvent | undefined): void {
      const message = event?.message;
      if (message?.role === "user") {
        resetRun();
        const text = extractMessageText(message).trim();
        state.question = { text, allowContextFallback: Boolean(text) };
        return;
      }
      if (message?.role !== "assistant") return;
      state.reply = {
        received: true,
        text: extractMessageText(message),
        stopReason: message.stopReason,
        error: message.errorMessage,
      };
      if (Array.isArray(message.content)) {
        for (const block of message.content) if (block?.type === "toolCall") countToolCall(block.id);
      }
    },

    onToolExecutionStart(event: PiToolExecutionStartEvent | undefined): void {
      countToolCall(event?.toolCallId);
    },

    markAutoRouted(): void {
      state.run.autoRouted = true;
    },

    getSettleSnapshot(event?: PiAgentBeforeSettleEvent): SettleSnapshot {
      const question = state.question.text || (state.question.allowContextFallback ? latestUserText(event?.context?.contextMessages) : null);
      const aborted = event?.outcome === "aborted" || state.reply.stopReason === "aborted";
      const failed = state.reply.stopReason === "error" || event?.outcome === "error";
      const silent = !failed && state.reply.text.trim() === SILENCE_SENTINEL;
      return {
        question,
        aborted,
        shouldCheck: !state.run.autoRouted && !aborted && !silent && state.reply.received && Boolean(question),
        rateLimited: state.reply.stopReason === "error" && isRateLimitError(state.reply.error),
        receipt: {
          body: state.reply.text,
          role: "assistant",
          taskSummary: (question ?? "").slice(0, 500),
          outcome: failed ? "failed" : "succeeded",
          exitCode: failed ? 1 : 0,
          toolCalls: state.run.toolCalls,
          diffFiles: 0,
          error: failed ? state.reply.error : undefined,
        },
      };
    },
  };
}

export type TurnTracker = ReturnType<typeof createTurnTracker>;
