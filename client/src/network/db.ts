import Dexie, { type DexieOptions, type Table } from 'dexie';
import type {
  MediaTier,
  ModuleFull,
  ModuleLite,
  ModuleSearchIndexItem,
  NetworkState,
  NoteSyncStatus,
  OutboxItem,
} from '@webpulse/shared';
import type {
  BufferedTelemetryRecord,
  CachedModuleRecord,
  LocalNoteRecord,
  ModuleSearchIndexRecord,
  WorkspaceSnapshotRecord,
} from './contracts';

export const DEFAULT_DB_NAME = 'webpulse-db';

export interface WebPulseDbOptions {
  name?: string;
  indexedDB?: IDBFactory;
  IDBKeyRange?: typeof IDBKeyRange;
}

export interface UpsertModuleOptions {
  prefetched?: boolean;
  cachedBytes?: number;
  db?: WebPulseDB;
}

export interface ToCachedModuleOptions {
  prefetched?: boolean;
  cachedBytes?: number;
  existing?: CachedModuleRecord;
}

export interface SaveLocalNoteInput {
  id?: string;
  moduleId?: string | null;
  title: string;
  body: string;
  tags?: string[];
  version?: number;
  clientUpdatedAt?: string;
  updatedAt?: string;
  syncStatus?: NoteSyncStatus;
  pendingOp?: 'upsert' | 'delete' | null;
  idempotencyKey?: string | null;
}

export interface SaveLocalNoteOptions {
  db?: WebPulseDB;
}

export interface MarkNoteDeletedOptions {
  idempotencyKey?: string | null;
  deletedAt?: number;
  syncStatus?: NoteSyncStatus;
  db?: WebPulseDB;
}

export interface SaveWorkspaceSnapshotInput {
  key?: string;
  activeModuleId?: string | null;
  networkState: NetworkState;
  mediaTier?: MediaTier;
  searchQuery?: string;
  pendingOutboxCount?: number;
  capturedAt?: number;
}

export interface SaveWorkspaceSnapshotOptions {
  db?: WebPulseDB;
}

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

function buildDexieOptions(options?: WebPulseDbOptions): DexieOptions | undefined {
  const resolvedIndexedDb =
    options?.indexedDB ??
    (typeof indexedDB !== 'undefined' ? indexedDB : undefined);
  const resolvedKeyRange =
    options?.IDBKeyRange ??
    (typeof IDBKeyRange !== 'undefined' ? IDBKeyRange : undefined);

  if (!resolvedIndexedDb && !resolvedKeyRange) {
    return undefined;
  }

  const dexieOptions: DexieOptions = {};
  if (resolvedIndexedDb) {
    dexieOptions.indexedDB = resolvedIndexedDb;
  }
  if (resolvedKeyRange) {
    dexieOptions.IDBKeyRange = resolvedKeyRange;
  }
  return dexieOptions;
}

function isModuleFull(mod: ModuleFull | ModuleLite): mod is ModuleFull {
  return 'mediaAssets' in mod && 'metadata' in mod && 'transcript' in mod;
}

function isNewerTimestamp(candidate: string, baseline: string): boolean {
  const candidateMs = Date.parse(candidate);
  const baselineMs = Date.parse(baseline);
  if (!Number.isNaN(candidateMs) && !Number.isNaN(baselineMs)) {
    return candidateMs > baselineMs;
  }
  return candidate > baseline;
}

function defaultMediaTierForState(state: NetworkState): MediaTier {
  switch (state) {
    case 'HEALTHY':
      return 'HD_1080P';
    case 'PREDICTED_DEGRADATION':
      return 'SD_360P';
    case 'OFFLINE_FIRST':
      return 'AUDIO_TRANSCRIPT_ONLY';
  }
}

function isWebPulseDb(value: unknown): value is WebPulseDB {
  if (value instanceof Dexie) {
    return true;
  }
  return (
    typeof value === 'object' &&
    value !== null &&
    'modules' in value &&
    'notes' in value &&
    'outbox' in value
  );
}

function resolveDbOption(optionsOrDb?: { db?: WebPulseDB } | WebPulseDB): WebPulseDB {
  if (!optionsOrDb) {
    return getWebPulseDb();
  }
  if (isWebPulseDb(optionsOrDb)) {
    return optionsOrDb;
  }
  return optionsOrDb.db ?? getWebPulseDb();
}

