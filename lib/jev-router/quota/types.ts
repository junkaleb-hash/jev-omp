export interface QuotaWindow {
  id: string;
  remaining: number;
  durationMs?: number;
  resetsAt?: number;
  scope?: string;
}

export interface QuotaSnapshot {
  fetchedAt: number;
  windows: QuotaWindow[];
  retryAfterAt?: number;
}

export interface QuotaFetchError {
  code: "unavailable" | "timeout" | "invalid_response" | "http_error" | "network_error";
  message: string;
  retryAfterAt?: number;
}

export interface QuotaFetchContext {
  providers: readonly string[];
  now: number;
  signal?: AbortSignal;
}

export type QuotaFetchResult = Record<string, QuotaSnapshot | QuotaFetchError | undefined>;

export interface QuotaSourceAdapter {
  id: string;
  providers: readonly string[];
  standard: "provider-api" | "provider-cli" | "http-headers" | "custom";
  fetch(context?: QuotaFetchContext): QuotaFetchResult | Promise<QuotaFetchResult>;
  clearCooldown?(provider: string): void;
}

export type QuotaTier = "surplus" | "healthy" | "tight" | "held" | "unknown";
export interface QuotaPolicy {
  reserve: number;
  providerReserve: Record<string, number>;
  healthyPace: number;
  surplusPace: number;
  maxPace: number;
  maxAgeMs: number;
  providerMaxAgeMs?: Readonly<Record<string, number>>;
}

export interface WindowStanding extends QuotaWindow {
  timeLeft?: number;
  floor: number;
  held: boolean;
  pace: number;
  refilled: boolean;
}

export interface Standing {
  pace: number;
  held: boolean;
  windows: WindowStanding[];
}

export interface QuotaStandingSummary {
  quotaPool: string;
  subscriptionKey: string;
  tier: QuotaTier;
  pace: number;
  held: boolean;
  stale: boolean;
  fetchedAt: number | null;
  windows: WindowStanding[];
}

export interface QuotaCacheEntry {
  snapshot?: QuotaSnapshot;
  lastError?: QuotaFetchError;
  lastErrorAt?: number;
  adapterId?: string;
}

export interface QuotaCacheFile {
  version: 1;
  byPool: Record<string, QuotaCacheEntry>;
}

export function isQuotaSnapshot(value: unknown): value is QuotaSnapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as Partial<QuotaSnapshot>;
  return Number.isFinite(snapshot.fetchedAt) && Array.isArray(snapshot.windows) && snapshot.windows.length > 0
    && (snapshot.retryAfterAt === undefined || Number.isFinite(snapshot.retryAfterAt))
    && snapshot.windows.every((window) => window && typeof window.id === "string"
      && Number.isFinite(window.remaining) && window.remaining >= 0 && window.remaining <= 1
      && (window.durationMs === undefined || (Number.isFinite(window.durationMs) && window.durationMs > 0))
      && (window.resetsAt === undefined || Number.isFinite(window.resetsAt))
      && (window.scope === undefined || typeof window.scope === "string"));
}

const cooldownWindowIds = new Set(["cooldown", "retry-after"]);

export function measuredQuota({ fetchedAt, windows }: QuotaSnapshot): QuotaSnapshot | undefined {
  const measured = windows.filter(({ id }) => !cooldownWindowIds.has(id));
  return measured.length ? { fetchedAt, windows: measured } : undefined;
}

export function copyQuotaSnapshot(snapshot: QuotaSnapshot): QuotaSnapshot {
  return {
    fetchedAt: snapshot.fetchedAt, retryAfterAt: snapshot.retryAfterAt,
    windows: snapshot.windows.map(({ id, remaining, durationMs, resetsAt, scope }) => ({
      id, remaining, durationMs, resetsAt, scope,
    })),
  };
}
