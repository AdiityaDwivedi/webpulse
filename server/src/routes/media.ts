import { deflateSync } from 'node:zlib';
import { eq } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { modules } from '../db/schema.js';
import type { AppEnv } from '../types.js';
import { UUID_PARAM_REGEX } from '../utils/serializers.js';

export const mediaRoutes = new Hono<AppEnv>();

export type RequestedMediaTier = 'hd' | 'sd' | 'audio';

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    const idx = (c ^ (bytes[i] ?? 0)) & 0xff;
    c = (CRC_TABLE[idx] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);

  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);

  return Buffer.concat([len, typeBytes, data, crcBuf]);
}

function encodeRgbPng(width: number, height: number, rgb: Uint8Array, deflateLevel: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB color type
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowStride = width * 3;
  const scanlines = Buffer.alloc((rowStride + 1) * height);
  for (let y = 0; y < height; y++) {
    const destRow = y * (rowStride + 1);
    scanlines[destRow] = 0; // None filter
    const srcStart = y * rowStride;
    scanlines.set(rgb.subarray(srcStart, srcStart + rowStride), destRow + 1);
  }

  const idat = deflateSync(scanlines, { level: deflateLevel });
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// Compact 3x5 pixel glyphs for crisp raster numbers/tags inside generated frames
const GLYPHS_3X5: Record<string, readonly string[]> = {
  '0': ['111', '101', '101', '101', '111'],
  '1': ['010', '110', '010', '010', '111'],
  '2': ['111', '001', '111', '100', '111'],
  '3': ['111', '001', '111', '001', '111'],
  '4': ['101', '101', '111', '001', '001'],
  '5': ['111', '100', '111', '001', '111'],
  '6': ['111', '100', '111', '101', '111'],
  '7': ['111', '001', '001', '010', '010'],
  '8': ['111', '101', '111', '101', '111'],
  '9': ['111', '101', '111', '001', '111'],
  H: ['101', '101', '111', '101', '101'],
  D: ['110', '101', '101', '101', '110'],
  S: ['111', '100', '111', '001', '111'],
  P: ['111', '101', '111', '100', '100'],
  M: ['101', '111', '111', '101', '101'],
  K: ['101', '101', '110', '101', '101'],
  '#': ['010', '111', '010', '111', '010'],
  '-': ['000', '000', '111', '000', '000'],
  ':': ['000', '010', '000', '010', '000'],
  ' ': ['000', '000', '000', '000', '000'],
};

function drawBitmapLabel(
  rgb: Uint8Array,
  width: number,
  height: number,
  text: string,
  startX: number,
  startY: number,
  scale: number,
  color: readonly [number, number, number],
): void {
  let cursorX = startX;
  for (const ch of text.toUpperCase()) {
    const pattern = GLYPHS_3X5[ch] ?? GLYPHS_3X5[' ']!;
    for (let py = 0; py < 5; py++) {
      const row = pattern[py] ?? '000';
      for (let px = 0; px < 3; px++) {
        if (row[px] !== '1') continue;
        for (let sy = 0; sy < scale; sy++) {
          const y = startY + py * scale + sy;
          if (y < 0 || y >= height) continue;
          for (let sx = 0; sx < scale; sx++) {
            const x = cursorX + px * scale + sx;
            if (x < 0 || x >= width) continue;
            const offset = (y * width + x) * 3;
            rgb[offset] = color[0];
            rgb[offset + 1] = color[1];
            rgb[offset + 2] = color[2];
          }
        }
      }
    }
    cursorX += 4 * scale;
  }
}

function buildVisualMediaFramePng(params: {
  sequenceOrder: number;
  segment: number;
  tier: 'hd' | 'sd';
}): Buffer {
  const isHd = params.tier === 'hd';
  const width = isHd ? 800 : 320;
  const height = isHd ? 450 : 180;
  const rgb = new Uint8Array(width * height * 3);

  const seed = params.sequenceOrder * 17 + params.segment * 31;
  const accentR = isHd ? 34 : 245;
  const accentG = isHd ? 211 : 158;
  const accentB = isHd ? 238 : 11;

  for (let y = 0; y < height; y++) {
    const ny = y / height;
    const isGridY = y % (isHd ? 45 : 30) === 0;
    for (let x = 0; x < width; x++) {
      const nx = x / width;
      const isGridX = x % (isHd ? 64 : 40) === 0;

      // Dark transit radar backdrop with horizon sweep + deterministic RF heatmap
      let r = 5 + ny * 12;
      let g = 11 + ny * 18;
      let b = 26 + ny * 26;

      // Tunnel portal concentric arc envelope centered along horizon
      const dx = nx - 0.5;
      const dy = (ny - 0.52) * 1.45;
      const dist = Math.sqrt(dx * dx + dy * dy);
      const ring = Math.exp(-Math.pow((dist - 0.34) * 16, 2));
      const sweep = Math.sin(nx * 14 + seed * 0.19) * Math.cos(ny * 9 - params.segment * 0.7);
      const ridge =
        0.52 +
        0.16 * Math.sin(nx * 11 + seed * 0.25) +
        0.09 * Math.cos(nx * 23 - params.segment * 0.9);
      const carrierDist = Math.abs(ny - ridge);

      // Modulated spectral texture gives realistic PNG detail for HD vs quantized blockiness for SD
      const grain = isHd
        ? (((x * 73856093) ^ (y * 19349663) ^ (seed * 83492791)) & 15) * 1.15
        : (Math.floor(x / 8) * 13 + Math.floor(y / 8) * 7 + seed) % 6;

      if (isGridX || isGridY) {
        r += 8;
        g += 16;
        b += 26;
      }

      // Spectral heat curtain under the primary RF carrier curve
      if (ny > ridge && ny < 0.88) {
        const depth = Math.max(0, 1 - (ny - ridge) * 3.1);
        r += depth * (isHd ? 16 : 90);
        g += depth * (isHd ? 92 : 64);
        b += depth * (isHd ? 115 : 18);
      }

      // Primary carrier glow trace
      const lineGlow = Math.exp(-carrierDist * (isHd ? 85 : 32));
      r += lineGlow * accentR + ring * 30 + sweep * (isHd ? 12 : 4);
      g += lineGlow * accentG + ring * 55 + sweep * (isHd ? 10 : 3);
      b += lineGlow * accentB + ring * 85 + grain;

      // Subterranean rail radar pulse bars on bottom band
      if (ny > 0.79 && ny < 0.91 && x % (isHd ? 12 : 8) < (isHd ? 7 : 5)) {
        const bucket = Math.floor(nx * 36);
        const barMag = 0.2 + 0.8 * Math.abs(Math.sin(bucket * 0.65 + params.segment * 1.1 + seed * 0.1));
        if ((0.91 - ny) / 0.12 < barMag) {
          r += isHd ? 22 : 120;
          g += isHd ? 165 : 110;
          b += isHd ? 185 : 24;
        }
      }

      // Subtle posterization in SD 360p mode to make low-bitrate trade-off visually realistic
      if (!isHd) {
        r = Math.round(r / 16) * 16;
        g = Math.round(g / 16) * 16;
        b = Math.round(b / 16) * 16;
      }

      const idx = (y * width + x) * 3;
      rgb[idx] = Math.max(0, Math.min(255, Math.round(r)));
      rgb[idx + 1] = Math.max(0, Math.min(255, Math.round(g)));
      rgb[idx + 2] = Math.max(0, Math.min(255, Math.round(b)));
    }
  }

  // Stamp crisp telemetry tag on top-left corner of image frame
  const tagText = `${isHd ? 'HD 1080P' : 'SD 360P'} #${params.sequenceOrder} S${params.segment}`;
  const scale = isHd ? 3 : 2;
  drawBitmapLabel(
    rgb,
    width,
    height,
    tagText,
    isHd ? 20 : 10,
    isHd ? 18 : 8,
    scale,
    isHd ? [167, 243, 208] : [253, 230, 138],
  );

  return encodeRgbPng(width, height, rgb, isHd ? 2 : 9);
}

function buildAudioWavChunk(sequenceOrder: number, segment: number): Buffer {
  const sampleRate = 8000;
  const durationSec = 1;
  const numSamples = sampleRate * durationSec;
  const dataSize = numSamples; // 8-bit PCM mono
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16); // PCM subchunk size
  buffer.writeUInt16LE(1, 20); // PCM format
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate, 28); // byte rate
  buffer.writeUInt16LE(1, 32); // block align
  buffer.writeUInt16LE(8, 34); // bits per sample
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataSize, 40);

  const baseFreq = 220 + ((sequenceOrder * 19 + segment * 29) % 240);
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const envelope = Math.sin(Math.PI * (i / numSamples)) * 0.16;
    const sample = 128 + Math.round(127 * envelope * Math.sin(2 * Math.PI * baseFreq * t));
    buffer[44 + i] = Math.max(0, Math.min(255, sample));
  }

  return buffer;
}

