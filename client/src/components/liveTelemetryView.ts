import type { NetworkState, ProbeSample } from '@webpulse/shared';
import type { ArenaEngineSnapshot } from '../arena/arenaRunner';
import type { NetworkContextValue } from '../network/NetworkProvider';
import { HD_MIN_DOWNLINK_MBPS } from '../network/mediaAndPrefetch';

export type AdaptationRailTone = 'neutral' | 'amber' | 'cyan' | 'emerald';

export interface AdaptationRailModule {
  id: 'prefetch' | 'outbox' | 'sync' | 'media' | 'compression' | 'cache' | 'worker';
  step: string;
  label: string;
  metric: string;
  active: boolean;
  tone: AdaptationRailTone;
  detail: string;
}

export interface UnifiedTelemetryView {
  source: 'workspace' | 'arena';
  state: NetworkState;
  standardReactiveMode: boolean;
  countdownSec: number | null;
  rttMs: number;
  slopeMsPerSec: number;
  jitterMs: number;
  windowSize: number;
  downlinkMbps: number | null;
  journeyLabel: string | null;
  tunnelPhase: string;
  journeyElapsedSec: number;
  journeyDurationSec: number;
  swStrategyLabel: string;
  computeLatencyText: string;
  cachedLabel: string;
  outboxLabel: string;
  bytesSavedLabel: string;
  samples: readonly ProbeSample[];
  inspectorLogs: readonly string[];
  railModules: readonly AdaptationRailModule[];
}

function formatWorkspaceMediaLabel(tier: string): string {
  switch (tier) {
    case 'HD_1080P':
      return '1080p HD';
    case 'SD_360P':
      return '360p SD';
    default:
      return 'Audio + Text';
  }
}

function formatArenaMediaLabel(tier: string): string {
  switch (tier) {
    case 'HD_1080P':
      return '720p HD';
    case 'SD_360P':
      return '360p SD';
    case 'LOW_144P':
      return '144p Low';
    default:
      return '144p + Audio';
  }
}

function formatSyncLabel(mode: string, intervalMs: number | null): string {
  if (mode === 'PAUSED' || intervalMs === null) {
    return 'Paused';
  }
  const sec = Math.max(1, Math.round(intervalMs / 1000));
  return mode === 'BATCHED_15S'
    ? `${sec}s Batch`
    : mode === 'REACTIVE_FIXED'
      ? `${sec}s Fixed`
      : `${sec}s`;
}

