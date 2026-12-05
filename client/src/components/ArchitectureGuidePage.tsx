import { useId, useState } from 'react';
import type { NetworkState } from '@webpulse/shared';
import { useNetwork } from '../network/NetworkProvider';
import {
  IconAlertTriangle,
  IconCloud,
  IconCpu,
  IconDatabase,
  IconPlay,
  IconShieldCheck,
  IconSignal,
  IconZap,
} from './Icons';

interface ArchitectureGuidePageProps {
  onNavigatePage: (page: 'workspace' | 'adaptive-video' | 'architecture') => void;
}

interface StateGuideSpec {
  id: NetworkState;
  label: string;
  badgeText: string;
  triggerRule: string;
  userExperience: string;
  badgeStyle: string;
  activeButtonStyle: string;
  safeguards: readonly { area: string; action: string }[];
}

const STATE_MACHINE_GUIDE: readonly StateGuideSpec[] = [
  {
    id: 'HEALTHY',
    label: '1. Good Signal',
    badgeText: 'HEALTHY',
    triggerRule: 'Ping (RTT) under 250 ms and latency slope <= +20 ms/s across recent probes.',
    userExperience:
      'Streams full HD video (or caps to 360p if downlink < 2.5 Mbps), queries live cloud PostgreSQL search, and syncs every 3 seconds.',
    badgeStyle: 'border-emerald-400/50 bg-emerald-500/15 text-emerald-200',
    activeButtonStyle:
      'border-emerald-400/60 bg-emerald-500/20 text-emerald-100 ring-1 ring-emerald-400/40',
    safeguards: [
      { area: 'Media Quality', action: '1080p HD / 720p HD (360p cap below 2.5 Mbps)' },
      { area: 'Resource Prefetch', action: 'Lightweight 500-module search index + active module cached' },
      { area: 'Write Outbox', action: 'P0 writes send immediately; fallback queues on error' },
      { area: 'Sync Heartbeat', action: 'Fast 3s heartbeat sync' },
      { area: 'Data Payload', action: 'Standard JSON DTOs' },
      { area: 'Service Worker', action: 'NetworkFirst caching' },
      { area: 'Search Compute', action: 'Cloud API (/api/compute/search)' },
    ],
  },
  {
    id: 'PREDICTED_DEGRADATION',
    label: '2. Weakening Signal (15s Horizon)',
    badgeText: 'PREDICTED_DEGRADATION',
    triggerRule:
      'Ping is still usable (< 550 ms), but linear slope regression predicts >= 1000 ms latency (or < 0.3 Mbps downlink) within 15 seconds.',
    userExperience:
      'Shows an early amber countdown banner and silently prepares before the tunnel starts so nothing freezes.',
    badgeStyle: 'border-amber-400/60 bg-amber-500/20 text-amber-100',
    activeButtonStyle:
      'border-amber-400/60 bg-amber-500/20 text-amber-100 ring-1 ring-amber-400/40',
    safeguards: [
      { area: 'Media Quality', action: 'Proactively steps down to 360p SD / 144p Eco & buffers 16–18s ahead' },
      { area: 'Resource Prefetch', action: 'Downloads next upcoming modules + transcripts (max 2 concurrent; aborts > 950 ms)' },
      { area: 'Write Outbox', action: 'P1 telemetry routes to IndexedDB outbox; P0 stays non-blocking' },
      { area: 'Sync Heartbeat', action: 'Reduces polling overhead to 15s batches' },
      { area: 'Data Payload', action: 'Enables Gzip CompressionStream + X-Network-Mode: lite (>60% smaller)' },
      { area: 'Service Worker', action: 'Switches API/media routes to CacheFirst' },
      { area: 'Search Compute', action: 'Offloads full-text search to local Client Web Worker (<15 ms)' },
    ],
  },
  {
    id: 'OFFLINE_FIRST',
    label: '3. Tunnel Blackout / Offline',
    badgeText: 'OFFLINE_FIRST',
    triggerRule:
      'Ping >= 1000 ms, 2+ consecutive probe timeouts, or browser reports navigator.onLine === false.',
    userExperience:
      'Zero blocked clicks or lost edits: notes save in 0 ms to IndexedDB, search runs inside Web Worker, and cached media plays uninterrupted.',
    badgeStyle: 'border-cyan-400/60 bg-cyan-500/20 text-cyan-100',
    activeButtonStyle:
      'border-cyan-400/60 bg-cyan-500/20 text-cyan-100 ring-1 ring-cyan-400/40',
    safeguards: [
      { area: 'Media Quality', action: 'Plays pre-buffered 144p Low / Audio + synchronized cached transcript' },
      { area: 'Resource Prefetch', action: 'Aborts dead network fetches immediately to preserve battery & sockets' },
      { area: 'Write Outbox', action: 'P0 & P1 queue in Dexie IndexedDB with UUID Idempotency-Keys' },
      { area: 'Sync Heartbeat', action: 'Pauses background polling; triggers jittered exponential backoff flush on recovery' },
      { area: 'Data Payload', action: 'Batched Gzip payload stored ready for recovery flush' },
      { area: 'Service Worker', action: 'Serves cached UI, index, and chunks locally from CacheFirst' },
      { area: 'Search Compute', action: 'Local Client Web Worker searches all 500 modules offline in ~3–5 ms' },
    ],
  },
] as const;

