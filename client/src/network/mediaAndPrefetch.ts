import type {
  ModuleFull,
  ModuleLite,
  ModuleMediaAssets,
  MediaTier,
  NetworkState,
} from '@webpulse/shared';
import type {
  AdaptiveFetchOptions,
  AdaptiveFetchOutcome,
  CachedModuleRecord,
  PrefetchStatus,
  ResolvedMediaPlan,
  SwCacheStrategy,
  SwNetworkStateAckMessage,
  SwNetworkStateMessage,
} from './contracts';
import {
  estimateModuleRecordBytes,
  getNextModulesAfter,
  getNextSearchIndexAfter,
  toCachedModuleRecord,
  upsertCachedModulesBatch,
  type WebPulseDB,
} from './db';
import { resolveApiUrl } from './apiUrl';

export const DEFAULT_PREFETCH_CACHE_NAME = 'webpulse-api-v1';
export const DEFAULT_MEDIA_CACHE_NAME = 'webpulse-media-v1';
export const DEFAULT_PREFETCH_COUNT = 5;
export const DEFAULT_PREFETCH_MAX_CONCURRENCY = 2;
export const DEFAULT_PREFETCH_ABORT_RTT_MS = 950;
export const HD_MIN_DOWNLINK_MBPS = 2.5;

const AVERAGE_AUDIO_BYTES_PER_SEC = 8_000;

function hasMediaAssets(
  mod: ModuleFull | ModuleLite | CachedModuleRecord,
): mod is (ModuleFull | CachedModuleRecord) & { mediaAssets: ModuleMediaAssets } {
  return 'mediaAssets' in mod && mod.mediaAssets !== null;
}

function measureTranscriptBytes(
  mod: ModuleFull | ModuleLite | CachedModuleRecord,
): number {
  const text =
    'transcript' in mod
      ? mod.transcript
      : 'transcriptPreview' in mod
        ? mod.transcriptPreview
        : '';
  return new TextEncoder().encode(text).byteLength;
}

function estimateLiteAudioTranscriptBytes(
  mod: ModuleFull | ModuleLite | CachedModuleRecord,
): number {
  return (
    Math.max(1, mod.durationSec) * AVERAGE_AUDIO_BYTES_PER_SEC +
    measureTranscriptBytes(mod)
  );
}

/**
 * Resolves the active media tier from predictive network state, mode flag,
 * and active downlink speed (caps at SD 360p if DL < 2.5 Mbps).
 * Standard Reactive Mode never steps down media proactively.
 */
export function resolveMediaTier(
  state: NetworkState,
  standardReactiveMode: boolean,
  downlinkMbps?: number | null,
): MediaTier {
  if (standardReactiveMode) {
    return 'HD_1080P';
  }

  switch (state) {
    case 'OFFLINE_FIRST':
      return 'AUDIO_TRANSCRIPT_ONLY';
    case 'PREDICTED_DEGRADATION':
      return 'SD_360P';
    case 'HEALTHY':
      if (
        typeof downlinkMbps === 'number' &&
        Number.isFinite(downlinkMbps) &&
        downlinkMbps >= 0 &&
        downlinkMbps < HD_MIN_DOWNLINK_MBPS
      ) {
        return downlinkMbps < 0.3 ? 'AUDIO_TRANSCRIPT_ONLY' : 'SD_360P';
      }
      return 'HD_1080P';
  }
}

/**
 * Builds the concrete UI & playback media plan for either a full, cached, or lite module.
 */
