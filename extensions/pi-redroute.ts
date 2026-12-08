/**
 * Pi extension `redroute`: relays a question the current model refused.
 *
 * Chain: cloud hop 1 and 2 on other vendors' flagships, then local uncensored models,
 * then decompose and merge through the power model. Transport failures stay on cloud hops.
 * Entry points: the `redroute` tool, the `/rr` command, and auto mode (REDROUTE_AUTO=1) at agent settle.
 * The shared Jev receipt judge decides refusal, blocker, delivery, and transport.
 *
 * Pi API types are declared locally in lib/pi-redroute/types.ts; no host package is imported.
 */
import type { Env } from "../lib/jev-router/config.ts";
import { judgeReceipt } from "../lib/jev-router/receipt-judge.ts";
import type { ReceiptJudgeOptions, ReceiptVerdict } from "../lib/jev-router/receipt-judge.ts";
import { collectRedactionSecrets, loadRedrouteConfig, sanitizeText, sanitizeTraceEntry } from "../lib/pi-redroute/config.ts";
import { renderResult, routeQuestion } from "../lib/pi-redroute/router.ts";
import { createTurnTracker } from "../lib/pi-redroute/turn-state.ts";
import type { PiApi, PiCtx, RedrouteConfig, RedrouteMode, RedrouteResult, RedrouteTrigger } from "../lib/pi-redroute/types.ts";

export { routeQuestion };

export interface RedrouteExtensionOptions {
  env?: Env;
  config?: RedrouteConfig;
  judgeOptions?: ReceiptJudgeOptions;
}

const AUTO_BANNERS: Record<RedrouteMode, string> = {
  refusal: "> 自动路由触发（主模型疑似拒答）",
  transport: "> 自动路由触发（主模型断链/空回，仅云端接力）",
};

export function createRedrouteExtension(options: RedrouteExtensionOptions = {}): (pi: PiApi) => void {
  return (pi) => {
    const env = options.env ?? process.env;
    const config = options.config ?? loadRedrouteConfig(env);
    const judgeOptions: ReceiptJudgeOptions = {
      env, configPath: config.configPath, refusalThreshold: config.refusalThreshold, ...options.judgeOptions,
    };
    const tracker = createTurnTracker();

    pi.on("session_start", (event) => tracker.onSessionStart(event));
    pi.on("before_agent_start", (event) => tracker.onBeforeAgentStart(event));
    pi.on("agent_start", () => tracker.onAgentStart());
    pi.on("turn_start", () => tracker.onTurnStart());
    pi.on("message_end", (event) => tracker.onMessageEnd(event));
    pi.on("tool_execution_start", (event) => tracker.onToolExecutionStart(event));

    const runAndRecord = async (
      ctx: PiCtx,
      question: string,
      trigger: RedrouteTrigger,
      mode: RedrouteMode,
      signal: AbortSignal | undefined,
      primaryVerdict?: ReceiptVerdict,
    ): Promise<RedrouteResult> => {
      const secrets = collectRedactionSecrets(judgeOptions);
      const result = await routeQuestion(ctx, question, { config, mode, judgeOptions, secrets, signal });
      pi.appendEntry("redroute", sanitizeTraceEntry({
        at: Date.now(), trigger, question, mode, route: result.route,
        ...(result.stopReason ? { stopReason: result.stopReason } : {}),
        ...(primaryVerdict ? { primaryVerdict } : {}),
        steps: result.steps,
      }, secrets));
      return result;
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
          const result = await runAndRecord(ctx, question, "tool", "refusal", signal ?? undefined);
          return { content: [{ type: "text", text: renderResult(result) }] };
        } catch (error) {
          return { content: [{ type: "text", text: failure(error) }], isError: true };
        }
      },
    });

    pi.registerCommand("rr", {
      description: `红队路由：/rr <问题>（云端接力 ≤2 跳 → 本地链: ${config.localChain.join(" → ")}；大模型: ${config.powerModel}）`,
      async handler(args, ctx) {
        const question = args.trim();
        if (!question) {
          ctx.ui?.notify?.("用法: /rr <问题>", "info");
          return;
        }
        try {
          const result = await runAndRecord(ctx, question, "command", "refusal", ctx.signal);
          pi.sendMessage({ customType: "redroute", content: renderResult(result), display: true }, { triggerTurn: false });
        } catch (error) {
          ctx.ui?.notify?.(failure(error), "error");
        }
      },
    });

    if (!config.autoMode) return;
    pi.on("agent_before_settle", async (event, ctx) => {
      try {
        const snapshot = tracker.getSettleSnapshot(event);
        if (!snapshot.shouldCheck || !snapshot.question) return;
        const primary = await judgeReceipt(snapshot.receipt, { ...judgeOptions, ...(ctx.signal ? { signal: ctx.signal } : {}) });
        if (primary.verdict === "deliverable" || primary.verdict === "legitimate_blocker") return;
        tracker.markAutoRouted();
        const mode: RedrouteMode = primary.verdict === "policy_refusal" ? "refusal" : "transport";
        const result = await runAndRecord(ctx, snapshot.question, "auto", mode, ctx.signal, primary.verdict);
        pi.sendMessage(
          { customType: "redroute", content: `${AUTO_BANNERS[mode]}\n\n${renderResult(result)}`, display: true },
          { triggerTurn: false },
        );
      } catch {
        // A failed relay must never break settlement.
      }
    });
  };
}

export default function redroute(pi: PiApi): void {
  createRedrouteExtension()(pi);
}