/**
 * Typed Dexie IndexedDB database for WebPulse modules, optimistic notes,
 * prioritized outbox operations, workspace snapshots, and buffered telemetry.
 */
export class WebPulseDB extends Dexie {
  declare modules: Table<CachedModuleRecord, string>;
  declare searchIndex: Table<ModuleSearchIndexRecord, string>;
  declare notes: Table<LocalNoteRecord, string>;
  declare outbox: Table<OutboxItem, string>;
  declare workspaceSnapshots: Table<WorkspaceSnapshotRecord, string>;
  declare telemetryEvents: Table<BufferedTelemetryRecord, string>;

  constructor(options: WebPulseDbOptions = {}) {
    const dbName = options.name ?? DEFAULT_DB_NAME;
    const dexieOptions = buildDexieOptions(options);
    if (dexieOptions) {
      super(dbName, dexieOptions);
    } else {
      super(dbName);
    }

    this.version(1).stores({
      modules: 'id, &slug, sequenceOrder, category, difficulty, prefetched, updatedAt, *tags',
      notes: 'id, moduleId, syncStatus, clientUpdatedAt, updatedAt, deletedAt',
      outbox: 'id, &idempotencyKey, priority, status, nextRetryAt, createdAt, entityType, entityId',
      workspaceSnapshots: 'key, capturedAt',
      telemetryEvents: 'id, sent, recordedAt',
    });

    this.version(2)
      .stores({
        modules: 'id, &slug, sequenceOrder, category, difficulty, prefetched, updatedAt, *tags',
        searchIndex: 'id, &slug, sequenceOrder, category, difficulty, updatedAt, *tags',
        notes: 'id, moduleId, syncStatus, clientUpdatedAt, updatedAt, deletedAt',
        outbox: 'id, &idempotencyKey, priority, status, nextRetryAt, createdAt, entityType, entityId',
        workspaceSnapshots: 'key, capturedAt',
        telemetryEvents: 'id, sent, recordedAt',
      })
      .upgrade(async (tx) => {
        const modTable = tx.table<CachedModuleRecord, string>('modules');
        const idxTable = tx.table<ModuleSearchIndexRecord, string>('searchIndex');
        const existingMods = await modTable.toArray();
        if (existingMods.length === 0) {
          return;
        }
        const indexRows: ModuleSearchIndexRecord[] = existingMods.map((m) => ({
          id: m.id,
          slug: m.slug,
          sequenceOrder: m.sequenceOrder,
          title: m.title,
          summary: m.summary,
          category: m.category,
          difficulty: m.difficulty,
          durationSec: m.durationSec,
          tags: [...m.tags],
          audioUrl: m.audioUrl,
          updatedAt: m.updatedAt,
        }));
        await idxTable.bulkPut(indexRows);

        const staleIds = existingMods
          .filter((m) => !m.hasFullDetail && !m.prefetched)
          .map((m) => m.id);
        if (staleIds.length > 0) {
          await modTable.bulkDelete(staleIds);
        }
      });
  }
}

let defaultDbInstance: WebPulseDB | null = null;

/**
 * Creates a new WebPulseDB instance with optional custom name and IDB bindings.
 */
export function createWebPulseDb(options?: WebPulseDbOptions): WebPulseDB {
  return new WebPulseDB(options);
}

/**
 * Returns the lazily initialized default WebPulseDB singleton.
 */
export function getWebPulseDb(): WebPulseDB {
  if (!defaultDbInstance) {
    defaultDbInstance = createWebPulseDb();
  }
  return defaultDbInstance;
}

export function estimateModuleRecordBytes(mod: {
  id: string;
  title: string;
  summary: string;
  transcript?: string;
  transcriptPreview?: string;
  tags: readonly string[];
  metadata?: unknown;
  mediaAssets?: unknown;
}): number {
  const transcriptStr =
    mod.transcript ?? mod.transcriptPreview ?? '';
  const metadataStr = mod.metadata ? JSON.stringify(mod.metadata) : '';
  const mediaStr = mod.mediaAssets ? JSON.stringify(mod.mediaAssets) : '';
  return new TextEncoder().encode(
    `${mod.id}${mod.title}${mod.summary}${transcriptStr}${metadataStr}${mediaStr}${mod.tags.join(',')}`,
  ).byteLength;
}

