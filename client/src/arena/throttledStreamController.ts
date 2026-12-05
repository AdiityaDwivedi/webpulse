import type { ArenaVideoTier } from '@webpulse/shared';
import type { ArenaTimelinePoint } from './arenaTimeline';
import type { DecodedArenaChunk } from './chunkCodec';
import type { PreparedArenaVideo } from './customVideoPreparer';

export interface StreamTransferResult {
  chunk: DecodedArenaChunk;
  wireBytesTransferred: number;
  elapsedTransferMs: number;
}

export class StreamTransferError extends Error {
  readonly partialWireBytes: number;
  readonly reason: 'OFFLINE' | 'TIMEOUT' | 'ABORTED' | 'NETWORK_ERROR';

  constructor(
    message: string,
    reason: 'OFFLINE' | 'TIMEOUT' | 'ABORTED' | 'NETWORK_ERROR',
    partialWireBytes: number,
  ) {
    super(message);
    this.name = 'StreamTransferError';
    this.reason = reason;
    this.partialWireBytes = partialWireBytes;
  }
}

export interface StreamChunkParams {
  consumer: 'left' | 'right';
  seq: number;
  tier: ArenaVideoTier;
  signal?: AbortSignal;
  onPartialBytes?: (deltaBytes: number) => void;
}

export interface SharedStreamControllerOptions {
  getVideoSource: () => PreparedArenaVideo;
  getCondition: () => ArenaTimelinePoint;
  getSpeedMultiplier?: () => number;
  now?: () => number;
  offlineStallTimeoutMs?: number;
}

const SLICE_TICK_MS = 100;
const DEFAULT_OFFLINE_STALL_TIMEOUT_MS = 3800;

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Transfer aborted', 'AbortError'));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      reject(new DOMException('Transfer aborted', 'AbortError'));
    };
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Shared Throttled Stream Controller locking both Left (Reactive) and Right
 * (Predictive) panes to the exact same source media chunks and master timeline physics.
 */
export class SharedThrottledStreamController {
  private readonly getVideoSource: () => PreparedArenaVideo;
  private readonly getCondition: () => ArenaTimelinePoint;
  private readonly getSpeedMultiplier: () => number;
  private readonly now: () => number;
  private readonly offlineStallTimeoutMs: number;

  constructor(options: SharedStreamControllerOptions) {
    this.getVideoSource = options.getVideoSource;
    this.getCondition = options.getCondition;
    this.getSpeedMultiplier = options.getSpeedMultiplier ?? (() => 1);
    this.now = options.now ?? (() => Date.now());
    this.offlineStallTimeoutMs =
      options.offlineStallTimeoutMs ?? DEFAULT_OFFLINE_STALL_TIMEOUT_MS;
  }