const FRAME_CACHE_MAX = 48;
const frameCache = new Map<string, Buffer>();
const moduleSequenceCache = new Map<string, number>();

function getCachedOrBuildChunk(params: {
  sequenceOrder: number;
  segment: number;
  tier: RequestedMediaTier;
}): Buffer {
  const key = `${params.sequenceOrder}:${params.segment}:${params.tier}`;
  const existing = frameCache.get(key);
  if (existing) {
    return existing;
  }

  const built =
    params.tier === 'audio'
      ? buildAudioWavChunk(params.sequenceOrder, params.segment)
      : buildVisualMediaFramePng({
          sequenceOrder: params.sequenceOrder,
          segment: params.segment,
          tier: params.tier,
        });

  if (frameCache.size >= FRAME_CACHE_MAX) {
    const oldestKey = frameCache.keys().next().value;
    if (oldestKey !== undefined) {
      frameCache.delete(oldestKey);
    }
  }
  frameCache.set(key, built);
  return built;
}

function normalizeRequestedTier(rawTier?: string): RequestedMediaTier {
  const normalized = (rawTier ?? '').trim().toLowerCase();
  if (normalized === 'sd' || normalized === 'sd_360p' || normalized.includes('360p')) {
    return 'sd';
  }
  if (
    normalized === 'audio' ||
    normalized === 'audio_transcript_only' ||
    normalized.includes('audio')
  ) {
    return 'audio';
  }
  return 'hd';
}

