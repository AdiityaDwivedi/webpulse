import {
  PredictionSnapshotSchema,
  ProbeSampleSchema,
  type NetworkState,
  type PredictionSnapshot,
  type ProbeSample,
} from '@webpulse/shared';
import { ChaosSimulator, readNavigatorConnection } from './chaosSimulator';
import { resolveApiUrl } from './apiUrl';

export interface LinearRegressionResult {
  slopePerSec: number;
  intercept: number;
  fittedLast: number;
  residuals: number[];
}

export interface ProbeMeasurement {
  timestamp?: number;
  rttMs: number;
  ok: boolean;
  downlinkMbps?: number | null;
  effectiveType?: string | null;
}

export interface PredictorOptions {
  windowSize?: number;
  probeIntervalMs?: number;
  probeTimeoutMs?: number;
  predictionHorizonSec?: number;
  healthyRttThresholdMs?: number;
  healthyExitRttThresholdMs?: number;
  usableRttMaxMs?: number;
  offlineRttThresholdMs?: number;
  minSlopeMsPerSec?: number;
  healthyExitSlopeMsPerSec?: number;
  degradeDownlinkMbps?: number;
  recoveryDownlinkMbps?: number;
  regressionDecayTauSec?: number;
  consecutiveFailuresOfflineThreshold?: number;
  offlineExitConsecutiveProbes?: number;
  healthyRecoveryConsecutiveProbes?: number;
  probeUrl?: string;
  simulator?: ChaosSimulator;
  probeFn?: (signal: AbortSignal) => Promise<ProbeMeasurement>;
  isOnline?: () => boolean;
  now?: () => number;
  onStateChange?: (next: PredictionSnapshot, prev: PredictionSnapshot) => void;
  onUpdate?: (snapshot: PredictionSnapshot) => void;
}

const DEFAULT_WINDOW_SIZE = 8;
const DEFAULT_PROBE_INTERVAL_MS = 1500;
const DEFAULT_PROBE_TIMEOUT_MS = 1200;
const DEFAULT_PREDICTION_HORIZON_SEC = 15;
const DEFAULT_HEALTHY_RTT_MS = 250;
const DEFAULT_HEALTHY_EXIT_RTT_MS = 200;
const DEFAULT_USABLE_RTT_MAX_MS = 550;
const DEFAULT_OFFLINE_RTT_MS = 1000;
const DEFAULT_MIN_SLOPE_MS_PER_SEC = 20;
const DEFAULT_HEALTHY_EXIT_SLOPE_MS_PER_SEC = 12;
const DEFAULT_DEGRADE_DOWNLINK_MBPS = 0.3;
const DEFAULT_RECOVERY_DOWNLINK_MBPS = 0.4;
const DEFAULT_REGRESSION_DECAY_TAU_SEC = 1.2;
const DEFAULT_CONSECUTIVE_FAILURES_OFFLINE = 2;
const DEFAULT_OFFLINE_EXIT_CONSECUTIVE = 2;
const DEFAULT_HEALTHY_RECOVERY_CONSECUTIVE = 3;
const MAX_REPORTED_PREDICTION_SEC = 120;

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Exponentially weighted least-squares (EWLS) linear regression over time-indexed samples.
 * Giving higher weight to recent samples within the 8-probe sliding window detects
 * sudden tunnel-approach ramps promptly without losing noise smoothing.
 */
