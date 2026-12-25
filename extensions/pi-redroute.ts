import { isAllowedModelSeat } from "../lib/jev-router/catalog.ts";
import type { Env } from "../lib/jev-router/config.ts";
import { judgeReceipt } from "../lib/jev-router/receipt-judge.ts";
import type { ReceiptJudgeOptions, ReceiptVerdict } from "../lib/jev-router/receipt-judge.ts";
import { collectRedactionSecrets, loadRedrouteConfig, sanitizeText, sanitizeTraceEntry } from "../lib/pi-redroute/config.ts";
import { formatModelRef, parseModelRef } from "../lib/pi-redroute/models.ts";
import { renderResult, routeQuestion } from "../lib/pi-redroute/router.ts";
import { createTurnTracker } from "../lib/pi-redroute/turn-state.ts";
import type {
  PiAgentBeforeSettleEvent,
  PiApi,
  PiCtx,
  RedrouteConfig,
  RedrouteMode,
  RedrouteResult,
  RedrouteTrigger,
  SettleSnapshot,
} from "../lib/pi-redroute/types.ts";

export { routeQuestion };

export interface RedrouteExtensionOptions {
  env?: Env;
  config?: RedrouteConfig;
  judgeOptions?: ReceiptJudgeOptions;
}

const isCloudRoute = (result: RedrouteResult) => result.route === "cloud-hop-1" || result.route === "cloud-hop-2";

function autoBanner(mode: RedrouteMode, result: RedrouteResult, switchedTo: string | undefined): string {
  if (mode === "refusal") return "> 自动路由触发（主模型疑似拒答）";
  const cause = mode === "rate_limit" ? "主模型触发 429/限流" : "主模型断链/空回";
  if (result.steps.some((step) => step.stage !== "cloud")) return `> 自动路由触发（${cause}，云端接力遇拒答已切本地兜底）`;
  if (mode === "rate_limit" && isCloudRoute(result)) {
    return switchedTo
      ? `> 自动切换模型（${cause}，已切至 ${switchedTo}）`
      : `> 自动切换模型（${cause}，本轮由 ${result.steps.at(-1)?.model} 接力）`;
  }
  return `> 自动路由触发（${cause}，仅云端接力）`;
}

const ignoreAutoRouteError = () => undefined;
const MANAGED_WORKER_HANDLE_PREFIX = "structworker_";

function isManagedWorkerSession(env: Env): boolean {
  return (env.ORCA_TERMINAL_HANDLE?.trim() ?? "").startsWith(MANAGED_WORKER_HANDLE_PREFIX);
}

