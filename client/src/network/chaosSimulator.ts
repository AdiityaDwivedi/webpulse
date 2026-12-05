import { ProbeSampleSchema, type ProbeSample } from '@webpulse/shared';
import { resolveApiFetchInput } from './apiUrl';

/**
 * Network profiles supported by the WebPulse Chaos Simulator.
 */
export type ChaosProfile =
  | 'REAL'
  | 'TRAIN_TUNNEL_45S'
  | '5G'
  | 'DEGRADING_3G'
  | 'TUNNEL_OFFLINE';

/**
 * Distinct phases within the 45s Train Tunnel Journey or manual presets.
 */
export type TunnelJourneyPhase =
  | 'REAL'
  | 'HEALTHY_5G'
  | 'APPROACHING_TUNNEL'
  | 'INSIDE_TUNNEL'
  | 'EXITING_TUNNEL'
  | 'MANUAL_5G'
  | 'MANUAL_DEGRADING_3G'
  | 'MANUAL_OFFLINE';

export interface ChaosProfileInfo {
  id: ChaosProfile;
  label: string;
  description: string;
}

export const CHAOS_PROFILE_CATALOG: readonly ChaosProfileInfo[] = [
  {
    id: 'REAL',
    label: 'Real Network',
    description: 'Pass-through to the real browser network without injected latency or drops.',
  },
  {
    id: 'TRAIN_TUNNEL_45S',
    label: '45s Train Tunnel Journey',
    description: '10s 5G healthy -> 15s RTT ramp (60->950ms) + jitter -> 12s tunnel blackout -> 8s recovery.',
  },
  {
    id: '5G',
    label: '5G',
    description: 'Stable 45ms RTT, low jitter, 0% drop, high downlink (~32 Mbps).',
  },
  {
    id: 'DEGRADING_3G',
    label: 'Degrading 3G',
    description: 'Rising RTT + jitter with downlink throttling below 0.3 Mbps.',
  },
  {
    id: 'TUNNEL_OFFLINE',
    label: 'Tunnel Offline',
    description: '100% packet loss simulating complete subterranean signal loss.',
  },
] as const;

export const LIVE_NETWORK_PRESET_CATALOG: readonly ChaosProfileInfo[] =
  CHAOS_PROFILE_CATALOG.filter((item) => item.id !== 'TRAIN_TUNNEL_45S');

export interface SimulatedNetworkCondition {
  profile: ChaosProfile;
  phase: TunnelJourneyPhase;
  elapsedSec: number;
  rttMs: number;
  jitterMs: number;
  effectiveRttMs: number;
  packetLossRate: number;
  offline: boolean;
  downlinkMbps: number | null;
  effectiveType: string | null;
  journeyCompleted: boolean;
}

export interface ProbeResult {
  ok: boolean;
  status: number;
  rttMs: number;
  sample: ProbeSample;
  condition: SimulatedNetworkCondition;
}

export interface ChaosSimulatorOptions {
  initialProfile?: ChaosProfile;
  now?: () => number;
  baseFetch?: typeof fetch;
  loopJourney?: boolean;
  offlineFailureDelayMs?: number;
  syntheticProbeWhenSimulated?: boolean;
  shouldIntercept?: (url: string) => boolean;
  onConditionChange?: (condition: SimulatedNetworkCondition) => void;
}

interface NavigatorConnectionLike {
  downlink?: number;
  effectiveType?: string;
}

interface NavigatorWithConnection {
  onLine?: boolean;
  connection?: NavigatorConnectionLike;
  mozConnection?: NavigatorConnectionLike;
  webkitConnection?: NavigatorConnectionLike;
}

export const TRAIN_TUNNEL_DURATION_SEC = 45;

const DEFAULT_EXCLUDED_URL_FRAGMENTS = [
  '/@vite/',
  '/@react-refresh',
  '/__vite_ping',
  '/node_modules/',
  '.hot-update.',
] as const;

function defaultShouldIntercept(url: string): boolean {
  for (const fragment of DEFAULT_EXCLUDED_URL_FRAGMENTS) {
    if (url.includes(fragment)) {
      return false;
    }
  }
  return true;
}

function createAbortError(reason?: unknown): DOMException {
  if (reason instanceof DOMException && reason.name === 'AbortError') {
    return reason;
  }
  return new DOMException(
    typeof reason === 'string' && reason.length > 0 ? reason : 'The operation was aborted.',
    'AbortError',
  );
}

function extractUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return input.url;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Safely reads browser Network Information API and online status without using `any`.
 */
export function readNavigatorConnection(): {
  downlinkMbps: number | null;
  effectiveType: string | null;
  online: boolean;
} {
  if (typeof navigator === 'undefined') {
    return { downlinkMbps: null, effectiveType: null, online: true };
  }
  const nav = navigator as unknown as NavigatorWithConnection;
  const conn = nav.connection ?? nav.mozConnection ?? nav.webkitConnection;
  const downlinkMbps =
    conn && typeof conn.downlink === 'number' && Number.isFinite(conn.downlink)
      ? conn.downlink
      : null;
  const effectiveType =
    conn && typeof conn.effectiveType === 'string' ? conn.effectiveType : null;
  const online = typeof nav.onLine === 'boolean' ? nav.onLine : true;

  return { downlinkMbps, effectiveType, online };
}

function deterministicUnitWave(elapsedSec: number, seq: number): number {
  const phase = elapsedSec + seq * 0.13;
  return 0.65 * Math.sin(phase * 2.3) + 0.35 * Math.cos(phase * 3.7);
}

/**
 * Evaluates the deterministic 45-second Train Tunnel Journey at a given timestamp:
 * - 0-10s: 5G Healthy (45ms base RTT, 0% drop)
 * - 10-25s: Approaching Tunnel (linear RTT ramp 60 -> 950ms + rising jitter, fading downlink)
 * - 25-37s: Inside Tunnel (100% packet drop / offline)
 * - 37-45s: Exit Tunnel (recovery back to 55ms RTT, 0% drop)
 */
export function evaluateTrainTunnelJourney(
  rawElapsedSec: number,
  sampleSeq = 0,
  loop = false,
): SimulatedNetworkCondition {
  const clampedNonNeg = Math.max(0, rawElapsedSec);
  const journeyCompleted = !loop && clampedNonNeg >= TRAIN_TUNNEL_DURATION_SEC;
  const elapsedSec = loop ? clampedNonNeg % TRAIN_TUNNEL_DURATION_SEC : clampedNonNeg;

  if (elapsedSec < 10) {
    const wave = deterministicUnitWave(elapsedSec, sampleSeq);
    const jitterAmp = 2.5;
    const jitterMs = round1(jitterAmp * wave);
    const effectiveRttMs = round1(Math.max(15, 45 + jitterMs));
    return {
      profile: 'TRAIN_TUNNEL_45S',
      phase: 'HEALTHY_5G',
      elapsedSec: round2(elapsedSec),
      rttMs: 45,
      jitterMs: Math.abs(jitterMs),
      effectiveRttMs,
      packetLossRate: 0,
      offline: false,
      downlinkMbps: 15,
      effectiveType: '4g',
      journeyCompleted: false,
    };
  }

  if (elapsedSec < 25) {
    const progress = (elapsedSec - 10) / 15;
    const baseRtt = 60 + progress * (950 - 60);
    const jitterAmp = 4 + progress * 42;
    const wave = deterministicUnitWave(elapsedSec, sampleSeq);
    const jitterDelta = jitterAmp * wave;
    const effectiveRttMs = round1(Math.max(25, baseRtt + jitterDelta));
    const downlinkMbps = round2(Math.max(0.25, 15 - progress * (15 - 0.25)));
    const effectiveType = progress < 0.45 ? '4g' : progress < 0.85 ? '3g' : '2g';

    return {
      profile: 'TRAIN_TUNNEL_45S',
      phase: 'APPROACHING_TUNNEL',
      elapsedSec: round2(elapsedSec),
      rttMs: round1(baseRtt),
      jitterMs: round1(Math.abs(jitterDelta)),
      effectiveRttMs,
      packetLossRate: 0,
      offline: false,
      downlinkMbps,
      effectiveType,
      journeyCompleted: false,
    };
  }

  if (elapsedSec < 37) {
    return {
      profile: 'TRAIN_TUNNEL_45S',
      phase: 'INSIDE_TUNNEL',
      elapsedSec: round2(elapsedSec),
      rttMs: 1200,
      jitterMs: 0,
      effectiveRttMs: 1200,
      packetLossRate: 1,
      offline: true,
      downlinkMbps: 0,
      effectiveType: 'offline',
      journeyCompleted: false,
    };
  }

  const recoveryProgress = Math.min(1, (elapsedSec - 37) / 8);
  const settlingAmp = (1 - recoveryProgress) * 5;
  const jitterDelta = settlingAmp * deterministicUnitWave(elapsedSec, sampleSeq);
  const effectiveRttMs = round1(Math.max(20, 55 + jitterDelta));
  const downlinkMbps = round2(12 + recoveryProgress * 14);

  return {
    profile: 'TRAIN_TUNNEL_45S',
    phase: 'EXITING_TUNNEL',
    elapsedSec: round2(elapsedSec),
    rttMs: 55,
    jitterMs: round1(Math.abs(jitterDelta)),
    effectiveRttMs,
    packetLossRate: 0,
    offline: false,
    downlinkMbps,
    effectiveType: '4g',
    journeyCompleted,
  };
}