export function buildWorkspaceTelemetryView(
  ctx: NetworkContextValue,
  workspaceInfo: {
    cachedModulesCount: number;
    cachedModulesBytes: number;
    searchIndexCount: number;
  },
): UnifiedTelemetryView {
  const {
    runtime,
    prediction,
    prefetchStatus,
    outboxStats,
    syncStatus,
    mediaTier,
    fetchStats,
    computeState,
    standardReactiveMode,
    swStrategy,
    chaosProfile,
    tunnelPhase,
    journeyElapsedSec,
  } = ctx;

  const isPredicted = prediction.state === 'PREDICTED_DEGRADATION';
  const isOffline = prediction.state === 'OFFLINE_FIRST';
  const countdownSec =
    prediction.predictedDegradeInSec !== null
      ? Math.max(1, Math.round(prediction.predictedDegradeInSec))
      : isPredicted
        ? 15
        : null;

  const catalogTotal = Math.max(500, workspaceInfo.searchIndexCount || 500);
  const cachedKb = (workspaceInfo.cachedModulesBytes / 1024).toFixed(1);
  const savedKb = (fetchStats.bytesSavedTotal / 1024).toFixed(1);
  const isLite = !standardReactiveMode && prediction.state !== 'HEALTHY';
  const isPrefetching = prefetchStatus.status === 'prefetching';
  const prefetchedDelta = prefetchStatus.prefetchedModuleIds.length;
  const dlCapped =
    !standardReactiveMode &&
    prediction.state === 'HEALTHY' &&
    prediction.downlinkMbps !== null &&
    prediction.downlinkMbps < HD_MIN_DOWNLINK_MBPS;

  const roundedSearchMs =
    computeState.lastLatencyMs !== null
      ? Math.max(1, Math.round(computeState.lastLatencyMs))
      : null;

  const computeLatencyText =
    computeState.lastExecutionLocation !== null && roundedSearchMs !== null
      ? computeState.lastExecutionLocation === computeState.activeLocation
        ? `Last search in ${roundedSearchMs}ms`
        : computeState.activeLocation === 'CLIENT_WORKER'
          ? `Worker ready (last cloud ${roundedSearchMs}ms)`
          : `Cloud active (last worker ${roundedSearchMs}ms)`
      : computeState.activeLocation === 'CLIENT_WORKER'
        ? 'Local worker armed'
        : 'Cloud ready';

  const mediaActive = mediaTier !== 'HD_1080P';
  const mediaTone: AdaptationRailTone =
    mediaTier === 'AUDIO_TRANSCRIPT_ONLY'
      ? 'cyan'
      : mediaTier === 'SD_360P'
        ? 'amber'
        : 'neutral';

  const workerActive = computeState.activeLocation === 'CLIENT_WORKER';
  const outboxPending = outboxStats.pendingP0 + outboxStats.pendingP1;
  const outboxActive = outboxPending > 0 || outboxStats.flushedCount > 0;
  const syncActive =
    syncStatus.scheduleMode === 'BATCHED_15S' ||
    syncStatus.scheduleMode === 'PAUSED' ||
    syncStatus.isSyncing;
  const prefetchActive = isPrefetching || prefetchedDelta > 0;
  const cacheActive = swStrategy === 'CacheFirst';
  const compressActive = isLite || fetchStats.compressedRequestsCount > 0;

  const railModules: AdaptationRailModule[] = [
    {
      id: 'prefetch',
      step: '01',
      label: 'Prefetch',
      metric: `${workspaceInfo.cachedModulesCount}/${catalogTotal}`,
      active: prefetchActive,
      tone: isPrefetching ? 'amber' : prefetchedDelta > 0 ? 'emerald' : 'neutral',
      detail: `${cachedKb} KB offline · +${prefetchedDelta} pre-cached`,
    },
    {
      id: 'outbox',
      step: '02',
      label: 'Outbox',
      metric: `P0:${outboxStats.pendingP0} P1:${outboxStats.pendingP1}`,
      active: outboxActive,
      tone: outboxPending > 0 ? 'amber' : outboxStats.flushedCount > 0 ? 'emerald' : 'neutral',
      detail: `Flushed ${outboxStats.flushedCount} · Dedup ${outboxStats.deduplicatedCount}`,
    },
    {
      id: 'sync',
      step: '03',
      label: 'Sync',
      metric: formatSyncLabel(syncStatus.scheduleMode, syncStatus.intervalMs),
      active: syncActive,
      tone: isOffline ? 'cyan' : isPredicted ? 'amber' : 'neutral',
      detail: `${syncStatus.recoveryFlushesCompleted} recovery flushes`,
    },
    {
      id: 'media',
      step: '04',
      label: 'Media',
      metric: formatWorkspaceMediaLabel(mediaTier),
      active: mediaActive || dlCapped,
      tone: mediaTone,
      detail: dlCapped ? 'Downlink < 2.5 Mbps cap' : 'Adaptive bitrate step-down',
    },
    {
      id: 'compression',
      step: '05',
      label: 'Gzip',
      metric: compressActive ? `${savedKb} KB` : 'Std JSON',
      active: compressActive,
      tone: isLite ? 'amber' : fetchStats.compressedRequestsCount > 0 ? 'emerald' : 'neutral',
      detail: `${fetchStats.compressedRequestsCount} gzipped payloads`,
    },
    {
      id: 'cache',
      step: '06',
      label: 'Cache',
      metric: swStrategy === 'CacheFirst' ? 'CacheFirst' : 'NetFirst',
      active: cacheActive,
      tone: cacheActive ? 'cyan' : 'neutral',
      detail: `Workbox route strategy: ${swStrategy}`,
    },
    {
      id: 'worker',
      step: '07',
      label: 'Worker',
      metric: workerActive
        ? `Local${roundedSearchMs !== null ? ` · ${roundedSearchMs}ms` : ''}`
        : `Cloud${roundedSearchMs !== null ? ` · ${roundedSearchMs}ms` : ''}`,
      active: workerActive,
      tone: workerActive ? 'cyan' : 'neutral',
      detail: computeLatencyText,
    },
  ];

  const samples = runtime.predictor.getSamples();
  const inspectorLogs = [
    `[PREDICTOR] state=${prediction.state} rtt=${Math.round(prediction.rttMs)}ms slope=${prediction.slopeMsPerSec.toFixed(1)}ms/s window=${prediction.windowSize}/8`,
    `[PREFETCH] cached=${workspaceInfo.cachedModulesCount}/${catalogTotal} (${cachedKb} KB) status=${prefetchStatus.status}`,
    `[OUTBOX] P0=${outboxStats.pendingP0} P1=${outboxStats.pendingP1} flushed=${outboxStats.flushedCount} dedup=${outboxStats.deduplicatedCount}`,
    `[COMPRESSION] mode=${isLite ? 'Gzip + Lite DTO' : 'Standard'} bytes_saved=${savedKb}KB requests=${fetchStats.compressedRequestsCount}`,
    `[COMPUTE] router=${computeState.activeLocation} ${computeLatencyText} sw=${swStrategy}`,
  ];

  return {
    source: 'workspace',
    state: prediction.state,
    standardReactiveMode,
    countdownSec,
    rttMs: prediction.rttMs,
    slopeMsPerSec: prediction.slopeMsPerSec,
    jitterMs: prediction.jitterMs,
    windowSize: prediction.windowSize,
    downlinkMbps: prediction.downlinkMbps,
    journeyLabel:
      chaosProfile === 'TRAIN_TUNNEL_45S'
        ? `${Math.min(45, journeyElapsedSec).toFixed(1)}s/45s`
        : null,
    tunnelPhase,
    journeyElapsedSec,
    journeyDurationSec: 45,
    swStrategyLabel: swStrategy,
    computeLatencyText,
    cachedLabel: `${workspaceInfo.cachedModulesCount}/${catalogTotal}`,
    outboxLabel: `P0: ${outboxStats.pendingP0} · P1: ${outboxStats.pendingP1}`,
    bytesSavedLabel: `${savedKb} KB`,
    samples,
    inspectorLogs,
    railModules,
  };
}