  async streamChunk(params: StreamChunkParams): Promise<StreamTransferResult> {
    const { consumer, seq, tier, signal, onPartialBytes } = params;
    const speed = Math.max(0.25, this.getSpeedMultiplier());
    const startedAt = this.now();
    const initialCondition = this.getCondition();

    if (signal?.aborted) {
      throw new StreamTransferError('Stream aborted before start', 'ABORTED', 0);
    }

    if (initialCondition.offline) {
      if (consumer === 'right') {
        throw new StreamTransferError('Network offline — avoided doomed chunk fetch', 'OFFLINE', 0);
      }
      // Standard naive HTTP client blocks until request times out on tunnel link.
      try {
        await sleepWithAbort(this.offlineStallTimeoutMs / speed, signal);
      } catch {
        throw new StreamTransferError('Aborted while waiting in offline tunnel', 'ABORTED', 0);
      }
      throw new StreamTransferError('Network timeout in tunnel blackout', 'TIMEOUT', 0);
    }

    let decodedChunk: DecodedArenaChunk | null = null;
    let transferredBytes = 0;

    try {
      // 1. Pull authentic encoded bytes from backend / custom file slice
      const fetchStartMs = this.now();
      decodedChunk = await this.getVideoSource().fetchChunkPayload(tier, seq, signal);
      const totalBytes = Math.max(1, decodedChunk.byteLength);
      const fetchElapsedSimMs = Math.max(0, (this.now() - fetchStartMs) * speed);

      // 2. Account for simulated RTT handshake (crediting real time already spent in HTTP fetch)
      let remainingRttSimMs = Math.max(0, initialCondition.rttMs - fetchElapsedSimMs);
      let unusedFetchSimMs = Math.max(0, fetchElapsedSimMs - initialCondition.rttMs);
      while (remainingRttSimMs > 0) {
        const stepWallStart = this.now();
        const targetStepSimMs = Math.min(remainingRttSimMs, SLICE_TICK_MS * speed);
        await sleepWithAbort(targetStepSimMs / speed, signal);
        const actualSimElapsed = Math.max(
          targetStepSimMs,
          (this.now() - stepWallStart) * speed,
        );
        remainingRttSimMs -= actualSimElapsed;
        const cond = this.getCondition();
        if (cond.offline) {
          if (consumer === 'right') {
            decodedChunk.dispose();
            throw new StreamTransferError('Signal lost during RTT handshake', 'OFFLINE', 0);
          }
          await sleepWithAbort((this.offlineStallTimeoutMs * 0.6) / speed, signal);
          decodedChunk.dispose();
          throw new StreamTransferError('TCP SYN timed out in tunnel', 'TIMEOUT', 0);
        }
      }

      // Credit any remaining real fetch wall-time cleanly against simulated bandwidth capacity
      if (unusedFetchSimMs > 0 && !initialCondition.offline && initialCondition.bandwidthMbps > 0) {
        const bytesPerSimMs = (initialCondition.bandwidthMbps * 1_000_000) / 8 / 1000;
        const initialCredit = Math.min(
          totalBytes,
          Math.floor(bytesPerSimMs * unusedFetchSimMs),
        );
        if (initialCredit > 0) {
          transferredBytes += initialCredit;
          onPartialBytes?.(initialCredit);
        }
        unusedFetchSimMs = 0;
      }

      // 3. Stream remaining bytes incrementally using actual wall-clock elapsed deltas
      let offlineElapsedMs = 0;
      while (transferredBytes < totalBytes) {
        const preCond = this.getCondition();
        if (preCond.offline || preCond.bandwidthMbps <= 0) {
          const stepWallStart = this.now();
          const targetWallMs = Math.min(SLICE_TICK_MS, this.offlineStallTimeoutMs / speed);
          await sleepWithAbort(targetWallMs, signal);
          const actualWallMs = Math.max(targetWallMs, this.now() - stepWallStart);
          offlineElapsedMs += actualWallMs * speed;
          if (consumer === 'right' || offlineElapsedMs >= this.offlineStallTimeoutMs) {
            const wasted = transferredBytes;
            decodedChunk.dispose();
            throw new StreamTransferError(
              consumer === 'right'
                ? 'Predictive cancel on sudden tunnel entry'
                : 'In-flight HD stream stalled in tunnel blackout',
              offlineElapsedMs >= this.offlineStallTimeoutMs ? 'TIMEOUT' : 'OFFLINE',
              wasted,
            );
          }
          continue;
        }

        offlineElapsedMs = 0;
        const effectiveBytesPerSimMs = (preCond.bandwidthMbps * 1_000_000) / 8 / 1000;
        const remainingBytes = totalBytes - transferredBytes;
        const simMsNeeded = remainingBytes / Math.max(0.1, effectiveBytesPerSimMs);
        const targetStepSimMs = Math.min(SLICE_TICK_MS * speed, simMsNeeded);
        const stepWallStart = this.now();
        await sleepWithAbort(Math.max(1, targetStepSimMs / speed), signal);
        const actualSimMs = Math.max(
          targetStepSimMs,
          (this.now() - stepWallStart) * speed,
        );

        const postCond = this.getCondition();
        if (postCond.offline || postCond.bandwidthMbps <= 0) {
          offlineElapsedMs += actualSimMs;
          continue;
        }
        const avgBwMbps = (preCond.bandwidthMbps + postCond.bandwidthMbps) / 2;
        const avgBytesPerSimMs = (avgBwMbps * 1_000_000) / 8 / 1000;
        const chunkDelta = Math.min(
          remainingBytes,
          Math.max(512, Math.round(avgBytesPerSimMs * actualSimMs)),
        );
        transferredBytes += chunkDelta;
        onPartialBytes?.(chunkDelta);
      }

      return {
        chunk: decodedChunk,
        wireBytesTransferred: totalBytes,
        elapsedTransferMs: Math.max(1, this.now() - startedAt),
      };
    } catch (err) {
      if (err instanceof StreamTransferError) {
        throw err;
      }
      if (decodedChunk) {
        decodedChunk.dispose();
      }
      if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        throw new StreamTransferError('Chunk fetch aborted', 'ABORTED', transferredBytes);
      }
      throw new StreamTransferError(
        err instanceof Error ? err.message : 'Chunk network error',
        'NETWORK_ERROR',
        transferredBytes,
      );
    }
  }
}
