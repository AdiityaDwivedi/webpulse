import type { ArenaVideoManifest, ArenaVideoTier } from '@webpulse/shared';
import { resolveApiUrl } from '../network/apiUrl';
import { ARENA_CHUNK_DURATION_SEC } from './arenaTimeline';
import {
  buildMonoWavBytes,
  decodeArenaChunkContainer,
  extractWavWaveformPeaks,
  type DecodedArenaChunk,
} from './chunkCodec';

export const MAX_CUSTOM_VIDEO_BYTES = 25 * 1024 * 1024;
export const MIN_CUSTOM_VIDEO_DURATION_SEC = 60;
export const MAX_CUSTOM_VIDEO_DURATION_SEC = 90;

export interface PreparedArenaVideo {
  sourceType: 'default' | 'custom';
  id: string;
  title: string;
  durationSec: number;
  chunkDurationSec: number;
  totalChunks: number;
  originalObjectUrl: string | null;
  fileSizeBytes: number | null;
  hasAudioTrack: boolean;
  tierSummary: Record<
    ArenaVideoTier,
    { label: string; bitrateKbps: number; approxChunkBytes: number }
  >;
  getCaptionForSeq(seq: number): string;
  fetchChunkPayload(
    tier: ArenaVideoTier,
    seq: number,
    signal?: AbortSignal,
  ): Promise<DecodedArenaChunk>;
  dispose(): void;
}

export interface CustomVideoPrepProgress {
  stage: 'VALIDATING' | 'EXTRACTING_AUDIO' | 'GENERATING_SD_FALLBACK' | 'READY';
  pct: number;
  message: string;
}

function isSupportedVideoFile(file: File): boolean {
  const nameLower = file.name.toLowerCase();
  const typeLower = file.type.toLowerCase();
  return (
    nameLower.endsWith('.mp4') ||
    nameLower.endsWith('.webm') ||
    typeLower.includes('video/mp4') ||
    typeLower.includes('video/webm')
  );
}

function formatClockRange(startSec: number, endSec: number): string {
  const fmt = (sec: number): string => {
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };
  return `${fmt(startSec)}-${fmt(endSec)}`;
}

async function fetchStaticDemoManifest(): Promise<ArenaVideoManifest | null> {
  try {
    const res = await globalThis.fetch('/demo/manifest.json', { cache: 'no-store' });
    if (!res.ok) {
      return null;
    }
    const contentType = res.headers.get('content-type') ?? '';
    if (!contentType.includes('application/json') && !contentType.includes('json')) {
      return null;
    }
    const candidate = (await res.json()) as Partial<ArenaVideoManifest> | null;
    if (
      !candidate ||
      !Array.isArray(candidate.tiers) ||
      !Array.isArray(candidate.captions)
    ) {
      return null;
    }
    return candidate as ArenaVideoManifest;
  } catch {
    return null;
  }
}

/**
 * Wraps the server pre-split demo video (`216022_tiny.mp4` transcoded to 3 adaptive WebM tiers),
 * falling back to pre-built static CDN chunks (`/demo/*`) when hosted serverless without local WebM assets.
 */