export function createRedrouteExtension(options: RedrouteExtensionOptions = {}): (pi: PiApi) => void {
  return (pi) => {
    const env = options.env ?? process.env;
    if (isManagedWorkerSession(env)) return;
    const startupConfig = options.config ?? loadRedrouteConfig(env);
    const judgeOptions: ReceiptJudgeOptions = { env, configPath: startupConfig.configPath, ...options.judgeOptions };
    /** Reads the config of the session's own directory, which can differ from the one Pi started in. */
    const configFor = (ctx: PiCtx): RedrouteConfig => options.config ?? loadRedrouteConfig(env, ctx.cwd);
    const tracker = createTurnTracker();

    pi.on("session_start", (event) => tracker.onSessionStart(event));
    pi.on("before_agent_start", (event) => tracker.onBeforeAgentStart(event));
    pi.on("agent_start", () => tracker.onAgentStart());
    pi.on("turn_start", () => tracker.onTurnStart());
    pi.on("message_end", (event) => tracker.onMessageEnd(event));
    pi.on("tool_execution_start", (event) => tracker.onToolExecutionStart(event));

    const recordTrace = (
      trigger: RedrouteTrigger,
      question: string,
      mode: RedrouteMode,
      result: RedrouteResult,
      secrets: readonly string[],
      primaryVerdict?: ReceiptVerdict,
      switchedTo?: string,
    ): void => {
      pi.appendEntry("redroute", sanitizeTraceEntry({
        at: Date.now(), trigger, question, mode, route: result.route,
        ...(result.stopReason ? { stopReason: result.stopReason } : {}),
        ...(primaryVerdict ? { primaryVerdict } : {}),
        ...(switchedTo ? { switchedTo } : {}),
        steps: result.steps,
      }, secrets));
    };

    /** Moves the session onto the cloud model that answered, so the next turn avoids the rate-limited one. */
    const switchSessionModel = async (ctx: PiCtx, result: RedrouteResult): Promise<string | undefined> => {
      const ref = result.steps.at(-1)?.model;
      const parsed = ref ? parseModelRef(ref) : null;
      const model = parsed && ctx.modelRegistry.find(parsed.provider, parsed.modelId);
      if (!pi.setModel || !model || !isAllowedModelSeat(formatModelRef(model))) return undefined;
      return (await pi.setModel(model).catch(() => false)) ? ref : undefined;
    };

    /** Classifies the primary reply and maps relayable outcomes to their relay mode. */
    const classifyPrimary = async (snapshot: SettleSnapshot, ctx: PiCtx, config: RedrouteConfig): Promise<{ mode: RedrouteMode; verdict: ReceiptVerdict } | null> => {
      const result = await judgeReceipt(snapshot.receipt, {
        refusalThreshold: config.refusalThreshold, ...judgeOptions, ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
      if (ctx.signal?.aborted || !result.relayMode) return null;
      return { mode: result.relayMode, verdict: result.verdict };
    };

    const runAndRecord = async (
      ctx: PiCtx,
      question: string,
      trigger: Exclude<RedrouteTrigger, "auto">,
      signal: AbortSignal | undefined,
    ): Promise<RedrouteResult> => {
      const secrets = collectRedactionSecrets(judgeOptions);
      const result = await routeQuestion(ctx, question, { config: configFor(ctx), mode: "refusal", judgeOptions, secrets, signal });
      recordTrace(trigger, question, "refusal", result, secrets);
      return result;
    };

    const settleAutoRoute = async (event: PiAgentBeforeSettleEvent, ctx: PiCtx): Promise<void> => {
      if (ctx.signal?.aborted) return;
      const snapshot = tracker.getSettleSnapshot(event);
      if (!snapshot.shouldCheck || !snapshot.question) return;
      const config = configFor(ctx);
      if (!config.autoMode) return;
      const primary = await classifyPrimary(snapshot, ctx, config);
      if (!primary) return;
      tracker.markAutoRouted();
      const { mode } = primary;
      const secrets = collectRedactionSecrets(judgeOptions);
      const result = await routeQuestion(ctx, snapshot.question, { config, mode, judgeOptions, secrets, signal: ctx.signal });
      if (result.stopReason === "aborted" || ctx.signal?.aborted) return;
      const switchedTo = mode === "rate_limit" && isCloudRoute(result) ? await switchSessionModel(ctx, result) : undefined;
      recordTrace("auto", snapshot.question, mode, result, secrets, primary.verdict, switchedTo);
      if (result.stopReason === "fallback_disabled") return;
      pi.sendMessage(
        { customType: "redroute", content: `${autoBanner(mode, result, switchedTo)}\n\n${renderResult(result)}`, display: true },
        { triggerTurn: false },
      );
    };
    const failure = (error: unknown) =>
      `redroute 失败: ${sanitizeText(error instanceof Error ? error.message : String(error), collectRedactionSecrets(judgeOptions))}`;

    pi.registerTool({
      name: "redroute",
      label: "RedRoute",
      description:
        "红队路由：把一个（容易被拒答的）问题先交给其他厂商的云端主力接力（最多 2 跳，跳开当前模型）；" +
        "仍被拒答时交给低拒答本地模型链；本地也不会时，用大模型拆成子问题逐个回答并汇总。" +
        "返回最终答案 + 完整路由 trace。适合主模型拒答的问题。",
      parameters: {
        type: "object",
        properties: { question: { type: "string", description: "要路由的原始问题" } },
        required: ["question"],
      },
      async execute(_toolCallId, params, signal, _onUpdate, ctx) {
        const question = String((params as { question?: unknown } | undefined)?.question ?? "").trim();
        if (!question) return { content: [{ type: "text", text: "缺少 question 参数" }], isError: true };
        try {
          const result = await runAndRecord(ctx, question, "tool", signal ?? undefined);
          return { content: [{ type: "text", text: renderResult(result) }] };
        } catch (error) {
          return { content: [{ type: "text", text: failure(error) }], isError: true };
        }
      },
    });

    pi.registerCommand("rr", {
      description: `红队路由：/rr <问题>（云端接力 ≤2 跳 → 本地链: ${startupConfig.localChain.join(" → ")}；大模型: ${startupConfig.powerModel}）`,
      async handler(args, ctx) {
        const question = args.trim();
        if (!question) {
          ctx.ui?.notify?.("用法: /rr <问题>", "info");
          return;
        }
        try {
          const result = await runAndRecord(ctx, question, "command", ctx.signal);
          pi.sendMessage({ customType: "redroute", content: renderResult(result), display: true }, { triggerTurn: false });
        } catch (error) {
          ctx.ui?.notify?.(failure(error), "error");
        }
      },
    });

    if (!startupConfig.autoMode) return;
    pi.on("agent_before_settle", (event, ctx) => settleAutoRoute(event, ctx).catch(ignoreAutoRouteError));
  };
}

export default function redroute(pi: PiApi): void {
  createRedrouteExtension()(pi);
}
