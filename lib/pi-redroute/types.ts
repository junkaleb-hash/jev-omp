import type { ReceiptInput, ReceiptJudgeOptions, ReceiptVerdict } from "../jev-router/receipt-judge.ts";
import type { FallbackChains } from "./model-fallback.ts";

export interface PiTextBlock {
  type: "text";
  text: string;
}
export interface PiToolCallBlock {
  type: "toolCall";
  id?: string;
  name?: string;
}
export type PiContentBlock = PiTextBlock | PiToolCallBlock | { type: string; text?: unknown; id?: unknown };

export interface PiMessageLike {
  role?: string;
  content?: string | readonly PiContentBlock[];
  stopReason?: string;
  errorMessage?: string;
}

export interface PiModelLike {
  provider: string;
  id: string;
  name?: string;
}

export interface PiCompletionContext {
  systemPrompt?: string;
  messages: unknown[];
}

export interface PiModelRegistry {
  find(provider: string, modelId: string): PiModelLike | undefined;
  getAvailable?(): readonly PiModelLike[];
  complete(model: PiModelLike, context: PiCompletionContext, options?: { signal?: AbortSignal }): Promise<PiMessageLike>;
}

export interface PiCtx {
  modelRegistry: PiModelRegistry;
  model?: PiModelLike;
  /** The session's working directory, which selects `.pi/redroute.json`. */
  cwd?: string;
  signal?: AbortSignal;
  ui?: { notify?(message: string, type?: "info" | "warning" | "error"): void };
}

export interface PiToolResult {
  content: { type: "text"; text: string }[];
  details?: unknown;
  isError?: true;
}

export interface PiSessionStartEvent {
  type?: "session_start";
  reason?: "startup" | "reload" | "new" | "resume" | "fork";
}
export interface PiBeforeAgentStartEvent {
  type?: "before_agent_start";
  messageType?: "user" | "custom";
  prompt?: string;
}
export interface PiTurnStartEvent {
  type?: "turn_start";
  turnIndex?: number;
}
export interface PiMessageEndEvent {
  type?: "message_end";
  message?: PiMessageLike;
}
export interface PiToolExecutionStartEvent {
  type?: "tool_execution_start";
  toolCallId?: string;
  toolName?: string;
}
export interface PiAgentBeforeSettleEvent {
  type?: "agent_before_settle";
  outcome?: "completed" | "aborted" | "error";
  context?: { contextMessages?: readonly PiMessageLike[] };
}

export interface PiEventMap {
  session_start: PiSessionStartEvent;
  before_agent_start: PiBeforeAgentStartEvent;
  agent_start: unknown;
  turn_start: PiTurnStartEvent;
  message_end: PiMessageEndEvent;
  tool_execution_start: PiToolExecutionStartEvent;
  agent_before_settle: PiAgentBeforeSettleEvent;
}

export interface PiToolDefinition {
  name: string;
  label: string;
  description: string;
  parameters: unknown;
  execute(
    toolCallId: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: PiCtx,
  ): Promise<PiToolResult>;
}

export interface PiApi {
  registerTool(tool: PiToolDefinition): void;
  registerCommand(name: string, options: { description?: string; handler(args: string, ctx: PiCtx): Promise<void> }): void;
  sendMessage<T = unknown>(
    message: { customType: string; content: string; display: boolean; details?: T },
    options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
  ): void;
  appendEntry<T = unknown>(customType: string, data?: T): void;
  /** Switches the session model; false when the provider has no auth. Absent on hosts without it. */
  setModel?(model: PiModelLike): Promise<boolean>;
  on<K extends keyof PiEventMap>(event: K, handler: (event: PiEventMap[K], ctx: PiCtx) => unknown): void;
}

export interface RedrouteConfig {
  /** null derives cloud candidates from the registry; [] disables cloud hops. */
  cloudChain: readonly string[] | null;
  localChain: readonly string[];
  powerModel: string;
  autoMode: boolean;
  /**
   * Chains walked when the primary model hits a 429, quota, or overload error. A model without a match walks the cloud
   * candidates, so `loadRedrouteConfig` leaves this empty when `cloudChain` alone must decide.
   */
  fallbackChains: FallbackChains;
  refusalThreshold: number;
  configPath?: string;
}

export interface SettleSnapshot {
  question: string | null;
  aborted: boolean;
  shouldCheck: boolean;
  /** The settled reply failed with a 429, quota, or overload error, so no judge call is needed. */
  rateLimited: boolean;
  receipt: ReceiptInput;
}

export type RedrouteMode = "refusal" | "transport" | "rate_limit";
export type RedrouteRoute = "cloud-hop-1" | "cloud-hop-2" | "local-uncensored" | "decomposed" | "legitimate-blocker" | "failed";
export type RedrouteStopReason = "transport_exhausted" | "no_cloud_seat" | "refusal_exhausted" | "fallback_disabled" | "aborted";
export type RedrouteStepStage = "cloud" | "local" | "decompose" | "sub-local" | "sub-escalate" | "merge";

export interface RedrouteStep {
  stage: RedrouteStepStage;
  hop?: 1 | 2 | 3;
  model: string;
  /** A receipt verdict, "error", or a stage status such as "ok", "ok(3)" or "parse-fail". */
  verdict: ReceiptVerdict | "error" | string;
  excerpt: string;
}

export interface RedrouteResult {
  route: RedrouteRoute;
  mode: RedrouteMode;
  answer: string;
  steps: RedrouteStep[];
  stopReason?: RedrouteStopReason;
}

export type RedrouteTrigger = "auto" | "tool" | "command";

export interface RedrouteTraceEntry {
  at: number;
  trigger: RedrouteTrigger;
  question: string;
  mode: RedrouteMode;
  route: RedrouteRoute;
  stopReason?: RedrouteStopReason;
  primaryVerdict?: ReceiptVerdict;
  /** The cloud model the session switched to after a rate-limit relay. */
  switchedTo?: string;
  steps: RedrouteStep[];
}

export interface RelayOptions {
  config: RedrouteConfig;
  mode?: RedrouteMode;
  judgeOptions?: ReceiptJudgeOptions;
  /** Exact strings scrubbed from step excerpts and the returned answer. */
  secrets?: readonly string[];
  signal?: AbortSignal;
}
