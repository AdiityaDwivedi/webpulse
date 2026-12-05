import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  BenchmarkMetricsSchema,
  type BenchmarkMetrics,
  type ExecutionMode,
  type MediaTier,
  type ModuleFull,
  type ModuleLite,
  type NetworkState,
  type PredictionSnapshot,
  type SearchComputeRequest,
  type SearchComputeResponse,
  type TelemetryEvent,
} from '@webpulse/shared';
import {
  AdaptiveFetchClient,
  createAdaptiveFetchClient,
} from './adaptiveFetch';
import {
  ChaosSimulator,
  type ChaosProfile,
  type SimulatedNetworkCondition,
} from './chaosSimulator';
import {
  ComputeRouter,
  createComputeRouter,
  type WorkerLike,
} from './computeRouter';
import type {
  AdaptiveFetchOptions,
  AdaptiveFetchOutcome,
  CachedModuleRecord,
  ComputeRouterState,
  NetworkTelemetryStats,
  OutboxFlushResult,
  OutboxStats,
  PrefetchStatus,
  ResolvedMediaPlan,
  SwCacheStrategy,
  SyncStatus,
} from './contracts';
import {
  getWebPulseDb,
  markNoteDeletedOptimistic,
  saveLocalNoteOptimistic,
  saveWorkspaceSnapshot,
  type SaveLocalNoteInput,
  type WebPulseDB,
} from './db';
import {
  createPredictivePrefetcher,
  createServiceWorkerBridge,
  PredictivePrefetcher,
  resolveMediaPlan,
  resolveMediaTier,
  selectSwCacheStrategy,
  ServiceWorkerBridge,
  type SwMessageTarget,
} from './mediaAndPrefetch';
import { PriorityOutboxQueue } from './outboxQueue';
import { NetworkPredictor } from './predictor';
import {
  AdaptiveSyncManager,
  createAdaptiveSyncManager,
} from './syncManager';

export interface WebPulseRuntimeOptions {
  db?: WebPulseDB;
  baseFetch?: typeof fetch;
  simulator?: ChaosSimulator;
  now?: () => number;
  initialProfile?: ChaosProfile;
  initialStandardReactiveMode?: boolean;
  probeIntervalMs?: number;
  healthyTimeoutMs?: number;
  degradedTimeoutMs?: number;
  reactiveTimeoutMs?: number;
  healthySyncIntervalMs?: number;
  degradedSyncIntervalMs?: number;
  reactiveSyncIntervalMs?: number;
  workerFactory?: () => WorkerLike | Worker;
  swTarget?: SwMessageTarget | null;
  activeSequenceOrder?: number;
  activeModuleId?: string | null;
  searchQuery?: string;
  sessionId?: string;
  ownerTabId?: string;
}

export interface NetworkRuntimeStateSnapshot {
  prediction: PredictionSnapshot;
  chaosProfile: ChaosProfile;
  tunnelPhase: SimulatedNetworkCondition['phase'];
  journeyElapsedSec: number;
  journeyPaused: boolean;
  standardReactiveMode: boolean;
  executionMode: ExecutionMode;
  mediaTier: MediaTier;
  swStrategy: SwCacheStrategy;
  syncStatus: SyncStatus;
  fetchStats: NetworkTelemetryStats;
  outboxStats: OutboxStats;
  computeState: ComputeRouterState;
  prefetchStatus: PrefetchStatus;
  activeModuleId: string | null;
  activeSequenceOrder: number;
  searchQuery: string;
  countdownMessage: string | null;
  benchmarkMetrics: BenchmarkMetrics;
}

