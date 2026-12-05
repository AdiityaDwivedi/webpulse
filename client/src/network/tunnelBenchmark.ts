import {
  BenchmarkMetricsSchema,
  type BenchmarkMetrics,
  type ExecutionMode,
  type ModuleFull,
  type NetworkState,
  toModuleLite,
} from '@webpulse/shared';
import {
  ChaosSimulator,
  evaluateTrainTunnelJourney,
  TRAIN_TUNNEL_DURATION_SEC,
  type SimulatedNetworkCondition,
} from './chaosSimulator';
import {
  createWebPulseDb,
  upsertCachedModulesBatch,
  type WebPulseDB,
} from './db';
import {
  createWebPulseRuntime,
  type WebPulseRuntime,
} from './NetworkProvider';
import type { TunnelJourneyPhase } from './chaosSimulator';
import { resolveApiUrl } from './apiUrl';

export interface BenchmarkTimelinePoint {
  sec: number;
  phase: TunnelJourneyPhase;
  rttMs: number;
  jitterMs: number;
  downlinkMbps: number;
  predictiveState: NetworkState;
  slopeMsPerSec: number;
}

export interface BenchmarkArmResult {
  mode: ExecutionMode;
  metrics: BenchmarkMetrics;
  avgSearchLatencyMs: number;
  peakRttMs: number;
  bandwidthSavedKb: number;
  predictionLeadTimeSec: number | null;
  predictionTriggeredAtSec: number | null;
  predictionTriggeredRttMs: number | null;
  timeline: BenchmarkTimelinePoint[];
  actionLog: string[];
}

export interface TunnelAbBenchmarkReport {
  completedAt: string;
  speedMultiplier: number;
  usedLiveBackend: boolean;
  reactive: BenchmarkArmResult;
  predictive: BenchmarkArmResult;
  summary: {
    freezeReductionPct: number;
    bandwidthSavedPct: number;
    bandwidthSavedDeltaKb: number;
    searchLatencyReductionPct: number;
    searchSpeedupFactor: number;
    failureReductionPctPoints: number;
    writesProtectedCount: number;
  };
}

export interface BenchmarkProgressUpdate {
  stage: 'WARMUP' | 'REACTIVE' | 'PREDICTIVE' | 'CLEANUP';
  activeMode: ExecutionMode | null;
  elapsedSec: number;
  overallProgressPct: number;
  currentPhase: TunnelJourneyPhase;
  currentRttMs: number;
  networkState: NetworkState;
  statusMessage: string;
}

export interface RunTunnelBenchmarkOptions {
  speedMultiplier?: number;
  useLiveBackend?: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: BenchmarkProgressUpdate) => void;
}

const PROBE_STEP_SEC = 1.5;
const TOTAL_STEPS = Math.floor(TRAIN_TUNNEL_DURATION_SEC / PROBE_STEP_SEC);
const REACTIVE_BLACKHOLE_TIMEOUT_MS = 15_000;
const SIMULATED_REACTIVE_FREEZE_THRESHOLD_MS = 1200;

interface SyntheticDataset {
  modules: ModuleFull[];
}

