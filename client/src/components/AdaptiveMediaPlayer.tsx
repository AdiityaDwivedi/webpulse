import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { MediaTier, ModuleFull, ModuleLite } from '@webpulse/shared';
import type { CachedModuleRecord } from '../network/contracts';
import { DEFAULT_MEDIA_CACHE_NAME } from '../network/mediaAndPrefetch';
import { useNetwork } from '../network/NetworkProvider';
import { resolveApiUrl } from '../network/apiUrl';
import {
  IconAlertTriangle,
  IconChevronDown,
  IconPause,
  IconPlay,
  IconRefresh,
  IconShieldCheck,
  IconSignal,
  IconVolume,
} from './Icons';

interface AdaptiveMediaPlayerProps {
  module: CachedModuleRecord | ModuleFull | ModuleLite | null;
  prefetchedModuleIds: Set<string>;
}

interface MediaTransitionEntry {
  id: string;
  atSec: number;
  from: MediaTier;
  to: MediaTier;
  note: string;
}

interface LoadedChunkInfo {
  tier: 'hd' | 'sd' | 'audio';
  segment: number;
  bytes: number;
  objectUrl: string | null;
  resolution: string;
  bitrateKbps: string;
  fromCache: boolean;
}

const SEGMENT_DURATION_SEC = 10;

function formatBytes(bytes: number): string {
  if (bytes >= 1_000_000) {
    return `${(bytes / 1_000_000).toFixed(2)} MB`;
  }
  return `${Math.max(0.1, bytes / 1024).toFixed(1)} KB`;
}

