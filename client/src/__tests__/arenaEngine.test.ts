// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import {
  ARENA_TIMELINE_DURATION_SEC,
  buildArenaCurvePoints,
  evaluateArenaTimeline,
} from '../arena/arenaTimeline';
import { ArenaSimulationEngine, type ArenaEngineSnapshot } from '../arena/arenaRunner';
import { buildMonoWavBytes } from '../arena/chunkCodec';
import {
  MAX_CUSTOM_VIDEO_BYTES,
  prepareCustomVideoFile,
  type PreparedArenaVideo,
} from '../arena/customVideoPreparer';
import { createWebPulseDb, upsertSearchIndexBatch } from '../network/db';

function buildInlineMockSource(): PreparedArenaVideo {
  return {
    sourceType: 'default',
    id: '216022-tiny-demo',
    title: '216022_tiny.mp4 — Adaptive Video Demo',
    durationSec: 67.4,
    chunkDurationSec: 2,
    totalChunks: 34,
    originalObjectUrl: null,
    fileSizeBytes: null,
    hasAudioTrack: false,
    tierSummary: {
      HD_1080P: { label: '720p HD (~3.5 Mbps)', bitrateKbps: 3500, approxChunkBytes: 890_000 },
      SD_360P: { label: '360p SD (~560 kbps)', bitrateKbps: 560, approxChunkBytes: 138_000 },
      LOW_144P: { label: '144p Low Saver (~110 kbps)', bitrateKbps: 110, approxChunkBytes: 28_000 },
      AUDIO_CAPTIONS: { label: '144p Low Saver (~110 kbps)', bitrateKbps: 110, approxChunkBytes: 28_000 },
    },
    getCaptionForSeq: (seq) => `Cue segment #${seq}`,
    async fetchChunkPayload(tier, seq) {
      const byteLength =
        tier === 'HD_1080P' ? 890_000 : tier === 'SD_360P' ? 138_000 : 28_000;
      const wav = buildMonoWavBytes({ durationSec: 2, sampleRate: 8000 });
      return {
        seq,
        startSec: seq * 2,
        endSec: seq * 2 + 2,
        tier,
        caption: `Segment ${seq} cue`,
        milepostKm: 12.4 + seq * 0.1,
        bitrateKbps: tier === 'HD_1080P' ? 3500 : tier === 'SD_360P' ? 560 : 110,
        resolution: tier === 'HD_1080P' ? '1280x720' : tier === 'SD_360P' ? '480x270' : '224x126',
        byteLength,
        imageUrl: null,
        audioUrl: null,
        webmInit: null,
        webmCluster: null,
        mimeCodec: null,
        waveformPeaks: Array.from({ length: 24 }, () => 0.4),
        dispose: () => {
          void wav;
        },
      };
    },
    dispose: () => {},
  };
}

