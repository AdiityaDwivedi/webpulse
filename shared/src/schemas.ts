import { z } from 'zod';

// ============================================================================
// Network & Predictive State Machine Contracts
// ============================================================================

export const NetworkState = z.enum([
  'HEALTHY',
  'PREDICTED_DEGRADATION',
  'OFFLINE_FIRST',
]);
export type NetworkState = z.infer<typeof NetworkState>;
export const NetworkStateSchema = NetworkState;

export const RequestPriority = z.enum(['P0_CRITICAL', 'P1_BACKGROUND']);
export type RequestPriority = z.infer<typeof RequestPriority>;
export const RequestPrioritySchema = RequestPriority;

export const MediaTier = z.enum([
  'HD_1080P',
  'SD_360P',
  'AUDIO_TRANSCRIPT_ONLY',
]);
export type MediaTier = z.infer<typeof MediaTier>;
export const MediaTierSchema = MediaTier;

export const ComputeLocation = z.enum(['SERVER', 'CLIENT_WORKER']);
export type ComputeLocation = z.infer<typeof ComputeLocation>;
export const ComputeLocationSchema = ComputeLocation;

export const NetworkMode = z.enum(['standard', 'lite']);
export type NetworkMode = z.infer<typeof NetworkMode>;
export const NetworkModeSchema = NetworkMode;

export const ExecutionMode = z.enum(['PREDICTIVE', 'REACTIVE']);
export type ExecutionMode = z.infer<typeof ExecutionMode>;
export const ExecutionModeSchema = ExecutionMode;

export const ProbeSample = z.object({
  timestamp: z.number().nonnegative(),
  rttMs: z.number().nonnegative(),
  ok: z.boolean(),
  downlinkMbps: z.number().nonnegative().nullable(),
  effectiveType: z.string().nullable(),
});
export type ProbeSample = z.infer<typeof ProbeSample>;
export const ProbeSampleSchema = ProbeSample;

export const PredictionSnapshot = z.object({
  state: NetworkState,
  rttMs: z.number().nonnegative(),
  slopeMsPerSec: z.number(),
  jitterMs: z.number().nonnegative(),
  jitterAcceleration: z.number(),
  predictedDegradeInSec: z.number().nonnegative().nullable(),
  consecutiveFailures: z.number().int().nonnegative(),
  downlinkMbps: z.number().nonnegative().nullable(),
  effectiveType: z.string().nullable(),
  windowSize: z.number().int().nonnegative(),
  updatedAt: z.number().nonnegative(),
});
export type PredictionSnapshot = z.infer<typeof PredictionSnapshot>;
export const PredictionSnapshotSchema = PredictionSnapshot;

// ============================================================================
// Module Contracts (Full vs Lite DTO)
// ============================================================================

export const ModuleDifficulty = z.enum([
  'Beginner',
  'Intermediate',
  'Advanced',
]);
export type ModuleDifficulty = z.infer<typeof ModuleDifficulty>;
export const ModuleDifficultySchema = ModuleDifficulty;

export const ModuleMediaAssets = z.object({
  hdVideoUrl: z.string(),
  sdVideoUrl: z.string(),
  audioUrl: z.string(),
  hdSizeBytes: z.number().int().positive(),
  sdSizeBytes: z.number().int().positive(),
  audioSizeBytes: z.number().int().positive(),
  transcriptSizeBytes: z.number().int().positive(),
});
export type ModuleMediaAssets = z.infer<typeof ModuleMediaAssets>;
export const ModuleMediaAssetsSchema = ModuleMediaAssets;

export const ModuleChapter = z.object({
  id: z.string(),
  title: z.string(),
  startSec: z.number().int().nonnegative(),
  endSec: z.number().int().positive(),
  keyTakeaways: z.array(z.string()),
  diagramSpec: z.string(),
});
export type ModuleChapter = z.infer<typeof ModuleChapter>;

