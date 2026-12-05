// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { ModuleFullSchema } from '@webpulse/shared';
import { App } from '../App';
import { ChaosSimulator } from '../network/chaosSimulator';
import { createWebPulseDb } from '../network/db';
import { NetworkProvider } from '../network/NetworkProvider';

function buildMockModule() {
  return ModuleFullSchema.parse({
    id: '11111111-1111-4111-8111-111111111111',
    slug: 'distributed-commit-logs',
    sequenceOrder: 1,
    title: 'Distributed Commit Logs in Rail Tunnels',
    summary: 'Deterministic WAL buffering and client worker indexing.',
    category: 'Distributed Systems',
    difficulty: 'Intermediate',
    durationSec: 600,
    tags: ['wal', 'offline'],
    transcript:
      'Distributed commit logs persist events safely before remote consensus succeeds.',
    mediaAssets: {
      hdVideoUrl: '/media/1-1080p.mp4',
      sdVideoUrl: '/media/1-360p.mp4',
      audioUrl: '/media/1-audio.m4a',
      hdSizeBytes: 24_000_000,
      sdSizeBytes: 4_100_000,
      audioSizeBytes: 512_000,
      transcriptSizeBytes: 90,
    },
    metadata: {
      instructor: {
        name: 'Dr. Ada Vance',
        role: 'Principal Systems Architect',
        department: 'Resilient Systems',
        bio: 'Offline-first protocol researcher.',
      },
      chapters: [
        {
          id: 'ch-1',
          title: 'WAL Buffering',
          startSec: 0,
          endSec: 60,
          keyTakeaways: ['Understand WAL buffering'],
          diagramSpec: 'wal-flow',
        },
      ],
      fieldChecklist: ['Confirm UUID idempotency key'],
      equipmentSpecs: [
        {
          code: 'EQ-1',
          label: 'Rail Link',
          nominalValue: '45ms',
          tolerance: '5ms',
          notes: 'Baseline telemetry.',
        },
      ],
      quizQuestions: [
        {
          id: 'q-1',
          prompt: 'Where do offline writes queue?',
          options: ['IndexedDB', 'Memory only'],
          correctIndex: 0,
          explanation: 'IndexedDB persists across page reloads.',
        },
      ],
      referenceDocuments: [
        {
          id: 'ref-1',
          title: 'WAL Reference',
          url: 'https://webpulse.dev/wal',
          revision: '1.0',
          abstract: 'Reference abstract.',
        },
      ],
      telemetryBenchmarks: { targetLatencyMs: 5 },
    },
    updatedAt: '2026-12-03T10:00:00.000Z',
  });
}

