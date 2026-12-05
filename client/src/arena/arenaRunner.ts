import type { ArenaVideoTier, NetworkState } from '@webpulse/shared';
import {
  compressGzipBytes,
  createAdaptiveFetchClient,
  supportsCompressionStream,
} from '../network/adaptiveFetch';
import { createComputeRouter, type ComputeRouter } from '../network/computeRouter';
import type { WebPulseDB } from '../network/db';
import { NetworkPredictor } from '../network/predictor';
import { PriorityOutboxQueue } from '../network/outboxQueue';
import {
  ARENA_CHUNK_DURATION_SEC,
  ARENA_TIMELINE_DURATION_SEC,
  ARENA_WORKLOAD_CHECKPOINTS_SEC,
  evaluateArenaTimeline,
  type ArenaTimelinePoint,
} from './arenaTimeline';
import type { DecodedArenaChunk } from './chunkCodec';
import type { PreparedArenaVideo } from './customVideoPreparer';
import {
  SharedThrottledStreamController,
  StreamTransferError,
} from './throttledStreamController';

export type ArenaRunStatus = 'IDLE' | 'RUNNING' | 'PAUSED' | 'COMPLETED';

export type WorkloadOutcomeStatus =
  | 'PENDING'
  | 'PASSED'
  | 'QUEUED'
  | 'SYNCED'
  | 'FAILED';

export interface ArenaWorkloadEvent {
  id: string;
  atSec: number;
  kind: 'NOTE_SAVE' | 'SEARCH_QUERY';
  label: string;
  status: WorkloadOutcomeStatus;
  detail: string;
  latencyMs: number | null;
  compressedBytes?: number | null;
  rawBytes?: number | null;
}

export interface ArenaPaneState {
  side: 'left' | 'right';
  playheadSec: number;
  activeChunk: DecodedArenaChunk | null;
  lastVisualUrl: string | null;
  activeTier: ArenaVideoTier;
  isFrozen: boolean;
  freezeReason: string | null;
  freezeTimeSec: number;
  rebufferCount: number;
  bufferAheadSec: number;
  totalBytesTransferred: number;
  downloadedChunkCount: number;
  chunkRevision: number;
  failedChunkRequests: number;
  prefetchActive: boolean;
  workloadEvents: ArenaWorkloadEvent[];
  queuedOutboxCount: number;
  syncedOutboxCount: number;
  failedActionsCount: number;
  gzipSavedBytes: number;
}

export interface ArenaWinnerSummary {
  completedAt: string;
  leftFreezeSec: number;
  rightFreezeSec: number;
  freezeTimeAvoidedSec: number;
  leftTotalMb: number;
  rightTotalMb: number;
  bandwidthSavedPct: number;
  bandwidthSavedMb: number;
  leftFailedActions: number;
  rightFailedActions: number;
  leftRebuffers: number;
  rightRebuffers: number;
  predictionTriggeredAtSec: number | null;
  peakRightBufferAheadSec: number;
  rightCompressionSavedKb: number;
}

export interface ArenaEngineSnapshot {
  status: ArenaRunStatus;
  runEpoch: number;
  elapsedSec: number;
  timelinePoint: ArenaTimelinePoint;
  predictionState: NetworkState;
  predictedDegradeInSec: number | null;
  predictionTriggeredAtSec: number | null;
  rttSlopeMsPerSec: number;
  amberCountdownText: string | null;
  speedMultiplier: number;
  left: ArenaPaneState;
  right: ArenaPaneState;
  winnerSummary: ArenaWinnerSummary | null;
}

export interface ArenaSimulationEngineOptions {
  getVideoSource: () => PreparedArenaVideo;
  db: WebPulseDB;
  searchDb?: WebPulseDB;
  speedMultiplier?: number;
  now?: () => number;
  searchFetcher?: (query: string, signal?: AbortSignal) => Promise<{ count: number; latencyMs: number }>;
  notePersister?: (payload: {
    id: string;
    title: string;
    body: string;
    idempotencyKey: string;
    compressedBody?: Uint8Array | null;
  }) => Promise<boolean>;
}

const TICK_INTERVAL_MS = 100;
const PROBE_INTERVAL_SIM_SEC = 1.0;

