import { createHash } from "node:crypto";
import { delay, readState, tryFileLock, waitForFileLock, writeState } from "../file-state.ts";
import type { FileLock } from "../file-state.ts";
import { resolveProviderSetting } from "./balance.ts";
import { aggregateAccountSnapshots } from "./orca-accounts.ts";
import { followingError, groupByAdapter, quotaError } from "./provider-io.ts";
import { copyQuotaSnapshot, isQuotaSnapshot, measuredQuota } from "./types.ts";
import type { QuotaCacheEntry, QuotaCacheFile, QuotaFetchError, QuotaFetchResult, QuotaSnapshot, QuotaSourceAdapter, QuotaWindow } from "./types.ts";

export interface QuotaStoreOptions {
  adapters?: readonly QuotaSourceAdapter[];
  cachePath?: string;
  cacheTtlMs?: number | Readonly<Record<string, number>>;
  maxAgeMs?: number | Readonly<Record<string, number>>;
  providerMaxAgeMs?: Readonly<Record<string, number>>;
  errorBackoffMs?: number;
  timeoutMs?: number;
  lockWaitMs?: number;
  now?: () => number;
}

const DEFAULT_TTL_MS = 120_000;
const empty = (): Record<string, QuotaCacheEntry> => Object.create(null);
const errorMessages: Record<QuotaFetchError["code"], string> = {
  unavailable: "Quota source is unavailable.",
  timeout: "Quota source timed out.",
  invalid_response: "Quota source did not report valid windows.",
  http_error: "Quota endpoint returned an HTTP error.",
  network_error: "Quota request failed.",
};

function sanitizedError(value: unknown): QuotaFetchError {
  const { code, retryAfterAt } = (value ?? {}) as Partial<QuotaFetchError>;
  return code && Object.hasOwn(errorMessages, code) ? quotaError(code, errorMessages[code], retryAfterAt)
    : quotaError("invalid_response", errorMessages.invalid_response);
}

function readCache(path: string): Record<string, QuotaCacheEntry> {
  const result = empty();
  const file = readState(path) as Partial<QuotaCacheFile> | undefined;
  if (file?.version !== 1 || !file.byPool || typeof file.byPool !== "object") return result;
  for (const [provider, entry] of Object.entries(file.byPool)) {
    if (!entry || typeof entry !== "object") continue;
    result[provider] = {
      snapshot: isQuotaSnapshot(entry.snapshot) ? copyQuotaSnapshot(entry.snapshot) : undefined,
      adapterId: typeof entry.adapterId === "string" ? entry.adapterId : undefined,
      lastErrorAt: Number.isFinite(entry.lastErrorAt) ? entry.lastErrorAt : undefined,
      lastError: entry.lastError ? sanitizedError(entry.lastError) : undefined,
    };
  }
  return result;
}

function interval(value: number | Readonly<Record<string, number>> | undefined, provider: string, fallback: number): number {
  return typeof value === "number" ? value : resolveProviderSetting(value, provider, fallback);
}

function providerLockPath(cachePath: string, provider: string): string {
  const hash = createHash("sha256").update(provider).digest("hex").slice(0, 12);
  return `${cachePath}.p-${hash}`;
}

function laterRetry(existing: QuotaSnapshot | undefined, incoming: QuotaSnapshot, now: number): number | undefined {
  const prior = existing?.retryAfterAt;
  const next = incoming.retryAfterAt;
  if (prior !== undefined && prior > now) return Math.max(prior, next ?? prior);
  return next !== undefined && next > now ? next : undefined;
}

function mergeSnapshots(existing: QuotaSnapshot | undefined, incoming: QuotaSnapshot, now: number): QuotaSnapshot {
  const next = copyQuotaSnapshot(incoming);
  if (!existing) return next;
  const merge = (windows: QuotaWindow[]) => [...new Map([...windows, ...next.windows].map((window) => [window.id, { ...window }])).values()];
  const measured = [existing, next].filter(measuredQuota);
  return {
    fetchedAt: Math.max(...(measured.length ? measured : [existing, next]).map(({ fetchedAt }) => fetchedAt)),
    windows: merge(existing.windows),
    ...(existing.accounts && { accounts: existing.accounts.map(merge) }),
    retryAfterAt: laterRetry(existing, next, now),
  };
}