const SEVEN_ADAPTATIONS = [
  {
    number: '1',
    title: 'Early Prefetching',
    plainRule: 'Pre-downloads the next upcoming study modules & transcripts when the 15s warning triggers.',
    techPath: 'client/src/network/mediaAndPrefetch.ts',
  },
  {
    number: '2',
    title: 'Priority Queue (P0 > P1)',
    plainRule: 'Important user notes (P0) save first and flush ahead of background analytics (P1) with UUID deduplication.',
    techPath: 'client/src/network/outboxQueue.ts',
  },
  {
    number: '3',
    title: 'Adaptive Sync Pace',
    plainRule: 'Scales background sync from 3s when healthy to 15s batches, pausing during blackouts and flushing cleanly on exit.',
    techPath: 'client/src/network/syncManager.ts',
  },
  {
    number: '4',
    title: 'Adaptive Video Quality',
    plainRule: 'Steps stream quality down before buffering empties (720p/1080p -> 360p -> 144p / Audio+Text) using real WebM MSE chunks.',
    techPath: 'client/src/components/arena/ArenaVideoPane.tsx',
  },
  {
    number: '5',
    title: 'Gzip + Lite Payloads',
    plainRule: 'Compresses requests via CompressionStream and sends X-Network-Mode: lite so Hono strips bulky metadata.',
    techPath: 'server/src/middleware/decompress.ts · litePayload.ts',
  },
  {
    number: '6',
    title: 'Workbox Smart Caching',
    plainRule: 'Swaps Service Worker API & media routes from NetworkFirst to CacheFirst before connection loss hits.',
    techPath: 'client/src/sw.ts',
  },
  {
    number: '7',
    title: 'Cloud <-> Web Worker Search',
    plainRule: 'Seamless failover from Neon Postgres full-text search to a non-blocking browser Web Worker.',
    techPath: 'client/src/network/computeRouter.ts · workers/search.worker.ts',
  },
] as const;

