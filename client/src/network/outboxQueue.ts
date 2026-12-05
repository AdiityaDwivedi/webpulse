import {
  OutboxItemSchema,
  type OutboxItem,
  type RequestPriority,
} from '@webpulse/shared';
import type {
  OutboxDeliveryResult,
  OutboxEnqueueInput,
  OutboxFlushResult,
  OutboxStats,
} from './contracts';
import { getWebPulseDb, type WebPulseDB } from './db';

export interface BackoffConfig {
  baseDelayMs?: number;
  maxDelayMs?: number;
  jitterRatio?: number;
  random?: () => number;
}

export type OutboxTransport = (item: OutboxItem) => Promise<OutboxDeliveryResult>;

export interface PriorityOutboxOptions {
  db?: WebPulseDB;
  now?: () => number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  maxRetries?: number;
  jitterRatio?: number;
  random?: () => number;
  ownerTabId?: string;
  canAdoptOwner?: (ownerTabId: string) => Promise<boolean> | boolean;
}

const OWNER_LOCK_PREFIX = 'webpulse-outbox-owner:';
const activeInProcessOwners = new Set<string>();

export interface OutboxFlushOptions {
  nowMs?: number;
  maxItems?: number;
  paused?: boolean;
}

const DEFAULT_BASE_DELAY_MS = 1000;
const DEFAULT_MAX_DELAY_MS = 30_000;
const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_JITTER_RATIO = 0.25;

function generateUuid(): string {
  if (typeof globalThis.crypto !== 'undefined') {
    if (typeof globalThis.crypto.randomUUID === 'function') {
      return globalThis.crypto.randomUUID();
    }
    if (typeof globalThis.crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      globalThis.crypto.getRandomValues(bytes);
      const b6 = bytes[6] ?? 0;
      const b8 = bytes[8] ?? 0;
      bytes[6] = (b6 & 0x0f) | 0x40;
      bytes[8] = (b8 & 0x3f) | 0x80;
      const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = Math.floor(Math.random() * 16);
    const v = ch === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) {
    return 0.5;
  }
  return Math.min(1, Math.max(0, value));
}

function priorityRank(priority: RequestPriority): number {
  return priority === 'P0_CRITICAL' ? 0 : 1;
}

function compareOutboxItems(a: OutboxItem, b: OutboxItem): number {
  const priorityDiff = priorityRank(a.priority) - priorityRank(b.priority);
  if (priorityDiff !== 0) {
    return priorityDiff;
  }
  return a.createdAt - b.createdAt;
}

function normalizeHeadersWithIdempotencyKey(
  headers: Record<string, string> | undefined,
  idempotencyKey: string,
): Record<string, string> {
  const normalized: Record<string, string> = {};
  if (headers) {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() !== 'idempotency-key') {
        normalized[key] = value;
      }
    }
  }
  normalized['Idempotency-Key'] = idempotencyKey;
  return normalized;
}

function isRetryableFailure(result: OutboxDeliveryResult): boolean {
  if (result.retryable !== undefined) {
    return result.retryable;
  }
  if (
    result.status === 0 ||
    result.status === 408 ||
    result.status === 425 ||
    result.status === 429 ||
    result.status >= 500
  ) {
    return true;
  }
  return false;
}

/**
 * Computes capped exponential backoff with symmetric bounded jitter.
 * Attempt 1 uses baseDelayMs, attempt 2 uses 2 * baseDelayMs, etc., capped at maxDelayMs.
 */
export function computeBackoffDelayMs(
  retryAttempt: number,
  config: BackoffConfig = {},
): number {
  const baseDelayMs = Math.max(0, config.baseDelayMs ?? DEFAULT_BASE_DELAY_MS);
  const maxDelayMs = Math.max(0, config.maxDelayMs ?? DEFAULT_MAX_DELAY_MS);
  const jitterRatio = clampUnit(config.jitterRatio ?? DEFAULT_JITTER_RATIO);
  const randomFn = config.random ?? Math.random;

  if (baseDelayMs === 0 || maxDelayMs === 0) {
    return 0;
  }

  const exponent = Math.max(0, Math.floor(retryAttempt) - 1);
  const exponentialDelay = baseDelayMs * Math.pow(2, exponent);
  const cappedDelay = Math.min(maxDelayMs, exponentialDelay);

  if (jitterRatio === 0) {
    return Math.round(cappedDelay);
  }

  const unitRandom = clampUnit(randomFn());
  const jitterOffset = cappedDelay * jitterRatio * (2 * unitRandom - 1);
  return Math.min(maxDelayMs, Math.max(0, Math.round(cappedDelay + jitterOffset)));
}

