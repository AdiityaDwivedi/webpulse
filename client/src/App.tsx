import { useEffect, useState } from 'react';
import type { ArenaEngineSnapshot } from './arena/arenaRunner';
import { AdaptiveMediaPlayer } from './components/AdaptiveMediaPlayer';
import { ArchitectureGuidePage } from './components/ArchitectureGuidePage';
import { ChaosBenchmarkDock } from './components/ChaosBenchmarkDock';
import { InstantSearchPanel } from './components/InstantSearchPanel';
import { LiveAdaptationRail } from './components/LiveAdaptationRail';
import {
  buildArenaTelemetryView,
  buildWorkspaceTelemetryView,
} from './components/liveTelemetryView';
import { OptimisticNotesPanel } from './components/OptimisticNotesPanel';
import { TopPredictiveBar, type ActiveStudioPage } from './components/TopPredictiveBar';
import { SplitScreenVideoArena } from './components/arena/SplitScreenVideoArena';
import { useWorkspaceData } from './hooks/useWorkspaceData';
import { useNetwork } from './network/NetworkProvider';

function resolvePageFromHash(): ActiveStudioPage {
  if (typeof window !== 'undefined') {
    if (window.location.hash.startsWith('#/workspace')) {
      return 'workspace';
    }
    if (window.location.hash.startsWith('#/architecture')) {
      return 'architecture';
    }
  }
  return 'split-screen';
}

function getDocumentTitle(): string {
  return 'WebPulse';
}

export function App() {
  const network = useNetwork();
  const {
    search,
    cachedModulesCount,
    cachedModulesBytes,
    searchIndexCount,
    prefetchedModuleIds,
    activeModule,
    notes,
    isHydratingCatalog,
    runSearch,
    selectModule,
  } = useWorkspaceData();

  const [activePage, setActivePage] = useState<ActiveStudioPage>(resolvePageFromHash);
  const [arenaSnapshot, setArenaSnapshot] = useState<ArenaEngineSnapshot | null>(null);

  useEffect(() => {
    const onHashChange = () => {
      setActivePage(resolvePageFromHash());
    };
    window.addEventListener('hashchange', onHashChange);
    return () => {
      window.removeEventListener('hashchange', onHashChange);
    };
  }, []);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.title = getDocumentTitle();
    }
  }, [activePage]);

  const navigateToPage = (page: ActiveStudioPage) => {
    setActivePage(page);
    if (typeof window !== 'undefined') {
      const targetHash =
        page === 'workspace'
          ? '#/workspace'
          : page === 'architecture'
            ? '#/architecture'
            : '#/';
      if (window.location.hash !== targetHash) {
        window.history.pushState(null, '', targetHash);
      }
    }
  };

  const workspaceTelemetry = buildWorkspaceTelemetryView(network, {
    cachedModulesCount,
    cachedModulesBytes,
    searchIndexCount,
  });

  const activeHeaderTelemetry =
    activePage === 'split-screen' && arenaSnapshot
      ? buildArenaTelemetryView(arenaSnapshot)
      : workspaceTelemetry;

  return (
    <div className="flex min-h-screen flex-col bg-[#09090B] text-[#FAFAFA]">
      <TopPredictiveBar
        activePage={activePage}
        telemetry={activeHeaderTelemetry}
        onNavigatePage={navigateToPage}
      />

      <main
        id="main-workspace"
        tabIndex={-1}
        className="mx-auto flex w-full max-w-7xl flex-1 flex-col gap-3 px-6 py-3"
      >
        {activePage === 'split-screen' && (
          <SplitScreenVideoArena onSnapshotChange={setArenaSnapshot} />
        )}

        {activePage === 'workspace' && (
          <div className="flex flex-col gap-4 pb-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <h1 className="text-base font-semibold tracking-tight text-[#FAFAFA]">
                  Commuter Workspace
                </h1>
                {isHydratingCatalog && (
                  <span className="rounded-full border border-white/[0.10] bg-white/[0.04] px-2.5 py-0.5 font-mono text-[11px] text-[#A1A1AA]">
                    Syncing offline index...
                  </span>
                )}
              </div>
              <span className="font-mono text-xs text-[#A1A1AA] tabular-nums">
                {cachedModulesCount}/500 cached · {(cachedModulesBytes / 1024).toFixed(1)} KB
              </span>
            </div>

            <LiveAdaptationRail telemetry={workspaceTelemetry} />

            {/* Balanced Two-Column Workspace */}
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-12 lg:items-stretch">
              <div className="flex min-w-0 flex-col lg:col-span-5">
                <InstantSearchPanel
                  search={search}
                  cachedModulesCount={cachedModulesCount}
                  searchIndexCount={searchIndexCount}
                  prefetchedModuleIds={prefetchedModuleIds}
                  onSearch={runSearch}
                  onSelectModule={selectModule}
                />
              </div>

              <div className="flex min-w-0 flex-col gap-4 lg:col-span-7">
                <AdaptiveMediaPlayer
                  module={activeModule}
                  prefetchedModuleIds={prefetchedModuleIds}
                />
                <OptimisticNotesPanel notes={notes} />
              </div>
            </div>

            <ChaosBenchmarkDock />
          </div>
        )}

        {activePage === 'architecture' && (
          <ArchitectureGuidePage
            onNavigatePage={(target) =>
              navigateToPage(target === 'adaptive-video' ? 'split-screen' : target)
            }
          />
        )}
      </main>
    </div>
  );
}