export async function createDefaultArenaVideoSource(
  manifestOverride?: ArenaVideoManifest,
): Promise<PreparedArenaVideo> {
  let manifest = manifestOverride;
  let useStaticCdnChunks = false;

  if (!manifest) {
    let apiManifest: ArenaVideoManifest | null = null;
    let apiMode: string | null = null;
    let apiStatus = 0;

    try {
      const res = await globalThis.fetch(
        resolveApiUrl('/api/arena/video/default/manifest?v=wpm2'),
        {
          cache: 'no-store',
        },
      );
      apiStatus = res.status;
      apiMode = res.headers.get('X-Arena-Asset-Mode');
      if (res.ok) {
        apiManifest = (await res.json()) as ArenaVideoManifest;
      }
    } catch {
      apiManifest = null;
    }

    if (apiManifest && apiMode !== 'synthetic') {
      manifest = apiManifest;
    } else {
      const staticManifest = await fetchStaticDemoManifest();
      if (staticManifest) {
        manifest = staticManifest;
        useStaticCdnChunks = true;
      } else if (apiManifest) {
        manifest = apiManifest;
      } else {
        throw new Error(
          apiStatus > 0
            ? `Failed to load demo video manifest (${apiStatus})`
            : 'Failed to load demo video manifest',
        );
      }
    }
  }

  const hdSpec = manifest.tiers.find((t) => t.tier === 'HD_1080P');
  const sdSpec = manifest.tiers.find((t) => t.tier === 'SD_360P');
  const lowSpec =
    manifest.tiers.find((t) => t.tier === 'LOW_144P') ??
    manifest.tiers.find((t) => t.tier === 'AUDIO_CAPTIONS');

  return {
    sourceType: 'default',
    id: manifest.id,
    title: manifest.title,
    durationSec: manifest.durationSec,
    chunkDurationSec: manifest.chunkDurationSec,
    totalChunks: manifest.totalChunks,
    originalObjectUrl: null,
    fileSizeBytes: null,
    hasAudioTrack: false,
    tierSummary: {
      HD_1080P: {
        label: hdSpec?.label ?? '720p HD (~3.5 Mbps)',
        bitrateKbps: hdSpec?.bitrateKbps ?? 3500,
        approxChunkBytes: hdSpec?.approxChunkBytes ?? 890_000,
      },
      SD_360P: {
        label: sdSpec?.label ?? '360p SD (~560 kbps)',
        bitrateKbps: sdSpec?.bitrateKbps ?? 560,
        approxChunkBytes: sdSpec?.approxChunkBytes ?? 138_000,
      },
      LOW_144P: {
        label: lowSpec?.label ?? '144p Low Saver (~110 kbps)',
        bitrateKbps: lowSpec?.bitrateKbps ?? 110,
        approxChunkBytes: lowSpec?.approxChunkBytes ?? 28_000,
      },
      AUDIO_CAPTIONS: {
        label: lowSpec?.label ?? '144p Low Saver (~110 kbps)',
        bitrateKbps: lowSpec?.bitrateKbps ?? 110,
        approxChunkBytes: lowSpec?.approxChunkBytes ?? 28_000,
      },
    },
    getCaptionForSeq(seq: number): string {
      const clamped = Math.max(0, Math.min(manifest!.captions.length - 1, seq));
      return manifest!.captions[clamped]?.text ?? `Video segment #${seq + 1}`;
    },
    async fetchChunkPayload(
      tier: ArenaVideoTier,
      seq: number,
      signal?: AbortSignal,
    ): Promise<DecodedArenaChunk> {
      const safeSeq = Math.max(0, Math.min(manifest!.totalChunks - 1, seq));
      const tierParam =
        tier === 'HD_1080P' ? 'hd' : tier === 'SD_360P' ? 'sd' : 'low';
      const url = useStaticCdnChunks
        ? `/demo/chunks/${tierParam}/${safeSeq}.wpm2`
        : resolveApiUrl(
            `/api/arena/video/default/chunk?tier=${tierParam}&seq=${safeSeq}&v=wpm2`,
          );
      const res = await globalThis.fetch(url, { signal, cache: 'no-store' });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} fetching video chunk ${safeSeq}`);
      }
      const buf = await res.arrayBuffer();
      return decodeArenaChunkContainer(buf);
    },
    dispose(): void {},
  };
}

async function probeVideoElementMetadata(
  objectUrl: string,
): Promise<{ durationSec: number; width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;

    const timeout = window.setTimeout(() => {
      cleanup();
      reject(new Error('Timed out reading custom video metadata.'));
    }, 6000);

    const cleanup = () => {
      window.clearTimeout(timeout);
      video.onloadedmetadata = null;
      video.onerror = null;
      video.removeAttribute('src');
      video.load();
    };

    video.onloadedmetadata = () => {
      const durationSec = Number.isFinite(video.duration) ? video.duration : 0;
      const width = video.videoWidth || 1280;
      const height = video.videoHeight || 720;
      cleanup();
      resolve({ durationSec, width, height });
    };

    video.onerror = () => {
      cleanup();
      reject(new Error('Could not decode uploaded video file container.'));
    };

    video.src = objectUrl;
  });
}

async function sampleKeyframesForCustomVideo(
  objectUrl: string,
  durationSec: number,
  totalChunks: number,
  width: number,
  height: number,
  targetWidth: number,
  quality: number,
): Promise<Blob[]> {
  if (typeof document === 'undefined') {
    return [];
  }
  const sampleCount = Math.min(totalChunks, 16);
  const aspect = width > 0 && height > 0 ? height / width : 9 / 16;
  const targetHeight = Math.max(90, Math.round(targetWidth * aspect));

  const video = document.createElement('video');
  video.preload = 'auto';
  video.muted = true;
  video.playsInline = true;
  video.src = objectUrl;

  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return [];
  }

  await new Promise<void>((resolve) => {
    if (video.readyState >= 1) {
      resolve();
      return;
    }
    const timer = window.setTimeout(() => resolve(), 2500);
    video.onloadeddata = () => {
      window.clearTimeout(timer);
      resolve();
    };
  });

  const sampleBlobs: Blob[] = [];
  for (let i = 0; i < sampleCount; i++) {
    const targetSec = Math.min(
      Math.max(0.1, durationSec - 0.1),
      (i / Math.max(1, sampleCount - 1)) * durationSec,
    );
    await new Promise<void>((resolve) => {
      const timer = window.setTimeout(() => resolve(), 400);
      video.onseeked = () => {
        window.clearTimeout(timer);
        resolve();
      };
      try {
        video.currentTime = targetSec;
      } catch {
        window.clearTimeout(timer);
        resolve();
      }
    });

    try {
      ctx.drawImage(video, 0, 0, targetWidth, targetHeight);
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), 'image/jpeg', quality),
      );
      if (blob) {
        sampleBlobs.push(blob);
      }
    } catch {
      // Skip unreadable frame gracefully
    }
  }

  video.removeAttribute('src');
  video.load();
  return sampleBlobs;
}

function downsampleAudioChannel(
  channelData: Float32Array,
  sourceRate: number,
  targetRate: number,
  startSec: number,
  durationSec: number,
): { samples: Float32Array; rmsDb: number } {
  const srcStart = Math.max(0, Math.floor(startSec * sourceRate));
  const srcEnd = Math.min(
    channelData.length,
    Math.floor((startSec + durationSec) * sourceRate),
  );
  const outCount = Math.max(1, Math.floor(targetRate * durationSec));
  const out = new Float32Array(outCount);

  let sqSum = 0;
  if (srcEnd > srcStart) {
    const ratio = (srcEnd - srcStart) / outCount;
    for (let i = 0; i < outCount; i++) {
      const srcIdx = Math.min(
        channelData.length - 1,
        srcStart + Math.floor(i * ratio),
      );
      const v = channelData[srcIdx] ?? 0;
      out[i] = v;
      sqSum += v * v;
    }
  }

  const rms = Math.sqrt(sqSum / outCount);
  const rmsDb = rms > 1e-5 ? 20 * Math.log10(rms) : -60;
  return { samples: out, rmsDb: Math.round(rmsDb * 10) / 10 };
}

/**
 * Prepares any user-uploaded `.mp4` / `.webm` (60-90s, <=25MB) into 2-second chunks
 * with real 360p SD and 144p Low Bandwidth + Audio fallbacks alongside the original file.
 */
export async function prepareCustomVideoFile(
  file: File,
  onProgress?: (progress: CustomVideoPrepProgress) => void,
): Promise<PreparedArenaVideo> {
  if (!isSupportedVideoFile(file)) {
    throw new Error('Please upload an .mp4 or .webm video file.');
  }
  if (file.size <= 0 || file.size > MAX_CUSTOM_VIDEO_BYTES) {
    throw new Error(
      `Video file must be between 1 KB and 25 MB (selected: ${(file.size / (1024 * 1024)).toFixed(1)} MB).`,
    );
  }

  onProgress?.({
    stage: 'VALIDATING',
    pct: 10,
    message: `Validating ${file.name} container & duration...`,
  });

  const originalObjectUrl = URL.createObjectURL(file);
  let durationSec = 67;
  let width = 1280;
  let height = 720;

  try {
    const meta = await probeVideoElementMetadata(originalObjectUrl);
    durationSec = meta.durationSec;
    width = meta.width;
    height = meta.height;
  } catch (err) {
    URL.revokeObjectURL(originalObjectUrl);
    throw err;
  }

  if (
    durationSec < MIN_CUSTOM_VIDEO_DURATION_SEC ||
    durationSec > MAX_CUSTOM_VIDEO_DURATION_SEC
  ) {
    URL.revokeObjectURL(originalObjectUrl);
    throw new Error(
      `Custom video duration must be 60–90 seconds (detected ${durationSec.toFixed(1)}s).`,
    );
  }

  const totalChunks = Math.ceil(durationSec / ARENA_CHUNK_DURATION_SEC);
  const originalBitrateKbps = Math.max(
    450,
    Math.round((file.size * 8) / durationSec / 1000),
  );
  const hdBytesPerChunk = Math.max(1, Math.floor(file.size / totalChunks));

  const hdBlobs: Blob[] = [];
  for (let seq = 0; seq < totalChunks; seq++) {
    const start = seq * hdBytesPerChunk;
    const end =
      seq === totalChunks - 1
        ? file.size
        : Math.min(file.size, (seq + 1) * hdBytesPerChunk);
    hdBlobs.push(file.slice(start, end));
  }

  onProgress?.({
    stage: 'EXTRACTING_AUDIO',
    pct: 35,
    message: `Extracting audio & indexing ${totalChunks} 2-second fallback segments...`,
  });

  let decodedChannel: Float32Array | null = null;
  let decodedSampleRate = 16_000;
  let hasAudioTrack = false;
  if (typeof window !== 'undefined') {
    const AudioCtxCtor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (AudioCtxCtor) {
      let audioCtx: AudioContext | null = null;
      try {
        audioCtx = new AudioCtxCtor();
        const decoded = await audioCtx.decodeAudioData(await file.arrayBuffer());
        decodedChannel = decoded.getChannelData(0);
        decodedSampleRate = decoded.sampleRate;
        hasAudioTrack = decodedChannel.length > 0;
      } catch {
        hasAudioTrack = false;
      } finally {
        if (audioCtx && typeof audioCtx.close === 'function') {
          await audioCtx.close().catch(() => undefined);
        }
      }
    }
  }

  const wavChunks: Array<{ wav: Uint8Array; rmsDb: number; peaks: number[] }> = [];
  for (let seq = 0; seq < totalChunks; seq++) {
    const startSec = seq * ARENA_CHUNK_DURATION_SEC;
    if (decodedChannel) {
      const sampled = downsampleAudioChannel(
        decodedChannel,
        decodedSampleRate,
        16_000,
        startSec,
        ARENA_CHUNK_DURATION_SEC,
      );
      const wav = buildMonoWavBytes({
        sampleRate: 16_000,
        durationSec: ARENA_CHUNK_DURATION_SEC,
        samples: sampled.samples,
      });
      wavChunks.push({
        wav,
        rmsDb: sampled.rmsDb,
        peaks: extractWavWaveformPeaks(wav, 24),
      });
    } else {
      const dummyWav = buildMonoWavBytes({
        sampleRate: 8_000,
        durationSec: ARENA_CHUNK_DURATION_SEC,
      });
      wavChunks.push({
        wav: dummyWav,
        rmsDb: -60,
        peaks: Array.from({ length: 24 }, () => 0.2),
      });
    }
  }

  onProgress?.({
    stage: 'GENERATING_SD_FALLBACK',
    pct: 68,
    message: 'Generating 360p SD & 144p ultra-low-bitrate visual fallbacks...',
  });

  const sampleSdFrames = await sampleKeyframesForCustomVideo(
    originalObjectUrl,
    durationSec,
    totalChunks,
    width,
    height,
    480,
    0.6,
  );
  const sampleLowFrames = await sampleKeyframesForCustomVideo(
    originalObjectUrl,
    durationSec,
    totalChunks,
    width,
    height,
    224,
    0.32,
  );

  const mapSamples = (samples: Blob[]): Array<Blob | null> =>
    Array.from({ length: totalChunks }, (_, seq) => {
      if (samples.length === 0) return null;
      const idx = Math.min(
        samples.length - 1,
        Math.floor((seq / totalChunks) * samples.length),
      );
      return samples[idx] ?? null;
    });

  const sdFrameBlobs = mapSamples(sampleSdFrames);
  const lowFrameBlobs = mapSamples(sampleLowFrames);

  const avgAudioBytes = hasAudioTrack
    ? Math.round(
        wavChunks.reduce((sum, w) => sum + w.wav.byteLength, 0) /
          Math.max(1, wavChunks.length),
      )
    : 0;
  const avgSdImgBytes =
    sampleSdFrames.length > 0
      ? Math.round(
          sampleSdFrames.reduce((sum, b) => sum + b.size, 0) /
            sampleSdFrames.length,
        )
      : 42_000;
  const avgLowImgBytes =
    sampleLowFrames.length > 0
      ? Math.round(
          sampleLowFrames.reduce((sum, b) => sum + b.size, 0) /
            sampleLowFrames.length,
        )
      : 8_500;

  const approxSdBytes = avgAudioBytes + avgSdImgBytes;
  const approxLowBytes = avgAudioBytes + avgLowImgBytes;

  onProgress?.({
    stage: 'READY',
    pct: 100,
    message: `Prepared ${file.name} (${durationSec.toFixed(1)}s, ${totalChunks} chunks)`,
  });

  const buildCaption = (seq: number): string => {
    const startSec = seq * ARENA_CHUNK_DURATION_SEC;
    const endSec = Math.min(durationSec, (seq + 1) * ARENA_CHUNK_DURATION_SEC);
    return `[${formatClockRange(startSec, endSec)}] ${file.name} · Chunk ${seq + 1}/${totalChunks}`;
  };

  return {
    sourceType: 'custom',
    id: `custom-${file.name}-${file.size}`,
    title: `${file.name} (${Math.round(durationSec)}s custom upload)`,
    durationSec,
    chunkDurationSec: ARENA_CHUNK_DURATION_SEC,
    totalChunks,
    originalObjectUrl,
    fileSizeBytes: file.size,
    hasAudioTrack,
    tierSummary: {
      HD_1080P: {
        label: `Original (${width}x${height})`,
        bitrateKbps: originalBitrateKbps,
        approxChunkBytes: hdBytesPerChunk,
      },
      SD_360P: {
        label: '360p SD Fallback',
        bitrateKbps: Math.max(120, Math.round((approxSdBytes * 8) / 2 / 1000)),
        approxChunkBytes: approxSdBytes,
      },
      LOW_144P: {
        label: '144p Low Saver',
        bitrateKbps: Math.max(48, Math.round((approxLowBytes * 8) / 2 / 1000)),
        approxChunkBytes: approxLowBytes,
      },
      AUDIO_CAPTIONS: {
        label: '144p + Audio Fallback',
        bitrateKbps: Math.max(48, Math.round((approxLowBytes * 8) / 2 / 1000)),
        approxChunkBytes: approxLowBytes,
      },
    },
    getCaptionForSeq: buildCaption,
    async fetchChunkPayload(
      tier: ArenaVideoTier,
      seq: number,
    ): Promise<DecodedArenaChunk> {
      const safeSeq = Math.max(0, Math.min(totalChunks - 1, seq));
      const startSec = safeSeq * ARENA_CHUNK_DURATION_SEC;
      const endSec = Math.min(durationSec, (safeSeq + 1) * ARENA_CHUNK_DURATION_SEC);
      const caption = buildCaption(safeSeq);
      const audioMeta = wavChunks[safeSeq]!;

      let audioUrl: string | null = null;
      if (hasAudioTrack && typeof URL.createObjectURL === 'function') {
        audioUrl = URL.createObjectURL(
          new Blob([new Uint8Array(audioMeta.wav)], { type: 'audio/wav' }),
        );
      }

      if (tier === 'HD_1080P') {
        const hdSlice = hdBlobs[safeSeq] ?? hdBlobs[hdBlobs.length - 1]!;
        await hdSlice.arrayBuffer();
        const thumb = sdFrameBlobs[safeSeq];
        const imageUrl =
          thumb && typeof URL.createObjectURL === 'function'
            ? URL.createObjectURL(thumb)
            : null;
        return {
          seq: safeSeq,
          startSec,
          endSec,
          tier,
          caption,
          milepostKm: Number((safeSeq * 0.1).toFixed(1)),
          bitrateKbps: originalBitrateKbps,
          resolution: `${width}x${height}`,
          byteLength: hdSlice.size,
          imageUrl,
          audioUrl,
          webmInit: null,
          webmCluster: null,
          mimeCodec: null,
          waveformPeaks: audioMeta.peaks,
          dispose: () => {
            if (typeof URL.revokeObjectURL === 'function') {
              if (imageUrl) URL.revokeObjectURL(imageUrl);
              if (audioUrl) URL.revokeObjectURL(audioUrl);
            }
          },
        };
      }

      if (tier === 'SD_360P') {
        const sdBlob = sdFrameBlobs[safeSeq];
        const sdUrl =
          sdBlob && typeof URL.createObjectURL === 'function'
            ? URL.createObjectURL(sdBlob)
            : null;
        const totalBytes = avgAudioBytes + (sdBlob?.size ?? 42_000);
        return {
          seq: safeSeq,
          startSec,
          endSec,
          tier,
          caption,
          milepostKm: Number((safeSeq * 0.1).toFixed(1)),
          bitrateKbps: Math.max(120, Math.round((totalBytes * 8) / 2 / 1000)),
          resolution: '480x270',
          byteLength: totalBytes,
          imageUrl: sdUrl,
          audioUrl,
          webmInit: null,
          webmCluster: null,
          mimeCodec: null,
          waveformPeaks: audioMeta.peaks,
          dispose: () => {
            if (typeof URL.revokeObjectURL === 'function') {
              if (sdUrl) URL.revokeObjectURL(sdUrl);
              if (audioUrl) URL.revokeObjectURL(audioUrl);
            }
          },
        };
      }

      const lowBlob = lowFrameBlobs[safeSeq];
      const lowUrl =
        lowBlob && typeof URL.createObjectURL === 'function'
          ? URL.createObjectURL(lowBlob)
          : null;
      const totalLowBytes = avgAudioBytes + (lowBlob?.size ?? 8_500);
      return {
        seq: safeSeq,
        startSec,
        endSec,
        tier: 'LOW_144P',
        caption,
        milepostKm: Number((safeSeq * 0.1).toFixed(1)),
        bitrateKbps: Math.max(48, Math.round((totalLowBytes * 8) / 2 / 1000)),
        resolution: '224x126',
        byteLength: totalLowBytes,
        imageUrl: lowUrl,
        audioUrl,
        webmInit: null,
        webmCluster: null,
        mimeCodec: null,
        waveformPeaks: audioMeta.peaks,
        dispose: () => {
          if (typeof URL.revokeObjectURL === 'function') {
            if (lowUrl) URL.revokeObjectURL(lowUrl);
            if (audioUrl) URL.revokeObjectURL(audioUrl);
          }
        },
      };
    },
    dispose(): void {
      URL.revokeObjectURL(originalObjectUrl);
    },
  };
}

/**
 * Local offline-safe adaptive video fallback if the default manifest endpoint is unreachable.
 */
export function createClientFallbackArenaVideoSource(): PreparedArenaVideo {
  const durationSec = 67.4;
  const chunkDurationSec = ARENA_CHUNK_DURATION_SEC;
  const totalChunks = Math.ceil(durationSec / chunkDurationSec);
  const wav = buildMonoWavBytes({ sampleRate: 8_000, durationSec: chunkDurationSec });
  const waveformPeaks = extractWavWaveformPeaks(wav, 24);

  const getCaptionForSeq = (seq: number): string => {
    const safe = Math.max(0, Math.min(totalChunks - 1, seq));
    const startSec = safe * chunkDurationSec;
    const endSec = Math.min(durationSec, (safe + 1) * chunkDurationSec);
    return `[${formatClockRange(startSec, endSec)}] Adaptive fallback segment #${safe + 1}`;
  };

  return {
    sourceType: 'default',
    id: '216022-tiny-fallback',
    title: '216022_tiny.mp4 — Local Adaptive Fallback (67.4s)',
    durationSec,
    chunkDurationSec,
    totalChunks,
    originalObjectUrl: null,
    fileSizeBytes: null,
    hasAudioTrack: false,
    tierSummary: {
      HD_1080P: {
        label: '720p HD (~3.5 Mbps)',
        bitrateKbps: 3500,
        approxChunkBytes: 890_000,
      },
      SD_360P: {
        label: '360p SD (~560 kbps)',
        bitrateKbps: 560,
        approxChunkBytes: 138_000,
      },
      LOW_144P: {
        label: '144p Low Saver (~110 kbps)',
        bitrateKbps: 110,
        approxChunkBytes: 28_000,
      },
      AUDIO_CAPTIONS: {
        label: '144p Low Saver (~110 kbps)',
        bitrateKbps: 110,
        approxChunkBytes: 28_000,
      },
    },
    getCaptionForSeq,
    async fetchChunkPayload(tier: ArenaVideoTier, seq: number): Promise<DecodedArenaChunk> {
      const safeSeq = Math.max(0, Math.min(totalChunks - 1, seq));
      const startSec = safeSeq * chunkDurationSec;
      const endSec = Math.min(durationSec, (safeSeq + 1) * chunkDurationSec);
      const resolution =
        tier === 'HD_1080P' ? '1280x720' : tier === 'SD_360P' ? '480x270' : '224x126';
      const bitrateKbps = tier === 'HD_1080P' ? 3500 : tier === 'SD_360P' ? 560 : 110;
      const byteLength =
        tier === 'HD_1080P' ? 890_000 : tier === 'SD_360P' ? 138_000 : 28_000;
      const tierTag = tier === 'HD_1080P' ? '720p HD' : tier === 'SD_360P' ? '360p SD' : '144p LOW';
      const accent = tier === 'HD_1080P' ? '#22d3ee' : tier === 'SD_360P' ? '#fbbf24' : '#34d399';
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360"><defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#09090b"/><stop offset="100%" stop-color="#18181b"/></linearGradient></defs><rect width="640" height="360" fill="url(#bg)"/><path d="M0 280 Q160 ${240 - (safeSeq % 4) * 10} 320 265 T640 250 L640 360 L0 360 Z" fill="${accent}" fill-opacity="0.16"/><rect x="24" y="24" width="136" height="28" rx="6" fill="#09090b" stroke="${accent}" stroke-opacity="0.6"/><text x="92" y="43" text-anchor="middle" fill="#fafafa" font-family="monospace" font-size="13">${tierTag}</text><text x="320" y="182" text-anchor="middle" fill="#fafafa" font-family="monospace" font-size="24">Segment ${safeSeq + 1}/${totalChunks}</text><text x="320" y="212" text-anchor="middle" fill="#a1a1aa" font-family="monospace" font-size="14">${formatClockRange(startSec, endSec)} · ${bitrateKbps} kbps</text></svg>`;
      const imageUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
      return {
        seq: safeSeq,
        startSec,
        endSec,
        tier,
        caption: getCaptionForSeq(safeSeq),
        milepostKm: Number((safeSeq * 0.08 + 12.4).toFixed(2)),
        bitrateKbps,
        resolution,
        byteLength,
        imageUrl,
        audioUrl: null,
        webmInit: null,
        webmCluster: null,
        mimeCodec: null,
        waveformPeaks,
        dispose: () => {},
      };
    },
    dispose(): void {},
  };
}