/**
 * Persistent IndexedDB-backed priority outbox queue.
 * Drains P0_CRITICAL mutations strictly before P1_BACKGROUND (FIFO within priority),
 * preserves Idempotency-Key across retries, and applies exponential backoff with jitter.
 */
export class PriorityOutboxQueue {
  private readonly db: WebPulseDB;
  private readonly now: () => number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly maxRetries: number;
  private readonly jitterRatio: number;
  private readonly random: () => number;
  private readonly ownerTabId: string | null;
  private readonly canAdoptOwner?: (ownerTabId: string) => Promise<boolean> | boolean;
  private readonly listeners = new Set<(stats: OutboxStats) => void>();

  private flushedCount = 0;
  private deduplicatedCount = 0;
  private activeFlushMutex: Promise<void> = Promise.resolve();
  private ownerLockDesired = false;
  private lockRequestPending = false;
  private releaseOwnerLockFn: (() => void) | null = null;

  constructor(options: PriorityOutboxOptions = {}) {
    this.db = options.db ?? getWebPulseDb();
    this.now = options.now ?? (() => Date.now());
    this.baseDelayMs = Math.max(0, options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS);
    this.maxDelayMs = Math.max(0, options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS);
    this.maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
    this.jitterRatio = clampUnit(options.jitterRatio ?? DEFAULT_JITTER_RATIO);
    this.random = options.random ?? Math.random;
    this.ownerTabId = options.ownerTabId ?? null;
    this.canAdoptOwner = options.canAdoptOwner;
  }

  /**
   * Acquires an exclusive Web Lock (and in-process fallback lock) for this tab's
   * outbox ownership so background tabs do not prematurely steal queued items
   * created inside another live tab (for example during a simulated tunnel).
   */
  acquireOwnerLock(): void {
    if (!this.ownerTabId) {
      return;
    }
    this.ownerLockDesired = true;
    activeInProcessOwners.add(this.ownerTabId);
    if (this.releaseOwnerLockFn || this.lockRequestPending) {
      return;
    }

    const locks =
      typeof globalThis.navigator !== 'undefined'
        ? globalThis.navigator.locks
        : undefined;
    if (!locks) {
      return;
    }

    this.lockRequestPending = true;
    const lockName = `${OWNER_LOCK_PREFIX}${this.ownerTabId}`;
    void locks
      .request(
        lockName,
        () =>
          new Promise<void>((resolve) => {
            this.lockRequestPending = false;
            if (!this.ownerLockDesired) {
              resolve();
              return;
            }
            this.releaseOwnerLockFn = () => {
              this.releaseOwnerLockFn = null;
              resolve();
            };
          }),
      )
      .catch(() => {
        this.lockRequestPending = false;
        this.releaseOwnerLockFn = null;
      });
  }

  /**
   * Releases this tab's ownership lock after a microtask guard so React StrictMode
   * mount/cleanup/remount cycles preserve continuous ownership.
   */
  releaseOwnerLock(): void {
    if (!this.ownerTabId) {
      return;
    }
    const tabId = this.ownerTabId;
    this.ownerLockDesired = false;
    queueMicrotask(() => {
      if (this.ownerLockDesired) {
        return;
      }
      activeInProcessOwners.delete(tabId);
      const release = this.releaseOwnerLockFn;
      if (release) {
        release();
      }
    });
  }

  private async canAccessItem(item: OutboxItem): Promise<boolean> {
    const itemOwner = item.ownerTabId ?? null;
    if (!itemOwner || !this.ownerTabId || itemOwner === this.ownerTabId) {
      return true;
    }
    if (this.canAdoptOwner) {
      return Boolean(await this.canAdoptOwner(itemOwner));
    }
    if (activeInProcessOwners.has(itemOwner)) {
      return false;
    }

    const locks =
      typeof globalThis.navigator !== 'undefined'
        ? globalThis.navigator.locks
        : undefined;
    if (!locks) {
      return true;
    }

    try {
      const adopted = await locks.request(
        `${OWNER_LOCK_PREFIX}${itemOwner}`,
        { ifAvailable: true },
        (lock) => lock !== null,
      );
      return Boolean(adopted);
    } catch {
      return true;
    }
  }

