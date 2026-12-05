import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ChaosSimulator,
  evaluateChaosCondition,
  evaluateTrainTunnelJourney,
} from '../network/chaosSimulator';

describe('ChaosSimulator & 45s Train Tunnel Curve', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('produces deterministic 45-second tunnel phases with rising RTT and jitter', () => {
    // 0-10s: 5G healthy (~45ms base RTT, 0% drop)
    const healthyStart = evaluateTrainTunnelJourney(0);
    const healthyMid = evaluateTrainTunnelJourney(6);
    expect(healthyStart.phase).toBe('HEALTHY_5G');
    expect(healthyMid.phase).toBe('HEALTHY_5G');
    expect(healthyMid.rttMs).toBe(45);
    expect(healthyMid.packetLossRate).toBe(0);
    expect(healthyMid.offline).toBe(false);

    // 10-25s: approaching tunnel (60ms -> 950ms linear ramp + rising jitter)
    const rampEarly = evaluateTrainTunnelJourney(10.5);
    const rampMid = evaluateTrainTunnelJourney(17.5);
    const rampLate = evaluateTrainTunnelJourney(24.0);
    expect(rampEarly.phase).toBe('APPROACHING_TUNNEL');
    expect(rampLate.phase).toBe('APPROACHING_TUNNEL');
    expect(rampEarly.rttMs).toBeGreaterThanOrEqual(60);
    expect(rampEarly.rttMs).toBeLessThan(120);
    expect(rampMid.rttMs).toBeCloseTo(505, 0);
    expect(rampLate.rttMs).toBeGreaterThan(850);
    expect(rampLate.rttMs).toBeLessThanOrEqual(950);

    // Rising jitter across ramp intervals
    const jitterAmps = [10.5, 14.5, 19.5, 24.5].map((t) => {
      let maxAbs = 0;
      for (let seq = 0; seq < 12; seq++) {
        maxAbs = Math.max(maxAbs, evaluateTrainTunnelJourney(t, seq).jitterMs);
      }
      return maxAbs;
    });
    expect(jitterAmps[3]).toBeGreaterThan(jitterAmps[0] ?? 0);

    // 25-37s: inside tunnel (100% drop / offline)
    const blackout = evaluateTrainTunnelJourney(30);
    expect(blackout.phase).toBe('INSIDE_TUNNEL');
    expect(blackout.offline).toBe(true);
    expect(blackout.packetLossRate).toBe(1);
    expect(blackout.downlinkMbps).toBe(0);

    // 37-45s: exit tunnel recovery (~55ms RTT)
    const exiting = evaluateTrainTunnelJourney(40);
    const finished = evaluateTrainTunnelJourney(45.5);
    expect(exiting.phase).toBe('EXITING_TUNNEL');
    expect(exiting.rttMs).toBe(55);
    expect(exiting.offline).toBe(false);
    expect(exiting.packetLossRate).toBe(0);
    expect(exiting.journeyCompleted).toBe(false);
    expect(finished.journeyCompleted).toBe(true);
    expect(finished.rttMs).toBe(55);
  });

  it('supports manual presets 5G, DEGRADING_3G, TUNNEL_OFFLINE, and REAL', () => {
    const p5g = evaluateChaosCondition('5G', 5);
    expect(p5g.phase).toBe('MANUAL_5G');
    expect(p5g.rttMs).toBe(45);
    expect(p5g.downlinkMbps).toBeGreaterThan(10);
    expect(p5g.offline).toBe(false);

    const p3gStart = evaluateChaosCondition('DEGRADING_3G', 0);
    const p3gLate = evaluateChaosCondition('DEGRADING_3G', 10);
    expect(p3gStart.phase).toBe('MANUAL_DEGRADING_3G');
    expect(p3gLate.rttMs).toBeGreaterThan(p3gStart.rttMs);
    expect(p3gLate.downlinkMbps).toBeLessThan(0.3);

    const pOffline = evaluateChaosCondition('TUNNEL_OFFLINE', 2);
    expect(pOffline.phase).toBe('MANUAL_OFFLINE');
    expect(pOffline.offline).toBe(true);
    expect(pOffline.packetLossRate).toBe(1);

    const pReal = evaluateChaosCondition('REAL', 2);
    expect(pReal.phase).toBe('REAL');
    expect(pReal.effectiveRttMs).toBe(0);
  });

  it('intercepts fetch calls, honors AbortSignal, and cleanly restores global fetch', async () => {
    vi.useFakeTimers();

    const originalFetch = globalThis.fetch;
    const underlyingFetch = vi.fn<typeof fetch>(async () => {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const simulator = new ChaosSimulator({
      initialProfile: 'REAL',
      baseFetch: underlyingFetch,
      offlineFailureDelayMs: 200,
    });

    const uninstall = simulator.installGlobalInterceptor();
    expect(simulator.isInstalled()).toBe(true);

    // REAL mode passes through with zero artificial delay
    const realRes = await globalThis.fetch('https://example.test/api/notes');
    expect(realRes.ok).toBe(true);
    expect(underlyingFetch).toHaveBeenCalledTimes(1);

    // 5G injects ~45ms deterministic delay
    simulator.setProfile('5G');
    const startedAt = Date.now();
    const fastPromise = globalThis.fetch('https://example.test/api/notes');
    await vi.advanceTimersByTimeAsync(100);
    const fiveGRes = await fastPromise;
    expect(fiveGRes.ok).toBe(true);
    expect(Date.now() - startedAt).toBe(100);

    // Vite HMR internal URLs bypass interference even when offline
    simulator.setProfile('TUNNEL_OFFLINE');
    const hmrRes = await globalThis.fetch('http://localhost:5173/@vite/client');
    expect(hmrRes.ok).toBe(true);

    // Offline API requests reject with network error
    const offlinePromise = globalThis.fetch('https://example.test/api/notes');
    const offlineAssertion = expect(offlinePromise).rejects.toThrow(/Failed to fetch/);
    await vi.advanceTimersByTimeAsync(250);
    await offlineAssertion;

    // AbortSignal rejects cleanly before simulated delay completes
    simulator.setProfile('DEGRADING_3G');
    const controller = new AbortController();
    const abortable = globalThis.fetch('https://example.test/api/slow', {
      signal: controller.signal,
    });
    const abortAssertion = expect(abortable).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(20);
    controller.abort();
    await abortAssertion;

    uninstall();
    expect(simulator.isInstalled()).toBe(false);
    expect(globalThis.fetch).toBe(originalFetch);
  });

  it('pauses and resumes elapsed timeline cleanly for live 45s tunnel playback control', () => {
    let fakeNowMs = 1_700_000_000_000;
    const simulator = new ChaosSimulator({
      initialProfile: 'TRAIN_TUNNEL_45S',
      now: () => fakeNowMs,
    });
    simulator.startJourney();
    fakeNowMs += 12_000;
    expect(simulator.getElapsedSec()).toBeCloseTo(12, 1);

    simulator.pauseJourney();
    expect(simulator.isPaused()).toBe(true);
    fakeNowMs += 10_000;
    expect(simulator.getElapsedSec()).toBeCloseTo(12, 1);

    simulator.resumeJourney();
    expect(simulator.isPaused()).toBe(false);
    fakeNowMs += 4_000;
    expect(simulator.getElapsedSec()).toBeCloseTo(16, 1);
  });
});
