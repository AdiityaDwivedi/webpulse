import { useEffect, useId, useRef, useState } from 'react';
import {
  LIVE_NETWORK_PRESET_CATALOG,
  type ChaosProfile,
} from '../network/chaosSimulator';
import { useNetwork } from '../network/NetworkProvider';
import {
  runTrainTunnelAbBenchmark,
  type BenchmarkProgressUpdate,
  type TunnelAbBenchmarkReport,
} from '../network/tunnelBenchmark';
import {
  IconPause,
  IconPlay,
  IconRefresh,
  IconShieldCheck,
  IconTrain,
} from './Icons';

export function ChaosBenchmarkDock() {
  const {
    chaosProfile,
    journeyElapsedSec,
    journeyPaused,
    standardReactiveMode,
    setChaosProfile,
    togglePlayPauseJourney,
    setStandardReactiveMode,
    setBenchmarkPaused,
    resetMetrics,
  } = useNetwork();

  const [isBenchmarking, setIsBenchmarking] = useState(false);
  const [speedMultiplier, setSpeedMultiplier] = useState<number>(25);
  const [progress, setProgress] = useState<BenchmarkProgressUpdate | null>(null);
  const [report, setReport] = useState<TunnelAbBenchmarkReport | null>(null);
  const [benchmarkError, setBenchmarkError] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const captionId = useId();
  const speedSelectId = useId();

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const handleRunBenchmark = async () => {
    if (isBenchmarking) {
      abortRef.current?.abort();
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setIsBenchmarking(true);
    setBenchmarkError(null);
    setBenchmarkPaused(true);

    try {
      const result = await runTrainTunnelAbBenchmark({
        speedMultiplier,
        signal: controller.signal,
        onProgress: (nextProgress) => {
          setProgress(nextProgress);
        },
      });
      setReport(result);
    } catch (err) {
      if (!(err instanceof Error && err.name === 'AbortError')) {
        setBenchmarkError(
          err instanceof Error ? err.message : 'Benchmark failed unexpectedly',
        );
      }
    } finally {
      setBenchmarkPaused(false);
      setIsBenchmarking(false);
      abortRef.current = null;
    }
  };

  const isJourneyActive = chaosProfile === 'TRAIN_TUNNEL_45S';
  const isJourneyFinished = isJourneyActive && journeyElapsedSec >= 45;
  const isJourneyPlaying = isJourneyActive && !journeyPaused && !isJourneyFinished;

  return (
    <section
      aria-labelledby="chaos-benchmark-heading"
      className="wp-surface rounded-2xl border border-white/[0.08] bg-[#111114] p-4 sm:p-5"
    >
      <div className="flex flex-col gap-3 border-b border-white/[0.08] pb-4 lg:flex-row lg:items-center lg:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <IconTrain className="size-4 shrink-0 text-[#A1A1AA]" />
            <h2
              id="chaos-benchmark-heading"
              className="text-sm font-semibold tracking-tight text-[#FAFAFA] sm:text-base"
            >
              Network Simulator &amp; Benchmark
            </h2>
          </div>
          <p className="mt-0.5 text-xs text-[#A1A1AA]">
            Test live network profiles or execute a synchronized 45-second tunnel benchmark comparing Predictive vs Reactive mode.
          </p>
        </div>

        {/* Monochrome Segmented Control Toggle */}
        <div
          role="group"
          aria-label="Execution mode toggle"
          className="inline-flex w-fit shrink-0 items-center rounded-lg border border-white/[0.08] bg-[#09090B] p-0.5"
        >
          <button
            type="button"
            aria-pressed={!standardReactiveMode}
            onClick={() => setStandardReactiveMode(false)}
            className={`min-h-8 whitespace-nowrap rounded-md px-3 text-xs font-medium transition ${
              !standardReactiveMode
                ? 'bg-white/[0.10] text-[#FAFAFA]'
                : 'text-[#A1A1AA] hover:text-[#FAFAFA]'
            }`}
          >
            WebPulse Predictive Mode
          </button>
          <button
            type="button"
            aria-pressed={standardReactiveMode}
            onClick={() => setStandardReactiveMode(true)}
            className={`min-h-8 whitespace-nowrap rounded-md px-3 text-xs font-medium transition ${
              standardReactiveMode
                ? 'bg-rose-500/20 text-rose-200'
                : 'text-[#A1A1AA] hover:text-[#FAFAFA]'
            }`}
          >
            Standard Reactive Mode
          </button>
        </div>
      </div>

      {/* Controls */}
      <div className="mt-4 flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-[11px] font-medium tracking-wider text-zinc-500 uppercase">
            Profile:
          </span>
          {LIVE_NETWORK_PRESET_CATALOG.map((item) => {
            const active = chaosProfile === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={active}
                onClick={() => setChaosProfile(item.id as ChaosProfile)}
                className={`min-h-8 whitespace-nowrap rounded-lg border px-2.5 text-xs font-medium transition ${
                  active
                    ? 'border-white/[0.25] bg-white/[0.08] text-[#FAFAFA]'
                    : 'border-white/[0.08] bg-[#09090B] text-[#A1A1AA] hover:border-white/[0.16] hover:text-[#FAFAFA]'
                }`}
              >
                {item.label}
              </button>
            );
          })}

          <span aria-hidden="true" className="hidden h-4 w-px bg-white/[0.08] sm:inline-block" />

          <button
            type="button"
            onClick={() => togglePlayPauseJourney()}
            className={`inline-flex min-h-8 items-center gap-1.5 whitespace-nowrap rounded-lg border px-3 text-xs font-medium transition ${
              isJourneyPlaying
                ? 'border-amber-400/50 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25'
                : 'border-white/[0.12] bg-white/[0.04] text-[#FAFAFA] hover:border-white/[0.22]'
            }`}
          >
            {isJourneyPlaying ? (
              <>
                <IconPause className="size-3.5" />
                <span className="font-mono tabular-nums">Pause 45s Tunnel ({journeyElapsedSec.toFixed(0)}s/45s)</span>
              </>
            ) : isJourneyActive && !isJourneyFinished ? (
              <>
                <IconPlay className="size-3.5" />
                <span className="font-mono tabular-nums">Resume 45s Tunnel ({journeyElapsedSec.toFixed(0)}s/45s)</span>
              </>
            ) : (
              <>
                <IconPlay className="size-3.5" />
                <span>
                  {isJourneyFinished
                    ? 'Replay Live 45s Tunnel Journey'
                    : 'Play Live 45s Tunnel Journey'}
                </span>
              </>
            )}
          </button>

          <button
            type="button"
            onClick={() => resetMetrics()}
            title="Reset live session counters"
            className="inline-flex min-h-8 items-center gap-1.5 whitespace-nowrap rounded-lg border border-white/[0.08] bg-[#09090B] px-2.5 text-xs font-medium text-[#A1A1AA] hover:border-white/[0.18] hover:text-[#FAFAFA]"
          >
            <IconRefresh className="size-3.5" />
            <span>Reset</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor={speedSelectId} className="text-xs text-[#A1A1AA]">
            Speed:
          </label>
          <select
            id={speedSelectId}
            value={speedMultiplier}
            disabled={isBenchmarking}
            onChange={(e) => setSpeedMultiplier(Number(e.target.value))}
            className="min-h-8 rounded-lg border border-white/[0.08] bg-[#09090B] px-2.5 font-mono text-xs text-[#FAFAFA] tabular-nums"
          >
            <option value={25}>25x Fast</option>
            <option value={10}>10x Medium</option>
            <option value={1}>1x Real-Time (90s)</option>
          </select>

          <button
            type="button"
            onClick={() => void handleRunBenchmark()}
            className={`inline-flex min-h-9 items-center gap-2 whitespace-nowrap rounded-lg px-4 text-xs font-semibold transition ${
              isBenchmarking
                ? 'border border-rose-500/45 bg-rose-500/15 text-rose-200 hover:bg-rose-500/25'
                : 'bg-[#FAFAFA] text-[#09090B] hover:bg-zinc-200'
            }`}
          >
            {isBenchmarking ? (
              <>
                <IconRefresh className="size-3.5 animate-spin" />
                <span>Cancel A/B Benchmark</span>
              </>
            ) : (
              <>
                <IconTrain className="size-3.5" />
                <span>Run A/B Benchmark (Reactive vs Predictive)</span>
              </>
            )}
          </button>
        </div>
      </div>

      {isBenchmarking && progress && (
        <div className="mt-4 rounded-xl border border-white/[0.08] bg-[#09090B] p-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-medium text-[#FAFAFA]">
              {progress.statusMessage}
            </span>
            <span className="font-mono text-[#A1A1AA] tabular-nums">
              {progress.overallProgressPct}% · RTT {Math.round(progress.currentRttMs)}ms
            </span>
          </div>
          <progress
            value={progress.overallProgressPct}
            max={100}
            className="mt-2 h-1.5 w-full overflow-hidden rounded-full accent-white"
          />
        </div>
      )}

      {benchmarkError && (
        <div
          role="alert"
          className="mt-4 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300"
        >
          {benchmarkError}
        </div>
      )}

      {/* A/B Benchmark Results */}
      {report && (
        <div className="mt-5 space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-xl border border-white/[0.08] bg-[#09090B] p-3.5">
              <div className="text-[11px] font-medium text-[#A1A1AA]">
                Search Latency Drop
              </div>
              <div className="mt-1 font-mono text-xl font-semibold text-cyan-300 tabular-nums">
                -{report.summary.searchLatencyReductionPct}%
              </div>
              <div className="mt-0.5 font-mono text-[11px] text-[#A1A1AA] tabular-nums">
                {report.reactive.avgSearchLatencyMs.toFixed(0)}ms -&gt;{' '}
                {report.predictive.avgSearchLatencyMs.toFixed(0)}ms ({report.summary.searchSpeedupFactor}x faster)
              </div>
            </div>

            <div className="rounded-xl border border-white/[0.08] bg-[#09090B] p-3.5">
              <div className="text-[11px] font-medium text-[#A1A1AA]">
                Bandwidth Saved
              </div>
              <div className="mt-1 font-mono text-xl font-semibold text-amber-200 tabular-nums">
                {report.summary.bandwidthSavedDeltaKb.toFixed(1)} KB saved
              </div>
              <div className="mt-0.5 font-mono text-[11px] text-[#A1A1AA] tabular-nums">
                -{report.summary.bandwidthSavedPct}% wire ({report.reactive.metrics.bytesTransferredKb.toFixed(1)} -&gt;{' '}
                {report.predictive.metrics.bytesTransferredKb.toFixed(1)} KB)
              </div>
            </div>

            <div className="rounded-xl border border-white/[0.08] bg-[#09090B] p-3.5">
              <div className="text-[11px] font-medium text-[#A1A1AA]">
                Zero Lost Writes
              </div>
              <div className="mt-1 font-mono text-xl font-semibold text-emerald-300 tabular-nums">
                {report.predictive.metrics.dataLostCount} failed writes
              </div>
              <div className="mt-0.5 font-mono text-[11px] text-[#A1A1AA] tabular-nums">
                {report.predictive.metrics.deduplicatedWritesCount} dedup vs {report.reactive.metrics.dataLostCount} lost reactive
              </div>
            </div>

            <div className="rounded-xl border border-white/[0.08] bg-[#09090B] p-3.5">
              <div className="text-[11px] font-medium text-[#A1A1AA]">
                UI Freeze Prevention
              </div>
              <div className="mt-1 font-mono text-xl font-semibold text-[#FAFAFA] tabular-nums">
                {report.predictive.metrics.uiFreezeTimeMs}ms freeze
              </div>
              <div className="mt-0.5 font-mono text-[11px] text-[#A1A1AA] tabular-nums">
                -{report.summary.freezeReductionPct}% vs {report.reactive.metrics.uiFreezeTimeMs.toLocaleString()}ms reactive
              </div>
            </div>
          </div>

          <figure className="rounded-xl border border-white/[0.08] bg-[#09090B] p-4">
            <figcaption className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-medium text-[#FAFAFA]">
                Visual A/B Comparison (lower bar = better)
              </span>
              <span className="flex items-center gap-3 text-[11px]">
                <span className="inline-flex items-center gap-1.5 text-rose-400">
                  <span className="inline-block size-2 rounded-sm bg-rose-400" />
                  Standard Reactive
                </span>
                <span className="inline-flex items-center gap-1.5 text-[#FAFAFA]">
                  <span className="inline-block size-2 rounded-sm bg-[#FAFAFA]" />
                  WebPulse Predictive
                </span>
              </span>
            </figcaption>
            <svg
              role="img"
              aria-label="Bar chart comparing Standard Reactive Mode versus WebPulse Predictive Mode across freeze time, failed requests, bandwidth, search latency, and lost writes"
              viewBox="0 0 680 155"
              className="block h-36 w-full"
            >
              {[
                {
                  label: 'UI Freeze (ms)',
                  reactiveVal: report.reactive.metrics.uiFreezeTimeMs,
                  predictiveVal: report.predictive.metrics.uiFreezeTimeMs,
                  y: 10,
                },
                {
                  label: 'Failed Reqs (%)',
                  reactiveVal: report.reactive.metrics.failedRequestsPct,
                  predictiveVal: report.predictive.metrics.failedRequestsPct,
                  y: 40,
                },
                {
                  label: 'Bandwidth (KB)',
                  reactiveVal: report.reactive.metrics.bytesTransferredKb,
                  predictiveVal: report.predictive.metrics.bytesTransferredKb,
                  y: 70,
                },
                {
                  label: 'Avg Search (ms)',
                  reactiveVal: report.reactive.avgSearchLatencyMs,
                  predictiveVal: report.predictive.avgSearchLatencyMs,
                  y: 100,
                },
                {
                  label: 'Lost Writes',
                  reactiveVal: report.reactive.metrics.dataLostCount,
                  predictiveVal: report.predictive.metrics.dataLostCount,
                  y: 130,
                },
              ].map((row) => {
                const maxVal = Math.max(row.reactiveVal, row.predictiveVal, 1);
                const maxBarW = 470;
                const rW = Math.max(4, (row.reactiveVal / maxVal) * maxBarW);
                const pW = Math.max(
                  row.predictiveVal === 0 ? 3 : 6,
                  (row.predictiveVal / maxVal) * maxBarW,
                );
                return (
                  <g key={row.label} transform={`translate(0, ${row.y})`}>
                    <text
                      x={0}
                      y={12}
                      fill="#a1a1aa"
                      fontSize="11"
                      fontFamily="Inter, sans-serif"
                    >
                      {row.label}
                    </text>
                    <rect
                      x={135}
                      y={1}
                      width={rW}
                      height={8}
                      rx={3}
                      fill="#fb7185"
                    />
                    <rect
                      x={135}
                      y={11}
                      width={pW}
                      height={8}
                      rx={3}
                      fill="#fafafa"
                    />
                  </g>
                );
              })}
            </svg>
          </figure>

          <div
            tabIndex={0}
            role="region"
            aria-labelledby={captionId}
            className="benchmark-table-wrapper rounded-xl border border-white/[0.08] bg-[#09090B]"
          >
            <table className="benchmark-table text-left text-xs sm:text-sm">
              <caption
                id={captionId}
                className="border-b border-white/[0.08] bg-white/[0.02] px-4 py-2 text-left text-[11px] font-medium tracking-wider text-[#A1A1AA] uppercase"
              >
                45s Train Tunnel Benchmark Results ({report.usedLiveBackend ? 'Verified against Live Hono + Neon Server' : 'Deterministic Physics Sandbox'})
              </caption>
              <thead className="bg-[#111114] text-[11px] uppercase text-zinc-500">
                <tr>
                  <th scope="col" className="px-4 py-2.5 font-medium">
                    Metric
                  </th>
                  <th scope="col" className="px-4 py-2.5 font-medium text-rose-400">
                    Standard Reactive
                  </th>
                  <th scope="col" className="px-4 py-2.5 font-medium text-[#FAFAFA]">
                    WebPulse Predictive
                  </th>
                  <th scope="col" className="px-4 py-2.5 font-medium text-emerald-300">
                    Measured Delta
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.06] font-mono text-xs tabular-nums sm:text-sm">
                <tr>
                  <th scope="row" className="px-4 py-2.5 font-sans font-medium text-[#FAFAFA]">
                    UI Freeze Time (ms)
                  </th>
                  <td data-label="Standard Reactive" className="px-4 py-2.5 text-rose-400">
                    {report.reactive.metrics.uiFreezeTimeMs.toLocaleString()} ms
                  </td>
                  <td data-label="WebPulse Predictive" className="px-4 py-2.5 text-[#FAFAFA]">
                    {report.predictive.metrics.uiFreezeTimeMs.toLocaleString()} ms
                  </td>
                  <td data-label="Advantage" className="px-4 py-2.5 text-emerald-300">
                    -{report.summary.freezeReductionPct}% stall time
                  </td>
                </tr>

                <tr>
                  <th scope="row" className="px-4 py-2.5 font-sans font-medium text-[#FAFAFA]">
                    Failed Requests (%)
                  </th>
                  <td data-label="Standard Reactive" className="px-4 py-2.5 text-rose-400">
                    {report.reactive.metrics.failedRequestsPct.toFixed(1)}% ({report.reactive.metrics.failedRequestsCount}/{report.reactive.metrics.totalRequestsCount})
                  </td>
                  <td data-label="WebPulse Predictive" className="px-4 py-2.5 text-[#FAFAFA]">
                    {report.predictive.metrics.failedRequestsPct.toFixed(1)}% ({report.predictive.metrics.failedRequestsCount}/{report.predictive.metrics.totalRequestsCount})
                  </td>
                  <td data-label="Advantage" className="px-4 py-2.5 text-emerald-300">
                    {report.summary.failureReductionPctPoints >= 0
                      ? `-${report.summary.failureReductionPctPoints.toFixed(1)} pts errors`
                      : `+${Math.abs(report.summary.failureReductionPctPoints).toFixed(1)} pts errors`}
                  </td>
                </tr>

                <tr>
                  <th scope="row" className="px-4 py-2.5 font-sans font-medium text-[#FAFAFA]">
                    Total Bandwidth (KB)
                  </th>
                  <td data-label="Standard Reactive" className="px-4 py-2.5 text-rose-400">
                    {report.reactive.metrics.bytesTransferredKb.toFixed(2)} KB
                  </td>
                  <td data-label="WebPulse Predictive" className="px-4 py-2.5 text-[#FAFAFA]">
                    {report.predictive.metrics.bytesTransferredKb.toFixed(2)} KB
                  </td>
                  <td data-label="Advantage" className="px-4 py-2.5 text-emerald-300">
                    {report.summary.bandwidthSavedDeltaKb.toFixed(1)} KB saved (-{report.summary.bandwidthSavedPct}%)
                  </td>
                </tr>

                <tr>
                  <th scope="row" className="px-4 py-2.5 font-sans font-medium text-[#FAFAFA]">
                    Avg Search Latency (ms)
                  </th>
                  <td data-label="Standard Reactive" className="px-4 py-2.5 text-rose-400">
                    {report.reactive.avgSearchLatencyMs.toFixed(1)} ms
                  </td>
                  <td data-label="WebPulse Predictive" className="px-4 py-2.5 text-[#FAFAFA]">
                    {report.predictive.avgSearchLatencyMs.toFixed(1)} ms
                  </td>
                  <td data-label="Advantage" className="px-4 py-2.5 text-emerald-300">
                    -{report.summary.searchLatencyReductionPct}% ({report.summary.searchSpeedupFactor}x faster)
                  </td>
                </tr>

                <tr>
                  <th scope="row" className="px-4 py-2.5 font-sans font-medium text-[#FAFAFA]">
                    Lost User Writes
                  </th>
                  <td data-label="Standard Reactive" className="px-4 py-2.5 text-rose-400">
                    {report.reactive.metrics.dataLostCount} lost
                  </td>
                  <td data-label="WebPulse Predictive" className="px-4 py-2.5 text-emerald-300">
                    <span className="inline-flex items-center gap-1">
                      <IconShieldCheck className="size-3.5 text-emerald-400" />
                      {report.predictive.metrics.dataLostCount} lost ({report.predictive.metrics.deduplicatedWritesCount} dedup)
                    </span>
                  </td>
                  <td data-label="Advantage" className="px-4 py-2.5 text-emerald-300">
                    {report.summary.writesProtectedCount} writes protected
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}