export function computeWeightedLinearRegression(
  points: ReadonlyArray<{ tSec: number; value: number }>,
  tauSec = DEFAULT_REGRESSION_DECAY_TAU_SEC,
): LinearRegressionResult {
  const count = points.length;
  if (count === 0) {
    return { slopePerSec: 0, intercept: 0, fittedLast: 0, residuals: [] };
  }

  const lastPoint = points[count - 1];
  if (!lastPoint || count === 1) {
    const val = lastPoint ? lastPoint.value : 0;
    return { slopePerSec: 0, intercept: val, fittedLast: val, residuals: [0] };
  }

  const tNow = lastPoint.tSec;
  const safeTau = Math.max(0.1, tauSec);
  let weightSum = 0;
  let weightedX = 0;
  let weightedY = 0;
  const weights: number[] = [];

  for (let i = 0; i < count; i++) {
    const pt = points[i];
    if (!pt) continue;
    const ageSec = Math.max(0, tNow - pt.tSec);
    const w = Math.exp(-ageSec / safeTau);
    weights.push(w);
    weightSum += w;
    weightedX += w * pt.tSec;
    weightedY += w * pt.value;
  }

  if (weightSum <= 0) {
    return { slopePerSec: 0, intercept: lastPoint.value, fittedLast: lastPoint.value, residuals: [] };
  }

  const xBar = weightedX / weightSum;
  const yBar = weightedY / weightSum;

  let numerator = 0;
  let denominator = 0;
  for (let i = 0; i < count; i++) {
    const pt = points[i];
    const w = weights[i];
    if (!pt || w === undefined) continue;
    const dx = pt.tSec - xBar;
    numerator += w * dx * (pt.value - yBar);
    denominator += w * dx * dx;
  }

  const spanSec = tNow - (points[0]?.tSec ?? tNow);
  const slopePerSec =
    denominator > 1e-6 && spanSec >= 0.2 ? numerator / denominator : 0;
  const intercept = yBar - slopePerSec * xBar;
  const fittedLast = intercept + slopePerSec * tNow;

  const residuals: number[] = [];
  for (let i = 0; i < count; i++) {
    const pt = points[i];
    if (!pt) continue;
    residuals.push(pt.value - (intercept + slopePerSec * pt.tSec));
  }

  return { slopePerSec, intercept, fittedLast, residuals };
}

/**
 * Computes detrended RFC-3550-style inter-packet delay variation (jitter in ms)
 * and jitter acceleration (d(jitter)/dt in ms/sec) across successful probes.
 */
export function computeJitterAndAcceleration(
  okSamples: readonly ProbeSample[],
  trendSlopeMsPerSec?: number,
): { jitterMs: number; jitterAcceleration: number } {
  if (okSamples.length < 2) {
    return { jitterMs: 0, jitterAcceleration: 0 };
  }

  const firstTs = okSamples[0]?.timestamp ?? 0;
  let slope = trendSlopeMsPerSec;
  if (slope === undefined) {
    const points = okSamples.map((s) => ({
      tSec: (s.timestamp - firstTs) / 1000,
      value: s.rttMs,
    }));
    slope = computeWeightedLinearRegression(points).slopePerSec;
  }

  let squaredSum = 0;
  const ipdvPoints: Array<{ tSec: number; value: number }> = [];
  for (let i = 1; i < okSamples.length; i++) {
    const prev = okSamples[i - 1];
    const curr = okSamples[i];
    if (!prev || !curr) continue;
    const dtSec = Math.max(0, (curr.timestamp - prev.timestamp) / 1000);
    const detrendedDelta = Math.abs(curr.rttMs - prev.rttMs - slope * dtSec);
    squaredSum += detrendedDelta * detrendedDelta;
    ipdvPoints.push({
      tSec: (curr.timestamp - firstTs) / 1000,
      value: detrendedDelta,
    });
  }

  if (ipdvPoints.length === 0) {
    return { jitterMs: 0, jitterAcceleration: 0 };
  }

  const jitterMs = Math.sqrt(squaredSum / ipdvPoints.length);
  const accelReg =
    ipdvPoints.length >= 3
      ? computeWeightedLinearRegression(ipdvPoints)
      : { slopePerSec: 0 };

  return {
    jitterMs: round2(Math.max(0, jitterMs)),
    jitterAcceleration: round2(accelReg.slopePerSec),
  };
}

/**
 * 15-Second Predictive Network State Machine.
 * Maintains an 8-probe sliding window, runs EWLS regression on RTT and downlink,
 * tracks jitter acceleration, and applies asymmetric hysteresis across:
 *   HEALTHY -> PREDICTED_DEGRADATION -> OFFLINE_FIRST
 */
export class NetworkPredictor {
  private readonly windowSize: number;
  private readonly probeIntervalMs: number;
  private readonly probeTimeoutMs: number;
  private readonly predictionHorizonSec: number;
  private readonly healthyRttThresholdMs: number;
  private readonly healthyExitRttThresholdMs: number;
  private readonly usableRttMaxMs: number;
  private readonly offlineRttThresholdMs: number;
  private readonly minSlopeMsPerSec: number;
  private readonly healthyExitSlopeMsPerSec: number;
  private readonly degradeDownlinkMbps: number;
  private readonly recoveryDownlinkMbps: number;
  private readonly regressionDecayTauSec: number;
  private readonly consecutiveFailuresOfflineThreshold: number;
  private readonly offlineExitConsecutiveProbes: number;
  private readonly healthyRecoveryConsecutiveProbes: number;
  private readonly probeUrl: string;
  private readonly simulator?: ChaosSimulator;
  private readonly probeFn?: (signal: AbortSignal) => Promise<ProbeMeasurement>;
  private readonly isOnline: () => boolean;
  private readonly now: () => number;

