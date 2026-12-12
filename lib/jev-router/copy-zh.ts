import type { DegradedReason, NormalizedSeat, RouteRule, SeatFallbackApplication, TierAudit } from "./types.ts";

const abbreviations: Readonly<Record<string, string>> = { claude: "cc", antigravity: "agy", codex: "codex", pi: "pi", devin: "devin" };
const difficultyNames: Readonly<Record<string, string>> = { trivial: "简单", scoped: "范围明确", substantial: "较难", hard: "困难" };

const memberName = (seat: NormalizedSeat) => seat.label ?? seat.short ?? seat.model;
const seatDisplay = (seat: NormalizedSeat, effort: string | null) => {
  const agent = Object.hasOwn(abbreviations, seat.agent) ? abbreviations[seat.agent] : seat.agent;
  return `${seat.short ?? seat.model} (${agent})${effort ? ` · ${effort}` : ""}`;
};

function fallbackClauses(applications?: readonly SeatFallbackApplication[]): string[] {
  return (applications ?? []).map(({ from, to, reason, remaining }) =>
    `降级补位（${from} ${reason === "cooldown" ? "冷却中" : `剩余 ${percent(remaining ?? 0)}`} → ${to}）`,
  );
}

export function fixedTierAudit(
  seat: NormalizedSeat, effort: string | null, seatFallbacks?: readonly SeatFallbackApplication[],
): TierAudit {
  const reason = [...fallbackClauses(seatFallbacks), `固定席位 → ${seatDisplay(seat, effort)}`].join(" → ");
  return { tierUsed: "fixed", pureBackend: false, solTightFallback: false, reason };
}

interface ReasonOptions {
  tierUsed: "light" | "main";
  difficulty: string;
  kind: string | null;
  difficultyAccepted: boolean;
  degradedReasons: readonly DegradedReason[];
  failover: boolean;
  backendShare: number | null;
  backendPrimary: NormalizedSeat | null;
  backendFallback: NormalizedSeat | null;
  backendExcludedBy?: string;
  backendTight: boolean;
  reservationFloor: number;
  group: readonly NormalizedSeat[];
  seat: NormalizedSeat;
  effort: string | null;
  rule: RouteRule;
  surplusSprint?: boolean;
  seatFallbacks?: readonly SeatFallbackApplication[];
}

const percent = (share: number) => `${Math.round(share * 10000) / 100}%`;

function backendReason(options: ReasonOptions, destination: string): string {
  const { backendShare, backendPrimary, backendFallback, backendExcludedBy, backendTight, reservationFloor, rule, seat } = options;
  const prefix = `纯后端 ${percent(backendShare!)}`;
  if (!backendPrimary) return `${prefix} → 按主力档后端顺序选席 → ${destination}`;
  const name = memberName(backendPrimary);
  if (rule === "pure-backend") return backendTight
    ? `${prefix} → ${name} 为唯一可选席位 → ${destination}` : `${prefix} → 优先选择 ${name} → ${destination}`;
  const skipped = backendExcludedBy === "hard-unavailable" ? `${name} 额度不可用`
    : backendExcludedBy ? `${name} 未通过筛选`
      : `${name} 额度紧张（≤${percent(reservationFloor)} 保留垫或偏紧）`;
  const replacement = !backendFallback || backendFallback === seat ? "首选替换位" : "后续替换位";
  return `${prefix} + ${skipped}→ ${replacement} ${destination}`;
}

export function tierReason(options: ReasonOptions): string {
  const { tierUsed, difficulty, degradedReasons, kind, difficultyAccepted, failover, backendShare, group, seat, effort, rule } = options;
  const clauses = fallbackClauses(options.seatFallbacks);
  if (degradedReasons.length) {
    const defaults = [!difficultyAccepted && "较难", kind === null && "非纯后端"].filter(Boolean).join("、");
    const codes = [...new Set(degradedReasons.map(({ code }) => code))].join("、");
    clauses.push(`Jev 降级（${codes}）${defaults ? `→ 按「${defaults}」处理` : ""}`);
  }
  if (failover) clauses.push("接力锁定主力档");
  const names = group.map(memberName).join(" ↔ ");
  const destination = seatDisplay(seat, effort);
  if (backendShare !== null && tierUsed === "main") {
    return [...clauses, backendReason(options, destination)].join(" → ");
  }
  const level = Object.hasOwn(difficultyNames, difficulty) ? difficultyNames[difficulty] : difficulty;
  const tier = tierUsed === "light" ? "下沉轻量档" : "主力档";
  const balance = options.surplusSprint ? " 富余冲刺"
    : rule === "quota" ? " 动态均衡" : rule === "highest-remaining" ? " 按剩余额度选择" : "";
  return [...clauses, `难度=${level}`, `${tier}（${names}${balance}）→ ${destination}`].join(" → ");
}
