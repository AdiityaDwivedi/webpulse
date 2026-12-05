export type ArenaTimelinePhase =
  | '5G_HEALTHY'
  | 'AUTO_DEGRADING_RAMP'
  | 'TUNNEL_BLACKOUT'
  | '5G_RECOVERY';

export interface ArenaTimelinePoint {
  sec: number;
  phase: ArenaTimelinePhase;
  phaseLabel: string;
  rttMs: number;
  bandwidthMbps: number;
  offline: boolean;
}

export const ARENA_TIMELINE_DURATION_SEC = 50;
export const ARENA_CHUNK_DURATION_SEC = 2;
export const ARENA_WORKLOAD_CHECKPOINTS_SEC = [28, 32] as const;

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

function round2(val: number): number {
  return Math.round(val * 100) / 100;
}

/**
 * Evaluates the master 50-second Auto-Degrading Network Timeline:
 * - 0-10s: 5G Healthy (50ms RTT, 8 Mbps)
 * - 10-25s: Auto-Degrading Ramp (RTT 60ms -> 950ms, BW 8 Mbps -> 400 kbps)
 * - 25-40s: Tunnel Blackout (0 Mbps / offline)
 * - 40-50s: 5G Recovery (55ms RTT, 8 Mbps)
 */
export function evaluateArenaTimeline(
  rawElapsedSec: number,
  sampleSeq = 0,
): ArenaTimelinePoint {
  const sec = Math.max(0, Math.min(ARENA_TIMELINE_DURATION_SEC, rawElapsedSec));

  if (sec < 10) {
    const ripple = Math.sin(sec * 2.1 + sampleSeq * 0.25) * 2.5;
    return {
      sec: round2(sec),
      phase: '5G_HEALTHY',
      phaseLabel: '5G Healthy',
      rttMs: round1(Math.max(40, 50 + ripple)),
      bandwidthMbps: 8,
      offline: false,
    };
  }

  if (sec < 25) {
    const progress = (sec - 10) / 15;
    const baseRtt = 60 + progress * (950 - 60);
    const jitter = Math.sin(sec * 3.1 + sampleSeq * 0.3) * (3 + progress * 14);
    const bandwidthMbps = Math.max(0.4, 8 - progress * (8 - 0.4));
    return {
      sec: round2(sec),
      phase: 'AUTO_DEGRADING_RAMP',
      phaseLabel: 'Auto-Degrading Ramp',
      rttMs: round1(Math.min(965, Math.max(55, baseRtt + jitter))),
      bandwidthMbps: round2(bandwidthMbps),
      offline: false,
    };
  }

  if (sec < 40) {
    return {
      sec: round2(sec),
      phase: 'TUNNEL_BLACKOUT',
      phaseLabel: 'Tunnel Blackout',
      rttMs: 1200,
      bandwidthMbps: 0,
      offline: true,
    };
  }

  const recoveryRipple = Math.sin((sec - 40) * 1.9 + sampleSeq * 0.2) * 2;
  return {
    sec: round2(sec),
    phase: '5G_RECOVERY',
    phaseLabel: '5G Recovery',
    rttMs: round1(Math.max(48, 55 + recoveryRipple)),
    bandwidthMbps: 8,
    offline: false,
  };
}

/**
 * Generates deterministic timeline samples across 0..50s for the synchronized
 * top timeline graph and phase scrubber.
 */
export function buildArenaCurvePoints(stepSec = 0.5): ArenaTimelinePoint[] {
  const points: ArenaTimelinePoint[] = [];
  const safeStep = Math.max(0.25, stepSec);
  for (let t = 0; t <= ARENA_TIMELINE_DURATION_SEC + 1e-6; t += safeStep) {
    points.push(evaluateArenaTimeline(Math.min(ARENA_TIMELINE_DURATION_SEC, t), 0));
  }
  return points;
}