export const ModuleEquipmentSpec = z.object({
  code: z.string(),
  label: z.string(),
  nominalValue: z.string(),
  tolerance: z.string(),
  notes: z.string(),
});
export type ModuleEquipmentSpec = z.infer<typeof ModuleEquipmentSpec>;

export const ModuleQuizQuestion = z.object({
  id: z.string(),
  prompt: z.string(),
  options: z.array(z.string()).min(2),
  correctIndex: z.number().int().nonnegative(),
  explanation: z.string(),
});
export type ModuleQuizQuestion = z.infer<typeof ModuleQuizQuestion>;

export const ModuleReferenceDoc = z.object({
  id: z.string(),
  title: z.string(),
  url: z.string(),
  revision: z.string(),
  abstract: z.string(),
});
export type ModuleReferenceDoc = z.infer<typeof ModuleReferenceDoc>;

export const ModuleInstructor = z.object({
  name: z.string(),
  role: z.string(),
  department: z.string(),
  bio: z.string(),
});
export type ModuleInstructor = z.infer<typeof ModuleInstructor>;

export const ModuleVerboseMetadata = z.object({
  instructor: ModuleInstructor,
  chapters: z.array(ModuleChapter),
  fieldChecklist: z.array(z.string()),
  equipmentSpecs: z.array(ModuleEquipmentSpec),
  quizQuestions: z.array(ModuleQuizQuestion),
  referenceDocuments: z.array(ModuleReferenceDoc),
  telemetryBenchmarks: z.record(z.string(), z.union([z.string(), z.number()])),
});
export type ModuleVerboseMetadata = z.infer<typeof ModuleVerboseMetadata>;
export const ModuleVerboseMetadataSchema = ModuleVerboseMetadata;

export const ModuleFull = z.object({
  id: z.string().uuid(),
  slug: z.string().min(1),
  sequenceOrder: z.number().int().positive(),
  title: z.string().min(1),
  summary: z.string().min(1),
  category: z.string().min(1),
  difficulty: ModuleDifficulty,
  durationSec: z.number().int().positive(),
  tags: z.array(z.string()),
  mediaAssets: ModuleMediaAssets,
  transcript: z.string(),
  metadata: ModuleVerboseMetadata,
  updatedAt: z.string(),
});
export type ModuleFull = z.infer<typeof ModuleFull>;
export const ModuleFullSchema = ModuleFull;

export const ModuleLite = z.object({
  id: z.string().uuid(),
  slug: z.string().min(1),
  sequenceOrder: z.number().int().positive(),
  title: z.string().min(1),
  summary: z.string().min(1),
  category: z.string().min(1),
  difficulty: ModuleDifficulty,
  durationSec: z.number().int().positive(),
  tags: z.array(z.string()),
  audioUrl: z.string(),
  transcriptPreview: z.string(),
  updatedAt: z.string(),
});
export type ModuleLite = z.infer<typeof ModuleLite>;
export const ModuleLiteSchema = ModuleLite;

export const ModuleListResponse = z.object({
  items: z.array(z.union([ModuleFull, ModuleLite])),
  total: z.number().int().nonnegative(),
  mode: NetworkMode,
});
export type ModuleListResponse = z.infer<typeof ModuleListResponse>;

export const ModuleSearchIndexItem = z.object({
  id: z.string().uuid(),
  slug: z.string().min(1),
  sequenceOrder: z.number().int().positive(),
  title: z.string().min(1),
  summary: z.string().min(1),
  category: z.string().min(1),
  difficulty: ModuleDifficulty,
  durationSec: z.number().int().positive(),
  tags: z.array(z.string()),
  audioUrl: z.string(),
  updatedAt: z.string(),
});
export type ModuleSearchIndexItem = z.infer<typeof ModuleSearchIndexItem>;

export const ModuleSearchIndexResponse = z.object({
  items: z.array(ModuleSearchIndexItem),
  total: z.number().int().nonnegative(),
  mode: z.literal('index'),
});
export type ModuleSearchIndexResponse = z.infer<typeof ModuleSearchIndexResponse>;

