import type { ArenaVideoTier } from '@webpulse/shared';

export interface DecodedArenaChunk {
  seq: number;
  startSec: number;
  endSec: number;
  tier: ArenaVideoTier;
  caption: string;
  milepostKm: number;
  bitrateKbps: number;
  resolution: string;
  byteLength: number;
  imageUrl: string | null;
  audioUrl: string | null;
  webmInit: Uint8Array | null;
  webmCluster: Uint8Array | null;
  mimeCodec: string | null;
  waveformPeaks: number[];
  dispose: () => void;
}

interface ChunkMetaPayload {
  seq?: number;
  startSec?: number;
  endSec?: number;
  tier?: ArenaVideoTier;
  caption?: string;
  milepostKm?: number;
  bitrateKbps?: number;
  resolution?: string;
  mimeCodec?: string;
  previewMime?: string;
}

/**
 * Extracts normalized equalizer peaks from raw WAV payload bytes.
 */
export function extractWavWaveformPeaks(
  wavBytes: Uint8Array,
  barCount = 24,
): number[] {
  if (wavBytes.byteLength <= 44 || barCount <= 0) {
    return Array.from({ length: Math.max(1, barCount) }, (_, idx) =>
      Number((0.2 + ((idx % 4) * 0.14)).toFixed(2)),
    );
  }

  const view = new DataView(
    wavBytes.buffer,
    wavBytes.byteOffset,
    wavBytes.byteLength,
  );
  const bitsPerSample = view.byteLength >= 36 ? view.getUint16(34, true) : 8;
  const pcmOffset = 44;
  const pcmLength = wavBytes.byteLength - pcmOffset;
  const bytesPerSample = bitsPerSample === 16 ? 2 : 1;
  const totalSamples = Math.max(1, Math.floor(pcmLength / bytesPerSample));
  const samplesPerBar = Math.max(1, Math.floor(totalSamples / barCount));

  const peaks: number[] = [];
  for (let b = 0; b < barCount; b++) {
    const startIdx = b * samplesPerBar;
    const endIdx = Math.min(totalSamples, startIdx + samplesPerBar);
    const stride = Math.max(1, Math.floor((endIdx - startIdx) / 16));
    let maxAmp = 0;

    for (let s = startIdx; s < endIdx; s += stride) {
      const bytePos = pcmOffset + s * bytesPerSample;
      let amp = 0;
      if (bitsPerSample === 16 && bytePos + 1 < wavBytes.byteLength) {
        amp = Math.abs(view.getInt16(bytePos, true)) / 32768;
      } else if (bytePos < wavBytes.byteLength) {
        amp = Math.abs((wavBytes[bytePos] ?? 128) - 128) / 128;
      }
      if (amp > maxAmp) {
        maxAmp = amp;
      }
    }
    peaks.push(Math.max(0.15, Math.min(1, Number((maxAmp * 2.4).toFixed(2)))));
  }

  return peaks;
}

/**
 * Decodes either `WPM2` (MSE WebM init + cluster + fallback preview) or legacy `WPC1`
 * binary chunk payloads from `/api/arena/video/default/chunk`.
 */