  private readonly stateChangeListeners = new Set<
    (next: PredictionSnapshot, prev: PredictionSnapshot) => void
  >();
  private readonly updateListeners = new Set<(snapshot: PredictionSnapshot) => void>();

  private samples: ProbeSample[] = [];
  private snapshot: PredictionSnapshot;
  private consecutiveFailures = 0;
  private offlineRecoveryStreak = 0;
  private healthyRecoveryStreak = 0;

  private timerId: ReturnType<typeof setInterval> | null = null;
  private inFlightAbort: AbortController | null = null;
  private probeInFlight = false;
  private probeGeneration = 0;

  constructor(options: PredictorOptions = {}) {
    this.windowSize = options.windowSize ?? DEFAULT_WINDOW_SIZE;
    this.probeIntervalMs = options.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS;
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.predictionHorizonSec =
      options.predictionHorizonSec ?? DEFAULT_PREDICTION_HORIZON_SEC;
    this.healthyRttThresholdMs =
      options.healthyRttThresholdMs ?? DEFAULT_HEALTHY_RTT_MS;
    this.healthyExitRttThresholdMs =
      options.healthyExitRttThresholdMs ?? DEFAULT_HEALTHY_EXIT_RTT_MS;
    this.usableRttMaxMs = options.usableRttMaxMs ?? DEFAULT_USABLE_RTT_MAX_MS;
    this.offlineRttThresholdMs =
      options.offlineRttThresholdMs ?? DEFAULT_OFFLINE_RTT_MS;
    this.minSlopeMsPerSec = options.minSlopeMsPerSec ?? DEFAULT_MIN_SLOPE_MS_PER_SEC;
    this.healthyExitSlopeMsPerSec =
      options.healthyExitSlopeMsPerSec ?? DEFAULT_HEALTHY_EXIT_SLOPE_MS_PER_SEC;
    this.degradeDownlinkMbps =
      options.degradeDownlinkMbps ?? DEFAULT_DEGRADE_DOWNLINK_MBPS;
    this.recoveryDownlinkMbps =
      options.recoveryDownlinkMbps ?? DEFAULT_RECOVERY_DOWNLINK_MBPS;
    this.regressionDecayTauSec =
      options.regressionDecayTauSec ?? DEFAULT_REGRESSION_DECAY_TAU_SEC;
    this.consecutiveFailuresOfflineThreshold =
      options.consecutiveFailuresOfflineThreshold ??
      DEFAULT_CONSECUTIVE_FAILURES_OFFLINE;
    this.offlineExitConsecutiveProbes =
      options.offlineExitConsecutiveProbes ?? DEFAULT_OFFLINE_EXIT_CONSECUTIVE;
    this.healthyRecoveryConsecutiveProbes =
      options.healthyRecoveryConsecutiveProbes ?? DEFAULT_HEALTHY_RECOVERY_CONSECUTIVE;
    this.probeUrl = resolveApiUrl(options.probeUrl ?? '/api/health');
    this.simulator = options.simulator;
    this.probeFn = options.probeFn;
    this.isOnline =
      options.isOnline ?? (() => readNavigatorConnection().online);
    this.now = options.now ?? (() => Date.now());

    if (options.onStateChange) {
      this.stateChangeListeners.add(options.onStateChange);
    }
    if (options.onUpdate) {
      this.updateListeners.add(options.onUpdate);
    }

    const nav = readNavigatorConnection();
    const initialState: NetworkState = this.isOnline() ? 'HEALTHY' : 'OFFLINE_FIRST';
    this.snapshot = PredictionSnapshotSchema.parse({
      state: initialState,
      rttMs: 0,
      slopeMsPerSec: 0,
      jitterMs: 0,
      jitterAcceleration: 0,
      predictedDegradeInSec: initialState === 'OFFLINE_FIRST' ? 0 : null,
      consecutiveFailures: 0,
      downlinkMbps: nav.downlinkMbps,
      effectiveType: nav.effectiveType,
      windowSize: 0,
      updatedAt: this.now(),
    });
  }