/**
 * Converts a ModuleFull or ModuleLite DTO into a CachedModuleRecord,
 * preserving full cached detail when merging a ModuleLite unless updatedAt is newer.
 */
export function toCachedModuleRecord(
  mod: ModuleFull | ModuleLite,
  options?: ToCachedModuleOptions,
): CachedModuleRecord {
  const existing = options?.existing;
  const cachedAt = Date.now();

  if (isModuleFull(mod)) {
    const cachedBytes = options?.cachedBytes ?? estimateModuleRecordBytes(mod);
    return {
      id: mod.id,
      slug: mod.slug,
      sequenceOrder: mod.sequenceOrder,
      title: mod.title,
      summary: mod.summary,
      category: mod.category,
      difficulty: mod.difficulty,
      durationSec: mod.durationSec,
      tags: [...mod.tags],
      audioUrl: mod.mediaAssets.audioUrl,
      transcript: mod.transcript,
      mediaAssets: mod.mediaAssets,
      metadata: mod.metadata,
      hasFullDetail: true,
      prefetched: options?.prefetched ?? existing?.prefetched ?? false,
      cachedBytes,
      cachedAt,
      updatedAt: mod.updatedAt,
    };
  }

  const canPreserveExistingFull =
    existing !== undefined &&
    existing.hasFullDetail &&
    !isNewerTimestamp(mod.updatedAt, existing.updatedAt);

  if (canPreserveExistingFull) {
    return {
      id: mod.id,
      slug: mod.slug,
      sequenceOrder: mod.sequenceOrder,
      title: mod.title,
      summary: mod.summary,
      category: mod.category,
      difficulty: mod.difficulty,
      durationSec: mod.durationSec,
      tags: [...mod.tags],
      audioUrl: mod.audioUrl || existing.audioUrl,
      transcript: existing.transcript,
      mediaAssets: existing.mediaAssets,
      metadata: existing.metadata,
      hasFullDetail: true,
      prefetched: options?.prefetched ?? existing.prefetched,
      cachedBytes: options?.cachedBytes ?? existing.cachedBytes ?? estimateModuleRecordBytes(existing),
      cachedAt,
      updatedAt: isNewerTimestamp(existing.updatedAt, mod.updatedAt)
        ? existing.updatedAt
        : mod.updatedAt,
    };
  }

  return {
    id: mod.id,
    slug: mod.slug,
    sequenceOrder: mod.sequenceOrder,
    title: mod.title,
    summary: mod.summary,
    category: mod.category,
    difficulty: mod.difficulty,
    durationSec: mod.durationSec,
    tags: [...mod.tags],
    audioUrl: mod.audioUrl,
    transcript: mod.transcriptPreview,
    mediaAssets: null,
    metadata: null,
    hasFullDetail: false,
    prefetched: options?.prefetched ?? false,
    cachedBytes: options?.cachedBytes ?? estimateModuleRecordBytes(mod),
    cachedAt,
    updatedAt: mod.updatedAt,
  };
}

/**
 * Projects a CachedModuleRecord into a lightweight ModuleLite DTO.
 */
export function cachedModuleToLite(record: CachedModuleRecord): ModuleLite {
  const transcriptPreview =
    record.transcript.length > 160
      ? `${record.transcript.slice(0, 157).trimEnd()}...`
      : record.transcript;

  return {
    id: record.id,
    slug: record.slug,
    sequenceOrder: record.sequenceOrder,
    title: record.title,
    summary: record.summary,
    category: record.category,
    difficulty: record.difficulty,
    durationSec: record.durationSec,
    tags: [...record.tags],
    audioUrl: record.audioUrl || record.mediaAssets?.audioUrl || '',
    transcriptPreview,
    updatedAt: record.updatedAt,
  };
}

/**
 * Upserts a single module into IndexedDB while preserving cached full detail when appropriate.
 */
