import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import {
  ModuleFullSchema,
  ModuleSearchIndexResponse,
  NoteSchema,
  type ModuleDifficulty,
  type ModuleFull,
  type ModuleLite,
  type SearchFacetBucket,
} from '@webpulse/shared';
import type {
  CachedModuleRecord,
  LocalNoteRecord,
} from '../network/contracts';
import {
  estimateModuleRecordBytes,
  saveLocalNoteOptimistic,
  upsertCachedModule,
  upsertSearchIndexBatch,
} from '../network/db';
import { useNetwork } from '../network/NetworkProvider';
import { resolveApiUrl } from '../network/apiUrl';

export interface WorkspaceSearchState {
  query: string;
  category: string;
  difficulty: ModuleDifficulty | '';
  items: ModuleLite[];
  totalCount: number;
  byCategory: SearchFacetBucket[];
  byDifficulty: SearchFacetBucket[];
  totalDurationSec: number;
  isSearching: boolean;
  error: string | null;
}

export interface WorkspaceDataApi {
  search: WorkspaceSearchState;
  cachedModulesCount: number;
  cachedModulesBytes: number;
  searchIndexCount: number;
  searchIndexBytes: number;
  prefetchedModuleIds: Set<string>;
  activeModule: CachedModuleRecord | ModuleFull | ModuleLite | null;
  isLoadingActiveModule: boolean;
  notes: LocalNoteRecord[];
  isHydratingCatalog: boolean;
  runSearch: (overrides?: {
    query?: string;
    category?: string;
    difficulty?: ModuleDifficulty | '';
  }) => Promise<void>;
  selectModule: (mod: ModuleLite) => Promise<void>;
  refreshNotesFromServer: () => Promise<void>;
}