export function resolveMediaPlan(
  mod: ModuleFull | ModuleLite | CachedModuleRecord,
  state: NetworkState,
  standardReactiveMode: boolean,
  downlinkMbps?: number | null,
): ResolvedMediaPlan {
  const tier = resolveMediaTier(state, standardReactiveMode, downlinkMbps);
  const cappedByDownlink =
    !standardReactiveMode &&
    state === 'HEALTHY' &&
    typeof downlinkMbps === 'number' &&
    Number.isFinite(downlinkMbps) &&
    downlinkMbps < HD_MIN_DOWNLINK_MBPS;

  if (!hasMediaAssets(mod)) {
    const audioUrl = 'audioUrl' in mod ? mod.audioUrl : '';
    const downgradeReason =
      tier === 'AUDIO_TRANSCRIPT_ONLY'
        ? 'Offline-first mode active: playing low-bandwidth audio stream and cached transcript.'
        : cappedByDownlink
          ? `Active downlink (${downlinkMbps.toFixed(1)} Mbps) is under ${HD_MIN_DOWNLINK_MBPS} Mbps — capped at SD 360p stream + cached transcript.`
          : tier === 'SD_360P'
            ? 'Predictive degradation active; switched to SD stream and cached transcript.'
            : 'Module summary includes audio and cached transcript assets.';

    return {
      tier,
      mediaUrl: audioUrl,
      audioUrl,
      estimatedBytes: estimateLiteAudioTranscriptBytes(mod),
      showVideoPlayer: false,
      showAudioPlayer: true,
      showTranscript: true,
      downgradeReason,
    };
  }

  const assets = mod.mediaAssets;
  const audioUrl = assets.audioUrl;

  switch (tier) {
    case 'HD_1080P':
      return {
        tier,
        mediaUrl: assets.hdVideoUrl,
        audioUrl,
        estimatedBytes: assets.hdSizeBytes,
        showVideoPlayer: true,
        showAudioPlayer: false,
        showTranscript: true,
        downgradeReason: null,
      };
    case 'SD_360P':
      return {
        tier,
        mediaUrl: assets.sdVideoUrl,
        audioUrl,
        estimatedBytes: assets.sdSizeBytes,
        showVideoPlayer: true,
        showAudioPlayer: false,
        showTranscript: true,
        downgradeReason: cappedByDownlink
          ? `Downlink ${downlinkMbps.toFixed(1)} Mbps (< ${HD_MIN_DOWNLINK_MBPS} Mbps HD threshold): proactively capped at SD 360p.`
          : 'Predictive degradation detected: proactively stepped down from HD 1080p to SD 360p.',
      };
    case 'AUDIO_TRANSCRIPT_ONLY':
      return {
        tier,
        mediaUrl: audioUrl,
        audioUrl,
        estimatedBytes: assets.audioSizeBytes + assets.transcriptSizeBytes,
        showVideoPlayer: false,
        showAudioPlayer: true,
        showTranscript: true,
        downgradeReason:
          'Offline-first mode active: switched to audio stream and cached transcript.',
      };
  }
}

/**
 * Selects the Service Worker caching strategy for API/media routes.
 */
export function selectSwCacheStrategy(
  state: NetworkState,
  standardReactiveMode: boolean,
): SwCacheStrategy {
  if (
    !standardReactiveMode &&
    (state === 'PREDICTED_DEGRADATION' || state === 'OFFLINE_FIRST')
  ) {
    return 'CacheFirst';
  }
  return 'NetworkFirst';
}

export interface SwMessageTarget {
  postMessage(message: unknown, transfer?: Transferable[]): void;
}

export interface ServiceWorkerBridgeOptions {
  target?: SwMessageTarget | null;
  now?: () => number;
  useMessageChannel?: boolean;
  onStrategyChange?: (
    strategy: SwCacheStrategy,
    ack?: SwNetworkStateAckMessage,
  ) => void;
}

function isSwAckMessage(value: unknown): value is SwNetworkStateAckMessage {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    candidate.type === 'WEBPULSE_NETWORK_STATE_ACK' &&
    (candidate.strategy === 'NetworkFirst' || candidate.strategy === 'CacheFirst')
  );
}

/**
 * Registers the custom Workbox Service Worker and pushes predictive cache strategy updates.
 */
export class ServiceWorkerBridge {
  private activeStrategy: SwCacheStrategy = 'NetworkFirst';
  private registration: ServiceWorkerRegistration | null = null;
  private injectedTarget: SwMessageTarget | null;
  private lastAck: SwNetworkStateAckMessage | null = null;
  private readonly now: () => number;
  private readonly useMessageChannel?: boolean;
  private readonly onStrategyChange?: (
    strategy: SwCacheStrategy,
    ack?: SwNetworkStateAckMessage,
  ) => void;

  constructor(options: ServiceWorkerBridgeOptions = {}) {
    this.injectedTarget = options.target ?? null;
    this.now = options.now ?? (() => Date.now());
    this.useMessageChannel = options.useMessageChannel;
    this.onStrategyChange = options.onStrategyChange;
  }

  getActiveStrategy(): SwCacheStrategy {
    return this.activeStrategy;
  }

  getLastAck(): SwNetworkStateAckMessage | null {
    return this.lastAck;
  }