  private async filterAccessibleItems(items: OutboxItem[]): Promise<OutboxItem[]> {
    if (!this.ownerTabId || items.length === 0) {
      return items;
    }
    const accessFlags = await Promise.all(
      items.map((item) => this.canAccessItem(item)),
    );
    return items.filter((_, index) => Boolean(accessFlags[index]));
  }

  async enqueue(input: OutboxEnqueueInput): Promise<OutboxItem> {
    const id = input.id ?? generateUuid();
    const idempotencyKey = input.idempotencyKey ?? generateUuid();
    const createdAt = Math.max(0, this.now());

    const item = OutboxItemSchema.parse({
      id,
      idempotencyKey,
      priority: input.priority,
      method: input.method,
      url: input.url,
      body: input.body,
      headers: normalizeHeadersWithIdempotencyKey(input.headers, idempotencyKey),
      status: 'pending',
      retryCount: 0,
      nextRetryAt: 0,
      createdAt,
      lastError: null,
      entityType: input.entityType,
      entityId: input.entityId ?? null,
      ownerTabId: input.ownerTabId ?? this.ownerTabId,
    });

    await this.db.outbox.put(item);
    await this.notifySubscribers();
    return item;
  }

  async listPending(): Promise<OutboxItem[]> {
    const items = await this.db.outbox
      .where('status')
      .equals('pending')
      .toArray();
    const accessible = await this.filterAccessibleItems(items);
    return accessible.sort(compareOutboxItems);
  }

  async listReady(nowMs?: number): Promise<OutboxItem[]> {
    const effectiveNow = nowMs ?? this.now();
    const pending = await this.listPending();
    return pending.filter((item) => item.nextRetryAt <= effectiveNow);
  }

  async listAll(): Promise<OutboxItem[]> {
    const items = await this.db.outbox.toArray();
    return items.sort(compareOutboxItems);
  }

  async remove(id: string): Promise<void> {
    await this.db.outbox.delete(id);
    await this.notifySubscribers();
  }

  /**
   * Resets cumulative telemetry counters (`flushedCount`, `deduplicatedCount`)
   * without removing any pending or failed mutations from IndexedDB.
   */
  resetCounters(): void {
    this.flushedCount = 0;
    this.deduplicatedCount = 0;
    void this.notifySubscribers();
  }

  async markFailed(id: string, error: string): Promise<void> {
    const existing = await this.db.outbox.get(id);
    if (!existing) {
      return;
    }

    const updated: OutboxItem = {
      ...existing,
      status: 'failed',
      lastError: error,
    };
    await this.db.outbox.put(updated);
    await this.notifySubscribers();
  }

  async getStats(): Promise<OutboxStats> {
    const items = await this.filterAccessibleItems(await this.db.outbox.toArray());
    let pendingP0 = 0;
    let pendingP1 = 0;
    let inFlight = 0;
    let failed = 0;

    for (const item of items) {
      if (item.status === 'pending') {
        if (item.priority === 'P0_CRITICAL') {
          pendingP0++;
        } else {
          pendingP1++;
        }
      } else if (item.status === 'in_flight') {
        inFlight++;
      } else if (item.status === 'failed') {
        failed++;
      }
    }

    return {
      total: items.length,
      pendingP0,
      pendingP1,
      inFlight,
      failed,
      flushedCount: this.flushedCount,
      deduplicatedCount: this.deduplicatedCount,
    };
  }