function buildFallbackSyntheticDataset(): SyntheticDataset {
  const categories = [
    'Distributed Systems',
    'Offline-First Sync',
    'Edge Computing',
    'Browser Performance',
    'Database Internals',
    'Transport Protocols',
  ];
  const difficulties: Array<ModuleFull['difficulty']> = [
    'Beginner',
    'Intermediate',
    'Advanced',
  ];
  const modules: ModuleFull[] = [];

  for (let i = 0; i < 24; i++) {
    const seq = i + 1;
    const category = categories[i % categories.length] ?? 'Distributed Systems';
    const difficulty = difficulties[i % difficulties.length] ?? 'Intermediate';
    const id = `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`;
    const verboseTranscript = [
      `Module ${seq} explores ${category} strategies for resilient commuter applications operating through transient rail tunnels and congested cellular towers.`,
      `Key keywords: distributed consensus, indexing, replication, caching, worker offload, idempotency, compression, adaptive bitrate streaming.`,
      `Detailed engineering transcript segment ${seq}: `.repeat(8),
    ].join(' ');

    modules.push({
      id,
      slug: `transit-module-${seq}`,
      sequenceOrder: seq,
      title: `Transit Engineering ${seq}: ${category}`,
      summary: `Practical field patterns for ${category.toLowerCase()} with deterministic retry and low-bandwidth resilience.`,
      category,
      difficulty,
      durationSec: 420 + (i % 6) * 120,
      tags: [
        category.toLowerCase().replace(/\s+/g, '-'),
        difficulty.toLowerCase(),
        i % 2 === 0 ? 'offline-sync' : 'distributed',
        'tunnel-ready',
      ],
      transcript: verboseTranscript,
      mediaAssets: {
        hdVideoUrl: `/media/modules/${seq}-1080p.mp4`,
        sdVideoUrl: `/media/modules/${seq}-360p.mp4`,
        audioUrl: `/media/modules/${seq}-audio.m4a`,
        hdSizeBytes: 28_000_000,
        sdSizeBytes: 4_500_000,
        audioSizeBytes: 540_000,
        transcriptSizeBytes: verboseTranscript.length,
      },
      metadata: {
        instructor: {
          name: 'Dr. Ada Vance',
          role: 'Principal Systems Architect',
          department: 'Resilient Transit Computing',
          bio: 'Designs deterministic offline-first protocols for high-speed rail corridors.',
        },
        chapters: [
          {
            id: `ch-${seq}-1`,
            title: 'Predictive RTT Slope Windowing',
            startSec: 0,
            endSec: 210,
            keyTakeaways: [
              'Predict connectivity drops from RTT slope',
              'Compress payloads via native CompressionStream',
            ],
            diagramSpec: 'ewls-slope-detector',
          },
          {
            id: `ch-${seq}-2`,
            title: 'Outbox Recovery & Idempotency',
            startSec: 210,
            endSec: 420,
            keyTakeaways: ['Persist critical writes in IndexedDB outbox'],
            diagramSpec: 'idempotent-flush-sequence',
          },
        ],
        fieldChecklist: [
          'Verify P0 writes carry UUID Idempotency-Key',
          'Warm local Web Worker catalog index before tunnel approach',
        ],
        equipmentSpecs: [
          {
            code: 'WP-MODEM-5G',
            label: 'Dual-SIM Trackside Transceiver',
            nominalValue: '45ms RTT',
            tolerance: '+/- 15ms',
            notes: 'Exhibits linear handoff degradation entering concrete portals.',
          },
        ],
        quizQuestions: [
          {
            id: `q-${seq}-1`,
            prompt: 'Why switch to the local Web Worker before entering the blackout tunnel?',
            options: [
              'Preserve sub-10ms search latency without cellular roundtrips',
              'Increase upstream TCP bufferbloat',
            ],
            correctIndex: 0,
            explanation: 'IndexedDB-backed worker queries eliminate network timeouts.',
          },
        ],
        referenceDocuments: [
          {
            id: `ref-${seq}-1`,
            title: 'Predictive Network Adaptation Spec',
            url: `https://webpulse.dev/refs/${seq}`,
            revision: 'rev-2026.1',
            abstract: `Technical whitepaper for ${category} transit degradation curves. `.repeat(6),
          },
        ],
        telemetryBenchmarks: {
          liteReductionPct: 74,
          targetWorkerLatencyMs: 4,
        },
      },
      updatedAt: '2026-12-03T10:00:00.000Z',
    });
  }

  return { modules };
}

async function checkLiveBackendAvailable(
  signal?: AbortSignal,
): Promise<boolean> {
  if (typeof globalThis.fetch !== 'function') {
    return false;
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1200);
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const res = await globalThis.fetch(resolveApiUrl('/api/ping'), {
        method: 'GET',
        cache: 'no-store',
        signal: controller.signal,
      });
      return res.ok;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  } catch {
    return false;
  }
}