export async function upsertCachedModule(
  mod: ModuleFull | ModuleLite,
  options?: UpsertModuleOptions,
): Promise<CachedModuleRecord> {
  const db = options?.db ?? getWebPulseDb();
  return db.transaction('rw', db.modules, async () => {
    const existing = await db.modules.get(mod.id);
    const record = toCachedModuleRecord(mod, {
      prefetched: options?.prefetched,
      cachedBytes: options?.cachedBytes,
      existing,
    });
    await db.modules.put(record);
    return record;
  });
}

/**
 * Upserts a batch of lightweight search index stubs into `db.searchIndex` without
 * bloating the cached full modules table.
 */
export async function upsertSearchIndexBatch(
  items: ReadonlyArray<ModuleSearchIndexItem | ModuleLite | ModuleFull>,
  db?: WebPulseDB,
): Promise<number> {
  if (items.length === 0) {
    return 0;
  }
  const targetDb = db ?? getWebPulseDb();
  const records: ModuleSearchIndexRecord[] = items.map((item) => ({
    id: item.id,
    slug: item.slug,
    sequenceOrder: item.sequenceOrder,
    title: item.title,
    summary: item.summary,
    category: item.category,
    difficulty: item.difficulty,
    durationSec: item.durationSec,
    tags: [...item.tags],
    audioUrl:
      'audioUrl' in item
        ? item.audioUrl
        : 'mediaAssets' in item
          ? item.mediaAssets.audioUrl
          : '',
    updatedAt: item.updatedAt,
  }));
  await targetDb.transaction('rw', targetDb.searchIndex, async () => {
    await targetDb.searchIndex.bulkPut(records);
  });
  return records.length;
}

/**
 * Converts a compact ModuleSearchIndexRecord to an uncached stub suitable for local indexing.
 */
export function searchIndexRecordToCachedStub(
  item: ModuleSearchIndexRecord,
): CachedModuleRecord {
  return {
    id: item.id,
    slug: item.slug,
    sequenceOrder: item.sequenceOrder,
    title: item.title,
    summary: item.summary,
    category: item.category,
    difficulty: item.difficulty,
    durationSec: item.durationSec,
    tags: [...item.tags],
    audioUrl: item.audioUrl,
    transcript: '',
    mediaAssets: null,
    metadata: null,
    hasFullDetail: false,
    prefetched: false,
    cachedAt: 0,
    updatedAt: item.updatedAt,
  };
}

/**
 * Returns up to `count` search-index entries after `sequenceOrder`, sorted ascending.
 */
export async function getNextSearchIndexAfter(
  sequenceOrder: number,
  count = 5,
  db?: WebPulseDB,
): Promise<ModuleSearchIndexRecord[]> {
  const limit = Math.floor(count);
  if (limit <= 0) {
    return [];
  }
  const targetDb = db ?? getWebPulseDb();
  const matches = await targetDb.searchIndex
    .where('sequenceOrder')
    .above(sequenceOrder)
    .limit(limit)
    .toArray();
  return matches.sort((a, b) => a.sequenceOrder - b.sequenceOrder);
}

/**
 * Upserts a batch of modules into IndexedDB inside a single readwrite transaction.
 */
export async function upsertCachedModulesBatch(
  mods: ReadonlyArray<ModuleFull | ModuleLite>,
  options?: UpsertModuleOptions,
): Promise<CachedModuleRecord[]> {
  if (mods.length === 0) {
    return [];
  }
  const db = options?.db ?? getWebPulseDb();
  return db.transaction('rw', db.modules, async () => {
    const existingList = await db.modules.bulkGet(mods.map((mod) => mod.id));
    const mergedById = new Map<string, CachedModuleRecord>();
    const records: CachedModuleRecord[] = [];

    for (let i = 0; i < mods.length; i++) {
      const mod = mods[i];
      if (!mod) {
        continue;
      }
      const existing = mergedById.get(mod.id) ?? existingList[i];
      const record = toCachedModuleRecord(mod, {
        prefetched: options?.prefetched,
        existing,
      });
      mergedById.set(mod.id, record);
      records.push(record);
    }

    await db.modules.bulkPut(records);
    return records;
  });
}

/**
 * Returns up to `count` cached modules after `sequenceOrder`, sorted by `sequenceOrder` ascending.
 */
