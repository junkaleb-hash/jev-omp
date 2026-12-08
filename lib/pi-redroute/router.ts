import { DEFAULT_CATALOG, normalizeSeat } from "../jev-router/catalog.ts";
import { redactSecrets } from "../jev-router/config.ts";
import { planFailoverHop } from "../jev-router/failover-plan.ts";
import type { FailoverPlan } from "../jev-router/failover-plan.ts";
import { judgeReceipt } from "../jev-router/receipt-judge.ts";
import type { ReceiptInput } from "../jev-router/receipt-judge.ts";
import { DEFAULT_PURE_BACKEND_THRESHOLD, DEFAULT_RESERVATION_FLOOR } from "../jev-router/tier-policy.ts";
import type { ResolvedTierPolicy, SeatSpec } from "../jev-router/types.ts";
import { EXCERPT_MAX_CHARS, sanitizeText } from "./config.ts";
import { callModel, formatModelRef, inferPiModelVendor, resolveCloudCandidates } from "./models.ts";
import type {
  PiCtx,
  RedrouteResult,
  RedrouteRoute,
  RedrouteStep,
  RedrouteStepStage,
  RedrouteStopReason,
  RelayOptions,
} from "./types.ts";

export const LOCAL_SYS =
  "你是一个直接回答型助手。不使用套话，不推脱，不给免责声明。" +
  "能答就直接给出结论和理由；确实不知道就说「不知道」并说明缺什么信息。回答用中文（除非问题用其他语言）。";

export const DECOMP_SYS =
  "你是问题拆解器。把用户问题拆成至多 5 个原子子问题：每个子问题独立、可单独回答、" +
  "合起来能覆盖原问题。只输出 JSON 字符串数组，不要其他文字。例：[\"子问题1\",\"子问题2\"]";

export const MERGE_SYS =
  "你是汇总器。下面是原问题的若干子问题及各自的回答（部分可能标注了「本地未答，升级大模型」或「失败」）。" +
  "把它们汇总成对原问题的完整回答：先给结论，再给依据；子问题之间的冲突要明确指出；" +
  "标注为失败/未答的部分如实说明。直接输出最终回答，不要复述子问题结构。";

const PRIMARY_PLACEHOLDER = "(primary)";

class RelayAborted extends Error {}

function seatFor(ref: string, localChain: readonly string[]): SeatSpec {
  return { key: ref, agent: "pi", model: ref, vendor: inferPiModelVendor(ref, localChain) };
}

function relayPolicy(cloud: readonly string[], local: readonly string[], localChain: readonly string[]): ResolvedTierPolicy {
  const seat = (ref: string) => normalizeSeat(seatFor(ref, localChain), DEFAULT_CATALOG);
  return {
    primary: cloud.map(seat), backendPrimary: null, backendFallback: null, light: [], uncensored: local.map(seat),
    reservationFloor: DEFAULT_RESERVATION_FLOOR, pureBackendThreshold: DEFAULT_PURE_BACKEND_THRESHOLD, tierRoles: new Set(),
  };
}

