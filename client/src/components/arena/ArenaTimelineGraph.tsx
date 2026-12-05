import { useId, useMemo } from 'react';
import type { NetworkState } from '@webpulse/shared';
import {
  ARENA_TIMELINE_DURATION_SEC,
  buildArenaCurvePoints,
  type ArenaTimelinePoint,
} from '../../arena/arenaTimeline';
import { IconAlertTriangle, IconShieldCheck } from '../Icons';

interface ArenaTimelineGraphProps {
  elapsedSec: number;
  timelinePoint: ArenaTimelinePoint;
  predictionState: NetworkState;
  rttSlopeMsPerSec: number;
  amberCountdownText: string | null;
  predictionTriggeredAtSec: number | null;
  disabledScrub?: boolean;
  onSeek: (sec: number) => void;
}

export function ArenaTimelineGraph({
  elapsedSec,
  timelinePoint,
  predictionState,
  rttSlopeMsPerSec,
  amberCountdownText,
  predictionTriggeredAtSec,
  disabledScrub = false,
  onSeek,
}: ArenaTimelineGraphProps) {
  const scrubberId = useId();
  const curve = useMemo(() => buildArenaCurvePoints(0.5), []);

  // Balanced coordinate space (not horizontally over-stretched, comfortably tall slope curves)
  const svgWidth = 680;
  const svgHeight = 84;
  const padTop = 5;
  const padBottom = 5;
  const plotH = svgHeight - padTop - padBottom;

  const toX = (sec: number): number =>
    (Math.max(0, Math.min(ARENA_TIMELINE_DURATION_SEC, sec)) /
      ARENA_TIMELINE_DURATION_SEC) *
    svgWidth;

  const rttPath = useMemo(() => {
    const line = curve
      .map((pt, idx) => {
        const x = toX(pt.sec).toFixed(1);
        const yNorm = Math.min(1, Math.max(0, pt.rttMs / 1150));
        const y = (padTop + plotH - yNorm * plotH).toFixed(1);
        return `${idx === 0 ? 'M' : 'L'}${x},${y}`;
      })
      .join(' ');
    const lastX = toX(ARENA_TIMELINE_DURATION_SEC).toFixed(1);
    const baseY = (padTop + plotH).toFixed(1);
    const firstX = toX(0).toFixed(1);
    return { line, area: `${line} L${lastX},${baseY} L${firstX},${baseY} Z` };
  }, [curve]);

  const bwPath = useMemo(() => {
    const line = curve
      .map((pt, idx) => {
        const x = toX(pt.sec).toFixed(1);
        const yNorm = Math.min(1, Math.max(0, pt.bandwidthMbps / 8.4));
        const y = (padTop + plotH - yNorm * plotH).toFixed(1);
        return `${idx === 0 ? 'M' : 'L'}${x},${y}`;
      })
      .join(' ');
    const lastX = toX(ARENA_TIMELINE_DURATION_SEC).toFixed(1);
    const baseY = (padTop + plotH).toFixed(1);
    const firstX = toX(0).toFixed(1);
    return { line, area: `${line} L${lastX},${baseY} L${firstX},${baseY} Z` };
  }, [curve]);

  const playheadPct =
    (Math.max(0, Math.min(ARENA_TIMELINE_DURATION_SEC, elapsedSec)) /
      ARENA_TIMELINE_DURATION_SEC) *
    100;
  const progressPct = Math.round(playheadPct);
  const isAmberAlert = predictionState === 'PREDICTED_DEGRADATION' && amberCountdownText;
  const isOffline = timelinePoint.offline || predictionState === 'OFFLINE_FIRST';

  const phaseDot =
    timelinePoint.phase === '5G_HEALTHY'
      ? 'bg-emerald-400'
      : timelinePoint.phase === 'AUTO_DEGRADING_RAMP'
        ? 'bg-amber-400'
        : timelinePoint.phase === 'TUNNEL_BLACKOUT'
          ? 'bg-rose-400'
          : 'bg-cyan-400';

  return (
    <section
      aria-label="Synchronized 50-second network journey timeline"
      className="wp-surface rounded-xl border border-white/[0.08] bg-[#111114] px-3 py-2"
    >
      {/* Top Status, Legend & Live Numeric Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.08] bg-[#09090B] px-2 py-0.5 text-[11px] font-medium text-[#FAFAFA]">
            <span aria-hidden="true" className={`size-1.5 rounded-full ${phaseDot}`} />
            <span>{timelinePoint.phaseLabel}</span>
          </span>

          {isAmberAlert ? (
            <span
              role="alert"
              data-testid="arena-amber-countdown"
              className="inline-flex items-center gap-1.5 rounded-full border border-amber-400/50 bg-amber-500/[0.12] px-2.5 py-0.5 text-xs font-medium text-amber-200"
            >
              <IconAlertTriangle className="size-3.5 text-amber-300" />
              <span>{amberCountdownText} — pre-buffering lightweight chunks</span>
            </span>
          ) : isOffline ? (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-cyan-400/45 bg-cyan-500/[0.10] px-2.5 py-0.5 text-xs font-medium text-cyan-200">
              <IconShieldCheck className="size-3.5 text-cyan-300" />
              <span>Tunnel blackout (0 Mbps) — WebPulse playing buffer reserve</span>
            </span>
          ) : (
            <span className="hidden items-center gap-3 text-[11px] text-[#A1A1AA] md:inline-flex">
              <span className="inline-flex items-center gap-1 text-cyan-300">
                <span className="inline-block size-2 rounded-full bg-cyan-400" />
                Speed (Mbps)
              </span>
              <span className="inline-flex items-center gap-1 text-amber-300">
                <span className="inline-block size-2 rounded-full bg-amber-400" />
                Delay Ramp (ms)
              </span>
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-[#A1A1AA] tabular-nums">
          <span className="text-[#FAFAFA]">
            {elapsedSec.toFixed(1)}s / 50.0s
          </span>
          <span aria-hidden="true" className="text-white/15">|</span>
          <span>
            {timelinePoint.bandwidthMbps >= 1
              ? `${timelinePoint.bandwidthMbps.toFixed(1)} Mbps`
              : `${Math.round(timelinePoint.bandwidthMbps * 1000)} kbps`}
          </span>
          <span aria-hidden="true" className="text-white/15">|</span>
          <span>{timelinePoint.offline ? 'TIMEOUT' : `${Math.round(timelinePoint.rttMs)} ms`}</span>
          <span aria-hidden="true" className="hidden text-white/15 sm:inline">|</span>
          <span className="hidden sm:inline">
            {rttSlopeMsPerSec >= 0 ? `+${rttSlopeMsPerSec.toFixed(1)}` : rttSlopeMsPerSec.toFixed(1)} ms/s
          </span>
        </div>
      </div>

      {/* Centered Proportioned Graph Inside Full-Width Card Border */}
      <div className="mt-1.5 rounded-lg border border-white/[0.06] bg-[#09090B] px-3 py-1.5">
        <div className="mx-auto w-full max-w-[680px]">
          <div className="relative h-[84px] w-full">
          <svg
            role="img"
            preserveAspectRatio="none"
            aria-label="50-second auto-degrading network ramp graph showing latency rising steeply from 10s to 25s and bandwidth dropping to 0 Mbps inside the 25s to 40s tunnel before recovery"
            viewBox={`0 0 ${svgWidth} ${svgHeight}`}
            className="block size-full"
          >
            {/* Phase vertical background bands spanning exact proportions */}
            <rect x={toX(0)} y={0} width={toX(10)} height={svgHeight} fill="rgba(16, 185, 129, 0.045)" />
            <rect x={toX(10)} y={0} width={toX(15)} height={svgHeight} fill="rgba(245, 158, 11, 0.09)" />
            <rect x={toX(25)} y={0} width={toX(15)} height={svgHeight} fill="rgba(244, 63, 94, 0.10)" />
            <rect x={toX(40)} y={0} width={toX(10)} height={svgHeight} fill="rgba(34, 211, 238, 0.05)" />

            {/* Subtle horizontal reference gridlines */}
            <line x1={0} y1={padTop} x2={svgWidth} y2={padTop} stroke="rgba(255,255,255,0.06)" strokeDasharray="4 4" strokeWidth={1} vectorEffect="non-scaling-stroke" />
            <line x1={0} y1={padTop + plotH * 0.5} x2={svgWidth} y2={padTop + plotH * 0.5} stroke="rgba(255,255,255,0.05)" strokeDasharray="4 4" strokeWidth={1} vectorEffect="non-scaling-stroke" />
            <line x1={0} y1={padTop + plotH} x2={svgWidth} y2={padTop + plotH} stroke="rgba(255,255,255,0.12)" strokeWidth={1} vectorEffect="non-scaling-stroke" />

            {/* Speed & Delay Ramp areas + strokes (vectorEffect keeps strokes 2px crisp!) */}
            <path d={bwPath.area} fill="rgba(34, 211, 238, 0.14)" />
            <path d={rttPath.area} fill="rgba(245, 158, 11, 0.11)" />
            <path d={bwPath.line} fill="none" stroke="#22d3ee" strokeWidth={2} vectorEffect="non-scaling-stroke" />
            <path d={rttPath.line} fill="none" stroke="#fbbf24" strokeWidth={2.2} vectorEffect="non-scaling-stroke" />

            {/* Early prediction marker & t=28s / 32s markers */}
            {predictionTriggeredAtSec !== null && (
              <line
                x1={toX(predictionTriggeredAtSec)}
                y1={0}
                x2={toX(predictionTriggeredAtSec)}
                y2={svgHeight}
                stroke="#f59e0b"
                strokeDasharray="3 3"
                strokeWidth={1.5}
                vectorEffect="non-scaling-stroke"
              />
            )}
            {[28, 32].map((sec) => (
              <line
                key={sec}
                x1={toX(sec)}
                y1={0}
                x2={toX(sec)}
                y2={svgHeight}
                stroke="rgba(255,255,255,0.22)"
                strokeDasharray="2 3"
                strokeWidth={1}
                vectorEffect="non-scaling-stroke"
              />
            ))}
          </svg>

          {/* Non-stretched HTML Playhead & Warn Callout Overlays (pinned left of marker so advancing playhead never overlaps) */}
          {predictionTriggeredAtSec !== null && (
            <span
              className="pointer-events-none absolute top-1 -translate-x-full rounded border border-amber-400/50 bg-[#09090B]/95 px-1.5 py-0.5 font-mono text-[10px] font-medium text-amber-200 tabular-nums"
              style={{
                left: `max(84px, calc(${(predictionTriggeredAtSec / ARENA_TIMELINE_DURATION_SEC) * 100}% - 6px))`,
              }}
            >
              Warn @{predictionTriggeredAtSec.toFixed(1)}s
            </span>
          )}

          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 w-0.5 bg-[#FAFAFA] shadow-[0_0_8px_rgba(250,250,250,0.8)]"
            style={{ left: `calc(${playheadPct}% - 1px)` }}
          >
            <span className="absolute -top-0.5 -left-[3px] size-2 rounded-full bg-[#FAFAFA]" />
          </div>
        </div>

          {/* Crisp Non-Stretched Phase Axis Ticks */}
          <div className="mt-1 flex items-center justify-between font-mono text-[10px] text-zinc-500 tabular-nums">
            <span>0s · 5G</span>
            <span>10s · Auto-Degrading Ramp</span>
            <span>25s · Blackout</span>
            <span>40s · Recovery</span>
            <span>50s</span>
          </div>
        </div>

        <div className="mt-1 flex items-center gap-2.5">
          <label
            htmlFor={scrubberId}
            className="whitespace-nowrap font-mono text-[10px] tracking-wider text-zinc-500 uppercase"
          >
            Scrubber
          </label>
          <input
            id={scrubberId}
            type="range"
            min={0}
            max={ARENA_TIMELINE_DURATION_SEC}
            step={0.1}
            value={elapsedSec}
            disabled={disabledScrub}
            onChange={(e) => onSeek(Number(e.target.value))}
            aria-label="Master 50-second network timeline scrubber"
            className="h-1.5 w-full cursor-pointer accent-white"
          />
          <span className="w-9 text-right font-mono text-[11px] text-[#A1A1AA] tabular-nums">
            {progressPct}%
          </span>
        </div>
      </div>
    </section>
  );
}