/**
 * Evaluates network physics for any ChaosSimulator profile deterministically.
 */
export function evaluateChaosCondition(
  profile: ChaosProfile,
  elapsedSec: number,
  sampleSeq = 0,
  loopJourney = false,
): SimulatedNetworkCondition {
  const safeElapsed = Math.max(0, elapsedSec);

  switch (profile) {
    case 'REAL': {
      const nav = readNavigatorConnection();
      return {
        profile: 'REAL',
        phase: 'REAL',
        elapsedSec: round2(safeElapsed),
        rttMs: 0,
        jitterMs: 0,
        effectiveRttMs: 0,
        packetLossRate: nav.online ? 0 : 1,
        offline: !nav.online,
        downlinkMbps: nav.downlinkMbps,
        effectiveType: nav.effectiveType,
        journeyCompleted: false,
      };
    }

    case 'TRAIN_TUNNEL_45S':
      return evaluateTrainTunnelJourney(safeElapsed, sampleSeq, loopJourney);

    case '5G': {
      const jitterDelta = 3 * deterministicUnitWave(safeElapsed, sampleSeq);
      return {
        profile: '5G',
        phase: 'MANUAL_5G',
        elapsedSec: round2(safeElapsed),
        rttMs: 45,
        jitterMs: round1(Math.abs(jitterDelta)),
        effectiveRttMs: round1(Math.max(15, 45 + jitterDelta)),
        packetLossRate: 0,
        offline: false,
        downlinkMbps: 32,
        effectiveType: '4g',
        journeyCompleted: false,
      };
    }

    case 'DEGRADING_3G': {
      // Deterministic climb from 110ms -> ~580ms over first 9.5s, then high-jitter throttled 3G
      const rampProgress = Math.min(1, safeElapsed / 9.5);
      const baseRtt = 110 + rampProgress * 450;
      const jitterAmp = 6 + rampProgress * 34;
      const jitterDelta = jitterAmp * deterministicUnitWave(safeElapsed, sampleSeq);
      const effectiveRttMs = round1(Math.max(80, Math.min(820, baseRtt + jitterDelta)));
      const downlinkMbps = round2(Math.max(0.2, 1.4 - rampProgress * 1.2));

      return {
        profile: 'DEGRADING_3G',
        phase: 'MANUAL_DEGRADING_3G',
        elapsedSec: round2(safeElapsed),
        rttMs: round1(baseRtt),
        jitterMs: round1(Math.abs(jitterDelta)),
        effectiveRttMs,
        packetLossRate: 0,
        offline: false,
        downlinkMbps,
        effectiveType: downlinkMbps < 0.3 ? '2g' : '3g',
        journeyCompleted: false,
      };
    }

    case 'TUNNEL_OFFLINE':
      return {
        profile: 'TUNNEL_OFFLINE',
        phase: 'MANUAL_OFFLINE',
        elapsedSec: round2(safeElapsed),
        rttMs: 1200,
        jitterMs: 0,
        effectiveRttMs: 1200,
        packetLossRate: 1,
        offline: true,
        downlinkMbps: 0,
        effectiveType: 'offline',
        journeyCompleted: false,
      };
  }
}

function delayWithAbort(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal.reason));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(createAbortError(signal?.reason));
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function deterministicPacketDropped(lossRate: number, seq: number): boolean {
  if (lossRate <= 0) return false;
  if (lossRate >= 1) return true;
  const hash = (Math.sin(seq * 12.9898) * 43758.5453) % 1;
  const fractional = hash - Math.floor(hash);
  return fractional < lossRate;
}

/**
 * Configurable fetch/probe chaos interceptor supporting Real Network Mode,
 * the deterministic 45-second Train Tunnel Journey, and manual presets.
 */