  getRegistration(): ServiceWorkerRegistration | null {
    return this.registration;
  }

  setMessageTarget(target: SwMessageTarget | null): void {
    this.injectedTarget = target;
  }

  async register(swUrl = '/sw.js'): Promise<ServiceWorkerRegistration | null> {
    if (
      typeof navigator === 'undefined' ||
      !('serviceWorker' in navigator) ||
      typeof navigator.serviceWorker?.register !== 'function'
    ) {
      return null;
    }

    try {
      const registration = await navigator.serviceWorker.register(swUrl);
      this.registration = registration;
      return registration;
    } catch {
      return null;
    }
  }

  async syncNetworkState(
    state: NetworkState,
    standardReactiveMode: boolean,
    targetOverride?: SwMessageTarget | null,
  ): Promise<SwCacheStrategy> {
    const strategy = selectSwCacheStrategy(state, standardReactiveMode);
    const prevStrategy = this.activeStrategy;
    this.activeStrategy = strategy;

    const message: SwNetworkStateMessage = {
      type: 'WEBPULSE_NETWORK_STATE',
      state,
      standardReactiveMode,
      timestamp: this.now(),
    };

    const target =
      targetOverride !== undefined
        ? targetOverride
        : (this.injectedTarget ?? this.resolveBrowserTarget());

    if (target) {
      this.postStateMessage(target, message);
    }

    if (strategy !== prevStrategy) {
      this.onStrategyChange?.(strategy);
    }

    return strategy;
  }

  private resolveBrowserTarget(): SwMessageTarget | null {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      return null;
    }
    const container = navigator.serviceWorker;
    return (
      container.controller ??
      this.registration?.active ??
      this.registration?.waiting ??
      this.registration?.installing ??
      null
    );
  }

  private postStateMessage(
    target: SwMessageTarget,
    message: SwNetworkStateMessage,
  ): void {
    const isBrowserSw =
      typeof ServiceWorker !== 'undefined' && target instanceof ServiceWorker;
    const shouldAttachPort =
      this.useMessageChannel === true ||
      (this.useMessageChannel !== false &&
        typeof MessageChannel !== 'undefined' &&
        (isBrowserSw || target.postMessage.length >= 2));

    if (shouldAttachPort && typeof MessageChannel !== 'undefined') {
      const channel = new MessageChannel();
      channel.port1.onmessage = (event: MessageEvent<unknown>) => {
        if (isSwAckMessage(event.data)) {
          this.lastAck = event.data;
          this.activeStrategy = event.data.strategy;
          this.onStrategyChange?.(event.data.strategy, event.data);
        }
        channel.port1.close();
      };
      try {
        target.postMessage(message, [channel.port2]);
        return;
      } catch {
        channel.port1.close();
      }
    }

    target.postMessage(message);
  }
}

export function createServiceWorkerBridge(
  options?: ServiceWorkerBridgeOptions,
): ServiceWorkerBridge {
  return new ServiceWorkerBridge(options);
}

export interface PrefetchFetchClient {
  request<T = unknown>(
    url: string,
    opts?: AdaptiveFetchOptions,
  ): Promise<AdaptiveFetchOutcome<T>>;
}

export interface PredictivePrefetcherOptions {
  getNetworkState: () => NetworkState;
  getCurrentRttMs: () => number;
  getStandardReactiveMode: () => boolean;
  fetchClient: PrefetchFetchClient;
  db: WebPulseDB;
  upsertModules?: (
    modules: ReadonlyArray<ModuleFull | ModuleLite>,
    prefetched?: boolean,
  ) => Promise<unknown>;
  getNextModules?: (
    currentSequenceOrder: number,
    count: number,
  ) => Promise<CachedModuleRecord[]>;
  cacheName?: string;
  mediaCacheName?: string;
  prefetchCount?: number;
  maxConcurrency?: number;
  abortRttMs?: number;
  onStatusChange?: (status: PrefetchStatus) => void;
  now?: () => number;
}

type ModuleCandidate = Pick<CachedModuleRecord, 'id' | 'sequenceOrder'>;