/**
 * Strips heavy metadata, full transcript, and HD/SD media descriptors into a Lite DTO.
 */
export function toModuleLite(mod: ModuleFull): ModuleLite {
  const preview =
    mod.transcript.length > 160
      ? `${mod.transcript.slice(0, 157).trimEnd()}...`
      : mod.transcript;

  return {
    id: mod.id,
    slug: mod.slug,
    sequenceOrder: mod.sequenceOrder,
    title: mod.title,
    summary: mod.summary,
    category: mod.category,
    difficulty: mod.difficulty,
    durationSec: mod.durationSec,
    tags: mod.tags,
    audioUrl: mod.mediaAssets.audioUrl,
    transcriptPreview: preview,
    updatedAt: mod.updatedAt,
  };
}

// ============================================================================
// Notes & IndexedDB Outbox Contracts
// ============================================================================

export const NoteSyncStatus = z.enum(['synced', 'queued', 'syncing', 'failed']);
export type NoteSyncStatus = z.infer<typeof NoteSyncStatus>;

export const Note = z.object({
  id: z.string().uuid(),
  moduleId: z.string().uuid().nullable(),
  title: z.string().min(1).max(240),
  body: z.string(),
  tags: z.array(z.string()),
  version: z.number().int().positive(),
  clientUpdatedAt: z.string(),
  updatedAt: z.string(),
});
export type Note = z.infer<typeof Note>;
export const NoteSchema = Note;

export const UpsertNoteInput = z.object({
  id: z.string().uuid(),
  moduleId: z.string().uuid().nullable(),
  title: z.string().min(1).max(240),
  body: z.string(),
  tags: z.array(z.string()),
  version: z.number().int().positive(),
  clientUpdatedAt: z.string(),
});
export type UpsertNoteInput = z.infer<typeof UpsertNoteInput>;

export const BatchSyncNoteOp = z.object({
  idempotencyKey: z.string().uuid(),
  op: z.enum(['upsert', 'delete']),
  note: UpsertNoteInput.optional(),
  noteId: z.string().uuid(),
});
export type BatchSyncNoteOp = z.infer<typeof BatchSyncNoteOp>;

export const BatchSyncNotesRequest = z.object({
  operations: z.array(BatchSyncNoteOp).min(1).max(100),
});
export type BatchSyncNotesRequest = z.infer<typeof BatchSyncNotesRequest>;

export const BatchSyncNotesResponse = z.object({
  appliedIds: z.array(z.string().uuid()),
  deduplicatedIds: z.array(z.string().uuid()),
  serverTimestamp: z.string(),
});
export type BatchSyncNotesResponse = z.infer<typeof BatchSyncNotesResponse>;

export const OutboxItemStatus = z.enum(['pending', 'in_flight', 'failed']);
export type OutboxItemStatus = z.infer<typeof OutboxItemStatus>;

export const OutboxItem = z.object({
  id: z.string().uuid(),
  idempotencyKey: z.string().uuid(),
  priority: RequestPriority,
  method: z.enum(['POST', 'PUT', 'PATCH', 'DELETE']),
  url: z.string().min(1),
  body: z.record(z.string(), z.unknown()).nullable(),
  headers: z.record(z.string(), z.string()),
  status: OutboxItemStatus,
  retryCount: z.number().int().nonnegative(),
  nextRetryAt: z.number().nonnegative(),
  createdAt: z.number().nonnegative(),
  lastError: z.string().nullable(),
  entityType: z.enum(['note', 'telemetry', 'generic']),
  entityId: z.string().nullable(),
  ownerTabId: z.string().nullable().optional(),
});
export type OutboxItem = z.infer<typeof OutboxItem>;
export const OutboxItemSchema = OutboxItem;

// ============================================================================
// Compute & Search Contracts
// ============================================================================

export const SearchComputeRequest = z.object({
  query: z.string().default(''),
  category: z.string().optional(),
  difficulty: ModuleDifficulty.optional(),
  limit: z.number().int().min(1).max(100).default(25),
  offset: z.number().int().nonnegative().default(0),
});
export type SearchComputeRequest = z.infer<typeof SearchComputeRequest>;