function parseSegmentIndex(rawSeg?: string): number {
  if (!rawSeg) {
    return 0;
  }
  const n = Number(rawSeg);
  if (!Number.isFinite(n) || n < 0) {
    return 0;
  }
  return Math.min(999, Math.floor(n));
}

async function handleMediaServe(
  c: Context<AppEnv>,
  idOrSlug: string,
  tier: RequestedMediaTier,
  segment: number,
): Promise<Response> {
  const db = c.get('db');
  const trimmed = idOrSlug.trim();
  if (trimmed.length === 0) {
    return c.json({ error: 'Module identifier is required' }, 400);
  }

  let sequenceOrder = moduleSequenceCache.get(trimmed);
  if (sequenceOrder === undefined) {
    const condition = UUID_PARAM_REGEX.test(trimmed)
      ? eq(modules.id, trimmed)
      : eq(modules.slug, trimmed);

    const rows = await db
      .select({
        id: modules.id,
        slug: modules.slug,
        sequenceOrder: modules.sequenceOrder,
      })
      .from(modules)
      .where(condition)
      .limit(1);

    const row = rows[0];
    if (!row) {
      return c.json({ error: 'Media module not found' }, 404);
    }
    sequenceOrder = row.sequenceOrder;
    moduleSequenceCache.set(row.id, sequenceOrder);
    moduleSequenceCache.set(row.slug, sequenceOrder);
  }

  const chunk = getCachedOrBuildChunk({
    sequenceOrder,
    segment,
    tier,
  });

  const tierLabel =
    tier === 'hd' ? 'HD_1080P' : tier === 'sd' ? 'SD_360P' : 'AUDIO_TRANSCRIPT_ONLY';
  const resolution =
    tier === 'hd'
      ? '800x450 (HD stream frame)'
      : tier === 'sd'
        ? '320x180 (SD quantized frame)'
        : '8kHz PCM WAV audio segment';
  const bitrateKbps = tier === 'hd' ? '6200' : tier === 'sd' ? '950' : '64';
  const contentType = tier === 'audio' ? 'audio/wav' : 'image/png';

  const bodyBytes = new Uint8Array(chunk.byteLength);
  bodyBytes.set(chunk);

  return new Response(bodyBytes, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(bodyBytes.byteLength),
      'Cache-Control': 'public, max-age=3600',
      'X-Media-Tier': tierLabel,
      'X-Media-Resolution': resolution,
      'X-Media-Bitrate-Kbps': bitrateKbps,
      'X-Media-Segment': String(segment),
      'X-Chunk-Bytes': String(bodyBytes.byteLength),
    },
  });
}

mediaRoutes.get('/media/:id', async (c) => {
  const tier = normalizeRequestedTier(c.req.query('tier'));
  const seg = parseSegmentIndex(c.req.query('seg'));
  return handleMediaServe(c, c.req.param('id'), tier, seg);
});

mediaRoutes.get('/media/:id/:variant', async (c) => {
  const variant = c.req.param('variant');
  const tier = normalizeRequestedTier(c.req.query('tier') ?? variant);
  const seg = parseSegmentIndex(c.req.query('seg'));
  return handleMediaServe(c, c.req.param('id'), tier, seg);
});
