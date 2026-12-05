import {
  BatchSyncNoteOp,
  BatchSyncNotesRequest,
  BatchSyncNotesResponse,
  UpsertNoteInput,
  type MediaTier,
  type NetworkState,
  type OutboxItem,
  type RequestPriority,
} from '@webpulse/shared';
import type {
  AdaptiveFetchOptions,
  AdaptiveFetchOutcome,
  LocalNoteRecord,
  OutboxDeliveryResult,
  OutboxFlushResult,
  OutboxStats,
  SyncScheduleMode,
  SyncStatus,
  WorkspaceSnapshotRecord,
} from './contracts';
import type { OutboxQueueLike } from './adaptiveFetch';

const DEFAULT_HEALTHY_INTERVAL_MS = 3000;
const DEFAULT_DEGRADED_INTERVAL_MS = 15000;
const DEFAULT_REACTIVE_INTERVAL_MS = 3000;
const MAX_BATCH_NOTE_OPS = 100;

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface SyncIntervalConfig {
  healthyIntervalMs?: number;
  degradedIntervalMs?: number;
  reactiveIntervalMs?: number;
}

export interface SyncFetchClientLike {
  request<T = unknown>(
    url: string,
    options?: AdaptiveFetchOptions,
  ): Promise<AdaptiveFetchOutcome<T>>;
}

export interface WorkspaceDbLike {
  workspaceSnapshots?: {
    put(record: WorkspaceSnapshotRecord): Promise<unknown>;
  };
  notes?: {
    get(key: string): Promise<LocalNoteRecord | undefined>;
    put(record: LocalNoteRecord): Promise<unknown>;
  };
}

export type WorkspaceSnapshotSaver = (
  snapshot: WorkspaceSnapshotRecord,
) => Promise<unknown> | unknown;

export interface SnapshotContext {
  key?: string;
  activeModuleId?: string | null;
  searchQuery?: string;
  mediaTier?: MediaTier;
}

export interface AdaptiveSyncManagerOptions {
  outbox: OutboxQueueLike;
  fetchClient: SyncFetchClientLike;
  db?: WorkspaceDbLike;
  saveWorkspaceSnapshot?: WorkspaceSnapshotSaver;
  getSnapshotContext?: () => SnapshotContext;
  onWorkspaceSnapshot?: (snapshot: WorkspaceSnapshotRecord) => void | Promise<void>;
  initialNetworkState?: NetworkState;
  initialStandardReactiveMode?: boolean;
  healthyIntervalMs?: number;
  degradedIntervalMs?: number;
  reactiveIntervalMs?: number;
  now?: () => number;
  onSyncComplete?: (result: OutboxFlushResult, reason: string) => void;
}

/**
 * Resolves the schedule mode label for a given network state and comparison mode.
 */
export function getScheduleModeForState(
  state: NetworkState,
  standardReactiveMode: boolean,
): SyncScheduleMode {
  if (standardReactiveMode) {
    return 'REACTIVE_FIXED';
  }
  switch (state) {
    case 'HEALTHY':
      return 'FAST_3S';
    case 'PREDICTED_DEGRADATION':
      return 'BATCHED_15S';
    case 'OFFLINE_FIRST':
      return 'PAUSED';
  }
}

/**
 * Resolves the sync heartbeat interval in milliseconds, or `null` when paused.
 */
export function getIntervalForState(
  state: NetworkState,
  standardReactiveMode: boolean,
  config: SyncIntervalConfig = {},
): number | null {
  if (standardReactiveMode) {
    return config.reactiveIntervalMs ?? DEFAULT_REACTIVE_INTERVAL_MS;
  }
  switch (state) {
    case 'HEALTHY':
      return config.healthyIntervalMs ?? DEFAULT_HEALTHY_INTERVAL_MS;
    case 'PREDICTED_DEGRADATION':
      return config.degradedIntervalMs ?? DEFAULT_DEGRADED_INTERVAL_MS;
    case 'OFFLINE_FIRST':
      return null;
  }
}

