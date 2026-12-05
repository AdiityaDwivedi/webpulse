import { useCallback, useEffect, useId, useRef, useState, type DragEvent } from 'react';
import { ArenaSimulationEngine, type ArenaEngineSnapshot } from '../../arena/arenaRunner';
import {
  createClientFallbackArenaVideoSource,
  createDefaultArenaVideoSource,
  prepareCustomVideoFile,
  type CustomVideoPrepProgress,
  type PreparedArenaVideo,
} from '../../arena/customVideoPreparer';
import { supportsCompressionStream } from '../../network/adaptiveFetch';
import { createWebPulseDb } from '../../network/db';
import { useNetwork } from '../../network/NetworkProvider';
import { resolveApiUrl } from '../../network/apiUrl';
import {
  IconCheck,
  IconChevronDown,
  IconPause,
  IconPlay,
  IconRefresh,
  IconShieldCheck,
  IconUpload,
} from '../Icons';
import { LiveAdaptationRail } from '../LiveAdaptationRail';
import { buildArenaTelemetryView } from '../liveTelemetryView';
import { ArenaTimelineGraph } from './ArenaTimelineGraph';
import { ArenaVideoPane } from './ArenaVideoPane';
import { ArenaWinnerDialog } from './ArenaWinnerDialog';

interface SplitScreenVideoArenaProps {
  onSnapshotChange?: (snapshot: ArenaEngineSnapshot | null) => void;
}

