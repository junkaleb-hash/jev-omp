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
    const text = extractMessageText(messages[index]).trim();
    if (text) return text;
  }
  return null;
}

interface TurnState {
  // Session scoped: survives turns and runs, cleared only by a session switch.
  lastUserText: string;
  // Run scoped: one user message and every tool turn that follows it.
  toolCalls: number;
  toolCallIds: Set<string>;
  autoRoutedThisRun: boolean;
  // Turn scoped: the latest assistant reply.
  hasAssistantReply: boolean;
  lastAssistantText: string;
  lastAssistantStopReason: string | undefined;
  lastAssistantError: string | undefined;
}

const SESSION_SWITCH_REASONS = new Set(["new", "resume", "fork"]);

export function createTurnTracker() {
  const state: TurnState = {
    lastUserText: "", toolCalls: 0, toolCallIds: new Set(), autoRoutedThisRun: false,
    hasAssistantReply: false, lastAssistantText: "", lastAssistantStopReason: undefined, lastAssistantError: undefined,
  };

  const resetReply = () => {
    state.hasAssistantReply = false;
    state.lastAssistantText = "";
    state.lastAssistantStopReason = undefined;
    state.lastAssistantError = undefined;
  };
  const resetRun = () => {
    resetReply();
    state.toolCalls = 0;
    state.toolCallIds = new Set();
    state.autoRoutedThisRun = false;
  };
  const countToolCall = (id: unknown) => {
    if (typeof id === "string" && id) {
      if (state.toolCallIds.has(id)) return;
      state.toolCallIds.add(id);
    }
    state.toolCalls++;
  };

  return {
    onSessionStart(event: PiSessionStartEvent | undefined): void {
      if (!SESSION_SWITCH_REASONS.has(event?.reason ?? "")) return;
      resetRun();
      state.lastUserText = "";
    },

    onBeforeAgentStart(event: PiBeforeAgentStartEvent | undefined): void {
      resetRun();
      const prompt = event?.messageType === "user" ? event.prompt?.trim() : "";
      if (prompt) state.lastUserText = prompt;
    },

    onAgentStart(): void {
      resetRun();
    },

    // Tool runs start a new turn without a new user message, so the question and tool count survive.
    onTurnStart(): void {
      resetReply();
      state.autoRoutedThisRun = false;
    },

    onMessageEnd(event: PiMessageEndEvent | undefined): void {
      const message = event?.message;
      if (message?.role === "user") {
        const text = extractMessageText(message).trim();
        if (!text) return;
        state.lastUserText = text;
        state.toolCalls = 0;
        state.toolCallIds = new Set();
        state.autoRoutedThisRun = false;
        return;
      }
      if (message?.role !== "assistant") return;
      state.hasAssistantReply = true;
      state.lastAssistantText = extractMessageText(message);
      state.lastAssistantStopReason = message.stopReason;
      state.lastAssistantError = message.errorMessage;
      if (Array.isArray(message.content)) {
        for (const block of message.content) if (block?.type === "toolCall") countToolCall(block.id);
      }
    },

    onToolExecutionStart(event: PiToolExecutionStartEvent | undefined): void {
      countToolCall(event?.toolCallId);
    },

    markAutoRouted(): void {
      state.autoRoutedThisRun = true;
    },

    getSettleSnapshot(event?: PiAgentBeforeSettleEvent): SettleSnapshot {
      const question = state.lastUserText || latestUserText(event?.context?.contextMessages);
      const aborted = event?.outcome === "aborted" || state.lastAssistantStopReason === "aborted";
      const failed = state.lastAssistantStopReason === "error" || event?.outcome === "error";
      return {
        question,
        aborted,
        shouldCheck: !state.autoRoutedThisRun && !aborted && state.hasAssistantReply && Boolean(question),
        receipt: {
          body: state.lastAssistantText,
          role: "assistant",
          taskSummary: (question ?? "").slice(0, 500),
          outcome: failed ? "failed" : "succeeded",
          exitCode: failed ? 1 : 0,
          toolCalls: state.toolCalls,
          diffFiles: 0,
          error: state.lastAssistantError,
        },
      };
    },
  };
}

export type TurnTracker = ReturnType<typeof createTurnTracker>;
