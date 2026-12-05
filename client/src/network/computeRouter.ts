import {
  SearchComputeRequest,
  type NetworkState,
  type SearchComputeResponse,
} from '@webpulse/shared';
import { searchIndexedDbModules } from '../workers/searchEngine';
import type {
  AdaptiveFetchOptions,
  AdaptiveFetchOutcome,
  ComputeRouterState,
  SearchWorkerRequestMessage,
  SearchWorkerResponseMessage,
} from './contracts';
import type { WebPulseDB } from './db';

const DEFAULT_WORKER_TIMEOUT_MS = 10_000;

export interface WorkerLike {
  onmessage: ((event: MessageEvent<SearchWorkerResponseMessage>) => void) | null;
  onerror?: ((event: Event) => void) | null;
  postMessage(message: SearchWorkerRequestMessage): void;
  terminate(): void;
}

export interface ComputeFetchClientLike {
  request<T = unknown>(
    url: string,
    options?: AdaptiveFetchOptions,
  ): Promise<AdaptiveFetchOutcome<T>>;
}

export interface ComputeRouterOptions {
  fetchClient: ComputeFetchClientLike;
  getNetworkState?: () => NetworkState;
  getStandardReactiveMode?: () => boolean;
  initialNetworkState?: NetworkState;
  initialStandardReactiveMode?: boolean;
  workerFactory?: () => WorkerLike | Worker;
  db?: WebPulseDB;
  dbName?: string;
  workerTimeoutMs?: number;
  nowMs?: () => number;
  generateRequestId?: () => string;
  onStateChange?: (state: ComputeRouterState) => void;
}

interface PendingWorkerRequest {
  resolve: (response: SearchComputeResponse) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

function defaultNowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function defaultRequestId(seq: number): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `search-${seq}-${Date.now()}`;
}

function resolveLocationForState(
  networkState: NetworkState,
  standardReactiveMode: boolean,
): ComputeRouterState['activeLocation'] {
  if (standardReactiveMode) {
    return 'SERVER';
  }
  return networkState === 'HEALTHY' ? 'SERVER' : 'CLIENT_WORKER';
}

function isWorkerResponseMessage(
  value: unknown,
): value is SearchWorkerResponseMessage {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Partial<SearchWorkerResponseMessage>;
  if (typeof candidate.requestId !== 'string') {
    return false;
  }
  return (
    candidate.type === 'SEARCH_RESULT' ||
    candidate.type === 'WARMUP_OK' ||
    candidate.type === 'SEARCH_ERROR'
  );
}

interface PendingWarmupRequest {
  resolve: () => void;
  timer: ReturnType<typeof setTimeout> | null;
}

export class ComputeRouter {
  private readonly fetchClient: ComputeFetchClientLike;
  private readonly getNetworkStateFn?: () => NetworkState;
  private readonly getStandardReactiveModeFn?: () => boolean;
  private readonly workerFactory?: () => WorkerLike | Worker;
  private readonly db?: WebPulseDB;
  private readonly dbName?: string;
  private readonly workerTimeoutMs: number;
  private readonly nowMs: () => number;
  private readonly hasCustomNowMs: boolean;
  private readonly generateRequestIdFn?: () => string;
  private readonly onStateChange?: (state: ComputeRouterState) => void;

  private currentNetworkState: NetworkState;
  private standardReactiveMode: boolean;
  private worker: WorkerLike | Worker | null = null;
  private requestSeq = 0;
  private readonly pendingRequests = new Map<string, PendingWorkerRequest>();
  private readonly pendingWarmups = new Map<string, PendingWarmupRequest>();
  private readonly listeners = new Set<(state: ComputeRouterState) => void>();
  private state: ComputeRouterState;

  constructor(options: ComputeRouterOptions) {
    this.fetchClient = options.fetchClient;
    this.getNetworkStateFn = options.getNetworkState;
    this.getStandardReactiveModeFn = options.getStandardReactiveMode;
    this.workerFactory = options.workerFactory;
    this.db = options.db;
    this.dbName = options.dbName;
    this.workerTimeoutMs = options.workerTimeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS;
    this.hasCustomNowMs = options.nowMs !== undefined;
    this.nowMs = options.nowMs ?? defaultNowMs;
    this.generateRequestIdFn = options.generateRequestId;
    this.onStateChange = options.onStateChange;

    this.currentNetworkState =
      options.initialNetworkState ?? options.getNetworkState?.() ?? 'HEALTHY';
    this.standardReactiveMode =
      options.initialStandardReactiveMode ??
      options.getStandardReactiveMode?.() ??
      false;

    this.state = {
      activeLocation: resolveLocationForState(
        this.currentNetworkState,
        this.standardReactiveMode,
      ),
      lastExecutionLocation: null,
      lastLatencyMs: null,
      lastQuery: '',
      totalQueries: 0,
      serverQueries: 0,
      workerQueries: 0,
      fallbackQueries: 0,
    };
  }

