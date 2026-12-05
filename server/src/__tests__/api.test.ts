import { randomUUID } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { inArray, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, describe, expect, it } from 'vitest';
import {
  ArenaVideoManifest,
  BatchSyncNotesResponse,
  ModuleFull,
  ModuleLite,
  ModuleSearchIndexResponse,
  SearchComputeResponse,
} from '@webpulse/shared';
import { createApp } from '../app.js';
import {
  closeDb,
  getDb,
  idempotencyKeys,
  notes,
  telemetryEvents,
} from '../db/index.js';
import { litePayloadMiddleware } from '../middleware/litePayload.js';
import type { AppEnv } from '../types.js';

const app = createApp();
const db = getDb();

const createdNoteIds = new Set<string>();
const createdIdempotencyKeys = new Set<string>();
const createdTelemetryIds = new Set<string>();

afterAll(async () => {
  if (createdNoteIds.size > 0) {
    await db
      .delete(notes)
      .where(inArray(notes.id, Array.from(createdNoteIds)));
  }
  if (createdIdempotencyKeys.size > 0) {
    await db
      .delete(idempotencyKeys)
      .where(inArray(idempotencyKeys.key, Array.from(createdIdempotencyKeys)));
  }
  if (createdTelemetryIds.size > 0) {
    await db
      .delete(telemetryEvents)
      .where(inArray(telemetryEvents.id, Array.from(createdTelemetryIds)));
  }
  await closeDb();
});

async function decodeResponseJson<T>(res: Response): Promise<{
  data: T;
  wireBytes: number;
}> {
  const buf = Buffer.from(await res.arrayBuffer());
  const wireBytes = buf.byteLength;
  const encoding = res.headers.get('content-encoding')?.toLowerCase();
  const decoded =
    encoding === 'gzip' ? gunzipSync(buf).toString('utf8') : buf.toString('utf8');
  return {
    data: JSON.parse(decoded) as T,
    wireBytes,
  };
}

