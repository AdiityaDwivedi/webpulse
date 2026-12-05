import { useId, useState } from 'react';
import { IconChevronDown } from './Icons';
import type { AdaptationRailTone, UnifiedTelemetryView } from './liveTelemetryView';

interface LiveAdaptationRailProps {
  telemetry: UnifiedTelemetryView;
}

function getModuleStyles(active: boolean, tone: AdaptationRailTone): {
  card: string;
  dot: string;
  label: string;
  metric: string;
} {
  if (!active || tone === 'neutral') {
    return {
      card: 'border-white/[0.06] bg-[#09090B]/70',
      dot: 'bg-zinc-600',
      label: 'text-zinc-500',
      metric: 'text-[#A1A1AA]',
    };
  }
  switch (tone) {
    case 'amber':
      return {
        card: 'border-amber-400/50 bg-amber-500/[0.08] shadow-[0_0_16px_-6px_rgba(245,158,11,0.5)]',
        dot: 'bg-amber-400 shadow-[0_0_6px_rgba(245,158,11,0.8)]',
        label: 'text-amber-200',
        metric: 'text-amber-100',
      };
    case 'cyan':
      return {
        card: 'border-cyan-400/45 bg-cyan-500/[0.08] shadow-[0_0_16px_-6px_rgba(34,211,238,0.45)]',
        dot: 'bg-cyan-400 shadow-[0_0_6px_rgba(34,211,238,0.8)]',
        label: 'text-cyan-200',
        metric: 'text-cyan-100',
      };
    case 'emerald':
      return {
        card: 'border-emerald-400/40 bg-emerald-500/[0.07] shadow-[0_0_14px_-6px_rgba(16,185,129,0.4)]',
        dot: 'bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.8)]',
        label: 'text-emerald-200',
        metric: 'text-emerald-100',
      };
  }
}

