import { useEffect, useRef, useState } from 'react';
import type { ArenaVideoTier } from '@webpulse/shared';
import type { ArenaPaneState } from '../../arena/arenaRunner';
import type { DecodedArenaChunk } from '../../arena/chunkCodec';
import type { PreparedArenaVideo } from '../../arena/customVideoPreparer';
import {
  IconAlertTriangle,
  IconCheck,
  IconCpu,
  IconDatabase,
  IconPause,
  IconSignal,
  IconVolume,
} from '../Icons';

interface ArenaVideoPaneProps {
  pane: ArenaPaneState;
  runEpoch: number;
  chunksMap: ReadonlyMap<number, DecodedArenaChunk>;
  videoSource: PreparedArenaVideo;
  isRunning: boolean;
  speedMultiplier: number;
  isAudioEnabled: boolean;
  onToggleAudioFocus: () => void;
}

const MSE_WEBM_CODEC = 'video/webm; codecs="vp8"';

function supportsWebmMse(): boolean {
  try {
    return (
      typeof globalThis.MediaSource === 'function' &&
      typeof MediaSource.isTypeSupported === 'function' &&
      MediaSource.isTypeSupported(MSE_WEBM_CODEC)
    );
  } catch {
    return false;
  }
}

function formatTierName(
  tier: ArenaVideoTier,
  tierSummary?: PreparedArenaVideo['tierSummary'],
): string {
  const entry = tierSummary?.[tier];
  if (entry) {
    return entry.label;
  }
  switch (tier) {
    case 'HD_1080P':
      return '720p HD (~3.5 Mbps)';
    case 'SD_360P':
      return '360p SD (~560 kbps)';
    case 'LOW_144P':
      return '144p Low Saver (~110 kbps)';
    case 'AUDIO_CAPTIONS':
      return 'Audio + Captions (~110 kbps)';
  }
}