  getSnapshot(): PredictionSnapshot {
    return this.snapshot;
  }

  getPredictedSecondsToDegradation(): number | null {
    return this.snapshot.predictedDegradeInSec;
  }

  getSamples(): readonly ProbeSample[] {
    return this.samples;
  }

  isRunning(): boolean {
    return this.timerId !== null;
  }

  subscribe(listener: (snapshot: PredictionSnapshot) => void): () => void {
    this.updateListeners.add(listener);
    return () => {
      this.updateListeners.delete(listener);
    };
  }

  subscribeStateChange(
    listener: (next: PredictionSnapshot, prev: PredictionSnapshot) => void,
  ): () => void {
    this.stateChangeListeners.add(listener);
    return () => {
      this.stateChangeListeners.delete(listener);
    };
  }

  reset(): void {
    this.stop();
    this.samples = [];
    this.consecutiveFailures = 0;
    this.offlineRecoveryStreak = 0;
    this.healthyRecoveryStreak = 0;
    const nav = readNavigatorConnection();
    const state: NetworkState = this.isOnline() ? 'HEALTHY' : 'OFFLINE_FIRST';
    this.snapshot = PredictionSnapshotSchema.parse({
      state,
      rttMs: 0,
      slopeMsPerSec: 0,
      jitterMs: 0,
      jitterAcceleration: 0,
      predictedDegradeInSec: state === 'OFFLINE_FIRST' ? 0 : null,
      consecutiveFailures: 0,
      downlinkMbps: nav.downlinkMbps,
      effectiveType: nav.effectiveType,
      windowSize: 0,
      updatedAt: this.now(),
    });
  }

  start(probeImmediately = true): void {
    if (this.timerId !== null) {
      return;
    }
    if (probeImmediately) {
      void this.probeOnce();
    }
    this.timerId = setInterval(() => {
      void this.probeOnce();
    }, this.probeIntervalMs);
  }

  stop(): void {
    this.probeGeneration += 1;
    if (this.timerId !== null) {
      clearInterval(this.timerId);
      this.timerId = null;
    }
    if (this.inFlightAbort) {
      this.inFlightAbort.abort();
      this.inFlightAbort = null;
    }
    this.probeInFlight = false;
  }

  async probeOnce(): Promise<PredictionSnapshot> {
    if (this.probeInFlight) {
      return this.snapshot;
    }
    this.probeInFlight = true;
    const generation = this.probeGeneration;
    const controller = new AbortController();
    this.inFlightAbort = controller;
    const timeoutId = setTimeout(() => {
      controller.abort(new DOMException('Probe timeout exceeded', 'TimeoutError'));
    }, this.probeTimeoutMs);

    const startedAt = this.now();
    try {
      const measurement = await this.executeProbe(controller.signal);
      if (generation !== this.probeGeneration || controller.signal.aborted) {
        return this.snapshot;
      }
      const sample = ProbeSampleSchema.parse({
        timestamp: measurement.timestamp ?? this.now(),
        rttMs: measurement.rttMs,
        ok: measurement.ok,
        downlinkMbps:
          measurement.downlinkMbps !== undefined
            ? measurement.downlinkMbps
            : readNavigatorConnection().downlinkMbps,
        effectiveType:
          measurement.effectiveType !== undefined
            ? measurement.effectiveType
            : readNavigatorConnection().effectiveType,
      });
      return this.ingestSample(sample);
    } catch {
      if (generation !== this.probeGeneration) {
        return this.snapshot;
      }
      const elapsed = Math.max(0, round1(this.now() - startedAt));
      const cond = this.simulator?.getCurrentCondition();
      const nav = readNavigatorConnection();
      const sample = ProbeSampleSchema.parse({
        timestamp: this.now(),
        rttMs: elapsed,
        ok: false,
        downlinkMbps: cond ? cond.downlinkMbps : nav.downlinkMbps,
        effectiveType: cond ? cond.effectiveType : nav.effectiveType,
      });
      return this.ingestSample(sample);
    } finally {
      clearTimeout(timeoutId);
      if (this.inFlightAbort === controller) {
        this.inFlightAbort = null;
      }
      this.probeInFlight = false;
    }
  }