export function LiveAdaptationRail({ telemetry }: LiveAdaptationRailProps) {
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const drawerId = useId();

  const {
    railModules,
    samples,
    slopeMsPerSec,
    rttMs,
    jitterMs,
    windowSize,
    state,
    swStrategyLabel,
    computeLatencyText,
    inspectorLogs,
    journeyDurationSec,
    journeyElapsedSec,
  } = telemetry;

  const chartWidth = 480;
  const chartHeight = 96;
  const paddingX = 12;
  const paddingY = 10;
  const maxRtt = 1200;

  const polylinePoints =
    samples.length > 0
      ? samples
          .map((sample, idx) => {
            const x =
              samples.length === 1
                ? chartWidth / 2
                : paddingX + (idx / (samples.length - 1)) * (chartWidth - paddingX * 2);
            const clampedRtt = Math.min(maxRtt, Math.max(0, sample.rttMs));
            const y =
              chartHeight -
              paddingY -
              (clampedRtt / maxRtt) * (chartHeight - paddingY * 2);
            return `${x.toFixed(1)},${y.toFixed(1)}`;
          })
          .join(' ')
      : `${paddingX},${chartHeight - paddingY} ${chartWidth - paddingX},${chartHeight - paddingY}`;

  const yForRtt = (rtt: number) =>
    chartHeight -
    paddingY -
    (Math.min(maxRtt, Math.max(0, rtt)) / maxRtt) * (chartHeight - paddingY * 2);

  const formattedSlope = `${slopeMsPerSec >= 0 ? '+' : ''}${slopeMsPerSec.toFixed(1)} ms/s`;

  return (
    <section
      aria-label="Live Adaptation Rail"
      className="wp-surface rounded-xl border border-white/[0.08] bg-[#111114] px-3 py-2"
    >
      <div className="flex flex-col gap-2 lg:flex-row lg:items-center">
        {/* Compact Horizontal 7-Module Adaptation Rail */}
        <div className="grid min-w-0 flex-1 grid-cols-2 gap-1.5 sm:grid-cols-4 lg:grid-cols-7">
          {railModules.map((mod) => {
            const st = getModuleStyles(mod.active, mod.tone);
            return (
              <div
                key={mod.id}
                data-testid={`rail-module-${mod.id}`}
                data-active={mod.active ? 'true' : 'false'}
                title={mod.detail}
                className={`flex min-w-0 items-center justify-between gap-1.5 rounded-lg border px-2 py-1.5 transition-all duration-200 ${st.card}`}
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <span
                    aria-hidden="true"
                    className={`size-1.5 shrink-0 rounded-full ${st.dot}`}
                  />
                  <span className={`truncate text-[11px] font-medium ${st.label}`}>
                    {mod.label}
                  </span>
                </div>
                <span
                  className={`shrink-0 font-mono text-[11px] font-semibold tabular-nums ${st.metric}`}
                >
                  {mod.metric}
                </span>
              </div>
            );
          })}
        </div>

        <button
          type="button"
          aria-expanded={inspectorOpen}
          aria-controls={drawerId}
          onClick={() => setInspectorOpen((prev) => !prev)}
          className="inline-flex min-h-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-white/[0.10] bg-white/[0.03] px-3 text-xs font-medium text-[#FAFAFA] transition hover:border-white/[0.20] hover:bg-white/[0.06]"
        >
          <span>{inspectorOpen ? 'Hide Inspector' : 'Telemetry Inspector'}</span>
          <IconChevronDown
            className={`size-3.5 text-[#A1A1AA] transition-transform duration-200 ${
              inspectorOpen ? 'rotate-180' : ''
            }`}
          />
        </button>
      </div>

      {/* Expandable Telemetry Inspector Drawer: RTT Regression Graph + Live Logs + 7-Module Matrix */}
      {inspectorOpen && (
        <div
          id={drawerId}
          data-testid="telemetry-inspector-drawer"
          className="mt-3 space-y-3 border-t border-white/[0.08] pt-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#A1A1AA]">
            <span className="font-medium text-[#FAFAFA]">
              Telemetry Inspector · {computeLatencyText}
            </span>
            <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] tabular-nums">
              <span>RTT {Math.round(rttMs)} ms</span>
              <span>Slope {formattedSlope}</span>
              <span>Jitter {jitterMs.toFixed(0)} ms</span>
              <span>SW {swStrategyLabel}</span>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
            {/* RTT Linear Regression Graph */}
            <figure className="min-w-0 rounded-lg border border-white/[0.08] bg-[#09090B] p-3 lg:col-span-6">
              <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px]">
                <figcaption className="font-medium text-[#A1A1AA]">
                  8-Probe RTT Regression Window
                </figcaption>
                <span className="font-mono text-zinc-500 tabular-nums">
                  {windowSize}/8 samples · {journeyElapsedSec.toFixed(1)}s / {journeyDurationSec}s
                </span>
              </div>
              <svg
                role="img"
                aria-label={`RTT regression telemetry graph, current latency ${Math.round(rttMs)} milliseconds, slope ${formattedSlope}`}
                viewBox={`0 0 ${chartWidth} ${chartHeight}`}
                className="block h-24 w-full"
              >
                <line
                  x1={0}
                  y1={yForRtt(250)}
                  x2={chartWidth}
                  y2={yForRtt(250)}
                  stroke="#34d399"
                  strokeOpacity={0.3}
                  strokeDasharray="4 4"
                />
                <line
                  x1={0}
                  y1={yForRtt(1000)}
                  x2={chartWidth}
                  y2={yForRtt(1000)}
                  stroke="#f59e0b"
                  strokeOpacity={0.4}
                  strokeDasharray="4 4"
                />
                <text
                  x={chartWidth - 6}
                  y={yForRtt(250) - 3}
                  textAnchor="end"
                  fill="#6ee7b7"
                  fontSize="9"
                  fontFamily="monospace"
                >
                  250ms healthy
                </text>
                <text
                  x={chartWidth - 6}
                  y={yForRtt(1000) + 10}
                  textAnchor="end"
                  fill="#fbbf24"
                  fontSize="9"
                  fontFamily="monospace"
                >
                  1000ms threshold
                </text>
                <polyline
                  fill="none"
                  stroke={
                    state === 'PREDICTED_DEGRADATION'
                      ? '#fbbf24'
                      : state === 'OFFLINE_FIRST'
                        ? '#22d3ee'
                        : '#fafafa'
                  }
                  strokeWidth="2"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  points={polylinePoints}
                />
              </svg>
            </figure>

            {/* Raw Diagnostic Log Console */}
            <div className="min-w-0 rounded-lg border border-white/[0.08] bg-[#09090B] p-3 lg:col-span-6">
              <div className="mb-1.5 flex items-center justify-between text-[11px]">
                <span className="font-medium text-[#A1A1AA]">Live Signal &amp; Sync Logs</span>
                <span className="font-mono text-zinc-500 uppercase">{state}</span>
              </div>
              <ul className="wp-scroller max-h-24 space-y-1 overflow-y-auto font-mono text-[11px] leading-relaxed text-[#A1A1AA] tabular-nums">
                {inspectorLogs.map((line, idx) => (
                  <li key={`${idx}-${line.slice(0, 20)}`} className="truncate">
                    {line}
                  </li>
                ))}
              </ul>
            </div>
          </div>

          {/* Granular 7-Module Status Breakdown */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-7">
            {railModules.map((mod) => (
              <div
                key={`detail-${mod.id}`}
                className="rounded-lg border border-white/[0.06] bg-[#09090B]/80 px-2.5 py-2"
              >
                <div className="font-mono text-[10px] text-zinc-500">
                  {mod.step}. {mod.label}
                </div>
                <div className="mt-0.5 font-mono text-xs font-semibold text-[#FAFAFA] tabular-nums">
                  {mod.metric}
                </div>
                <div className="mt-0.5 truncate text-[11px] text-[#A1A1AA]">{mod.detail}</div>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