function formatShortTier(tier: ArenaVideoTier): string {
  switch (tier) {
    case 'HD_1080P':
      return '720p HD';
    case 'SD_360P':
      return '360p SD';
    case 'LOW_144P':
      return '144p Low';
    case 'AUDIO_CAPTIONS':
      return '144p + Audio';
  }
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatClock(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function ArenaVideoPane({
  pane,
  runEpoch,
  chunksMap,
  videoSource,
  isRunning,
  speedMultiplier,
  isAudioEnabled,
  onToggleAudioFocus,
}: ArenaVideoPaneProps) {
  const isPredictive = pane.side === 'right';
  const mseVideoRef = useRef<HTMLVideoElement | null>(null);
  const customVideoRef = useRef<HTMLVideoElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const [mseFailed, setMseFailed] = useState(false);
  const [liveResolution, setLiveResolution] = useState<string | null>(null);
  const [hasMseFrame, setHasMseFrame] = useState(false);

  const mseEnabled =
    !mseFailed &&
    videoSource.sourceType === 'default' &&
    supportsWebmMse() &&
    (pane.activeChunk?.webmCluster !== null || pane.chunkRevision === 0);

  const mseStateRef = useRef<{
    mediaSource: MediaSource | null;
    sourceBuffer: SourceBuffer | null;
    objectUrl: string | null;
    nextAppendSeq: number;
    lastInitTier: ArenaVideoTier | null;
    pendingCluster: DecodedArenaChunk | null;
    sourceOpen: boolean;
  }>({
    mediaSource: null,
    sourceBuffer: null,
    objectUrl: null,
    nextAppendSeq: 0,
    lastInitTier: null,
    pendingCluster: null,
    sourceOpen: false,
  });

  // Setup & reset MSE MediaSource cleanly whenever videoSource resets or run resets
  useEffect(() => {
    const videoEl = mseVideoRef.current;
    if (!mseEnabled || !videoEl) {
      return;
    }

    const ms = new MediaSource();
    const objectUrl = URL.createObjectURL(ms);
    const state = {
      mediaSource: ms,
      sourceBuffer: null as SourceBuffer | null,
      objectUrl,
      nextAppendSeq: 0,
      lastInitTier: null as ArenaVideoTier | null,
      pendingCluster: null as DecodedArenaChunk | null,
      sourceOpen: false,
    };
    mseStateRef.current = state;
    setLiveResolution(null);
    setHasMseFrame(false);

    const tryFlushQueue = () => {
      const sb = state.sourceBuffer;
      if (!state.sourceOpen || !sb || sb.updating || ms.readyState !== 'open') {
        return;
      }

      try {
        if (state.pendingCluster) {
          const chunk = state.pendingCluster;
          state.pendingCluster = null;
          if (chunk.webmCluster && chunk.webmCluster.byteLength > 0) {
            const copy = new Uint8Array(chunk.webmCluster.byteLength);
            copy.set(chunk.webmCluster);
            sb.appendBuffer(copy);
            state.nextAppendSeq = chunk.seq + 1;
            return;
          }
          state.nextAppendSeq = chunk.seq + 1;
        }

        const nextChunk = chunksMap.get(state.nextAppendSeq);
        if (!nextChunk || !nextChunk.webmCluster) {
          return;
        }

        if (nextChunk.webmInit && state.lastInitTier !== nextChunk.tier) {
          if (
            state.lastInitTier !== null &&
            typeof (sb as SourceBuffer & { changeType?: (t: string) => void }).changeType ===
              'function'
          ) {
            try {
              (sb as SourceBuffer & { changeType: (t: string) => void }).changeType(
                nextChunk.mimeCodec ?? MSE_WEBM_CODEC,
              );
            } catch {
              // Some Chromium versions handle bare init segment without changeType cleanly
            }
          }
          state.lastInitTier = nextChunk.tier;
          state.pendingCluster = nextChunk;
          const initCopy = new Uint8Array(nextChunk.webmInit.byteLength);
          initCopy.set(nextChunk.webmInit);
          sb.appendBuffer(initCopy);
          return;
        }

        const clusterCopy = new Uint8Array(nextChunk.webmCluster.byteLength);
        clusterCopy.set(nextChunk.webmCluster);
        sb.appendBuffer(clusterCopy);
        state.nextAppendSeq = nextChunk.seq + 1;
      } catch {
        setMseFailed(true);
      }
    };

    const onSourceOpen = () => {
      if (mseStateRef.current !== state || ms.readyState !== 'open') {
        return;
      }
      try {
        const sb = ms.addSourceBuffer(MSE_WEBM_CODEC);
        sb.mode = 'segments';
        state.sourceBuffer = sb;
        state.sourceOpen = true;
        sb.addEventListener('updateend', tryFlushQueue);
        tryFlushQueue();
      } catch {
        setMseFailed(true);
      }
    };

    ms.addEventListener('sourceopen', onSourceOpen);
    videoEl.src = objectUrl;

    return () => {
      ms.removeEventListener('sourceopen', onSourceOpen);
      if (state.sourceBuffer) {
        state.sourceBuffer.removeEventListener('updateend', tryFlushQueue);
      }
      if (ms.readyState === 'open') {
        try {
          ms.endOfStream();
        } catch {
          // Ignore teardown race
        }
      }
      videoEl.removeAttribute('src');
      videoEl.load();
      URL.revokeObjectURL(objectUrl);
    };
  }, [mseEnabled, videoSource.id, runEpoch]);

  // Pump newly arriving 2s segments cleanly into SourceBuffer in contiguous seq order
  useEffect(() => {
    const state = mseStateRef.current;
    const sb = state.sourceBuffer;
    const ms = state.mediaSource;
    if (
      !mseEnabled ||
      !state.sourceOpen ||
      !sb ||
      sb.updating ||
      !ms ||
      ms.readyState !== 'open'
    ) {
      return;
    }

    try {
      const nextChunk = chunksMap.get(state.nextAppendSeq);
      if (!nextChunk || !nextChunk.webmCluster) {
        return;
      }

      if (nextChunk.webmInit && state.lastInitTier !== nextChunk.tier) {
        if (
          state.lastInitTier !== null &&
          typeof (sb as SourceBuffer & { changeType?: (t: string) => void }).changeType ===
            'function'
        ) {
          try {
            (sb as SourceBuffer & { changeType: (t: string) => void }).changeType(
              nextChunk.mimeCodec ?? MSE_WEBM_CODEC,
            );
          } catch {
            // Safe fallback
          }
        }
        state.lastInitTier = nextChunk.tier;
        state.pendingCluster = nextChunk;
        const initCopy = new Uint8Array(nextChunk.webmInit.byteLength);
        initCopy.set(nextChunk.webmInit);
        sb.appendBuffer(initCopy);
        return;
      }

      const clusterCopy = new Uint8Array(nextChunk.webmCluster.byteLength);
      clusterCopy.set(nextChunk.webmCluster);
      sb.appendBuffer(clusterCopy);
      state.nextAppendSeq = nextChunk.seq + 1;
    } catch {
      setMseFailed(true);
    }
  }, [mseEnabled, chunksMap, pane.chunkRevision]);

  // Keep native MSE <video> playback locked to playhead & freeze state
  useEffect(() => {
    const videoEl = mseVideoRef.current;
    if (!mseEnabled || !videoEl) {
      return;
    }

    videoEl.playbackRate = Math.max(0.5, Math.min(8, speedMultiplier));

    if (pane.isFrozen || !isRunning) {
      if (!videoEl.paused && typeof videoEl.pause === 'function') {
        videoEl.pause();
      }
      return;
    }

    // Clamp drift or micro-gaps cleanly within buffered MSE ranges
    if (Math.abs(videoEl.currentTime - pane.playheadSec) > 0.75) {
      try {
        const ranges = videoEl.buffered;
        for (let r = 0; r < ranges.length; r++) {
          const start = ranges.start(r);
          const end = ranges.end(r);
          if (pane.playheadSec >= start && pane.playheadSec <= end) {
            videoEl.currentTime = pane.playheadSec;
            break;
          }
          if (start > pane.playheadSec && start - pane.playheadSec <= 0.25) {
            videoEl.currentTime = start + 0.01;
            break;
          }
        }
      } catch {
        // Ignore seek while metadata opens
      }
    }

    if (videoEl.paused && typeof videoEl.play === 'function') {
      void videoEl.play().catch(() => undefined);
    }
  }, [mseEnabled, isRunning, pane.isFrozen, pane.playheadSec, speedMultiplier]);

  // Custom uploaded video native <video> HD sync
  const useCustomNativeVideo =
    videoSource.sourceType === 'custom' &&
    videoSource.originalObjectUrl !== null &&
    pane.activeTier === 'HD_1080P';

  useEffect(() => {
    const vidEl = customVideoRef.current;
    if (!vidEl || !useCustomNativeVideo) {
      return;
    }
    vidEl.playbackRate = Math.max(0.5, Math.min(8, speedMultiplier));
    if (Math.abs(vidEl.currentTime - pane.playheadSec) > 0.7) {
      try {
        vidEl.currentTime = pane.playheadSec;
      } catch {
        // Ignore seek during load
      }
    }
    if (isRunning && !pane.isFrozen) {
      if (vidEl.paused && typeof vidEl.play === 'function') {
        void vidEl.play().catch(() => undefined);
      }
    } else if (!vidEl.paused && typeof vidEl.pause === 'function') {
      vidEl.pause();
    }
  }, [useCustomNativeVideo, pane.playheadSec, isRunning, pane.isFrozen, speedMultiplier]);

  // Optional audio chunk playback for custom uploads containing an audio stream
  const activeChunk = pane.activeChunk;
  useEffect(() => {
    const audioEl = audioRef.current;
    if (!audioEl) {
      return;
    }
    if (
      isRunning &&
      !pane.isFrozen &&
      isAudioEnabled &&
      videoSource.hasAudioTrack &&
      activeChunk?.audioUrl
    ) {
      if (audioEl.src !== activeChunk.audioUrl) {
        audioEl.src = activeChunk.audioUrl;
      }
      if (typeof audioEl.play === 'function') {
        void audioEl.play().catch(() => undefined);
      }
    } else if (!audioEl.paused && typeof audioEl.pause === 'function') {
      audioEl.pause();
    }
  }, [
    isRunning,
    pane.isFrozen,
    isAudioEnabled,
    videoSource.hasAudioTrack,
    activeChunk?.audioUrl,
  ]);

  const activeVisualUrl = activeChunk?.imageUrl ?? pane.lastVisualUrl;
  const isLowQualityMode =
    pane.activeTier === 'LOW_144P' || pane.activeTier === 'AUDIO_CAPTIONS';
  const currentSeq = Math.max(0, Math.floor(pane.playheadSec / 2));
  const captionText =
    activeChunk?.caption ?? videoSource.getCaptionForSeq(currentSeq);

  const borderClass = isPredictive
    ? 'border-white/[0.12] bg-[#111114]'
    : 'border-white/[0.08] bg-[#111114]';

  const tierPillClass =
    pane.activeTier === 'HD_1080P'
      ? 'border-white/[0.14] bg-black/75 text-[#FAFAFA]'
      : pane.activeTier === 'SD_360P'
        ? 'border-amber-400/50 bg-black/80 text-amber-200'
        : 'border-cyan-400/50 bg-black/80 text-cyan-200';

  return (
    <section
      data-testid={`arena-pane-${pane.side}`}
      aria-label={
        isPredictive
          ? 'WebPulse Adaptive Streaming Window'
          : 'Standard Web App Video Window'
      }
      className={`wp-surface flex min-w-0 flex-col rounded-2xl border p-3 ${borderClass}`}
    >
      {/* Window Header */}
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold tracking-tight text-[#FAFAFA]">
            {isPredictive
              ? 'WebPulse Adaptive Mode'
              : 'Standard Web App — No WebPulse'}
          </h2>
          <p className="text-[11px] text-[#A1A1AA]">
            {isPredictive
              ? 'Steps bitrate cleanly (720p -> 360p -> 144p) · 18s tunnel pre-buffer · offline queue'
              : 'Fixed 720p HD · shallow 4s buffer · stalls when signal drops'}
          </p>
        </div>

        {videoSource.hasAudioTrack ? (
          <button
            type="button"
            onClick={onToggleAudioFocus}
            aria-pressed={isAudioEnabled}
            className={`inline-flex min-h-7 items-center gap-1.5 whitespace-nowrap rounded-md border px-2 text-[11px] font-medium transition ${
              isAudioEnabled
                ? 'border-white/[0.25] bg-white/[0.10] text-[#FAFAFA]'
                : 'border-white/[0.08] bg-[#09090B] text-[#A1A1AA] hover:border-white/[0.18]'
            }`}
          >
            <IconVolume className="size-3" />
            <span>{isAudioEnabled ? 'Audio On' : 'Audio Muted'}</span>
          </button>
        ) : (
          <span className="rounded-md border border-white/[0.08] bg-[#09090B] px-2 py-0.5 font-mono text-[11px] text-[#A1A1AA] tabular-nums">
            {liveResolution ?? activeChunk?.resolution ?? '1280x720'}
          </span>
        )}
      </div>

      {/* Synchronized Video Viewport — Proportioned cleanly with tall graph above the fold on 1440x900 */}
      <div className="relative aspect-video max-h-[234px] w-full overflow-hidden rounded-xl border border-white/[0.08] bg-black">
        {mseEnabled ? (
          <>
            {!hasMseFrame && activeVisualUrl && (
              <img
                src={activeVisualUrl}
                alt={
                  isPredictive
                    ? 'WebPulse adaptive video preview frame'
                    : 'Standard web app HD preview frame'
                }
                className="absolute inset-0 h-full w-full object-cover"
              />
            )}
            <video
              ref={mseVideoRef}
              muted
              playsInline
              onLoadedData={() => setHasMseFrame(true)}
              onPlaying={() => setHasMseFrame(true)}
              onResize={(e) => {
                const v = e.currentTarget;
                if (v.videoWidth > 0 && v.videoHeight > 0) {
                  setHasMseFrame(true);
                  setLiveResolution(`${v.videoWidth}x${v.videoHeight}`);
                }
              }}
              className="relative h-full w-full object-cover"
            />
            {!hasMseFrame && !isRunning && pane.chunkRevision === 0 && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-xs text-zinc-500">
                Press Start 50s Comparison above to begin synchronized playback
              </div>
            )}
          </>
        ) : useCustomNativeVideo ? (
          <video
            ref={customVideoRef}
            src={videoSource.originalObjectUrl ?? undefined}
            muted={!isAudioEnabled}
            playsInline
            onResize={(e) => {
              const v = e.currentTarget;
              if (v.videoWidth > 0 && v.videoHeight > 0) {
                setLiveResolution(`${v.videoWidth}x${v.videoHeight}`);
              }
            }}
            className="h-full w-full object-cover"
          />
        ) : activeVisualUrl ? (
          <img
            src={activeVisualUrl}
            alt={
              isPredictive
                ? 'WebPulse adaptive video frame'
                : 'Standard web app HD video frame'
            }
            className={`h-full w-full object-cover transition duration-150 ${
              isLowQualityMode ? 'blur-[0.6px] contrast-95' : ''
            }`}
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center bg-[#09090B] text-xs text-[#A1A1AA]">
            {isRunning
              ? 'Loading initial segment...'
              : 'Press "Start 50s Comparison" above to begin'}
          </div>
        )}

        {/* Freeze / Rebuffer Stall Overlay — Crimson reserved strictly for Standard Mode freezes */}
        {pane.isFrozen && (
          <div
            data-testid={`arena-freeze-overlay-${pane.side}`}
            className="absolute inset-0 flex flex-col items-center justify-center bg-black/80 px-4 text-center backdrop-blur-[2px]"
          >
            <span className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/50 bg-rose-500/20 px-3 py-1 font-mono text-xs font-semibold text-rose-200 tabular-nums">
              <IconPause className="size-3.5 text-rose-400" />
              FROZEN · STALL #{pane.rebufferCount} ({pane.freezeTimeSec.toFixed(1)}s)
            </span>
            <p className="mt-1.5 max-w-sm text-[11px] text-[#A1A1AA]">
              {pane.freezeReason ?? 'Waiting for HD video download'}
            </p>
          </div>
        )}

        {/* Minimal Corner HUD Badges */}
        <div className="pointer-events-none absolute inset-x-2.5 top-2.5 flex items-center justify-between gap-2">
          <span
            className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[10px] font-medium backdrop-blur-sm ${tierPillClass}`}
          >
            <IconSignal className="size-3" />
            <span>{formatShortTier(pane.activeTier)}</span>
          </span>

          <span className="rounded-md border border-white/[0.10] bg-black/75 px-2 py-0.5 font-mono text-[10px] text-[#FAFAFA] tabular-nums backdrop-blur-sm">
            {formatClock(pane.playheadSec)} / {formatClock(videoSource.durationSec)}
          </span>
        </div>

        {/* Minimal Bottom Caption */}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/85 to-transparent px-3 pb-2 pt-5">
          <div className="truncate text-center text-[11px] text-[#A1A1AA]">
            {captionText}
          </div>
        </div>
      </div>

      <audio ref={audioRef} className="hidden" />

      {/* Clean Live Scoreboard Directly Underneath Pane */}
      <div className="mt-2.5 grid grid-cols-5 gap-1.5">
        <div className="rounded-lg border border-white/[0.06] bg-[#09090B] px-2 py-1.5">
          <div className="text-[10px] text-zinc-500">Freeze</div>
          <div
            data-testid={`counter-freeze-${pane.side}`}
            className={`mt-0.5 font-mono text-xs font-semibold tabular-nums ${
              pane.freezeTimeSec > 0 ? 'text-rose-400' : 'text-[#FAFAFA]'
            }`}
          >
            {pane.freezeTimeSec.toFixed(1)}s
          </div>
        </div>

        <div className="rounded-lg border border-white/[0.06] bg-[#09090B] px-2 py-1.5">
          <div className="text-[10px] text-zinc-500">Rebuffers</div>
          <div
            data-testid={`counter-rebuffer-${pane.side}`}
            className={`mt-0.5 font-mono text-xs font-semibold tabular-nums ${
              pane.rebufferCount > 0 ? 'text-rose-400' : 'text-[#FAFAFA]'
            }`}
          >
            {pane.rebufferCount}
          </div>
        </div>

        <div className="rounded-lg border border-white/[0.06] bg-[#09090B] px-2 py-1.5">
          <div className="text-[10px] text-zinc-500">Buffer</div>
          <div
            data-testid={`counter-buffer-${pane.side}`}
            className={`mt-0.5 font-mono text-xs font-semibold tabular-nums ${
              pane.bufferAheadSec >= 10
                ? 'text-cyan-300'
                : pane.isFrozen
                  ? 'text-rose-400'
                  : 'text-[#FAFAFA]'
            }`}
          >
            {pane.bufferAheadSec.toFixed(1)}s
          </div>
        </div>

        <div className="rounded-lg border border-white/[0.06] bg-[#09090B] px-2 py-1.5">
          <div className="text-[10px] text-zinc-500">Quality</div>
          <div
            data-testid={`counter-quality-${pane.side}`}
            className="mt-0.5 truncate font-mono text-xs font-semibold text-[#FAFAFA]"
          >
            {formatShortTier(pane.activeTier)}
          </div>
        </div>

        <div className="rounded-lg border border-white/[0.06] bg-[#09090B] px-2 py-1.5">
          <div className="text-[10px] text-zinc-500">Data</div>
          <div
            data-testid={`counter-mb-${pane.side}`}
            className="mt-0.5 truncate font-mono text-xs font-semibold text-[#FAFAFA] tabular-nums"
          >
            {formatMb(pane.totalBytesTransferred)}
          </div>
        </div>
      </div>

      {/* Compact Horizontal Blackout Tasks Row (t=28s & t=32s) */}
      <div className="mt-2 rounded-lg border border-white/[0.06] bg-[#09090B]/90 px-2.5 py-2">
        <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px]">
          <span className="flex items-center gap-1.5 font-medium text-[#A1A1AA]">
            {isPredictive ? (
              <IconCpu className="size-3 text-cyan-300" />
            ) : (
              <IconDatabase className="size-3 text-zinc-500" />
            )}
            <span>Blackout Actions (t=28s &amp; t=32s)</span>
          </span>

          {isPredictive && pane.gzipSavedBytes > 0 && (
            <span className="font-mono text-[10px] text-emerald-300 tabular-nums">
              Gzip saved {(pane.gzipSavedBytes / 1024).toFixed(1)} KB
            </span>
          )}
        </div>

        <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
          {pane.workloadEvents.map((evt) => {
            const pillColor =
              evt.status === 'FAILED'
                ? 'border-rose-500/40 bg-rose-500/10 text-rose-300'
                : evt.status === 'QUEUED'
                  ? 'border-amber-400/45 bg-amber-500/10 text-amber-200'
                  : evt.status === 'SYNCED' || evt.status === 'PASSED'
                    ? 'border-emerald-400/35 bg-emerald-500/[0.08] text-emerald-200'
                    : 'border-white/[0.06] bg-[#111114] text-zinc-500';

            const shortLabel =
              evt.kind === 'NOTE_SAVE'
                ? `${evt.atSec}s · Note`
                : `${evt.atSec}s · Search`;

            return (
              <div
                key={evt.id}
                data-testid={`workload-${evt.id}`}
                title={`${evt.label}: ${evt.detail}`}
                className={`flex items-center justify-between gap-1.5 rounded-md border px-2 py-1 text-[10px] ${pillColor}`}
              >
                <span className="truncate font-medium">{shortLabel}</span>
                <span className="inline-flex shrink-0 items-center gap-0.5 font-mono font-semibold uppercase">
                  {evt.status === 'FAILED' && <IconAlertTriangle className="size-2.5" />}
                  {(evt.status === 'PASSED' || evt.status === 'SYNCED') && (
                    <IconCheck className="size-2.5" />
                  )}
                  <span>{evt.status}</span>
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