export function SplitScreenVideoArena({ onSnapshotChange }: SplitScreenVideoArenaProps = {}) {
  const { runtime } = useNetwork();

  const [videoSource, setVideoSource] = useState<PreparedArenaVideo | null>(null);
  const [sourceError, setSourceError] = useState<string | null>(null);
  const [uploadProgress, setUploadProgress] = useState<CustomVideoPrepProgress | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [audioSide, setAudioSide] = useState<'none' | 'left' | 'right'>('none');
  const [winnerOpen, setWinnerOpen] = useState(false);
  const [sourceDrawerOpen, setSourceDrawerOpen] = useState(false);

  const fileInputId = useId();
  const speedSelectId = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const videoSourceRef = useRef<PreparedArenaVideo | null>(null);
  const arenaOutboxDbRef = useRef<ReturnType<typeof createWebPulseDb> | null>(null);
  if (!arenaOutboxDbRef.current) {
    arenaOutboxDbRef.current = createWebPulseDb({ name: 'webpulse-arena-outbox-db' });
  }
  const engineRef = useRef<ArenaSimulationEngine | null>(null);
  const winnerShownForRunRef = useRef(false);

  if (!engineRef.current) {
    engineRef.current = new ArenaSimulationEngine({
      getVideoSource: () => {
        const src = videoSourceRef.current;
        if (!src) {
          throw new Error('Arena video source not ready yet');
        }
        return src;
      },
      db: arenaOutboxDbRef.current,
      searchDb: runtime.db,
      speedMultiplier: 1,
      searchFetcher: async (query, signal) => {
        const t0 = performance.now();
        const res = await fetch(resolveApiUrl('/api/compute/search'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query, limit: 10, offset: 0 }),
          signal,
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const json = (await res.json()) as { totalCount?: number };
        return {
          count: json.totalCount ?? 0,
          latencyMs: Math.round(performance.now() - t0),
        };
      },
      notePersister: async (payload) => {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          'Idempotency-Key': payload.idempotencyKey,
        };
        let body: BodyInit;
        if (payload.compressedBody && supportsCompressionStream()) {
          headers['Content-Encoding'] = 'gzip';
          headers['X-Network-Mode'] = 'lite';
          const copy = new Uint8Array(payload.compressedBody.byteLength);
          copy.set(payload.compressedBody);
          body = copy;
        } else {
          body = JSON.stringify({
            id: payload.id,
            moduleId: null,
            title: payload.title,
            body: payload.body,
            tags: ['adaptive-video', 'tunnel-sync'],
            version: 1,
            clientUpdatedAt: new Date().toISOString(),
          });
        }
        try {
          const res = await fetch(
            resolveApiUrl(`/api/notes/${encodeURIComponent(payload.id)}`),
            {
            method: 'PUT',
            headers,
            body,
          });
          return res.ok;
        } catch {
          return false;
        }
      },
    });
  }

  const [snapshot, setSnapshot] = useState<ArenaEngineSnapshot>(() =>
    engineRef.current!.getSnapshot(),
  );

  const loadDefaultVideo = useCallback(async () => {
    setSourceError(null);
    setUploadProgress(null);
    engineRef.current?.reset();
    try {
      const next = await createDefaultArenaVideoSource();
      const prev = videoSourceRef.current;
      videoSourceRef.current = next;
      setVideoSource(next);
      if (prev && prev !== next) {
        prev.dispose();
      }
    } catch (err) {
      const fallback = createClientFallbackArenaVideoSource();
      const prev = videoSourceRef.current;
      videoSourceRef.current = fallback;
      setVideoSource(fallback);
      if (prev && prev !== fallback) {
        prev.dispose();
      }
      setSourceError(
        err instanceof Error
          ? `${err.message} — using local fallback stream`
          : 'Demo manifest unavailable — using local fallback stream',
      );
    }
  }, []);

  useEffect(() => {
    void loadDefaultVideo();
  }, [loadDefaultVideo]);

  useEffect(() => {
    const engine = engineRef.current;
    if (!engine) {
      return;
    }
    onSnapshotChange?.(engine.getSnapshot());
    const unsub = engine.subscribe((next) => {
      setSnapshot(next);
      onSnapshotChange?.(next);
      if (
        next.status === 'COMPLETED' &&
        next.winnerSummary &&
        !winnerShownForRunRef.current
      ) {
        winnerShownForRunRef.current = true;
        setWinnerOpen(true);
      }
    });
    return () => {
      unsub();
      onSnapshotChange?.(null);
      engine.dispose();
      videoSourceRef.current?.dispose();
    };
  }, [onSnapshotChange]);

  const handleUploadFile = async (file: File) => {
    setSourceError(null);
    engineRef.current?.reset();
    try {
      const prepared = await prepareCustomVideoFile(file, (prog) => {
        setUploadProgress(prog);
      });
      const prev = videoSourceRef.current;
      videoSourceRef.current = prepared;
      setVideoSource(prepared);
      if (prev && prev !== prepared) {
        prev.dispose();
      }
    } catch (err) {
      setUploadProgress(null);
      setSourceError(
        err instanceof Error ? err.message : 'Failed to prepare uploaded video file.',
      );
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragOver(false);
    const file = e.dataTransfer?.files?.[0];
    if (file) {
      void handleUploadFile(file);
    }
  };

  const handleStartOrToggle = () => {
    const engine = engineRef.current;
    if (!engine || !videoSource) {
      return;
    }
    if (snapshot.status === 'RUNNING') {
      engine.pause();
    } else {
      if (snapshot.status === 'IDLE' || snapshot.status === 'COMPLETED') {
        winnerShownForRunRef.current = false;
        setWinnerOpen(false);
      }
      void engine.start();
    }
  };

  const handleReset = () => {
    winnerShownForRunRef.current = false;
    setWinnerOpen(false);
    engineRef.current?.reset();
  };

  const handleReplayFromWinner = () => {
    winnerShownForRunRef.current = false;
    setWinnerOpen(false);
    engineRef.current?.reset();
    void engineRef.current?.start();
  };

  const isRunning = snapshot.status === 'RUNNING';
  const isCompleted = snapshot.status === 'COMPLETED';
  const isPreparingUpload = uploadProgress !== null && uploadProgress.stage !== 'READY';

  return (
    <div data-testid="split-screen-arena" className="flex flex-col gap-2.5">
      {/* Compact Hero Action Row + Expandable Source/Upload Picker */}
      <section
        aria-labelledby="arena-hero-heading"
        className="wp-surface rounded-xl border border-white/[0.08] bg-[#111114] px-3.5 py-2.5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <h1
              id="arena-hero-heading"
              className="text-sm font-semibold tracking-tight text-[#FAFAFA] sm:text-base"
            >
              Split-Screen Comparison
            </h1>
            <span className="hidden text-xs text-[#A1A1AA] md:inline">
              Adaptive 720p/360p/144p streaming vs unadapted fixed HD across a 50s tunnel curve
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={speedSelectId} className="sr-only">
              Playback Speed
            </label>
            <select
              id={speedSelectId}
              aria-label="Playback Speed"
              value={snapshot.speedMultiplier}
              disabled={isRunning}
              onChange={(e) => engineRef.current?.setSpeedMultiplier(Number(e.target.value))}
              className="min-h-8 rounded-lg border border-white/[0.08] bg-[#09090B] px-2.5 font-mono text-xs text-[#FAFAFA] tabular-nums"
            >
              <option value={1}>1x (50s)</option>
              <option value={2}>2x (25s)</option>
              <option value={5}>5x (10s)</option>
            </select>

            <button
              type="button"
              disabled={!videoSource || isPreparingUpload}
              onClick={handleStartOrToggle}
              className={`inline-flex min-h-8 items-center gap-1.5 whitespace-nowrap rounded-lg px-3.5 text-xs font-semibold transition disabled:opacity-50 ${
                isRunning
                  ? 'border border-amber-400/50 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25'
                  : 'bg-[#FAFAFA] text-[#09090B] hover:bg-zinc-200'
              }`}
            >
              {isRunning ? (
                <>
                  <IconPause className="size-3.5" />
                  <span className="font-mono tabular-nums">Pause ({snapshot.elapsedSec.toFixed(1)}s)</span>
                </>
              ) : snapshot.status === 'PAUSED' ? (
                <>
                  <IconPlay className="size-3.5" />
                  <span className="font-mono tabular-nums">Resume ({snapshot.elapsedSec.toFixed(1)}s)</span>
                </>
              ) : isCompleted ? (
                <>
                  <IconPlay className="size-3.5" />
                  <span>Replay 50s Comparison</span>
                </>
              ) : (
                <>
                  <IconPlay className="size-3.5" />
                  <span>Start 50s Comparison</span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={handleReset}
              className="inline-flex min-h-8 items-center gap-1.5 whitespace-nowrap rounded-lg border border-white/[0.08] bg-white/[0.03] px-2.5 text-xs font-medium text-[#A1A1AA] hover:border-white/[0.18] hover:text-[#FAFAFA]"
            >
              <IconRefresh className="size-3.5" />
              <span>Reset</span>
            </button>

            {snapshot.winnerSummary && (
              <button
                type="button"
                onClick={() => setWinnerOpen(true)}
                className="inline-flex min-h-8 items-center gap-1.5 whitespace-nowrap rounded-lg border border-emerald-400/45 bg-emerald-500/10 px-2.5 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/20"
              >
                <IconShieldCheck className="size-3.5" />
                <span>View Summary</span>
              </button>
            )}
          </div>
        </div>

        {/* Collapsible Source & Custom Upload Drawer keeps entire Video Arena above the fold */}
        <details
          open={sourceDrawerOpen || isPreparingUpload}
          onToggle={(e) => setSourceDrawerOpen(e.currentTarget.open)}
          className="wp-disclosure mt-2 rounded-lg border border-white/[0.06] bg-[#09090B]/70 px-3 py-1.5"
        >
          <summary className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="inline-flex items-center gap-2 font-medium text-[#A1A1AA]">
              <IconChevronDown className="wp-disclosure-chevron size-3.5 text-zinc-400" />
              <span>
                Source:{' '}
                <strong className="font-mono text-[#FAFAFA] tabular-nums">
                  {videoSource?.sourceType === 'custom'
                    ? videoSource.title
                    : `216022_tiny.mp4 (${videoSource ? `${Math.round(videoSource.durationSec)}s` : '67s'} · 720p/360p/144p)`}
                </strong>
              </span>
            </span>
            <span className="text-[11px] text-zinc-400 hover:text-[#FAFAFA]">
              Upload custom .mp4 / .webm
            </span>
          </summary>

          <div className="mt-2.5 grid grid-cols-1 gap-2.5 pb-1 lg:grid-cols-12">
            <div className="flex flex-col justify-between rounded-lg border border-white/[0.08] bg-[#111114] p-3 lg:col-span-6">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold text-[#FAFAFA]">
                      Demo Video: 216022_tiny.mp4 ({videoSource ? `${Math.round(videoSource.durationSec)}s` : '67s'} · 2s chunks)
                    </span>
                    {videoSource?.sourceType === 'default' && (
                      <span className="inline-flex items-center gap-1 rounded-full border border-emerald-400/40 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                        <IconCheck className="size-3" />
                        Active
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 text-[11px] text-[#A1A1AA]">
                    Aligned multi-bitrate WebM chunks (720p HD, 360p SD, 144p Low Saver).
                  </p>
                </div>

                <button
                  type="button"
                  disabled={isRunning}
                  onClick={() => void loadDefaultVideo()}
                  className="min-h-8 whitespace-nowrap rounded-lg border border-white/[0.12] bg-white/[0.04] px-3 text-xs font-medium text-[#FAFAFA] hover:bg-white/[0.08] disabled:opacity-50"
                >
                  Load Demo Video
                </button>
              </div>
            </div>

            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragOver(true);
              }}
              onDragLeave={() => setIsDragOver(false)}
              onDrop={handleDrop}
              className={`flex flex-col justify-between rounded-lg border border-dashed p-3 transition lg:col-span-6 ${
                isDragOver
                  ? 'border-white/50 bg-white/[0.06]'
                  : videoSource?.sourceType === 'custom'
                    ? 'border-white/30 bg-[#111114]'
                    : 'border-white/[0.12] bg-[#111114] hover:border-white/25'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <IconUpload className="size-4 shrink-0 text-[#A1A1AA]" />
                    <label
                      htmlFor={fileInputId}
                      className="cursor-pointer text-xs font-semibold text-[#FAFAFA]"
                    >
                      Upload Custom Test Video (.mp4/.webm, 60-90s, max 25MB)
                    </label>
                  </div>
                  <p className="mt-0.5 text-[11px] text-[#A1A1AA]">
                    Prepares lightweight adaptive fallbacks alongside your clip.
                  </p>
                </div>

                <div>
                  <input
                    ref={fileInputRef}
                    id={fileInputId}
                    type="file"
                    accept=".mp4,.webm,video/mp4,video/webm"
                    disabled={isRunning || isPreparingUpload}
                    onChange={(e) => {
                      const picked = e.target.files?.[0];
                      if (picked) {
                        void handleUploadFile(picked);
                      }
                      e.target.value = '';
                    }}
                    className="visually-hidden"
                  />
                  <button
                    type="button"
                    disabled={isRunning || isPreparingUpload}
                    onClick={() => fileInputRef.current?.click()}
                    className="min-h-8 whitespace-nowrap rounded-lg border border-white/[0.12] bg-white/[0.04] px-3 text-xs font-medium text-[#FAFAFA] hover:bg-white/[0.08] disabled:opacity-50"
                  >
                    Choose File
                  </button>
                </div>
              </div>

              {uploadProgress && (
                <div className="mt-2">
                  <div className="flex items-center justify-between text-[11px] text-[#FAFAFA]">
                    <span>{uploadProgress.message}</span>
                    <span className="font-mono tabular-nums">{uploadProgress.pct}%</span>
                  </div>
                  <progress
                    value={uploadProgress.pct}
                    max={100}
                    className="mt-1 h-1.5 w-full overflow-hidden rounded-full accent-white"
                  />
                </div>
              )}

              {sourceError && (
                <p
                  role="alert"
                  className="mt-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 text-xs text-rose-300"
                >
                  {sourceError}
                </p>
              )}
            </div>
          </div>
        </details>
      </section>

      {/* Compact 50s Auto-Degrading Network Timeline & Curve */}
      <ArenaTimelineGraph
        elapsedSec={snapshot.elapsedSec}
        timelinePoint={snapshot.timelinePoint}
        predictionState={snapshot.predictionState}
        rttSlopeMsPerSec={snapshot.rttSlopeMsPerSec}
        amberCountdownText={snapshot.amberCountdownText}
        predictionTriggeredAtSec={snapshot.predictionTriggeredAtSec}
        disabledScrub={isRunning}
        onSeek={(sec) => engineRef.current?.seekTo(sec)}
      />

      {/* Horizontal Live Adaptation Rail + Expandable Telemetry Inspector */}
      <LiveAdaptationRail telemetry={buildArenaTelemetryView(snapshot)} />

      {/* Hero Side-by-Side Comparison Panes */}
      {videoSource ? (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 lg:items-stretch">
          <ArenaVideoPane
            pane={snapshot.left}
            runEpoch={snapshot.runEpoch}
            chunksMap={engineRef.current!.getChunkMap('left')}
            videoSource={videoSource}
            isRunning={isRunning}
            speedMultiplier={snapshot.speedMultiplier}
            isAudioEnabled={audioSide === 'left'}
            onToggleAudioFocus={() =>
              setAudioSide((prev) => (prev === 'left' ? 'none' : 'left'))
            }
          />
          <ArenaVideoPane
            pane={snapshot.right}
            runEpoch={snapshot.runEpoch}
            chunksMap={engineRef.current!.getChunkMap('right')}
            videoSource={videoSource}
            isRunning={isRunning}
            speedMultiplier={snapshot.speedMultiplier}
            isAudioEnabled={audioSide === 'right'}
            onToggleAudioFocus={() =>
              setAudioSide((prev) => (prev === 'right' ? 'none' : 'right'))
            }
          />
        </div>
      ) : (
        <div className="rounded-2xl border border-white/[0.08] bg-[#111114] p-8 text-center text-sm text-[#A1A1AA]">
          Preparing adaptive video streams...
        </div>
      )}

      {/* Modal Winner Card */}
      <ArenaWinnerDialog
        summary={snapshot.winnerSummary}
        open={winnerOpen}
        onClose={() => setWinnerOpen(false)}
        onReplay={handleReplayFromWinner}
      />
    </div>
  );
}
