import { IconAlertTriangle, IconShieldCheck, IconWebPulseLogo } from './Icons';
import type { UnifiedTelemetryView } from './liveTelemetryView';

export type ActiveStudioPage = 'split-screen' | 'workspace' | 'architecture';

interface TopPredictiveBarProps {
  activePage: ActiveStudioPage;
  telemetry: UnifiedTelemetryView;
  onNavigatePage: (page: ActiveStudioPage) => void;
}

export function TopPredictiveBar({
  activePage,
  telemetry,
  onNavigatePage,
}: TopPredictiveBarProps) {
  const { state, countdownSec, rttMs, downlinkMbps, standardReactiveMode, journeyLabel } =
    telemetry;

  const isPredicted = state === 'PREDICTED_DEGRADATION';
  const isOffline = state === 'OFFLINE_FIRST';
  const isReactiveBlackout = standardReactiveMode && isOffline;

  // Dynamic Island appearance strictly honors 90% monochrome + semantic live states only
  const islandClasses = isPredicted
    ? 'border-amber-400/55 bg-amber-500/[0.12] px-4 text-amber-100 shadow-[0_0_24px_-6px_rgba(245,158,11,0.5)] max-w-[600px]'
    : isReactiveBlackout
      ? 'border-rose-500/50 bg-rose-500/[0.12] px-4 text-rose-200 max-w-[520px]'
      : isOffline
        ? 'border-cyan-400/50 bg-cyan-500/[0.10] px-4 text-cyan-100 shadow-[0_0_20px_-6px_rgba(34,211,238,0.35)] max-w-[520px]'
        : 'border-white/[0.10] bg-[#111114] px-3.5 text-[#FAFAFA] max-w-[360px]';

  const islandDetail = isPredicted
    ? standardReactiveMode
      ? `Drops in ~${countdownSec ?? 15}s · No proactive shield`
      : `Connectivity degradation likely within ${countdownSec ?? 15}s`
    : isOffline
      ? standardReactiveMode
        ? 'Requests failing · Reactive mode'
        : 'Queue & Worker active offline'
      : downlinkMbps !== null
        ? `${Math.round(rttMs)} ms · ${downlinkMbps.toFixed(1)} Mbps`
        : `${Math.round(rttMs)} ms`;

  return (
    <header className="sticky top-0 z-40 border-b border-white/[0.08] bg-[#09090B]/90 backdrop-blur-md">
      <a href="#main-workspace" className="skip-link visually-hidden">
        Skip to main content
      </a>

      <div className="mx-auto flex min-h-14 w-full max-w-7xl flex-wrap items-center justify-between gap-2.5 px-6 py-1.5 lg:grid lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
        {/* Left: Minimalist Wordmark */}
        <div className="flex items-center gap-2.5 justify-self-start">
          <a
            href="#/"
            onClick={(e) => {
              e.preventDefault();
              onNavigatePage('split-screen');
            }}
            className="inline-flex items-center gap-2 text-sm font-semibold tracking-tight text-[#FAFAFA] hover:opacity-90"
          >
            <IconWebPulseLogo
              className="size-6 shrink-0"
              dotColorClass={
                isPredicted
                  ? 'fill-amber-400'
                  : isOffline
                    ? 'fill-cyan-400'
                    : 'fill-emerald-400'
              }
            />
            <span>WebPulse</span>
          </a>

          {standardReactiveMode && (
            <span className="hidden rounded-full border border-rose-500/40 bg-rose-500/10 px-2 py-0.5 font-mono text-[10px] font-medium text-rose-300 sm:inline-block">
              Reactive Mode
            </span>
          )}
        </div>

        {/* Center: Floating Dynamic Island Status Pill */}
        <div className="order-3 flex w-full justify-center lg:order-2 lg:w-auto">
          <div
            data-testid="dynamic-status-island"
            role={isPredicted ? 'alert' : 'status'}
            aria-live={isPredicted ? 'assertive' : 'polite'}
            className={`wp-surface inline-flex min-h-8 items-center gap-2 rounded-full border py-1 text-xs transition-all duration-300 ease-out ${islandClasses}`}
          >
            {isPredicted ? (
              <IconAlertTriangle className="size-3.5 shrink-0 text-amber-300" />
            ) : isOffline ? (
              <IconShieldCheck
                className={`size-3.5 shrink-0 ${
                  isReactiveBlackout ? 'text-rose-400' : 'text-cyan-300'
                }`}
              />
            ) : (
              <span
                aria-hidden="true"
                className="size-2 shrink-0 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.75)]"
              />
            )}

            <span
              className={`font-mono text-[11px] font-semibold tracking-tight uppercase ${
                isPredicted
                  ? 'text-amber-200'
                  : isReactiveBlackout
                    ? 'text-rose-300'
                    : isOffline
                      ? 'text-cyan-200'
                      : 'text-emerald-300'
              }`}
            >
              {state}
            </span>

            <span aria-hidden="true" className="text-white/20">
              ·
            </span>

            <span
              className={`truncate font-mono text-[11px] tabular-nums ${
                isPredicted
                  ? 'font-semibold text-amber-100'
                  : isOffline
                    ? 'text-cyan-100'
                    : 'text-[#A1A1AA]'
              }`}
            >
              {islandDetail}
            </span>

            {journeyLabel && (
              <span className="hidden shrink-0 rounded-full border border-white/[0.10] bg-black/30 px-2 py-0.5 font-mono text-[10px] text-[#FAFAFA] tabular-nums sm:inline-block">
                {journeyLabel}
              </span>
            )}
          </div>
        </div>

        {/* Right: Slim 2-Tab Navigation Switcher */}
        <nav
          aria-label="Primary pages"
          className="order-2 flex shrink-0 items-center gap-0.5 justify-self-end rounded-lg border border-white/[0.08] bg-[#111114] p-0.5 lg:order-3"
        >
          <a
            href="#/"
            aria-current={activePage === 'split-screen' ? 'page' : undefined}
            onClick={(e) => {
              e.preventDefault();
              onNavigatePage('split-screen');
            }}
            className={`wp-nav-link inline-flex min-h-8 shrink-0 items-center whitespace-nowrap rounded-md px-3 text-xs font-medium transition ${
              activePage === 'split-screen'
                ? 'bg-white/[0.09] text-[#FAFAFA]'
                : 'text-[#A1A1AA] hover:text-[#FAFAFA]'
            }`}
          >
            Split-Screen Comparison
          </a>

          <a
            href="#/workspace"
            aria-current={activePage === 'workspace' ? 'page' : undefined}
            onClick={(e) => {
              e.preventDefault();
              onNavigatePage('workspace');
            }}
            className={`wp-nav-link inline-flex min-h-8 shrink-0 items-center whitespace-nowrap rounded-md px-3 text-xs font-medium transition ${
              activePage === 'workspace'
                ? 'bg-white/[0.09] text-[#FAFAFA]'
                : 'text-[#A1A1AA] hover:text-[#FAFAFA]'
            }`}
          >
            Commuter Workspace
          </a>
        </nav>
      </div>
    </header>
  );
}