export async function getNextModulesAfter(
  sequenceOrder: number,
  count = 2,
  db?: WebPulseDB,
): Promise<CachedModuleRecord[]> {
  const limit = Math.floor(count);
  if (limit <= 0) {
    return [];
  }
  const targetDb = db ?? getWebPulseDb();
  const matches = await targetDb.modules
    .where('sequenceOrder')
    .above(sequenceOrder)
    .limit(limit)
    .toArray();
  return matches.sort((a, b) => a.sequenceOrder - b.sequenceOrder);
}

/**
 * Saves a note optimistically in IndexedDB, incrementing version and setting sync metadata.
 */
export async function saveLocalNoteOptimistic(
  input: SaveLocalNoteInput,
  optionsOrDb?: SaveLocalNoteOptions | WebPulseDB,
): Promise<LocalNoteRecord> {
  const db = resolveDbOption(optionsOrDb);
  const id = input.id ?? generateUuid();
  const nowIso = new Date().toISOString();

  return db.transaction('rw', db.notes, async () => {
    const existing = await db.notes.get(id);
    const clientUpdatedAt = input.clientUpdatedAt ?? nowIso;
    const updatedAt = input.updatedAt ?? clientUpdatedAt;
    const syncStatus: NoteSyncStatus = input.syncStatus ?? 'queued';
    const defaultPendingOp: LocalNoteRecord['pendingOp'] =
      syncStatus === 'synced' ? null : 'upsert';
    const defaultIdempotencyKey = syncStatus === 'synced' ? null : generateUuid();

    const record: LocalNoteRecord = {
      id,
      moduleId: input.moduleId !== undefined ? input.moduleId : (existing?.moduleId ?? null),
      title: input.title,
      body: input.body,
      tags: [...(input.tags ?? existing?.tags ?? [])],
      version: input.version ?? (existing ? existing.version + 1 : 1),
      clientUpdatedAt,
      updatedAt,
      syncStatus,
      pendingOp: input.pendingOp !== undefined ? input.pendingOp : defaultPendingOp,
      deletedAt: null,
      idempotencyKey:
        input.idempotencyKey !== undefined ? input.idempotencyKey : defaultIdempotencyKey,
    };

    await db.notes.put(record);
    return record;
  });
}

/**
 * Marks a local note as deleted optimistically in IndexedDB for deferred/outbox deletion.
 */
export async function markNoteDeletedOptimistic(
  noteId: string,
  optionsOrDb?: MarkNoteDeletedOptions | WebPulseDB,
): Promise<LocalNoteRecord | null> {
  const db = resolveDbOption(optionsOrDb);
  const options =
    optionsOrDb && !isWebPulseDb(optionsOrDb) ? optionsOrDb : undefined;

  return db.transaction('rw', db.notes, async () => {
    const existing = await db.notes.get(noteId);
    if (!existing) {
      return null;
    }

    const deletedAt = options?.deletedAt ?? Date.now();
    const timestampIso = new Date(deletedAt).toISOString();
    const updated: LocalNoteRecord = {
      ...existing,
      version: existing.version + 1,
      clientUpdatedAt: timestampIso,
      updatedAt: timestampIso,
      syncStatus: options?.syncStatus ?? 'queued',
      pendingOp: 'delete',
      deletedAt,
      idempotencyKey:
        options?.idempotencyKey !== undefined
          ? options.idempotencyKey
          : generateUuid(),
    };

    await db.notes.put(updated);
    return updated;
  });
}

/**
 * Captures and persists a workspace snapshot record in IndexedDB.
 */
export async function saveWorkspaceSnapshot(
  input: SaveWorkspaceSnapshotInput,
  optionsOrDb?: SaveWorkspaceSnapshotOptions | WebPulseDB,
): Promise<WorkspaceSnapshotRecord> {
  const db = resolveDbOption(optionsOrDb);
  const pendingOutboxCount =
    input.pendingOutboxCount ?? (await db.outbox.count());

  const snapshot: WorkspaceSnapshotRecord = {
    key: input.key ?? 'current',
    activeModuleId: input.activeModuleId ?? null,
    networkState: input.networkState,
    mediaTier: input.mediaTier ?? defaultMediaTierForState(input.networkState),
    searchQuery: input.searchQuery ?? '',
    pendingOutboxCount,
    capturedAt: input.capturedAt ?? Date.now(),
  };

  await db.workspaceSnapshots.put(snapshot);
  return snapshot;
}
