import { describe, expect, it } from 'vitest';
import {
  BenchmarkMetrics,
  ComputeLocation,
  MediaTier,
  ModuleFull,
  ModuleLite,
  NetworkState,
  Note,
  OutboxItem,
  RequestPriority,
  toModuleLite,
} from '../schemas';

describe('shared Zod schemas', () => {
  it('validates core enums', () => {
    expect(NetworkState.parse('PREDICTED_DEGRADATION')).toBe(
      'PREDICTED_DEGRADATION',
    );
    expect(RequestPriority.parse('P0_CRITICAL')).toBe('P0_CRITICAL');
    expect(MediaTier.parse('AUDIO_TRANSCRIPT_ONLY')).toBe(
      'AUDIO_TRANSCRIPT_ONLY',
    );
    expect(ComputeLocation.parse('CLIENT_WORKER')).toBe('CLIENT_WORKER');
  });

  it('validates Note and OutboxItem payloads', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const key = '22222222-2222-4222-8222-222222222222';
    const note = Note.parse({
      id,
      moduleId: null,
      title: 'Tunnel entry signal check',
      body: 'RTT slope crossed +25ms/s threshold.',
      tags: ['tunnel', 'telemetry'],
      version: 1,
      clientUpdatedAt: '2026-12-03T14:00:00.000Z',
      updatedAt: '2026-12-03T14:00:01.000Z',
    });
    expect(note.title).toBe('Tunnel entry signal check');

    const item = OutboxItem.parse({
      id,
      idempotencyKey: key,
      priority: 'P0_CRITICAL',
      method: 'PUT',
      url: '/api/notes',
      body: { title: note.title },
      headers: { 'Idempotency-Key': key },
      status: 'pending',
      retryCount: 0,
      nextRetryAt: 0,
      createdAt: Date.now(),
      lastError: null,
      entityType: 'note',
      entityId: id,
    });
    expect(item.priority).toBe('P0_CRITICAL');
  });

  it('validates ModuleFull -> ModuleLite projection and BenchmarkMetrics', () => {
    const full = ModuleFull.parse({
      id: '33333333-3333-4333-8333-333333333333',
      slug: 'rail-signaling-001',
      sequenceOrder: 1,
      title: 'Subterranean CBTC Handover Mechanics',
      summary: 'Moving-block handover intervals across underground portals.',
      category: 'Rail Signaling',
      difficulty: 'Intermediate',
      durationSec: 420,
      tags: ['cbtc', 'rf', 'handover'],
      mediaAssets: {
        hdVideoUrl: '/media/001/hd.mp4',
        sdVideoUrl: '/media/001/sd.mp4',
        audioUrl: '/media/001/audio.mp3',
        hdSizeBytes: 24_000_000,
        sdSizeBytes: 6_500_000,
        audioSizeBytes: 1_200_000,
        transcriptSizeBytes: 4_096,
      },
      transcript: 'A'.repeat(400),
      metadata: {
        instructor: {
          name: 'Dr. Elena Vance',
          role: 'Principal Systems Engineer',
          department: 'Transit Telemetry',
          bio: '18 years designing fault-tolerant subway communications.',
        },
        chapters: [
          {
            id: 'ch-1',
            title: 'Portal Attenuation',
            startSec: 0,
            endSec: 120,
            keyTakeaways: ['Free-space path loss spikes at portal'],
            diagramSpec: 'portal-rf-drop',
          },
        ],
        fieldChecklist: ['Inspect leaky feeder clamp torque'],
        equipmentSpecs: [
          {
            code: 'RF-580',
            label: 'Wayside AP',
            nominalValue: '5.8 GHz',
            tolerance: '+/- 2 dBm',
            notes: 'Dual-polarized antenna',
          },
        ],
        quizQuestions: [
          {
            id: 'q-1',
            prompt: 'What triggers predictive downgrade?',
            options: ['Rising RTT slope', 'Full battery'],
            correctIndex: 0,
            explanation: 'Linear regression forecasts RTT >= 1000ms.',
          },
        ],
        referenceDocuments: [
          {
            id: 'ref-1',
            title: 'IEEE 1474.1 CBTC Standard',
            url: 'https://standards.example.org/1474',
            revision: 'Rev 4.2',
            abstract: 'Communications-based train control performance spec.',
          },
        ],
        telemetryBenchmarks: {
          nominalRttMs: 42,
          handoverWindowMs: 180,
        },
      },
      updatedAt: '2026-12-03T14:00:00.000Z',
    });

    const lite = ModuleLite.parse(toModuleLite(full));
    expect(lite.transcriptPreview.length).toBeLessThanOrEqual(160);
    expect(JSON.stringify(lite).length).toBeLessThan(
      JSON.stringify(full).length * 0.5,
    );

    const metrics = BenchmarkMetrics.parse({
      mode: 'PREDICTIVE',
      uiFreezeTimeMs: 0,
      failedRequestsCount: 0,
      totalRequestsCount: 40,
      failedRequestsPct: 0,
      bytesTransferredKb: 142.5,
      searchLatencyMs: 3.4,
      dataLostCount: 0,
      deduplicatedWritesCount: 2,
      timelineSec: 45,
    });
    expect(metrics.failedRequestsPct).toBe(0);
  });
});