export interface WebPulseRuntime {
  readonly db: WebPulseDB;
  readonly simulator: ChaosSimulator;
  readonly predictor: NetworkPredictor;
  readonly outbox: PriorityOutboxQueue;
  readonly fetchClient: AdaptiveFetchClient;
  readonly syncManager: AdaptiveSyncManager;
  readonly computeRouter: ComputeRouter;
  readonly prefetcher: PredictivePrefetcher;
  readonly swBridge: ServiceWorkerBridge;
  start(): void;
  stop(): void;
  dispose(): void;
  getStateSnapshot(): NetworkRuntimeStateSnapshot;
  subscribe(listener: (snapshot: NetworkRuntimeStateSnapshot) => void): () => void;
  setChaosProfile(profile: ChaosProfile): void;
  startTunnelJourney(): void;
  togglePlayPauseJourney(): void;
  setStandardReactiveMode(enabled: boolean): void;
  setExecutionMode(mode: ExecutionMode): void;
  setActiveModule(moduleId: string | null, sequenceOrder?: number): void;
  setSearchQuery(query: string): void;
  probeNow(): Promise<PredictionSnapshot>;
  request<T = unknown>(
    url: string,
    options?: AdaptiveFetchOptions,
  ): Promise<AdaptiveFetchOutcome<T>>;
  searchModules(
    request: Partial<SearchComputeRequest>,
  ): Promise<SearchComputeResponse>;
  resolveMediaForModule(
    mod: ModuleFull | ModuleLite | CachedModuleRecord,
  ): ResolvedMediaPlan;
  triggerSyncNow(): Promise<OutboxFlushResult>;
  triggerPrefetch(sequenceOrder?: number): Promise<PrefetchStatus>;
  saveNoteOptimistic(
    input: SaveLocalNoteInput,
  ): Promise<AdaptiveFetchOutcome<unknown>>;
  deleteNoteOptimistic(noteId: string): Promise<AdaptiveFetchOutcome<unknown>>;
  recordTelemetry(
    eventType: string,
    payload?: Record<string, unknown>,
  ): Promise<AdaptiveFetchOutcome<unknown>>;
  warmupSearchWorker(forceRefresh?: boolean): Promise<void>;
  setBenchmarkPaused(paused: boolean): void;
  resetMetrics(): void;
}

function generateClientUuid(): string {
  if (
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.randomUUID === 'function'
  ) {
    return globalThis.crypto.randomUUID();
  }
  return '00000000-0000-4000-8000-000000000000';
}

function buildCountdownMessage(
  snapshot: PredictionSnapshot,
  standardReactiveMode: boolean,
): string | null {
  if (standardReactiveMode) {
    return null;
  }
  if (
    snapshot.state === 'PREDICTED_DEGRADATION' &&
    snapshot.predictedDegradeInSec !== null
  ) {
    const roundedSec = Math.max(1, Math.round(snapshot.predictedDegradeInSec));
    return `Connectivity degradation likely within ${roundedSec}s`;
  }
  if (snapshot.state === 'OFFLINE_FIRST') {
    return 'Offline-first mode active — writes queued safely in IndexedDB';
  }
  return null;
}

function computeBenchmarkMetrics(
  standardReactiveMode: boolean,
  fetchStats: NetworkTelemetryStats,
  outboxStats: OutboxStats,
  computeState: ComputeRouterState,
  elapsedSec: number,
): BenchmarkMetrics {
  const total = fetchStats.totalRequestsCount;
  const failed = fetchStats.failedRequestsCount;
  const failedPct =
    total > 0 ? Math.min(100, Number(((failed / total) * 100).toFixed(2))) : 0;

  return BenchmarkMetricsSchema.parse({
    mode: standardReactiveMode ? 'REACTIVE' : 'PREDICTIVE',
    uiFreezeTimeMs: Number(fetchStats.uiFreezeTimeMs.toFixed(2)),
    failedRequestsCount: failed,
    totalRequestsCount: total,
    failedRequestsPct: failedPct,
    bytesTransferredKb: Number((fetchStats.wireBytesTotal / 1024).toFixed(2)),
    searchLatencyMs: Number((computeState.lastLatencyMs ?? 0).toFixed(2)),
    dataLostCount: fetchStats.dataLostCount,
    deduplicatedWritesCount: outboxStats.deduplicatedCount,
    timelineSec: Number(Math.max(0, elapsedSec).toFixed(2)),
  });
}

/**
 * Instantiates and wires the 7 proactive client adaptations together with the
 * predictive network engine and deterministic chaos simulator.
 */