export class ChaosSimulator {
  private profile: ChaosProfile;
  private startedAtMs: number;
  private readonly now: () => number;
  private readonly baseFetch: typeof fetch;
  private readonly hasExplicitBaseFetch: boolean;
  private readonly loopJourney: boolean;
  private readonly offlineFailureDelayMs: number;
  private readonly syntheticProbeWhenSimulated: boolean;
  private readonly shouldIntercept: (url: string) => boolean;
  private readonly onConditionChange?: (condition: SimulatedNetworkCondition) => void;
  private sampleSeq = 0;
  private paused = false;
  private pausedElapsedSec = 0;
  private installed = false;
  private originalGlobalFetch: typeof fetch | null = null;
  private lastEmittedPhase: TunnelJourneyPhase | null = null;

  constructor(options: ChaosSimulatorOptions = {}) {
    this.profile = options.initialProfile ?? 'REAL';
    this.now = options.now ?? (() => Date.now());
    this.hasExplicitBaseFetch = typeof options.baseFetch === 'function';
    this.baseFetch =
      options.baseFetch ?? ((input, init) => globalThis.fetch(input, init));
    this.loopJourney = options.loopJourney ?? false;
    this.offlineFailureDelayMs = options.offlineFailureDelayMs ?? 250;
    this.syntheticProbeWhenSimulated = options.syntheticProbeWhenSimulated ?? true;
    this.shouldIntercept = options.shouldIntercept ?? defaultShouldIntercept;
    this.onConditionChange = options.onConditionChange;
    this.startedAtMs = this.now();
  }

  getProfile(): ChaosProfile {
    return this.profile;
  }

  setProfile(profile: ChaosProfile): void {
    this.profile = profile;
    this.startedAtMs = this.now();
    this.paused = false;
    this.pausedElapsedSec = 0;
    this.sampleSeq = 0;
    this.lastEmittedPhase = null;
    const cond = this.getCurrentCondition();
    this.lastEmittedPhase = cond.phase;
    this.onConditionChange?.(cond);
  }

  startJourney(): void {
    this.setProfile('TRAIN_TUNNEL_45S');
  }

  isPaused(): boolean {
    return this.paused;
  }

  pauseJourney(): void {
    if (this.paused) {
      return;
    }
    this.pausedElapsedSec = this.getElapsedSec();
    this.paused = true;
  }

  resumeJourney(): void {
    if (!this.paused) {
      return;
    }
    this.startedAtMs = this.now() - this.pausedElapsedSec * 1000;
    this.paused = false;
  }

  resetClock(): void {
    this.startedAtMs = this.now();
    this.pausedElapsedSec = 0;
    this.sampleSeq = 0;
  }

  getElapsedSec(): number {
    if (this.paused) {
      return this.pausedElapsedSec;
    }
    return Math.max(0, (this.now() - this.startedAtMs) / 1000);
  }

  getCurrentCondition(atElapsedSec?: number): SimulatedNetworkCondition {
    const elapsedSec = atElapsedSec ?? this.getElapsedSec();
    const condition = evaluateChaosCondition(
      this.profile,
      elapsedSec,
      this.sampleSeq,
      this.loopJourney,
    );
    if (this.lastEmittedPhase !== condition.phase) {
      this.lastEmittedPhase = condition.phase;
      this.onConditionChange?.(condition);
    }
    return condition;
  }

  isInstalled(): boolean {
    return this.installed;
  }

  /**
   * Installs this simulator as the global `fetch` handler while preserving a clean restore handle.
   */
  installGlobalInterceptor(): () => void {
    if (!this.installed) {
      this.originalGlobalFetch = globalThis.fetch;
      const interceptedFetch: typeof fetch = (input, init) => this.fetch(input, init);
      globalThis.fetch = interceptedFetch;
      this.installed = true;
    }
    return () => this.uninstallGlobalInterceptor();
  }

  uninstallGlobalInterceptor(): void {
    if (this.installed && this.originalGlobalFetch) {
      globalThis.fetch = this.originalGlobalFetch;
      this.originalGlobalFetch = null;
      this.installed = false;
    }
  }

  /**
   * Intercepted fetch honoring simulated latency, packet drops, offline blackouts, and AbortSignals.
   */
  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const resolvedInput = resolveApiFetchInput(input);
    const url = extractUrl(resolvedInput);
    if (this.profile === 'REAL' || !this.shouldIntercept(url)) {
      return this.baseFetch(resolvedInput, init);
    }