describe('WebPulse Hono API & Middleware Integration', () => {
  it('serves ultra-lightweight RTT probes on GET /api/ping', async () => {
    const res = await app.request('/api/ping');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as { ok: boolean; ts: number };
    expect(body.ok).toBe(true);
    expect(typeof body.ts).toBe('number');
  });

  it('reduces payload bytes by >60% in X-Network-Mode: lite, caps pagination to 8, and compresses response', async () => {
    // 1. Standard full DTO response (8 items baseline)
    const fullRes = await app.request('/api/modules?limit=8');
    expect(fullRes.status).toBe(200);
    const fullBuffer = Buffer.from(await fullRes.arrayBuffer());
    const fullBytes = fullBuffer.byteLength;
    const fullJson = JSON.parse(fullBuffer.toString('utf8')) as {
      items: unknown[];
      total: number;
      mode: string;
    };
    expect(fullJson.total).toBeGreaterThanOrEqual(500);
    expect(fullJson.items).toHaveLength(8);
    expect(fullJson.mode).toBe('standard');
    expect(ModuleFull.safeParse(fullJson.items[0]).success).toBe(true);

    // 2. Lite DTO with higher requested limit=25 -> must cap to 8 items, strip metadata, and gzip
    const liteCompressedRes = await app.request('/api/modules?limit=25', {
      headers: {
        'X-Network-Mode': 'lite',
      },
    });
    expect(liteCompressedRes.status).toBe(200);
    expect(liteCompressedRes.headers.get('content-encoding')).toBe('gzip');
    expect(liteCompressedRes.headers.get('x-network-mode')).toBe('lite');

    const savedBytesHeader = Number(
      liteCompressedRes.headers.get('x-payload-saved-bytes'),
    );
    expect(savedBytesHeader).toBeGreaterThan(0);

    const decodedLite = await decodeResponseJson<{
      items: Record<string, unknown>[];
      total: number;
      mode: string;
    }>(liteCompressedRes);

    expect(decodedLite.data.mode).toBe('lite');
    expect(decodedLite.data.items).toHaveLength(8);
    expect(decodedLite.data.total).toBeGreaterThanOrEqual(500);

    const firstLiteItem = decodedLite.data.items[0];
    expect(firstLiteItem).toBeDefined();
    expect(ModuleLite.safeParse(firstLiteItem).success).toBe(true);
    expect(firstLiteItem?.transcript).toBeUndefined();
    expect(firstLiteItem?.metadata).toBeUndefined();
    expect(firstLiteItem?.mediaAssets).toBeUndefined();
    expect(firstLiteItem?.rawTranscript).toBeUndefined();
    expect(firstLiteItem?.extendedMetadata).toBeUndefined();
    expect(firstLiteItem?.highResAssets).toBeUndefined();

    // Verify wire byte savings exceed 60% against same 8-item baseline
    const wireReductionRatio =
      (fullBytes - decodedLite.wireBytes) / fullBytes;
    expect(wireReductionRatio).toBeGreaterThan(0.6);

    // 3. Verify DTO stripping alone (without HTTP compression via identity encoding) is STILL >60% smaller
    const liteIdentityRes = await app.request('/api/modules?limit=8', {
      headers: {
        'X-Network-Mode': 'lite',
        'Accept-Encoding': 'identity',
      },
    });
    expect(liteIdentityRes.status).toBe(200);
    expect(liteIdentityRes.headers.get('content-encoding')).toBeNull();
    const liteIdentityBytes = Buffer.from(
      await liteIdentityRes.arrayBuffer(),
    ).byteLength;
    const uncompressedReductionRatio =
      (fullBytes - liteIdentityBytes) / fullBytes;
    expect(uncompressedReductionRatio).toBeGreaterThan(0.6);

    // 4. Verify single module endpoint also strips >60% in lite mode
    const singleId = String(firstLiteItem?.id);
    const singleFullRes = await app.request(`/api/modules/${singleId}`);
    expect(singleFullRes.status).toBe(200);
    const singleFullBytes = Buffer.from(
      await singleFullRes.arrayBuffer(),
    ).byteLength;

    const singleLiteRes = await app.request(`/api/modules/${singleId}`, {
      headers: { 'X-Network-Mode': 'lite' },
    });
    expect(singleLiteRes.status).toBe(200);
    expect(singleLiteRes.headers.get('content-encoding')).toBe('gzip');
    const singleLiteDecoded = await decodeResponseJson<Record<string, unknown>>(
      singleLiteRes,
    );
    expect(ModuleLite.safeParse(singleLiteDecoded.data).success).toBe(true);
    expect(
      (singleFullBytes - singleLiteDecoded.wireBytes) / singleFullBytes,
    ).toBeGreaterThan(0.6);
  });

  it('strips explicit rawTranscript, extendedMetadata, and highResAssets fields via litePayloadMiddleware', async () => {
    const miniApp = new Hono<AppEnv>();
    miniApp.use('*', litePayloadMiddleware());
    miniApp.get('/custom', (c) => {
      return c.json({
        items: Array.from({ length: 12 }, (_, idx) => ({
          id: `item-${idx}`,
          title: `Field Record ${idx}`,
          rawTranscript: 'Long raw transcript '.repeat(120),
          extendedMetadata: { calibration: Array(50).fill('spec-entry') },
          highResAssets: {
            audioUrl: `/api/media/${idx}/audio.mp3`,
            hdVideoUrl: `/api/media/${idx}/hd.mp4`,
          },
        })),
      });
    });

    const stdRes = await miniApp.request('/custom');
    const stdBytes = Buffer.from(await stdRes.arrayBuffer()).byteLength;

    const liteRes = await miniApp.request('/custom', {
      headers: { 'X-Network-Mode': 'lite' },
    });
    expect(liteRes.status).toBe(200);
    expect(liteRes.headers.get('content-encoding')).toBe('gzip');
    expect(Number(liteRes.headers.get('x-payload-saved-bytes'))).toBeGreaterThan(
      0,
    );

    const decoded = await decodeResponseJson<{
      items: Record<string, unknown>[];
    }>(liteRes);
    expect(decoded.data.items).toHaveLength(8);
    expect(decoded.data.items[0]?.rawTranscript).toBeUndefined();
    expect(decoded.data.items[0]?.extendedMetadata).toBeUndefined();
    expect(decoded.data.items[0]?.highResAssets).toBeUndefined();
    expect(decoded.data.items[0]?.audioUrl).toBe('/api/media/0/audio.mp3');
    expect(
      typeof decoded.data.items[0]?.transcriptPreview,
    ).toBe('string');
    expect((stdBytes - decoded.wireBytes) / stdBytes).toBeGreaterThan(0.6);
  });

  it('computes server-side full-text search & analytics over the 500 seeded modules', async () => {
    const searchRes = await app.request('/api/compute/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: 'tunnel',
        limit: 10,
        offset: 0,
      }),
    });
    expect(searchRes.status).toBe(200);
    const parsed = SearchComputeResponse.parse(await searchRes.json());
    expect(parsed.location).toBe('SERVER');
    expect(parsed.totalCount).toBeGreaterThan(0);
    expect(parsed.items.length).toBeGreaterThan(0);
    expect(parsed.items.length).toBeLessThanOrEqual(10);
    expect(parsed.analytics.totalDurationSec).toBeGreaterThan(0);
    expect(parsed.analytics.byCategory.length).toBeGreaterThan(0);
    expect(parsed.analytics.byDifficulty.length).toBeGreaterThan(0);

    // Search under Lite mode caps pagination to <= 8 items and returns gzipped response
    const liteSearchRes = await app.request('/api/compute/search', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Network-Mode': 'lite',
      },
      body: JSON.stringify({
        query: '',
        limit: 25,
        offset: 0,
      }),
    });
    expect(liteSearchRes.status).toBe(200);
    expect(liteSearchRes.headers.get('content-encoding')).toBe('gzip');
    const liteSearchDecoded = await decodeResponseJson<SearchComputeResponse>(
      liteSearchRes,
    );
    const parsedLite = SearchComputeResponse.parse(liteSearchDecoded.data);
    expect(parsedLite.totalCount).toBeGreaterThanOrEqual(500);
    expect(parsedLite.items).toHaveLength(8);
  });

  it('decompresses gzip POST /api/notes bodies and rejects duplicate Idempotency-Key mutations without creating duplicate notes', async () => {
    const noteId = randomUUID();
    const idempotencyKey = randomUUID();
    createdNoteIds.add(noteId);
    createdIdempotencyKeys.add(idempotencyKey);

    const payload = {
      id: noteId,
      moduleId: null,
      title: 'Tunnel Exit Repeater Reading',
      body: 'Measured -74 dBm at north bore marker 14+200 after leaky-feeder splice.',
      tags: ['rf', 'tunnel', 'field-note'],
      version: 1,
      clientUpdatedAt: new Date().toISOString(),
    };
    const compressedPayload = gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'));

    // 1. Initial gzipped request
    const firstRes = await app.request('/api/notes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip',
        'Idempotency-Key': idempotencyKey,
      },
      body: compressedPayload,
    });
    expect(firstRes.status).toBe(201);
    expect(firstRes.headers.get('x-idempotency-status')).toBe('processed');
    const firstBody = (await firstRes.json()) as {
      note: { id: string; title: string };
      deduplicated: boolean;
    };
    expect(firstBody.note.id).toBe(noteId);
    expect(firstBody.note.title).toBe(payload.title);

    // 2. Simultaneous + sequential duplicate retries simulating tunnel recovery burst
    const [retry1, retry2] = await Promise.all([
      app.request('/api/notes', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Encoding': 'gzip',
          'Idempotency-Key': idempotencyKey,
        },
        body: compressedPayload,
      }),
      app.request('/api/notes', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify(payload),
      }),
    ]);

    expect(retry1.status).toBe(201);
    expect(retry1.headers.get('x-idempotency-status')).toBe('deduplicated');
    expect(retry1.headers.get('x-idempotency-replay')).toBe('true');

    expect(retry2.status).toBe(201);
    expect(retry2.headers.get('x-idempotency-status')).toBe('deduplicated');
    expect(retry2.headers.get('x-idempotency-replay')).toBe('true');

    // Confirm strictly 1 row exists in Postgres notes table
    const storedRows = await db
      .select()
      .from(notes)
      .where(eq(notes.id, noteId));
    expect(storedRows).toHaveLength(1);

    // 3. Reusing the same Idempotency-Key with a DIFFERENT payload must be rejected with 409 Conflict
    const conflictRes = await app.request('/api/notes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({
        ...payload,
        title: 'Mutated conflicting payload',
      }),
    });
    expect(conflictRes.status).toBe(409);

    // 4. Verify GET /api/notes returns the persisted note cleanly
    const listRes = await app.request('/api/notes?limit=50');
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      notes: { id: string }[];
    };
    expect(listJson.notes.some((item) => item.id === noteId)).toBe(true);
  });

  it('atomically flushes queued outbox mutations on POST /api/sync/batch and deduplicates retries', async () => {
    const batchNoteA = randomUUID();
    const batchNoteB = randomUUID();
    const opKeyA = randomUUID();
    const opKeyB = randomUUID();
    const headerKeyFirst = randomUUID();
    const headerKeySecond = randomUUID();

    createdNoteIds.add(batchNoteA);
    createdNoteIds.add(batchNoteB);
    createdIdempotencyKeys.add(opKeyA);
    createdIdempotencyKeys.add(opKeyB);
    createdIdempotencyKeys.add(headerKeyFirst);
    createdIdempotencyKeys.add(headerKeySecond);

    const nowIso = new Date().toISOString();
    const batchPayload = {
      operations: [
        {
          idempotencyKey: opKeyA,
          op: 'upsert' as const,
          noteId: batchNoteA,
          note: {
            id: batchNoteA,
            moduleId: null,
            title: 'Batch Note Alpha',
            body: 'Queued during tunnel blackout and flushed on exit.',
            tags: ['tunnel', 'outbox'],
            version: 1,
            clientUpdatedAt: nowIso,
          },
        },
        {
          idempotencyKey: opKeyB,
          op: 'upsert' as const,
          noteId: batchNoteB,
          note: {
            id: batchNoteB,
            moduleId: null,
            title: 'Batch Note Beta',
            body: 'Second queued mutation in atomic batch.',
            tags: ['sync'],
            version: 1,
            clientUpdatedAt: nowIso,
          },
        },
      ],
    };

    const compressedBatch = gzipSync(
      Buffer.from(JSON.stringify(batchPayload), 'utf8'),
    );

    const firstBatchRes = await app.request('/api/sync/batch', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip',
        'Idempotency-Key': headerKeyFirst,
      },
      body: compressedBatch,
    });
    expect(firstBatchRes.status).toBe(200);
    const firstBatchData = BatchSyncNotesResponse.parse(
      await firstBatchRes.json(),
    );
    expect(firstBatchData.appliedIds).toEqual([batchNoteA, batchNoteB]);
    expect(firstBatchData.deduplicatedIds).toEqual([]);

    // Retry with a different HTTP Idempotency-Key wrapper to verify per-op Postgres idempotency_keys deduplication
    const secondBatchRes = await app.request('/api/sync/batch', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': headerKeySecond,
      },
      body: JSON.stringify(batchPayload),
    });
    expect(secondBatchRes.status).toBe(200);
    const secondBatchData = BatchSyncNotesResponse.parse(
      await secondBatchRes.json(),
    );
    expect(secondBatchData.appliedIds).toEqual([]);
    expect(secondBatchData.deduplicatedIds).toEqual([batchNoteA, batchNoteB]);
  });

  it('ingests P1 background telemetry events on POST /api/telemetry', async () => {
    const eventId = randomUUID();
    createdTelemetryIds.add(eventId);

    const telemetryPayload = {
      events: [
        {
          id: eventId,
          sessionId: 'test-session-integration',
          mode: 'PREDICTIVE',
          eventType: 'TUNNEL_TRANSITION',
          networkState: 'PREDICTED_DEGRADATION',
          rttMs: 312.5,
          slopeMsPerSec: 64.2,
          bytesTransferred: 1480,
          latencyMs: 9.4,
          payload: { reason: 'integration-test' },
          recordedAt: new Date().toISOString(),
        },
      ],
    };

    const gzipped = gzipSync(
      Buffer.from(JSON.stringify(telemetryPayload), 'utf8'),
    );

    const res = await app.request('/api/telemetry', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip',
      },
      body: gzipped,
    });
    expect(res.status).toBe(202);
    const body = (await res.json()) as { accepted: number; ids: string[] };
    expect(body.accepted).toBe(1);
    expect(body.ids).toEqual([eventId]);
  });

  it('validates gzip integrity, Idempotency-Key UUID format, and note PUT/DELETE lifecycle', async () => {
    const badGzipRes = await app.request('/api/notes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip',
      },
      body: Buffer.from('not-valid-gzip-stream', 'utf8'),
    });
    expect(badGzipRes.status).toBe(400);

    const badKeyRes = await app.request('/api/notes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'not-a-uuid',
      },
      body: JSON.stringify({ title: 'Bad Key', body: 'Ignored' }),
    });
    expect(badKeyRes.status).toBe(400);

    const noteId = randomUUID();
    const putKey1 = randomUUID();
    const putKey2 = randomUUID();
    createdNoteIds.add(noteId);
    createdIdempotencyKeys.add(putKey1);
    createdIdempotencyKeys.add(putKey2);

    const putRes = await app.request(`/api/notes/${noteId}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': putKey1,
      },
      body: JSON.stringify({
        id: noteId,
        moduleId: null,
        title: 'PUT Created Note',
        body: 'Created via optimistic PUT upsert.',
        tags: ['optimistic'],
        version: 1,
        clientUpdatedAt: new Date().toISOString(),
      }),
    });
    expect(putRes.status).toBe(200);

    const deleteRes = await app.request(`/api/notes/${noteId}`, {
      method: 'DELETE',
      headers: {
        'Idempotency-Key': putKey2,
      },
    });
    expect(deleteRes.status).toBe(200);
    const deleteJson = (await deleteRes.json()) as { deleted: boolean };
    expect(deleteJson.deleted).toBe(true);
  });

  it('serves lightweight GET /api/modules/index, preserves full transcript in lite mode, and streams measurable hd/sd/audio chunks from GET /api/media/:id', async () => {
    const indexRes = await app.request('/api/modules/index');
    expect(indexRes.status).toBe(200);
    const indexJson = ModuleSearchIndexResponse.parse(await indexRes.json());
    expect(indexJson.mode).toBe('index');
    expect(indexJson.items.length).toBeGreaterThanOrEqual(500);
    const firstMod = indexJson.items[0];
    expect(firstMod).toBeDefined();

    // Ensure X-Network-Mode: lite preserves full transcript text on /transcript endpoint
    // and /api/media/:id?tier=hd|sd|audio serves authentic media chunks with huge byte savings
    const [transcriptRes, hdRes, sdRes, audioRes] = await Promise.all([
      app.request(`/api/modules/${firstMod!.id}/transcript`, {
        headers: { 'X-Network-Mode': 'lite' },
      }),
      app.request(`/api/media/${firstMod!.id}?tier=hd&seg=0`),
      app.request(`/api/media/${firstMod!.id}?tier=sd&seg=0`),
      app.request(`/api/media/${firstMod!.id}?tier=audio&seg=0`),
    ]);

    expect(transcriptRes.status).toBe(200);
    const decodedTranscript = await decodeResponseJson<{
      id: string;
      transcript: string;
    }>(transcriptRes);
    expect(decodedTranscript.data.id).toBe(firstMod!.id);
    expect(decodedTranscript.data.transcript.length).toBeGreaterThan(200);

    expect(hdRes.status).toBe(200);
    expect(hdRes.headers.get('content-type')).toBe('image/png');
    expect(hdRes.headers.get('x-media-tier')).toBe('HD_1080P');
    const hdBytes = Buffer.from(await hdRes.arrayBuffer());
    expect(hdBytes.byteLength).toBeGreaterThan(25_000);

    expect(sdRes.status).toBe(200);
    expect(sdRes.headers.get('content-type')).toBe('image/png');
    expect(sdRes.headers.get('x-media-tier')).toBe('SD_360P');
    const sdBytes = Buffer.from(await sdRes.arrayBuffer());
    expect(sdBytes.byteLength).toBeGreaterThan(1_000);
    expect(sdBytes.byteLength).toBeLessThan(hdBytes.byteLength * 0.4);

    expect(audioRes.status).toBe(200);
    expect(audioRes.headers.get('content-type')).toBe('audio/wav');
    expect(audioRes.headers.get('x-media-tier')).toBe('AUDIO_TRANSCRIPT_ONLY');
    const audioBytes = Buffer.from(await audioRes.arrayBuffer());
    expect(audioBytes.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(audioBytes.byteLength).toBeLessThan(hdBytes.byteLength * 0.3);
  }, 15_000);

  it('serves 67.4s 216022_tiny.mp4 demo manifest and WPM2 2-second WebM chunks across 720p HD, 360p SD, and 144p Low Saver tiers', async () => {
    const manifestRes = await app.request('/api/arena/video/default/manifest');
    expect(manifestRes.status).toBe(200);
    const manifest = ArenaVideoManifest.parse(await manifestRes.json());
    expect(manifest.durationSec).toBe(67.4);
    expect(manifest.chunkDurationSec).toBe(2);
    expect(manifest.totalChunks).toBe(34);
    expect(manifest.tiers).toHaveLength(3);
    expect(manifest.captions).toHaveLength(34);

    const [hdRes, sdRes, lowRes] = await Promise.all([
      app.request('/api/arena/video/default/chunk?tier=hd&seq=5'),
      app.request('/api/arena/video/default/chunk?tier=sd&seq=5'),
      app.request('/api/arena/video/default/chunk?tier=low&seq=5'),
    ]);

    expect(hdRes.status).toBe(200);
    expect(sdRes.status).toBe(200);
    expect(lowRes.status).toBe(200);

    const hdBuf = Buffer.from(await hdRes.arrayBuffer());
    const sdBuf = Buffer.from(await sdRes.arrayBuffer());
    const lowBuf = Buffer.from(await lowRes.arrayBuffer());

    expect(hdBuf.subarray(0, 4).toString('ascii')).toBe('WPM2');
    expect(sdBuf.subarray(0, 4).toString('ascii')).toBe('WPM2');
    expect(lowBuf.subarray(0, 4).toString('ascii')).toBe('WPM2');

    // Verify dramatic adaptive size reduction: 720p HD >> 360p SD >> 144p Low Saver
    expect(hdBuf.byteLength).toBeGreaterThan(300_000);
    expect(sdBuf.byteLength).toBeLessThan(hdBuf.byteLength * 0.35);
    expect(lowBuf.byteLength).toBeLessThan(sdBuf.byteLength * 0.45);
    expect(lowBuf.byteLength).toBeLessThan(45_000);

    // Inspect unpacked WPM2 WebM init + Cluster slices
    const metaLen = lowBuf.readUInt32BE(4);
    const initLen = lowBuf.readUInt32BE(8);
    const clusterLen = lowBuf.readUInt32BE(12);
    expect(initLen).toBeGreaterThan(200);
    expect(clusterLen).toBeGreaterThan(10_000);
    const meta = JSON.parse(lowBuf.subarray(20, 20 + metaLen).toString('utf8')) as {
      seq: number;
      tier: string;
      caption: string;
    };
    expect(meta.seq).toBe(5);
    expect(meta.tier).toBe('LOW_144P');
    expect(meta.caption.length).toBeGreaterThan(10);
  }, 15_000);

  it('serves /api/ping, /api/health, and /api/arena/* even when DATABASE_URL is unset', async () => {
    const prevDatabaseUrl = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const noDbApp = createApp();
      const [pingRes, healthRes, manifestRes, chunkRes, notesRes] = await Promise.all([
        noDbApp.request('/api/ping'),
        noDbApp.request('/api/health'),
        noDbApp.request('/api/arena/video/default/manifest?v=wpm2'),
        noDbApp.request('/api/arena/video/default/chunk?tier=low&seq=0&v=wpm2'),
        noDbApp.request('/api/notes?limit=10'),
      ]);

      expect(pingRes.status).toBe(200);
      expect(healthRes.status).toBe(200);
      expect(manifestRes.status).toBe(200);
      expect(chunkRes.status).toBe(200);
      expect(notesRes.status).toBe(503);
    } finally {
      if (prevDatabaseUrl !== undefined) {
        process.env.DATABASE_URL = prevDatabaseUrl;
      }
    }
  });
});