function fetchWithin(adapter: QuotaSourceAdapter, providers: readonly string[], now: number, timeoutMs: number): Promise<QuotaFetchResult> {
  const signal = AbortSignal.timeout(timeoutMs);
  return new Promise((resolve) => {
    const finish = (code: "timeout" | "unavailable") => resolve(Object.fromEntries(providers.map((provider) => [provider, quotaError(code, errorMessages[code])])));
    const timeout = () => finish("timeout");
    const timer = setTimeout(timeout, timeoutMs);
    Promise.resolve().then(() => adapter.fetch({ providers, now, signal }))
      .then(resolve, () => finish("unavailable"))
      .finally(() => clearTimeout(timer));
  });
}

async function acquireLock(lockTarget: string, waitMs: number): Promise<FileLock | undefined> {
  const waitUntil = performance.now() + waitMs;
  let lock: FileLock | undefined;
  do {
    lock = tryFileLock(lockTarget);
    if (!lock) await delay(25);
  } while (!lock && performance.now() < waitUntil);
  return lock;
}

export class QuotaStore {
  private readonly options: QuotaStoreOptions;
  private readonly registry = new Map<string, QuotaSourceAdapter>();
  private readonly replacements = new Map<string, string>();
  private readonly replacementIds = new Set<string>();
  private readonly invalidate = new Set<string>();
  private readonly inFlight = new Map<string, { job: Promise<void>; revision: number; forced: boolean }>();
  private data = empty();
  private revision = 0;

  constructor(options: QuotaStoreOptions = {}) {
    this.options = options;
    for (const adapter of options.adapters ?? []) this.register(adapter);
  }

  register(adapter: QuotaSourceAdapter): this {
    if (this.registry.has(adapter.id)) throw new Error("Quota adapter ID is already registered. Use replace().");
    this.registry.set(adapter.id, adapter);
    this.revision++;
    return this;
  }

  replace(providerOrAdapterId: string, adapter: QuotaSourceAdapter): this {
    const original = this.registry.get(providerOrAdapterId);
    const existing = this.registry.get(adapter.id);
    if (existing && existing !== original && existing !== adapter && this.replacements.get(providerOrAdapterId) !== adapter.id) {
      throw new Error("Replacement quota adapter ID is already registered.");
    }
    if (original) {
      const slots = [...this.registry.entries()];
      this.registry.clear();
      for (const [id, entry] of slots) {
        if (id === providerOrAdapterId) this.registry.set(adapter.id, adapter);
        else if (id !== adapter.id) this.registry.set(id, entry);
      }
      for (const [provider, id] of this.replacements) {
        if (id === providerOrAdapterId) {
          if (adapter.providers.includes(provider)) this.replacements.set(provider, adapter.id);
          else this.replacements.delete(provider);
        }
      }
      if (this.replacementIds.delete(providerOrAdapterId)) this.replacementIds.add(adapter.id);
      for (const provider of original.providers) this.invalidate.add(provider);
    } else {
      if (!adapter.providers.includes(providerOrAdapterId)) throw new Error("Replacement does not cover the provider.");
      const previousId = this.replacements.get(providerOrAdapterId);
      this.replacements.set(providerOrAdapterId, adapter.id);
      if (!this.registry.has(adapter.id)) this.replacementIds.add(adapter.id);
      this.registry.set(adapter.id, adapter);
      if (previousId && previousId !== adapter.id && this.replacementIds.has(previousId)
        && ![...this.replacements.values()].includes(previousId)) {
        this.registry.delete(previousId);
        this.replacementIds.delete(previousId);
      }
    }
    for (const provider of adapter.providers) this.invalidate.add(provider);
    this.revision++;
    return this;
  }

  listAdapters(): QuotaSourceAdapter[] {
    return [...this.registry.values()];
  }