    const seq = this.sampleSeq++;
    const elapsedSec = this.getElapsedSec();
    const condition = evaluateChaosCondition(
      this.profile,
      elapsedSec,
      seq,
      this.loopJourney,
    );
    if (this.lastEmittedPhase !== condition.phase) {
      this.lastEmittedPhase = condition.phase;
      this.onConditionChange?.(condition);
    }

    if (condition.offline || deterministicPacketDropped(condition.packetLossRate, seq)) {
      await delayWithAbort(this.offlineFailureDelayMs, init?.signal);
      throw new TypeError(`Failed to fetch (${condition.phase}: simulated packet loss)`);
    }

    const startedAt = this.now();
    await delayWithAbort(condition.effectiveRttMs, init?.signal);
    const remainingSignal = init?.signal;
    if (remainingSignal?.aborted) {
      throw createAbortError(remainingSignal.reason);
    }

    // Keep elapsed time tracking cleanly; callers using mock or local backends get accurate RTT.
    void startedAt;
    return this.baseFetch(resolvedInput, init);
  };

  /**
   * Executes a single probe and returns measured RTT + normalized ProbeSample.
   */
  async probe(url = '/api/health', init?: RequestInit): Promise<ProbeResult> {
    const startedAt = this.now();
    const useFetch =
      this.profile === 'REAL' ||
      this.hasExplicitBaseFetch ||
      !this.syntheticProbeWhenSimulated;

    const seq = this.sampleSeq;
    const condition = evaluateChaosCondition(
      this.profile,
      this.getElapsedSec(),
      seq,
      this.loopJourney,
    );
    if (this.lastEmittedPhase !== condition.phase) {
      this.lastEmittedPhase = condition.phase;
      this.onConditionChange?.(condition);
    }

    try {
      if (useFetch) {
        const response = await this.fetch(url, {
          method: 'GET',
          cache: 'no-store',
          ...init,
        });
        const measuredRtt = Math.max(0, round1(this.now() - startedAt));
        const ok = response.ok;
        const postCondition = this.getCurrentCondition();
        const sample = ProbeSampleSchema.parse({
          timestamp: this.now(),
          rttMs: measuredRtt,
          ok,
          downlinkMbps: postCondition.downlinkMbps,
          effectiveType: postCondition.effectiveType,
        });
        return {
          ok,
          status: response.status,
          rttMs: measuredRtt,
          sample,
          condition: postCondition,
        };
      }

      // Deterministic simulated probe when no live fetch transport is supplied.
      this.sampleSeq++;
      if (condition.offline || deterministicPacketDropped(condition.packetLossRate, seq)) {
        await delayWithAbort(this.offlineFailureDelayMs, init?.signal);
        const failRtt = Math.max(0, round1(this.now() - startedAt));
        const sample = ProbeSampleSchema.parse({
          timestamp: this.now(),
          rttMs: failRtt,
          ok: false,
          downlinkMbps: condition.downlinkMbps,
          effectiveType: condition.effectiveType,
        });
        return {
          ok: false,
          status: 0,
          rttMs: failRtt,
          sample,
          condition,
        };
      }

      await delayWithAbort(condition.effectiveRttMs, init?.signal);
      // Report the curve's deterministic effective RTT for synthetic simulated probes
      // so main-thread work (e.g. indexing/rendering) cannot skew healthy 0-10s windows.
      const measuredRtt = round1(condition.effectiveRttMs);
      const sample = ProbeSampleSchema.parse({
        timestamp: this.now(),
        rttMs: measuredRtt,
        ok: true,
        downlinkMbps: condition.downlinkMbps,
        effectiveType: condition.effectiveType,
      });
      return {
        ok: true,
        status: 200,
        rttMs: measuredRtt,
        sample,
        condition,
      };
    } catch {
      const failRtt = Math.max(0, round1(this.now() - startedAt));
      const postCondition = this.getCurrentCondition();
      const sample = ProbeSampleSchema.parse({
        timestamp: this.now(),
        rttMs: failRtt,
        ok: false,
        downlinkMbps: postCondition.downlinkMbps,
        effectiveType: postCondition.effectiveType,
      });
      return {
        ok: false,
        status: 0,
        rttMs: failRtt,
        sample,
        condition: postCondition,
      };
    }
  }
}
