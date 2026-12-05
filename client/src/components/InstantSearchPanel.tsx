import { useId, type FormEvent } from 'react';
import {
  ModuleDifficulty,
  type ModuleLite,
  type SearchFacetBucket,
} from '@webpulse/shared';
import {
  IconCloud,
  IconCpu,
  IconDatabase,
  IconRefresh,
  IconSearch,
} from './Icons';
import type { WorkspaceSearchState } from '../hooks/useWorkspaceData';
import { useNetwork } from '../network/NetworkProvider';

interface InstantSearchPanelProps {
  search: WorkspaceSearchState;
  cachedModulesCount: number;
  searchIndexCount: number;
  prefetchedModuleIds: Set<string>;
  onSearch: (overrides?: {
    query?: string;
    category?: string;
    difficulty?: ModuleDifficulty | '';
  }) => Promise<void>;
  onSelectModule: (mod: ModuleLite) => Promise<void>;
}

const KNOWN_CATEGORIES = [
  'Offline-First Systems',
  'Embedded Telemetry',
  'Traction Power & Braking',
  'Tunnel Structural Diagnostics',
  'Rail & Transit Signaling',
  'Subterranean RF Networks',
  'Edge Caching & Compression',
  'Acoustic Fault Analysis',
] as const;

function formatDuration(sec: number): string {
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m ${String(rem).padStart(2, '0')}s`;
}

export function InstantSearchPanel({
  search,
  cachedModulesCount,
  searchIndexCount,
  prefetchedModuleIds,
  onSearch,
  onSelectModule,
}: InstantSearchPanelProps) {
  const { activeModuleId, computeState } = useNetwork();
  const inputId = useId();
  const categoryId = useId();
  const difficultyId = useId();

  const categoryOptions: readonly SearchFacetBucket[] =
    search.byCategory.length > 0
      ? search.byCategory
      : KNOWN_CATEGORIES.map((label) => ({ label, count: 0 }));

  const hasExecutedSearch =
    computeState.lastExecutionLocation !== null && computeState.lastLatencyMs !== null;
  const activeLocation = computeState.activeLocation;
  const roundedLatencyMs =
    computeState.lastLatencyMs !== null
      ? Math.max(1, Math.round(computeState.lastLatencyMs))
      : null;

  let executionTagText: string;
  if (!hasExecutedSearch || roundedLatencyMs === null) {
    executionTagText =
      activeLocation === 'CLIENT_WORKER'
        ? 'Routed: Local Web Worker'
        : 'Connecting to Server...';
  } else if (computeState.lastExecutionLocation === activeLocation) {
    executionTagText =
      activeLocation === 'CLIENT_WORKER'
        ? `Executed on Local Web Worker in ${roundedLatencyMs}ms`
        : `Executed on Server in ${roundedLatencyMs}ms`;
  } else {
    executionTagText =
      activeLocation === 'CLIENT_WORKER'
        ? `Local Web Worker Ready (last cloud ${roundedLatencyMs}ms)`
        : `Cloud Server Active (last worker ${roundedLatencyMs}ms)`;
  }

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    void onSearch();
  };

  return (
    <section
      aria-labelledby="search-workspace-heading"
      className="wp-surface flex h-full min-w-0 flex-1 flex-col rounded-2xl border border-white/[0.08] bg-[#111114] p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.08] pb-3">
        <div className="min-w-0">
          <h2
            id="search-workspace-heading"
            className="text-sm font-semibold tracking-tight text-[#FAFAFA]"
          >
            Module Catalog
          </h2>
          <p className="text-xs text-[#A1A1AA] tabular-nums">
            {searchIndexCount > 0 ? `${searchIndexCount} modules indexed` : '500 commuter modules'} · {cachedModulesCount} cached offline
          </p>
        </div>

        <span
          role="status"
          data-testid="search-execution-badge"
          className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-1 font-mono text-[11px] font-medium tabular-nums ${
            activeLocation === 'CLIENT_WORKER'
              ? 'border-cyan-400/45 bg-cyan-500/[0.10] text-cyan-200'
              : 'border-white/[0.10] bg-[#09090B] text-[#FAFAFA]'
          }`}
        >
          {activeLocation === 'CLIENT_WORKER' ? (
            <IconCpu className="size-3 shrink-0 text-cyan-300" />
          ) : (
            <IconCloud className="size-3 shrink-0 text-emerald-400" />
          )}
          <span>{executionTagText}</span>
        </span>
      </div>

      <div role="search" className="mt-3">
        <form onSubmit={handleSubmit} className="space-y-2.5">
          <div>
            <label
              htmlFor={inputId}
              className="mb-1 block text-xs font-medium text-[#A1A1AA]"
            >
              Search study modules
            </label>
            <div className="flex gap-2">
              <div className="relative min-w-0 flex-1">
                <IconSearch className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-zinc-500" />
                <input
                  id={inputId}
                  name="query"
                  type="search"
                  value={search.query}
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  enterKeyHint="search"
                  placeholder="Search topics, corridors, or modules..."
                  onChange={(e) => {
                    const nextQ = e.target.value;
                    void onSearch({ query: nextQ });
                  }}
                  className="min-h-9 w-full rounded-lg border border-white/[0.08] bg-[#09090B] py-1.5 pr-3 pl-9 text-sm text-[#FAFAFA] placeholder:text-zinc-600 focus:border-white/30"
                />
              </div>
              <button
                type="submit"
                className="inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-lg bg-[#FAFAFA] px-3.5 text-xs font-semibold text-[#09090B] transition hover:bg-zinc-200"
              >
                {search.isSearching ? (
                  <IconRefresh className="size-3.5 animate-spin" />
                ) : (
                  <IconSearch className="size-3.5" />
                )}
                <span>Search</span>
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div>
              <label
                htmlFor={categoryId}
                className="mb-1 block text-[11px] font-medium text-[#A1A1AA]"
              >
                Category
              </label>
              <select
                id={categoryId}
                name="category"
                value={search.category}
                onChange={(e) => {
                  void onSearch({ category: e.target.value });
                }}
                className="min-h-9 w-full rounded-lg border border-white/[0.08] bg-[#09090B] px-2.5 text-xs text-[#FAFAFA]"
              >
                <option value="">All Categories</option>
                {categoryOptions.map((bucket) => (
                  <option key={bucket.label} value={bucket.label}>
                    {bucket.label}
                    {bucket.count > 0 ? ` (${bucket.count})` : ''}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                htmlFor={difficultyId}
                className="mb-1 block text-[11px] font-medium text-[#A1A1AA]"
              >
                Difficulty
              </label>
              <select
                id={difficultyId}
                name="difficulty"
                value={search.difficulty}
                onChange={(e) => {
                  const val = e.target.value;
                  const parsed = ModuleDifficulty.safeParse(val);
                  void onSearch({
                    difficulty: parsed.success ? parsed.data : '',
                  });
                }}
                className="min-h-9 w-full rounded-lg border border-white/[0.08] bg-[#09090B] px-2.5 text-xs text-[#FAFAFA]"
              >
                <option value="">All Levels</option>
                <option value="Beginner">Beginner</option>
                <option value="Intermediate">Intermediate</option>
                <option value="Advanced">Advanced</option>
              </select>
            </div>
          </div>
        </form>
      </div>

      {/* Live Facet Aggregation Bar */}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/[0.06] bg-[#09090B] px-3 py-1.5 text-xs text-[#A1A1AA]">
        {!hasExecutedSearch && search.items.length === 0 ? (
          <span>Loading 500-module catalog...</span>
        ) : (
          <span className="tabular-nums">
            Showing <strong className="font-mono text-[#FAFAFA]">{search.items.length}</strong>{' '}
            of <strong className="font-mono text-[#FAFAFA]">{search.totalCount}</strong>{' '}
            modules
          </span>
        )}
        <span className="font-mono text-[11px] text-zinc-500 tabular-nums">
          {!hasExecutedSearch && search.items.length === 0
            ? 'Loading...'
            : `${Math.round(search.totalDurationSec / 3600)}h runtime`}
        </span>
      </div>

      {search.error && (
        <div
          role="alert"
          className="mt-3 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300"
        >
          {search.error}
        </div>
      )}

      {/* Results List flex-1 aligns bottom border with right column cards */}
      <ul
        aria-label="Matching modules"
        className="wp-scroller mt-3 min-h-[340px] flex-1 max-h-[680px] space-y-2 overflow-y-auto pr-1"
      >
        {search.items.length === 0 ? (
          <li className="rounded-xl border border-dashed border-white/[0.08] p-6 text-center text-xs text-[#A1A1AA]">
            {!hasExecutedSearch
              ? 'Loading 500 study modules and offline catalog...'
              : 'No modules match the active query. Clear filters to view all 500 modules.'}
          </li>
        ) : (
          search.items.map((mod) => {
            const isSelected = mod.id === activeModuleId;
            const isPrefetched = prefetchedModuleIds.has(mod.id);
            return (
              <li key={mod.id}>
                <button
                  type="button"
                  onClick={() => void onSelectModule(mod)}
                  aria-pressed={isSelected}
                  className={`w-full rounded-xl border p-3 text-left transition ${
                    isSelected
                      ? 'border-white/[0.26] bg-white/[0.06]'
                      : 'border-white/[0.06] bg-[#09090B]/70 hover:border-white/[0.15] hover:bg-white/[0.03]'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="text-xs font-semibold text-[#FAFAFA] sm:text-sm">
                      <span className="font-mono text-zinc-500">#{mod.sequenceOrder}</span> · {mod.title}
                    </span>
                    <span className="shrink-0 rounded border border-white/[0.08] bg-[#111114] px-1.5 py-0.5 font-mono text-[11px] text-[#A1A1AA] tabular-nums">
                      {formatDuration(mod.durationSec)}
                    </span>
                  </div>
                  <p className="mt-1 line-clamp-2 text-xs text-[#A1A1AA]">
                    {mod.summary}
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span className="rounded border border-white/[0.06] bg-white/[0.03] px-2 py-0.5 text-[#A1A1AA]">
                      {mod.category}
                    </span>
                    <span className="rounded border border-white/[0.06] bg-white/[0.03] px-2 py-0.5 text-[#A1A1AA] capitalize">
                      {mod.difficulty}
                    </span>
                    {isPrefetched && (
                      <span className="inline-flex items-center gap-1 rounded border border-emerald-400/35 bg-emerald-500/10 px-2 py-0.5 text-emerald-300">
                        <IconDatabase className="size-3" />
                        <span>Cached Offline</span>
                      </span>
                    )}
                  </div>
                </button>
              </li>
            );
          })
        )}
      </ul>
    </section>
  );
}