export function decodeArenaChunkContainer(buffer: ArrayBuffer): DecodedArenaChunk {
  const bytes = new Uint8Array(buffer);
  if (bytes.byteLength < 16) {
    throw new Error('Invalid arena chunk: truncated header');
  }

  const magic = String.fromCharCode(
    bytes[0] ?? 0,
    bytes[1] ?? 0,
    bytes[2] ?? 0,
    bytes[3] ?? 0,
  );

  if (magic === 'WPM2') {
    if (bytes.byteLength < 20) {
      throw new Error('Invalid WPM2 chunk: truncated header');
    }
    const view = new DataView(buffer);
    const metaLen = view.getUint32(4, false);
    const initLen = view.getUint32(8, false);
    const clusterLen = view.getUint32(12, false);
    const previewLen = view.getUint32(16, false);

    const metaStart = 20;
    const initStart = metaStart + metaLen;
    const clusterStart = initStart + initLen;
    const previewStart = clusterStart + clusterLen;
    const previewEnd = previewStart + previewLen;

    if (previewEnd > bytes.byteLength) {
      throw new Error('Invalid WPM2 chunk: truncated section');
    }

    const meta = JSON.parse(
      new TextDecoder().decode(bytes.subarray(metaStart, initStart)),
    ) as ChunkMetaPayload;

    const webmInit =
      initLen > 0 ? bytes.slice(initStart, clusterStart) : null;
    const webmCluster =
      clusterLen > 0 ? bytes.slice(clusterStart, previewStart) : null;

    let imageUrl: string | null = null;
    if (previewLen > 0 && typeof URL.createObjectURL === 'function') {
      const previewCopy = bytes.slice(previewStart, previewEnd);
      imageUrl = URL.createObjectURL(
        new Blob([previewCopy], { type: meta.previewMime ?? 'image/jpeg' }),
      );
    }

    return {
      seq: meta.seq ?? 0,
      startSec: meta.startSec ?? 0,
      endSec: meta.endSec ?? 2,
      tier: meta.tier ?? 'HD_1080P',
      caption: meta.caption ?? 'Adaptive video segment',
      milepostKm: meta.milepostKm ?? 12.4,
      bitrateKbps: meta.bitrateKbps ?? 3500,
      resolution: meta.resolution ?? '1280x720',
      byteLength: bytes.byteLength,
      imageUrl,
      audioUrl: null,
      webmInit,
      webmCluster,
      mimeCodec: meta.mimeCodec ?? 'video/webm; codecs="vp8"',
      waveformPeaks: Array.from({ length: 24 }, () => 0.35),
      dispose: () => {
        if (imageUrl && typeof URL.revokeObjectURL === 'function') {
          URL.revokeObjectURL(imageUrl);
        }
      },
    };
  }

  if (magic !== 'WPC1') {
    throw new Error(`Unexpected arena chunk magic: ${magic}`);
  }

  const view = new DataView(buffer);
  const metaLen = view.getUint32(4, false);
  const imageLen = view.getUint32(8, false);
  const audioLen = view.getUint32(12, false);

  const metaStart = 16;
  const imageStart = metaStart + metaLen;
  const audioStart = imageStart + imageLen;
  const expectedEnd = audioStart + audioLen;

  if (expectedEnd > bytes.byteLength) {
    throw new Error('Invalid WPC1 chunk: truncated payload sections');
  }

  const meta = JSON.parse(
    new TextDecoder().decode(bytes.subarray(metaStart, imageStart)),
  ) as ChunkMetaPayload;

  let imageUrl: string | null = null;
  if (imageLen > 0 && typeof URL.createObjectURL === 'function') {
    imageUrl = URL.createObjectURL(
      new Blob([bytes.slice(imageStart, audioStart)], { type: 'image/png' }),
    );
  }

  let audioUrl: string | null = null;
  const wavSlice = bytes.subarray(audioStart, expectedEnd);
  if (audioLen > 0 && typeof URL.createObjectURL === 'function') {
    audioUrl = URL.createObjectURL(
      new Blob([bytes.slice(audioStart, expectedEnd)], { type: 'audio/wav' }),
    );
  }

  return {
    seq: meta.seq ?? 0,
    startSec: meta.startSec ?? 0,
    endSec: meta.endSec ?? 2,
    tier: meta.tier ?? 'HD_1080P',
    caption: meta.caption ?? 'Video segment',
    milepostKm: meta.milepostKm ?? 12.4,
    bitrateKbps: meta.bitrateKbps ?? 3500,
    resolution: meta.resolution ?? '1280x720',
    byteLength: bytes.byteLength,
    imageUrl,
    audioUrl,
    webmInit: null,
    webmCluster: null,
    mimeCodec: null,
    waveformPeaks: extractWavWaveformPeaks(wavSlice, 24),
    dispose: () => {
      if (typeof URL.revokeObjectURL === 'function') {
        if (imageUrl) URL.revokeObjectURL(imageUrl);
        if (audioUrl) URL.revokeObjectURL(audioUrl);
      }
    },
  };
}

export function buildMonoWavBytes(params: {
  sampleRate?: number;
  durationSec?: number;
  samples?: Float32Array;
  toneFreqHz?: number;
}): Uint8Array {
  const sampleRate = params.sampleRate ?? 16_000;
  const durationSec = params.durationSec ?? 2;
  const numSamples = Math.max(
    1,
    Math.floor(params.samples ? params.samples.length : sampleRate * durationSec),
  );
  const out = new Uint8Array(44 + numSamples);
  const view = new DataView(out.buffer);

  out.set([0x52, 0x49, 0x46, 0x46], 0);
  view.setUint32(4, 36 + numSamples, true);
  out.set([0x57, 0x41, 0x56, 0x45], 8);
  out.set([0x66, 0x6d, 0x74, 0x20], 12);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  out.set([0x64, 0x61, 0x74, 0x61], 36);
  view.setUint32(40, numSamples, true);

  if (params.samples) {
    for (let i = 0; i < numSamples; i++) {
      const f = Math.max(-1, Math.min(1, params.samples[i] ?? 0));
      out[44 + i] = Math.max(0, Math.min(255, Math.round(128 + f * 127)));
    }
  } else {
    const freq = params.toneFreqHz ?? 260;
    for (let i = 0; i < numSamples; i++) {
      const t = i / sampleRate;
      const env = Math.sin(Math.PI * (i / numSamples)) * 0.22;
      const v = Math.sin(2 * Math.PI * freq * t) * env;
      out[44 + i] = Math.max(0, Math.min(255, Math.round(128 + v * 127)));
    }
  }

  return out;
}
