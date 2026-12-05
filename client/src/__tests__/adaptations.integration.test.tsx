// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
import { indexedDB as fakeIdb, IDBKeyRange as fakeIdbKeyRange } from 'fake-indexeddb';
import {
  BenchmarkMetricsSchema,
  SearchComputeResponse,
  type BatchSyncNotesRequest,
  type ModuleFull,
  type NetworkState,
  type SearchComputeRequest,
} from '@webpulse/shared';
import {
  createWebPulseDb,
  saveLocalNoteOptimistic,
  upsertCachedModulesBatch,
  upsertSearchIndexBatch,
  type WebPulseDB,
} from '../network/db';
import { PriorityOutboxQueue } from '../network/outboxQueue';
import { AdaptiveFetchClient } from '../network/adaptiveFetch';
import { AdaptiveSyncManager } from '../network/syncManager';
import { ComputeRouter, type WorkerLike } from '../network/computeRouter';
import {
  PredictivePrefetcher,
  resolveMediaPlan,
  resolveMediaTier,
  selectSwCacheStrategy,
  ServiceWorkerBridge,
} from '../network/mediaAndPrefetch';
import {
  NetworkProvider,
  createWebPulseRuntime,
  useNetwork,
} from '../network/NetworkProvider';
import { ChaosSimulator } from '../network/chaosSimulator';
import { createSwStrategyController, type SwReplyPortLike } from '../sw';
import { executeSearchWorkerRequest } from '../workers/search.worker';
import { searchCachedModuleRecords } from '../workers/searchEngine';

let dbCounter = 0;
function makeTestDb(): WebPulseDB {
  dbCounter += 1;
  return createWebPulseDb({
    name: `webpulse-test-${Date.now()}-${dbCounter}`,
    indexedDB: fakeIdb,
    IDBKeyRange: fakeIdbKeyRange,
  });
}

function makeUuid(n: number): string {
  const hex = n.toString(16).padStart(12, '0');
  return `00000000-0000-4000-8000-${hex}`;
}

function makeTestModule(seq: number, overrides: Partial<ModuleFull> = {}): ModuleFull {
  const id = makeUuid(seq);
  const categories = ['Signaling & PTC', 'Regenerative Braking', 'HVAC Telemetry', 'Power Electronics'] as const;
  const difficulties = ['Beginner', 'Intermediate', 'Advanced'] as const;
  const category = categories[(seq - 1) % categories.length] ?? 'Signaling & PTC';
  const difficulty = difficulties[(seq - 1) % difficulties.length] ?? 'Intermediate';

  return {
    id,
    slug: `transit-module-${seq}`,
    sequenceOrder: seq,
    title: `Commuter Field Module ${seq}: ${category}`,
    summary: `Operational diagnostics and latency resilience handbook for ${category} unit ${seq}.`,
    category,
    difficulty,
    durationSec: 420 + seq * 30,
    tags: ['transit', category.toLowerCase().split(' ')[0] ?? 'field', seq % 2 === 0 ? 'tunnel-ops' : 'braking'],
    mediaAssets: {
      hdVideoUrl: `/api/media/${id}/hd.mp4`,
      sdVideoUrl: `/api/media/${id}/sd.mp4`,
      audioUrl: `/api/media/${id}/audio.mp3`,
      hdSizeBytes: 18_500_000,
      sdSizeBytes: 3_900_000,
      audioSizeBytes: 720_000,
      transcriptSizeBytes: 42_000,
    },
    transcript:
      `Full field transcript for module ${seq} covering ${category}, regenerative braking isolation, wayside cab signaling checks, and emergency tunnel failover procedures. `.repeat(6),
    metadata: {
      instructor: {
        name: 'Elena Vance',
        role: 'Lead Wayside Architect',
        department: 'Rolling Stock Diagnostics',
        bio: '14 years commissioning ETCS & CBTC commuter corridors across subterranean tunnels.',
      },
      chapters: [
        {
          id: `ch-${seq}-1`,
          title: 'Pre-Departure Telemetry Check',
          startSec: 0,
          endSec: 180,
          keyTakeaways: ['Verify cab radio SNR', 'Confirm outbox flush state'],
          diagramSpec: ' Wayside <-> Balise <-> Trainborne OBC ',
        },
      ],
      fieldChecklist: [
        'Inspect primary pantograph shunt sensor',
        'Verify regenerative brake bus voltage stability',
        'Confirm wayside antenna diversity lock',
      ],
      equipmentSpecs: [
        {
          code: `EQ-${seq}`,
          label: 'Line Inductor Impedance',
          nominalValue: '12.4 mH',
          tolerance: '+/- 3%',
          notes: 'Calibrated annually at depot bench.',
        },
      ],
      quizQuestions: [
        {
          id: `q-${seq}-1`,
          prompt: `What failsafe engages in ${category} when carrier SNR drops below threshold?`,
          options: ['Controlled service brake', 'Ignore wayside telemetry', 'Unregulated coast'],
          correctIndex: 0,
          explanation: 'Fail-safe ATP enforces a controlled curve before signal blackout.',
        },
      ],
      referenceDocuments: [
        {
          id: `doc-${seq}-1`,
          title: `IEEE Corridor Bulletin ${1400 + seq}`,
          url: `https://specs.webpulse.local/bulletins/${seq}`,
          revision: 'rev-4.2',
          abstract: 'Verbose engineering appendix preserved in full mode and stripped in lite DTO mode.',
        },
      ],
      telemetryBenchmarks: {
        nominalLatencyMs: 42,
        degradedThresholdMs: 450,
        blackoutDurationSec: 12,
      },
    },
    updatedAt: '2026-12-01T10:00:00.000Z',
    ...overrides,
  };
}

function createWorkerBridge(): WorkerLike {
  const worker: WorkerLike = {
    onmessage: null,
    onerror: null,
    postMessage(message) {
      queueMicrotask(() => {
        void executeSearchWorkerRequest(message).then((res) => {
          worker.onmessage?.({ data: res } as MessageEvent<typeof res>);
        });
      });
    },
    terminate() {
      // No-op in test bridge
    },
  };
  return worker;
}