function clonePrefetchStatus(status: PrefetchStatus): PrefetchStatus {
  return {
    ...status,
    targetModuleIds: [...status.targetModuleIds],
    prefetchedModuleIds: [...status.prefetchedModuleIds],
  };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isModuleShape(value: unknown): value is ModuleFull | ModuleLite {
  if (!isObjectRecord(value)) {
    return false;
  }
  return (
    typeof value.id === 'string' &&
    typeof value.slug === 'string' &&
    typeof value.sequenceOrder === 'number' &&
    typeof value.title === 'string'
  );
}

function extractModuleFromPayload(
  data: unknown,
): ModuleFull | ModuleLite | null {
  if (isModuleShape(data)) {
    return data;
  }
  if (isObjectRecord(data)) {
    if (isModuleShape(data.item)) {
      return data.item;
    }
    if (isModuleShape(data.module)) {
      return data.module;
    }
  }
  return null;
}

function extractModuleListFromPayload(
  data: unknown,
): Array<ModuleFull | ModuleLite> {
  if (Array.isArray(data)) {
    return data.filter(isModuleShape);
  }
  if (isObjectRecord(data) && Array.isArray(data.items)) {
    return data.items.filter(isModuleShape);
  }
  return [];
}

function getTranscriptText(mod: ModuleFull | ModuleLite): string {
  if ('transcript' in mod) {
    return mod.transcript;
  }
  return mod.transcriptPreview;
}

/**
 * Downloads the next 5 upcoming modules' metadata, full transcripts, and offline audio chunks
 * into Dexie + Service Worker Cache API with max concurrency 2 and immediate AbortController
 * cancellation when RTT/state degrades.
 */
export class PredictivePrefetcher {
  private readonly getNetworkState: () => NetworkState;
  private readonly getCurrentRttMs: () => number;
  private readonly getStandardReactiveMode: () => boolean;
  private readonly fetchClient: PrefetchFetchClient;
  private readonly db: WebPulseDB;
  private readonly customUpsertModules?: PredictivePrefetcherOptions['upsertModules'];
  private readonly customGetNextModules?: PredictivePrefetcherOptions['getNextModules'];
  private readonly cacheName: string;
  private readonly mediaCacheName: string;
  private readonly prefetchCount: number;
  private readonly maxConcurrency: number;
  private readonly abortRttMs: number;
  private readonly now: () => number;
  private readonly listeners = new Set<(status: PrefetchStatus) => void>();

  private readonly activeControllers = new Set<AbortController>();
  private runSeq = 0;
  private abortedInCurrentRun = false;

  private status: PrefetchStatus = {
    status: 'idle',
    targetModuleIds: [],
    prefetchedModuleIds: [],
    prefetchedBytes: 0,
    prefetchCount: DEFAULT_PREFETCH_COUNT,
    inFlightCount: 0,
    abortedReason: null,
    lastTriggeredAt: null,
    lastCompletedAt: null,
  };

  constructor(options: PredictivePrefetcherOptions) {
    this.getNetworkState = options.getNetworkState;
    this.getCurrentRttMs = options.getCurrentRttMs;
    this.getStandardReactiveMode = options.getStandardReactiveMode;
    this.fetchClient = options.fetchClient;
    this.db = options.db;
    this.customUpsertModules = options.upsertModules;
    this.customGetNextModules = options.getNextModules;
    this.cacheName = options.cacheName ?? DEFAULT_PREFETCH_CACHE_NAME;
    this.mediaCacheName = options.mediaCacheName ?? DEFAULT_MEDIA_CACHE_NAME;
    this.prefetchCount = Math.max(
      1,
      Math.floor(options.prefetchCount ?? DEFAULT_PREFETCH_COUNT),
    );
    this.maxConcurrency = Math.max(
      1,
      Math.floor(options.maxConcurrency ?? DEFAULT_PREFETCH_MAX_CONCURRENCY),
    );
    this.abortRttMs = options.abortRttMs ?? DEFAULT_PREFETCH_ABORT_RTT_MS;
    this.now = options.now ?? (() => Date.now());
    this.status.prefetchCount = this.prefetchCount;

    if (options.onStatusChange) {
      this.listeners.add(options.onStatusChange);
    }
  }

  getStatus(): PrefetchStatus {
    return clonePrefetchStatus(this.status);
  }

  subscribe(listener: (status: PrefetchStatus) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onNetworkMetricsUpdate(): void {
    if (
      this.status.status !== 'prefetching' &&
      this.activeControllers.size === 0
    ) {
      return;
    }
    const reason = this.detectDegradationReason();
    if (reason !== null) {
      this.triggerAbort(reason);
    }
  }

  abortIfDegraded(reason?: string): void {
    const detected = this.detectDegradationReason();
    if (reason === undefined && detected === null) {
      return;
    }
    if (
      this.status.status !== 'prefetching' &&
      this.activeControllers.size === 0
    ) {
      return;
    }
    const abortReason =
      reason ?? detected ?? 'Prefetch aborted due to network degradation';
    this.triggerAbort(abortReason);
  }

  async prefetchNextModules(
    currentSequenceOrder: number,
  ): Promise<PrefetchStatus> {
    const preflightReason = this.detectDegradationReason();
    if (preflightReason !== null) {
      this.cancelActiveControllers(preflightReason);
      this.updateStatus({
        status: 'aborted',
        targetModuleIds: [],
        prefetchedModuleIds: [],
        prefetchedBytes: 0,
        prefetchCount: this.prefetchCount,
        inFlightCount: 0,
        abortedReason: preflightReason,
        lastTriggeredAt: this.now(),
        lastCompletedAt: null,
      });
      return this.getStatus();
    }

    const runId = ++this.runSeq;
    this.cancelActiveControllers('Superseded by newer prefetch request');
    this.abortedInCurrentRun = false;

    this.updateStatus({
      status: 'prefetching',
      targetModuleIds: [],
      prefetchedModuleIds: [],
      prefetchedBytes: 0,
      prefetchCount: this.prefetchCount,
      inFlightCount: 0,
      abortedReason: null,
      lastTriggeredAt: this.now(),
      lastCompletedAt: null,
    });

    const targets = await this.resolveNextTargets(
      currentSequenceOrder,
      runId,
    );

    if (runId !== this.runSeq) {
      return this.getStatus();
    }

    if (this.abortedInCurrentRun) {
      return this.getStatus();
    }

    this.updateStatus({
      ...this.status,
      targetModuleIds: targets.map((mod) => mod.id),
    });

    if (targets.length === 0) {
      this.updateStatus({
        ...this.status,
        status: 'completed',
        inFlightCount: 0,
        lastCompletedAt: this.now(),
      });
      return this.getStatus();
    }

    const workerCount = Math.min(this.maxConcurrency, targets.length);
    let cursor = 0;

    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < targets.length) {
        if (runId !== this.runSeq || this.abortedInCurrentRun) {
          return;
        }
        const reason = this.detectDegradationReason();
        if (reason !== null) {
          this.triggerAbort(reason);
          return;
        }
        const index = cursor++;
        const mod = targets[index];
        if (!mod) {
          continue;
        }
        await this.prefetchSingleModule(mod.id, runId);
      }
    });

    await Promise.all(workers);

    if (runId !== this.runSeq) {
      return this.getStatus();
    }

    if (this.abortedInCurrentRun) {
      this.updateStatus({
        ...this.status,
        status: 'aborted',
        inFlightCount: 0,
      });
      return this.getStatus();
    }

    this.updateStatus({
      ...this.status,
      status: 'completed',
      inFlightCount: 0,
      lastCompletedAt: this.now(),
    });
    return this.getStatus();
  }

  private detectDegradationReason(): string | null {
    if (this.getStandardReactiveMode()) {
      return 'Prefetch disabled in Standard Reactive Mode';
    }
    if (this.getNetworkState() === 'OFFLINE_FIRST') {
      return 'Network transitioned to OFFLINE_FIRST';
    }
    const rttMs = this.getCurrentRttMs();
    if (rttMs > this.abortRttMs) {
      return `RTT ${rttMs}ms exceeded ${this.abortRttMs}ms abort threshold`;
    }
    return null;
  }

  private triggerAbort(reason: string): void {
    this.abortedInCurrentRun = true;
    this.cancelActiveControllers(reason);
    this.updateStatus({
      ...this.status,
      status: 'aborted',
      inFlightCount: 0,
      abortedReason: reason,
    });
  }

  private cancelActiveControllers(reason: string): void {
    const controllers = Array.from(this.activeControllers);
    this.activeControllers.clear();
    for (const controller of controllers) {
      if (!controller.signal.aborted) {
        controller.abort(reason);
      }
    }
  }

  private async resolveNextTargets(
    currentSequenceOrder: number,
    runId: number,
  ): Promise<ModuleCandidate[]> {
    const localCandidates = await this.loadNextModulesFromDb(
      currentSequenceOrder,
      this.prefetchCount,
    );
    const filteredLocal = this.selectNextTargetsSorted(
      localCandidates,
      currentSequenceOrder,
    );
    const hasSearchIndex =
      typeof this.db.searchIndex?.count === 'function' &&
      (await this.db.searchIndex.count().catch(() => 0)) > 0;
    if (filteredLocal.length >= this.prefetchCount || (hasSearchIndex && filteredLocal.length > 0)) {
      return filteredLocal;
    }

    if (runId !== this.runSeq || this.abortedInCurrentRun) {
      return filteredLocal;
    }

    const reason = this.detectDegradationReason();
    if (reason !== null) {
      this.triggerAbort(reason);
      return filteredLocal;
    }

    const controller = new AbortController();
    this.activeControllers.add(controller);
    this.incrementInFlight(runId);

    try {
      const outcome = await this.fetchClient.request<unknown>(
        `/api/modules?offset=${encodeURIComponent(String(currentSequenceOrder))}&limit=${encodeURIComponent(String(this.prefetchCount))}`,
        {
          method: 'GET',
          priority: 'P0_CRITICAL',
          signal: controller.signal,
          skipQueueOnDegraded: true,
        },
      );

      if (
        controller.signal.aborted ||
        outcome.aborted ||
        this.abortedInCurrentRun ||
        runId !== this.runSeq
      ) {
        if (runId === this.runSeq && !this.abortedInCurrentRun) {
          this.triggerAbort(
            this.detectDegradationReason() ??
              outcome.error ??
              'Prefetch catalog fallback aborted',
          );
        }
        return filteredLocal;
      }

      if (!outcome.ok || outcome.data === null) {
        const degraded = this.detectDegradationReason();
        if (degraded !== null) {
          this.triggerAbort(degraded);
        }
        return filteredLocal;
      }

      const remoteItems = extractModuleListFromPayload(outcome.data);
      const merged = this.selectNextTargetsSorted(
        [...filteredLocal, ...remoteItems],
        currentSequenceOrder,
      );
      return merged;
    } catch (error) {
      if (runId === this.runSeq && !this.abortedInCurrentRun) {
        const detected = this.detectDegradationReason();
        if (
          controller.signal.aborted ||
          detected !== null ||
          (error instanceof Error && error.name === 'AbortError')
        ) {
          this.triggerAbort(
            detected ??
              (error instanceof Error
                ? error.message
                : 'Prefetch catalog fallback aborted'),
          );
        }
      }
      return filteredLocal;
    } finally {
      this.activeControllers.delete(controller);
      this.decrementInFlight(runId);
    }
  }

  private async prefetchSingleModule(
    moduleId: string,
    runId: number,
  ): Promise<void> {
    if (runId !== this.runSeq || this.abortedInCurrentRun) {
      return;
    }

    const preTaskReason = this.detectDegradationReason();
    if (preTaskReason !== null) {
      this.triggerAbort(preTaskReason);
      return;
    }

    const controller = new AbortController();
    this.activeControllers.add(controller);
    this.incrementInFlight(runId);

    try {
      const moduleUrl = `/api/modules/${encodeURIComponent(moduleId)}`;
      const outcome = await this.fetchClient.request<unknown>(moduleUrl, {
        method: 'GET',
        priority: 'P0_CRITICAL',
        signal: controller.signal,
        skipQueueOnDegraded: true,
      });

      if (
        controller.signal.aborted ||
        outcome.aborted ||
        this.abortedInCurrentRun ||
        runId !== this.runSeq
      ) {
        if (runId === this.runSeq && !this.abortedInCurrentRun) {
          this.triggerAbort(
            this.detectDegradationReason() ??
              outcome.error ??
              'Prefetch aborted',
          );
        }
        return;
      }

      if (!outcome.ok || outcome.data === null) {
        const degraded = this.detectDegradationReason();
        if (degraded !== null) {
          this.triggerAbort(degraded);
        }
        return;
      }

      const fetchedModule = extractModuleFromPayload(outcome.data);
      if (!fetchedModule) {
        return;
      }

      const postFetchReason = this.detectDegradationReason();
      if (postFetchReason !== null) {
        this.triggerAbort(postFetchReason);
        return;
      }

      let resolvedTranscript = getTranscriptText(fetchedModule);
      let extraBytes = 0;

      // In lite mode, /api/modules/:id projects ModuleLite; fetch full compressed transcript alongside it.
      if (!('transcript' in fetchedModule) && !this.abortedInCurrentRun && runId === this.runSeq) {
        try {
          const transcriptUrl = `/api/modules/${encodeURIComponent(moduleId)}/transcript`;
          const trOutcome = await this.fetchClient.request<unknown>(transcriptUrl, {
            method: 'GET',
            priority: 'P0_CRITICAL',
            signal: controller.signal,
            skipQueueOnDegraded: true,
          });
          if (trOutcome.ok && isObjectRecord(trOutcome.data) && typeof trOutcome.data.transcript === 'string') {
            resolvedTranscript = trOutcome.data.transcript;
            extraBytes += trOutcome.rawBytes;
          }
        } catch {
          // Keep preview fallback silently if transcript sub-fetch aborts.
        }
      }

      // Warm SD/audio fallback chunk into Cache Storage in real browser contexts (without inflating failed stats on mocks).
      if (
        typeof globalThis.caches !== 'undefined' &&
        typeof navigator !== 'undefined' &&
        'serviceWorker' in navigator &&
        !this.abortedInCurrentRun &&
        this.detectDegradationReason() === null
      ) {
        try {
          const mediaCache = await globalThis.caches.open(this.mediaCacheName);
          const audioChunkUrl = resolveApiUrl(
            `/api/media/${encodeURIComponent(moduleId)}?tier=audio&seg=0`,
          );
          const cachedAudio = await mediaCache.match(audioChunkUrl);
          if (!cachedAudio) {
            const mediaRes = await globalThis.fetch(audioChunkUrl, {
              method: 'GET',
              signal: controller.signal,
            });
            if (mediaRes.ok) {
              const len = Number(mediaRes.headers.get('content-length') ?? 0);
              if (Number.isFinite(len) && len > 0) {
                extraBytes += len;
              }
              await mediaCache.put(audioChunkUrl, mediaRes);
            }
          }
        } catch {
          // Ignore non-browser or aborted media pre-warm cleanly.
        }
      }

      const moduleBytes = Math.max(
        outcome.rawBytes + extraBytes,
        estimateModuleRecordBytes({
          id: fetchedModule.id,
          title: fetchedModule.title,
          summary: fetchedModule.summary,
          transcript: resolvedTranscript,
          tags: fetchedModule.tags,
          metadata: 'metadata' in fetchedModule ? fetchedModule.metadata : null,
          mediaAssets: 'mediaAssets' in fetchedModule ? fetchedModule.mediaAssets : null,
        }) + extraBytes,
      );

      await this.persistPrefetchedModule(fetchedModule, resolvedTranscript, moduleBytes);
      await this.writeModuleToCacheApi(moduleId, fetchedModule, resolvedTranscript);

      if (runId === this.runSeq && !this.abortedInCurrentRun) {
        const alreadyListed = this.status.prefetchedModuleIds.includes(fetchedModule.id);
        if (!alreadyListed) {
          this.updateStatus({
            ...this.status,
            prefetchedModuleIds: [
              ...this.status.prefetchedModuleIds,
              fetchedModule.id,
            ],
            prefetchedBytes: this.status.prefetchedBytes + moduleBytes,
          });
        }
      }
    } catch (error) {
      if (runId === this.runSeq && !this.abortedInCurrentRun) {
        const detected = this.detectDegradationReason();
        if (
          controller.signal.aborted ||
          detected !== null ||
          (error instanceof Error && error.name === 'AbortError')
        ) {
          this.triggerAbort(
            detected ??
              (error instanceof Error ? error.message : 'Prefetch aborted'),
          );
        }
      }
    } finally {
      this.activeControllers.delete(controller);
      this.decrementInFlight(runId);
    }
  }

  private async loadNextModulesFromDb(
    currentSequenceOrder: number,
    count: number,
  ): Promise<ModuleCandidate[]> {
    if (this.customGetNextModules) {
      return this.customGetNextModules(currentSequenceOrder, count);
    }

    const candidateWindow = Math.max(count * 4, 20);
    if (typeof this.db.searchIndex?.where === 'function') {
      const indexMatches = await getNextSearchIndexAfter(
        currentSequenceOrder,
        candidateWindow,
        this.db,
      );
      if (indexMatches.length > 0) {
        const existingModules = await this.db.modules.bulkGet(
          indexMatches.map((m) => m.id),
        );
        const uncached = indexMatches.filter((_, idx) => {
          const cached = existingModules[idx];
          return !cached || (!cached.prefetched && !cached.hasFullDetail);
        });
        return uncached.slice(0, count);
      }
    }

    if (typeof this.db.modules.where === 'function') {
      const modMatches = await getNextModulesAfter(
        currentSequenceOrder,
        candidateWindow,
        this.db,
      );
      return modMatches.filter((m) => !m.prefetched).slice(0, count);
    }
    const all = await this.db.modules.toArray();
    return all
      .filter((mod) => mod.sequenceOrder > currentSequenceOrder && !mod.prefetched)
      .sort((a, b) => a.sequenceOrder - b.sequenceOrder)
      .slice(0, count);
  }

  private async persistPrefetchedModule(
    mod: ModuleFull | ModuleLite,
    resolvedTranscript?: string,
    cachedBytes?: number,
  ): Promise<void> {
    if (this.customUpsertModules) {
      await this.customUpsertModules([mod], true);
      return;
    }

    const enrichedMod: ModuleFull | ModuleLite =
      !('transcript' in mod) &&
      resolvedTranscript &&
      resolvedTranscript.length > mod.transcriptPreview.length
        ? { ...mod, transcriptPreview: resolvedTranscript }
        : mod;

    if (typeof this.db.transaction === 'function') {
      await upsertCachedModulesBatch([enrichedMod], {
        prefetched: true,
        cachedBytes,
        db: this.db,
      });
      return;
    }
    const existing = await this.db.modules.get(mod.id);
    const record = toCachedModuleRecord(enrichedMod, {
      prefetched: true,
      cachedBytes,
      existing,
    });
    await this.db.modules.put(record);
  }

  private async writeModuleToCacheApi(
    moduleId: string,
    mod: ModuleFull | ModuleLite,
    resolvedTranscript?: string,
  ): Promise<void> {
    if (
      typeof globalThis.caches === 'undefined' ||
      typeof globalThis.Response === 'undefined'
    ) {
      return;
    }

    try {
      const cache = await globalThis.caches.open(this.cacheName);
      const modulePath = resolveApiUrl(
        `/api/modules/${encodeURIComponent(moduleId)}`,
      );
      const jsonResponse = new globalThis.Response(JSON.stringify(mod), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'X-WebPulse-Prefetched': 'true',
        },
      });
      await cache.put(modulePath, jsonResponse);

      const transcriptText = resolvedTranscript || getTranscriptText(mod);
      if (transcriptText.length > 0) {
        const transcriptPath = resolveApiUrl(
          `/api/modules/${encodeURIComponent(moduleId)}/transcript`,
        );
        const transcriptResponse = new globalThis.Response(transcriptText, {
          status: 200,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'X-WebPulse-Prefetched': 'true',
          },
        });
        await cache.put(transcriptPath, transcriptResponse);
      }
    } catch {
      // Ignore Cache API quota or test-stub failures gracefully; Dexie holds authoritative state.
    }
  }

  private selectNextTargetsSorted(
    candidates: ReadonlyArray<ModuleCandidate>,
    currentSequenceOrder: number,
  ): ModuleCandidate[] {
    const byId = new Map<string, ModuleCandidate>();
    for (const candidate of candidates) {
      if (candidate.sequenceOrder > currentSequenceOrder) {
        byId.set(candidate.id, candidate);
      }
    }
    return Array.from(byId.values())
      .sort((a, b) => a.sequenceOrder - b.sequenceOrder)
      .slice(0, this.prefetchCount);
  }

  private incrementInFlight(runId: number): void {
    if (runId !== this.runSeq) {
      return;
    }
    this.updateStatus({
      ...this.status,
      inFlightCount: this.status.inFlightCount + 1,
    });
  }

  private decrementInFlight(runId: number): void {
    if (runId !== this.runSeq) {
      return;
    }
    if (this.abortedInCurrentRun) {
      this.status = {
        ...this.status,
        inFlightCount: Math.max(0, this.status.inFlightCount - 1),
      };
      return;
    }
    this.updateStatus({
      ...this.status,
      inFlightCount: Math.max(0, this.status.inFlightCount - 1),
    });
  }

  private updateStatus(nextStatus: PrefetchStatus): void {
    this.status = clonePrefetchStatus(nextStatus);
    const snapshot = this.getStatus();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}

export function createPredictivePrefetcher(
  options: PredictivePrefetcherOptions,
): PredictivePrefetcher {
  return new PredictivePrefetcher(options);
}
