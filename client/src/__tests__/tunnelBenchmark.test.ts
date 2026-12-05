import { afterEach, describe, expect, it } from 'vitest';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { runTrainTunnelAbBenchmark } from '../network/tunnelBenchmark';

describe('45s Train Tunnel A/B Benchmark Runner', () => {
  const origIdb = globalThis.indexedDB;
  const origKeyRange = globalThis.IDBKeyRange;

  afterEach(() => {
    globalThis.indexedDB = origIdb;
    globalThis.IDBKeyRange = origKeyRange;
  });

  it('proves WebPulse Predictive Mode eliminates UI freeze, preserves writes, and beats Standard Reactive Mode', async () => {
    globalThis.indexedDB = new IDBFactory();
    globalThis.IDBKeyRange = IDBKeyRange;

    const progressUpdates: number[] = [];
    const report = await runTrainTunnelAbBenchmark({
      speedMultiplier: 600,
      useLiveBackend: false,
      onProgress: (p) => {
        progressUpdates.push(p.overallProgressPct);
      },
    });

    expect(progressUpdates.length).toBeGreaterThan(10);
    expect(report.usedLiveBackend).toBe(false);

    // 1. Prediction triggers at least 10s before blackout with RTT < 450ms
    expect(report.predictive.predictionTriggeredAtSec).not.toBeNull();
    expect(report.predictive.predictionLeadTimeSec).toBeGreaterThanOrEqual(10);
    expect(report.predictive.predictionTriggeredRttMs).toBeLessThan(450);

    // 2. Reactive fails inside blackout & loses writes while freezing UI; Predictive does neither
    expect(report.reactive.metrics.uiFreezeTimeMs).toBeGreaterThan(
      report.predictive.metrics.uiFreezeTimeMs,
    );
    expect(report.predictive.metrics.uiFreezeTimeMs).toBe(0);
    expect(report.reactive.metrics.dataLostCount).toBeGreaterThan(0);
    expect(report.predictive.metrics.dataLostCount).toBe(0);
    expect(report.predictive.metrics.deduplicatedWritesCount).toBeGreaterThanOrEqual(
      1,
    );

    // 3. Lower failures, lower wire bandwidth, and significantly lower avg search latency
    expect(report.predictive.metrics.failedRequestsPct).toBeLessThan(
      report.reactive.metrics.failedRequestsPct,
    );
    expect(report.predictive.metrics.bytesTransferredKb).toBeLessThan(
      report.reactive.metrics.bytesTransferredKb,
    );
    expect(report.predictive.avgSearchLatencyMs).toBeLessThan(
      report.reactive.avgSearchLatencyMs,
    );
    expect(report.summary.searchLatencyReductionPct).toBeGreaterThan(0);
    expect(report.summary.bandwidthSavedDeltaKb).toBeGreaterThan(0);
  }, 15_000);
});