async function gunzipRequestBody(body: BodyInit | null | undefined): Promise<string> {
  if (!body) {
    return '';
  }
  if (typeof body === 'string') {
    return body;
  }
  const rawBytes =
    body instanceof Uint8Array
      ? body
      : new Uint8Array(await new Response(body).arrayBuffer());
  const copy = new Uint8Array(rawBytes.byteLength);
  copy.set(rawBytes);
  const stream = new Response(copy).body?.pipeThrough(
    new DecompressionStream('gzip'),
  );
  return stream ? new Response(stream).text() : '';
}

describe('All 7 Proactive Client Adaptations & NetworkProvider Integration', () => {
  const openDbs: WebPulseDB[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (openDbs.length > 0) {
      const db = openDbs.pop();
      db?.close();
    }
  });

  it('enforces P0 before P1 ordering, UUID Idempotency-Keys, exponential backoff + jitter, and deduplication in PriorityOutboxQueue', async () => {
    const db = makeTestDb();
    openDbs.push(db);

    let nowMs = 1_000_000;
    const queue = new PriorityOutboxQueue({
      db,
      now: () => nowMs,
      baseDelayMs: 500,
      maxDelayMs: 8000,
      jitterRatio: 0.2,
      random: () => 0.5,
      maxRetries: 4,
    });

    const bgItem = await queue.enqueue({
      priority: 'P1_BACKGROUND',
      method: 'POST',
      url: '/api/telemetry/batch',
      body: { events: [] },
      entityType: 'telemetry',
      entityId: makeUuid(901),
    });

    nowMs += 10;
    const p0Item = await queue.enqueue({
      priority: 'P0_CRITICAL',
      method: 'PUT',
      url: `/api/notes/${makeUuid(902)}`,
      body: { title: 'Tunnel Note', body: 'Voltage dip observed' },
      entityType: 'note',
      entityId: makeUuid(902),
    });

    expect(p0Item.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/i);
    expect(p0Item.headers['Idempotency-Key']).toBe(p0Item.idempotencyKey);
    expect(bgItem.headers['Idempotency-Key']).toBe(bgItem.idempotencyKey);

    const attemptedOrder: Array<{ id: string; key: string; priority: string }> = [];
    let p0Attempts = 0;

    const firstFlush = await queue.flush(async (item) => {
      attemptedOrder.push({ id: item.id, key: item.idempotencyKey, priority: item.priority });
      if (item.id === p0Item.id && p0Attempts === 0) {
        p0Attempts += 1;
        return { ok: false, status: 503, retryable: true, error: 'Temporary outage' };
      }
      return { ok: true, status: 200, deduplicated: item.id === bgItem.id };
    });

    // P0 was attempted strictly before P1.
    expect(attemptedOrder.map((x) => x.priority)).toEqual(['P0_CRITICAL', 'P1_BACKGROUND']);
    expect(firstFlush.requeued).toBe(1);
    expect(firstFlush.succeeded).toBe(1);
    expect(firstFlush.deduplicated).toBe(1);

    const remainingPending = await queue.listPending();
    expect(remainingPending).toHaveLength(1);
    expect(remainingPending[0]?.idempotencyKey).toBe(p0Item.idempotencyKey);
    expect(remainingPending[0]?.retryCount).toBe(1);
    // Exponential backoff base 500 * 2^(1-1=0) + jitter => >= 500ms ahead
    expect(remainingPending[0]?.nextRetryAt).toBeGreaterThan(nowMs);

    // Before backoff expires, ready list is empty -> deferredByBackoff = 1.
    const deferredFlush = await queue.flush(async () => ({ ok: true, status: 200 }));
    expect(deferredFlush.deferredByBackoff).toBe(1);
    expect(deferredFlush.attempted).toBe(0);

    // Advance past backoff window: same Idempotency-Key retried & delivered cleanly.
    nowMs = (remainingPending[0]?.nextRetryAt ?? nowMs) + 1;
    let retriedKey = '';
    const secondFlush = await queue.flush(async (item) => {
      retriedKey = item.idempotencyKey;
      return { ok: true, status: 200, deduplicated: false };
    });

    expect(secondFlush.succeeded).toBe(1);
    expect(retriedKey).toBe(p0Item.idempotencyKey);
    const stats = await queue.getStats();
    expect(stats.total).toBe(0);
    expect(stats.flushedCount).toBe(2);
    expect(stats.deduplicatedCount).toBe(1);
  });

  it('aborts active predictive prefetches when RTT exceeds 950ms and verifies SW CacheFirst/NetworkFirst + Media Tier mapping', async () => {
    const db = makeTestDb();
    openDbs.push(db);

    const catalog = [
      makeTestModule(1),
      makeTestModule(2),
      makeTestModule(3),
      makeTestModule(4),
      makeTestModule(5),
      makeTestModule(6),
    ];
    await upsertCachedModulesBatch(catalog, { db });

    let currentRtt = 320;
    let currentState: NetworkState = 'PREDICTED_DEGRADATION';
    const seenSignals: AbortSignal[] = [];

    const hangingFetch: typeof fetch = (_input, init) =>
      new Promise<Response>((resolve, reject) => {
        if (init?.signal) {
          seenSignals.push(init.signal);
          if (init.signal.aborted) {
            reject(new DOMException('Aborted', 'AbortError'));
            return;
          }
          init.signal.addEventListener('abort', () => {
            reject(new DOMException('Aborted due to RTT spike', 'AbortError'));
          });
        }
        // Intentionally never resolves unless aborted
        void resolve;
      });

    const fetchClient = new AdaptiveFetchClient({
      getNetworkState: () => currentState,
      getStandardReactiveMode: () => false,
      baseFetch: hangingFetch,
    });

    const prefetcher = new PredictivePrefetcher({
      getNetworkState: () => currentState,
      getCurrentRttMs: () => currentRtt,
      getStandardReactiveMode: () => false,
      fetchClient,
      db,
      abortRttMs: 950,
    });

    const prefetchPromise = prefetcher.prefetchNextModules(1);
    // Yield microtasks until both concurrent prefetch requests are in flight.
    await new Promise((r) => setTimeout(r, 20));
    expect(seenSignals).toHaveLength(2);
    expect(seenSignals.every((s) => !s.aborted)).toBe(true);

    // Spike RTT > 950ms and notify prefetcher -> active AbortControllers cancel immediately!
    currentRtt = 980;
    prefetcher.onNetworkMetricsUpdate();

    const finalStatus = await prefetchPromise;
    expect(finalStatus.status).toBe('aborted');
    expect(seenSignals.every((s) => s.aborted)).toBe(true);
    expect(finalStatus.abortedReason).toContain('950');

    // Verify Media Tier mapping across Predictive, downlink cap (<2.5 Mbps), and Reactive modes
    expect(resolveMediaTier('HEALTHY', false, 15.0)).toBe('HD_1080P');
    expect(resolveMediaTier('HEALTHY', false, 1.3)).toBe('SD_360P');
    expect(resolveMediaTier('HEALTHY', false, 2.5)).toBe('HD_1080P');
    expect(resolveMediaTier('HEALTHY', true, 1.3)).toBe('HD_1080P');
    expect(resolveMediaTier('PREDICTED_DEGRADATION', false)).toBe('SD_360P');
    expect(resolveMediaTier('OFFLINE_FIRST', false)).toBe('AUDIO_TRANSCRIPT_ONLY');
    expect(resolveMediaTier('OFFLINE_FIRST', true)).toBe('HD_1080P');

    const firstModule = catalog[0];
    expect(firstModule).toBeDefined();
    if (firstModule) {
      const offlinePlan = resolveMediaPlan(firstModule, 'OFFLINE_FIRST', false);
      expect(offlinePlan.tier).toBe('AUDIO_TRANSCRIPT_ONLY');
      expect(offlinePlan.mediaUrl).toBe(firstModule.mediaAssets.audioUrl);
      expect(offlinePlan.showVideoPlayer).toBe(false);
      expect(offlinePlan.showTranscript).toBe(true);
    }

    // Verify SW controller + bridge switches NetworkFirst <-> CacheFirst
    const swController = createSwStrategyController('NetworkFirst');
    const acks: string[] = [];
    const bridge = new ServiceWorkerBridge({
      useMessageChannel: true,
      target: {
        postMessage(message, _transfer) {
          const fakePort: SwReplyPortLike = {
            postMessage(reply) {
              acks.push(JSON.stringify(reply));
            },
          };
          swController.handleMessageEvent({ data: message, ports: [fakePort] });
        },
      },
    });

    expect(selectSwCacheStrategy('HEALTHY', false)).toBe('NetworkFirst');
    expect(selectSwCacheStrategy('PREDICTED_DEGRADATION', false)).toBe('CacheFirst');
    expect(selectSwCacheStrategy('OFFLINE_FIRST', false)).toBe('CacheFirst');
    expect(selectSwCacheStrategy('OFFLINE_FIRST', true)).toBe('NetworkFirst');

    await bridge.syncNetworkState('PREDICTED_DEGRADATION', false);
    expect(swController.getStrategy()).toBe('CacheFirst');
    await bridge.syncNetworkState('HEALTHY', false);
    expect(swController.getStrategy()).toBe('NetworkFirst');
    expect(acks.length).toBeGreaterThanOrEqual(2);
  });

  it('orchestrates all 7 adaptations inside NetworkProvider across the 45s train tunnel curve with zero data loss and zero duplicates', async () => {
    const db = makeTestDb();
    openDbs.push(db);

    const modules = Array.from({ length: 12 }, (_, idx) => makeTestModule(idx + 1));
    await upsertCachedModulesBatch(modules, { db });

    let simNowMs = 1_700_000_000_000;
    const swController = createSwStrategyController('NetworkFirst');

    const serverRequests: Array<{
      url: string;
      method: string;
      networkMode: string | null;
      contentEncoding: string | null;
      idempotencyKey: string | null;
      wireBytes: number;
      decompressedBody: string;
    }> = [];
    const serverNotes = new Map<string, Record<string, unknown>>();
    const seenIdempotencyKeys = new Set<string>();
    const serverSearchCalls: SearchComputeRequest[] = [];
    const serverTelemetryBatches: unknown[] = [];

    const mockBackendFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers);
      const networkMode = headers.get('x-network-mode');
      const contentEncoding = headers.get('content-encoding');
      const idempotencyKey = headers.get('idempotency-key');

      const rawWire =
        typeof init?.body === 'string'
          ? new TextEncoder().encode(init.body).byteLength
          : init?.body instanceof Uint8Array
            ? init.body.byteLength
            : 0;

      const decompressedBody =
        contentEncoding === 'gzip'
          ? await gunzipRequestBody(init?.body)
          : typeof init?.body === 'string'
            ? init.body
            : '';

      serverRequests.push({
        url,
        method,
        networkMode,
        contentEncoding,
        idempotencyKey,
        wireBytes: rawWire,
        decompressedBody,
      });

      if (url === '/api/health') {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }

      if (url.startsWith('/api/modules/')) {
        const modId = decodeURIComponent(url.replace('/api/modules/', ''));
        const found = modules.find((m) => m.id === modId);
        if (!found) {
          return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
        }
        return new Response(JSON.stringify(found), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url === '/api/compute/search' && method === 'POST') {
        const req = JSON.parse(decompressedBody) as SearchComputeRequest;
        serverSearchCalls.push(req);
        const searchRes = await searchCachedModuleRecords(
          await db.modules.toArray(),
          req,
        );
        return new Response(
          JSON.stringify({ ...searchRes, location: 'SERVER' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.startsWith('/api/notes/batch') && method === 'POST') {
        const batch = JSON.parse(decompressedBody) as BatchSyncNotesRequest;
        const appliedIds: string[] = [];
        const deduplicatedIds: string[] = [];

        for (const op of batch.operations) {
          if (seenIdempotencyKeys.has(op.idempotencyKey)) {
            deduplicatedIds.push(op.idempotencyKey);
            continue;
          }
          seenIdempotencyKeys.add(op.idempotencyKey);
          if (op.op === 'upsert' && op.note) {
            serverNotes.set(op.noteId, op.note as unknown as Record<string, unknown>);
          } else if (op.op === 'delete') {
            serverNotes.delete(op.noteId);
          }
          appliedIds.push(op.idempotencyKey);
        }

        return new Response(
          JSON.stringify({
            appliedIds,
            deduplicatedIds,
            serverTimestamp: new Date(simNowMs).toISOString(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.startsWith('/api/notes/') && method === 'PUT') {
        const noteId = decodeURIComponent(url.replace('/api/notes/', ''));
        if (idempotencyKey && seenIdempotencyKeys.has(idempotencyKey)) {
          return new Response(
            JSON.stringify({ ok: true, deduplicated: true }),
            {
              status: 200,
              headers: {
                'Content-Type': 'application/json',
                'X-Idempotency-Status': 'deduplicated',
              },
            },
          );
        }
        if (idempotencyKey) {
          seenIdempotencyKeys.add(idempotencyKey);
        }
        serverNotes.set(noteId, JSON.parse(decompressedBody) as Record<string, unknown>);
        return new Response(
          JSON.stringify({ ok: true, deduplicated: false }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url === '/api/telemetry/batch' && method === 'POST') {
        serverTelemetryBatches.push(JSON.parse(decompressedBody));
        return new Response(JSON.stringify({ accepted: true }), { status: 202 });
      }

      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const simulator = new ChaosSimulator({
      initialProfile: 'TRAIN_TUNNEL_45S',
      now: () => simNowMs,
      baseFetch: mockBackendFetch,
      offlineFailureDelayMs: 5,
    });

    // Inject deterministic immediate scheduler for delay inside simulator by bypassing wait:
    // Use real short probe delays: simulator.fetch reads condition latency. Wait — in deterministic
    // tests, let's drive simNowMs across the 45s curve cleanly!
    const runtime = createWebPulseRuntime({
      db,
      simulator,
      baseFetch: mockBackendFetch,
      initialProfile: 'TRAIN_TUNNEL_45S',
      initialStandardReactiveMode: false,
      activeSequenceOrder: 1,
      activeModuleId: modules[0]?.id ?? null,
      workerFactory: createWorkerBridge,
      swTarget: {
        postMessage(message) {
          swController.handleMessageEvent({ data: message });
        },
      },
      healthyTimeoutMs: 500,
      degradedTimeoutMs: 400,
    });

    function Inspector() {
      const ctx = useNetwork();
      return (
        <div>
          <span data-testid="state">{ctx.prediction.state}</span>
          <span data-testid="media">{ctx.mediaTier}</span>
          <span data-testid="sw">{ctx.swStrategy}</span>
          <span data-testid="interval">{String(ctx.syncStatus.intervalMs)}</span>
          <span data-testid="compute">{ctx.computeState.activeLocation}</span>
          <span data-testid="countdown">{ctx.countdownMessage ?? ''}</span>
        </div>
      );
    }

    // Also verify React Provider renders + reflects state cleanly
    const rendered = render(
      <NetworkProvider
        db={db}
        baseFetch={mockBackendFetch}
        simulator={simulator}
        autoStart={false}
        registerServiceWorker={false}
        workerFactory={createWorkerBridge}
        swTarget={{
          postMessage(message) {
            swController.handleMessageEvent({ data: message });
          },
        }}
      >
        <Inspector />
      </NetworkProvider>,
    );

    expect(screen.getByTestId('state').textContent).toBe('HEALTHY');
    expect(screen.getByTestId('media').textContent).toBe('HD_1080P');
    expect(screen.getByTestId('sw').textContent).toBe('NetworkFirst');
    rendered.unmount();

    // Now drive runtime deterministically across t = 0..45s!
    // T = 0..9s (HEALTHY 5G ~45ms RTT)
    for (let t = 0; t <= 9; t += 1.5) {
      simNowMs = 1_700_000_000_000 + t * 1000;
      await runtime.probeNow();
    }
    expect(runtime.getStateSnapshot().prediction.state).toBe('HEALTHY');
    expect(runtime.getStateSnapshot().syncStatus.intervalMs).toBe(3000);
    expect(runtime.getStateSnapshot().mediaTier).toBe('HD_1080P');
    expect(swController.getStrategy()).toBe('NetworkFirst');

    // Healthy search routes to SERVER
    const healthySearch = await runtime.searchModules({ query: 'Braking' });
    expect(SearchComputeResponse.safeParse(healthySearch).success).toBe(true);
    expect(healthySearch.location).toBe('SERVER');
    expect(serverSearchCalls).toHaveLength(1);

    // T = 10.5..15.0s: Approaching tunnel -> transitions to PREDICTED_DEGRADATION
    for (const t of [10.5, 12.0, 13.5, 15.0]) {
      simNowMs = 1_700_000_000_000 + t * 1000;
      await runtime.probeNow();
      if (runtime.getStateSnapshot().prediction.state === 'PREDICTED_DEGRADATION') {
        break;
      }
    }

    // Allow microtasks from transition-triggered prefetch (modules 2 & 3) to complete
    await waitFor(() => {
      expect(runtime.getStateSnapshot().prefetchStatus.status).toBe('completed');
    });

    const degradedSnap = runtime.getStateSnapshot();
    expect(degradedSnap.prediction.state).toBe('PREDICTED_DEGRADATION');
    expect(degradedSnap.countdownMessage).toMatch(/Connectivity degradation likely within \d+s/);
    expect(degradedSnap.mediaTier).toBe('SD_360P');
    expect(degradedSnap.syncStatus.intervalMs).toBe(15000);
    expect(degradedSnap.syncStatus.scheduleMode).toBe('BATCHED_15S');
    expect(swController.getStrategy()).toBe('CacheFirst');
    expect([...degradedSnap.prefetchStatus.prefetchedModuleIds].sort()).toEqual([
      makeUuid(2),
      makeUuid(3),
      makeUuid(4),
      makeUuid(5),
      makeUuid(6),
    ]);
    expect(degradedSnap.prefetchStatus.prefetchedBytes).toBeGreaterThan(0);

    // Check P1_BACKGROUND telemetry queues to Dexie outbox WITHOUT hitting server
    const reqsBeforeTelemetry = serverRequests.length;
    const telOutcome = await runtime.recordTelemetry('ui_scroll_depth', { depthPct: 75 });
    expect(telOutcome.queued).toBe(true);
    expect(serverRequests.length).toBe(reqsBeforeTelemetry);

    // Check P0_CRITICAL note during PREDICTED_DEGRADATION sends gzip + X-Network-Mode: lite + Idempotency-Key
    const degradedNoteId = makeUuid(701);
    const degradedNoteOutcome = await runtime.saveNoteOptimistic({
      id: degradedNoteId,
      moduleId: modules[0]?.id ?? null,
      title: 'Approach Degradation Reading',
      body: 'Observing rising RTT slope prior to portal entry; saving compressed payload. '.repeat(4),
      tags: ['tunnel', 'field'],
    });
    expect(degradedNoteOutcome.ok).toBe(true);
    const lastServerNoteReq = serverRequests[serverRequests.length - 1];
    expect(lastServerNoteReq?.networkMode).toBe('lite');
    expect(lastServerNoteReq?.contentEncoding).toBe('gzip');
    expect(lastServerNoteReq?.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/i);
    expect(degradedNoteOutcome.compressed).toBe(true);
    expect(degradedNoteOutcome.bytesSaved).toBeGreaterThan(0);

    // Check search during PREDICTED_DEGRADATION shifts seamlessly to CLIENT_WORKER
    const workerSearchDegraded = await runtime.searchModules({ query: 'Braking' });
    expect(workerSearchDegraded.location).toBe('CLIENT_WORKER');
    expect(workerSearchDegraded.analytics.byCategory.length).toBeGreaterThan(0);
    expect(serverSearchCalls).toHaveLength(1); // still 1 — server untouched!

    // T = 26s, 27.5s: Inside Tunnel blackout -> transitions to OFFLINE_FIRST
    simNowMs = 1_700_000_000_000 + 26_000;
    await runtime.probeNow();
    simNowMs = 1_700_000_000_000 + 27_500;
    await runtime.probeNow();

    const offlineSnap = runtime.getStateSnapshot();
    expect(offlineSnap.prediction.state).toBe('OFFLINE_FIRST');
    expect(offlineSnap.mediaTier).toBe('AUDIO_TRANSCRIPT_ONLY');
    expect(offlineSnap.syncStatus.paused).toBe(true);
    expect(offlineSnap.syncStatus.intervalMs).toBeNull();
    expect(swController.getStrategy()).toBe('CacheFirst');

    // Verify workspace snapshot saved asynchronously on OFFLINE_FIRST transition
    await waitFor(async () => {
      const savedSnapshot = await db.workspaceSnapshots.get('current');
      expect(savedSnapshot?.networkState).toBe('OFFLINE_FIRST');
      expect(savedSnapshot?.mediaTier).toBe('AUDIO_TRANSCRIPT_ONLY');
    });

    // Write 2 notes while completely offline -> zero throw, zero data loss, stored locally + outbox
    const offlineNote1Id = makeUuid(801);
    const offlineNote2Id = makeUuid(802);
    const off1 = await runtime.saveNoteOptimistic({
      id: offlineNote1Id,
      moduleId: modules[1]?.id ?? null,
      title: 'Mid-Tunnel Observation A',
      body: 'Zero carrier signal inside Bore 2.',
      tags: ['blackout'],
    });
    const off2 = await runtime.saveNoteOptimistic({
      id: offlineNote2Id,
      moduleId: modules[2]?.id ?? null,
      title: 'Mid-Tunnel Observation B',
      body: 'Audio + transcript playback continued seamlessly.',
      tags: ['blackout'],
    });
    expect(off1.queued).toBe(true);
    expect(off2.queued).toBe(true);

    // Offline search runs locally in CLIENT_WORKER cleanly
    const offlineSearch = await runtime.searchModules({ query: 'Telemetry' });
    expect(offlineSearch.location).toBe('CLIENT_WORKER');
    expect(offlineSearch.totalCount).toBeGreaterThan(0);

    // Enqueue a duplicate delivery check key that server already saw during Phase B
    await runtime.outbox.enqueue({
      priority: 'P0_CRITICAL',
      method: 'PUT',
      url: `/api/notes/${degradedNoteId}`,
      idempotencyKey: lastServerNoteReq?.idempotencyKey ?? makeUuid(799),
      entityType: 'note',
      entityId: degradedNoteId,
      body: {
        id: degradedNoteId,
        moduleId: modules[0]?.id ?? null,
        title: 'Approach Degradation Reading',
        body: 'Duplicate replay test',
        tags: ['tunnel', 'field'],
        version: 1,
        clientUpdatedAt: '2026-12-03T12:00:00.000Z',
      },
    });

    // T = 38s..45s: Exit Tunnel -> Recovery triggers Recovery Flush automatically!
    for (const t of [38.0, 39.5, 41.0, 42.5, 44.0]) {
      simNowMs = 1_700_000_000_000 + t * 1000;
      await runtime.probeNow();
    }

    await waitFor(() => {
      const s = runtime.getStateSnapshot();
      expect(s.prediction.state).toBe('HEALTHY');
      expect(s.syncStatus.recoveryFlushesCompleted).toBeGreaterThanOrEqual(1);
      expect(s.outboxStats.total).toBe(0);
    });

    // Ensure both offline notes landed on server AND replay key was deduplicated cleanly!
    expect(serverNotes.has(offlineNote1Id)).toBe(true);
    expect(serverNotes.has(offlineNote2Id)).toBe(true);
    expect(serverTelemetryBatches.length).toBeGreaterThanOrEqual(1);
    const finalMetrics = runtime.getStateSnapshot().benchmarkMetrics;
    expect(BenchmarkMetricsSchema.safeParse(finalMetrics).success).toBe(true);
    expect(finalMetrics.dataLostCount).toBe(0);
    expect(finalMetrics.deduplicatedWritesCount).toBeGreaterThanOrEqual(1);

    const offLocal1 = await db.notes.get(offlineNote1Id);
    const offLocal2 = await db.notes.get(offlineNote2Id);
    expect(offLocal1?.syncStatus).toBe('synced');
    expect(offLocal2?.syncStatus).toBe('synced');

    runtime.dispose();
  });

  it('proves A/B superiority: standardReactiveMode loses offline writes, keeps HD media & NetworkFirst, and fails server-only search', async () => {
    const dbPredictive = makeTestDb();
    const dbReactive = makeTestDb();
    openDbs.push(dbPredictive, dbReactive);

    const mod = makeTestModule(1);
    await upsertCachedModulesBatch([mod], { db: dbPredictive });
    await upsertCachedModulesBatch([mod], { db: dbReactive });

    let simNowMs = 1_700_000_000_000;

    const okBackend: typeof fetch = async () =>
      new Response(JSON.stringify({ ok: true }), { status: 200 });

    const simPred = new ChaosSimulator({
      initialProfile: 'TRAIN_TUNNEL_45S',
      now: () => simNowMs,
      baseFetch: okBackend,
      offlineFailureDelayMs: 5,
    });
    const simReact = new ChaosSimulator({
      initialProfile: 'TRAIN_TUNNEL_45S',
      now: () => simNowMs,
      baseFetch: okBackend,
      offlineFailureDelayMs: 5,
    });

    const predRuntime = createWebPulseRuntime({
      db: dbPredictive,
      simulator: simPred,
      baseFetch: okBackend,
      now: () => simNowMs,
      initialProfile: 'TRAIN_TUNNEL_45S',
      initialStandardReactiveMode: false,
      workerFactory: createWorkerBridge,
    });

    const reactRuntime = createWebPulseRuntime({
      db: dbReactive,
      simulator: simReact,
      baseFetch: okBackend,
      now: () => simNowMs,
      initialProfile: 'TRAIN_TUNNEL_45S',
      initialStandardReactiveMode: true,
      workerFactory: createWorkerBridge,
    });

    // Advance simulator clock into the tunnel blackout window (25-37s) and trigger 2 failed probes
    simNowMs += 27_000;
    await predRuntime.probeNow();
    simNowMs += 1_500;
    await predRuntime.probeNow();

    simNowMs -= 1_500;
    await reactRuntime.probeNow();
    simNowMs += 1_500;
    await reactRuntime.probeNow();

    expect(predRuntime.getStateSnapshot().prediction.state).toBe('OFFLINE_FIRST');
    expect(reactRuntime.getStateSnapshot().prediction.state).toBe('OFFLINE_FIRST');

    // Attempt identical note writes inside tunnel blackout
    const predWrite = await predRuntime.saveNoteOptimistic({
      title: 'Predictive Write',
      body: 'Saved via outbox during blackout',
      tags: ['benchmark'],
    });
    const reactWrite = await reactRuntime.saveNoteOptimistic({
      title: 'Reactive Write',
      body: 'Lost on naive fetch during blackout',
      tags: ['benchmark'],
    });

    expect(predWrite.ok).toBe(true);
    expect(predWrite.queued).toBe(true);
    expect(reactWrite.ok).toBe(false);
    expect(reactWrite.queued).toBe(false);

    // Attempt search inside tunnel blackout
    const predSearch = await predRuntime.searchModules({ query: 'Braking' });
    expect(predSearch.location).toBe('CLIENT_WORKER');
    expect(predSearch.totalCount).toBe(1);

    await expect(reactRuntime.searchModules({ query: 'Braking' })).rejects.toThrow();

    // Compare live mode characteristics & BenchmarkMetrics
    const predSnap = predRuntime.getStateSnapshot();
    const reactSnap = reactRuntime.getStateSnapshot();

    expect(predSnap.mediaTier).toBe('AUDIO_TRANSCRIPT_ONLY');
    expect(reactSnap.mediaTier).toBe('HD_1080P');
    expect(predSnap.swStrategy).toBe('CacheFirst');
    expect(reactSnap.swStrategy).toBe('NetworkFirst');
    expect(predSnap.syncStatus.intervalMs).toBeNull();
    expect(reactSnap.syncStatus.intervalMs).toBe(3000);

    expect(predSnap.benchmarkMetrics.mode).toBe('PREDICTIVE');
    expect(predSnap.benchmarkMetrics.dataLostCount).toBe(0);
    expect(predSnap.benchmarkMetrics.failedRequestsCount).toBe(0);

    expect(reactSnap.benchmarkMetrics.mode).toBe('REACTIVE');
    expect(reactSnap.benchmarkMetrics.dataLostCount).toBeGreaterThanOrEqual(1);
    expect(reactSnap.benchmarkMetrics.failedRequestsCount).toBeGreaterThanOrEqual(1);

    predRuntime.dispose();
    reactRuntime.dispose();
  });

  it('proactively flips computeState.activeLocation before search and flushes 3 offline notes via batch without duplicates while updating flushedCount', async () => {
    const db = makeTestDb();
    openDbs.push(db);

    let simNowMs = 1_700_000_000_000;
    const savedNotesOnServer = new Map<string, Record<string, unknown>>();
    const seenBatchKeys = new Set<string>();
    const requestUrls: string[] = [];

    const backendFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestUrls.push(url);
      if (url === '/api/health') {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === '/api/notes/batch') {
        const bodyText = typeof init?.body === 'string' ? init.body : '{}';
        const batch = JSON.parse(bodyText) as BatchSyncNotesRequest;
        const appliedIds: string[] = [];
        const deduplicatedIds: string[] = [];
        for (const op of batch.operations) {
          if (seenBatchKeys.has(op.idempotencyKey)) {
            deduplicatedIds.push(op.noteId);
            continue;
          }
          seenBatchKeys.add(op.idempotencyKey);
          if (op.op === 'upsert' && op.note) {
            savedNotesOnServer.set(op.noteId, op.note as unknown as Record<string, unknown>);
          }
          appliedIds.push(op.noteId);
        }
        return new Response(
          JSON.stringify({
            appliedIds,
            deduplicatedIds,
            serverTimestamp: new Date(simNowMs).toISOString(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const simulator = new ChaosSimulator({
      initialProfile: 'TUNNEL_OFFLINE',
      now: () => simNowMs,
      baseFetch: backendFetch,
      offlineFailureDelayMs: 5,
    });

    const runtime = createWebPulseRuntime({
      db,
      simulator,
      baseFetch: backendFetch,
      now: () => simNowMs,
      initialProfile: 'TUNNEL_OFFLINE',
      workerFactory: createWorkerBridge,
    });
    runtime.syncManager.start(false);

    // 1. Before any search runs, transitioning to OFFLINE_FIRST flips activeLocation immediately
    expect(runtime.getStateSnapshot().computeState.activeLocation).toBe('SERVER');
    await runtime.probeNow();
    simNowMs += 1_500;
    await runtime.probeNow();

    expect(runtime.getStateSnapshot().prediction.state).toBe('OFFLINE_FIRST');
    expect(runtime.getStateSnapshot().computeState.activeLocation).toBe('CLIENT_WORKER');

    // 2. Create 3 distinct notes offline -> queued locally in IndexedDB outbox
    const titles = ['Tunnel Note Alpha', 'Tunnel Note Beta', 'Tunnel Note Gamma'];
    const ids = [makeUuid(911), makeUuid(912), makeUuid(913)];
    for (let i = 0; i < 3; i++) {
      const outcome = await runtime.saveNoteOptimistic({
        id: ids[i],
        title: titles[i] ?? 'Note',
        body: `Captured offline #${i + 1}`,
        tags: ['tunnel'],
      });
      expect(outcome.queued).toBe(true);
    }

    await waitFor(() => {
      const stats = runtime.getStateSnapshot().outboxStats;
      expect(stats.pendingP0).toBe(3);
    });

    // 3. Switch back to REAL -> recovery flush sends batch, flips activeLocation -> SERVER, and increments flushedCount
    runtime.setChaosProfile('REAL');

    await waitFor(() => {
      const snap = runtime.getStateSnapshot();
      expect(snap.prediction.state).toBe('HEALTHY');
      expect(snap.computeState.activeLocation).toBe('SERVER');
      expect(snap.outboxStats.pendingP0).toBe(0);
      expect(snap.outboxStats.flushedCount).toBe(3);
      expect(snap.syncStatus.recoveryFlushesCompleted).toBeGreaterThanOrEqual(1);
    });

    expect(requestUrls).toContain('/api/notes/batch');
    expect(savedNotesOnServer.size).toBe(3);
    for (const id of ids) {
      const localNote = await db.notes.get(id);
      expect(localNote?.syncStatus).toBe('synced');
    }

    runtime.dispose();
  });

  it('tracks flushedCount === 3 on natural EXITING_TUNNEL recovery (OFFLINE_FIRST -> PREDICTED_DEGRADATION -> HEALTHY) with gzip batching', async () => {
    const db = makeTestDb();
    openDbs.push(db);

    let simNowMs = 1_700_000_000_000;
    const savedNotesOnServer = new Map<string, Record<string, unknown>>();
    const seenBatchKeys = new Set<string>();
    const requestUrls: string[] = [];

    const backendFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      requestUrls.push(url);
      if (url === '/api/health') {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === '/api/notes/batch') {
        const headers = new Headers(init?.headers);
        const encoding = headers.get('content-encoding') ?? '';
        const decoded =
          encoding === 'gzip'
            ? await gunzipRequestBody(init?.body)
            : typeof init?.body === 'string'
              ? init.body
              : '';
        const batch = JSON.parse(decoded) as BatchSyncNotesRequest;
        const appliedIds: string[] = [];
        const deduplicatedIds: string[] = [];
        for (const op of batch.operations) {
          if (seenBatchKeys.has(op.idempotencyKey)) {
            deduplicatedIds.push(op.noteId);
            continue;
          }
          seenBatchKeys.add(op.idempotencyKey);
          if (op.op === 'upsert' && op.note) {
            savedNotesOnServer.set(op.noteId, op.note as unknown as Record<string, unknown>);
          }
          appliedIds.push(op.noteId);
        }
        // Simulate 30ms Neon roundtrip
        await new Promise((r) => setTimeout(r, 30));
        return new Response(
          JSON.stringify({
            appliedIds,
            deduplicatedIds,
            serverTimestamp: new Date(simNowMs).toISOString(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const simulator = new ChaosSimulator({
      initialProfile: 'TRAIN_TUNNEL_45S',
      now: () => simNowMs,
      baseFetch: backendFetch,
      offlineFailureDelayMs: 5,
    });

    const runtime = createWebPulseRuntime({
      db,
      simulator,
      baseFetch: backendFetch,
      now: () => simNowMs,
      initialProfile: 'TRAIN_TUNNEL_45S',
      workerFactory: createWorkerBridge,
    });
    runtime.syncManager.start(false);

    // Reach INSIDE_TUNNEL blackout (27s, 28.5s)
    simNowMs = 1_700_000_000_000 + 27_000;
    await runtime.probeNow();
    simNowMs = 1_700_000_000_000 + 28_500;
    await runtime.probeNow();
    expect(runtime.getStateSnapshot().prediction.state).toBe('OFFLINE_FIRST');

    // Save 3 notes while OFFLINE_FIRST
    for (const seq of [921, 922, 923]) {
      const res = await runtime.saveNoteOptimistic({
        id: makeUuid(seq),
        title: `Tunnel Note ${seq}`,
        body: 'Blackout test',
        tags: ['tunnel'],
      });
      expect(res.queued).toBe(true);
    }
    expect(runtime.getStateSnapshot().outboxStats.pendingP0).toBe(3);

    // Recover naturally through EXITING_TUNNEL: 2 probes -> PREDICTED_DEGRADATION, 1 more -> HEALTHY
    simNowMs = 1_700_000_000_000 + 37_500;
    await runtime.probeNow();
    simNowMs = 1_700_000_000_000 + 39_000;
    await runtime.probeNow();
    expect(runtime.getStateSnapshot().prediction.state).toBe('PREDICTED_DEGRADATION');

    simNowMs = 1_700_000_000_000 + 40_500;
    await runtime.probeNow();
    expect(runtime.getStateSnapshot().prediction.state).toBe('HEALTHY');

    await waitFor(() => {
      const snap = runtime.getStateSnapshot();
      expect(snap.outboxStats.pendingP0).toBe(0);
      expect(snap.outboxStats.flushedCount).toBe(3);
      expect(snap.syncStatus.recoveryFlushesCompleted).toBe(1);
    });

    expect(savedNotesOnServer.size).toBe(3);
    expect(requestUrls).toContain('/api/notes/batch');

    runtime.dispose();
  });

  it('prevents a healthy background tab from stealing a live tunnel tab outbox and adopts orphans once that tab stops', async () => {
    const sharedDb = makeTestDb();
    openDbs.push(sharedDb);

    const serverBatchCalls: string[] = [];
    const savedOnServer = new Set<string>();

    const backendFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/health') {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === '/api/notes/batch') {
        serverBatchCalls.push(url);
        const bodyText =
          typeof init?.body === 'string'
            ? init.body
            : await gunzipRequestBody(init?.body);
        const parsed = JSON.parse(bodyText) as BatchSyncNotesRequest;
        const appliedIds = parsed.operations.map((op) => {
          savedOnServer.add(op.noteId);
          return op.noteId;
        });
        return new Response(
          JSON.stringify({
            appliedIds,
            deduplicatedIds: [],
            serverTimestamp: new Date().toISOString(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.startsWith('/api/notes/')) {
        const noteId = url.slice('/api/notes/'.length);
        savedOnServer.add(noteId);
        return new Response(
          JSON.stringify({
            note: {
              id: noteId,
              moduleId: null,
              title: 'Saved',
              body: 'Body',
              tags: [],
              version: 1,
              clientUpdatedAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
            deduplicated: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const backgroundSim = new ChaosSimulator({
      initialProfile: '5G',
      baseFetch: backendFetch,
    });
    const backgroundTab = createWebPulseRuntime({
      db: sharedDb,
      simulator: backgroundSim,
      baseFetch: backendFetch,
      healthySyncIntervalMs: 40,
      probeIntervalMs: 10_000,
    });
    backgroundTab.start();

    const tunnelSim = new ChaosSimulator({
      initialProfile: 'TUNNEL_OFFLINE',
      baseFetch: backendFetch,
      offlineFailureDelayMs: 5,
    });
    const tunnelTab = createWebPulseRuntime({
      db: sharedDb,
      simulator: tunnelSim,
      baseFetch: backendFetch,
      healthySyncIntervalMs: 60_000,
      probeIntervalMs: 10_000,
    });
    tunnelTab.start();

    // Queue 2 notes in the live offline tunnel tab.
    for (const label of ['Tunnel-A', 'Tunnel-B']) {
      await tunnelTab.saveNoteOptimistic({
        title: label,
        body: `Body ${label}`,
        tags: ['multi-tab'],
      });
    }

    // Background healthy tab explicitly syncs; it MUST NOT steal live tunnelTab items.
    await backgroundTab.triggerSyncNow();
    await new Promise((r) => setTimeout(r, 80));

    expect(tunnelTab.getStateSnapshot().outboxStats.pendingP0).toBe(2);
    expect(backgroundTab.getStateSnapshot().outboxStats.flushedCount).toBe(0);
    expect(savedOnServer.size).toBe(0);

    // Now tunnelTab closes/disposes while another offline item remains orphaned in IndexedDB.
    tunnelTab.dispose();
    await Promise.resolve();

    await waitFor(() => {
      const snap = backgroundTab.getStateSnapshot();
      expect(snap.outboxStats.pendingP0).toBe(0);
      expect(snap.outboxStats.flushedCount).toBe(2);
    });
    expect(savedOnServer.size).toBe(2);
    expect(serverBatchCalls).toContain('/api/notes/batch');

    backgroundTab.dispose();
  });

  it('scales prefetch from active+index (2 -> 7) and tracks lastExecutionLocation consistently', async () => {
    const db = makeTestDb();
    openDbs.push(db);

    const fullCatalog = Array.from({ length: 12 }, (_, idx) => makeTestModule(idx + 1));
    await upsertSearchIndexBatch(
      fullCatalog.map((m) => ({
        id: m.id,
        slug: m.slug,
        sequenceOrder: m.sequenceOrder,
        title: m.title,
        summary: m.summary,
        category: m.category,
        difficulty: m.difficulty,
        durationSec: m.durationSec,
        tags: m.tags,
        audioUrl: m.mediaAssets.audioUrl,
        updatedAt: m.updatedAt,
      })),
      db,
    );
    // Start with ONLY the active modules #1 and #2 cached (2/12, simulating initial active state)
    await upsertCachedModulesBatch([fullCatalog[0]!, fullCatalog[1]!], { db });
    expect(await db.modules.count()).toBe(2);

    let simNowMs = 1_700_000_000_000;
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/health') {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith('/transcript')) {
        const modId = url.replace('/api/modules/', '').replace('/transcript', '');
        const found = fullCatalog.find((m) => m.id === modId);
        return new Response(
          JSON.stringify({
            id: modId,
            title: found?.title ?? '',
            transcript: found?.transcript ?? '',
            durationSec: found?.durationSec ?? 400,
            updatedAt: found?.updatedAt ?? new Date().toISOString(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.startsWith('/api/modules/')) {
        const modId = url.replace('/api/modules/', '');
        const found = fullCatalog.find((m) => m.id === modId);
        return new Response(JSON.stringify(found), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const sim = new ChaosSimulator({
      initialProfile: 'TRAIN_TUNNEL_45S',
      now: () => simNowMs,
      baseFetch: mockFetch,
    });
    const runtime = createWebPulseRuntime({
      db,
      simulator: sim,
      baseFetch: mockFetch,
      now: () => simNowMs,
      initialProfile: 'TRAIN_TUNNEL_45S',
      activeSequenceOrder: 1,
      activeModuleId: fullCatalog[0]!.id,
      workerFactory: createWorkerBridge,
    });

    // Trigger PREDICTED_DEGRADATION ramp -> next 5 un-cached modules (#3..#7) prefetch, climbing 2 -> 7!
    for (const sec of [0, 4.5, 9.0, 12.0, 14.0, 16.0]) {
      simNowMs = 1_700_000_000_000 + sec * 1000;
      await runtime.probeNow();
      if (runtime.getStateSnapshot().prediction.state === 'PREDICTED_DEGRADATION') {
        break;
      }
    }

    await waitFor(async () => {
      const snap = runtime.getStateSnapshot();
      expect(snap.prefetchStatus.status).toBe('completed');
      expect(await db.modules.count()).toBe(7);
      expect(snap.prefetchStatus.prefetchedModuleIds).toHaveLength(5);
      expect(snap.prefetchStatus.prefetchedBytes).toBeGreaterThan(0);
    });

    // Offline/degraded search still searches all 12 indexed modules via searchIndex + updates lastExecutionLocation
    const res = await runtime.searchModules({ query: 'Module' });
    expect(res.totalCount).toBe(12);
    expect(runtime.getStateSnapshot().computeState.lastExecutionLocation).toBe('CLIENT_WORKER');

    runtime.dispose();
  });
});
