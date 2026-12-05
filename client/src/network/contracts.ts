import type {
  ComputeLocation,
  MediaTier,
  ModuleDifficulty,
  ModuleMediaAssets,
  ModuleVerboseMetadata,
  NetworkMode,
  NetworkState,
  Note,
  OutboxItem,
  RequestPriority,
  SearchComputeRequest,
  SearchComputeResponse,
  TelemetryEvent,
} from '@webpulse/shared';

export interface ModuleSearchIndexRecord {
  id: string;
  slug: string;
  sequenceOrder: number;
  title: string;
  summary: string;
  category: string;
  difficulty: ModuleDifficulty;
  durationSec: number;
  tags: string[];
  audioUrl: string;
  updatedAt: string;
}

export interface CachedModuleRecord {
  id: string;
  slug: string;
  sequenceOrder: number;
  title: string;
  summary: string;
  category: string;
  difficulty: ModuleDifficulty;
  durationSec: number;
  tags: string[];
  audioUrl: string;
  transcript: string;
  mediaAssets: ModuleMediaAssets | null;
  metadata: ModuleVerboseMetadata | null;
  hasFullDetail: boolean;
  prefetched: boolean;
  cachedBytes?: number;
  cachedAt: number;
  updatedAt: string;
}

export interface LocalNoteRecord extends Note {
  syncStatus: 'synced' | 'queued' | 'syncing' | 'failed';
  pendingOp: 'upsert' | 'delete' | null;
  deletedAt: number | null;
  idempotencyKey: string | null;
}

export interface WorkspaceSnapshotRecord {
  key: string;
  activeModuleId: string | null;
  networkState: NetworkState;
  mediaTier: MediaTier;
  searchQuery: string;
  pendingOutboxCount: number;
  capturedAt: number;
}

export interface BufferedTelemetryRecord {
  id: string;
  event: TelemetryEvent;
  recordedAt: string;
  sent: 0 | 1;
}

export interface OutboxEnqueueInput {
  id?: string;
  idempotencyKey?: string;
  priority: RequestPriority;
  method: OutboxItem['method'];
  url: string;
  body: Record<string, unknown> | null;
  headers?: Record<string, string>;
  entityType: OutboxItem['entityType'];
  entityId?: string | null;
  ownerTabId?: string | null;
}

export interface OutboxStats {
  total: number;
  pendingP0: number;
  pendingP1: number;
  inFlight: number;
  failed: number;
  flushedCount: number;
  deduplicatedCount: number;
}

export interface OutboxDeliveryResult {
  ok: boolean;
  status: number;
  deduplicated?: boolean;
  retryable?: boolean;
  error?: string;
}

export interface OutboxFlushResult {
  attempted: number;
  succeeded: number;
  deduplicated: number;
  requeued: number;
  failedPermanently: number;
  deferredByBackoff: number;
  skippedBecauseOffline: boolean;
}

export type AdaptiveHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface AdaptiveFetchOptions {
  method?: AdaptiveHttpMethod;
  headers?: Record<string, string>;
  body?: Record<string, unknown> | string | null;
  signal?: AbortSignal;
  priority?: RequestPriority;
  timeoutMs?: number;
  entityType?: OutboxItem['entityType'];
  entityId?: string | null;
  idempotencyKey?: string;
  compressBody?: boolean;
  skipQueueOnDegraded?: boolean;
}

export interface AdaptiveFetchOutcome<T = unknown> {
  ok: boolean;
  status: number;
  queued: boolean;
  idempotencyKey: string | null;
  aborted: boolean;
  fromCache: boolean;
  networkMode: NetworkMode;
  compressed: boolean;
  rawBytes: number;
  wireBytes: number;
  bytesSaved: number;
  latencyMs: number;
  data: T | null;
  response: Response | null;
  error: string | null;
}

export interface NetworkTelemetryStats {
  totalRequestsCount: number;
  failedRequestsCount: number;
  queuedRequestsCount: number;
  compressedRequestsCount: number;
  liteModeRequestsCount: number;
  rawBytesTotal: number;
  wireBytesTotal: number;
  bytesSavedTotal: number;
  uiFreezeTimeMs: number;
  dataLostCount: number;
  lastUpdatedAt: number;
}

export type SyncScheduleMode = 'FAST_3S' | 'BATCHED_15S' | 'PAUSED' | 'REACTIVE_FIXED';

export interface SyncStatus {
  networkState: NetworkState;
  standardReactiveMode: boolean;
  scheduleMode: SyncScheduleMode;
  intervalMs: number | null;
  paused: boolean;
  isSyncing: boolean;
  lastSyncAt: number | null;
  nextSyncAt: number | null;
  lastError: string | null;
  recoveryFlushesCompleted: number;
  outboxStats: OutboxStats;
}

export type SearchWorkerRequestMessage =
  | {
      type: 'SEARCH_MODULES';
      requestId: string;
      payload: SearchComputeRequest;
      dbName?: string;
    }
  | {
      type: 'WARMUP_INDEX';
      requestId: string;
      dbName?: string;
      forceRefresh?: boolean;
    };

export type SearchWorkerResponseMessage =
  | {
      type: 'SEARCH_RESULT';
      requestId: string;
      payload: SearchComputeResponse;
    }
  | {
      type: 'WARMUP_OK';
      requestId: string;
      count: number;
    }
  | {
      type: 'SEARCH_ERROR';
      requestId: string;
      error: string;
    };

export interface ComputeRouterState {
  activeLocation: ComputeLocation;
  lastExecutionLocation: ComputeLocation | null;
  lastLatencyMs: number | null;
  lastQuery: string;
  totalQueries: number;
  serverQueries: number;
  workerQueries: number;
  fallbackQueries: number;
}

export interface ResolvedMediaPlan {
  tier: MediaTier;
  mediaUrl: string;
  audioUrl: string;
  estimatedBytes: number;
  showVideoPlayer: boolean;
  showAudioPlayer: boolean;
  showTranscript: boolean;
  downgradeReason: string | null;
}

export interface PrefetchStatus {
  status: 'idle' | 'prefetching' | 'completed' | 'aborted';
  targetModuleIds: string[];
  prefetchedModuleIds: string[];
  prefetchedBytes: number;
  prefetchCount: number;
  inFlightCount: number;
  abortedReason: string | null;
  lastTriggeredAt: number | null;
  lastCompletedAt: number | null;
}

export type SwCacheStrategy = 'NetworkFirst' | 'CacheFirst';

export interface SwNetworkStateMessage {
  type: 'WEBPULSE_NETWORK_STATE';
  state: NetworkState;
  standardReactiveMode: boolean;
  timestamp: number;
}

export interface SwNetworkStateAckMessage {
  type: 'WEBPULSE_NETWORK_STATE_ACK';
  strategy: SwCacheStrategy;
  state: NetworkState;
  standardReactiveMode: boolean;
}