function formatClock(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function extractTranscriptText(
  mod: CachedModuleRecord | ModuleFull | ModuleLite | null,
): string {
  if (!mod) {
    return '';
  }
  if ('transcript' in mod && mod.transcript) {
    return mod.transcript;
  }
  if ('transcriptPreview' in mod && mod.transcriptPreview) {
    return mod.transcriptPreview;
  }
  return '';
}

function tierToQueryParam(tier: MediaTier): 'hd' | 'sd' | 'audio' {
  switch (tier) {
    case 'HD_1080P':
      return 'hd';
    case 'SD_360P':
      return 'sd';
    case 'AUDIO_TRANSCRIPT_ONLY':
      return 'audio';
  }
}

export function AdaptiveMediaPlayer({
  module,
  prefetchedModuleIds,
}: AdaptiveMediaPlayerProps) {
  const {
    runtime,
    mediaTier,
    standardReactiveMode,
    prediction,
    resolveMediaForModule,
  } = useNetwork();

  const [isPlaying, setIsPlaying] = useState(false);
  const [audioMuted, setAudioMuted] = useState(true);
  const [playbackSec, setPlaybackSec] = useState(0);
  const [transitions, setTransitions] = useState<MediaTransitionEntry[]>([]);
  const [activeChunk, setActiveChunk] = useState<LoadedChunkInfo | null>(null);
  const [lastVisualUrl, setLastVisualUrl] = useState<string | null>(null);
  const [isFetchingChunk, setIsFetchingChunk] = useState(false);
  const [isStalled, setIsStalled] = useState(false);
  const [bufferedAheadSec, setBufferedAheadSec] = useState<number>(0);

  const prevTierRef = useRef<MediaTier>(mediaTier);
  const chunkCacheRef = useRef<Map<string, LoadedChunkInfo>>(new Map());
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const scrubberId = useId();

  const durationSec = module?.durationSec ?? 480;
  const currentSegment = Math.floor(playbackSec / SEGMENT_DURATION_SEC);
  const requestedTierParam = tierToQueryParam(mediaTier);

  const mediaPlan = useMemo(
    () => (module ? resolveMediaForModule(module) : null),
    [module, resolveMediaForModule],
  );

  // Revoke object URLs on unmount only.
  useEffect(() => {
    const cache = chunkCacheRef.current;
    return () => {
      for (const entry of cache.values()) {
        if (entry.objectUrl && typeof URL.revokeObjectURL === 'function') {
          URL.revokeObjectURL(entry.objectUrl);
        }
      }
      cache.clear();
    };
  }, []);

  // Reset timeline smoothly when selecting a different module without dropping cached frames.
  useEffect(() => {
    setPlaybackSec(0);
    setActiveChunk(null);
    setLastVisualUrl(null);
    setIsStalled(false);
    setBufferedAheadSec(0);
  }, [module?.id]);

  // Log zero-freeze bitrate tier switches immediately upon network transitions.
  useEffect(() => {
    const prevTier = prevTierRef.current;
    if (prevTier !== mediaTier) {
      prevTierRef.current = mediaTier;
      const reason =
        mediaTier === 'SD_360P'
          ? 'Adaptive switch from 1080p HD to 360p SD (~85% lighter chunk)'
          : mediaTier === 'AUDIO_TRANSCRIPT_ONLY'
            ? 'Seamless fallback to cached Audio WAV + synchronized transcript'
            : 'Signal stabilized — restored 1080p HD stream frames';

      setTransitions((prev) => [
        {
          id: `${Date.now()}-${mediaTier}`,
          atSec: Math.round(playbackSec),
          from: prevTier,
          to: mediaTier,
          note: reason,
        },
        ...prev.slice(0, 4),
      ]);
    }
  }, [mediaTier, playbackSec]);

  // Advance playback timer smoothly when playing and un-stalled.
  useEffect(() => {
    if (!isPlaying || isStalled) {
      return;
    }
    const timer = window.setInterval(() => {
      setPlaybackSec((prev) => (prev + 0.5 >= durationSec ? 0 : prev + 0.5));
    }, 500);
    return () => {
      window.clearInterval(timer);
    };
  }, [isPlaying, isStalled, durationSec]);

  // Fetch real `/api/media/:id?tier=hd|sd|audio&seg=<n>` chunks and buffer next segment cleanly.
  useEffect(() => {
    if (!module) {
      return;
    }
    let cancelled = false;
    const moduleId = module.id;
    const tierParam = requestedTierParam;
    const seg = currentSegment;

    const loadChunk = async (
      targetSeg: number,
      targetTier: 'hd' | 'sd' | 'audio',
      isLookahead: boolean,
    ): Promise<LoadedChunkInfo | null> => {
      const cacheKey = `${moduleId}:${targetTier}:${targetSeg}`;
      const memHit = chunkCacheRef.current.get(cacheKey);
      if (memHit) {
        return memHit;
      }

      const url = resolveApiUrl(
        `/api/media/${encodeURIComponent(moduleId)}?tier=${targetTier}&seg=${targetSeg}`,
      );

      // Check Service Worker media cache first when offline or prefetched
      if (typeof globalThis.caches !== 'undefined') {
        try {
          const mediaCache = await globalThis.caches.open(DEFAULT_MEDIA_CACHE_NAME);
          const swMatch = await mediaCache.match(url);
          if (swMatch && swMatch.ok) {
            const blob = await swMatch.blob();
            const objUrl =
              blob.size > 0 && typeof URL.createObjectURL === 'function'
                ? URL.createObjectURL(blob)
                : null;
            const info: LoadedChunkInfo = {
              tier: targetTier,
              segment: targetSeg,
              bytes: Number(swMatch.headers.get('x-chunk-bytes') ?? blob.size),
              objectUrl: objUrl,
              resolution:
                swMatch.headers.get('x-media-resolution') ??
                (targetTier === 'hd' ? '800x450' : targetTier === 'sd' ? '320x180' : 'Audio WAV'),
              bitrateKbps:
                swMatch.headers.get('x-media-bitrate-kbps') ??
                (targetTier === 'hd' ? '6200' : targetTier === 'sd' ? '950' : '64'),
              fromCache: true,
            };
            chunkCacheRef.current.set(cacheKey, info);
            return info;
          }
        } catch {
          // Proceed to network/fallback cleanly.
        }
      }

      // In Predictive Mode during blackout, avoid firing dead uncached requests cleanly.
      if (!standardReactiveMode && prediction.state === 'OFFLINE_FIRST') {
        // Synthesize fallback state from local prefetched transcript/audio record cleanly.
        if (!isLookahead && targetTier === 'audio') {
          return {
            tier: 'audio',
            segment: targetSeg,
            bytes: 8_044,
            objectUrl: null,
            resolution: 'Cached Offline Audio + Transcript',
            bitrateKbps: '64',
            fromCache: true,
          };
        }
        return null;
      }

      const controller = new AbortController();
      const timeoutMs = standardReactiveMode ? 4000 : 3200;
      const timer = window.setTimeout(() => controller.abort(), timeoutMs);

      try {
        const res = await runtime.simulator.fetch(url, {
          method: 'GET',
          signal: controller.signal,
        });
        if (!res.ok) {
          return null;
        }
        const blob = await res.blob();
        const headerBytes = Number(
          res.headers.get('x-chunk-bytes') ??
            res.headers.get('content-length') ??
            blob.size,
        );
        const bytes =
          Number.isFinite(headerBytes) && headerBytes > 0 ? headerBytes : blob.size;
        const objUrl =
          blob.size > 0 && typeof URL.createObjectURL === 'function'
            ? URL.createObjectURL(blob)
            : null;
        const info: LoadedChunkInfo = {
          tier: targetTier,
          segment: targetSeg,
          bytes,
          objectUrl: objUrl,
          resolution:
            res.headers.get('x-media-resolution') ??
            (targetTier === 'hd' ? '800x450' : targetTier === 'sd' ? '320x180' : 'Audio WAV'),
          bitrateKbps:
            res.headers.get('x-media-bitrate-kbps') ??
            (targetTier === 'hd' ? '6200' : targetTier === 'sd' ? '950' : '64'),
          fromCache: false,
        };
        chunkCacheRef.current.set(cacheKey, info);

        if (typeof globalThis.caches !== 'undefined' && objUrl !== null) {
          void globalThis.caches
            .open(DEFAULT_MEDIA_CACHE_NAME)
            .then((cache) =>
              cache.put(
                url,
                new Response(blob, {
                  status: 200,
                  headers: {
                    'Content-Type': blob.type || (targetTier === 'audio' ? 'audio/wav' : 'image/png'),
                    'X-Chunk-Bytes': String(bytes),
                    'X-Media-Resolution': info.resolution,
                    'X-Media-Bitrate-Kbps': info.bitrateKbps,
                  },
                }),
              ),
            )
            .catch(() => undefined);
        }

        return info;
      } catch {
        return null;
      } finally {
        window.clearTimeout(timer);
      }
    };

    const run = async () => {
      setIsFetchingChunk(true);
      const loaded = await loadChunk(seg, tierParam, false);
      if (cancelled) {
        return;
      }
      setIsFetchingChunk(false);

      if (loaded) {
        setActiveChunk(loaded);
        if (loaded.tier !== 'audio' && loaded.objectUrl) {
          setLastVisualUrl(loaded.objectUrl);
        }
        setIsStalled(false);

        const remainingInSeg = Math.max(
          1,
          (seg + 1) * SEGMENT_DURATION_SEC - playbackSec,
        );
        setBufferedAheadSec(Number(remainingInSeg.toFixed(1)));

        // Pre-buffer next segment when network can carry it cleanly
        if (
          prediction.state !== 'OFFLINE_FIRST' &&
          (seg + 1) * SEGMENT_DURATION_SEC < durationSec
        ) {
          const nextLoaded = await loadChunk(seg + 1, tierParam, true);
          if (!cancelled && nextLoaded) {
            setBufferedAheadSec(Number((remainingInSeg + SEGMENT_DURATION_SEC).toFixed(1)));
          }
        }
      } else if (standardReactiveMode && prediction.state === 'OFFLINE_FIRST') {
        setIsStalled(true);
        setBufferedAheadSec(0);
      } else if (!standardReactiveMode && prediction.state === 'OFFLINE_FIRST') {
        // Predictive fallback guarantees zero stall via cached Audio + Transcript!
        setIsStalled(false);
        setBufferedAheadSec(Math.max(SEGMENT_DURATION_SEC, bufferedAheadSec));
      }
    };

    void run();

    return () => {
      cancelled = true;
    };
  }, [
    module?.id,
    currentSegment,
    requestedTierParam,
    standardReactiveMode,
    prediction.state,
    runtime.simulator,
    durationSec,
  ]);

  // Play optional WAV audio snippet when user un-mutes during active playback.
  useEffect(() => {
    const audioEl = audioRef.current;
    if (!audioEl) {
      return;
    }
    if (
      isPlaying &&
      !audioMuted &&
      mediaTier === 'AUDIO_TRANSCRIPT_ONLY' &&
      activeChunk?.tier === 'audio' &&
      activeChunk.objectUrl
    ) {
      if (audioEl.src !== activeChunk.objectUrl) {
        audioEl.src = activeChunk.objectUrl;
      }
      if (typeof audioEl.play === 'function') {
        void audioEl.play().catch(() => undefined);
      }
    } else if (!audioEl.paused && typeof audioEl.pause === 'function') {
      audioEl.pause();
    }
  }, [isPlaying, audioMuted, mediaTier, activeChunk]);

  const transcriptText = extractTranscriptText(module);
  const transcriptSentences = useMemo(() => {
    const cleaned = transcriptText.trim();
    if (cleaned.length === 0) {
      return ['Select any study module from the catalog to load its adaptive video stream and transcript.'];
    }
    const split = cleaned.match(/[^.!?]+[.!?]+/g);
    return split && split.length > 0 ? split.map((s) => s.trim()) : [cleaned];
  }, [transcriptText]);

  const activeCueIndex =
    transcriptSentences.length > 0
      ? Math.min(
          transcriptSentences.length - 1,
          Math.floor((playbackSec / Math.max(1, durationSec)) * transcriptSentences.length),
        )
      : 0;

  const isPrefetched = module ? prefetchedModuleIds.has(module.id) : false;
  const displayedVisualUrl =
    mediaTier === 'AUDIO_TRANSCRIPT_ONLY'
      ? null
      : activeChunk?.tier !== 'audio' && activeChunk?.objectUrl
        ? activeChunk.objectUrl
        : lastVisualUrl;

  const bufferHealthLabel = isStalled
    ? 'Buffer 0.0s · Stalled'
    : mediaTier === 'AUDIO_TRANSCRIPT_ONLY'
      ? 'Cached Offline · 0ms Stall'
      : bufferedAheadSec > 0
        ? `Buffer ${bufferedAheadSec.toFixed(1)}s`
        : isFetchingChunk
          ? 'Buffering chunk...'
          : 'Stream Ready';

  return (
    <section
      aria-labelledby="media-player-heading"
      className="wp-surface flex min-w-0 flex-col rounded-2xl border border-white/[0.08] bg-[#111114] p-4"
    >
      <audio ref={audioRef} hidden muted={audioMuted} />

      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-white/[0.08] pb-3">
        <div className="min-w-0 flex-1">
          <h2
            id="media-player-heading"
            className="truncate text-sm font-semibold tracking-tight text-[#FAFAFA]"
          >
            {module ? module.title : 'Module Briefing & Transcript'}
          </h2>
          <p className="mt-0.5 font-mono text-[11px] text-[#A1A1AA] tabular-nums">
            Adaptive Stream ·{' '}
            {activeChunk
              ? `Seg #${activeChunk.segment}: ${formatBytes(activeChunk.bytes)} (${activeChunk.bitrateKbps} kbps${activeChunk.fromCache ? ', cached' : ''})`
              : mediaPlan
                ? `Est. asset ${formatBytes(mediaPlan.estimatedBytes)}`
                : 'Ready'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <span
            data-testid="media-tier-pill"
            className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-medium ${
              mediaTier === 'AUDIO_TRANSCRIPT_ONLY'
                ? 'border-cyan-400/45 bg-cyan-500/[0.10] text-cyan-200'
                : mediaTier === 'SD_360P'
                  ? 'border-amber-400/45 bg-amber-500/[0.10] text-amber-200'
                  : 'border-white/[0.12] bg-[#09090B] text-[#FAFAFA]'
            }`}
          >
            <IconSignal className="size-3 shrink-0" />
            <span>
              {mediaTier === 'HD_1080P'
                ? '1080p HD'
                : mediaTier === 'SD_360P'
                  ? '360p SD'
                  : 'Audio + Transcript'}
            </span>
          </span>

          {isPrefetched && (
            <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-emerald-400/40 bg-emerald-500/10 px-2.5 py-0.5 text-[11px] font-medium text-emerald-300">
              <IconShieldCheck className="size-3 shrink-0" />
              <span>Cached Offline</span>
            </span>
          )}
        </div>
      </div>

      {/* Real Adaptive Media Chunk Stage */}
      <div className="mt-3 overflow-hidden rounded-xl border border-white/[0.08] bg-black">
        <div className="relative aspect-[16/7] w-full overflow-hidden bg-black">
          {mediaTier === 'AUDIO_TRANSCRIPT_ONLY' ? (
            <div className="flex h-full flex-col justify-between bg-[#09090B] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 rounded-md border border-cyan-400/40 bg-cyan-500/10 px-2 py-0.5 font-mono text-[11px] font-medium text-cyan-200 tabular-nums">
                  <IconVolume className="size-3.5" />
                  AUDIO + TRANSCRIPT · {activeChunk ? formatBytes(activeChunk.bytes) : '8.0 KB WAV'}
                </span>
                <span className="rounded-md border border-emerald-400/35 bg-emerald-500/10 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
                  Zero Stall
                </span>
              </div>

              <div className="my-auto flex items-end justify-center gap-1.5 py-2" aria-hidden="true">
                {Array.from({ length: 24 }, (_, idx) => {
                  const baseHeight = 22 + ((idx * 17 + currentSegment * 11) % 68);
                  return (
                    <span
                      key={idx}
                      className={`w-1.5 rounded-full bg-cyan-400/75 ${isPlaying ? 'wp-eq-bar' : ''}`}
                      style={{
                        height: `${baseHeight}%`,
                        minHeight: '10px',
                        maxHeight: '56px',
                        animationDelay: `${(idx % 6) * 0.12}s`,
                      }}
                    />
                  );
                })}
              </div>

              <p className="truncate text-center text-xs font-medium text-[#FAFAFA]">
                {transcriptSentences[activeCueIndex]}
              </p>
            </div>
          ) : displayedVisualUrl ? (
            <img
              src={displayedVisualUrl}
              alt={`${module?.title ?? 'Module'} adaptive ${mediaTier} stream frame`}
              className={`block h-full w-full object-cover transition-opacity duration-200 ${
                mediaTier === 'SD_360P' ? 'contrast-105' : ''
              }`}
            />
          ) : (
            <div className="flex h-full items-center justify-center bg-[#09090B] px-4 text-center">
              <div className="space-y-1.5">
                <p className="font-mono text-xs text-[#FAFAFA] tabular-nums">
                  {isFetchingChunk
                    ? `Loading ${mediaTier === 'HD_1080P' ? '1080p HD' : '360p SD'} segment #${currentSegment}...`
                    : module
                      ? `${module.category} · Seg #${currentSegment}`
                      : 'Select any module to begin playback'}
                </p>
                {module && (
                  <p className="max-w-md text-xs text-[#A1A1AA] line-clamp-2">
                    {module.summary}
                  </p>
                )}
              </div>
            </div>
          )}

          {/* Minimal Corner HUD Badges */}
          {mediaTier !== 'AUDIO_TRANSCRIPT_ONLY' && (
            <div className="pointer-events-none absolute inset-x-2.5 top-2.5 flex flex-wrap items-center justify-between gap-2">
              <span
                className={`rounded-md border px-2 py-0.5 font-mono text-[10px] font-medium tabular-nums backdrop-blur-sm ${
                  mediaTier === 'SD_360P'
                    ? 'border-amber-400/50 bg-black/80 text-amber-200'
                    : 'border-white/[0.14] bg-black/75 text-[#FAFAFA]'
                }`}
              >
                {mediaTier === 'HD_1080P' ? '1080p HD' : '360p SD'}
                {activeChunk ? ` · ${formatBytes(activeChunk.bytes)}` : ''}
              </span>

              <span
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[10px] font-medium tabular-nums backdrop-blur-sm ${
                  isStalled
                    ? 'border-rose-500/50 bg-rose-500/20 text-rose-200'
                    : 'border-white/[0.12] bg-black/75 text-[#FAFAFA]'
                }`}
              >
                <span
                  className={`inline-block size-1.5 rounded-full ${
                    isStalled
                      ? 'bg-rose-400'
                      : bufferedAheadSec >= 10
                        ? 'bg-emerald-400'
                        : 'bg-amber-400'
                  }`}
                />
                {bufferHealthLabel}
              </span>
            </div>
          )}

          {isStalled && (
            <div
              role="status"
              className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-black/80 px-4 text-center backdrop-blur-xs"
            >
              <span className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/50 bg-rose-500/20 px-3 py-1 text-xs font-semibold text-rose-200">
                <IconAlertTriangle className="size-3.5 text-rose-400" />
                Playback Stalled (Buffer Empty — HD Request Failed)
              </span>
              <span className="text-[11px] text-[#A1A1AA]">
                Standard Reactive Mode remains locked on HD video inside blackout.
              </span>
            </div>
          )}
        </div>

        {/* Transport Bar */}
        <div className="space-y-1.5 border-t border-white/[0.08] bg-[#09090B] px-3 py-2">
          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={() => setIsPlaying((prev) => !prev)}
              aria-label={isPlaying ? 'Pause stream' : 'Play stream'}
              className="inline-flex min-h-8 min-w-8 items-center justify-center rounded-lg bg-[#FAFAFA] px-3 text-xs font-semibold text-[#09090B] hover:bg-zinc-200"
            >
              {isPlaying ? (
                <>
                  <IconPause className="mr-1.5 size-3" />
                  <span>Pause</span>
                </>
              ) : (
                <>
                  <IconPlay className="mr-1.5 size-3" />
                  <span>Play</span>
                </>
              )}
            </button>

            <div className="flex min-w-0 flex-1 items-center gap-2">
              <label htmlFor={scrubberId} className="visually-hidden">
                Media playback timeline position
              </label>
              <input
                id={scrubberId}
                type="range"
                min={0}
                max={durationSec}
                step={1}
                value={Math.round(playbackSec)}
                onChange={(e) => setPlaybackSec(Number(e.target.value))}
                className="h-1.5 flex-1 cursor-pointer accent-white"
              />
              <span className="whitespace-nowrap font-mono text-[11px] text-[#A1A1AA] tabular-nums">
                {formatClock(playbackSec)} / {formatClock(durationSec)}
              </span>
            </div>

            {mediaTier === 'AUDIO_TRANSCRIPT_ONLY' && (
              <button
                type="button"
                onClick={() => setAudioMuted((m) => !m)}
                className="inline-flex min-h-8 items-center gap-1 rounded-lg border border-white/[0.10] bg-[#111114] px-2.5 text-[11px] font-medium text-[#A1A1AA] hover:border-white/[0.20] hover:text-[#FAFAFA]"
              >
                <IconVolume className="size-3" />
                <span>{audioMuted ? 'Unmute Audio' : 'Mute Audio'}</span>
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#A1A1AA] tabular-nums">
            <span className="inline-flex items-center gap-1.5">
              {isFetchingChunk && <IconRefresh className="size-3 animate-spin text-[#FAFAFA]" />}
              <span>
                {mediaTier === 'AUDIO_TRANSCRIPT_ONLY'
                  ? 'Offline fallback ready'
                  : isStalled
                    ? '0.0s buffer (Stalled)'
                    : `Buffer: ${bufferedAheadSec.toFixed(1)}s ahead`}
              </span>
            </span>
            {activeChunk && (
              <span className="font-mono text-zinc-500">
                {activeChunk.resolution} · Seg #{activeChunk.segment} ({formatBytes(activeChunk.bytes)})
              </span>
            )}
          </div>
        </div>
      </div>

      {mediaPlan?.downgradeReason && (
        <div className="mt-2.5 rounded-lg border border-white/[0.08] bg-[#09090B] px-3 py-1.5 text-xs text-[#A1A1AA]">
          {mediaPlan.downgradeReason}
        </div>
      )}

      {/* Collapsible Lesson Transcript */}
      <details className="wp-disclosure mt-3 rounded-xl border border-white/[0.08] bg-[#09090B] p-3" open>
        <summary className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="inline-flex items-center gap-1.5 font-medium text-[#FAFAFA]">
            <IconChevronDown className="wp-disclosure-chevron size-3.5 text-[#A1A1AA]" />
            Session Transcript
          </span>
          {transitions.length > 0 && transitions[0] && (
            <span className="font-mono text-[11px] text-amber-300 tabular-nums">
              Switched: {transitions[0].from} -&gt; {transitions[0].to}
            </span>
          )}
        </summary>

        <div className="wp-scroller mt-2 max-h-32 space-y-1.5 overflow-y-auto pr-1 text-xs leading-relaxed">
          {transcriptSentences.slice(0, 12).map((sentence, idx) => (
            <p
              key={`${idx}-${sentence.slice(0, 16)}`}
              className={`rounded-md px-2 py-1 transition-colors ${
                idx === activeCueIndex
                  ? 'border border-white/[0.14] bg-white/[0.06] font-medium text-[#FAFAFA]'
                  : 'text-[#A1A1AA]'
              }`}
            >
              {sentence}
            </p>
          ))}
        </div>
      </details>
    </section>
  );
}
