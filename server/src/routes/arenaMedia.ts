import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { Hono } from 'hono';
import {
  ArenaVideoManifest,
  type ArenaCaptionCue,
  type ArenaVideoTier,
} from '@webpulse/shared';
import type { AppEnv } from '../types.js';

export const arenaMediaRoutes = new Hono<AppEnv>();

export const ARENA_DEFAULT_DURATION_SEC = 67.4;
export const ARENA_CHUNK_DURATION_SEC = 2;
export const ARENA_TOTAL_CHUNKS = Math.ceil(
  ARENA_DEFAULT_DURATION_SEC / ARENA_CHUNK_DURATION_SEC,
); // 34 2-second chunks covering 0..67.4s

type ArenaQueryTier = 'hd' | 'sd' | 'low';

interface IndexedDemoWebmTier {
  initSegment: Buffer;
  slots: Buffer[]; // length === ARENA_TOTAL_CHUNKS
  thumbs: Array<Buffer | null>;
  avgChunkBytes: number;
  bitrateKbps: number;
}

import * as nodeFs from 'node:fs';
const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEMO_ASSETS_CANDIDATES = [
  resolve(THIS_DIR, '../../assets/demo'),
  resolve(process.cwd(), 'server/assets/demo'),
  resolve(process.cwd(), 'assets/demo'),
];
const DEMO_ASSETS_DIR =
  DEMO_ASSETS_CANDIDATES.find((candidate) => nodeFs.existsSync(candidate)) ??
  DEMO_ASSETS_CANDIDATES[0]!;

function readEbmlVint(buf: Buffer, pos: number): { val: number; len: number } {
  const first = buf[pos] ?? 0;
  let mask = 0x80;
  let len = 1;
  while (len <= 8 && (first & mask) === 0) {
    mask >>= 1;
    len += 1;
  }
  let val = first & (mask - 1);
  for (let i = 1; i < len && pos + i < buf.length; i++) {
    val = val * 256 + (buf[pos + i] ?? 0);
  }
  return { val, len };
}

function indexWebmByTwoSecSlots(
  filePath: string,
  thumbsPrefix: string | null,
  fallbackBitrateKbps: number,
): IndexedDemoWebmTier | null {
  if (!existsSync(filePath)) {
    return null;
  }
  const buf = readFileSync(filePath);
  const clusters: Array<{ offset: number; timecodeMs: number }> = [];

  for (let i = 0; i < buf.length - 8; i++) {
    if (
      buf[i] === 0x1f &&
      buf[i + 1] === 0x43 &&
      buf[i + 2] === 0xb6 &&
      buf[i + 3] === 0x75
    ) {
      const sz = readEbmlVint(buf, i + 4);
      const tcPos = i + 4 + sz.len;
      let timecodeMs = clusters.length * 2000;
      if (buf[tcPos] === 0xe7) {
        const tcSz = readEbmlVint(buf, tcPos + 1);
        const valStart = tcPos + 1 + tcSz.len;
        let tc = 0;
        for (let k = 0; k < tcSz.val && valStart + k < buf.length; k++) {
          tc = tc * 256 + (buf[valStart + k] ?? 0);
        }
        timecodeMs = tc;
      }
      clusters.push({ offset: i, timecodeMs });
    }
  }

  if (clusters.length === 0) {
    return null;
  }

  let cuesOffset = buf.length;
  for (let i = Math.max(0, buf.length - 65_536); i < buf.length - 4; i++) {
    if (
      buf[i] === 0x1c &&
      buf[i + 1] === 0x53 &&
      buf[i + 2] === 0xbb &&
      buf[i + 3] === 0x6b
    ) {
      cuesOffset = i;
      break;
    }
  }

  const initSegment = Buffer.from(buf.subarray(0, clusters[0]!.offset));
  const groupedClusters: Buffer[][] = Array.from(
    { length: ARENA_TOTAL_CHUNKS },
    () => [],
  );

  for (let idx = 0; idx < clusters.length; idx++) {
    const cur = clusters[idx]!;
    const endOffset =
      idx + 1 < clusters.length ? clusters[idx + 1]!.offset : cuesOffset;
    const slot = Math.max(
      0,
      Math.min(ARENA_TOTAL_CHUNKS - 1, Math.floor((cur.timecodeMs + 250) / 2002)),
    );
    groupedClusters[slot]!.push(buf.subarray(cur.offset, endOffset));
  }

  const slots = groupedClusters.map((parts, idx) => {
    if (parts.length > 0) {
      return Buffer.concat(parts);
    }
    const prevParts = groupedClusters[Math.max(0, idx - 1)] ?? [];
    return prevParts.length > 0 ? Buffer.concat(prevParts) : Buffer.alloc(0);
  });

  const thumbs: Array<Buffer | null> = [];
  for (let seq = 0; seq < ARENA_TOTAL_CHUNKS; seq++) {
    if (!thumbsPrefix) {
      thumbs.push(null);
      continue;
    }
    const thumbNum = String(seq + 1).padStart(3, '0');
    const thumbPath = resolve(DEMO_ASSETS_DIR, `thumbs/${thumbsPrefix}_${thumbNum}.jpg`);
    thumbs.push(existsSync(thumbPath) ? readFileSync(thumbPath) : null);
  }

  const totalClusterBytes = slots.reduce((sum, s) => sum + s.byteLength, 0);
  const avgChunkBytes = Math.max(
    1024,
    Math.round(totalClusterBytes / ARENA_TOTAL_CHUNKS),
  );
  const bitrateKbps = Math.max(
    64,
    Math.round((totalClusterBytes * 8) / ARENA_DEFAULT_DURATION_SEC / 1000),
  ) || fallbackBitrateKbps;

  return {
    initSegment,
    slots,
    thumbs,
    avgChunkBytes,
    bitrateKbps,
  };
}

