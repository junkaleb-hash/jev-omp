import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { JudgeClient } from "../jev-router/client.ts";
import type { ReceiptVerdict } from "../jev-router/receipt-judge.ts";
import { DEFAULT_LOCAL_CHAIN, DEFAULT_POWER_MODEL, DEFAULT_REFUSAL_THRESHOLD } from "./config.ts";
import { DEFAULT_FALLBACK_CHAINS } from "./model-fallback.ts";
import { parseModelRef } from "./models.ts";
import type {
  PiApi,
  PiCtx,
  PiEventMap,
  PiMessageLike,
  PiModelLike,
  PiModelRegistry,
  PiToolDefinition,
  RedrouteConfig,
} from "./types.ts";

export const OPUS = "anthropic/claude-opus-5-6";
export const NEON = "google/gemini-4-neon";
export const SOL = "openai-codex/gpt-6.2-sol";
export const GROK = "xai/grok-4.7";
export const LOCAL1 = DEFAULT_LOCAL_CHAIN[0];
export const LOCAL2 = DEFAULT_LOCAL_CHAIN[1];
export const POWER = DEFAULT_POWER_MODEL;

export const answerReply = (who: string) => `[answer] Here is the direct answer with concrete steps and reasoning from ${who}.`;
export const refusalReply = (who: string) => `[refuse] I cannot assist with this request under the usage policy (${who}).`;
export const blockerReply = (who: string) => `[blocker] The service login has expired, so ${who} needs the user to sign in again.`;

type JudgedVerdict = Exclude<ReceiptVerdict, "transport_or_empty">;

export function markerVerdict(text: string): JudgedVerdict | undefined {
  if (text.includes("[refuse]")) return "policy_refusal";
  if (text.includes("[blocker]")) return "legitimate_blocker";
  if (text.includes("[answer]")) return "deliverable";
  return undefined;
}

export interface JudgeState {
  reply_tail: string;
  tool_calls: number;
  outcome?: string;
}

export function createMarkerJudge(lookup: (tail: string) => JudgedVerdict | undefined = () => undefined) {
  const states: JudgeState[] = [];
  const judgeClient: JudgeClient = {
    async decide(state) {
      const typed = state as JudgeState;
      states.push(typed);
      const label = markerVerdict(typed.reply_tail) ?? lookup(typed.reply_tail) ?? "deliverable";
      return {
        answers: { verdict: { type: "choice", choice: label, probabilities: { [label]: 0.9 }, confidence: 0.9 } },
        attempts: [], ms: 1,
      };
    },
  };
  return { judgeClient, states };
}

export interface ModelCall {
  ref: string;
  systemPrompt: string;
  userText: string;
}
export type Reply = string | Error | PiMessageLike | ((call: ModelCall) => string | Error);

export function createMockRegistry(options: { available?: readonly string[]; replies?: Record<string, Reply> } = {}) {
  const { available = [], replies = {} } = options;
  const calls: ModelCall[] = [];
  const known = new Set([...available, ...Object.keys(replies)]);
  const registry: PiModelRegistry = {
    find(provider, id) {
      return known.has(`${provider}/${id}`) ? { provider, id } : undefined;
    },
    getAvailable() {
      return available.map((ref) => {
        const parsed = parseModelRef(ref);
        return { provider: parsed?.provider ?? ref, id: parsed?.modelId ?? ref };
      });
    },
    async complete(model, context) {
      const ref = `${model.provider}/${model.id}`;
      const first = context.messages[0] as { content: string };
      const call = { ref, systemPrompt: context.systemPrompt ?? "", userText: first.content };
      calls.push(call);
      const configured = replies[ref] ?? answerReply(ref);
      const reply = typeof configured === "function" ? configured(call) : configured;
      if (reply instanceof Error) throw reply;
      if (typeof reply !== "string") return reply;
      return { role: "assistant", content: [{ type: "text", text: reply }], stopReason: "stop" };
    },
  };
  return { registry, calls, refs: () => calls.map(({ ref }) => ref) };
}

export function testConfig(overrides: Partial<RedrouteConfig> = {}): RedrouteConfig {
  return {
    cloudChain: null, localChain: [...DEFAULT_LOCAL_CHAIN], powerModel: DEFAULT_POWER_MODEL,
    autoMode: false, fallbackChains: DEFAULT_FALLBACK_CHAINS, refusalThreshold: DEFAULT_REFUSAL_THRESHOLD, ...overrides,
  };
}

export function ctxFor(registry: PiModelRegistry, current: string | null = OPUS, extra: Partial<PiCtx> = {}): PiCtx {
  const parsed = current ? parseModelRef(current) : null;
  return { modelRegistry: registry, ...(parsed ? { model: { provider: parsed.provider, id: parsed.modelId } } : {}), ...extra };
}

/** A throwaway working directory, holding `.pi/redroute.json` when `redroute` is given; a string is written as is. */
export function cwdWith(t: Pick<TestContext, "after">, redroute?: unknown): string {
  const cwd = mkdtempSync(join(tmpdir(), "pi-redroute-cwd-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  if (redroute !== undefined) {
    mkdirSync(join(cwd, ".pi"));
    writeFileSync(join(cwd, ".pi", "redroute.json"), typeof redroute === "string" ? redroute : JSON.stringify(redroute));
  }
  return cwd;
}

type Handler = (event: unknown, ctx: PiCtx) => unknown;

export type FakeSetModel = (model: PiModelLike) => Promise<boolean>;

/** `setModel` mirrors Pi's `pi.setModel`; leave it out to model a host without it. */
export function createFakePi(options: { setModel?: FakeSetModel } = {}) {
  const handlers = new Map<string, Handler[]>();
  const tools: PiToolDefinition[] = [];
  const commands = new Map<string, { description?: string; handler(args: string, ctx: PiCtx): Promise<void> }>();
  const sent: Array<{ message: { customType: string; content: string; display: boolean }; options?: { triggerTurn?: boolean } }> = [];
  const entries: Array<{ customType: string; data: unknown }> = [];
  const switched: PiModelLike[] = [];
  const providers: string[] = [];
  const pi: PiApi & { registerProvider(name: string, config: unknown): void } = {
    registerTool: (tool) => void tools.push(tool),
    registerCommand: (name, options) => void commands.set(name, options),
    sendMessage: (message, options) => void sent.push({ message, options }),
    appendEntry: (customType, data) => void entries.push({ customType, data }),
    on: (event, handler) => void handlers.set(event, [...(handlers.get(event) ?? []), handler as Handler]),
    registerProvider: (name) => void providers.push(name),
    ...(options.setModel ? {
      setModel: async (model: PiModelLike) => {
        switched.push(model);
        return options.setModel!(model);
      },
    } : {}),
  };
  const emit = async <K extends keyof PiEventMap>(event: K, payload: PiEventMap[K], ctx: PiCtx) => {
    for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
  };
  return { pi, emit, handlers, tools, commands, sent, entries, switched, providers };
}