function emptyOutboxStats(): OutboxStats {
  return {
    total: 0,
    pendingP0: 0,
    pendingP1: 0,
    inFlight: 0,
    failed: 0,
    flushedCount: 0,
    deduplicatedCount: 0,
  };
}

function defaultMediaTierForState(
  state: NetworkState,
  standardReactiveMode: boolean,
): MediaTier {
  if (standardReactiveMode) {
    return 'HD_1080P';
  }
  switch (state) {
    case 'HEALTHY':
      return 'HD_1080P';
    case 'PREDICTED_DEGRADATION':
      return 'SD_360P';
    case 'OFFLINE_FIRST':
      return 'AUDIO_TRANSCRIPT_ONLY';
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRetryableOutcome(outcome: AdaptiveFetchOutcome<unknown>): boolean {
  if (outcome.aborted) {
    return true;
  }
  if (
    outcome.status === 0 ||
    outcome.status === 408 ||
    outcome.status === 425 ||
    outcome.status === 429 ||
    outcome.status >= 500
  ) {
    return true;
  }
  return false;
}

function extractNoteIdFromUrl(url: string): string | null {
  const cleanUrl = url.split('?')[0] ?? url;
  const parts = cleanUrl.split('/').filter((segment) => segment.length > 0);
  const last = parts[parts.length - 1];
  if (last && UUID_REGEX.test(last)) {
    return last;
  }
  return null;
}

function toBatchNoteOp(item: OutboxItem): BatchSyncNoteOp | null {
  if (item.entityType !== 'note') {
    return null;
  }
  if (item.url === '/api/notes/batch' || item.url.endsWith('/api/notes/batch')) {
    return null;
  }

  if (item.method === 'DELETE') {
    const candidateId =
      item.entityId ??
      (isPlainRecord(item.body) && typeof item.body.noteId === 'string'
        ? item.body.noteId
        : null) ??
      (isPlainRecord(item.body) && typeof item.body.id === 'string'
        ? item.body.id
        : null) ??
      extractNoteIdFromUrl(item.url);
    if (!candidateId) {
      return null;
    }
    const parsed = BatchSyncNoteOp.safeParse({
      idempotencyKey: item.idempotencyKey,
      op: 'delete',
      noteId: candidateId,
    });
    return parsed.success ? parsed.data : null;
  }

  if (!isPlainRecord(item.body)) {
    return null;
  }

  const rawNote: Record<string, unknown> = isPlainRecord(item.body.note)
    ? { ...item.body.note }
    : { ...item.body };

  if (typeof rawNote.id !== 'string' && item.entityId) {
    rawNote.id = item.entityId;
  }

  const noteParsed = UpsertNoteInput.safeParse(rawNote);
  if (!noteParsed.success) {
    return null;
  }

  const opParsed = BatchSyncNoteOp.safeParse({
    idempotencyKey: item.idempotencyKey,
    op: 'upsert',
    note: noteParsed.data,
    noteId: noteParsed.data.id,
  });
  return opParsed.success ? opParsed.data : null;
}

function shouldSupersedeNoteOp(
  existing: { item: OutboxItem; op: BatchSyncNoteOp },
  incoming: { item: OutboxItem; op: BatchSyncNoteOp },
): boolean {
  if (incoming.item.createdAt !== existing.item.createdAt) {
    return incoming.item.createdAt > existing.item.createdAt;
  }
  if (incoming.op.op === 'upsert' && existing.op.op === 'upsert') {
    const inVersion = incoming.op.note?.version ?? 0;
    const exVersion = existing.op.note?.version ?? 0;
    if (inVersion !== exVersion) {
      return inVersion > exVersion;
    }
    const inUpdatedAt = incoming.op.note?.clientUpdatedAt ?? '';
    const exUpdatedAt = existing.op.note?.clientUpdatedAt ?? '';
    if (inUpdatedAt !== exUpdatedAt) {
      return inUpdatedAt > exUpdatedAt;
    }
  }
  if (incoming.op.op === 'delete' && existing.op.op === 'upsert') {
    return true;
  }
  return false;
}

function sortByPriorityAndCreatedAt(items: readonly OutboxItem[]): OutboxItem[] {
  return [...items].sort((a, b) => {
    const rankA = a.priority === 'P0_CRITICAL' ? 0 : 1;
    const rankB = b.priority === 'P0_CRITICAL' ? 0 : 1;
    if (rankA !== rankB) {
      return rankA - rankB;
    }
    return a.createdAt - b.createdAt;
  });
}

function extractSingleItemDeduplicated(
  item: OutboxItem,
  outcome: AdaptiveFetchOutcome<unknown>,
): boolean {
  const headerStatus =
    typeof outcome.response?.headers?.get === 'function'
      ? outcome.response.headers.get('x-idempotency-status')
      : null;
  if (headerStatus && headerStatus.toLowerCase() === 'deduplicated') {
    return true;
  }

  if (!isPlainRecord(outcome.data)) {
    return false;
  }
  if (outcome.data.deduplicated === true) {
    return true;
  }
  const deduplicatedIds = outcome.data.deduplicatedIds;
  if (Array.isArray(deduplicatedIds)) {
    return deduplicatedIds.some(
      (id) =>
        typeof id === 'string' &&
        (id === item.idempotencyKey ||
          id === item.id ||
          (item.entityId !== null && id === item.entityId)),
    );
  }
  return false;
}

interface PreparedBatchGroup {
  priority: RequestPriority;
  operations: BatchSyncNoteOp[];
  itemsById: Map<string, { item: OutboxItem; op: BatchSyncNoteOp }>;
  resultPromise: Promise<Map<string, OutboxDeliveryResult>> | null;
}

/**
 * Dynamic network-adaptive synchronization scheduler and recovery flush manager.
 *
 * Schedule policy:
 * - Reactive mode: fixed `3s` polling
 * - Predictive HEALTHY: `3s` (`FAST_3S`)
 * - Predictive PREDICTED_DEGRADATION: `15s` batched (`BATCHED_15S`)
 * - Predictive OFFLINE_FIRST: `PAUSED` + workspace snapshot, followed by immediate
 *   coalesced recovery flush upon returning to `PREDICTED_DEGRADATION` or `HEALTHY`.
 */
export class AdaptiveSyncManager {
  private readonly outbox: OutboxQueueLike;
  private readonly fetchClient: SyncFetchClientLike;
  private readonly db?: WorkspaceDbLike;
  private readonly saveWorkspaceSnapshotFn?: WorkspaceSnapshotSaver;
  private readonly getSnapshotContext?: () => SnapshotContext;
  private readonly onWorkspaceSnapshot?: (
    snapshot: WorkspaceSnapshotRecord,
  ) => void | Promise<void>;
  private readonly intervalConfig: SyncIntervalConfig;
  private readonly now: () => number;
  private readonly onSyncComplete?: (
    result: OutboxFlushResult,
    reason: string,
  ) => void;

  private networkState: NetworkState;
  private standardReactiveMode: boolean;
  private running = false;
  private isSyncing = false;
  private timerId: ReturnType<typeof setTimeout> | null = null;
  private lastSyncAt: number | null = null;
  private nextSyncAt: number | null = null;
  private lastError: string | null = null;
  private recoveryFlushesCompleted = 0;
  private cachedOutboxStats: OutboxStats = emptyOutboxStats();

  private activeSyncPromise: Promise<OutboxFlushResult> | null = null;
  private outboxUnsubscribe: (() => void) | null = null;
  private readonly listeners = new Set<(status: SyncStatus) => void>();

  constructor(options: AdaptiveSyncManagerOptions) {
    this.outbox = options.outbox;
    this.fetchClient = options.fetchClient;
    this.db = options.db;
    this.saveWorkspaceSnapshotFn = options.saveWorkspaceSnapshot;
    this.getSnapshotContext = options.getSnapshotContext;
    this.onWorkspaceSnapshot = options.onWorkspaceSnapshot;
    this.intervalConfig = {
      healthyIntervalMs: options.healthyIntervalMs,
      degradedIntervalMs: options.degradedIntervalMs,
      reactiveIntervalMs: options.reactiveIntervalMs,
    };
    this.now = options.now ?? (() => Date.now());
    this.onSyncComplete = options.onSyncComplete;
    this.networkState = options.initialNetworkState ?? 'HEALTHY';
    this.standardReactiveMode = options.initialStandardReactiveMode ?? false;
  }

  getIntervalForState(
    state: NetworkState = this.networkState,
    standardReactiveMode: boolean = this.standardReactiveMode,
  ): number | null {
    return getIntervalForState(state, standardReactiveMode, this.intervalConfig);
  }

  start(syncImmediately = false): void {
    if (this.running) {
      return;
    }
    this.running = true;

    if (!this.outboxUnsubscribe && typeof this.outbox.subscribe === 'function') {
      this.outboxUnsubscribe = this.outbox.subscribe((stats) => {
        this.cachedOutboxStats = { ...stats };
        this.emitStatus();
      });
    }

    void this.refreshOutboxStats();

    if (syncImmediately && !this.isPaused()) {
      void this.syncNow('start').finally(() => {
        if (this.running) {
          this.scheduleNextTick();
        }
      });
    } else {
      this.scheduleNextTick();
    }

    this.emitStatus();
  }

  stop(): void {
    this.running = false;
    this.clearTimer();
    this.nextSyncAt = null;
    if (this.outboxUnsubscribe) {
      this.outboxUnsubscribe();
      this.outboxUnsubscribe = null;
    }
    this.emitStatus();
  }

  async setNetworkState(state: NetworkState): Promise<void> {
    const prevState = this.networkState;
    if (prevState === state) {
      return;
    }

    this.networkState = state;

    if (!this.standardReactiveMode && state === 'OFFLINE_FIRST') {
      this.clearTimer();
      this.nextSyncAt = null;
      this.emitStatus();
      await this.persistWorkspaceSnapshot();
      return;
    }

    if (this.running) {
      this.scheduleNextTick();
    }
    this.emitStatus();

    const recoveredFromOffline =
      !this.standardReactiveMode &&
      prevState === 'OFFLINE_FIRST' &&
      (state === 'PREDICTED_DEGRADATION' || state === 'HEALTHY');

    if (recoveredFromOffline) {
      await this.syncNow('recovery');
      if (this.running) {
        this.scheduleNextTick();
      }
    }
  }

  async setStandardReactiveMode(enabled: boolean): Promise<void> {
    if (this.standardReactiveMode === enabled) {
      return;
    }

    this.standardReactiveMode = enabled;

    if (!enabled && this.networkState === 'OFFLINE_FIRST') {
      this.clearTimer();
      this.nextSyncAt = null;
      this.emitStatus();
      await this.persistWorkspaceSnapshot();
      return;
    }

    if (this.running) {
      this.scheduleNextTick();
    }
    this.emitStatus();
  }

  async syncNow(reason = 'manual'): Promise<OutboxFlushResult> {
    if (this.isPaused()) {
      const pausedResult = await this.outbox.flush(
        async () => ({
          ok: false,
          status: 503,
          retryable: true,
          error: 'Sync paused in OFFLINE_FIRST mode',
        }),
        { nowMs: this.now(), paused: true },
      );
      await this.refreshOutboxStats();
      return pausedResult;
    }

    if (this.activeSyncPromise) {
      if (reason === 'recovery') {
        await this.activeSyncPromise.catch(() => undefined);
        if (this.isPaused()) {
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
      } else {
        return this.activeSyncPromise;
      }
    }

    const syncPromise = this.executeSync(reason);
    this.activeSyncPromise = syncPromise;
    try {
      return await syncPromise;
    } finally {
      if (this.activeSyncPromise === syncPromise) {
        this.activeSyncPromise = null;
      }
    }
  }

  getStatus(): SyncStatus {
    const intervalMs = this.getIntervalForState();
    return {
      networkState: this.networkState,
      standardReactiveMode: this.standardReactiveMode,
      scheduleMode: getScheduleModeForState(
        this.networkState,
        this.standardReactiveMode,
      ),
      intervalMs,
      paused: intervalMs === null,
      isSyncing: this.isSyncing,
      lastSyncAt: this.lastSyncAt,
      nextSyncAt: this.nextSyncAt,
      lastError: this.lastError,
      recoveryFlushesCompleted: this.recoveryFlushesCompleted,
      outboxStats: { ...this.cachedOutboxStats },
    };
  }

  /**
   * Resets cumulative sync telemetry counters while preserving pending outbox items.
   */
  resetCounters(): void {
    this.recoveryFlushesCompleted = 0;
    this.lastError = null;
    this.cachedOutboxStats = {
      ...this.cachedOutboxStats,
      flushedCount: 0,
      deduplicatedCount: 0,
    };
    this.emitStatus();
    void this.refreshOutboxStats();
  }

  subscribe(listener: (status: SyncStatus) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private isPaused(): boolean {
    return this.getIntervalForState() === null;
  }

  private clearTimer(): void {
    if (this.timerId !== null) {
      clearTimeout(this.timerId);
      this.timerId = null;
    }
  }

  private scheduleNextTick(): void {
    this.clearTimer();
    if (!this.running) {
      this.nextSyncAt = null;
      return;
    }

    const intervalMs = this.getIntervalForState();
    if (intervalMs === null) {
      this.nextSyncAt = null;
      return;
    }

    this.nextSyncAt = this.now() + intervalMs;
    this.timerId = setTimeout(() => {
      void this.handleScheduledTick();
    }, intervalMs);
  }

  private async handleScheduledTick(): Promise<void> {
    if (!this.running || this.isPaused()) {
      return;
    }
    await this.syncNow('scheduled');
    if (this.running) {
      this.scheduleNextTick();
    }
  }

  private async refreshOutboxStats(): Promise<void> {
    try {
      this.cachedOutboxStats = await this.outbox.getStats();
      this.emitStatus();
    } catch {
      // Keep previous cached stats if storage read transiently fails.
    }
  }

  private async persistWorkspaceSnapshot(): Promise<void> {
    try {
      const stats = await this.outbox.getStats();
      this.cachedOutboxStats = stats;
      const ctx = this.getSnapshotContext?.();
      const snapshot: WorkspaceSnapshotRecord = {
        key: ctx?.key ?? 'current',
        activeModuleId: ctx?.activeModuleId ?? null,
        networkState: this.networkState,
        mediaTier:
          ctx?.mediaTier ??
          defaultMediaTierForState(this.networkState, this.standardReactiveMode),
        searchQuery: ctx?.searchQuery ?? '',
        pendingOutboxCount: stats.pendingP0 + stats.pendingP1 + stats.failed,
        capturedAt: this.now(),
      };

      if (this.saveWorkspaceSnapshotFn) {
        await this.saveWorkspaceSnapshotFn(snapshot);
      } else if (this.db?.workspaceSnapshots) {
        await this.db.workspaceSnapshots.put(snapshot);
      }

      if (this.onWorkspaceSnapshot) {
        await this.onWorkspaceSnapshot(snapshot);
      }
      this.emitStatus();
    } catch (err) {
      this.lastError =
        err instanceof Error ? err.message : 'Failed to persist workspace snapshot';
      this.emitStatus();
    }
  }

  private async executeSync(reason: string): Promise<OutboxFlushResult> {
    this.isSyncing = true;
    this.emitStatus();

    const nowMs = this.now();
    try {
      const readyItems = sortByPriorityAndCreatedAt(
        await this.outbox.listReady(nowMs),
      );
      const batchGroups = this.prepareBatchNoteGroups(readyItems);

      const transport = async (
        item: OutboxItem,
      ): Promise<OutboxDeliveryResult> => {
        for (const group of batchGroups) {
          if (group.itemsById.has(item.id)) {
            if (!group.resultPromise) {
              group.resultPromise = this.dispatchBatchNotesGroup(group);
            }
            const resultsByItemId = await group.resultPromise;
            const resolved = resultsByItemId.get(item.id);
            if (resolved) {
              if (resolved.ok) {
                await this.markLocalNoteSynced(item);
              }
              return resolved;
            }
          }
        }

        const outcome = await this.fetchClient.request<unknown>(item.url, {
          method: item.method,
          headers: item.headers,
          body: item.body,
          priority: item.priority,
          entityType: item.entityType,
          entityId: item.entityId,
          idempotencyKey: item.idempotencyKey,
          skipQueueOnDegraded: true,
        });

        if (outcome.ok) {
          await this.markLocalNoteSynced(item);
          return {
            ok: true,
            status: outcome.status,
            deduplicated: extractSingleItemDeduplicated(item, outcome),
          };
        }

        return {
          ok: false,
          status: outcome.status,
          retryable: isRetryableOutcome(outcome),
          error: outcome.error ?? `HTTP ${outcome.status}`,
        };
      };

      const result = await this.outbox.flush(transport, {
        nowMs,
        paused: false,
      });

      this.lastSyncAt = this.now();
      this.lastError =
        result.failedPermanently > 0 || result.requeued > 0
          ? `${result.requeued} requeued, ${result.failedPermanently} failed permanently`
          : null;

      if (reason === 'recovery' && !result.skippedBecauseOffline) {
        this.recoveryFlushesCompleted += 1;
      }

      this.cachedOutboxStats = await this.outbox.getStats();
      this.onSyncComplete?.(result, reason);
      return result;
    } catch (err) {
      this.lastError =
        err instanceof Error ? err.message : 'Outbox synchronization error';
      this.cachedOutboxStats = await this.outbox.getStats().catch(() => this.cachedOutboxStats);
      return {
        attempted: 0,
        succeeded: 0,
        deduplicated: 0,
        requeued: 0,
        failedPermanently: 0,
        deferredByBackoff: 0,
        skippedBecauseOffline: false,
      };
    } finally {
      this.isSyncing = false;
      this.emitStatus();
    }
  }

  private prepareBatchNoteGroups(
    readyItems: readonly OutboxItem[],
  ): PreparedBatchGroup[] {
    if (this.standardReactiveMode) {
      return [];
    }

    const groups: PreparedBatchGroup[] = [];
    const priorities: RequestPriority[] = ['P0_CRITICAL', 'P1_BACKGROUND'];

    for (const priority of priorities) {
      const candidates: Array<{ item: OutboxItem; op: BatchSyncNoteOp }> = [];
      for (const item of readyItems) {
        if (item.priority !== priority) {
          continue;
        }
        const op = toBatchNoteOp(item);
        if (op) {
          candidates.push({ item, op });
        }
      }

      // Only batch when 2+ valid note ops are ready in this priority tier.
      if (candidates.length < 2) {
        continue;
      }

      for (let offset = 0; offset < candidates.length; offset += MAX_BATCH_NOTE_OPS) {
        const chunk = candidates.slice(offset, offset + MAX_BATCH_NOTE_OPS);
        if (chunk.length < 2) {
          continue;
        }

        // Coalesce multiple edits/deletes targeting the same noteId to the latest op.
        const latestByNoteId = new Map<
          string,
          { item: OutboxItem; op: BatchSyncNoteOp }
        >();
        const itemsById = new Map<
          string,
          { item: OutboxItem; op: BatchSyncNoteOp }
        >();

        for (const entry of chunk) {
          itemsById.set(entry.item.id, entry);
          const existing = latestByNoteId.get(entry.op.noteId);
          if (!existing || shouldSupersedeNoteOp(existing, entry)) {
            latestByNoteId.set(entry.op.noteId, entry);
          }
        }

        const coalescedOps = Array.from(latestByNoteId.values()).map(
          (entry) => entry.op,
        );
        const validated = BatchSyncNotesRequest.safeParse({
          operations: coalescedOps,
        });
        if (!validated.success) {
          continue;
        }

        groups.push({
          priority,
          operations: validated.data.operations,
          itemsById,
          resultPromise: null,
        });
      }
    }

    return groups;
  }

  private async dispatchBatchNotesGroup(
    group: PreparedBatchGroup,
  ): Promise<Map<string, OutboxDeliveryResult>> {
    const results = new Map<string, OutboxDeliveryResult>();
    const requestPayload = BatchSyncNotesRequest.parse({
      operations: group.operations,
    });

    const outcome = await this.fetchClient.request<unknown>('/api/notes/batch', {
      method: 'POST',
      body: requestPayload,
      priority: group.priority,
      entityType: 'note',
      skipQueueOnDegraded: true,
    });

    if (!outcome.ok) {
      const failureResult: OutboxDeliveryResult = {
        ok: false,
        status: outcome.status,
        retryable: isRetryableOutcome(outcome),
        error: outcome.error ?? `HTTP ${outcome.status}`,
      };
      for (const itemId of group.itemsById.keys()) {
        results.set(itemId, failureResult);
      }
      return results;
    }

    const parsedResponse = BatchSyncNotesResponse.safeParse(outcome.data);
    const deduplicatedSet = new Set<string>(
      parsedResponse.success ? parsedResponse.data.deduplicatedIds : [],
    );

    if (!parsedResponse.success && isPlainRecord(outcome.data)) {
      const rawDedup = outcome.data.deduplicatedIds;
      if (Array.isArray(rawDedup)) {
        for (const id of rawDedup) {
          if (typeof id === 'string') {
            deduplicatedSet.add(id);
          }
        }
      }
    }

    for (const [itemId, entry] of group.itemsById.entries()) {
      const isDeduplicated =
        deduplicatedSet.has(entry.op.idempotencyKey) ||
        deduplicatedSet.has(entry.op.noteId) ||
        deduplicatedSet.has(entry.item.id);
      results.set(itemId, {
        ok: true,
        status: outcome.status,
        deduplicated: isDeduplicated,
      });
    }

    return results;
  }

  private async markLocalNoteSynced(item: OutboxItem): Promise<void> {
    if (item.entityType !== 'note' || !item.entityId || !this.db?.notes) {
      return;
    }
    try {
      const existing = await this.db.notes.get(item.entityId);
      if (!existing) {
        return;
      }
      if (
        existing.idempotencyKey === null ||
        existing.idempotencyKey === item.idempotencyKey
      ) {
        await this.db.notes.put({
          ...existing,
          syncStatus: 'synced',
          pendingOp: null,
        });
      }
    } catch {
      // Non-fatal: outbox removal already succeeded.
    }
  }

  private emitStatus(): void {
    if (this.listeners.size === 0) {
      return;
    }
    const status = this.getStatus();
    for (const listener of this.listeners) {
      listener(status);
    }
  }
}

/**
 * Factory creating a configured `AdaptiveSyncManager`.
 */
export function createAdaptiveSyncManager(
  options: AdaptiveSyncManagerOptions,
): AdaptiveSyncManager {
  return new AdaptiveSyncManager(options);
}
