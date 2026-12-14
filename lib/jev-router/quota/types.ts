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
  /** The windows of each account when the provider has several. Which account counts depends on the seat and the limits being checked. */
  accounts?: QuotaWindow[][];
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
  /** Minimum remaining share on the longest window that stays out of tight throttling; 0 disables the comfort zone. */
  comfortRemaining?: number;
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

function isWindowList(value: unknown): value is QuotaWindow[] {
  return Array.isArray(value) && value.length > 0 && value.every((window) => window && typeof window.id === "string"
    && Number.isFinite(window.remaining) && window.remaining >= 0 && window.remaining <= 1
    && (window.durationMs === undefined || (Number.isFinite(window.durationMs) && window.durationMs > 0))
    && (window.resetsAt === undefined || Number.isFinite(window.resetsAt))
    && (window.scope === undefined || typeof window.scope === "string"));
}

export function isQuotaSnapshot(value: unknown): value is QuotaSnapshot {
  if (!value || typeof value !== "object") return false;
  const { fetchedAt, windows, retryAfterAt, accounts } = value as Partial<QuotaSnapshot>;
  return Number.isFinite(fetchedAt) && isWindowList(windows)
    && (retryAfterAt === undefined || Number.isFinite(retryAfterAt))
    && (accounts === undefined || (Array.isArray(accounts) && accounts.length > 0 && accounts.every(isWindowList)));
}

const cooldownWindowIds = new Set(["cooldown", "retry-after"]);

export function measuredQuota({ fetchedAt, windows, accounts }: QuotaSnapshot): QuotaSnapshot | undefined {
  const measured = (list: QuotaWindow[]) => list.filter(({ id }) => !cooldownWindowIds.has(id));
  return measured(windows).length ? { fetchedAt, windows: measured(windows), ...(accounts && { accounts: accounts.map(measured) }) } : undefined;
}

export function copyQuotaSnapshot({ fetchedAt, retryAfterAt, windows, accounts }: QuotaSnapshot): QuotaSnapshot {
  const copy = (list: QuotaWindow[]) => list.map(({ id, remaining, durationMs, resetsAt, scope }) => ({ id, remaining, durationMs, resetsAt, scope }));
  return { fetchedAt, retryAfterAt, windows: copy(windows), ...(accounts && { accounts: accounts.map(copy) }) };
}