const demoTierCache = new Map<ArenaQueryTier, IndexedDemoWebmTier | null>();

function getDemoTierIndex(tier: ArenaQueryTier): IndexedDemoWebmTier | null {
  if (demoTierCache.has(tier)) {
    return demoTierCache.get(tier) ?? null;
  }

  const fileName =
    tier === 'hd' ? 'hd.webm' : tier === 'sd' ? 'sd.webm' : 'low.webm';
  const thumbPrefix = 'low';
  const fallbackKbps = tier === 'hd' ? 3500 : tier === 'sd' ? 560 : 110;
  const loaded = indexWebmByTwoSecSlots(
    resolve(DEMO_ASSETS_DIR, fileName),
    thumbPrefix,
    fallbackKbps,
  );
  demoTierCache.set(tier, loaded);
  return loaded;
}

const CAPTION_SCRIPTS = [
  'Demo video playing at adaptive network pace across slow cellular transition.',
  'High-bandwidth segment streaming smoothly before cellular ramp begins.',
  'Approaching congested handover cell — monitoring RTT slope & throughput.',
  'Signal quality slipping — WebPulse lowering resolution cleanly to avoid stall.',
  'Stepping smoothly to 360p SD (~560 kbps) as downlink compresses.',
  'Pre-buffering 144p Eco chunks ahead of zero-signal tunnel segment.',
  'Inside subterranean tunnel — zero packet delivery over cellular interface.',
  'Continuous video playback from local pre-buffered 144p reserve (~110 kbps).',
  'Offline writes persisted cleanly in IndexedDB with Gzip compression.',
  'Local Web Worker answering catalog searches without network roundtrips.',
  'Holding smooth motion across blackout — zero rebuffer stalls incurred.',
  'Clearing tunnel north repeater — cellular carrier handshake resuming.',
  'Signal stability verified — stepping clarity upward cleanly (144p -> 360p).',
  'Flushing queued IndexedDB writes on 5G recovery with UUID idempotency.',
  'Full 720p HD resolution restored automatically as bandwidth rebounds.',
] as const;

export function buildArenaCaptionCue(seq: number): ArenaCaptionCue {
  const startSec = seq * ARENA_CHUNK_DURATION_SEC;
  const endSec = Number(
    Math.min(
      ARENA_DEFAULT_DURATION_SEC,
      (seq + 1) * ARENA_CHUNK_DURATION_SEC,
    ).toFixed(1),
  );
  const milepostKm = Number((seq * 0.08 + 12.4).toFixed(2));
  const scriptIdx = seq % CAPTION_SCRIPTS.length;
  const caption = CAPTION_SCRIPTS[scriptIdx] ?? CAPTION_SCRIPTS[0];

  return {
    seq,
    startSec,
    endSec,
    text: `[${startSec}s-${endSec}s] ${caption}`,
    milepostKm,
  };
}