export function createWebPulseRuntime(
  options: WebPulseRuntimeOptions = {},
): WebPulseRuntime {
  const db = options.db ?? getWebPulseDb();
  const sessionId = options.sessionId ?? generateClientUuid();
  const ownerTabId = options.ownerTabId ?? sessionId;

  const simulator =
    options.simulator ??
    new ChaosSimulator({
      initialProfile: options.initialProfile ?? 'REAL',
      now: options.now,
      baseFetch: options.baseFetch,
    });

  let standardReactiveMode = options.initialStandardReactiveMode ?? false;
  let activeModuleId: string | null = options.activeModuleId ?? null;
  let activeSequenceOrder = options.activeSequenceOrder ?? 0;
  let searchQuery = options.searchQuery ?? '';

  const outbox = new PriorityOutboxQueue({ db, now: options.now, ownerTabId });
  let cachedOutboxStats: OutboxStats = {
    total: 0,
    pendingP0: 0,
    pendingP1: 0,
    inFlight: 0,
    failed: 0,
    flushedCount: 0,
    deduplicatedCount: 0,
  };

  let currentState: NetworkState = 'HEALTHY';

  const predictor = new NetworkPredictor({
    simulator,
    now: options.now,
    probeIntervalMs: options.probeIntervalMs ?? 1500,
  });
  currentState = predictor.getSnapshot().state;

  const fetchClient = createAdaptiveFetchClient({
    getNetworkState: () => predictor.getSnapshot().state,
    getStandardReactiveMode: () => standardReactiveMode,
    outbox,
    baseFetch: simulator.fetch,
    now: options.now,
    healthyTimeoutMs: options.healthyTimeoutMs,
    degradedTimeoutMs: options.degradedTimeoutMs,
    reactiveTimeoutMs: options.reactiveTimeoutMs,
  });

  const syncManager = createAdaptiveSyncManager({
    outbox,
    fetchClient,
    db,
    now: options.now,
    saveWorkspaceSnapshot: (snap) => saveWorkspaceSnapshot(snap, db),
    getSnapshotContext: () => ({
      activeModuleId,
      searchQuery,
      mediaTier: resolveMediaTier(
        predictor.getSnapshot().state,
        standardReactiveMode,
        predictor.getSnapshot().downlinkMbps,
      ),
    }),
    initialNetworkState: currentState,
    initialStandardReactiveMode: standardReactiveMode,
    healthyIntervalMs: options.healthySyncIntervalMs,
    degradedIntervalMs: options.degradedSyncIntervalMs,
    reactiveIntervalMs: options.reactiveSyncIntervalMs,
  });

  const computeRouter = createComputeRouter({
    fetchClient,
    getNetworkState: () => predictor.getSnapshot().state,
    getStandardReactiveMode: () => standardReactiveMode,
    db,
    dbName: db.name,
    workerFactory: options.workerFactory,
  });

  const prefetcher = createPredictivePrefetcher({
    getNetworkState: () => predictor.getSnapshot().state,
    getCurrentRttMs: () => predictor.getSnapshot().rttMs,
    getStandardReactiveMode: () => standardReactiveMode,
    fetchClient,
    db,
  });

  const swBridge = createServiceWorkerBridge({
    target: options.swTarget,
  });

  const listeners = new Set<(snapshot: NetworkRuntimeStateSnapshot) => void>();
  let unsubscribers: Array<() => void> = [];
  let started = false;
  let swStrategy: SwCacheStrategy = selectSwCacheStrategy(
    currentState,
    standardReactiveMode,
  );

  const buildSnapshot = (): NetworkRuntimeStateSnapshot => {
    const prediction = predictor.getSnapshot();
    const condition = simulator.getCurrentCondition();
    const fetchStats = fetchClient.getStats();
    const syncStatus = syncManager.getStatus();
    const computeState = computeRouter.getState();
    const prefetchStatus = prefetcher.getStatus();
    const mediaTier = resolveMediaTier(
      prediction.state,
      standardReactiveMode,
      prediction.downlinkMbps,
    );

    return {
      prediction,
      chaosProfile: simulator.getProfile(),
      tunnelPhase: condition.phase,
      journeyElapsedSec: condition.elapsedSec,
      journeyPaused: simulator.isPaused(),
      standardReactiveMode,
      executionMode: standardReactiveMode ? 'REACTIVE' : 'PREDICTIVE',
      mediaTier,
      swStrategy,
      syncStatus,
      fetchStats,
      outboxStats: cachedOutboxStats,
      computeState,
      prefetchStatus,
      activeModuleId,
      activeSequenceOrder,
      searchQuery,
      countdownMessage: buildCountdownMessage(
        prediction,
        standardReactiveMode,
      ),
      benchmarkMetrics: computeBenchmarkMetrics(
        standardReactiveMode,
        fetchStats,
        cachedOutboxStats,
        computeState,
        simulator.getElapsedSec(),
      ),
    };
  };

  const notify = () => {
    const snap = buildSnapshot();
    for (const listener of listeners) {
      listener(snap);
    }
  };

  const syncServiceWorker = (state: NetworkState, reactive: boolean) => {
    swStrategy = selectSwCacheStrategy(state, reactive);
    void swBridge.syncNetworkState(state, reactive).then((resolved) => {
      if (resolved !== swStrategy) {
        swStrategy = resolved;
        notify();
      }
    });
  };

  const handleStateTransition = (next: NetworkState, prev: NetworkState) => {
    currentState = next;
    void syncManager.setNetworkState(next);
    computeRouter.setNetworkState(next);
    syncServiceWorker(next, standardReactiveMode);
    prefetcher.onNetworkMetricsUpdate();

    if (
      !standardReactiveMode &&
      next === 'PREDICTED_DEGRADATION' &&
      prev !== 'PREDICTED_DEGRADATION'
    ) {
      void prefetcher.prefetchNextModules(activeSequenceOrder);
      void computeRouter.warmup(false);
    }

    notify();
  };

  const attachInternalListeners = () => {
    if (unsubscribers.length > 0) {
      return;
    }
    unsubscribers = [
      predictor.subscribe(() => {
        prefetcher.onNetworkMetricsUpdate();
        notify();
      }),
      predictor.subscribeStateChange((next, prev) => {
        handleStateTransition(next.state, prev.state);
      }),
      outbox.subscribe((stats) => {
        cachedOutboxStats = stats;
        notify();
      }),
      fetchClient.subscribeStats(() => {
        notify();
      }),
      syncManager.subscribe((status) => {
        cachedOutboxStats = status.outboxStats;
        notify();
      }),
      computeRouter.subscribe(() => {
        notify();
      }),
      prefetcher.subscribe(() => {
        notify();
      }),
    ];
  };

  const detachInternalListeners = () => {
    for (const unsub of unsubscribers) {
      unsub();
    }
    unsubscribers = [];
  };

  // Attach listeners immediately so runtime is reactive even if manually probed before start().
  attachInternalListeners();
  void outbox.getStats().then((stats) => {
    cachedOutboxStats = stats;
    notify();
  });

  return {
    db,
    simulator,
    predictor,
    outbox,
    fetchClient,
    syncManager,
    computeRouter,
    prefetcher,
    swBridge,

    start() {
      if (started) {
        return;
      }
      started = true;
      outbox.acquireOwnerLock();
      attachInternalListeners();
      predictor.start(false);
      syncManager.start(false);
      syncServiceWorker(predictor.getSnapshot().state, standardReactiveMode);
      notify();
    },

    stop() {
      if (!started && unsubscribers.length === 0) {
        return;
      }
      started = false;
      outbox.releaseOwnerLock();
      predictor.stop();
      syncManager.stop();
      prefetcher.abortIfDegraded('Network runtime stopped');
      notify();
    },

    dispose() {
      this.stop();
      detachInternalListeners();
      computeRouter.terminate();
      listeners.clear();
    },

    getStateSnapshot() {
      return buildSnapshot();
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    setChaosProfile(profile) {
      simulator.setProfile(profile);
      predictor.reset();
      currentState = predictor.getSnapshot().state;
      void syncManager.setNetworkState(currentState);
      computeRouter.setNetworkState(currentState);
      syncServiceWorker(currentState, standardReactiveMode);
      if (started) {
        predictor.start(true);
      }
      notify();
    },

    startTunnelJourney() {
      simulator.startJourney();
      predictor.reset();
      currentState = predictor.getSnapshot().state;
      void syncManager.setNetworkState(currentState);
      computeRouter.setNetworkState(currentState);
      syncServiceWorker(currentState, standardReactiveMode);
      if (started) {
        predictor.start(true);
      }
      notify();
    },

    togglePlayPauseJourney() {
      const elapsed = simulator.getElapsedSec();
      if (simulator.getProfile() !== 'TRAIN_TUNNEL_45S' || elapsed >= 45) {
        this.startTunnelJourney();
        return;
      }
      if (simulator.isPaused()) {
        simulator.resumeJourney();
        if (started) {
          predictor.start(true);
        }
      } else {
        simulator.pauseJourney();
        predictor.stop();
      }
      notify();
    },

    setStandardReactiveMode(enabled) {
      if (standardReactiveMode === enabled) {
        return;
      }
      standardReactiveMode = enabled;
      const state = predictor.getSnapshot().state;
      void syncManager.setStandardReactiveMode(enabled);
      computeRouter.setStandardReactiveMode(enabled);
      syncServiceWorker(state, enabled);
      prefetcher.onNetworkMetricsUpdate();
      if (!enabled && state === 'PREDICTED_DEGRADATION') {
        void prefetcher.prefetchNextModules(activeSequenceOrder);
        void computeRouter.warmup(false);
      }
      notify();
    },

    setExecutionMode(mode) {
      this.setStandardReactiveMode(mode === 'REACTIVE');
    },

    setActiveModule(moduleId, sequenceOrder) {
      activeModuleId = moduleId;
      if (typeof sequenceOrder === 'number') {
        activeSequenceOrder = sequenceOrder;
      }
      if (
        !standardReactiveMode &&
        predictor.getSnapshot().state === 'PREDICTED_DEGRADATION'
      ) {
        void prefetcher.prefetchNextModules(activeSequenceOrder);
      }
      notify();
    },

    setSearchQuery(query) {
      searchQuery = query;
      notify();
    },

    probeNow() {
      return predictor.probeOnce();
    },

    request(url, reqOptions) {
      return fetchClient.request(url, reqOptions);
    },

    searchModules(searchReq) {
      if (typeof searchReq.query === 'string') {
        searchQuery = searchReq.query;
      }
      return computeRouter.search(searchReq);
    },

    resolveMediaForModule(mod) {
      const snap = predictor.getSnapshot();
      return resolveMediaPlan(
        mod,
        snap.state,
        standardReactiveMode,
        snap.downlinkMbps,
      );
    },

    triggerSyncNow() {
      return syncManager.syncNow('manual');
    },

    triggerPrefetch(sequenceOrder) {
      return prefetcher.prefetchNextModules(
        sequenceOrder ?? activeSequenceOrder,
      );
    },

    async saveNoteOptimistic(input) {
      const id = input.id ?? generateClientUuid();
      const idempotencyKey = input.idempotencyKey ?? generateClientUuid();

      if (standardReactiveMode) {
        const clientUpdatedAt =
          input.clientUpdatedAt ?? new Date().toISOString();
        const existing = await db.notes.get(id);
        const version = input.version ?? (existing ? existing.version + 1 : 1);
        const bodyPayload = {
          id,
          moduleId:
            input.moduleId !== undefined
              ? input.moduleId
              : (existing?.moduleId ?? null),
          title: input.title,
          body: input.body,
          tags: input.tags ?? existing?.tags ?? [],
          version,
          clientUpdatedAt,
        };

        const outcome = await fetchClient.request(`/api/notes/${id}`, {
          method: 'PUT',
          priority: 'P0_CRITICAL',
          idempotencyKey,
          entityType: 'note',
          entityId: id,
          body: bodyPayload,
        });

        await saveLocalNoteOptimistic(
          {
            ...input,
            id,
            version,
            clientUpdatedAt,
            syncStatus: outcome.ok ? 'synced' : 'failed',
            pendingOp: outcome.ok ? null : 'upsert',
            idempotencyKey: outcome.ok ? null : idempotencyKey,
          },
          db,
        );
        return outcome;
      }

      const saved = await saveLocalNoteOptimistic(
        {
          ...input,
          id,
          syncStatus: 'queued',
          pendingOp: 'upsert',
          idempotencyKey,
        },
        db,
      );

      const outcome = await fetchClient.request(`/api/notes/${saved.id}`, {
        method: 'PUT',
        priority: 'P0_CRITICAL',
        idempotencyKey,
        entityType: 'note',
        entityId: saved.id,
        body: {
          id: saved.id,
          moduleId: saved.moduleId,
          title: saved.title,
          body: saved.body,
          tags: saved.tags,
          version: saved.version,
          clientUpdatedAt: saved.clientUpdatedAt,
        },
      });

      if (outcome.ok && !outcome.queued) {
        await saveLocalNoteOptimistic(
          {
            id: saved.id,
            moduleId: saved.moduleId,
            title: saved.title,
            body: saved.body,
            tags: saved.tags,
            version: saved.version,
            clientUpdatedAt: saved.clientUpdatedAt,
            updatedAt: saved.updatedAt,
            syncStatus: 'synced',
            pendingOp: null,
            idempotencyKey: null,
          },
          db,
        );
      }

      return outcome;
    },

    async deleteNoteOptimistic(noteId) {
      const idempotencyKey = generateClientUuid();

      if (standardReactiveMode) {
        const outcome = await fetchClient.request(`/api/notes/${noteId}`, {
          method: 'DELETE',
          priority: 'P0_CRITICAL',
          idempotencyKey,
          entityType: 'note',
          entityId: noteId,
        });
        if (outcome.ok) {
          await db.notes.delete(noteId);
        }
        return outcome;
      }

      await markNoteDeletedOptimistic(noteId, {
        idempotencyKey,
        syncStatus: 'queued',
        db,
      });

      const outcome = await fetchClient.request(`/api/notes/${noteId}`, {
        method: 'DELETE',
        priority: 'P0_CRITICAL',
        idempotencyKey,
        entityType: 'note',
        entityId: noteId,
        body: { id: noteId },
      });

      if (outcome.ok && !outcome.queued) {
        await db.notes.delete(noteId);
      }

      return outcome;
    },

    recordTelemetry(eventType, payload = {}) {
      const snapshot = predictor.getSnapshot();
      const event: TelemetryEvent = {
        id: generateClientUuid(),
        sessionId,
        mode: standardReactiveMode ? 'REACTIVE' : 'PREDICTIVE',
        eventType,
        networkState: snapshot.state,
        rttMs: snapshot.rttMs,
        slopeMsPerSec: snapshot.slopeMsPerSec,
        bytesTransferred: fetchClient.getStats().wireBytesTotal,
        latencyMs: computeRouter.getState().lastLatencyMs,
        payload,
        recordedAt: new Date().toISOString(),
      };

      return fetchClient.request('/api/telemetry/batch', {
        method: 'POST',
        priority: 'P1_BACKGROUND',
        entityType: 'telemetry',
        entityId: event.id,
        body: { events: [event] },
      });
    },

    warmupSearchWorker(forceRefresh = false) {
      return computeRouter.warmup(forceRefresh);
    },

    setBenchmarkPaused(paused) {
      if (paused) {
        predictor.stop();
        return;
      }
      if (simulator.getProfile() === 'REAL') {
        predictor.reset();
        currentState = predictor.getSnapshot().state;
        void syncManager.setNetworkState(currentState);
        computeRouter.setNetworkState(currentState);
        syncServiceWorker(currentState, standardReactiveMode);
      }
      if (started) {
        predictor.start(true);
      }
      notify();
    },

    resetMetrics() {
      fetchClient.resetStats();
      outbox.resetCounters();
      syncManager.resetCounters();
      if (simulator.getProfile() === 'REAL') {
        predictor.reset();
        currentState = predictor.getSnapshot().state;
        void syncManager.setNetworkState(currentState);
        computeRouter.setNetworkState(currentState);
        syncServiceWorker(currentState, standardReactiveMode);
        if (started) {
          predictor.start(true);
        }
      }
      notify();
    },
  };
}

const NetworkContext = createContext<NetworkContextValue | null>(null);

export interface NetworkContextValue extends NetworkRuntimeStateSnapshot {
  runtime: WebPulseRuntime;
  setChaosProfile: WebPulseRuntime['setChaosProfile'];
  startTunnelJourney: WebPulseRuntime['startTunnelJourney'];
  togglePlayPauseJourney: WebPulseRuntime['togglePlayPauseJourney'];
  setStandardReactiveMode: WebPulseRuntime['setStandardReactiveMode'];
  setExecutionMode: WebPulseRuntime['setExecutionMode'];
  setActiveModule: WebPulseRuntime['setActiveModule'];
  setSearchQuery: WebPulseRuntime['setSearchQuery'];
  probeNow: WebPulseRuntime['probeNow'];
  request: WebPulseRuntime['request'];
  searchModules: WebPulseRuntime['searchModules'];
  resolveMediaForModule: WebPulseRuntime['resolveMediaForModule'];
  triggerSyncNow: WebPulseRuntime['triggerSyncNow'];
  triggerPrefetch: WebPulseRuntime['triggerPrefetch'];
  saveNoteOptimistic: WebPulseRuntime['saveNoteOptimistic'];
  deleteNoteOptimistic: WebPulseRuntime['deleteNoteOptimistic'];
  recordTelemetry: WebPulseRuntime['recordTelemetry'];
  warmupSearchWorker: WebPulseRuntime['warmupSearchWorker'];
  setBenchmarkPaused: WebPulseRuntime['setBenchmarkPaused'];
  resetMetrics: WebPulseRuntime['resetMetrics'];
}

export interface NetworkProviderProps extends WebPulseRuntimeOptions {
  children: ReactNode;
  autoStart?: boolean;
  registerServiceWorker?: boolean;
}

/**
 * Provides reactive telemetry, predictive network state, adaptive transport,
 * offline sync status, Web Worker search routing, and media adaptation to React components.
 */
export function NetworkProvider({
  children,
  autoStart = true,
  registerServiceWorker = true,
  db,
  baseFetch,
  simulator,
  initialProfile,
  initialStandardReactiveMode,
  probeIntervalMs,
  healthyTimeoutMs,
  degradedTimeoutMs,
  reactiveTimeoutMs,
  healthySyncIntervalMs,
  degradedSyncIntervalMs,
  reactiveSyncIntervalMs,
  workerFactory,
  swTarget,
  activeSequenceOrder,
  activeModuleId,
  searchQuery,
  sessionId,
}: NetworkProviderProps) {
  const runtimeRef = useRef<WebPulseRuntime | null>(null);
  if (!runtimeRef.current) {
    runtimeRef.current = createWebPulseRuntime({
      db,
      baseFetch,
      simulator,
      initialProfile,
      initialStandardReactiveMode,
      probeIntervalMs,
      healthyTimeoutMs,
      degradedTimeoutMs,
      reactiveTimeoutMs,
      healthySyncIntervalMs,
      degradedSyncIntervalMs,
      reactiveSyncIntervalMs,
      workerFactory,
      swTarget,
      activeSequenceOrder,
      activeModuleId,
      searchQuery,
      sessionId,
    });
  }
  const runtime = runtimeRef.current;

  const [snapshot, setSnapshot] = useState<NetworkRuntimeStateSnapshot>(() =>
    runtime.getStateSnapshot(),
  );

  useEffect(() => {
    const unsubscribe = runtime.subscribe((next) => {
      setSnapshot(next);
    });

    if (registerServiceWorker) {
      void runtime.swBridge.register();
    }
    if (autoStart) {
      runtime.start();
    }

    setSnapshot(runtime.getStateSnapshot());

    return () => {
      unsubscribe();
      runtime.stop();
    };
  }, [runtime, autoStart, registerServiceWorker]);

  useEffect(() => {
    return () => {
      runtime.computeRouter.terminate();
    };
  }, [runtime]);

  const setChaosProfile = useCallback(
    (profile: ChaosProfile) => runtime.setChaosProfile(profile),
    [runtime],
  );
  const startTunnelJourney = useCallback(
    () => runtime.startTunnelJourney(),
    [runtime],
  );
  const togglePlayPauseJourney = useCallback(
    () => runtime.togglePlayPauseJourney(),
    [runtime],
  );
  const setStandardReactiveMode = useCallback(
    (enabled: boolean) => runtime.setStandardReactiveMode(enabled),
    [runtime],
  );
  const setExecutionMode = useCallback(
    (mode: ExecutionMode) => runtime.setExecutionMode(mode),
    [runtime],
  );
  const setActiveModule = useCallback(
    (modId: string | null, seqOrder?: number) =>
      runtime.setActiveModule(modId, seqOrder),
    [runtime],
  );
  const setSearchQuery = useCallback(
    (q: string) => runtime.setSearchQuery(q),
    [runtime],
  );
  const probeNow = useCallback(() => runtime.probeNow(), [runtime]);
  const request = useCallback(
    <T = unknown>(url: string, opts?: AdaptiveFetchOptions) =>
      runtime.request<T>(url, opts),
    [runtime],
  );
  const searchModules = useCallback(
    (req: Partial<SearchComputeRequest>) => runtime.searchModules(req),
    [runtime],
  );
  const resolveMediaForModule = useCallback(
    (mod: ModuleFull | ModuleLite | CachedModuleRecord) =>
      runtime.resolveMediaForModule(mod),
    [runtime],
  );
  const triggerSyncNow = useCallback(
    () => runtime.triggerSyncNow(),
    [runtime],
  );
  const triggerPrefetch = useCallback(
    (seqOrder?: number) => runtime.triggerPrefetch(seqOrder),
    [runtime],
  );
  const saveNoteOptimisticCb = useCallback(
    (input: SaveLocalNoteInput) => runtime.saveNoteOptimistic(input),
    [runtime],
  );
  const deleteNoteOptimisticCb = useCallback(
    (noteId: string) => runtime.deleteNoteOptimistic(noteId),
    [runtime],
  );
  const recordTelemetry = useCallback(
    (eventType: string, payload?: Record<string, unknown>) =>
      runtime.recordTelemetry(eventType, payload),
    [runtime],
  );
  const warmupSearchWorker = useCallback(
    (forceRefresh?: boolean) => runtime.warmupSearchWorker(forceRefresh),
    [runtime],
  );
  const setBenchmarkPaused = useCallback(
    (paused: boolean) => runtime.setBenchmarkPaused(paused),
    [runtime],
  );
  const resetMetrics = useCallback(() => runtime.resetMetrics(), [runtime]);

  const contextValue = useMemo<NetworkContextValue>(
    () => ({
      ...snapshot,
      runtime,
      setChaosProfile,
      startTunnelJourney,
      togglePlayPauseJourney,
      setStandardReactiveMode,
      setExecutionMode,
      setActiveModule,
      setSearchQuery,
      probeNow,
      request,
      searchModules,
      resolveMediaForModule,
      triggerSyncNow,
      triggerPrefetch,
      saveNoteOptimistic: saveNoteOptimisticCb,
      deleteNoteOptimistic: deleteNoteOptimisticCb,
      recordTelemetry,
      warmupSearchWorker,
      setBenchmarkPaused,
      resetMetrics,
    }),
    [
      snapshot,
      runtime,
      setChaosProfile,
      startTunnelJourney,
      togglePlayPauseJourney,
      setStandardReactiveMode,
      setExecutionMode,
      setActiveModule,
      setSearchQuery,
      probeNow,
      request,
      searchModules,
      resolveMediaForModule,
      triggerSyncNow,
      triggerPrefetch,
      saveNoteOptimisticCb,
      deleteNoteOptimisticCb,
      recordTelemetry,
      warmupSearchWorker,
      setBenchmarkPaused,
      resetMetrics,
    ],
  );

  return (
    <NetworkContext.Provider value={contextValue}>
      {children}
    </NetworkContext.Provider>
  );
}

/**
 * Returns the active WebPulse predictive network context.
 * Must be called inside `<NetworkProvider>`.
 */
export function useNetwork(): NetworkContextValue {
  const ctx = useContext(NetworkContext);
  if (!ctx) {
    throw new Error('useNetwork must be used within a NetworkProvider');
  }
  return ctx;
}