export const SearchFacetBucket = z.object({
  label: z.string(),
  count: z.number().int().nonnegative(),
});
export type SearchFacetBucket = z.infer<typeof SearchFacetBucket>;

export const SearchComputeResponse = z.object({
  items: z.array(ModuleLite),
  totalCount: z.number().int().nonnegative(),
  analytics: z.object({
    byCategory: z.array(SearchFacetBucket),
    byDifficulty: z.array(SearchFacetBucket),
    totalDurationSec: z.number().nonnegative(),
  }),
  location: ComputeLocation,
  latencyMs: z.number().nonnegative(),
});
export type SearchComputeResponse = z.infer<typeof SearchComputeResponse>;

// ============================================================================
// Telemetry & Simulator Benchmark Contracts
// ============================================================================

export const TelemetryEvent = z.object({
  id: z.string().uuid(),
  sessionId: z.string().min(1),
  mode: ExecutionMode,
  eventType: z.string().min(1),
  networkState: NetworkState,
  rttMs: z.number().nonnegative().nullable(),
  slopeMsPerSec: z.number().nullable(),
  bytesTransferred: z.number().int().nonnegative().nullable(),
  latencyMs: z.number().nonnegative().nullable(),
  payload: z.record(z.string(), z.unknown()),
  recordedAt: z.string(),
});
export type TelemetryEvent = z.infer<typeof TelemetryEvent>;
export const TelemetryEventSchema = TelemetryEvent;

export const BatchTelemetryRequest = z.object({
  events: z.array(TelemetryEvent).min(1).max(200),
});
export type BatchTelemetryRequest = z.infer<typeof BatchTelemetryRequest>;

export const BenchmarkMetrics = z.object({
  mode: ExecutionMode,
  uiFreezeTimeMs: z.number().nonnegative(),
  failedRequestsCount: z.number().int().nonnegative(),
  totalRequestsCount: z.number().int().nonnegative(),
  failedRequestsPct: z.number().min(0).max(100),
  bytesTransferredKb: z.number().nonnegative(),
  searchLatencyMs: z.number().nonnegative(),
  dataLostCount: z.number().int().nonnegative(),
  deduplicatedWritesCount: z.number().int().nonnegative(),
  timelineSec: z.number().nonnegative(),
});
export type BenchmarkMetrics = z.infer<typeof BenchmarkMetrics>;
export const BenchmarkMetricsSchema = BenchmarkMetrics;

// ============================================================================
// Split-Screen Video Arena Contracts
// ============================================================================

export const ArenaVideoTier = z.enum([
  'HD_1080P',
  'SD_360P',
  'LOW_144P',
  'AUDIO_CAPTIONS',
]);
export type ArenaVideoTier = z.infer<typeof ArenaVideoTier>;

export const ArenaCaptionCue = z.object({
  seq: z.number().int().nonnegative(),
  startSec: z.number().nonnegative(),
  endSec: z.number().positive(),
  text: z.string().min(1),
  milepostKm: z.number().nonnegative(),
});
export type ArenaCaptionCue = z.infer<typeof ArenaCaptionCue>;

export const ArenaTierSpec = z.object({
  tier: ArenaVideoTier,
  queryParam: z.enum(['hd', 'sd', 'low', 'audio']),
  label: z.string(),
  resolution: z.string(),
  bitrateKbps: z.number().positive(),
  approxChunkBytes: z.number().int().positive(),
});
export type ArenaTierSpec = z.infer<typeof ArenaTierSpec>;

export const ArenaVideoManifest = z.object({
  id: z.string(),
  title: z.string(),
  durationSec: z.number().positive(),
  chunkDurationSec: z.number().positive(),
  totalChunks: z.number().int().positive(),
  tiers: z.array(ArenaTierSpec),
  captions: z.array(ArenaCaptionCue),
});
export type ArenaVideoManifest = z.infer<typeof ArenaVideoManifest>;