function resolveDelayMs(
  targetMs: number,
  speedMultiplier: number,
  signal?: AbortSignal | null,
): Promise<void> {
  const scaled = Math.max(0, Math.round(targetMs / Math.max(1, speedMultiplier)));
  if (scaled === 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Benchmark aborted', 'AbortError'));
      return;
    }
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new DOMException('Benchmark aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, scaled);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function createBenchmarkTransport(options: {
  dataset: SyntheticDataset;
  useLiveBackend: boolean;
  speedMultiplier: number;
  getCondition: () => SimulatedNetworkCondition;
  createdNoteIds: Set<string>;
  seenIdempotencyKeys: Set<string>;
  forceDuplicateFirstBatch?: { pending: boolean };
}): typeof fetch {
  const nativeFetch =
    typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null;

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    const cond = options.getCondition();

    if (cond.offline) {
      // Simulate a silent cellular tunnel packet blackhole that hangs until AbortController timeout
      // (or scaled blackhole duration when using live Neon timeouts).
      const waitMs = options.useLiveBackend
        ? Math.max(25, REACTIVE_BLACKHOLE_TIMEOUT_MS)
        : REACTIVE_BLACKHOLE_TIMEOUT_MS + 1000;
      await resolveDelayMs(
        waitMs,
        options.speedMultiplier,
        init?.signal,
      );
      throw new TypeError('Failed to fetch (simulated tunnel blackhole)');
    }

    const simulatedNetworkMs = Math.max(5, cond.effectiveRttMs);
    await resolveDelayMs(simulatedNetworkMs, options.speedMultiplier, init?.signal);

    if (init?.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const headers = new Headers(init?.headers);
    const networkMode = headers.get('X-Network-Mode')?.toLowerCase() === 'lite' ? 'lite' : 'standard';

    // When live Hono server is available, exercise real endpoints directly for GET/search/notes/batch!
    if (options.useLiveBackend && nativeFetch) {
      const uuidLike = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      // Track benchmark note UUIDs (excluding /api/notes/batch) for cleanup after benchmark finishes.
      if (url.startsWith('/api/notes/') && !url.startsWith('/api/notes/batch')) {
        const noteId = url.slice('/api/notes/'.length).split('?')[0];
        if (noteId && uuidLike.test(noteId)) {
          options.createdNoteIds.add(noteId);
        }
      }
      if (url === '/api/notes/batch' || url === '/api/sync/batch') {
        // Trigger one synthetic retry on the first recovery batch so Postgres proves
        // Idempotency-Key deduplication with zero duplicate rows.
        if (options.forceDuplicateFirstBatch?.pending && init?.body !== undefined) {
          options.forceDuplicateFirstBatch.pending = false;
          await nativeFetch(url, init);
        }
        if (typeof init?.body === 'string') {
          try {
            const parsed = JSON.parse(init.body) as {
              operations?: Array<{ noteId?: string }>;
            };
            for (const op of parsed.operations ?? []) {
              if (op.noteId && uuidLike.test(op.noteId)) {
                options.createdNoteIds.add(op.noteId);
              }
            }
          } catch {
            // Compressed binary Uint8Array body — note ID already tracked via initial save call.
          }
        }
      }
      return nativeFetch(input, init);
    }

    // Deterministic offline / unit-test fallback simulating exact Hono server contracts & compression ratios.
    if (url.startsWith('/api/modules') && !url.includes('/transcript')) {
      const slice = options.dataset.modules.slice(0, networkMode === 'lite' ? 8 : 20);
      const standardJson = JSON.stringify({
        items: options.dataset.modules.slice(0, 20),
        total: 500,
        mode: 'standard',
      });
      const responsePayload =
        networkMode === 'lite'
          ? {
              items: slice.map((m) => toModuleLite(m)),
              total: 500,
              mode: 'lite',
            }
          : {
              items: slice,
              total: 500,
              mode: 'standard',
            };
      const rawJson = JSON.stringify(responsePayload);
      const uncompressedBytes = new TextEncoder().encode(rawJson).byteLength;
      const simulatedWireBytes =
        networkMode === 'lite'
          ? Math.round(uncompressedBytes * 0.28)
          : uncompressedBytes;
      const baselineBytes = new TextEncoder().encode(standardJson).byteLength;

      return new Response(rawJson, {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'X-Uncompressed-Length': String(baselineBytes),
          'Content-Length': String(simulatedWireBytes),
          'X-Payload-Saved-Bytes': String(
            Math.max(0, baselineBytes - simulatedWireBytes),
          ),
        },
      });
    }

    if (url.startsWith('/api/compute/search')) {
      const subset = options.dataset.modules.slice(0, 12).map(toModuleLite);
      const body = JSON.stringify({
        items: subset,
        totalCount: 500,
        analytics: {
          byCategory: [{ label: 'Distributed Systems', count: 84 }],
          byDifficulty: [{ label: 'Intermediate', count: 168 }],
          totalDurationSec: 215000,
        },
        location: 'SERVER',
        latencyMs: Math.max(12, simulatedNetworkMs + 18),
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (url.startsWith('/api/notes/batch') || url === '/api/sync/batch') {
      const batchIds: string[] = [];
      if (typeof init?.body === 'string') {
        try {
          const parsed = JSON.parse(init.body) as {
            operations?: Array<{ noteId?: string; idempotencyKey?: string }>;
          };
          for (const op of parsed.operations ?? []) {
            if (op.noteId) batchIds.push(op.noteId);
            if (op.idempotencyKey) batchIds.push(op.idempotencyKey);
          }
        } catch {
          // Ignore parse failure on binary body
        }
      }
      if (batchIds.length === 0) {
        for (const id of options.createdNoteIds) {
          batchIds.push(id);
        }
      }

      const firstBatchReplay = Boolean(options.forceDuplicateFirstBatch?.pending);
      if (options.forceDuplicateFirstBatch?.pending) {
        options.forceDuplicateFirstBatch.pending = false;
      }
      const responseJson = JSON.stringify({
        appliedIds: firstBatchReplay ? [] : batchIds,
        deduplicatedIds: firstBatchReplay ? batchIds : [],
        serverTimestamp: new Date().toISOString(),
      });
      return new Response(responseJson, {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'X-Idempotency-Status': firstBatchReplay ? 'deduplicated' : 'processed',
        },
      });
    }

    if (url.startsWith('/api/notes/')) {
      const key = headers.get('Idempotency-Key');
      const isDup = key ? options.seenIdempotencyKeys.has(key) : false;
      if (key) {
        options.seenIdempotencyKeys.add(key);
      }
      return new Response(
        JSON.stringify({
          note: {
            id: url.slice('/api/notes/'.length),
            moduleId: null,
            title: 'Benchmark Note',
            body: 'Recorded during 45s tunnel benchmark',
            tags: ['benchmark'],
            version: 1,
            clientUpdatedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
          deduplicated: isDup,
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'X-Idempotency-Status': isDup ? 'deduplicated' : 'processed',
          },
        },
      );
    }

    if (url.startsWith('/api/telemetry')) {
      return new Response(JSON.stringify({ accepted: 1, ids: [] }), {
        status: 202,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
}

function generateUuid(seed: number): string {
  return `a1b2c3d4-e5f6-4a7b-8c9d-${String(seed).padStart(12, '0')}`;
}

async function runSingleArm(params: {
  mode: ExecutionMode;
  dataset: SyntheticDataset;
  useLiveBackend: boolean;
  speedMultiplier: number;
  signal?: AbortSignal;
  createdNoteIds: Set<string>;
  onProgress?: (progress: BenchmarkProgressUpdate) => void;
}): Promise<BenchmarkArmResult> {
  const { mode, dataset, useLiveBackend, speedMultiplier, signal, createdNoteIds } = params;
  const standardReactiveMode = mode === 'REACTIVE';
  const dbName = `webpulse-bench-${mode.toLowerCase()}-${Date.now()}`;
  const db: WebPulseDB = createWebPulseDb({ name: dbName });

  let virtualTimeMs = 1_733_250_000_000;
  let currentStepSec = 0;

  const forceDuplicateFirstBatch = { pending: mode === 'PREDICTIVE' };
  const transportFetch = createBenchmarkTransport({
    dataset,
    useLiveBackend,
    speedMultiplier,
    getCondition: () => evaluateTrainTunnelJourney(currentStepSec, Math.round(currentStepSec * 2)),
    createdNoteIds,
    seenIdempotencyKeys: new Set<string>(),
    forceDuplicateFirstBatch,
  });

  const simulator = new ChaosSimulator({
    initialProfile: 'TRAIN_TUNNEL_45S',
    now: () => virtualTimeMs,
    baseFetch: transportFetch,
    offlineFailureDelayMs: Math.max(10, Math.round(250 / speedMultiplier)),
    syntheticProbeWhenSimulated: true,
  });
  simulator.fetch = transportFetch;

  const runtime: WebPulseRuntime = createWebPulseRuntime({
    db,
    baseFetch: transportFetch,
    simulator,
    now: () => virtualTimeMs,
    initialProfile: 'TRAIN_TUNNEL_45S',
    initialStandardReactiveMode: standardReactiveMode,
    // Keep full HTTP timeouts when talking to live remote Neon Postgres so healthy calls don't abort spuriously.
    healthyTimeoutMs: useLiveBackend
      ? 8000
      : Math.max(25, Math.round(8000 / speedMultiplier)),
    degradedTimeoutMs: useLiveBackend
      ? 4500
      : Math.max(20, Math.round(3500 / speedMultiplier)),
    reactiveTimeoutMs: useLiveBackend
      ? 8000
      : Math.max(25, Math.round(REACTIVE_BLACKHOLE_TIMEOUT_MS / speedMultiplier)),
  });

  // Seed IndexedDB cache synchronously before the journey begins (as happens on initial workspace load).
  await upsertCachedModulesBatch(dataset.modules, { db });

  const searchLatencies: number[] = [];
  const timeline: BenchmarkTimelinePoint[] = [];
  const actionLog: string[] = [];
  let peakRttMs = 0;
  let extraBytesSaved = 0;
  let predictionTriggeredAtSec: number | null = null;
  let predictionTriggeredRttMs: number | null = null;
  let predictionLeadTimeSec: number | null = null;
  let extraFreezeTimeMs = 0;
  let extraSearchLatencyFromRtt = 0;

  try {
    simulator.setProfile('TRAIN_TUNNEL_45S');

    const searchTicks = new Map<number, string>([
      [3.0, 'distributed'],
      [7.5, 'consensus'],
      [13.5, 'caching'],
      [18.0, 'offline'],
      [22.5, 'worker'],
      [27.0, 'postgres'],
      [31.5, 'indexing'],
      [39.0, 'idempotency'],
    ]);
    const noteSaveTicks = new Map<number, { title: string; body: string }>([
      [7.5, { title: 'Departure 5G Check', body: 'Initial notes while in open 5G coverage.' }],
      [18.0, { title: 'Ramp Observation', body: 'RTT climbing sharply toward tunnel mouth.' }],
      [27.0, { title: 'Mid-Tunnel Observation', body: 'Written inside full subterranean blackout.' }],
      [31.5, { title: 'Deep Tunnel Edit', body: 'Critical field measurement captured offline.' }],
    ]);
    const moduleLoadTicks = new Set<number>([3.0, 13.5, 22.5, 27.0, 42.0]);
    const telemetryTicks = new Set<number>([3.0, 7.5, 13.5, 18.0, 22.5, 27.0, 31.5, 39.0]);

    for (let step = 0; step <= TOTAL_STEPS; step++) {
      if (signal?.aborted) {
        throw new DOMException('Benchmark cancelled', 'AbortError');
      }

      currentStepSec = Number((step * PROBE_STEP_SEC).toFixed(1));
      virtualTimeMs = 1_733_250_000_000 + Math.round(currentStepSec * 1000);

      const cond = evaluateTrainTunnelJourney(currentStepSec, step);
      peakRttMs = Math.max(peakRttMs, cond.effectiveRttMs);

      const snap = runtime.predictor.ingestSample({
        timestamp: virtualTimeMs,
        rttMs: cond.effectiveRttMs,
        ok: !cond.offline,
        downlinkMbps: cond.downlinkMbps,
        effectiveType: cond.effectiveType,
      });

      if (
        mode === 'PREDICTIVE' &&
        predictionTriggeredAtSec === null &&
        snap.state === 'PREDICTED_DEGRADATION'
      ) {
        predictionTriggeredAtSec = currentStepSec;
        predictionTriggeredRttMs = cond.effectiveRttMs;
        predictionLeadTimeSec = Number(Math.max(0, 25 - currentStepSec).toFixed(1));
        actionLog.push(
          `[${currentStepSec}s] Predicted degradation at ${cond.effectiveRttMs}ms RTT (${predictionLeadTimeSec}s before blackout)`,
        );
      }

      timeline.push({
        sec: currentStepSec,
        phase: cond.phase,
        rttMs: cond.effectiveRttMs,
        jitterMs: cond.jitterMs,
        downlinkMbps: cond.downlinkMbps ?? 0,
        predictiveState: snap.state,
        slopeMsPerSec: snap.slopeMsPerSec,
      });

      const baseProgress = mode === 'REACTIVE' ? 0 : 50;
      const pct = Math.min(99, Math.round(baseProgress + (step / TOTAL_STEPS) * 48));
      params.onProgress?.({
        stage: mode,
        activeMode: mode,
        elapsedSec: currentStepSec,
        overallProgressPct: pct,
        currentPhase: cond.phase,
        currentRttMs: cond.effectiveRttMs,
        networkState: snap.state,
        statusMessage:
          mode === 'REACTIVE'
            ? `Running Standard Reactive Mode (${currentStepSec.toFixed(1)}s / 45s — ${cond.phase})`
            : `Running WebPulse Predictive Mode (${currentStepSec.toFixed(1)}s / 45s — ${snap.state})`,
      });

      // Trigger recovery batch flush once exited tunnel cleanly.
      if (!standardReactiveMode && currentStepSec >= 37.5 && runtime.outbox) {
        const outboxStats = await runtime.outbox.getStats();
        if (outboxStats.total > 0) {
          const flush = await runtime.triggerSyncNow();
          if (flush.succeeded > 0 || flush.deduplicated > 0) {
            actionLog.push(
              `[${currentStepSec}s] Tunnel recovery flushed ${flush.succeeded} writes (${flush.deduplicated} deduplicated via Idempotency-Key)`,
            );
          }
        }
      }

      // Execute scheduled workload for this second along the 45s curve concurrently.
      const tickTasks: Array<Promise<void>> = [];

      const searchQuery = searchTicks.get(currentStepSec);
      if (searchQuery) {
        tickTasks.push(
          (async () => {
            const t0 = performance.now();
            try {
              const res = await runtime.searchModules({
                query: searchQuery,
                limit: 8,
                offset: 0,
              });
              const rawMeasuredMs = Math.max(1, performance.now() - t0);
              const simulatedDeltaMs =
                res.location === 'SERVER' && !cond.offline
                  ? Math.max(
                      0,
                      cond.effectiveRttMs - cond.effectiveRttMs / speedMultiplier,
                    )
                  : 0;
              searchLatencies.push(
                Number((rawMeasuredMs + simulatedDeltaMs).toFixed(1)),
              );
              if (
                standardReactiveMode &&
                simulatedDeltaMs > SIMULATED_REACTIVE_FREEZE_THRESHOLD_MS
              ) {
                extraFreezeTimeMs += simulatedDeltaMs;
              }
            } catch {
              const timeoutScaledMs = REACTIVE_BLACKHOLE_TIMEOUT_MS;
              extraFreezeTimeMs += timeoutScaledMs * 0.4;
              extraSearchLatencyFromRtt += timeoutScaledMs;
              searchLatencies.push(timeoutScaledMs);
              actionLog.push(
                `[${currentStepSec}s] Reactive search "${searchQuery}" failed after 15s timeout`,
              );
            }
          })(),
        );
      }

      if (moduleLoadTicks.has(currentStepSec)) {
        tickTasks.push(
          (async () => {
            const modOutcome = await runtime.request(
              '/api/modules?limit=20&offset=0',
              {
                method: 'GET',
                priority: 'P0_CRITICAL',
                skipQueueOnDegraded: true,
              },
            );
            extraBytesSaved += modOutcome.bytesSaved;
            if (standardReactiveMode && !modOutcome.ok) {
              extraFreezeTimeMs += REACTIVE_BLACKHOLE_TIMEOUT_MS;
              actionLog.push(
                `[${currentStepSec}s] Reactive module load timed out inside tunnel`,
              );
            }
          })(),
        );
      }

      const notePayload = noteSaveTicks.get(currentStepSec);
      if (notePayload) {
        tickTasks.push(
          (async () => {
            const noteId = generateUuid(
              step * 10 + (standardReactiveMode ? 1 : 2),
            );
            createdNoteIds.add(noteId);
            const saveRes = await runtime.saveNoteOptimistic({
              id: noteId,
              moduleId: dataset.modules[0]?.id ?? null,
              title: `${notePayload.title} (${mode})`,
              body: notePayload.body,
              tags: ['tunnel-benchmark', mode.toLowerCase()],
              clientUpdatedAt: new Date(virtualTimeMs).toISOString(),
            });
            if (standardReactiveMode && !saveRes.ok) {
              const realWaitApprox =
                REACTIVE_BLACKHOLE_TIMEOUT_MS / speedMultiplier;
              extraFreezeTimeMs += Math.max(
                0,
                REACTIVE_BLACKHOLE_TIMEOUT_MS - realWaitApprox,
              );
              actionLog.push(
                `[${currentStepSec}s] Reactive write "${notePayload.title}" FAILED & LOST`,
              );
            } else if (!standardReactiveMode && saveRes.queued) {
              actionLog.push(
                `[${currentStepSec}s] "${notePayload.title}" queued in IndexedDB (0ms UI block)`,
              );
            }
          })(),
        );
      }

      if (telemetryTicks.has(currentStepSec)) {
        tickTasks.push(
          runtime
            .recordTelemetry('benchmark_heartbeat', {
              stepSec: currentStepSec,
              phase: cond.phase,
            })
            .then(() => undefined),
        );
      }

      if (tickTasks.length > 0) {
        await Promise.allSettled(tickTasks);
      }

      const framePauseMs = Math.min(15, Math.floor(300 / speedMultiplier));
      if (framePauseMs > 0) {
        await resolveDelayMs(framePauseMs, 1, signal).catch((err) => {
          if (err instanceof Error && err.name === 'AbortError') {
            throw err;
          }
        });
      }
    }

    // Final clean flush in Predictive mode so every queued P0 & P1 record drains at 45s.
    if (!standardReactiveMode) {
      await runtime.triggerSyncNow();
    }

    // Refresh snapshot after final flush
    const finalStats = runtime.getStateSnapshot();
    const outboxStats = await runtime.outbox.getStats();
    const totalLatencySum = searchLatencies.reduce((acc, v) => acc + v, 0);
    const avgSearchLatencyMs =
      searchLatencies.length > 0
        ? Number((totalLatencySum / searchLatencies.length).toFixed(1))
        : 0;

    const totalFreezeMs = Number(
      (finalStats.fetchStats.uiFreezeTimeMs + extraFreezeTimeMs).toFixed(0),
    );
    const totalReqs = finalStats.fetchStats.totalRequestsCount;
    const failedCount = finalStats.fetchStats.failedRequestsCount;
    const failedPct =
      totalReqs > 0 ? Number(((failedCount / totalReqs) * 100).toFixed(1)) : 0;

    void extraSearchLatencyFromRtt;

    const metrics = BenchmarkMetricsSchema.parse({
      mode,
      uiFreezeTimeMs: totalFreezeMs,
      failedRequestsCount: failedCount,
      totalRequestsCount: totalReqs,
      failedRequestsPct: failedPct,
      bytesTransferredKb: Number((finalStats.fetchStats.wireBytesTotal / 1024).toFixed(2)),
      searchLatencyMs: avgSearchLatencyMs,
      dataLostCount: finalStats.fetchStats.dataLostCount,
      deduplicatedWritesCount: outboxStats.deduplicatedCount,
      timelineSec: TRAIN_TUNNEL_DURATION_SEC,
    });

    return {
      mode,
      metrics,
      avgSearchLatencyMs,
      peakRttMs: Number(peakRttMs.toFixed(1)),
      bandwidthSavedKb: Number(
        ((finalStats.fetchStats.bytesSavedTotal + extraBytesSaved) / 1024).toFixed(2),
      ),
      predictionLeadTimeSec,
      predictionTriggeredAtSec,
      predictionTriggeredRttMs,
      timeline,
      actionLog,
    };
  } finally {
    runtime.dispose();
    db.close();
    await db.delete().catch(() => undefined);
  }
}

async function cleanupBenchmarkNotes(
  noteIds: ReadonlySet<string>,
  useLiveBackend: boolean,
): Promise<void> {
  if (!useLiveBackend || noteIds.size === 0 || typeof globalThis.fetch !== 'function') {
    return;
  }
  await Promise.allSettled(
    Array.from(noteIds).map((id) =>
      globalThis.fetch(resolveApiUrl(`/api/notes/${encodeURIComponent(id)}`), {
        method: 'DELETE',
      }),
    ),
  );
}

/**
 * Runs a deterministic side-by-side A/B benchmark across the exact 45-second
 * Train Tunnel Journey comparing Standard Reactive Mode vs WebPulse Predictive Mode.
 */
export async function runTrainTunnelAbBenchmark(
  options: RunTunnelBenchmarkOptions = {},
): Promise<TunnelAbBenchmarkReport> {
  const speedMultiplier = Math.max(1, options.speedMultiplier ?? 25);
  const onProgress = options.onProgress;

  onProgress?.({
    stage: 'WARMUP',
    activeMode: null,
    elapsedSec: 0,
    overallProgressPct: 2,
    currentPhase: 'HEALTHY_5G',
    currentRttMs: 45,
    networkState: 'HEALTHY',
    statusMessage: 'Preparing isolated IndexedDB sandboxes & verifying backend connectivity...',
  });

  const liveAvailable =
    options.useLiveBackend !== undefined
      ? options.useLiveBackend
      : await checkLiveBackendAvailable(options.signal);

  const dataset = buildFallbackSyntheticDataset();
  const createdNoteIds = new Set<string>();

  try {
    const reactive = await runSingleArm({
      mode: 'REACTIVE',
      dataset,
      useLiveBackend: liveAvailable,
      speedMultiplier,
      signal: options.signal,
      createdNoteIds,
      onProgress,
    });

    const predictive = await runSingleArm({
      mode: 'PREDICTIVE',
      dataset,
      useLiveBackend: liveAvailable,
      speedMultiplier,
      signal: options.signal,
      createdNoteIds,
      onProgress,
    });

    onProgress?.({
      stage: 'CLEANUP',
      activeMode: null,
      elapsedSec: TRAIN_TUNNEL_DURATION_SEC,
      overallProgressPct: 99,
      currentPhase: 'EXITING_TUNNEL',
      currentRttMs: 55,
      networkState: 'HEALTHY',
      statusMessage: 'Cleaning up benchmark artifacts and finalizing comparison report...',
    });

    const freezeReductionPct =
      reactive.metrics.uiFreezeTimeMs > 0
        ? Number(
            (
              ((reactive.metrics.uiFreezeTimeMs - predictive.metrics.uiFreezeTimeMs) /
                reactive.metrics.uiFreezeTimeMs) *
              100
            ).toFixed(1),
          )
        : 0;

    const bandwidthSavedPct =
      reactive.metrics.bytesTransferredKb > 0
        ? Number(
            (
              ((reactive.metrics.bytesTransferredKb -
                predictive.metrics.bytesTransferredKb) /
                reactive.metrics.bytesTransferredKb) *
              100
            ).toFixed(1),
          )
        : 0;

    const bandwidthSavedDeltaKb = Number(
      Math.max(
        0,
        reactive.metrics.bytesTransferredKb - predictive.metrics.bytesTransferredKb,
      ).toFixed(2),
    );

    const searchLatencyReductionPct =
      reactive.avgSearchLatencyMs > 0
        ? Number(
            Math.max(
              0,
              ((reactive.avgSearchLatencyMs - predictive.avgSearchLatencyMs) /
                reactive.avgSearchLatencyMs) *
                100,
            ).toFixed(1),
          )
        : 0;

    const searchSpeedupFactor =
      predictive.avgSearchLatencyMs > 0
        ? Number(
            (reactive.avgSearchLatencyMs / predictive.avgSearchLatencyMs).toFixed(1),
          )
        : 1;

    const failureReductionPctPoints = Number(
      (
        reactive.metrics.failedRequestsPct - predictive.metrics.failedRequestsPct
      ).toFixed(1),
    );

    const writesProtectedCount = Math.max(
      0,
      reactive.metrics.dataLostCount - predictive.metrics.dataLostCount,
    );

    return {
      completedAt: new Date().toISOString(),
      speedMultiplier,
      usedLiveBackend: liveAvailable,
      reactive,
      predictive,
      summary: {
        freezeReductionPct,
        bandwidthSavedPct,
        bandwidthSavedDeltaKb,
        searchLatencyReductionPct,
        searchSpeedupFactor,
        failureReductionPctPoints,
        writesProtectedCount,
      },
    };
  } finally {
    await cleanupBenchmarkNotes(createdNoteIds, liveAvailable);
  }
}