  getState(): ComputeRouterState {
    return { ...this.state };
  }

  subscribe(listener: (state: ComputeRouterState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setNetworkState(networkState: NetworkState): void {
    this.currentNetworkState = networkState;
    const expectedLocation = resolveLocationForState(
      networkState,
      this.resolveStandardReactiveMode(),
    );
    if (this.state.activeLocation !== expectedLocation) {
      this.state = {
        ...this.state,
        activeLocation: expectedLocation,
      };
      this.publish();
    }
  }

  setStandardReactiveMode(enabled: boolean): void {
    this.standardReactiveMode = enabled;
    const expectedLocation = resolveLocationForState(
      this.resolveNetworkState(),
      enabled,
    );
    if (this.state.activeLocation !== expectedLocation) {
      this.state = {
        ...this.state,
        activeLocation: expectedLocation,
      };
      this.publish();
    }
  }

  async search(
    request: Partial<SearchComputeRequest> = {},
  ): Promise<SearchComputeResponse> {
    const normalizedRequest = SearchComputeRequest.parse(request);
    const reactiveMode = this.resolveStandardReactiveMode();
    const networkState = this.resolveNetworkState();

    if (reactiveMode) {
      return this.executeServerStrict(normalizedRequest);
    }

    if (networkState === 'HEALTHY') {
      const serverStartMs = this.nowMs();
      try {
        const outcome = await this.fetchClient.request<SearchComputeResponse>(
          '/api/compute/search',
          {
            method: 'POST',
            priority: 'P0_CRITICAL',
            body: normalizedRequest,
            skipQueueOnDegraded: true,
          },
        );
        if (outcome.ok && outcome.data !== null) {
          const measuredMs = Math.max(0, this.nowMs() - serverStartMs);
          const latencyMs = this.resolveServerLatency(outcome, outcome.data, measuredMs);
          const response: SearchComputeResponse = {
            ...outcome.data,
            location: 'SERVER',
          };
          this.recordSuccess({
            location: 'SERVER',
            latencyMs,
            query: normalizedRequest.query,
            isFallback: false,
          });
          return response;
        }
      } catch {
        // Sudden drop while nominally HEALTHY -> fall back cleanly to Client Worker.
      }

      return this.executeWorkerAndRecord(normalizedRequest, true);
    }

    // PREDICTED_DEGRADATION or OFFLINE_FIRST: execute immediately on CLIENT_WORKER.
    return this.executeWorkerAndRecord(normalizedRequest, false);
  }

  /**
   * Pre-spawns the dedicated search Web Worker and loads the IndexedDB module
   * catalog into worker memory so blackout queries resolve in <10ms from call 1.
   */
  async warmup(forceRefresh = false): Promise<void> {
    if (this.workerFactory || typeof Worker === 'undefined') {
      return;
    }

    const worker = this.getOrCreateWorker();
    if (!worker) {
      return;
    }

    const requestId = this.nextRequestId();
    const resolvedDbName = this.dbName ?? this.db?.name;
    const message: SearchWorkerRequestMessage = {
      type: 'WARMUP_INDEX',
      requestId,
      ...(resolvedDbName !== undefined ? { dbName: resolvedDbName } : {}),
      ...(forceRefresh ? { forceRefresh: true } : {}),
    };

    await new Promise<void>((resolve) => {
      const timer =
        this.workerTimeoutMs > 0
          ? setTimeout(() => {
              this.pendingWarmups.delete(requestId);
              resolve();
            }, this.workerTimeoutMs)
          : null;

      this.pendingWarmups.set(requestId, { resolve, timer });
      try {
        worker.postMessage(message);
      } catch {
        this.pendingWarmups.delete(requestId);
        if (timer !== null) {
          clearTimeout(timer);
        }
        resolve();
      }
    });
  }

  terminate(): void {
    this.failAllPendingWorkerRequests(new Error('ComputeRouter terminated'));
    if (this.worker) {
      this.worker.onmessage = null;
      this.worker.onerror = null;
      this.worker.terminate();
      this.worker = null;
    }
  }

  private resolveNetworkState(): NetworkState {
    return this.getNetworkStateFn ? this.getNetworkStateFn() : this.currentNetworkState;
  }

  private resolveStandardReactiveMode(): boolean {
    return this.getStandardReactiveModeFn
      ? this.getStandardReactiveModeFn()
      : this.standardReactiveMode;
  }

  private async executeServerStrict(
    normalizedRequest: SearchComputeRequest,
  ): Promise<SearchComputeResponse> {
    const startMs = this.nowMs();
    let outcomeLatencyMs: number | null = null;

    try {
      const outcome = await this.fetchClient.request<SearchComputeResponse>(
        '/api/compute/search',
        {
          method: 'POST',
          priority: 'P0_CRITICAL',
          body: normalizedRequest,
          skipQueueOnDegraded: true,
        },
      );
      outcomeLatencyMs = outcome.latencyMs;

      if (!outcome.ok || outcome.data === null) {
        const errorMessage =
          outcome.error ?? `Server search failed with status ${outcome.status}`;
        throw new Error(errorMessage);
      }

      const measuredMs = Math.max(0, this.nowMs() - startMs);
      const latencyMs = this.resolveServerLatency(outcome, outcome.data, measuredMs);
      const response: SearchComputeResponse = {
        ...outcome.data,
        location: 'SERVER',
      };

      this.recordSuccess({
        location: 'SERVER',
        latencyMs,
        query: normalizedRequest.query,
        isFallback: false,
      });
      return response;
    } catch (error) {
      const measuredMs = Math.max(0, this.nowMs() - startMs);
      const latencyMs =
        this.hasCustomNowMs || outcomeLatencyMs === null || outcomeLatencyMs <= 0
          ? measuredMs
          : outcomeLatencyMs;
      this.state = {
        ...this.state,
        activeLocation: 'SERVER',
        lastExecutionLocation: 'SERVER',
        lastLatencyMs: latencyMs,
        lastQuery: normalizedRequest.query,
        totalQueries: this.state.totalQueries + 1,
      };
      this.publish();
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  private async executeWorkerAndRecord(
    normalizedRequest: SearchComputeRequest,
    isFallback: boolean,
  ): Promise<SearchComputeResponse> {
    const startMs = this.nowMs();
    try {
      const rawResponse = await this.executeOnWorkerOrFallback(normalizedRequest);
      const measuredMs = Math.max(0, this.nowMs() - startMs);
      const latencyMs = this.hasCustomNowMs
        ? measuredMs
        : rawResponse.latencyMs > 0
          ? rawResponse.latencyMs
          : measuredMs;
      const response: SearchComputeResponse = {
        ...rawResponse,
        location: 'CLIENT_WORKER',
        latencyMs,
      };

      this.recordSuccess({
        location: 'CLIENT_WORKER',
        latencyMs,
        query: normalizedRequest.query,
        isFallback,
      });
      return response;
    } catch (error) {
      const measuredMs = Math.max(0, this.nowMs() - startMs);
      this.state = {
        ...this.state,
        activeLocation: 'CLIENT_WORKER',
        lastExecutionLocation: 'CLIENT_WORKER',
        lastLatencyMs: measuredMs,
        lastQuery: normalizedRequest.query,
        totalQueries: this.state.totalQueries + 1,
        fallbackQueries: this.state.fallbackQueries + (isFallback ? 1 : 0),
      };
      this.publish();
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  private async executeOnWorkerOrFallback(
    normalizedRequest: SearchComputeRequest,
  ): Promise<SearchComputeResponse> {
    const worker = this.getOrCreateWorker();
    if (!worker) {
      // Fallback ONLY when typeof Worker === 'undefined' and no workerFactory is provided.
      return searchIndexedDbModules(normalizedRequest, this.db, this.nowMs);
    }

    const requestId = this.nextRequestId();
    const resolvedDbName = this.dbName ?? this.db?.name;
    const message: SearchWorkerRequestMessage = {
      type: 'SEARCH_MODULES',
      requestId,
      payload: normalizedRequest,
      ...(resolvedDbName !== undefined ? { dbName: resolvedDbName } : {}),
    };

    return new Promise<SearchComputeResponse>((resolve, reject) => {
      const timer =
        this.workerTimeoutMs > 0
          ? setTimeout(() => {
              const pending = this.pendingRequests.get(requestId);
              if (!pending) {
                return;
              }
              this.pendingRequests.delete(requestId);
              pending.reject(
                new Error(
                  `Search worker request timed out after ${this.workerTimeoutMs}ms`,
                ),
              );
            }, this.workerTimeoutMs)
          : null;

      this.pendingRequests.set(requestId, { resolve, reject, timer });

      try {
        worker.postMessage(message);
      } catch (error) {
        const pending = this.pendingRequests.get(requestId);
        if (pending) {
          this.pendingRequests.delete(requestId);
          if (pending.timer !== null) {
            clearTimeout(pending.timer);
          }
          pending.reject(
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      }
    });
  }

  private getOrCreateWorker(): WorkerLike | Worker | null {
    if (this.worker) {
      return this.worker;
    }

    if (this.workerFactory) {
      const created = this.workerFactory();
      this.attachWorkerListeners(created);
      this.worker = created;
      return created;
    }

    if (typeof Worker !== 'undefined') {
      const created = new Worker(
        new URL('../workers/search.worker.ts', import.meta.url),
        { type: 'module' },
      );
      this.attachWorkerListeners(created);
      this.worker = created;
      return created;
    }

    return null;
  }

  private attachWorkerListeners(worker: WorkerLike | Worker): void {
    worker.onmessage = (event: MessageEvent<SearchWorkerResponseMessage>) => {
      const raw: unknown = event.data;
      if (!isWorkerResponseMessage(raw)) {
        return;
      }

      const warmupPending = this.pendingWarmups.get(raw.requestId);
      if (warmupPending) {
        this.pendingWarmups.delete(raw.requestId);
        if (warmupPending.timer !== null) {
          clearTimeout(warmupPending.timer);
        }
        warmupPending.resolve();
        return;
      }

      const pending = this.pendingRequests.get(raw.requestId);
      if (!pending) {
        return;
      }
      this.pendingRequests.delete(raw.requestId);
      if (pending.timer !== null) {
        clearTimeout(pending.timer);
      }

      if (raw.type === 'SEARCH_RESULT') {
        pending.resolve(raw.payload);
      } else if (raw.type === 'SEARCH_ERROR') {
        pending.reject(new Error(raw.error));
      } else {
        pending.reject(new Error('Unexpected worker response type for search'));
      }
    };

    worker.onerror = (event: Event) => {
      const maybeErrorEvent = event as Partial<ErrorEvent>;
      const message =
        typeof maybeErrorEvent.message === 'string' &&
        maybeErrorEvent.message.length > 0
          ? maybeErrorEvent.message
          : 'Search worker encountered an error';
      this.failAllPendingWorkerRequests(new Error(message));
      if (this.worker === worker) {
        this.worker.terminate();
        this.worker = null;
      }
    };
  }

  private failAllPendingWorkerRequests(error: Error): void {
    for (const [requestId, warmupPending] of this.pendingWarmups.entries()) {
      this.pendingWarmups.delete(requestId);
      if (warmupPending.timer !== null) {
        clearTimeout(warmupPending.timer);
      }
      warmupPending.resolve();
    }
    for (const [requestId, pending] of this.pendingRequests.entries()) {
      this.pendingRequests.delete(requestId);
      if (pending.timer !== null) {
        clearTimeout(pending.timer);
      }
      pending.reject(error);
    }
  }

  private nextRequestId(): string {
    this.requestSeq += 1;
    if (this.generateRequestIdFn) {
      return this.generateRequestIdFn();
    }
    return defaultRequestId(this.requestSeq);
  }

  private resolveServerLatency(
    outcome: AdaptiveFetchOutcome<SearchComputeResponse>,
    data: SearchComputeResponse,
    measuredMs: number,
  ): number {
    if (this.hasCustomNowMs) {
      return measuredMs;
    }
    if (outcome.latencyMs > 0) {
      return outcome.latencyMs;
    }
    if (data.latencyMs > 0) {
      return data.latencyMs;
    }
    return measuredMs;
  }

  private recordSuccess(params: {
    location: ComputeRouterState['activeLocation'];
    latencyMs: number;
    query: string;
    isFallback: boolean;
  }): void {
    this.state = {
      activeLocation: params.location,
      lastExecutionLocation: params.location,
      lastLatencyMs: params.latencyMs,
      lastQuery: params.query,
      totalQueries: this.state.totalQueries + 1,
      serverQueries:
        this.state.serverQueries + (params.location === 'SERVER' ? 1 : 0),
      workerQueries:
        this.state.workerQueries + (params.location === 'CLIENT_WORKER' ? 1 : 0),
      fallbackQueries: this.state.fallbackQueries + (params.isFallback ? 1 : 0),
    };
    this.publish();
  }

  private publish(): void {
    const snapshot = this.getState();
    this.onStateChange?.(snapshot);
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }
}

export function createComputeRouter(
  options: ComputeRouterOptions,
): ComputeRouter {
  return new ComputeRouter(options);
}
