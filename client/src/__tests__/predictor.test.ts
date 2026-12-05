import { afterEach, describe, expect, it, vi } from 'vitest';
import { PredictionSnapshotSchema, type PredictionSnapshot, type ProbeSample } from '@webpulse/shared';
import { ChaosSimulator, evaluateTrainTunnelJourney } from '../network/chaosSimulator';
import {
  NetworkPredictor,
  computeJitterAndAcceleration,
  computeWeightedLinearRegression,
} from '../network/predictor';

describe('NetworkPredictor & 15-Second Predictive State Machine', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('simulates the 45s train tunnel curve and predicts degradation while RTT < 450ms and >= 10s before blackout', async () => {
    vi.useFakeTimers();

    const simulator = new ChaosSimulator({
      initialProfile: 'TRAIN_TUNNEL_45S',
      offlineFailureDelayMs: 250,
    });
    const transitions: Array<{ tSec: number; snapshot: PredictionSnapshot }> = [];
    const timeline: Array<{ tSec: number; snapshot: PredictionSnapshot }> = [];
    const journeyStart = Date.now();

    const predictor = new NetworkPredictor({
      simulator,
      probeIntervalMs: 1500,
      probeTimeoutMs: 1200,
      onStateChange: (next) => {
        transitions.push({
          tSec: (next.updatedAt - journeyStart) / 1000,
          snapshot: next,
        });
      },
      onUpdate: (snap) => {
        timeline.push({
          tSec: (snap.updatedAt - journeyStart) / 1000,
          snapshot: snap,
        });
      },
    });

    predictor.start(true);
    // Run the full 45-second tunnel journey in 1.5s steps (and tiny margin at end)
    for (let elapsed = 0; elapsed <= 45_500; elapsed += 1500) {
      await vi.advanceTimersByTimeAsync(1500);
    }
    predictor.stop();

    // Every emitted snapshot satisfies shared Zod schema
    for (const entry of timeline) {
      expect(() => PredictionSnapshotSchema.parse(entry.snapshot)).not.toThrow();
      expect(entry.snapshot.windowSize).toBeLessThanOrEqual(8);
    }

    // Never false-triggers during 0-10s healthy 5G phase
    const earlyAlerts = transitions.filter(
      (tr) => tr.snapshot.state !== 'HEALTHY' && tr.tSec < 10,
    );
    expect(earlyAlerts).toEqual([]);

    // Must enter PREDICTED_DEGRADATION while RTT < 450ms AND >= 10s before tunnel blackout (25.0s)
    const firstWarning = transitions.find(
      (tr) => tr.snapshot.state === 'PREDICTED_DEGRADATION' && tr.tSec >= 10 && tr.tSec < 25,
    );
    expect(firstWarning).toBeDefined();
    expect(firstWarning!.snapshot.rttMs).toBeLessThan(450);
    expect(firstWarning!.tSec).toBeLessThanOrEqual(15.0);
    expect(25.0 - firstWarning!.tSec).toBeGreaterThanOrEqual(10.0);
    expect(firstWarning!.snapshot.predictedDegradeInSec).not.toBeNull();
    expect(firstWarning!.snapshot.predictedDegradeInSec!).toBeLessThanOrEqual(15);
    expect(firstWarning!.snapshot.slopeMsPerSec).toBeGreaterThan(20);

    // Must transition into OFFLINE_FIRST during the 25-37s tunnel blackout
    const offlineTransition = transitions.find(
      (tr) => tr.snapshot.state === 'OFFLINE_FIRST' && tr.tSec >= 25 && tr.tSec < 37,
    );
    expect(offlineTransition).toBeDefined();

    // Must stay OFFLINE_FIRST without flickering inside the tunnel (28s - 37s)
    const insideTunnelSnapshots = timeline.filter((e) => e.tSec >= 28 && e.tSec < 37);
    expect(insideTunnelSnapshots.length).toBeGreaterThan(3);
    expect(insideTunnelSnapshots.every((e) => e.snapshot.state === 'OFFLINE_FIRST')).toBe(true);

    // Must recover cleanly after 37s tunnel exit via PREDICTED_DEGRADATION -> HEALTHY
    const recoveredHealthy = transitions.find(
      (tr) => tr.snapshot.state === 'HEALTHY' && tr.tSec >= 37,
    );
    expect(recoveredHealthy).toBeDefined();
    expect(predictor.getSnapshot().state).toBe('HEALTHY');
  });

  it('triggers PREDICTED_DEGRADATION purely from RTT linear regression even without NetworkInformation downlinkMbps', () => {
    const offsets = [0, 0.3, 0.6, 0.9, 1.2];

    for (const offset of offsets) {
      const predictor = new NetworkPredictor();
      let warningAtSec: number | null = null;
      let warningRtt: number | null = null;

      for (let t = offset; t <= 25; t += 1.5) {
        const cond = evaluateTrainTunnelJourney(t);
        const snap = predictor.ingestSample({
          timestamp: Math.round((t + cond.effectiveRttMs / 1000) * 1000),
          rttMs: cond.effectiveRttMs,
          ok: !cond.offline,
          downlinkMbps: null, // Simulate browsers lacking navigator.connection.downlink
          effectiveType: null,
        });

        if (warningAtSec === null && snap.state === 'PREDICTED_DEGRADATION') {
          warningAtSec = snap.updatedAt / 1000;
          warningRtt = snap.rttMs;
        }
      }

      expect(warningAtSec).not.toBeNull();
      expect(warningRtt!).toBeLessThan(450);
      expect(25.0 - warningAtSec!).toBeGreaterThanOrEqual(9.9);
      expect(warningAtSec!).toBeLessThanOrEqual(15.1);
    }
  });

  it('resists single RTT spikes and isolated packet drops without flickering', () => {
    const predictor = new NetworkPredictor();
    let ts = 1000;

    // Warm up 6 healthy 45ms samples
    for (let i = 0; i < 6; i++) {
      ts += 1500;
      const snap = predictor.ingestSample({
        timestamp: ts,
        rttMs: 45,
        ok: true,
        downlinkMbps: 25,
        effectiveType: '4g',
      });
      expect(snap.state).toBe('HEALTHY');
    }

    // One isolated packet loss must NOT jump straight to OFFLINE_FIRST
    ts += 1500;
    const singleDrop = predictor.ingestSample({
      timestamp: ts,
      rttMs: 250,
      ok: false,
      downlinkMbps: 25,
      effectiveType: '4g',
    });
    expect(singleDrop.consecutiveFailures).toBe(1);
    expect(singleDrop.state).toBe('HEALTHY');

    // Recovery ping + one single momentary 210ms jitter blip followed by normal 45ms
    ts += 1500;
    expect(
      predictor.ingestSample({
        timestamp: ts,
        rttMs: 210,
        ok: true,
        downlinkMbps: 25,
        effectiveType: '4g',
      }).state,
    ).toBe('HEALTHY');

    ts += 1500;
    expect(
      predictor.ingestSample({
        timestamp: ts,
        rttMs: 45,
        ok: true,
        downlinkMbps: 25,
        effectiveType: '4g',
      }).state,
    ).toBe('HEALTHY');
  });

  it('applies exit hysteresis so jitter around 210-260ms and 1 recovery packet do not flicker', () => {
    const predictor = new NetworkPredictor();
    let ts = 0;

    // Drive into PREDICTED_DEGRADATION via climbing 3G ramp
    const rampRtts = [60, 120, 210, 310, 410];
    for (const rtt of rampRtts) {
      ts += 1500;
      predictor.ingestSample({
        timestamp: ts,
        rttMs: rtt,
        ok: true,
        downlinkMbps: 2.5,
        effectiveType: '3g',
      });
    }
    expect(predictor.getSnapshot().state).toBe('PREDICTED_DEGRADATION');

    // Oscillating RTT near hysteresis band (215ms / 240ms) keeps PREDICTED_DEGRADATION (exit needs <200ms x3)
    for (const rtt of [215, 240, 210, 235]) {
      ts += 1500;
      const snap = predictor.ingestSample({
        timestamp: ts,
        rttMs: rtt,
        ok: true,
        downlinkMbps: 2.5,
        effectiveType: '3g',
      });
      expect(snap.state).toBe('PREDICTED_DEGRADATION');
    }

    // Drive into OFFLINE_FIRST with 2 consecutive failures
    ts += 1500;
    predictor.ingestSample({ timestamp: ts, rttMs: 900, ok: false, downlinkMbps: 0, effectiveType: 'offline' });
    ts += 1500;
    const offlineSnap = predictor.ingestSample({
      timestamp: ts,
      rttMs: 900,
      ok: false,
      downlinkMbps: 0,
      effectiveType: 'offline',
    });
    expect(offlineSnap.state).toBe('OFFLINE_FIRST');

    // A single lucky packet stays OFFLINE_FIRST (hysteresis >= 2 recovery probes)
    ts += 1500;
    const oneOk = predictor.ingestSample({
      timestamp: ts,
      rttMs: 55,
      ok: true,
      downlinkMbps: 15,
      effectiveType: '4g',
    });
    expect(oneOk.state).toBe('OFFLINE_FIRST');

    // Second good packet steps cautiously to PREDICTED_DEGRADATION
    ts += 1500;
    const twoOk = predictor.ingestSample({
      timestamp: ts,
      rttMs: 55,
      ok: true,
      downlinkMbps: 15,
      effectiveType: '4g',
    });
    expect(twoOk.state).toBe('PREDICTED_DEGRADATION');

    // Third consecutive clean healthy packet returns cleanly to HEALTHY
    ts += 1500;
    const threeOk = predictor.ingestSample({
      timestamp: ts,
      rttMs: 55,
      ok: true,
      downlinkMbps: 20,
      effectiveType: '4g',
    });
    expect(threeOk.state).toBe('HEALTHY');
  });

  it('transitions across manual ChaosSimulator presets and navigator.onLine = false', async () => {
    vi.useFakeTimers();
    let onlineFlag = true;
    const simulator = new ChaosSimulator({
      initialProfile: '5G',
      offlineFailureDelayMs: 200,
    });

    const predictor = new NetworkPredictor({
      simulator,
      probeIntervalMs: 1500,
      isOnline: () => onlineFlag,
    });

    for (let i = 0; i < 4; i++) {
      const p = predictor.probeOnce();
      await vi.advanceTimersByTimeAsync(1500);
      await p;
    }
    expect(predictor.getSnapshot().state).toBe('HEALTHY');

    // Manual Degrading 3G preset leads into PREDICTED_DEGRADATION
    simulator.setProfile('DEGRADING_3G');
    for (let i = 0; i < 5; i++) {
      const p = predictor.probeOnce();
      await vi.advanceTimersByTimeAsync(1500);
      await p;
    }
    expect(predictor.getSnapshot().state).toBe('PREDICTED_DEGRADATION');

    // Manual Tunnel Offline triggers OFFLINE_FIRST within 2 probes
    simulator.setProfile('TUNNEL_OFFLINE');
    for (let i = 0; i < 2; i++) {
      const p = predictor.probeOnce();
      await vi.advanceTimersByTimeAsync(1500);
      await p;
    }
    expect(predictor.getSnapshot().state).toBe('OFFLINE_FIRST');

    // Switch back to 5G recovers via hysteresis, then navigator.onLine = false drops immediately
    simulator.setProfile('5G');
    for (let i = 0; i < 3; i++) {
      const p = predictor.probeOnce();
      await vi.advanceTimersByTimeAsync(1500);
      await p;
    }
    expect(predictor.getSnapshot().state).toBe('HEALTHY');

    onlineFlag = false;
    const offlineByNav = predictor.ingestSample({
      timestamp: Date.now(),
      rttMs: 50,
      ok: true,
      downlinkMbps: 20,
      effectiveType: '4g',
    });
    expect(offlineByNav.state).toBe('OFFLINE_FIRST');
    expect(offlineByNav.predictedDegradeInSec).toBe(0);
  });

  it('computes accurate linear regression slope and detrended jitter acceleration', () => {
    const perfectRamp = [0, 1.5, 3, 4.5, 6].map((tSec) => ({
      tSec,
      value: 100 + 60 * tSec,
    }));
    const reg = computeWeightedLinearRegression(perfectRamp);
    expect(reg.slopePerSec).toBeCloseTo(60, 5);
    expect(reg.fittedLast).toBeCloseTo(460, 5);

    const increasingJitterSamples: ProbeSample[] = [
      { timestamp: 0, rttMs: 50, ok: true, downlinkMbps: 10, effectiveType: '4g' },
      { timestamp: 1500, rttMs: 52, ok: true, downlinkMbps: 10, effectiveType: '4g' },
      { timestamp: 3000, rttMs: 48, ok: true, downlinkMbps: 10, effectiveType: '4g' },
      { timestamp: 4500, rttMs: 75, ok: true, downlinkMbps: 10, effectiveType: '4g' },
      { timestamp: 6000, rttMs: 30, ok: true, downlinkMbps: 10, effectiveType: '4g' },
      { timestamp: 7500, rttMs: 110, ok: true, downlinkMbps: 10, effectiveType: '4g' },
    ];
    const jitterStats = computeJitterAndAcceleration(increasingJitterSamples);
    expect(jitterStats.jitterMs).toBeGreaterThan(15);
    expect(jitterStats.jitterAcceleration).toBeGreaterThan(0);
  });
});