export function buildArenaDefaultManifest(): ArenaVideoManifest {
  const captions: ArenaCaptionCue[] = [];
  for (let seq = 0; seq < ARENA_TOTAL_CHUNKS; seq++) {
    captions.push(buildArenaCaptionCue(seq));
  }

  const hdIdx = getDemoTierIndex('hd');
  const sdIdx = getDemoTierIndex('sd');
  const lowIdx = getDemoTierIndex('low');

  const hdBitrate = hdIdx?.bitrateKbps ?? 3500;
  const sdBitrate = sdIdx?.bitrateKbps ?? 562;
  const lowBitrate = lowIdx?.bitrateKbps ?? 110;

  return ArenaVideoManifest.parse({
    id: '216022-tiny-demo',
    title: '216022_tiny.mp4 — Adaptive Video Demo (67.4s)',
    durationSec: ARENA_DEFAULT_DURATION_SEC,
    chunkDurationSec: ARENA_CHUNK_DURATION_SEC,
    totalChunks: ARENA_TOTAL_CHUNKS,
    tiers: [
      {
        tier: 'HD_1080P',
        queryParam: 'hd',
        label: `720p HD (~${(hdBitrate / 1000).toFixed(1)} Mbps)`,
        resolution: '1280x720',
        bitrateKbps: hdBitrate,
        approxChunkBytes: hdIdx?.avgChunkBytes ?? 890_000,
      },
      {
        tier: 'SD_360P',
        queryParam: 'sd',
        label: `360p SD (~${sdBitrate} kbps)`,
        resolution: '480x270',
        bitrateKbps: sdBitrate,
        approxChunkBytes: sdIdx?.avgChunkBytes ?? 138_000,
      },
      {
        tier: 'LOW_144P',
        queryParam: 'low',
        label: `144p Low Saver (~${lowBitrate} kbps)`,
        resolution: '224x126',
        bitrateKbps: lowBitrate,
        approxChunkBytes: lowIdx?.avgChunkBytes ?? 27_000,
      },
    ],
    captions,
  });
}

