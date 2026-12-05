# SPEC.md — WebPulse (SNH-WD-04): Predictive Network-Aware Application

## 1. Product Domain
"WebPulse Transit Studio" — a commuter learning & field-notes web workspace featuring:
- Interactive course/field modules with heavy JSON metadata + rich media (HD Video / SD Video / Audio + Text Transcript).
- Full-text search & analytics filter across 500+ module records.
- Live notes editor with automatic background synchronization and offline support.

## 2. Core Innovation: 15-Second Predictive State Machine
File: `/client/src/network/predictor.ts`
- Collects network probes every 1.5s (actual API RTT, jitter variance, failed probe count, and `navigator.connection` downlink/effectiveType when available).
- Computes linear regression slope (`dRTT/dt` in ms/sec) and jitter acceleration over a sliding window of the last 8 probes.
- States:
  1. `HEALTHY`: RTT < 250ms and slope <= 20ms/sec.
  2. `PREDICTED_DEGRADATION`: RTT is still usable (< 550ms), BUT linear projection predicts RTT >= 1000ms (or downlink < 0.3 Mbps) within <= 15 seconds. Displays live countdown alert: `"Connectivity degradation likely within Xs"`.
  3. `OFFLINE_FIRST`: RTT >= 1000ms, 2+ consecutive timeouts, or `navigator.onLine === false`.

## 3. All 7 Proactive Adaptations
1. **Resource Loading:** Immediately on `PREDICTED_DEGRADATION`, `prefetcher.ts` downloads the next 2 modules' JSON + transcript assets into Cache API / IndexedDB (max concurrency: 2, aborts if RTT > 950ms).
2. **API Calls:** `adaptiveFetch.ts` tags every call `P0_CRITICAL` (user writes, active view) or `P1_BACKGROUND` (analytics, read receipts, telemetry). In `PREDICTED_DEGRADATION`, P1 calls route directly to Dexie IndexedDB outbox; in `OFFLINE_FIRST`, both P0 and P1 queue locally with UUID `Idempotency-Key` headers.
3. **Synchronization Frequency:** `syncManager.ts` scales heartbeat dynamically: `3s` (HEALTHY) -> `15s` batched (PREDICTED_DEGRADATION) -> `Paused + Recovery Flush` with exponential backoff + jitter (OFFLINE_FIRST).
4. **Media Quality:** Media controller proactively steps down: `HD_1080P` (HEALTHY) -> `SD_360P` (PREDICTED_DEGRADATION) -> `AUDIO_TRANSCRIPT_ONLY` (OFFLINE_FIRST) before playback stalls.
5. **Data Compression:** Outbound POST/PUT bodies compressed with native `CompressionStream('gzip')` (`Content-Encoding: gzip`) during degradation; requests send `X-Network-Mode: lite` so Hono backend strips verbose fields and compresses responses.
6. **Caching:** Workbox Service Worker switches API routes from `NetworkFirst` to `CacheFirst` during degradation and snapshots workspace state in IndexedDB.
7. **Computation Location:** `computeRouter.ts` routes full-text search & analytics aggregation to `/api/compute/search` on the server when `HEALTHY`, and seamlessly shifts execution to a local **Client Web Worker** (`search.worker.ts`) over cached IndexedDB data when `PREDICTED_DEGRADATION` or `OFFLINE_FIRST` triggers.

## 4. Measurable Proof: Train Tunnel Chaos Simulator & A/B Benchmark
Built-in 45-second deterministic journey simulator:
- 0–10s: 5G Healthy (45ms RTT, 0% drop)
- 10–25s: Approaching Tunnel — linear RTT ramp from 60ms -> 950ms + rising jitter (must trigger 15s prediction warning by ~13–15s!)
- 25–37s: Inside Tunnel — 100% packet drop / offline
- 37–45s: Exit Tunnel — recovery back to 55ms RTT (outbox flushes with zero duplicates)

Comparison Mode Toggle:
- `WebPulse Predictive Mode` vs. `Standard Reactive Mode` (naive fetch, 15s timeout, no queue, no prefetch, server-only search).
- Live metrics table recording: UI Freeze Time (ms), Failed Requests (%), Bytes Transferred (KB), Search Latency (ms), and Data Lost Count.