export function ArchitectureGuidePage({ onNavigatePage }: ArchitectureGuidePageProps) {
  const { prediction } = useNetwork();
  const [selectedState, setSelectedState] = useState<NetworkState>(prediction.state);
  const headingId = useId();
  const stateHeadingId = useId();

  const activeSpec =
    STATE_MACHINE_GUIDE.find((item) => item.id === selectedState) ?? STATE_MACHINE_GUIDE[0]!;

  return (
    <div data-testid="architecture-guide-page" className="flex flex-col gap-5 pb-6">
      <section
        aria-labelledby={headingId}
        className="wp-surface rounded-2xl border border-white/[0.08] bg-[#111114] p-5"
      >
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="max-w-3xl">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-white/[0.12] bg-[#09090B] px-3 py-1 text-xs font-medium text-[#FAFAFA]">
              <IconSignal className="size-3.5 text-emerald-400" />
              Architecture Reference
            </span>
            <h1 id={headingId} className="mt-2.5 text-lg font-semibold tracking-tight text-[#FAFAFA] sm:text-xl">
              How WebPulse Keeps Web Apps Running Through Tunnels
            </h1>
            <p className="mt-1 text-sm leading-relaxed text-[#A1A1AA]">
              WebPulse tracks probe RTT velocity every 1.5s, predicts link collapse ~15s ahead, and shifts media bitrate, caching, payloads, and search seamlessly before timeouts occur.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => onNavigatePage('adaptive-video')}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-lg bg-[#FAFAFA] px-3.5 text-xs font-semibold text-[#09090B] hover:bg-zinc-200"
            >
              <IconPlay className="size-3.5" />
              <span>Split-Screen Comparison</span>
            </button>
            <button
              type="button"
              onClick={() => onNavigatePage('workspace')}
              className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-white/[0.12] bg-[#09090B] px-3.5 text-xs font-medium text-[#FAFAFA] hover:border-white/[0.22]"
            >
              <IconZap className="size-3.5" />
              <span>Commuter Workspace</span>
            </button>
          </div>
        </div>

        {/* 3 Plain-English Steps */}
        <div className="mt-5 grid grid-cols-1 gap-3 md:grid-cols-3">
          <div className="rounded-xl border border-amber-500/35 bg-amber-950/25 p-4">
            <div className="flex items-center gap-2 text-xs font-bold tracking-wider text-amber-300 uppercase">
              <IconAlertTriangle className="size-4" />
              Step 1 · Predict Early (~15s Ahead)
            </div>
            <p className="mt-2 text-xs leading-relaxed text-slate-300">
              <code className="rounded bg-slate-900 px-1 py-0.5 text-amber-200">predictor.ts</code> fits a linear slope across trailing latency samples (<code className="rounded bg-slate-900 px-1 py-0.5 text-slate-200">dRTT/dt</code>) to detect entering tunnels while bandwidth is still fast enough to act.
            </p>
          </div>

          <div className="rounded-xl border border-cyan-500/35 bg-cyan-950/25 p-4">
            <div className="flex items-center gap-2 text-xs font-bold tracking-wider text-cyan-300 uppercase">
              <IconCpu className="size-4" />
              Step 2 · Adapt &amp; Offload Locally
            </div>
            <p className="mt-2 text-xs leading-relaxed text-slate-300">
              Before signal drops, WebPulse lowers video bitrate cleanly (<code className="rounded bg-slate-900 px-1 py-0.5 text-cyan-200">720p -&gt; 360p -&gt; 144p</code>), shrinks API payloads, caches upcoming modules, and routes search to a local Web Worker.
            </p>
          </div>

          <div className="rounded-xl border border-emerald-500/35 bg-emerald-950/25 p-4">
            <div className="flex items-center gap-2 text-xs font-bold tracking-wider text-emerald-300 uppercase">
              <IconShieldCheck className="size-4" />
              Step 3 · Zero-Loss Sync on Recovery
            </div>
            <p className="mt-2 text-xs leading-relaxed text-slate-300">
              Every user note updates UI in 0 ms, persists in Dexie IndexedDB with a UUID <code className="rounded bg-slate-900 px-1 py-0.5 text-emerald-200">Idempotency-Key</code>, and batch-syncs cleanly to Neon PostgreSQL with zero duplicates.
            </p>
          </div>
        </div>
      </section>

      {/* 2. End-to-End Stack & Request Flow Diagram */}
      <section
        aria-label="End-to-end system architecture diagram"
        className="wp-surface rounded-2xl border border-slate-800/90 bg-slate-900/80 p-5 shadow-xl"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-3">
          <div>
            <h2 className="text-base font-bold text-white sm:text-lg">
              3-Tier Architecture Flow
            </h2>
            <p className="text-xs text-slate-400">
              Monorepo (<code className="text-slate-300">/shared</code> · <code className="text-slate-300">/client</code> · <code className="text-slate-300">/server</code>) with native browser APIs &amp; edge-ready API middleware
            </p>
          </div>
          <span className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 font-mono text-[11px] text-slate-300">
            Strict TypeScript · 0 any types
          </span>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-3">
          {/* Tier 1: Browser Client */}
          <div className="flex flex-col justify-between rounded-xl border border-cyan-500/35 bg-slate-950/75 p-4">
            <div>
              <div className="flex items-center gap-2 text-sm font-bold text-cyan-200">
                <IconCpu className="size-4" />
                <span>Client Workspace (/client)</span>
              </div>
              <p className="mt-0.5 text-[11px] text-slate-400">
                React 19 + Vite + Tailwind + Dexie.js + Workbox
              </p>

              <ul className="mt-3 space-y-2 text-xs text-slate-300">
                <li className="rounded-lg border border-slate-800 bg-slate-900/75 p-2.5">
                  <strong className="text-white">Predictor &amp; Provider:</strong>{' '}
                  <span className="text-slate-400">1.5s ping loop + slope prediction driving all 7 adaptations.</span>
                </li>
                <li className="rounded-lg border border-slate-800 bg-slate-900/75 p-2.5">
                  <strong className="text-white">Offline Compute &amp; Cache:</strong>{' '}
                  <span className="text-slate-400">Dedicated Web Worker (<code className="text-cyan-200">search.worker.ts</code>) + Workbox Service Worker (<code className="text-cyan-200">sw.ts</code>).</span>
                </li>
                <li className="rounded-lg border border-slate-800 bg-slate-900/75 p-2.5">
                  <strong className="text-white">MSE Video &amp; Outbox:</strong>{' '}
                  <span className="text-slate-400">Native MediaSource chunks + <code className="text-cyan-200">CompressionStream(&apos;gzip&apos;)</code> P0/P1 IndexedDB queue.</span>
                </li>
              </ul>
            </div>

            <div className="mt-3 rounded-lg border border-cyan-500/25 bg-cyan-500/10 px-2.5 py-1.5 text-center font-mono text-[11px] text-cyan-200">
              Headers: Content-Encoding: gzip · X-Network-Mode: lite · Idempotency-Key
            </div>
          </div>

          {/* Tier 2: Hono Edge API & Shared Schemas */}
          <div className="flex flex-col justify-between rounded-xl border border-amber-500/35 bg-slate-950/75 p-4">
            <div>
              <div className="flex items-center gap-2 text-sm font-bold text-amber-200">
                <IconCloud className="size-4" />
                <span>API Middleware &amp; Routes (/server)</span>
              </div>
              <p className="mt-0.5 text-[11px] text-slate-400">
                Hono + Zod contracts (<code className="text-slate-300">/shared</code>) + Node zlib
              </p>

              <ul className="mt-3 space-y-2 text-xs text-slate-300">
                <li className="rounded-lg border border-slate-800 bg-slate-900/75 p-2.5">
                  <strong className="text-white">1. Decompress Middleware:</strong>{' '}
                  <span className="text-slate-400">Detects gzipped client requests and inflates JSON cleanly.</span>
                </li>
                <li className="rounded-lg border border-slate-800 bg-slate-900/75 p-2.5">
                  <strong className="text-white">2. Lite Payload Filter:</strong>{' '}
                  <span className="text-slate-400">Strips verbose fields (<code className="text-amber-200">&gt;60%</code> smaller), caps pages, reports <code className="text-amber-200">X-Payload-Saved-Bytes</code>.</span>
                </li>
                <li className="rounded-lg border border-slate-800 bg-slate-900/75 p-2.5">
                  <strong className="text-white">3. Idempotency Guard + Media:</strong>{' '}
                  <span className="text-slate-400">Returns cached response on retries &amp; serves aligned 2s WebM chunks (<code className="text-amber-200">WPM2</code>).</span>
                </li>
              </ul>
            </div>

            <div className="mt-3 rounded-lg border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-center font-mono text-[11px] text-amber-200">
              /api/ping · /modules · /compute/search · /notes · /sync/batch · /arena/video
            </div>
          </div>

          {/* Tier 3: Neon PostgreSQL & Multi-Bitrate Media */}
          <div className="flex flex-col justify-between rounded-xl border border-emerald-500/35 bg-slate-950/75 p-4">
            <div>
              <div className="flex items-center gap-2 text-sm font-bold text-emerald-200">
                <IconDatabase className="size-4" />
                <span>Persistence &amp; Media Assets</span>
              </div>
              <p className="mt-0.5 text-[11px] text-slate-400">
                Neon Serverless PostgreSQL + Drizzle ORM + ffmpeg WebM
              </p>

              <ul className="mt-3 space-y-2 text-xs text-slate-300">
                <li className="rounded-lg border border-slate-800 bg-slate-900/75 p-2.5">
                  <strong className="text-white">modules (500 rows):</strong>{' '}
                  <span className="text-slate-400">Curriculum catalog with transcripts, tags, and multi-tier media links.</span>
                </li>
                <li className="rounded-lg border border-slate-800 bg-slate-900/75 p-2.5">
                  <strong className="text-white">notes &amp; idempotency_keys:</strong>{' '}
                  <span className="text-slate-400">Transactional outbox batch sync using advisory locks + LWW timestamp guard.</span>
                </li>
                <li className="rounded-lg border border-slate-800 bg-slate-900/75 p-2.5">
                  <strong className="text-white">telemetry_events &amp; WebM Tiers:</strong>{' '}
                  <span className="text-slate-400">P1 analytics table + pre-encoded 720p, 360p, and 144p demo streams.</span>
                </li>
              </ul>
            </div>

            <div className="mt-3 rounded-lg border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1.5 text-center font-mono text-[11px] text-emerald-200">
              Zero Duplicate Commits · Verified via Neon &amp; Vitest
            </div>
          </div>
        </div>
      </section>

      {/* 3. Interactive State Machine Explorer */}
      <section
        aria-labelledby={stateHeadingId}
        className="wp-surface rounded-2xl border border-slate-800/90 bg-slate-900/80 p-5 shadow-xl"
      >
        <div className="flex flex-col gap-3 border-b border-slate-800/80 pb-4 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <h2 id={stateHeadingId} className="text-base font-bold text-white sm:text-lg">
              Interactive 3-State Machine Explorer
            </h2>
            <p className="text-xs text-slate-400">
              Click any network state below to inspect what triggers it and how all 7 safeguards respond. Live state right now:{' '}
              <strong className="font-mono text-cyan-300">{prediction.state}</strong>
            </p>
          </div>

          <div
            role="group"
            aria-label="Inspect network state behavior"
            className="flex flex-wrap gap-1.5 rounded-xl border border-slate-800 bg-slate-950 p-1"
          >
            {STATE_MACHINE_GUIDE.map((item) => {
              const selected = item.id === activeSpec.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => setSelectedState(item.id)}
                  className={`min-h-9 rounded-lg border px-3 text-xs font-semibold transition ${
                    selected
                      ? item.activeButtonStyle
                      : 'border-transparent text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="mt-4 space-y-4">
          <div className="rounded-xl border border-slate-800 bg-slate-950/75 p-4">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`rounded-full border px-2.5 py-0.5 font-mono text-xs font-bold ${activeSpec.badgeStyle}`}
              >
                {activeSpec.badgeText}
              </span>
              <span className="text-sm font-semibold text-white">
                {activeSpec.userExperience}
              </span>
            </div>
            <p className="mt-2 text-xs text-slate-400">
              <strong className="text-slate-200">Trigger Rule:</strong> {activeSpec.triggerRule}
            </p>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
            {activeSpec.safeguards.map((row) => (
              <div
                key={row.area}
                className="rounded-xl border border-slate-800/90 bg-slate-950/65 p-3"
              >
                <div className="text-[11px] font-semibold tracking-wider text-cyan-300 uppercase">
                  {row.area}
                </div>
                <p className="mt-1 text-xs leading-snug text-slate-200">{row.action}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* 4. All 7 Proactive Adaptations Summary */}
      <section
        aria-label="All 7 proactive adaptations"
        className="wp-surface rounded-2xl border border-slate-800/90 bg-slate-900/80 p-5 shadow-xl"
      >
        <h2 className="text-base font-bold text-white sm:text-lg">
          All 7 Proactive Adaptations at a Glance
        </h2>
        <p className="mt-0.5 text-xs text-slate-400">
          Every adaptation is orchestrated from a single prediction source so video, search, storage, and sync never fight over dying bandwidth.
        </p>

        <ol className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
          {SEVEN_ADAPTATIONS.map((item) => (
            <li
              key={item.number}
              className="flex flex-col justify-between rounded-xl border border-slate-800 bg-slate-950/75 p-3.5"
            >
              <div>
                <div className="flex items-center gap-2">
                  <span className="inline-flex size-6 items-center justify-center rounded-full border border-cyan-400/50 bg-cyan-500/15 font-mono text-xs font-bold text-cyan-200">
                    {item.number}
                  </span>
                  <h3 className="text-sm font-bold text-white">{item.title}</h3>
                </div>
                <p className="mt-2 text-xs leading-relaxed text-slate-300">{item.plainRule}</p>
              </div>
              <div className="mt-3 truncate font-mono text-[10px] text-slate-500">
                {item.techPath}
              </div>
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}