describe('WebPulse Transit Studio Workspace UI', () => {
  const origFetch = globalThis.fetch;
  const origIdb = globalThis.indexedDB;
  const origKeyRange = globalThis.IDBKeyRange;

  beforeEach(() => {
    window.location.hash = '';
    globalThis.indexedDB = new IDBFactory();
    globalThis.IDBKeyRange = IDBKeyRange;

    const sampleMod = buildMockModule();
    const mockFetch: typeof fetch = async (input) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;

      if (url.startsWith('/api/arena/video/default/manifest')) {
        return new Response(
          JSON.stringify({
            id: '216022-tiny-demo',
            title: '216022_tiny.mp4 — Adaptive Video Demo (67.4s)',
            durationSec: 67.4,
            chunkDurationSec: 2,
            totalChunks: 34,
            tiers: [
              {
                tier: 'HD_1080P',
                queryParam: 'hd',
                label: '720p HD (~3.5 Mbps)',
                resolution: '1280x720',
                bitrateKbps: 3500,
                approxChunkBytes: 890_000,
              },
              {
                tier: 'SD_360P',
                queryParam: 'sd',
                label: '360p SD (~560 kbps)',
                resolution: '480x270',
                bitrateKbps: 560,
                approxChunkBytes: 138_000,
              },
              {
                tier: 'LOW_144P',
                queryParam: 'low',
                label: '144p Low Saver (~110 kbps)',
                resolution: '224x126',
                bitrateKbps: 110,
                approxChunkBytes: 28_000,
              },
            ],
            captions: Array.from({ length: 34 }, (_, seq) => ({
              seq,
              startSec: seq * 2,
              endSec: seq * 2 + 2,
              text: `[${seq * 2}s-${seq * 2 + 2}s] Demo stream segment #${seq}`,
              milepostKm: 12.4 + seq * 0.1,
            })),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url === '/api/modules/index') {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: sampleMod.id,
                slug: sampleMod.slug,
                sequenceOrder: sampleMod.sequenceOrder,
                title: sampleMod.title,
                summary: sampleMod.summary,
                category: sampleMod.category,
                difficulty: sampleMod.difficulty,
                durationSec: sampleMod.durationSec,
                tags: sampleMod.tags,
                audioUrl: sampleMod.mediaAssets.audioUrl,
                updatedAt: sampleMod.updatedAt,
              },
            ],
            total: 1,
            mode: 'index',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.startsWith('/api/media/')) {
        return new Response(new Uint8Array([137, 80, 78, 71]), {
          status: 200,
          headers: {
            'Content-Type': 'image/png',
            'X-Chunk-Bytes': '48000',
            'X-Media-Bitrate-Kbps': '6200',
            'X-Media-Resolution': '800x450 (HD stream frame)',
          },
        });
      }

      if (url.startsWith('/api/compute/search')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: sampleMod.id,
                slug: sampleMod.slug,
                sequenceOrder: sampleMod.sequenceOrder,
                title: sampleMod.title,
                summary: sampleMod.summary,
                category: sampleMod.category,
                difficulty: sampleMod.difficulty,
                durationSec: sampleMod.durationSec,
                tags: sampleMod.tags,
                audioUrl: sampleMod.mediaAssets.audioUrl,
                transcriptPreview: sampleMod.transcript,
                updatedAt: sampleMod.updatedAt,
              },
            ],
            totalCount: 500,
            analytics: {
              byCategory: [{ label: 'Distributed Systems', count: 84 }],
              byDifficulty: [{ label: 'intermediate', count: 168 }],
              totalDurationSec: 36000,
            },
            location: 'SERVER',
            latencyMs: 32,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.startsWith(`/api/modules/${sampleMod.id}`)) {
        return new Response(JSON.stringify(sampleMod), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url.startsWith('/api/notes')) {
        return new Response(JSON.stringify({ notes: [], total: 0 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    globalThis.fetch = mockFetch;
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = origFetch;
    globalThis.indexedDB = origIdb;
    globalThis.IDBKeyRange = origKeyRange;
  });

  it('renders 56px header with Floating Dynamic Island, Hero Split-Screen Comparison, Live Adaptation Rail, Telemetry Inspector, and Commuter Workspace', async () => {
    const db = createWebPulseDb({ name: `webpulse-ui-${Date.now()}` });
    const simulator = new ChaosSimulator({ initialProfile: 'REAL' });

    const { unmount } = render(
      <NetworkProvider
        db={db}
        simulator={simulator}
        autoStart={false}
        registerServiceWorker={false}
      >
        <App />
      </NetworkProvider>,
    );

    // Slim 56px Header: Brand wordmark + Dynamic Island + 2-tab switcher
    expect(screen.getByText('WebPulse')).toBeTruthy();
    const dynamicIsland = screen.getByTestId('dynamic-status-island');
    expect(dynamicIsland.textContent).toContain('HEALTHY');

    const proofNav = screen.getByRole('link', { name: /^Split-Screen Comparison$/i });
    const workspaceNav = screen.getByRole('link', { name: /^Commuter Workspace$/i });
    expect(proofNav.getAttribute('aria-current')).toBe('page');
    expect(workspaceNav.getAttribute('aria-current')).toBeNull();

    // Default Hero landing page: Split-Screen Proof + Live Adaptation Rail + Telemetry Inspector
    await waitFor(() => {
      expect(screen.getByText('Standard Web App — No WebPulse')).toBeTruthy();
    });
    expect(screen.getByText('WebPulse Adaptive Mode')).toBeTruthy();
    expect(screen.getByText(/Demo Video: 216022_tiny\.mp4/i)).toBeTruthy();
    expect(screen.getByLabelText(/Upload Custom Test Video/i)).toBeTruthy();
    expect(screen.getByTestId('rail-module-prefetch')).toBeTruthy();
    expect(screen.getByTestId('rail-module-worker')).toBeTruthy();

    // Expand & collapse Telemetry Inspector drawer
    const inspectorBtn = screen.getByRole('button', { name: /Telemetry Inspector/i });
    expect(inspectorBtn.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(inspectorBtn);
    expect(screen.getByTestId('telemetry-inspector-drawer')).toBeTruthy();
    expect(screen.getByText(/8-Probe RTT Regression Window/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Hide Inspector/i }));
    expect(screen.queryByTestId('telemetry-inspector-drawer')).toBeNull();

    // Switch to Commuter Workspace (#/workspace)
    fireEvent.click(workspaceNav);
    expect(workspaceNav.getAttribute('aria-current')).toBe('page');
    expect(screen.getByText('Module Catalog')).toBeTruthy();
    expect(screen.getByText('Field Notes')).toBeTruthy();

    await waitFor(() => {
      const badge = screen.getByTestId('search-execution-badge');
      expect(badge.textContent).toContain('Executed on Server in');
    });

    // Expand Telemetry Inspector on Workspace to verify synchronized search latency
    fireEvent.click(screen.getByRole('button', { name: /Telemetry Inspector/i }));
    await waitFor(() => {
      expect(screen.getAllByText(/Last search in \d+ms/i).length).toBeGreaterThanOrEqual(1);
    });

    // Verify search input retains user keystrokes cleanly without resetting to empty
    const searchInput = screen.getByLabelText(/Search study modules/i) as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: 'Commit' } });
    expect(searchInput.value).toBe('Commit');
    await waitFor(() => {
      expect(screen.getByText(/Distributed Commit Logs in Rail Tunnels/i)).toBeTruthy();
    });

    // Save an optimistic note through the form and verify instant UI rendering + persistence
    const titleInput = screen.getByLabelText(/Note Title/i);
    fireEvent.change(titleInput, { target: { value: 'Tunnel Entry Note' } });
    fireEvent.click(screen.getByRole('button', { name: /^Save Note$/i }));

    await waitFor(() => {
      expect(screen.getByText('Tunnel Entry Note')).toBeTruthy();
      expect(
        screen.getByText(/Note saved and synced to cloud workspace/i),
      ).toBeTruthy();
    });

    // Toggle segmented execution control between WebPulse Predictive Mode and Standard Reactive Mode
    const reactiveBtn = screen.getByRole('button', {
      name: /Standard Reactive Mode/i,
    });
    fireEvent.click(reactiveBtn);
    await waitFor(() => {
      expect(reactiveBtn.getAttribute('aria-pressed')).toBe('true');
    });

    // Verify simulator & benchmark controls exist cleanly on Commuter Workspace
    expect(
      screen.getByRole('button', { name: /Play Live 45s Tunnel Journey/i }),
    ).toBeTruthy();
    expect(
      screen.getByRole('button', { name: /Run A\/B Benchmark \(Reactive vs Predictive\)/i }),
    ).toBeTruthy();

    unmount();
  });
});