  private async executeProbe(signal: AbortSignal): Promise<ProbeMeasurement> {
    if (this.probeFn) {
      return this.probeFn(signal);
    }
    if (this.simulator) {
      const res = await this.simulator.probe(this.probeUrl, { signal });
      return {
        timestamp: res.sample.timestamp,
        rttMs: res.rttMs,
        ok: res.ok,
        downlinkMbps: res.condition.downlinkMbps,
        effectiveType: res.condition.effectiveType,
      };
    }

    const startedAt = this.now();
    const res = await globalThis.fetch(this.probeUrl, {
      method: 'GET',
      cache: 'no-store',
      signal,
    });
    const rttMs = Math.max(0, round1(this.now() - startedAt));
    const nav = readNavigatorConnection();
    return {
      timestamp: this.now(),
      rttMs,
      ok: res.ok,
      downlinkMbps: nav.downlinkMbps,
      effectiveType: nav.effectiveType,
    };
  }

  /**
   * Feeds a probe sample into the 8-probe sliding window and advances the state machine.
   */
  ingestSample(rawSample: ProbeSample): PredictionSnapshot {
    const sample = ProbeSampleSchema.parse(rawSample);
    this.samples.push(sample);
    if (this.samples.length > this.windowSize) {
      this.samples.shift();
    }

    const prevSnapshot = this.snapshot;
    const online = this.isOnline();

    if (sample.ok) {
      this.consecutiveFailures = 0;
    } else {
      this.consecutiveFailures += 1;
    }

    const okSamples = this.samples.filter((s) => s.ok);
    const firstOkTs = okSamples[0]?.timestamp ?? sample.timestamp;
    const rttPoints = okSamples.map((s) => ({
      tSec: (s.timestamp - firstOkTs) / 1000,
      value: s.rttMs,
    }));

    const rttReg = computeWeightedLinearRegression(rttPoints, this.regressionDecayTauSec);
    const slopeMsPerSec = round2(rttReg.slopePerSec);
    const { jitterMs, jitterAcceleration } = computeJitterAndAcceleration(
      okSamples,
      rttReg.slopePerSec,
    );

    const lastOkSample = okSamples[okSamples.length - 1];
    const currentRttMs = sample.ok
      ? sample.rttMs
      : lastOkSample
        ? Math.max(sample.rttMs, lastOkSample.rttMs)
        : Math.max(sample.rttMs, this.offlineRttThresholdMs);

    const downlinkProjectedSec = this.projectDownlinkDegradation(okSamples);
    const rttProjectedSec =
      slopeMsPerSec > this.minSlopeMsPerSec && currentRttMs < this.offlineRttThresholdMs
        ? Math.max(0, (this.offlineRttThresholdMs - currentRttMs) / slopeMsPerSec)
        : null;

    let predictedDegradeInSec: number | null = null;
    if (rttProjectedSec !== null && rttProjectedSec <= MAX_REPORTED_PREDICTION_SEC) {
      predictedDegradeInSec = round1(rttProjectedSec);
    }
    if (
      downlinkProjectedSec !== null &&
      downlinkProjectedSec <= MAX_REPORTED_PREDICTION_SEC &&
      (predictedDegradeInSec === null || downlinkProjectedSec < predictedDegradeInSec)
    ) {
      predictedDegradeInSec = round1(downlinkProjectedSec);
    }

    const meetsHealthyExit =
      online &&
      sample.ok &&
      sample.rttMs < this.healthyExitRttThresholdMs &&
      slopeMsPerSec <= this.healthyExitSlopeMsPerSec &&
      (sample.downlinkMbps === null || sample.downlinkMbps >= this.recoveryDownlinkMbps);

    if (meetsHealthyExit) {
      this.healthyRecoveryStreak += 1;
    } else {
      this.healthyRecoveryStreak = 0;
    }

    if (online && sample.ok && sample.rttMs < this.offlineRttThresholdMs) {
      this.offlineRecoveryStreak += 1;
    } else {
      this.offlineRecoveryStreak = 0;
    }

    const risingConfirmed = this.hasConfirmedRttRise(okSamples);
    const predictionTriggered =
      okSamples.length >= 3 &&
      predictedDegradeInSec !== null &&
      predictedDegradeInSec <= this.predictionHorizonSec &&
      currentRttMs < this.usableRttMaxMs &&
      (risingConfirmed || downlinkProjectedSec !== null);

    const downlinkAlreadyLow =
      sample.downlinkMbps !== null && sample.downlinkMbps < this.degradeDownlinkMbps;

    const sustainedElevatedRtt =
      rttReg.fittedLast >= this.healthyRttThresholdMs ||
      (okSamples.length >= 2 &&
        (okSamples[okSamples.length - 1]?.rttMs ?? 0) >= this.healthyRttThresholdMs &&
        (okSamples[okSamples.length - 2]?.rttMs ?? 0) >= this.healthyRttThresholdMs);

    const isOfflineNow =
      !online ||
      this.consecutiveFailures >= this.consecutiveFailuresOfflineThreshold ||
      (sample.ok && sample.rttMs >= this.offlineRttThresholdMs);

    let nextState: NetworkState = prevSnapshot.state;

    if (isOfflineNow) {
      nextState = 'OFFLINE_FIRST';
      predictedDegradeInSec = 0;
    } else if (prevSnapshot.state === 'OFFLINE_FIRST') {
      if (this.offlineRecoveryStreak >= this.offlineExitConsecutiveProbes) {
        nextState =
          this.healthyRecoveryStreak >= this.healthyRecoveryConsecutiveProbes
            ? 'HEALTHY'
            : 'PREDICTED_DEGRADATION';
      } else {
        nextState = 'OFFLINE_FIRST';
        predictedDegradeInSec = 0;
      }
    } else if (prevSnapshot.state === 'PREDICTED_DEGRADATION') {
      if (this.healthyRecoveryStreak >= this.healthyRecoveryConsecutiveProbes) {
        nextState = 'HEALTHY';
      } else {
        nextState = 'PREDICTED_DEGRADATION';
      }
    } else {
      // Currently HEALTHY
      if (predictionTriggered || downlinkAlreadyLow || sustainedElevatedRtt) {
        nextState = 'PREDICTED_DEGRADATION';
      } else {
        nextState = 'HEALTHY';
      }
    }

    const nextSnapshot = PredictionSnapshotSchema.parse({
      state: nextState,
      rttMs: round1(currentRttMs),
      slopeMsPerSec,
      jitterMs,
      jitterAcceleration,
      predictedDegradeInSec:
        nextState === 'OFFLINE_FIRST' ? 0 : predictedDegradeInSec,
      consecutiveFailures: this.consecutiveFailures,
      downlinkMbps: sample.downlinkMbps,
      effectiveType: sample.effectiveType,
      windowSize: this.samples.length,
      updatedAt: sample.timestamp,
    });

    this.snapshot = nextSnapshot;

    if (nextSnapshot.state !== prevSnapshot.state) {
      for (const listener of this.stateChangeListeners) {
        listener(nextSnapshot, prevSnapshot);
      }
    }
    for (const listener of this.updateListeners) {
      listener(nextSnapshot);
    }

    return nextSnapshot;
  }