  ingest(provider: string, snapshot: QuotaSnapshot, adapterId = "rate-limit-headers"): void {
    if (!isQuotaSnapshot(snapshot)) return;
    const now = (this.options.now ?? Date.now)();
    this.commit(provider, (entry) => ({ snapshot: mergeSnapshots(entry?.snapshot, snapshot, now), adapterId }), false);
  }

  recordCooldown(provider: string, retryAfterAt: number, now = (this.options.now ?? Date.now)()): QuotaSnapshot {
    if (!Number.isFinite(retryAfterAt)) throw new Error("Quota cooldown expiry must be finite.");
    const cooldown = { fetchedAt: now, windows: [{ id: "cooldown", remaining: 0, resetsAt: retryAfterAt }], retryAfterAt };
    const entry = this.commit(provider, (current) => ({
      snapshot: mergeSnapshots(current?.snapshot, cooldown, now), adapterId: "cooldown",
    }), true);
    return copyQuotaSnapshot(entry!.snapshot!);
  }

  clearCooldown(provider: string): void {
    this.commit(provider, (entry) => {
      if (!entry?.snapshot) return entry;
      const snapshot = measuredQuota(entry.snapshot);
      return snapshot && { ...entry, snapshot };
    }, true);
    for (const adapter of this.registry.values()) adapter.clearCooldown?.(provider);
  }

  private commit(provider: string, update: (entry: QuotaCacheEntry | undefined) => QuotaCacheEntry | undefined, required: boolean) {
    const { cachePath, lockWaitMs = 1000 } = this.options;
    const lock = cachePath ? (required ? waitForFileLock(cachePath, Math.min(lockWaitMs, 1000)) : tryFileLock(cachePath)) : undefined;
    if (cachePath && required && !lock) throw new Error("Quota cache is busy.");
    try {
      this.load();
      const current = this.data[provider];
      const next = update(current);
      if (next === current) return next;
      if (next) this.data[provider] = next;
      else delete this.data[provider];
      if (cachePath && lock?.owns()) {
        writeState(cachePath, { version: 1, byPool: this.data } satisfies QuotaCacheFile);
      } else if (cachePath && required) {
        throw new Error("Quota cache is busy.");
      }
      return next;
    } finally {
      lock?.release();
    }
  }

  private poolEntry(provider: string): QuotaCacheEntry | undefined {
    const adapter = this.adapterList(provider)[0];
    const members = adapter?.accountPools?.get(provider);
    if (!members) return this.data[provider];
    const now = (this.options.now ?? Date.now)();
    if (!members.length) {
      return { adapterId: adapter.id, snapshot: { fetchedAt: now, windows: [{ id: "no-enabled-accounts", remaining: 0 }] } };
    }
    const snapshots: QuotaSnapshot[] = [];
    // A missing reading is unknown, so the other accounts cannot prove exhaustion.
    for (const member of members) {
      const entry = this.data[member];
      if (!entry?.snapshot || members.length === 1) return entry;
      snapshots.push(entry.snapshot);
    }
    return { adapterId: adapter.id, snapshot: aggregateAccountSnapshots(provider, snapshots, undefined, now) };
  }

  getEntries(providers?: readonly string[]): Record<string, QuotaCacheEntry> {
    this.load();
    // Keep disk entries per account so a disabled member stops contributing immediately.
    const names = new Set(providers ?? Object.keys(this.data));
    if (!providers) {
      for (const adapter of this.listAdapters()) {
        for (const pool of adapter.accountPools?.keys() ?? []) names.add(pool);
      }
    }
    return Object.fromEntries([...names].flatMap((provider) => {
      const entry = this.poolEntry(provider);
      return entry ? [[provider, structuredClone(entry)]] : [];
    }));
  }

  getQuota(providers?: readonly string[]): Record<string, QuotaSnapshot> {
    return Object.fromEntries(Object.entries(this.getEntries(providers)).flatMap(([provider, entry]) =>
      entry.snapshot ? [[provider, entry.snapshot]] : []));
  }