  subscribe(listener: (stats: OutboxStats) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  flush(
    transport: OutboxTransport,
    options: OutboxFlushOptions = {},
  ): Promise<OutboxFlushResult> {
    const run = (): Promise<OutboxFlushResult> =>
      this.executeFlush(transport, options);

    const nextFlush = this.activeFlushMutex.then(run, run);
    this.activeFlushMutex = nextFlush.then(
      () => undefined,
      () => undefined,
    );
    return nextFlush;
  }

  private async executeFlush(
    transport: OutboxTransport,
    options: OutboxFlushOptions,
  ): Promise<OutboxFlushResult> {
    if (options.paused) {
      return {
        attempted: 0,
        succeeded: 0,
        deduplicated: 0,
        requeued: 0,
        failedPermanently: 0,
        deferredByBackoff: 0,
        skippedBecauseOffline: true,
      };
    }

    const nowMs = options.nowMs ?? this.now();
    const maxItems =
      options.maxItems !== undefined
        ? Math.max(0, Math.floor(options.maxItems))
        : Number.POSITIVE_INFINITY;

    const initialPending = await this.listPending();
    const deferredByBackoff = initialPending.filter(
      (item) => item.nextRetryAt > nowMs,
    ).length;

    let attempted = 0;
    let succeeded = 0;
    let deduplicated = 0;
    let requeued = 0;
    let failedPermanently = 0;
    const processedIds = new Set<string>();

    while (attempted < maxItems) {
      const ready = await this.listReady(nowMs);
      const nextItem = ready.find((item) => !processedIds.has(item.id));
      if (!nextItem) {
        break;
      }

      processedIds.add(nextItem.id);
      attempted++;

      const inFlightItem: OutboxItem = {
        ...nextItem,
        headers: normalizeHeadersWithIdempotencyKey(
          nextItem.headers,
          nextItem.idempotencyKey,
        ),
        status: 'in_flight',
      };
      await this.db.outbox.put(inFlightItem);
      await this.notifySubscribers();

      let deliveryResult: OutboxDeliveryResult;
      try {
        deliveryResult = await transport(inFlightItem);
      } catch (err) {
        deliveryResult = {
          ok: false,
          status: 0,
          retryable: true,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      if (deliveryResult.ok) {
        await this.db.outbox.delete(nextItem.id);
        succeeded++;
        this.flushedCount++;
        if (deliveryResult.deduplicated) {
          deduplicated++;
          this.deduplicatedCount++;
        }
        await this.notifySubscribers();
        continue;
      }

      const errorMessage =
        deliveryResult.error ?? `Request failed with status ${deliveryResult.status}`;
      const nextRetryCount = nextItem.retryCount + 1;
      const canRetry =
        isRetryableFailure(deliveryResult) && nextRetryCount <= this.maxRetries;

      const stillPresent = await this.db.outbox.get(nextItem.id);
      if (!stillPresent) {
        await this.notifySubscribers();
        continue;
      }

      if (canRetry) {
        const delayMs = computeBackoffDelayMs(nextRetryCount, {
          baseDelayMs: this.baseDelayMs,
          maxDelayMs: this.maxDelayMs,
          jitterRatio: this.jitterRatio,
          random: this.random,
        });
        const requeuedItem: OutboxItem = {
          ...nextItem,
          idempotencyKey: nextItem.idempotencyKey,
          headers: normalizeHeadersWithIdempotencyKey(
            nextItem.headers,
            nextItem.idempotencyKey,
          ),
          status: 'pending',
          retryCount: nextRetryCount,
          nextRetryAt: nowMs + delayMs,
          lastError: errorMessage,
        };
        await this.db.outbox.put(requeuedItem);
        requeued++;
      } else {
        const failedItem: OutboxItem = {
          ...nextItem,
          idempotencyKey: nextItem.idempotencyKey,
          headers: normalizeHeadersWithIdempotencyKey(
            nextItem.headers,
            nextItem.idempotencyKey,
          ),
          status: 'failed',
          retryCount: nextRetryCount,
          lastError: errorMessage,
        };
        await this.db.outbox.put(failedItem);
        failedPermanently++;
      }

      await this.notifySubscribers();
    }

    return {
      attempted,
      succeeded,
      deduplicated,
      requeued,
      failedPermanently,
      deferredByBackoff,
      skippedBecauseOffline: false,
    };
  }

  private async notifySubscribers(): Promise<void> {
    if (this.listeners.size === 0) {
      return;
    }
    const stats = await this.getStats();
    for (const listener of this.listeners) {
      listener(stats);
    }
  }
}

const outboxQueueByDb = new WeakMap<WebPulseDB, PriorityOutboxQueue>();

/**
 * Returns the shared PriorityOutboxQueue singleton bound to the provided (or default) WebPulseDB.
 */
export function getOutboxQueue(db?: WebPulseDB): PriorityOutboxQueue {
  const targetDb = db ?? getWebPulseDb();
  const existing = outboxQueueByDb.get(targetDb);
  if (existing) {
    return existing;
  }
  const queue = new PriorityOutboxQueue({ db: targetDb });
  outboxQueueByDb.set(targetDb, queue);
  return queue;
}