describe('Split-Screen Video Arena timeline, validation, and 50s dual-pane engine', () => {
  const origIdb = globalThis.indexedDB;
  const origKeyRange = globalThis.IDBKeyRange;

  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory();
    globalThis.IDBKeyRange = IDBKeyRange;
  });

  afterEach(() => {
    globalThis.indexedDB = origIdb;
    globalThis.IDBKeyRange = origKeyRange;
  });

  it('evaluates the exact 50s Auto-Degrading Network Timeline across all 4 phases', () => {
    const pHealthy = evaluateArenaTimeline(5, 0);
    expect(pHealthy.phase).toBe('5G_HEALTHY');
    expect(pHealthy.bandwidthMbps).toBe(8);
    expect(pHealthy.rttMs).toBeGreaterThanOrEqual(45);
    expect(pHealthy.rttMs).toBeLessThanOrEqual(55);
    expect(pHealthy.offline).toBe(false);

    const pRampStart = evaluateArenaTimeline(10, 0);
    const pRampEnd = evaluateArenaTimeline(24.99, 0);
    expect(pRampStart.phase).toBe('AUTO_DEGRADING_RAMP');
    expect(pRampEnd.phase).toBe('AUTO_DEGRADING_RAMP');
    expect(pRampStart.rttMs).toBeLessThan(100);
    expect(pRampEnd.rttMs).toBeGreaterThan(900);
    expect(pRampStart.bandwidthMbps).toBeCloseTo(8, 1);
    expect(pRampEnd.bandwidthMbps).toBeCloseTo(0.4, 1);

    const pBlackout = evaluateArenaTimeline(30, 0);
    expect(pBlackout.phase).toBe('TUNNEL_BLACKOUT');
    expect(pBlackout.bandwidthMbps).toBe(0);
    expect(pBlackout.offline).toBe(true);

    const pRecovery = evaluateArenaTimeline(45, 0);
    expect(pRecovery.phase).toBe('5G_RECOVERY');
    expect(pRecovery.bandwidthMbps).toBe(8);
    expect(pRecovery.offline).toBe(false);

    const curve = buildArenaCurvePoints(1);
    expect(curve.length).toBe(ARENA_TIMELINE_DURATION_SEC + 1);
  });

  it('validates custom video upload extensions and 25MB max size', async () => {
    const wrongExt = new File(['abc'], 'notes.txt', { type: 'text/plain' });
    await expect(prepareCustomVideoFile(wrongExt)).rejects.toThrow(/\.mp4 or \.webm/i);

    const tooLargeBlob = new Blob([new Uint8Array(16)], { type: 'video/mp4' });
    const fakeLargeFile = new File([tooLargeBlob], 'huge.mp4', { type: 'video/mp4' });
    Object.defineProperty(fakeLargeFile, 'size', { value: MAX_CUSTOM_VIDEO_BYTES + 1024 });
    await expect(prepareCustomVideoFile(fakeLargeFile)).rejects.toThrow(/25 MB/i);
  });

  it('runs a synchronized 50s A/B arena simulation with predictive pre-buffer, zero Right freezes, blackout workloads at t=28s/32s, and winner summary', async () => {
    const db = createWebPulseDb({ name: `arena-eng-${Date.now()}` });
    await upsertSearchIndexBatch(
      [
        {
          id: '11111111-1111-4111-8111-111111111111',
          slug: 'tunnel-rf',
          sequenceOrder: 1,
          title: 'Subterranean Tunnel RF Continuity',
          summary: 'Maintains cellular coverage inside deep bores.',
          category: 'Subterranean RF Networks',
          difficulty: 'Intermediate',
          durationSec: 600,
          tags: ['tunnel', 'rf'],
          audioUrl: '/media/1.wav',
          updatedAt: '2026-12-03T10:00:00.000Z',
        },
        {
          id: '22222222-2222-4222-8222-222222222222',
          slug: 'indexeddb-outbox',
          sequenceOrder: 2,
          title: 'IndexedDB Offline Queue Patterns',
          summary: 'Durable P0 queue with gzip compression.',
          category: 'Offline-First Systems',
          difficulty: 'Advanced',
          durationSec: 500,
          tags: ['indexeddb', 'offline'],
          audioUrl: '/media/2.wav',
          updatedAt: '2026-12-03T10:00:00.000Z',
        },
      ],
      db,
    );

    const persistedKeys: string[] = [];
    const engine = new ArenaSimulationEngine({
      getVideoSource: () => buildInlineMockSource(),
      db,
      speedMultiplier: 10,
      notePersister: async (payload) => {
        persistedKeys.push(payload.idempotencyKey);
        return true;
      },
      searchFetcher: async () => ({ count: 2, latencyMs: 12 }),
    });

    const latest = await new Promise<ArenaEngineSnapshot>((resolve) => {
      const unsub = engine.subscribe((snap) => {
        if (snap.status === 'COMPLETED') {
          unsub();
          resolve(snap);
        }
      });
      void engine.start();
    });

    expect(latest.status).toBe('COMPLETED');
    expect(latest.elapsedSec).toBe(50);
    expect(latest.winnerSummary).not.toBeNull();

    const summary = latest.winnerSummary!;
    expect(summary.predictionTriggeredAtSec).not.toBeNull();
    expect(summary.predictionTriggeredAtSec!).toBeLessThan(20);
    expect(summary.peakRightBufferAheadSec).toBeGreaterThanOrEqual(12);
    expect(summary.rightFreezeSec).toBe(0);
    expect(summary.leftFreezeSec).toBeGreaterThan(8);
    expect(summary.freezeTimeAvoidedSec).toBeGreaterThan(8);
    expect(summary.leftFailedActions).toBe(4);
    expect(summary.rightFailedActions).toBe(0);
    expect(summary.rightTotalMb).toBeLessThan(summary.leftTotalMb);
    expect(summary.bandwidthSavedPct).toBeGreaterThan(20);
    expect(persistedKeys).toHaveLength(2);

    // Verify Right synced both notes after recovery while Left failed all 4 blackout actions
    const rightNoteStatuses = latest.right.workloadEvents
      .filter((e) => e.kind === 'NOTE_SAVE')
      .map((e) => e.status);
    expect(rightNoteStatuses).toEqual(['SYNCED', 'SYNCED']);

    const rightSearchStatuses = latest.right.workloadEvents
      .filter((e) => e.kind === 'SEARCH_QUERY')
      .map((e) => e.status);
    expect(rightSearchStatuses).toEqual(['PASSED', 'PASSED']);

    expect(latest.left.workloadEvents.every((e) => e.status === 'FAILED')).toBe(true);

    engine.dispose();
  }, 15_000);
});