// Synthetic PNG fallback ONLY used when repo demo assets folder does not exist on disk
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
    c = (CRC_TABLE[(c ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const t = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

function buildFallbackSyntheticImage(tier: ArenaQueryTier, seq: number): Buffer {
  const width = tier === 'hd' ? 640 : tier === 'sd' ? 320 : 160;
  const height = tier === 'hd' ? 360 : tier === 'sd' ? 180 : 90;
  const rgb = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 3;
      const hash = ((x * 73856093) ^ (y * 19349663) ^ (seq * 83492791)) & 63;
      rgb[idx] = Math.min(255, 16 + (tier === 'low' ? hash : (x + seq * 13) % 60));
      rgb[idx + 1] = Math.min(255, 34 + (y % 48));
      rgb[idx + 2] = Math.min(255, 72 + (tier === 'hd' ? hash * 2 : 24));
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rowStride = width * 3;
  const scanlines = Buffer.alloc((rowStride + 1) * height);
  for (let y = 0; y < height; y++) {
    scanlines[y * (rowStride + 1)] = 0;
    scanlines.set(rgb.subarray(y * rowStride, (y + 1) * rowStride), y * (rowStride + 1) + 1);
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(scanlines, { level: tier === 'hd' ? 0 : 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Packs our self-describing `WPM2` binary segment container:
 * Header (20 bytes):
 *   0..3  : 'WPM2'
 *   4..7  : metaLen (JSON)
 *   8..11 : initLen (WebM MSE Initialization Segment)
 *  12..15 : clusterLen (WebM MSE Media Cluster bytes)
 *  16..19 : previewLen (Optional JPEG/PNG fallback frame)
 */
function packWpm2Chunk(params: {
  meta: Record<string, unknown>;
  initBytes: Buffer;
  clusterBytes: Buffer;
  previewBytes: Buffer;
}): Buffer {
  const metaBytes = Buffer.from(JSON.stringify(params.meta), 'utf8');
  const header = Buffer.alloc(20);
  header.write('WPM2', 0, 'ascii');
  header.writeUInt32BE(metaBytes.length, 4);
  header.writeUInt32BE(params.initBytes.length, 8);
  header.writeUInt32BE(params.clusterBytes.length, 12);
  header.writeUInt32BE(params.previewBytes.length, 16);

  return Buffer.concat([
    header,
    metaBytes,
    params.initBytes,
    params.clusterBytes,
    params.previewBytes,
  ]);
}

const chunkResponseCache = new Map<
  string,
  { data: Buffer; tierLabel: ArenaVideoTier; bitrateKbps: number }
>();

export function hasRealDemoAssets(): boolean {
  return (
    getDemoTierIndex('hd') !== null &&
    getDemoTierIndex('sd') !== null &&
    getDemoTierIndex('low') !== null
  );
}

export function buildArenaChunk(seq: number, queryTier: ArenaQueryTier): {
  data: Buffer;
  tierLabel: ArenaVideoTier;
  bitrateKbps: number;
} {
  const cacheKey = `${seq}:${queryTier}`;
  const cached = chunkResponseCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const cue = buildArenaCaptionCue(seq);
  const indexed = getDemoTierIndex(queryTier);

  const tierLabel: ArenaVideoTier =
    queryTier === 'hd' ? 'HD_1080P' : queryTier === 'sd' ? 'SD_360P' : 'LOW_144P';
  const resolution =
    queryTier === 'hd' ? '1280x720' : queryTier === 'sd' ? '480x270' : '224x126';

  const initBytes = indexed?.initSegment ?? Buffer.alloc(0);
  const clusterBytes = indexed?.slots[seq] ?? Buffer.alloc(0);
  const previewBytes =
    indexed?.thumbs[seq] ??
    (clusterBytes.byteLength === 0
      ? buildFallbackSyntheticImage(queryTier, seq)
      : Buffer.alloc(0));
  const bitrateKbps =
    indexed?.bitrateKbps ??
    (queryTier === 'hd' ? 3500 : queryTier === 'sd' ? 560 : 110);

  const data = packWpm2Chunk({
    meta: {
      seq: cue.seq,
      startSec: cue.startSec,
      endSec: cue.endSec,
      tier: tierLabel,
      resolution,
      caption: cue.text,
      milepostKm: cue.milepostKm,
      bitrateKbps,
      mimeCodec: 'video/webm; codecs="vp8"',
      previewMime: indexed?.thumbs[seq] ? 'image/jpeg' : 'image/png',
    },
    initBytes,
    clusterBytes,
    previewBytes,
  });

  if (chunkResponseCache.size >= 120) {
    const oldest = chunkResponseCache.keys().next().value;
    if (oldest !== undefined) chunkResponseCache.delete(oldest);
  }

  const result = { data, tierLabel, bitrateKbps };
  chunkResponseCache.set(cacheKey, result);
  return result;
}

function normalizeArenaTier(rawTier?: string): ArenaQueryTier {
  const v = (rawTier ?? '').trim().toLowerCase();
  if (v === 'sd' || v === 'sd_360p' || v.includes('360')) {
    return 'sd';
  }
  if (
    v === 'low' ||
    v === 'low_144p' ||
    v === 'audio' ||
    v === 'audio_captions' ||
    v.includes('144') ||
    v.includes('audio')
  ) {
    return 'low';
  }
  return 'hd';
}

function parseArenaSeq(rawSeq?: string): number {
  const n = Number(rawSeq ?? '0');
  if (!Number.isFinite(n) || n < 0) {
    return 0;
  }
  return Math.min(ARENA_TOTAL_CHUNKS - 1, Math.floor(n));
}

arenaMediaRoutes.get('/arena/video/default/manifest', (c) => {
  const manifest = buildArenaDefaultManifest();
  c.header('Cache-Control', 'no-store');
  c.header('X-Arena-Asset-Mode', hasRealDemoAssets() ? 'webm' : 'synthetic');
  return c.json(manifest);
});

arenaMediaRoutes.get('/arena/video/default/chunk', (c) => {
  const tier = normalizeArenaTier(c.req.query('tier'));
  const seq = parseArenaSeq(c.req.query('seq'));
  const built = buildArenaChunk(seq, tier);

  const body = new Uint8Array(built.data.byteLength);
  body.set(built.data);

  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(body.byteLength),
      'Cache-Control': 'no-store',
      'X-Arena-Tier': built.tierLabel,
      'X-Arena-Seq': String(seq),
      'X-Arena-Bitrate-Kbps': String(built.bitrateKbps),
      'X-Arena-Chunk-Bytes': String(body.byteLength),
    },
  });
});