  async refresh(providers?: readonly string[], options: { force?: boolean } = {}): Promise<Record<string, QuotaSnapshot>> {
    const force = options.force === true;
    const selected = [...new Set(providers ?? this.listAdapters().flatMap((adapter) => [...adapter.providers]))];
    const accounts = [...new Set(selected.flatMap((provider) => this.adapterList(provider)[0]?.accountPools?.get(provider) ?? [provider]))];
    await this.syncHeaderAdapters(accounts);
    const relevant = accounts.filter((provider) => this.adapterList(provider).length > 0);
    const revision = this.revision;
    if (force) {
      const nonForced = new Set(relevant.flatMap((provider) => {
        const entry = this.inFlight.get(provider);
        return entry && entry.revision === revision && !entry.forced ? [entry.job] : [];
      }));
      if (nonForced.size) await Promise.all(nonForced);
    }
    const activeJob = (provider: string) => {
      const entry = this.inFlight.get(provider);
      if (!entry || entry.revision !== revision) return undefined;
      if (force && !entry.forced) return undefined;
      return entry.job;
    };
    const pending = new Set(relevant.flatMap((provider) => activeJob(provider) ?? []));
    const next = relevant.filter((provider) => !activeJob(provider));
    if (next.length) {
      const job = this.update(next, force, revision).finally(() => {
        for (const provider of next) if (this.inFlight.get(provider)?.job === job) this.inFlight.delete(provider);
      });
      for (const provider of next) this.inFlight.set(provider, { job, revision, forced: force });
      pending.add(job);
    }
    await Promise.all(pending);
    return this.getQuota(selected);
  }

  private async syncHeaderAdapters(selected: readonly string[]): Promise<void> {
    const now = (this.options.now ?? Date.now)();
    const headerAdapters = this.listAdapters().filter((adapter) => adapter.standard === "http-headers");
    for (const adapter of headerAdapters) {
      const covered = selected.filter((provider) => adapter.providers.includes(provider));
      if (!covered.length) continue;
      let readings: QuotaFetchResult;
      try {
        readings = await adapter.fetch({ providers: covered, now });
      } catch {
        continue;
      }
      for (const provider of covered) {
        const value = readings?.[provider];
        if (!isQuotaSnapshot(value)) continue;
        const current = this.data[provider]?.snapshot;
        const hasNewRetry = typeof value.retryAfterAt === "number" && value.retryAfterAt > (current?.retryAfterAt ?? now);
        if (!current || value.fetchedAt > current.fetchedAt || hasNewRetry) {
          this.ingest(provider, value, adapter.id);
        }
      }
    }
  }

  private load(): void {
    if (this.options.cachePath) this.data = readCache(this.options.cachePath);
  }

  private adapterList(provider: string): QuotaSourceAdapter[] {
    const override = this.replacements.get(provider);
    const adapters = this.listAdapters().filter((adapter) => adapter.providers.includes(provider));
    return override ? adapters.filter((adapter) => adapter.id === override) : adapters;
  }

  private due(provider: string, force: boolean, now: number): boolean {
    if (force || this.invalidate.has(provider)) return true;
    const entry = this.data[provider];
    if (entry?.lastErrorAt !== undefined) {
      return now >= Math.max(entry.lastErrorAt + (this.options.errorBackoffMs ?? 60_000), entry.lastError?.retryAfterAt ?? 0);
    }
    if (!entry?.snapshot || !measuredQuota(entry.snapshot)) return true;
    const { fetchedAt, windows } = entry.snapshot;
    if (windows.some(({ resetsAt }) => resetsAt !== undefined && resetsAt > fetchedAt && resetsAt <= now)) return true;
    // A source can report a reset that already passed, or an empty window without one. Read it again soon, but not on every call.
    const unsettled = windows.some(({ resetsAt, remaining }) => resetsAt === undefined ? remaining === 0 : resetsAt <= now);
    const age = now - fetchedAt;
    const { cacheTtlMs, maxAgeMs, providerMaxAgeMs } = this.options;
    const ttl = interval(cacheTtlMs, provider, DEFAULT_TTL_MS);
    return age >= (unsettled ? Math.min(ttl, DEFAULT_TTL_MS) : ttl)
      || age > resolveProviderSetting(providerMaxAgeMs, provider, interval(maxAgeMs, provider, 900_000));
  }