export function useWorkspaceData(): WorkspaceDataApi {
  const {
    runtime,
    activeModuleId,
    setActiveModule,
    setSearchQuery,
    prediction,
  } = useNetwork();

  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('');
  const [difficulty, setDifficulty] = useState<ModuleDifficulty | ''>('');
  const [items, setItems] = useState<ModuleLite[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [byCategory, setByCategory] = useState<SearchFacetBucket[]>([]);
  const [byDifficulty, setByDifficulty] = useState<SearchFacetBucket[]>([]);
  const [totalDurationSec, setTotalDurationSec] = useState(0);
  const [isSearching, setIsSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [isHydratingCatalog, setIsHydratingCatalog] = useState(false);
  const [activeModule, setActiveModuleState] = useState<
    CachedModuleRecord | ModuleFull | ModuleLite | null
  >(null);
  const [isLoadingActiveModule, setIsLoadingActiveModule] = useState(false);

  const searchRequestIdRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const cachedModulesMeta = useLiveQuery(async () => {
    const [allMods, indexRows] = await Promise.all([
      runtime.db.modules.toArray(),
      runtime.db.searchIndex.toArray(),
    ]);
    const prefetched = new Set<string>();
    let cachedBytes = 0;
    for (const mod of allMods) {
      if (mod.prefetched) {
        prefetched.add(mod.id);
      }
      cachedBytes += mod.cachedBytes ?? estimateModuleRecordBytes(mod);
    }

    let indexBytes = 0;
    for (const row of indexRows) {
      indexBytes += 190 + row.title.length + row.summary.length;
    }

    return {
      count: allMods.length,
      cachedBytes,
      searchIndexCount: indexRows.length,
      searchIndexBytes: indexBytes,
      prefetched,
    };
  }, [runtime.db]);

  const liveNotes = useLiveQuery(async () => {
    const rows = await runtime.db.notes.toArray();
    return rows
      .filter((note) => note.deletedAt === null)
      .sort((a, b) => b.clientUpdatedAt.localeCompare(a.clientUpdatedAt));
  }, [runtime.db]);

  const loadModuleDetail = useCallback(
    async (mod: ModuleLite) => {
      setActiveModule(mod.id, mod.sequenceOrder);
      setIsLoadingActiveModule(true);

      try {
        const cached = await runtime.db.modules.get(mod.id);
        if (!mountedRef.current) {
          return;
        }
        if (cached) {
          setActiveModuleState(cached);
          if (cached.hasFullDetail && cached.mediaAssets && cached.metadata) {
            return;
          }
        } else {
          setActiveModuleState(mod);
        }

        if (prediction.state === 'OFFLINE_FIRST') {
          return;
        }

        const outcome = await runtime.request<unknown>(
          `/api/modules/${encodeURIComponent(mod.id)}`,
          {
            method: 'GET',
            priority: 'P0_CRITICAL',
            skipQueueOnDegraded: true,
          },
        );
        if (!mountedRef.current) {
          return;
        }
        if (outcome.ok && outcome.data !== null) {
          const parsed = ModuleFullSchema.safeParse(outcome.data);
          if (parsed.success) {
            const stored = await upsertCachedModule(parsed.data, {
              db: runtime.db,
              prefetched: cached?.prefetched ?? false,
              cachedBytes:
                outcome.rawBytes > 0
                  ? outcome.rawBytes
                  : estimateModuleRecordBytes(parsed.data),
            });
            if (mountedRef.current) {
              setActiveModuleState(stored);
            }
          }
        }
      } finally {
        if (mountedRef.current) {
          setIsLoadingActiveModule(false);
        }
      }
    },
    [runtime, setActiveModule, prediction.state],
  );

  const selectModule = useCallback(
    async (mod: ModuleLite) => {
      await loadModuleDetail(mod);
    },
    [loadModuleDetail],
  );

  const runSearch = useCallback(
    async (overrides?: {
      query?: string;
      category?: string;
      difficulty?: ModuleDifficulty | '';
    }) => {
      const nextQuery = overrides?.query ?? query;
      const nextCategory = overrides?.category ?? category;
      const nextDifficulty = overrides?.difficulty ?? difficulty;

      if (overrides?.query !== undefined) {
        setQuery(nextQuery);
        setSearchQuery(nextQuery);
      }
      if (overrides?.category !== undefined) {
        setCategory(nextCategory);
      }
      if (overrides?.difficulty !== undefined) {
        setDifficulty(nextDifficulty);
      }

      const seq = ++searchRequestIdRef.current;
      setIsSearching(true);
      setSearchError(null);

      try {
        const result = await runtime.searchModules({
          query: nextQuery,
          ...(nextCategory.trim().length > 0
            ? { category: nextCategory.trim() }
            : {}),
          ...(nextDifficulty !== '' ? { difficulty: nextDifficulty } : {}),
          limit: 12,
          offset: 0,
        });

        if (!mountedRef.current || seq !== searchRequestIdRef.current) {
          return;
        }

        setItems(result.items);
        setTotalCount(result.totalCount);
        setByCategory(result.analytics.byCategory);
        setByDifficulty(result.analytics.byDifficulty);
        setTotalDurationSec(result.analytics.totalDurationSec);

        if (result.items.length > 0 && activeModuleId === null) {
          const first = result.items[0];
          if (first) {
            void loadModuleDetail(first);
          }
        }
      } catch (err) {
        if (!mountedRef.current || seq !== searchRequestIdRef.current) {
          return;
        }
        setSearchError(
          err instanceof Error ? err.message : 'Search execution failed',
        );
      } finally {
        if (mountedRef.current && seq === searchRequestIdRef.current) {
          setIsSearching(false);
        }
      }
    },
    [
      query,
      category,
      difficulty,
      runtime,
      setSearchQuery,
      activeModuleId,
      loadModuleDetail,
    ],
  );

  const refreshNotesFromServer = useCallback(async () => {
    try {
      const res = await globalThis.fetch(resolveApiUrl('/api/notes?limit=100'), {
        method: 'GET',
      });
      if (!res.ok) {
        return;
      }
      const raw: unknown = await res.json();
      if (typeof raw !== 'object' || raw === null) {
        return;
      }
      const record = raw as { notes?: unknown[]; items?: unknown[] };
      const list = Array.isArray(record.notes)
        ? record.notes
        : Array.isArray(record.items)
          ? record.items
          : [];

      const localRows = await runtime.db.notes.toArray();
      const pendingIds = new Set(
        localRows
          .filter((n) => n.pendingOp !== null || n.syncStatus !== 'synced')
          .map((n) => n.id),
      );

      for (const item of list) {
        const parsed = NoteSchema.safeParse(item);
        if (!parsed.success) {
          continue;
        }
        if (pendingIds.has(parsed.data.id)) {
          continue;
        }
        await saveLocalNoteOptimistic(
          {
            id: parsed.data.id,
            moduleId: parsed.data.moduleId,
            title: parsed.data.title,
            body: parsed.data.body,
            tags: parsed.data.tags,
            version: parsed.data.version,
            clientUpdatedAt: parsed.data.clientUpdatedAt,
            updatedAt: parsed.data.updatedAt,
            syncStatus: 'synced',
            pendingOp: null,
            idempotencyKey: null,
          },
          runtime.db,
        );
      }
    } catch {
      // Offline on startup; IndexedDB already preserves local notes cleanly.
    }
  }, [runtime.db]);

  const hydrationStartedRef = useRef(false);
  const runSearchRef = useRef(runSearch);
  const refreshNotesRef = useRef(refreshNotesFromServer);
  runSearchRef.current = runSearch;
  refreshNotesRef.current = refreshNotesFromServer;

  useEffect(() => {
    let cancelled = false;

    const loadInitialWorkspace = async () => {
      // Load initial search results & notes immediately so UI renders in 1 roundtrip.
      await Promise.allSettled([
        runSearchRef.current({ query: '', category: '', difficulty: '' }),
        refreshNotesRef.current(),
      ]);

      if (cancelled || hydrationStartedRef.current || !mountedRef.current) {
        return;
      }

      const existingIndexCount = await runtime.db.searchIndex.count().catch(() => 0);
      if (existingIndexCount >= 500 || cancelled || !mountedRef.current) {
        if (existingIndexCount >= 500 && !cancelled && mountedRef.current) {
          void runtime.warmupSearchWorker(false);
        }
        return;
      }

      hydrationStartedRef.current = true;
      setIsHydratingCatalog(true);

      try {
        // Hydrate ONLY the lightweight search index into `db.searchIndex` in a single request
        // (leaving `db.modules` scaled cleanly to active + prefetched modules only).
        const res = await globalThis.fetch(resolveApiUrl('/api/modules/index'), {
          method: 'GET',
        });
        if (!res.ok || cancelled || !mountedRef.current) {
          return;
        }
        const json: unknown = await res.json();
        const parsed = ModuleSearchIndexResponse.safeParse(json);
        if (parsed.success && parsed.data.items.length > 0 && mountedRef.current) {
          await upsertSearchIndexBatch(parsed.data.items, runtime.db);
          void runtime.warmupSearchWorker(true);
        }
      } catch {
        // Offline boot falls back gracefully to already cached IndexedDB index.
      } finally {
        if (!cancelled && mountedRef.current) {
          setIsHydratingCatalog(false);
        }
      }
    };

    void loadInitialWorkspace();

    return () => {
      cancelled = true;
    };
  }, [runtime]);

  const searchState = useMemo<WorkspaceSearchState>(
    () => ({
      query,
      category,
      difficulty,
      items,
      totalCount,
      byCategory,
      byDifficulty,
      totalDurationSec,
      isSearching,
      error: searchError,
    }),
    [
      query,
      category,
      difficulty,
      items,
      totalCount,
      byCategory,
      byDifficulty,
      totalDurationSec,
      isSearching,
      searchError,
    ],
  );

  return {
    search: searchState,
    cachedModulesCount: cachedModulesMeta?.count ?? 0,
    cachedModulesBytes: cachedModulesMeta?.cachedBytes ?? 0,
    searchIndexCount: cachedModulesMeta?.searchIndexCount ?? 0,
    searchIndexBytes: cachedModulesMeta?.searchIndexBytes ?? 0,
    prefetchedModuleIds: cachedModulesMeta?.prefetched ?? new Set<string>(),
    activeModule,
    isLoadingActiveModule,
    notes: liveNotes ?? [],
    isHydratingCatalog,
    runSearch,
    selectModule,
    refreshNotesFromServer,
  };
}