export function buildArenaTelemetryView(snapshot: ArenaEngineSnapshot): UnifiedTelemetryView {
  const right = snapshot.right;
  const pt = snapshot.timelinePoint;
  const isPredicted = snapshot.predictionState === 'PREDICTED_DEGRADATION';
  const isOffline = pt.offline || snapshot.predictionState === 'OFFLINE_FIRST';
  const countdownSec =
    snapshot.predictedDegradeInSec !== null
      ? Math.max(1, Math.round(snapshot.predictedDegradeInSec))
      : isPredicted
        ? 15
        : null;

  const searchEvents = right.workloadEvents.filter((e) => e.kind === 'SEARCH_QUERY');
  const noteEvents = right.workloadEvents.filter((e) => e.kind === 'NOTE_SAVE');
  const lastSearch = [...searchEvents].reverse().find((e) => e.latencyMs !== null);
  const workerActive = isPredicted || isOffline || searchEvents.some((e) => e.status === 'PASSED');

  const gzipSavedKb = (right.gzipSavedBytes / 1024).toFixed(1);
  const swCacheFirst = isPredicted || isOffline;
  const mediaStepped = right.activeTier !== 'HD_1080P';
  const syncRecoveryOrBatch =
    isOffline ||
    isPredicted ||
    noteEvents.some((e) => e.status === 'SYNCED');

  const railModules: AdaptationRailModule[] = [
    {
      id: 'prefetch',
      step: '01',
      label: 'Prefetch',
      metric: `${right.bufferAheadSec.toFixed(1)}s`,
      active: right.prefetchActive || right.bufferAheadSec >= 8,
      tone: right.prefetchActive
        ? 'amber'
        : right.bufferAheadSec >= 10
          ? 'cyan'
          : 'neutral',
      detail: `${right.downloadedChunkCount} chunks buffered ahead`,
    },
    {
      id: 'outbox',
      step: '02',
      label: 'Outbox',
      metric: `Q:${right.queuedOutboxCount} S:${right.syncedOutboxCount}`,
      active: right.queuedOutboxCount > 0 || right.syncedOutboxCount > 0,
      tone:
        right.queuedOutboxCount > 0
          ? 'amber'
          : right.syncedOutboxCount > 0
            ? 'emerald'
            : 'neutral',
      detail: `${right.queuedOutboxCount} queued · ${right.syncedOutboxCount} synced`,
    },
    {
      id: 'sync',
      step: '03',
      label: 'Sync',
      metric: isOffline ? 'Paused' : isPredicted ? '15s Batch' : right.syncedOutboxCount > 0 ? 'Flushed' : '3s',
      active: syncRecoveryOrBatch,
      tone: isOffline
        ? 'cyan'
        : isPredicted
          ? 'amber'
          : right.syncedOutboxCount > 0
            ? 'emerald'
            : 'neutral',
      detail: isOffline ? 'Waits for 5G exit at 40s' : 'Idempotent recovery flush armed',
    },
    {
      id: 'media',
      step: '04',
      label: 'Media',
      metric: formatArenaMediaLabel(right.activeTier),
      active: mediaStepped,
      tone:
        right.activeTier === 'LOW_144P' || right.activeTier === 'AUDIO_CAPTIONS'
          ? 'cyan'
          : right.activeTier === 'SD_360P'
            ? 'amber'
            : 'neutral',
      detail: `${(right.totalBytesTransferred / (1024 * 1024)).toFixed(2)} MB transferred`,
    },
    {
      id: 'compression',
      step: '05',
      label: 'Gzip',
      metric: right.gzipSavedBytes > 0 ? `${gzipSavedKb} KB` : isPredicted || isOffline ? 'Gzip On' : 'Std JSON',
      active: isPredicted || isOffline || right.gzipSavedBytes > 0,
      tone: right.gzipSavedBytes > 0 ? 'emerald' : isPredicted ? 'amber' : 'neutral',
      detail: `CompressionStream gzip active on writes`,
    },
    {
      id: 'cache',
      step: '06',
      label: 'Cache',
      metric: swCacheFirst ? 'CacheFirst' : 'NetFirst',
      active: swCacheFirst,
      tone: swCacheFirst ? 'cyan' : 'neutral',
      detail: `Cache policy mirrors tunnel state`,
    },
    {
      id: 'worker',
      step: '07',
      label: 'Worker',
      metric: lastSearch?.latencyMs !== null && lastSearch?.latencyMs !== undefined
        ? `${Math.max(1, Math.round(lastSearch.latencyMs))}ms`
        : workerActive
          ? 'Local'
          : 'Cloud',
      active: workerActive,
      tone: workerActive ? 'cyan' : 'neutral',
      detail: lastSearch ? lastSearch.detail : 'Web Worker standby',
    },
  ];

  // Construct trailing 8 synthetic timeline samples matching elapsedSec for Telemetry Inspector chart
  const baseTs = Date.now();
  const samples: ProbeSample[] = [];
  for (let i = 7; i >= 0; i--) {
    const sampleSec = Math.max(0, snapshot.elapsedSec - i * 1.5);
    const ratio = sampleSec >= 25 && sampleSec < 40 ? 1100 : sampleSec >= 10 && sampleSec < 25 ? 60 + ((sampleSec - 10) / 15) * 890 : 50;
    samples.push({
      timestamp: baseTs - i * 1500,
      rttMs: Math.round(ratio),
      ok: !(sampleSec >= 25 && sampleSec < 40),
      downlinkMbps: pt.bandwidthMbps,
      effectiveType: pt.bandwidthMbps >= 5 ? '4g' : '3g',
    });
  }

  const inspectorLogs = [
    `[TIMELINE] t=${snapshot.elapsedSec.toFixed(1)}s/50.0s phase=${pt.phase} state=${snapshot.predictionState} slope=${snapshot.rttSlopeMsPerSec.toFixed(1)}ms/s`,
    `[LEFT:STANDARD] tier=${snapshot.left.activeTier} freeze=${snapshot.left.freezeTimeSec.toFixed(1)}s stalls=${snapshot.left.rebufferCount} mb=${(snapshot.left.totalBytesTransferred / (1024 * 1024)).toFixed(2)}`,
    `[RIGHT:WEBPULSE] tier=${right.activeTier} freeze=${right.freezeTimeSec.toFixed(1)}s buffer=${right.bufferAheadSec.toFixed(1)}s mb=${(right.totalBytesTransferred / (1024 * 1024)).toFixed(2)}`,
    ...right.workloadEvents.map(
      (evt) => `[TASK:${evt.id}] ${evt.label} -> ${evt.status} (${evt.detail})`,
    ),
  ];

  return {
    source: 'arena',
    state: isOffline ? 'OFFLINE_FIRST' : snapshot.predictionState,
    standardReactiveMode: false,
    countdownSec,
    rttMs: pt.offline ? 1200 : pt.rttMs,
    slopeMsPerSec: snapshot.rttSlopeMsPerSec,
    jitterMs: pt.phase === 'AUTO_DEGRADING_RAMP' ? 42 : 4,
    windowSize: 8,
    downlinkMbps: pt.bandwidthMbps,
    journeyLabel: `${snapshot.elapsedSec.toFixed(1)}s/50s`,
    tunnelPhase: pt.phase,
    journeyElapsedSec: snapshot.elapsedSec,
    journeyDurationSec: 50,
    swStrategyLabel: swCacheFirst ? 'CacheFirst' : 'NetworkFirst',
    computeLatencyText:
      lastSearch?.latencyMs != null
        ? `Last search in ${Math.max(1, Math.round(lastSearch.latencyMs))}ms`
        : workerActive
          ? 'Local Worker ready'
          : 'Cloud ready',
    cachedLabel: `${right.downloadedChunkCount} chunks`,
    outboxLabel: `Queued ${right.queuedOutboxCount} · Synced ${right.syncedOutboxCount}`,
    bytesSavedLabel: `${gzipSavedKb} KB`,
    samples,
    inspectorLogs,
    railModules,
  };
}