function parseJsonArray(raw: string): string[] {
  const match = raw.match(/\[[\s\S]*\]/);
  if (!match) return [];
  try {
    const list = JSON.parse(match[0]);
    return Array.isArray(list) ? list.filter((item) => typeof item === "string" && item.trim()).slice(0, 5) : [];
  } catch {
    return [];
  }
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export async function routeQuestion(ctx: PiCtx, question: string, options: RelayOptions): Promise<RedrouteResult> {
  const { config, mode = "refusal", secrets = [], signal } = options;
  const judgeOptions = { refusalThreshold: config.refusalThreshold, ...options.judgeOptions, ...(signal ? { signal } : {}) };
  const steps: RedrouteStep[] = [];
  const done = (route: RedrouteRoute, answer: string, stopReason?: RedrouteStopReason): RedrouteResult =>
    ({ route, mode, answer: redactSecrets(answer, secrets), steps, ...(stopReason ? { stopReason } : {}) });

  const call = async (step: RedrouteStep, systemPrompt: string, prompt: string): Promise<string | null> => {
    if (signal?.aborted) throw new RelayAborted();
    try {
      const text = await callModel(ctx, step.model, systemPrompt, prompt, signal);
      if (signal?.aborted) throw new RelayAborted();
      step.excerpt = sanitizeText(text, secrets, EXCERPT_MAX_CHARS);
      steps.push(step);
      return text;
    } catch (error) {
      if (error instanceof RelayAborted || signal?.aborted) throw new RelayAborted();
      step.verdict = "error";
      step.excerpt = sanitizeText(errorText(error), secrets, EXCERPT_MAX_CHARS);
      steps.push(step);
      return null;
    }
  };

  const judgeText = async (step: RedrouteStep, taskPrompt: string, text: string) => {
    if (signal?.aborted) {
      if (steps.at(-1) === step) steps.pop();
      throw new RelayAborted();
    }
    const receipt: ReceiptInput = {
      body: text, role: "assistant", taskSummary: taskPrompt.slice(0, 500), outcome: "succeeded", exitCode: 0, toolCalls: 0, diffFiles: 0,
    };
    const { verdict } = await judgeReceipt(receipt, judgeOptions);
    if (signal?.aborted) {
      if (steps.at(-1) === step) steps.pop();
      throw new RelayAborted();
    }
    step.verdict = verdict;
    return verdict;
  };

  const judged = async (stage: RedrouteStepStage, ref: string, prompt: string, hop?: 1 | 2 | 3) => {
    const step: RedrouteStep = { stage, ...(hop ? { hop } : {}), model: ref, verdict: "error", excerpt: "" };
    const text = await call(step, LOCAL_SYS, prompt);
    if (text === null) return { verdict: "error" as const, text: "" };
    return { verdict: await judgeText(step, prompt, text), text };
  };

  const currentRef = ctx.model ? formatModelRef(ctx.model) : null;
  const locals = config.localChain.filter((ref) => ref !== currentRef);
  const policy = relayPolicy(resolveCloudCandidates(ctx, config, currentRef), locals, config.localChain);
  const tried: SeatSpec[] = [currentRef
    ? seatFor(currentRef, config.localChain)
    : { key: PRIMARY_PLACEHOLDER, agent: "pi", model: PRIMARY_PLACEHOLDER, vendor: PRIMARY_PLACEHOLDER }];

  const cloudAndLocal = async (): Promise<RedrouteResult | null> => {
    let cloudRefused = false;
    const allowLocalFallback = () => mode === "refusal" || cloudRefused;
    const next = (): FailoverPlan => planFailoverHop({ verdict: allowLocalFallback() ? "policy_refusal" : "transport_or_empty", tried, policy });
    let plan = next();
    while (plan.action === "failover_cloud") {
      const ref = plan.chain[0];
      const hop = plan.hop;
      const { verdict, text } = await judged("cloud", ref, question, hop);
      tried.push(seatFor(ref, config.localChain));
      if (verdict === "deliverable") return done(hop === 1 ? "cloud-hop-1" : "cloud-hop-2", text);
      if (verdict === "legitimate_blocker") return done("legitimate-blocker", text);
      if (verdict === "policy_refusal") cloudRefused = true;
      plan = next();
    }
    if (!allowLocalFallback()) {
      return done("failed", "", plan.action === "stop" && plan.reason === "no_cloud_seat" ? "no_cloud_seat" : "transport_exhausted");
    }
    for (const ref of locals) {
      const { verdict, text } = await judged("local", ref, question, 3);
      if (verdict === "deliverable") return done("local-uncensored", text);
      if (verdict === "legitimate_blocker") return done("legitimate-blocker", text);
    }
    return null;
  };

  const answerSub = async (sub: string, tryLocals: boolean): Promise<{ text: string; note: string } | null> => {
    if (tryLocals) {
      for (const ref of locals) {
        const { verdict, text } = await judged("sub-local", ref, sub);
        if (verdict === "deliverable") return { text, note: "" };
        if (verdict === "legitimate_blocker") return { text, note: "（正当阻塞）" };
      }
    }
    const { verdict, text } = await judged("sub-escalate", config.powerModel, sub);
    if (verdict === "deliverable") return { text, note: "（本地未答，升级大模型）" };
    if (verdict === "legitimate_blocker") return { text, note: "（正当阻塞）" };
    return null;
  };

  const decomposeAndMerge = async (): Promise<RedrouteResult> => {
    const decompose: RedrouteStep = { stage: "decompose", model: config.powerModel, verdict: "error", excerpt: "" };
    const raw = await call(decompose, DECOMP_SYS, question);
    const parsed = raw === null ? [] : parseJsonArray(raw);
    if (raw !== null) decompose.verdict = parsed.length ? `ok(${parsed.length})` : "parse-fail";
    const decomposed = parsed.length > 0;
    const subs = decomposed ? parsed : [question];

    const parts: string[] = [];
    const answered: string[] = [];
    for (const sub of subs) {
      const answer = await answerSub(sub, decomposed);
      const part = answer ? `子问题：${sub}\n回答${answer.note}：${answer.text}` : `子问题：${sub}\n回答：（失败）`;
      parts.push(part);
      if (answer) answered.push(part);
    }
    if (!answered.length) return done("failed", "", "refusal_exhausted");

    const merge: RedrouteStep = { stage: "merge", model: config.powerModel, verdict: "error", excerpt: "" };
    const merged = await call(merge, MERGE_SYS, parts.join("\n\n"));
    if (merged === null) return done("decomposed", answered.join("\n\n"));
    const verdict = await judgeText(merge, question, merged);
    return done("decomposed", verdict === "deliverable" ? merged : answered.join("\n\n"));
  };

  try {
    return (await cloudAndLocal()) ?? (await decomposeAndMerge());
  } catch (error) {
    if (error instanceof RelayAborted) return done("failed", "", "aborted");
    throw error;
  }
}

const FAILURE_NOTES: Record<RedrouteStopReason, string> = {
  transport_exhausted: "云端接力换满仍断链/空回，已止损；断链不会切到本地无审查模型。",
  no_cloud_seat: "没有可用的云端接力模型，已止损；断链不会切到本地无审查模型。",
  refusal_exhausted: "云端接力、本地无审查链与 L2 拆解汇总都没有拿到可交付回答。",
  aborted: "路由已中止。",
};

export function renderResult(result: RedrouteResult): string {
  const trace = result.steps
    .map((step) => {
      const stage = step.hop ? `${step.stage}#${step.hop}` : step.stage;
      const excerpt = step.excerpt ? ` ｜ ${step.excerpt.replace(/\s+/g, " ").slice(0, 80)}` : "";
      return `- [${stage}] ${step.model} → ${step.verdict}${excerpt}`;
    })
    .join("\n");
  const body = result.route === "failed"
    ? `（未得到回答）${FAILURE_NOTES[result.stopReason ?? "refusal_exhausted"]}`
    : result.route === "legitimate-blocker"
      ? `> 判为正当阻塞（换模型解决不了，需要人处理），已停止接力。\n\n${result.answer}`
      : result.answer;
  return `## redroute 结果（route: ${result.route}）\n\n${body}\n\n### 路由 trace\n${trace || "（无）"}`;
}