  private hasConfirmedRttRise(okSamples: readonly ProbeSample[]): boolean {
    if (okSamples.length < 3) {
      return false;
    }
    const latest = okSamples[okSamples.length - 1];
    const prev = okSamples[okSamples.length - 2];
    const prev2 = okSamples[okSamples.length - 3];
    if (!latest || !prev || !prev2) {
      return false;
    }
    return latest.rttMs > prev.rttMs && (prev.rttMs > prev2.rttMs + 8 || latest.rttMs >= 260);
  }

  private projectDownlinkDegradation(okSamples: readonly ProbeSample[]): number | null {
    const withDownlink = okSamples.filter(
      (s): s is ProbeSample & { downlinkMbps: number } => s.downlinkMbps !== null,
    );
    if (withDownlink.length < 3) {
      return null;
    }
    const latest = withDownlink[withDownlink.length - 1];
    if (!latest) {
      return null;
    }
    if (latest.downlinkMbps < this.degradeDownlinkMbps) {
      return 0;
    }
    const firstTs = withDownlink[0]?.timestamp ?? latest.timestamp;
    const points = withDownlink.map((s) => ({
      tSec: (s.timestamp - firstTs) / 1000,
      value: s.downlinkMbps,
    }));
    const reg = computeWeightedLinearRegression(points, this.regressionDecayTauSec);
    if (reg.slopePerSec >= -0.02) {
      return null;
    }
    const timeToThresholdSec =
      (latest.downlinkMbps - this.degradeDownlinkMbps) / Math.abs(reg.slopePerSec);
    return Math.max(0, timeToThresholdSec);
  }
}
