# WebPulse Transit Studio (SNH-WD-04)

> **Predictive Network-Aware Web Workspace & Adaptive Streaming App** — predicts connectivity drops **~15 seconds before blackouts**, smoothly adapts media quality, shifts search to a local Web Worker, shrinks payloads with Gzip + Lite DTOs, and preserves every user write offline with zero duplicates.

---

## Table of Contents

- [Why WebPulse?](#why-webpulse)
- [Web App Pages](#web-app-pages)
- [System Architecture](#system-architecture)
- [15-Second Predictive State Machine](#15-second-predictive-state-machine)
- [All 7 Proactive Adaptations](#all-7-proactive-adaptations)
- [Adaptive Video Streaming Pipeline](#adaptive-video-streaming-pipeline)
- [Backend API & Middleware](#backend-api--middleware)
- [Database Schema (Neon Postgres + Drizzle ORM)](#database-schema-neon-postgres--drizzle-orm)
- [Monorepo Structure](#monorepo-structure)
- [Quick Start & Commands](#quick-start--commands)
- [2-Minute Hackathon Judge Walkthrough](#2-minute-hackathon-judge-walkthrough)

---

## Why WebPulse?

Typical web applications are **reactive**: they wait for a request to stall for 10–30 seconds, fail on timeout, freeze video playback on HD bitrate, lose unsaved edits, or show empty search spinners inside subway tunnels and dead cellular zones.

**WebPulse is predictive.** Every 1.5 seconds it measures live round-trip latency (`RTT`), jitter variance, failed probe counts, and browser connection hints (`navigator.connection`), computing linear regression latency slope (`dRTT/dt`). While the link is still usable (`< 550 ms`), WebPulse predicts imminent blackout **up to 15 seconds ahead** and orchestrates 7 coordinated adaptations before connectivity collapses.

---

## Web App Pages

The UI is organized into three clear, standalone hash-routed views in [`client/src/App.tsx`](client/src/App.tsx):

| Route | Tab / View | Purpose |
| :--- | :--- | :--- |
| `#/` | **Split-Screen Comparison** | Hero-first above-the-fold comparison (`Standard Web App` locked at 720p HD vs `WebPulse Adaptive Mode` stepping `720p -> 360p -> 144p` across a synchronized 50s tunnel degradation curve), plus custom `.mp4`/`.webm` upload, **Live Adaptation Rail**, and expandable **Telemetry Inspector**. |
| `#/workspace` | **Commuter Workspace** | Balanced two-column workspace: 500-module instant search (`Cloud <-> Web Worker`), adaptive media + transcript player, non-blocking optimistic notes, **Live Adaptation Rail**, and 45s Tunnel Simulator & A/B Benchmark. |
| `#/architecture` | **Architecture Guide** | Optional direct reference route explaining the 3-tier system flow and interactive `HEALTHY` / `PREDICTED_DEGRADATION` / `OFFLINE_FIRST` state machine. |

---

## System Architecture

```mermaid
flowchart LR
  subgraph Browser["Client Browser (/client — React 19 + Vite + Tailwind + Dexie.js + Workbox)"]
    direction TB
    NP["NetworkProvider & ChaosSimulator\n1.5s RTT Probe Loop · dRTT/dt Slope Predictor"]
    UI["3 Simple Pages\n#/ Workspace · #/adaptive-video · #/architecture"]
    IDB["Dexie IndexedDB\n500-Mod Search Index · Cached Modules · P0/P1 Outbox"]
    WW["Web Worker\nworkers/search.worker.ts\n(<15ms Local Search)"]
    SW["Workbox Service Worker (sw.ts)\nNetworkFirst <-> CacheFirst"]
    MSE["MSE Adaptive Media Player\nMediaSource (VP8 WebM 2s Chunks)\n720p HD -> 360p SD -> 144p Low"]
    AF["Adaptive Fetch & SyncManager\nCompressionStream('gzip') · X-Network-Mode: lite\nUUID Idempotency-Key + Backoff Jitter"]

    UI --> NP
    NP --> WW
    NP --> SW
    NP --> MSE
    NP --> AF
    WW --> IDB
    AF --> IDB
  end

  subgraph EdgeAPI["Hono API Server (/server — Strict TypeScript + Zod Shared Contracts)"]
    direction TB
    MW1["1. decompressMiddleware\nInflates Content-Encoding: gzip JSON"]
    MW2["2. litePayloadMiddleware\nStrips verbose metadata (>60% smaller)\nAdds X-Payload-Saved-Bytes"]
    MW3["3. idempotencyMiddleware\nPostgres tx check prevents duplicate writes"]
    ROUTES["Routes\n/api/ping · /modules · /compute/search\n/notes · /sync/batch · /telemetry · /media · /arena/video"]

    MW1 --> MW2 --> MW3 --> ROUTES
  end

  subgraph Storage["Persistence & Media Assets"]
    direction TB
    PG[("Neon Serverless PostgreSQL\nmodules (500) · notes\nidempotency_keys · telemetry_events")]
    DEMO["Pre-Transcoded Multi-Bitrate WebM\nserver/assets/demo/{hd,sd,low}.webm\n34 aligned 2s WPM2 chunks from 216022_tiny.mp4"]
  end

  AF <-->|"HTTP + Gzip + Lite DTO"| MW1
  MSE <-->|"2s WebM MSE Chunks"| ROUTES
  SW <-->|"Runtime API/Media Cache"| ROUTES
  ROUTES <-->|"Drizzle ORM"| PG
  ROUTES -->|"EBML Cluster Slicer"| DEMO
```

---

## 15-Second Predictive State Machine

Implemented in [`client/src/network/predictor.ts`](client/src/network/predictor.ts) over a sliding window of trailing probes:

```mermaid
stateDiagram-v2
  [*] --> HEALTHY
  HEALTHY --> PREDICTED_DEGRADATION: "RTT < 550ms & linear slope predicts RTT >= 1000ms (or DL < 0.3 Mbps) within 15s"
  PREDICTED_DEGRADATION --> OFFLINE_FIRST: "RTT >= 1000ms, 2+ timeouts, or navigator.onLine === false"
  PREDICTED_DEGRADATION --> HEALTHY: "RTT < 250ms & slope <= 20 ms/s"
  OFFLINE_FIRST --> PREDICTED_DEGRADATION: "Probes succeed & latency stabilizing"
  OFFLINE_FIRST --> HEALTHY: "Healthy probes restored -> triggers recovery batch flush"
```

| State | Visual Indicator | Trigger Rule | Primary Actions |
| :--- | :--- | :--- | :--- |
| **`HEALTHY`** | Emerald Pill (`Good Signal`) | `RTT < 250 ms` and slope `<= +20 ms/s` | Full HD media (capped to 360p SD if downlink `< 2.5 Mbps`), cloud PostgreSQL search, 3s heartbeat sync, `NetworkFirst` cache. |
| **`PREDICTED_DEGRADATION`** | Amber Alert (`Weak Signal Soon · ~Xs`) | Usable RTT (`< 550 ms`) with rising slope projecting threshold breach within `<= 15 s` | Amber countdown banner, prefetch next 5 upcoming modules + transcripts (max 2 concurrent; abort `> 950 ms`), step down video bitrate & pre-buffer 16–18s ahead, queue P1 writes, enable Gzip + Lite DTOs, swap SW to `CacheFirst`, route search to Web Worker. |
| **`OFFLINE_FIRST`** | Cyan Shield (`Offline Mode`) | `RTT >= 1000 ms`, `2+` timeouts, or `navigator.onLine === false` | Zero blocked UI interactions: notes commit in `0 ms` to Dexie IndexedDB with UUID `Idempotency-Key`, Web Worker searches local catalog, playback uses pre-buffered chunks or cached Audio + Transcript fallback. |

---

## All 7 Proactive Adaptations

| # | Adaptation | Healthy Mode | Degraded / Offline Behavior | Source Files |
| :-: | :--- | :--- | :--- | :--- |
| **1** | **Proactive Resource Loading** | Light `500`-item search index + active lesson cached (`2/500`) | Pre-downloads next 5 upcoming modules & transcripts on warning (concurrency `2`, aborts if RTT `> 950 ms`) | [`client/src/network/mediaAndPrefetch.ts`](client/src/network/mediaAndPrefetch.ts) |
| **2** | **Priority API Queue (`P0` / `P1`)** | Critical `P0` writes sent immediately | `P1` background telemetry queued on warning; both `P0` & `P1` queued cleanly offline with UUID `Idempotency-Key` headers; `P0` flushes first | [`client/src/network/outboxQueue.ts`](client/src/network/outboxQueue.ts), [`adaptiveFetch.ts`](client/src/network/adaptiveFetch.ts) |
| **3** | **Dynamic Sync Frequency** | `3s` fast heartbeat | Scales to `15s` batched intervals on warning; pauses in tunnel blackouts and executes exponential backoff + jitter recovery flush on exit | [`client/src/network/syncManager.ts`](client/src/network/syncManager.ts) |
| **4** | **Adaptive Media Tiering** | `1080p HD` / `720p HD` (capped to `360p SD` if `< 2.5 Mbps`) | Steps down to `360p SD` -> `144p Low Saver` / `Audio + Transcript` before playback stalls | [`AdaptiveMediaPlayer.tsx`](client/src/components/AdaptiveMediaPlayer.tsx), [`ArenaVideoPane.tsx`](client/src/components/arena/ArenaVideoPane.tsx) |
| **5** | **Gzip + Lite Payload Compression** | Standard JSON responses | Native browser `CompressionStream('gzip')` (`Content-Encoding: gzip`) + `X-Network-Mode: lite` strips verbose blobs (`>60%` smaller) | [`decompress.ts`](server/src/middleware/decompress.ts), [`litePayload.ts`](server/src/middleware/litePayload.ts) |
| **6** | **Dynamic SW Caching Strategy** | Workbox `NetworkFirst` | Switches API (`/api/modules*`) and media (`/api/media*`) routes dynamically to `CacheFirst` via `MessageChannel` | [`client/src/sw.ts`](client/src/sw.ts) |
| **7** | **Server <-> Web Worker Compute** | `/api/compute/search` on Neon Postgres | Seamless automatic failover to client **Web Worker** searching cached IndexedDB catalog offline | [`computeRouter.ts`](client/src/network/computeRouter.ts), [`search.worker.ts`](client/src/workers/search.worker.ts) |

---

## Adaptive Video Streaming Pipeline

Built on real multi-bitrate VP8 WebM streams transcoded from [`216022_tiny.mp4`](216022_tiny.mp4) (`67.4s`) plus support for custom uploaded videos (`.mp4`/`.webm`, `60–90s`, max `25 MB`):

1. **Multi-Bitrate Streams (`server/assets/demo/`):**
   - `hd.webm`: `1280x720 @ 29.97 fps` (`~3.5 Mbps`)
   - `sd.webm`: `480x270 @ 29.97 fps` (`~560 kbps`)
   - `low.webm`: `224x126 @ 14.99 fps` (`~110 kbps`)
2. **2-Second Chunk Slicing (`server/src/routes/arenaMedia.ts`):**
   - Indexes WebM EBML `Cluster` + `Timecode` boundaries into 34 aligned 2-second slots encapsulated in custom `WPM2` containers (`[metaJson][webmInit][webmCluster][thumbJpg]`) with `Cache-Control: no-store`.
3. **MSE `<video>` Playback (`client/src/components/arena/ArenaVideoPane.tsx`):**
   - Feeds `video/webm; codecs="vp8"` into native `MediaSource` + `SourceBuffer`, invoking `sb.changeType()` on tier switch (`720p HD -> 360p SD -> 144p Low -> 360p SD -> 720p HD`) so resolution changes mid-stream with **0.0s playback freeze**.
4. **Synchronized 50-Second Stress Curve (`client/src/arena/arenaTimeline.ts`):**
   - `0–10s`: **5G Healthy** (`8 Mbps`, `~50 ms` RTT)
   - `10–25s`: **Auto-Degrading Ramp** (`8 Mbps -> 400 kbps`, `60 ms -> 950 ms` RTT)
   - `25–40s`: **Tunnel Blackout** (`0 Mbps`, offline + automated Note Save & Search tasks at `t=28s` and `t=32s`)
   - `40–50s`: **5G Recovery** (`8 Mbps`, `~55 ms` RTT, automatic outbox sync flush)

---

## Backend API & Middleware

Built with **Hono** and shared **Zod** contracts (`@webpulse/shared`) mounted under `/api/*` in [`server/src/app.ts`](server/src/app.ts):

### Middleware Pipeline
1. **`decompressMiddleware`** ([`server/src/middleware/decompress.ts`](server/src/middleware/decompress.ts)) — Detects `Content-Encoding: gzip` on incoming mutations and inflates payloads with Node `zlib`.
2. **`litePayloadMiddleware`** ([`server/src/middleware/litePayload.ts`](server/src/middleware/litePayload.ts)) — Checks `X-Network-Mode: lite`, strips heavy fields (`rawTranscript`, `extendedMetadata`, `highResAssets`, `transcript`, `metadata`, `mediaAssets`), caps pagination to 8 items, compresses response payloads, and emits `X-Payload-Saved-Bytes`.
3. **`idempotencyMiddleware`** ([`server/src/middleware/idempotency.ts`](server/src/middleware/idempotency.ts)) — Validates `Idempotency-Key` headers transactionally against Postgres `idempotency_keys` so retries return cached responses without creating duplicate rows.

### Endpoints
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/ping`, `/api/health` | Ultra-lightweight `no-store` RTT probes and service readiness check |
| `GET` | `/api/modules`, `/api/modules/index` | Paginated Standard / Lite catalog DTOs & lightweight search index |
| `GET` | `/api/modules/:id`, `/api/modules/:id/transcript` | Single module detail (UUID or slug) & dedicated lightweight transcript endpoint |
| `POST` | `/api/compute/search` | Server-side full-text relevance search + category/difficulty facet aggregations |
| `GET` / `POST` / `PUT` / `DELETE` | `/api/notes`, `/api/notes/:id` | Field notes CRUD guarded by Last-Write-Wins timestamps and `Idempotency-Key` |
| `POST` | `/api/sync/batch`, `/api/notes/batch` | Atomic transactional outbox batch sync with Postgres advisory locks |
| `POST` | `/api/telemetry`, `/api/telemetry/batch` | P1 telemetry ingestion table endpoint |
| `GET` | `/api/media/:id?tier=hd\|sd\|audio&seg=N` | Measurable adaptive media chunk endpoint for Workspace Player |
| `GET` | `/api/arena/video/default/manifest`, `/chunk` | Multi-bitrate `216022_tiny.mp4` WebM manifest & 2-second `WPM2` slice server |

---

## Database Schema (Neon Postgres + Drizzle ORM)

Defined in [`server/src/db/schema.ts`](server/src/db/schema.ts):
- **`modules`**: 500 seeded transit/engineering study modules (`id`, `slug`, `sequenceOrder`, `title`, `summary`, `category`, `difficulty`, `durationSec`, `tags`, `mediaAssets`, `transcript`, `metadata`).
- **`notes`**: Field observations linked optionally to `modules.id` with optimistic versioning and `clientUpdatedAt`.
- **`idempotency_keys`**: Stores request hashes, HTTP status codes, cached JSON responses, and TTL expiration for safe retries.
- **`telemetry_events`**: Background `P1` diagnostics recording prediction state transitions, latency slopes, bytes transferred, and compute latency.

---

## Monorepo Structure

```text
webpulse/
├── shared/                     # @webpulse/shared — Strict TypeScript & Zod schemas
│   └── src/schemas.ts          # API contracts, NetworkState, ModuleLite/Full, Arena manifests
├── client/                     # @webpulse/client — React 19 + Vite + Tailwind v4 PWA
│   └── src/
│       ├── network/            # predictor, adaptiveFetch, outboxQueue, syncManager, computeRouter, chaosSimulator, tunnelBenchmark
│       ├── workers/            # search.worker.ts & searchEngine.ts (offline Web Worker search)
│       ├── arena/              # arenaRunner, arenaTimeline, chunkCodec (WPM2), customVideoPreparer, throttledStreamController
│       ├── components/         # TopPredictiveBar, AdaptationStatusStrip, InstantSearchPanel, AdaptiveMediaPlayer, OptimisticNotesPanel, ChaosBenchmarkDock, ArchitectureGuidePage, arena/*
│       ├── sw.ts               # Workbox InjectManifest Service Worker
│       └── App.tsx             # 3-page hash router (#/, #/adaptive-video, #/architecture)
├── server/                     # @webpulse/server — Hono API + Drizzle ORM + Neon Postgres
│   ├── assets/demo/            # Transcoded 720p/360p/144p WebM streams + thumbnails
│   └── src/
│       ├── db/                 # Drizzle schema, Neon client, 500-module + starter-notes seeder
│       ├── middleware/         # decompress.ts, litePayload.ts, idempotency.ts
│       └── routes/             # modules.ts, compute.ts, notes.ts, telemetry.ts, media.ts, arenaMedia.ts
└── 216022_tiny.mp4             # 67.4s reference MP4 used to build default multi-bitrate demo streams
```

---

## Quick Start & Commands

### 1. Prerequisites & Environment
- Node.js `20+`
- A Neon PostgreSQL connection string in `.env` (see [`.env.example`](.env.example)):

```bash
cp .env.example .env
# Edit .env with your DATABASE_URL and PORT=3001
```

### 2. Install, Push Schema, and Seed 500 Modules

```bash
npm install
npm run db:push
npm run db:seed
```

### 3. Run Development Servers

```bash
npm run dev
```
- **Frontend UI:** `http://localhost:5173/` (Vite proxies `/api/*` to `:3001`)
- **Backend API:** `http://localhost:3001/`

### 4. Verification Commands

```bash
npm run typecheck   # Strict tsc check across shared, client (+ worker tsconfig), and server
npm test            # Runs Vitest suites across all workspaces
npm run build       # Compiles shared, server, and Vite production bundle + Workbox SW
```

---

## 2-Minute Hackathon Judge Walkthrough

1. **Open `#/` (Split-Screen Comparison Hero View):** Check the slim header with the centered floating **Dynamic Island** (`HEALTHY`) and compact **Live Adaptation Rail**. Click **Start 50s Comparison** to watch side-by-side MSE playback of [`216022_tiny.mp4`](216022_tiny.mp4): around `t=13–15s`, the Dynamic Island expands with an amber countdown while the 7 rail modules illuminate one by one; **Standard Web App** stalls at `720p HD` and fails blackout tasks, while **WebPulse Adaptive Mode** steps down cleanly (`720p -> 360p -> 144p`), keeps `0.0s` freeze time, and restores `720p HD` on recovery. Expand **Telemetry Inspector** at any time to inspect the 8-probe RTT regression graph and live logs.
2. **Switch to `#/workspace` (Commuter Workspace):** Test instant cloud search across 500 modules and pre-seeded field notes. Click **Play Live 45s Tunnel Journey** in **Network Simulator & Benchmark**, watch search flip to `Local Web Worker (<15 ms)`, save notes offline during the tunnel (`Queued Locally` -> `Synced`), and click **Run A/B Benchmark (Reactive vs Predictive)** for measured delta metrics.