  private async update(selected: readonly string[], force: boolean, revision: number): Promise<void> {
    const { cachePath, timeoutMs = 40_000, lockWaitMs = 10_000, now = Date.now } = this.options;
    const providerLocks: FileLock[] = [];
    this.load();
    const before = new Map(selected.map((provider) => [provider, this.data[provider]]));
    if (!selected.some((provider) => this.due(provider, force, now()))) return;
    try {
      const lockedProviders: string[] = [];
      if (cachePath) {
        for (const provider of [...selected].sort()) {
          const pLock = await acquireLock(providerLockPath(cachePath, provider), lockWaitMs);
          if (pLock) {
            providerLocks.push(pLock);
            lockedProviders.push(provider);
          }
        }
        if (!lockedProviders.length) return;
        this.load();
      } else {
        lockedProviders.push(...selected);
      }
      const providers = lockedProviders.filter((provider) => {
        const prior = before.get(provider);
        const current = this.data[provider];
        const refreshedByPeer = current?.snapshot?.fetchedAt !== prior?.snapshot?.fetchedAt
          || current?.lastErrorAt !== prior?.lastErrorAt;
        return (!refreshedByPeer || this.invalidate.has(provider) || force) && this.due(provider, force, now());
      });
      if (!providers.length || this.revision !== revision) return;
      const held = new Map(providers.map((provider) => [provider, this.data[provider]?.snapshot]));
      const priorities = new Map(providers.map((provider) => [provider, this.adapterList(provider)]));
      const remaining = new Set(providers);
      const changes = empty();
      const deadline = performance.now() + timeoutMs;
      for (let level = 0; remaining.size && performance.now() < deadline; level++) {
        const byAdapter = groupByAdapter(remaining, (provider) => priorities.get(provider)?.[level]);
        if (!byAdapter.size) break;
        await Promise.all([...byAdapter].map(async ([adapter, group]) => {
          const readings = await fetchWithin(adapter, group, now(), Math.max(1, Math.floor(deadline - performance.now())));
          for (const provider of group) {
            const value = readings?.[provider];
            if (isQuotaSnapshot(value)) {
              changes[provider] = { snapshot: copyQuotaSnapshot(value), adapterId: adapter.id };
              remaining.delete(provider);
            } else {
              changes[provider] = { lastError: followingError(changes[provider]?.lastError, sanitizedError(value)), lastErrorAt: now() };
            }
          }
        }));
      }
      if (this.revision !== revision) return;
      for (const provider of providers) {
        if (!changes[provider]) changes[provider] = { lastError: quotaError("timeout", errorMessages.timeout), lastErrorAt: now() };
      }
      const commitLock = cachePath ? await acquireLock(cachePath, Math.min(lockWaitMs, 3000)) : undefined;
      try {
        if (this.revision !== revision || (cachePath && !commitLock?.owns())) return;
        this.load();
        const committedAt = now();
        for (const [provider, change] of Object.entries(changes)) {
          const current = this.data[provider];
          const incoming = change.snapshot;
          if (!incoming) {
            this.data[provider] = { ...current, ...change, lastError: followingError(current?.lastError, change.lastError!) };
            continue;
          }
          const existing = current?.snapshot;
          const prior = held.get(provider);
          const retryAfterAt = laterRetry(existing, incoming, committedAt);
          this.data[provider] = existing && prior && measuredQuota(prior) && !this.invalidate.has(provider) && prior.fetchedAt > incoming.fetchedAt
            ? { ...current, snapshot: { ...existing, retryAfterAt } }
            : { ...change, snapshot: { ...incoming, retryAfterAt } };
        }
        if (cachePath) writeState(cachePath, { version: 1, byPool: this.data } satisfies QuotaCacheFile);
      } finally {
        commitLock?.release();
      }
      for (const provider of providers) this.invalidate.delete(provider);
    } finally {
      for (const lock of providerLocks) lock.release();
    }
  }
}