function generateUuid(): string {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = Math.floor(Math.random() * 16);
    const v = ch === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

function round2(val: number): number {
  return Math.round(val * 100) / 100;
}

function createInitialWorkload(side: 'left' | 'right'): ArenaWorkloadEvent[] {
  return [
    {
      id: `${side}-28-note`,
      atSec: 28,
      kind: 'NOTE_SAVE',
      label: 'Note Save #1 (t=28s)',
      status: 'PENDING',
      detail: 'Scheduled inside blackout',
      latencyMs: null,
    },
    {
      id: `${side}-28-search`,
      atSec: 28,
      kind: 'SEARCH_QUERY',
      label: 'Search "tunnel" (t=28s)',
      status: 'PENDING',
      detail: 'Scheduled inside blackout',
      latencyMs: null,
    },
    {
      id: `${side}-32-note`,
      atSec: 32,
      kind: 'NOTE_SAVE',
      label: 'Note Save #2 (t=32s)',
      status: 'PENDING',
      detail: 'Scheduled inside blackout',
      latencyMs: null,
    },
    {
      id: `${side}-32-search`,
      atSec: 32,
      kind: 'SEARCH_QUERY',
      label: 'Search "indexeddb" (t=32s)',
      status: 'PENDING',
      detail: 'Scheduled inside blackout',
      latencyMs: null,
    },
  ];
}

function createInitialPaneState(side: 'left' | 'right'): ArenaPaneState {
  return {
    side,
    playheadSec: 0,
    activeChunk: null,
    lastVisualUrl: null,
    activeTier: 'HD_1080P',
    isFrozen: false,
    freezeReason: null,
    freezeTimeSec: 0,
    rebufferCount: 0,
    bufferAheadSec: 0,
    totalBytesTransferred: 0,
    downloadedChunkCount: 0,
    chunkRevision: 0,
    failedChunkRequests: 0,
    prefetchActive: false,
    workloadEvents: createInitialWorkload(side),
    queuedOutboxCount: 0,
    syncedOutboxCount: 0,
    failedActionsCount: 0,
    gzipSavedBytes: 0,
  };
}

/**
 * Coordinates the synchronized 50s Split-Screen Video Arena across Left (Reactive)
 * and Right (Predictive via predictor.ts) consumers on one master network timeline.
 */
export class ArenaSimulationEngine {
  private readonly getVideoSource: () => PreparedArenaVideo;
  private readonly db: WebPulseDB;
  private readonly searchDb: WebPulseDB;
  private readonly now: () => number;
  private readonly searchFetcher?: ArenaSimulationEngineOptions['searchFetcher'];
  private readonly notePersister?: ArenaSimulationEngineOptions['notePersister'];
  private readonly streamController: SharedThrottledStreamController;
  private readonly listeners = new Set<(snapshot: ArenaEngineSnapshot) => void>();

  private status: ArenaRunStatus = 'IDLE';
  private runEpoch = 0;
  private speedMultiplier: number;
  private elapsedSec = 0;
  private lastWallMs = 0;
  private lastProbeSimSec = -1;
  private predictionTriggeredAtSec: number | null = null;
  private peakRightBufferAheadSec = 0;
  private hasEnteredBlackout = false;
  private triggeredCheckpoints = new Set<number>();
  private recoveryFlushed = false;

  private predictor: NetworkPredictor;
  private rightOutbox: PriorityOutboxQueue;
  private rightComputeRouter: ComputeRouter;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private runAbort: AbortController | null = null;
  private runGeneration = 0;

  private leftChunks = new Map<number, DecodedArenaChunk>();
  private rightChunks = new Map<number, DecodedArenaChunk>();
  private leftInFlight = false;
  private rightInFlightSeqs = new Set<number>();

  private leftState: ArenaPaneState = createInitialPaneState('left');
  private rightState: ArenaPaneState = createInitialPaneState('right');
  private winnerSummary: ArenaWinnerSummary | null = null;

  constructor(options: ArenaSimulationEngineOptions) {
    this.getVideoSource = options.getVideoSource;
    this.db = options.db;
    this.searchDb = options.searchDb ?? options.db;
    this.speedMultiplier = options.speedMultiplier ?? 1;
    this.now = options.now ?? (() => Date.now());
    this.searchFetcher = options.searchFetcher;
    this.notePersister = options.notePersister;

    this.rightOutbox = new PriorityOutboxQueue({ db: this.db, now: this.now });

    this.predictor = this.createPredictor();

    const rightFetch = createAdaptiveFetchClient({
      getNetworkState: () => this.predictor.getSnapshot().state,
      getStandardReactiveMode: () => false,
      outbox: this.rightOutbox,
      now: this.now,
    });
    this.rightComputeRouter = createComputeRouter({
      fetchClient: rightFetch,
      getNetworkState: () => this.predictor.getSnapshot().state,
      getStandardReactiveMode: () => false,
      db: this.searchDb,
      dbName: this.searchDb.name,
    });

    this.streamController = new SharedThrottledStreamController({
      getVideoSource: this.getVideoSource,
      getCondition: () => evaluateArenaTimeline(this.elapsedSec, 0),
      getSpeedMultiplier: () => this.speedMultiplier,
      now: this.now,
      offlineStallTimeoutMs: 3600,
    });
  }

  private createPredictor(): NetworkPredictor {
    return new NetworkPredictor({
      probeIntervalMs: 1000,
      predictionHorizonSec: 15,
      minSlopeMsPerSec: 20,
      consecutiveFailuresOfflineThreshold: 1,
      offlineExitConsecutiveProbes: 1,
      healthyRecoveryConsecutiveProbes: 5,
      now: () => Math.round(this.elapsedSec * 1000),
      isOnline: () => !evaluateArenaTimeline(this.elapsedSec, 0).offline,
      probeFn: async () => {
        const cond = evaluateArenaTimeline(this.elapsedSec, 0);
        return {
          timestamp: Math.round(this.elapsedSec * 1000),
          rttMs: cond.rttMs,
          ok: !cond.offline,
          downlinkMbps: cond.bandwidthMbps,
          effectiveType: cond.offline ? 'offline' : cond.bandwidthMbps < 1.5 ? '3g' : '4g',
        };
      },
      onStateChange: (next) => {
        if (
          next.state === 'PREDICTED_DEGRADATION' &&
          this.predictionTriggeredAtSec === null
        ) {
          this.predictionTriggeredAtSec = round1(this.elapsedSec);
        }
      },
    });
  }

  subscribe(listener: (snapshot: ArenaEngineSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getChunkMap(side: 'left' | 'right'): ReadonlyMap<number, DecodedArenaChunk> {
    return side === 'left' ? this.leftChunks : this.rightChunks;
  }

  getSnapshot(): ArenaEngineSnapshot {
    const timelinePoint = evaluateArenaTimeline(this.elapsedSec, 0);
    const predSnap = this.predictor.getSnapshot();
    let amberCountdownText: string | null = null;
    if (predSnap.state === 'PREDICTED_DEGRADATION') {
      const rem =
        predSnap.predictedDegradeInSec !== null
          ? Math.max(1, Math.round(predSnap.predictedDegradeInSec))
          : Math.max(1, Math.round(25 - this.elapsedSec));
      amberCountdownText = `Degradation likely within ${rem}s`;
    }

    return {
      status: this.status,
      runEpoch: this.runEpoch,
      elapsedSec: round1(this.elapsedSec),
      timelinePoint,
      predictionState: predSnap.state,
      predictedDegradeInSec: predSnap.predictedDegradeInSec,
      predictionTriggeredAtSec: this.predictionTriggeredAtSec,
      rttSlopeMsPerSec: predSnap.slopeMsPerSec,
      amberCountdownText,
      speedMultiplier: this.speedMultiplier,
      left: {
        ...this.leftState,
        workloadEvents: [...this.leftState.workloadEvents],
      },
      right: {
        ...this.rightState,
        workloadEvents: [...this.rightState.workloadEvents],
      },
      winnerSummary: this.winnerSummary,
    };
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  setSpeedMultiplier(multiplier: number): void {
    this.speedMultiplier = Math.max(1, Math.min(10, multiplier));
    this.emit();
  }

  reset(): void {
    this.stopLoops();
    this.clearChunkCaches();
    this.runEpoch += 1;
    this.status = 'IDLE';
    this.elapsedSec = 0;
    this.lastProbeSimSec = -1;
    this.predictionTriggeredAtSec = null;
    this.peakRightBufferAheadSec = 0;
    this.hasEnteredBlackout = false;
    this.triggeredCheckpoints.clear();
    this.recoveryFlushed = false;
    this.predictor = this.createPredictor();
    this.leftState = createInitialPaneState('left');
    this.rightState = createInitialPaneState('right');
    this.winnerSummary = null;
    this.emit();
  }

  async start(): Promise<void> {
    if (this.status === 'COMPLETED' || this.status === 'IDLE') {
      this.reset();
    }
    const isFreshStart = this.elapsedSec === 0 && !this.leftChunks.has(0) && !this.rightChunks.has(0);
    this.status = 'RUNNING';
    this.runAbort = new AbortController();
    const generation = ++this.runGeneration;
    const signal = this.runAbort.signal;

    if (isFreshStart) {
      const source = this.getVideoSource();
      try {
        const [leftInit, rightInit] = await Promise.all([
          source.fetchChunkPayload('HD_1080P', 0, signal),
          source.fetchChunkPayload('HD_1080P', 0, signal),
        ]);
        if (generation !== this.runGeneration || signal.aborted) {
          leftInit.dispose();
          rightInit.dispose();
          return;
        }
        this.leftChunks.set(0, leftInit);
        this.rightChunks.set(0, rightInit);
        this.leftState.activeChunk = leftInit;
        this.leftState.lastVisualUrl = leftInit.imageUrl;
        this.leftState.bufferAheadSec = ARENA_CHUNK_DURATION_SEC;
        this.leftState.downloadedChunkCount = 1;
        this.leftState.chunkRevision += 1;
        this.leftState.totalBytesTransferred += leftInit.byteLength;

        this.rightState.activeChunk = rightInit;
        this.rightState.lastVisualUrl = rightInit.imageUrl;
        this.rightState.bufferAheadSec = ARENA_CHUNK_DURATION_SEC;
        this.rightState.downloadedChunkCount = 1;
        this.rightState.chunkRevision += 1;
        this.rightState.totalBytesTransferred += rightInit.byteLength;
      } catch {
        if (generation !== this.runGeneration || signal.aborted) {
          return;
        }
      }
    }

    this.lastWallMs = this.now();

    if (this.lastProbeSimSec < 0) {
      this.lastProbeSimSec = 0;
      void this.predictor.probeOnce();
      void this.rightComputeRouter.warmup();
    }

    this.ensureTickTimer(generation);
    this.pumpDownloaders(generation);
    this.emit();
  }

  pause(): void {
    if (this.status !== 'RUNNING') {
      return;
    }
    this.stopLoops();
    this.status = 'PAUSED';
    this.emit();
  }

  seekTo(targetSec: number): void {
    const clamped = Math.max(0, Math.min(ARENA_TIMELINE_DURATION_SEC, targetSec));
    const wasRunning = this.status === 'RUNNING';
    this.stopLoops();
    this.elapsedSec = round1(clamped);
    this.lastProbeSimSec = Math.floor(clamped) - 1;
    this.emit();
    if (wasRunning && clamped < ARENA_TIMELINE_DURATION_SEC) {
      this.start();
    }
  }

  dispose(): void {
    this.stopLoops();
    this.clearChunkCaches();
    this.rightComputeRouter.terminate();
    this.listeners.clear();
  }

  private stopLoops(): void {
    this.runGeneration += 1;
    if (this.tickTimer !== null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.runAbort) {
      this.runAbort.abort();
      this.runAbort = null;
    }
    this.leftInFlight = false;
    this.rightInFlightSeqs.clear();
  }

  private clearChunkCaches(): void {
    for (const chunk of this.leftChunks.values()) {
      chunk.dispose();
    }
    this.leftChunks.clear();
    for (const chunk of this.rightChunks.values()) {
      chunk.dispose();
    }
    this.rightChunks.clear();
  }

  private ensureTickTimer(generation: number): void {
    if (this.tickTimer !== null) {
      clearInterval(this.tickTimer);
    }
    this.tickTimer = setInterval(() => {
      if (generation !== this.runGeneration || this.status !== 'RUNNING') {
        return;
      }
      this.stepSimulation(generation);
    }, TICK_INTERVAL_MS);
  }

  private stepSimulation(generation: number): void {
    const nowMs = this.now();
    const rawDtSec = Math.max(0.01, Math.min(0.4, (nowMs - this.lastWallMs) / 1000));
    this.lastWallMs = nowMs;
    const simDtSec = rawDtSec * this.speedMultiplier;

    const prevSec = this.elapsedSec;
    this.elapsedSec = Math.min(ARENA_TIMELINE_DURATION_SEC, prevSec + simDtSec);

    // Feed network predictor probes every 1s of simulated time
    if (this.elapsedSec - this.lastProbeSimSec >= PROBE_INTERVAL_SIM_SEC) {
      this.lastProbeSimSec = this.elapsedSec;
      void this.predictor.probeOnce();
    }

    // Trigger t=28s and t=32s blackout synchronized workloads
    for (const checkpointSec of ARENA_WORKLOAD_CHECKPOINTS_SEC) {
      if (this.elapsedSec >= checkpointSec && !this.triggeredCheckpoints.has(checkpointSec)) {
        this.triggeredCheckpoints.add(checkpointSec);
        void this.executeSynchronizedWorkload(checkpointSec, generation);
      }
    }

    // Flush queued Right outbox writes cleanly at 5G recovery (t >= 40s)
    const cond = evaluateArenaTimeline(this.elapsedSec, 0);
    if (cond.offline) {
      this.hasEnteredBlackout = true;
    }
    if (
      !this.recoveryFlushed &&
      this.elapsedSec >= 40 &&
      !cond.offline &&
      this.rightState.queuedOutboxCount > 0
    ) {
      this.recoveryFlushed = true;
      void this.flushRightOutbox(generation);
    }

    this.advancePanePlayback('left', simDtSec);
    this.advancePanePlayback('right', simDtSec);

    if (this.rightState.bufferAheadSec > this.peakRightBufferAheadSec) {
      this.peakRightBufferAheadSec = round1(this.rightState.bufferAheadSec);
    }

    this.pumpDownloaders(generation);

    if (this.elapsedSec >= ARENA_TIMELINE_DURATION_SEC) {
      this.completeRun();
      return;
    }

    this.emit();
  }

  private computeContiguousBufferedEndSec(
    chunks: Map<number, DecodedArenaChunk>,
    playheadSec: number,
  ): number {
    const startSeq = Math.max(0, Math.floor(playheadSec / ARENA_CHUNK_DURATION_SEC));
    if (!chunks.has(startSeq)) {
      return playheadSec;
    }
    let cursorSeq = startSeq;
    while (chunks.has(cursorSeq)) {
      cursorSeq += 1;
    }
    const videoDur = this.getVideoSource().durationSec;
    return Math.min(videoDur, cursorSeq * ARENA_CHUNK_DURATION_SEC);
  }

  private advancePanePlayback(side: 'left' | 'right', simDtSec: number): void {
    const pane = side === 'left' ? this.leftState : this.rightState;
    const chunks = side === 'left' ? this.leftChunks : this.rightChunks;
    const source = this.getVideoSource();

    const seq = Math.min(
      source.totalChunks - 1,
      Math.max(0, Math.floor(pane.playheadSec / ARENA_CHUNK_DURATION_SEC)),
    );
    const activeChunk = chunks.get(seq) ?? null;

    if (activeChunk) {
      const bufferedEndSec = this.computeContiguousBufferedEndSec(chunks, pane.playheadSec);
      const bufferAhead = Math.max(0, bufferedEndSec - pane.playheadSec);
      pane.isFrozen = false;
      pane.freezeReason = null;
      pane.activeChunk = activeChunk;
      pane.activeTier = activeChunk.tier;
      if (activeChunk.imageUrl) {
        pane.lastVisualUrl = activeChunk.imageUrl;
      }
      pane.playheadSec = Math.min(source.durationSec, pane.playheadSec + simDtSec);
      pane.bufferAheadSec = round1(Math.max(0, bufferedEndSec - pane.playheadSec));
      return;
    }

    // Playhead reached end of video cleanly
    if (pane.playheadSec >= source.durationSec - 0.1) {
      pane.isFrozen = false;
      pane.bufferAheadSec = 0;
      return;
    }

    if (!pane.isFrozen && this.elapsedSec > 0.25) {
      pane.rebufferCount += 1;
    }
    pane.isFrozen = true;
    pane.bufferAheadSec = 0;
    const timeline = evaluateArenaTimeline(this.elapsedSec, 0);
    pane.freezeReason = timeline.offline
      ? 'Tunnel Blackout (0 Mbps) — waiting for HD video segment'
      : 'Buffering HD video segment over slow cellular connection';
    pane.freezeTimeSec = round1(pane.freezeTimeSec + simDtSec);
  }

  private pumpDownloaders(generation: number): void {
    if (this.status !== 'RUNNING' || !this.runAbort) {
      return;
    }
    this.pumpLeftDownloader(generation, this.runAbort.signal);
    this.pumpRightDownloader(generation, this.runAbort.signal);
  }

  private pumpLeftDownloader(generation: number, signal: AbortSignal): void {
    if (this.leftInFlight) {
      return;
    }
    const source = this.getVideoSource();
    const curSeq = Math.floor(this.leftState.playheadSec / ARENA_CHUNK_DURATION_SEC);
    // Naive shallow buffer target (max 4s = 2 chunks ahead of playhead)
    let nextSeq = -1;
    for (let s = curSeq; s < Math.min(source.totalChunks, curSeq + 2); s++) {
      if (!this.leftChunks.has(s)) {
        nextSeq = s;
        break;
      }
    }
    if (nextSeq < 0) {
      return;
    }

    this.leftInFlight = true;
    void this.streamController
      .streamChunk({
        consumer: 'left',
        seq: nextSeq,
        tier: 'HD_1080P',
        signal,
        onPartialBytes: (delta) => {
          if (generation !== this.runGeneration) return;
          this.leftState.totalBytesTransferred += delta;
        },
      })
      .then((res) => {
        if (generation !== this.runGeneration || signal.aborted) {
          res.chunk.dispose();
          return;
        }
        this.leftChunks.set(nextSeq, res.chunk);
        this.leftState.downloadedChunkCount += 1;
        this.leftState.chunkRevision += 1;
        this.emit();
      })
      .catch((err) => {
        if (generation !== this.runGeneration || signal.aborted) {
          return;
        }
        if (err instanceof StreamTransferError && err.reason !== 'ABORTED') {
          this.leftState.failedChunkRequests += 1;
        }
      })
      .finally(() => {
        if (generation === this.runGeneration) {
          this.leftInFlight = false;
          if (this.status === 'RUNNING') {
            queueMicrotask(() => this.pumpLeftDownloader(generation, signal));
          }
        }
      });
  }

  private resolveRightDesiredTier(seq: number): ArenaVideoTier {
    const predState = this.predictor.getSnapshot().state;
    const timeline = evaluateArenaTimeline(this.elapsedSec, 0);
    const curSeq = Math.floor(this.rightState.playheadSec / ARENA_CHUNK_DURATION_SEC);

    if (timeline.offline || predState === 'OFFLINE_FIRST') {
      return 'LOW_144P';
    }

    if (this.hasEnteredBlackout) {
      // During 40-44s recovery hysteresis step up through 360p SD before restoring HD
      return predState === 'HEALTHY' ? 'HD_1080P' : 'SD_360P';
    }

    if (predState === 'PREDICTED_DEGRADATION') {
      // Near-term 1-2 chunks step to 360p SD while pre-buffering deeper reserve at 144p Low (~110 kbps)
      if (seq <= curSeq + 2 && timeline.bandwidthMbps >= 1.8) {
        return 'SD_360P';
      }
      return 'LOW_144P';
    }

    if (timeline.bandwidthMbps < 2.8) {
      return 'SD_360P';
    }
    return 'HD_1080P';
  }

  private pumpRightDownloader(generation: number, signal: AbortSignal): void {
    const timeline = evaluateArenaTimeline(this.elapsedSec, 0);
    const predState = this.predictor.getSnapshot().state;
    if (timeline.offline || predState === 'OFFLINE_FIRST') {
      this.rightState.prefetchActive = false;
      return;
    }

    const source = this.getVideoSource();
    const curSeq = Math.floor(this.rightState.playheadSec / ARENA_CHUNK_DURATION_SEC);
    // Pre-blackout warning opens deep 16-20s pre-buffer; healthy/post-recovery holds tight 4s buffer.
    const shouldDeepPrebuffer =
      predState === 'PREDICTED_DEGRADATION' && !this.hasEnteredBlackout;
    const lookaheadChunks = shouldDeepPrebuffer ? 10 : 2;
    const maxConcurrency = shouldDeepPrebuffer ? 2 : 1;

    this.rightState.prefetchActive = shouldDeepPrebuffer;

    while (this.rightInFlightSeqs.size < maxConcurrency) {
      let candidateSeq = -1;
      const limit = Math.min(source.totalChunks, curSeq + lookaheadChunks);
      for (let s = curSeq; s < limit; s++) {
        if (!this.rightChunks.has(s) && !this.rightInFlightSeqs.has(s)) {
          candidateSeq = s;
          break;
        }
      }
      if (candidateSeq < 0) {
        break;
      }

      const targetTier = this.resolveRightDesiredTier(candidateSeq);
      this.rightInFlightSeqs.add(candidateSeq);

      void this.streamController
        .streamChunk({
          consumer: 'right',
          seq: candidateSeq,
          tier: targetTier,
          signal,
          onPartialBytes: (delta) => {
            if (generation !== this.runGeneration) return;
            this.rightState.totalBytesTransferred += delta;
          },
        })
        .then((res) => {
          if (generation !== this.runGeneration || signal.aborted) {
            res.chunk.dispose();
            return;
          }
          this.rightChunks.set(candidateSeq, res.chunk);
          this.rightState.downloadedChunkCount += 1;
          this.rightState.chunkRevision += 1;
          this.emit();
        })
        .catch(() => {
          // Predictive client cancels cleanly at blackout boundary without wasting retries
        })
        .finally(() => {
          if (generation === this.runGeneration) {
            this.rightInFlightSeqs.delete(candidateSeq);
            if (this.status === 'RUNNING') {
              queueMicrotask(() => this.pumpRightDownloader(generation, signal));
            }
          }
        });
    }
  }

  private async executeSynchronizedWorkload(
    checkpointSec: number,
    generation: number,
  ): Promise<void> {
    const query = checkpointSec === 28 ? 'tunnel' : 'indexeddb';
    const cond = evaluateArenaTimeline(this.elapsedSec, 0);

    // 1. LEFT PANE (Standard Web App — No offline queue, server-only search)
    const leftNoteIdx = this.leftState.workloadEvents.findIndex(
      (e) => e.atSec === checkpointSec && e.kind === 'NOTE_SAVE',
    );
    const leftSearchIdx = this.leftState.workloadEvents.findIndex(
      (e) => e.atSec === checkpointSec && e.kind === 'SEARCH_QUERY',
    );

    void (async () => {
      const noteStart = this.now();
      let ok = false;
      try {
        if (cond.offline) {
          throw new Error('HTTP POST /api/notes failed: ERR_INTERNET_DISCONNECTED');
        }
        if (this.notePersister) {
          ok = await this.notePersister({
            id: generateUuid(),
            title: `Left Reactive Note t=${checkpointSec}s`,
            body: `Attempted direct write at ${checkpointSec}s`,
            idempotencyKey: generateUuid(),
          });
        }
      } catch {
        ok = false;
      }
      if (generation !== this.runGeneration) return;
      if (leftNoteIdx >= 0) {
        const evt = this.leftState.workloadEvents[leftNoteIdx]!;
        this.leftState.workloadEvents[leftNoteIdx] = {
          ...evt,
          status: ok ? 'PASSED' : 'FAILED',
          detail: ok ? 'Saved to cloud DB' : 'Lost write (offline timeout, no IndexedDB queue)',
          latencyMs: Math.max(1, Math.round(this.now() - noteStart)),
        };
        if (!ok) this.leftState.failedActionsCount += 1;
        this.emit();
      }
    })();

    void (async () => {
      const searchStart = this.now();
      let ok = false;
      try {
        if (cond.offline) {
          throw new Error('POST /api/compute/search failed: offline');
        }
        if (this.searchFetcher) {
          await this.searchFetcher(query);
          ok = true;
        }
      } catch {
        ok = false;
      }
      if (generation !== this.runGeneration) return;
      if (leftSearchIdx >= 0) {
        const evt = this.leftState.workloadEvents[leftSearchIdx]!;
        this.leftState.workloadEvents[leftSearchIdx] = {
          ...evt,
          status: ok ? 'PASSED' : 'FAILED',
          detail: ok ? 'Server search returned' : 'Failed (server unreachable during tunnel blackout)',
          latencyMs: Math.max(1, Math.round(this.now() - searchStart)),
        };
        if (!ok) this.leftState.failedActionsCount += 1;
        this.emit();
      }
    })();

    // 2. RIGHT PANE (WebPulse Predictive Mode — IndexedDB + Gzip outbox + Web Worker search)
    const rightNoteIdx = this.rightState.workloadEvents.findIndex(
      (e) => e.atSec === checkpointSec && e.kind === 'NOTE_SAVE',
    );
    const rightSearchIdx = this.rightState.workloadEvents.findIndex(
      (e) => e.atSec === checkpointSec && e.kind === 'SEARCH_QUERY',
    );

    void (async () => {
      const noteId = generateUuid();
      const idempotencyKey = generateUuid();
      const notePayload = {
        id: noteId,
        moduleId: null,
        title: `Tunnel Field Checkpoint t=${checkpointSec}s`,
        body: `Verified offline write queued in IndexedDB during tunnel blackout at ${checkpointSec}s with Gzip compression and UUID idempotency.`,
        tags: ['arena-proof', 'gzip', 'offline-safe'],
        version: 1,
        clientUpdatedAt: new Date().toISOString(),
      };
      const rawJson = JSON.stringify(notePayload);
      const rawBytes = new TextEncoder().encode(rawJson).byteLength;
      let wireBytes = rawBytes;
      if (supportsCompressionStream()) {
        try {
          const gz = await compressGzipBytes(rawJson);
          wireBytes = gz.byteLength;
        } catch {
          wireBytes = rawBytes;
        }
      }

      await this.rightOutbox.enqueue({
        id: generateUuid(),
        idempotencyKey,
        priority: 'P0_CRITICAL',
        method: 'PUT',
        url: `/api/notes/${noteId}`,
        entityType: 'note',
        entityId: noteId,
        body: notePayload,
      });

      // Also enqueue background P1 telemetry ping
      await this.rightOutbox.enqueue({
        id: generateUuid(),
        idempotencyKey: generateUuid(),
        priority: 'P1_BACKGROUND',
        method: 'POST',
        url: '/api/telemetry/batch',
        entityType: 'telemetry',
        entityId: noteId,
        body: { checkpointSec, query },
      });

      if (generation !== this.runGeneration) return;
      this.rightState.queuedOutboxCount += 1;
      this.rightState.gzipSavedBytes += Math.max(0, rawBytes - wireBytes);
      if (rightNoteIdx >= 0) {
        const evt = this.rightState.workloadEvents[rightNoteIdx]!;
        this.rightState.workloadEvents[rightNoteIdx] = {
          ...evt,
          status: 'QUEUED',
          detail: `Queued P0 in IndexedDB (Gzip ${wireBytes}B / ${rawBytes}B) · awaiting recovery`,
          latencyMs: 1,
          compressedBytes: wireBytes,
          rawBytes,
        };
      }
      this.emit();
    })();

    void (async () => {
      const t0 = typeof performance !== 'undefined' ? performance.now() : this.now();
      try {
        this.rightComputeRouter.setNetworkState(
          evaluateArenaTimeline(this.elapsedSec, 0).offline
            ? 'OFFLINE_FIRST'
            : 'PREDICTED_DEGRADATION',
        );
        const result = await this.rightComputeRouter.search({
          query,
          limit: 10,
          offset: 0,
        });
        const elapsedMs = Math.max(
          1,
          Math.round(
            result.latencyMs > 0
              ? result.latencyMs
              : (typeof performance !== 'undefined' ? performance.now() : this.now()) - t0,
          ),
        );
        if (generation !== this.runGeneration) return;
        if (rightSearchIdx >= 0) {
          const evt = this.rightState.workloadEvents[rightSearchIdx]!;
          this.rightState.workloadEvents[rightSearchIdx] = {
            ...evt,
            status: 'PASSED',
            detail: `Web Worker found ${result.totalCount} match${result.totalCount === 1 ? '' : 'es'} offline in ${elapsedMs}ms`,
            latencyMs: elapsedMs,
          };
        }
      } catch {
        if (generation !== this.runGeneration) return;
        if (rightSearchIdx >= 0) {
          const evt = this.rightState.workloadEvents[rightSearchIdx]!;
          this.rightState.workloadEvents[rightSearchIdx] = {
            ...evt,
            status: 'FAILED',
            detail: 'Local index error',
            latencyMs: null,
          };
          this.rightState.failedActionsCount += 1;
        }
      }
      this.emit();
    })();
  }

  private async flushRightOutbox(generation: number): Promise<void> {
    const flushResult = await this.rightOutbox.flush(async (item) => {
      if (item.entityType === 'note' && item.body) {
        const rawJson = JSON.stringify(item.body);
        const compressed = supportsCompressionStream()
          ? await compressGzipBytes(rawJson).catch(() => null)
          : null;
        if (this.notePersister) {
          const persisted = await this.notePersister({
            id: String(item.body.id ?? item.entityId ?? generateUuid()),
            title: String(item.body.title ?? 'Arena Field Note'),
            body: String(item.body.body ?? ''),
            idempotencyKey: item.idempotencyKey,
            compressedBody: compressed,
          });
          return {
            ok: persisted,
            status: persisted ? 200 : 503,
          };
        }
        return { ok: true, status: 200 };
      }
      return { ok: true, status: 202 };
    });

    if (generation !== this.runGeneration) {
      return;
    }

    this.rightState.syncedOutboxCount += flushResult.succeeded;
    this.rightState.queuedOutboxCount = 0;

    this.rightState.workloadEvents = this.rightState.workloadEvents.map((evt) => {
      if (evt.kind === 'NOTE_SAVE' && evt.status === 'QUEUED') {
        return {
          ...evt,
          status: 'SYNCED',
          detail: `Gzip flushed on 5G Recovery (${evt.compressedBytes ?? 140}B wire · UUID idempotent)`,
        };
      }
      return evt;
    });
    this.emit();
  }

  private completeRun(): void {
    this.stopLoops();
    this.status = 'COMPLETED';
    this.elapsedSec = ARENA_TIMELINE_DURATION_SEC;

    const leftTotalMb = round2(this.leftState.totalBytesTransferred / (1024 * 1024));
    const rightTotalMb = round2(this.rightState.totalBytesTransferred / (1024 * 1024));
    const bandwidthSavedMb = round2(Math.max(0, leftTotalMb - rightTotalMb));
    const bandwidthSavedPct =
      leftTotalMb > 0.01
        ? round1(Math.max(0, ((leftTotalMb - rightTotalMb) / leftTotalMb) * 100))
        : 0;

    const freezeAvoided = round1(
      Math.max(0, this.leftState.freezeTimeSec - this.rightState.freezeTimeSec),
    );

    this.winnerSummary = {
      completedAt: new Date().toISOString(),
      leftFreezeSec: round1(this.leftState.freezeTimeSec),
      rightFreezeSec: round1(this.rightState.freezeTimeSec),
      freezeTimeAvoidedSec: freezeAvoided,
      leftTotalMb,
      rightTotalMb,
      bandwidthSavedPct,
      bandwidthSavedMb,
      leftFailedActions: this.leftState.failedActionsCount,
      rightFailedActions: this.rightState.failedActionsCount,
      leftRebuffers: this.leftState.rebufferCount,
      rightRebuffers: this.rightState.rebufferCount,
      predictionTriggeredAtSec: this.predictionTriggeredAtSec,
      peakRightBufferAheadSec: round1(
        Math.max(this.peakRightBufferAheadSec, this.rightState.bufferAheadSec),
      ),
      rightCompressionSavedKb: round1(this.rightState.gzipSavedBytes / 1024),
    };

    this.emit();
  }
}
