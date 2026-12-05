import type {
  NetworkMode,
  NetworkState,
  OutboxItem,
  RequestPriority,
} from '@webpulse/shared';
import type {
  AdaptiveFetchOptions,
  AdaptiveFetchOutcome,
  AdaptiveHttpMethod,
  NetworkTelemetryStats,
  OutboxDeliveryResult,
  OutboxEnqueueInput,
  OutboxFlushResult,
  OutboxStats,
} from './contracts';
import { resolveApiUrl } from './apiUrl';

const DEFAULT_HEALTHY_TIMEOUT_MS = 8000;
const DEFAULT_DEGRADED_TIMEOUT_MS = 3500;
const DEFAULT_REACTIVE_TIMEOUT_MS = 15000;

export type OutboxTransportFn = (item: OutboxItem) => Promise<OutboxDeliveryResult>;

export interface OutboxFlushOptionsLike {
  nowMs?: number;
  maxItems?: number;
  paused?: boolean;
}

export interface OutboxQueueLike {
  enqueue(input: OutboxEnqueueInput): Promise<OutboxItem>;
  listPending(): Promise<OutboxItem[]>;
  listReady(nowMs?: number): Promise<OutboxItem[]>;
  flush(
    transport: OutboxTransportFn,
    options?: OutboxFlushOptionsLike,
  ): Promise<OutboxFlushResult>;
  getStats(): Promise<OutboxStats>;
  remove(id: string): Promise<void>;
  subscribe?: (listener: (stats: OutboxStats) => void) => () => void;
}

export interface AdaptiveFetchClientOptions {
  getNetworkState?: () => NetworkState;
  getStandardReactiveMode?: () => boolean;
  initialNetworkState?: NetworkState;
  initialStandardReactiveMode?: boolean;
  outbox?: OutboxQueueLike;
  baseFetch?: typeof fetch;
  healthyTimeoutMs?: number;
  degradedTimeoutMs?: number;
  reactiveTimeoutMs?: number;
  now?: () => number;
  onUiFreeze?: (durationMs: number) => void;
}

/**
 * Checks whether native `CompressionStream` and `Response` are available for gzip compression.
 */
export function supportsCompressionStream(): boolean {
  try {
    return (
      typeof globalThis.CompressionStream === 'function' &&
      typeof globalThis.Response === 'function'
    );
  } catch {
    return false;
  }
}

/**
 * Compresses a UTF-8 string or byte array into gzip bytes using native `CompressionStream('gzip')`.
 */
export async function compressGzipBytes(
  input: string | Uint8Array,
): Promise<Uint8Array> {
  if (!supportsCompressionStream()) {
    throw new Error('CompressionStream("gzip") is not supported in this environment');
  }

  const rawBytes =
    typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const payload = new Uint8Array(rawBytes.byteLength);
  payload.set(rawBytes);

  const compressionStream = new CompressionStream('gzip');
  const bufferPromise = new Response(compressionStream.readable).arrayBuffer();
  const writer = compressionStream.writable.getWriter();

  try {
    await writer.write(payload);
    await writer.close();
  } catch (err) {
    await writer.abort(err).catch(() => undefined);
    throw err;
  }

  const compressedBuffer = await bufferPromise;
  return new Uint8Array(compressedBuffer);
}

function generateUuid(): string {
  if (typeof globalThis.crypto !== 'undefined') {
    if (typeof globalThis.crypto.randomUUID === 'function') {
      return globalThis.crypto.randomUUID();
    }
    if (typeof globalThis.crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(16);
      globalThis.crypto.getRandomValues(bytes);
      const b6 = bytes[6] ?? 0;
      const b8 = bytes[8] ?? 0;
      bytes[6] = (b6 & 0x0f) | 0x40;
      bytes[8] = (b8 & 0x3f) | 0x80;
      const hex = Array.from(bytes, (byte) =>
        byte.toString(16).padStart(2, '0'),
      ).join('');
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = Math.floor(Math.random() * 16);
    const v = ch === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function isMutationMethod(method: AdaptiveHttpMethod): method is OutboxItem['method'] {
  return (
    method === 'POST' ||
    method === 'PUT' ||
    method === 'PATCH' ||
    method === 'DELETE'
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toOutboxBody(
  body: Record<string, unknown> | string | null | undefined,
): Record<string, unknown> | null {
  if (body === null || body === undefined) {
    return null;
  }
  if (typeof body === 'object') {
    return { ...body };
  }
  const trimmed = body.trim();
  if (trimmed.length === 0) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isPlainRecord(parsed)) {
      return parsed;
    }
    return { value: parsed };
  } catch {
    return { rawBody: body };
  }
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function cloneHeaders(headers?: Record<string, string>): Record<string, string> {
  const copy: Record<string, string> = {};
  if (!headers) {
    return copy;
  }
  for (const [key, value] of Object.entries(headers)) {
    copy[key] = value;
  }
  return copy;
}

function hasHeaderIgnoreCase(
  headers: Record<string, string>,
  name: string,
): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

function setHeaderIgnoreCase(
  headers: Record<string, string>,
  name: string,
  value: string,
): void {
  const lower = name.toLowerCase();
  for (const existingKey of Object.keys(headers)) {
    if (existingKey.toLowerCase() === lower) {
      delete headers[existingKey];
    }
  }
  headers[name] = value;
}

function removeHeaderIgnoreCase(
  headers: Record<string, string>,
  name: string,
): void {
  const lower = name.toLowerCase();
  for (const existingKey of Object.keys(headers)) {
    if (existingKey.toLowerCase() === lower) {
      delete headers[existingKey];
    }
  }
}

function inferEntityType(
  url: string,
  explicit?: OutboxItem['entityType'],
): OutboxItem['entityType'] {
  if (explicit) {
    return explicit;
  }
  if (url.includes('/notes')) {
    return 'note';
  }
  if (url.includes('/telemetry')) {
    return 'telemetry';
  }
  return 'generic';
}

function inferEntityId(
  explicit: string | null | undefined,
  bodyRecord: Record<string, unknown> | null,
): string | null {
  if (explicit !== undefined) {
    return explicit;
  }
  if (bodyRecord) {
    if (typeof bodyRecord.id === 'string' && bodyRecord.id.length > 0) {
      return bodyRecord.id;
    }
    if (typeof bodyRecord.noteId === 'string' && bodyRecord.noteId.length > 0) {
      return bodyRecord.noteId;
    }
  }
  return null;
}

function parseNonNegativeHeaderInt(
  headers: Headers | undefined,
  name: string,
): number | null {
  if (!headers || typeof headers.get !== 'function') {
    return null;
  }
  const raw = headers.get(name);
  if (raw === null) {
    return null;
  }
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed < 0) {
    return null;
  }
  return Math.round(parsed);
}

async function readResponsePayloadAndBytes<T>(
  response: Response,
): Promise<{
  data: T | null;
  rawBytes: number;
  wireBytes: number;
}> {
  const contentLength = parseNonNegativeHeaderInt(response.headers, 'content-length');
  const uncompressedLength = parseNonNegativeHeaderInt(
    response.headers,
    'x-uncompressed-length',
  );
  const contentType =
    typeof response.headers?.get === 'function'
      ? (response.headers.get('content-type') ?? '').toLowerCase()
      : '';

  let data: T | null = null;
  let decodedBodyBytes = 0;

  if (response.status !== 204) {
    if (typeof response.text === 'function') {
      const text = await response.text();
      decodedBodyBytes = utf8ByteLength(text);
      const trimmed = text.trim();
      if (trimmed.length > 0) {
        const looksLikeJson =
          contentType.includes('application/json') ||
          trimmed.startsWith('{') ||
          trimmed.startsWith('[');
        if (looksLikeJson) {
          try {
            data = JSON.parse(trimmed) as T;
          } catch {
            data = text as unknown as T;
          }
        } else {
          data = text as unknown as T;
        }
      }
    } else if (typeof response.json === 'function') {
      const parsed = (await response.json()) as T;
      data = parsed;
      try {
        decodedBodyBytes = utf8ByteLength(JSON.stringify(parsed) ?? '');
      } catch {
        decodedBodyBytes = 0;
      }
    }
  }

  const wireBytes = contentLength !== null ? contentLength : decodedBodyBytes;
  const rawBytes =
    uncompressedLength !== null
      ? Math.max(uncompressedLength, wireBytes)
      : Math.max(decodedBodyBytes, wireBytes);

  return { data, rawBytes, wireBytes };
}

function createMemoryFallbackOutbox(now: () => number): OutboxQueueLike {
  const items = new Map<string, OutboxItem>();
  const listeners = new Set<(stats: OutboxStats) => void>();
  let flushedCount = 0;
  let deduplicatedCount = 0;

  const computeStats = (): OutboxStats => {
    let pendingP0 = 0;
    let pendingP1 = 0;
    let inFlight = 0;
    let failed = 0;
    for (const item of items.values()) {
      if (item.status === 'pending') {
        if (item.priority === 'P0_CRITICAL') pendingP0++;
        else pendingP1++;
      } else if (item.status === 'in_flight') {
        inFlight++;
      } else {
        failed++;
      }
    }
    return {
      total: items.size,
      pendingP0,
      pendingP1,
      inFlight,
      failed,
      flushedCount,
      deduplicatedCount,
    };
  };

  const notify = (): void => {
    const stats = computeStats();
    for (const listener of listeners) {
      listener(stats);
    }
  };

  const sortByPriorityAndTime = (list: OutboxItem[]): OutboxItem[] =>
    list.sort((a, b) => {
      const rankA = a.priority === 'P0_CRITICAL' ? 0 : 1;
      const rankB = b.priority === 'P0_CRITICAL' ? 0 : 1;
      if (rankA !== rankB) return rankA - rankB;
      return a.createdAt - b.createdAt;
    });

  return {
    async enqueue(input: OutboxEnqueueInput): Promise<OutboxItem> {
      const id = input.id ?? generateUuid();
      const idempotencyKey = input.idempotencyKey ?? generateUuid();
      const headers = cloneHeaders(input.headers);
      setHeaderIgnoreCase(headers, 'Idempotency-Key', idempotencyKey);
      const item: OutboxItem = {
        id,
        idempotencyKey,
        priority: input.priority,
        method: input.method,
        url: input.url,
        body: input.body ? { ...input.body } : null,
        headers,
        status: 'pending',
        retryCount: 0,
        nextRetryAt: 0,
        createdAt: now(),
        lastError: null,
        entityType: input.entityType,
        entityId: input.entityId ?? null,
        ownerTabId: input.ownerTabId ?? null,
      };
      items.set(id, item);
      notify();
      return item;
    },
    async listPending(): Promise<OutboxItem[]> {
      return sortByPriorityAndTime(
        Array.from(items.values()).filter((item) => item.status === 'pending'),
      );
    },
    async listReady(nowMs = now()): Promise<OutboxItem[]> {
      return sortByPriorityAndTime(
        Array.from(items.values()).filter(
          (item) => item.status === 'pending' && item.nextRetryAt <= nowMs,
        ),
      );
    },
    async flush(
      transport: OutboxTransportFn,
      options: OutboxFlushOptionsLike = {},
    ): Promise<OutboxFlushResult> {
      if (options.paused) {
        return {
          attempted: 0,
          succeeded: 0,
          deduplicated: 0,
          requeued: 0,
          failedPermanently: 0,
          deferredByBackoff: 0,
          skippedBecauseOffline: true,
        };
      }
      const nowMs = options.nowMs ?? now();
      const ready = await this.listReady(nowMs);
      const maxItems = options.maxItems ?? Number.POSITIVE_INFINITY;
      let attempted = 0;
      let succeeded = 0;
      let deduplicated = 0;
      let requeued = 0;
      let failedPermanently = 0;

      for (const item of ready) {
        if (attempted >= maxItems) break;
        attempted++;
        const result = await transport(item);
        if (result.ok) {
          items.delete(item.id);
          succeeded++;
          flushedCount++;
          if (result.deduplicated) {
            deduplicated++;
            deduplicatedCount++;
          }
        } else if (result.retryable !== false) {
          requeued++;
          items.set(item.id, {
            ...item,
            retryCount: item.retryCount + 1,
            nextRetryAt: nowMs + 1000 * Math.pow(2, item.retryCount),
            lastError: result.error ?? `HTTP ${result.status}`,
          });
        } else {
          failedPermanently++;
          items.set(item.id, {
            ...item,
            status: 'failed',
            retryCount: item.retryCount + 1,
            lastError: result.error ?? `HTTP ${result.status}`,
          });
        }
      }

      notify();
      return {
        attempted,
        succeeded,
        deduplicated,
        requeued,
        failedPermanently,
        deferredByBackoff: 0,
        skippedBecauseOffline: false,
      };
    },
    async getStats(): Promise<OutboxStats> {
      return computeStats();
    },
    async remove(id: string): Promise<void> {
      items.delete(id);
      notify();
    },
    subscribe(listener: (stats: OutboxStats) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function createInitialStats(nowMs: number): NetworkTelemetryStats {
  return {
    totalRequestsCount: 0,
    failedRequestsCount: 0,
    queuedRequestsCount: 0,
    compressedRequestsCount: 0,
    liteModeRequestsCount: 0,
    rawBytesTotal: 0,
    wireBytesTotal: 0,
    bytesSavedTotal: 0,
    uiFreezeTimeMs: 0,
    dataLostCount: 0,
    lastUpdatedAt: nowMs,
  };
}

/**
 * Network-aware HTTP client coordinating AbortController timeouts, gzip payload
 * compression, `X-Network-Mode` negotiation, and priority outbox queueing.
 */
export class AdaptiveFetchClient {
  private readonly getNetworkStateFn?: () => NetworkState;
  private readonly getStandardReactiveModeFn?: () => boolean;
  private readonly outbox: OutboxQueueLike;
  private readonly baseFetch: typeof fetch;
  private readonly healthyTimeoutMs: number;
  private readonly degradedTimeoutMs: number;
  private readonly reactiveTimeoutMs: number;
  private readonly now: () => number;
  private readonly onUiFreeze?: (durationMs: number) => void;

  private internalNetworkState: NetworkState;
  private internalStandardReactiveMode: boolean;
  private stats: NetworkTelemetryStats;
  private readonly statsListeners = new Set<
    (stats: NetworkTelemetryStats) => void
  >();

  constructor(options: AdaptiveFetchClientOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.getNetworkStateFn = options.getNetworkState;
    this.getStandardReactiveModeFn = options.getStandardReactiveMode;
    this.internalNetworkState = options.initialNetworkState ?? 'HEALTHY';
    this.internalStandardReactiveMode =
      options.initialStandardReactiveMode ?? false;
    this.outbox = options.outbox ?? createMemoryFallbackOutbox(this.now);
    this.baseFetch =
      options.baseFetch ??
      ((input: RequestInfo | URL, init?: RequestInit) =>
        globalThis.fetch(input, init));
    this.healthyTimeoutMs =
      options.healthyTimeoutMs ?? DEFAULT_HEALTHY_TIMEOUT_MS;
    this.degradedTimeoutMs =
      options.degradedTimeoutMs ?? DEFAULT_DEGRADED_TIMEOUT_MS;
    this.reactiveTimeoutMs =
      options.reactiveTimeoutMs ?? DEFAULT_REACTIVE_TIMEOUT_MS;
    this.onUiFreeze = options.onUiFreeze;
    this.stats = createInitialStats(this.now());
  }

  getNetworkState(): NetworkState {
    return this.getNetworkStateFn
      ? this.getNetworkStateFn()
      : this.internalNetworkState;
  }

  setNetworkState(state: NetworkState): void {
    this.internalNetworkState = state;
  }

  isStandardReactiveMode(): boolean {
    return this.getStandardReactiveModeFn
      ? this.getStandardReactiveModeFn()
      : this.internalStandardReactiveMode;
  }

  setStandardReactiveMode(enabled: boolean): void {
    this.internalStandardReactiveMode = enabled;
  }

  getOutbox(): OutboxQueueLike {
    return this.outbox;
  }

  getStats(): NetworkTelemetryStats {
    return { ...this.stats };
  }

  recordUiFreeze(durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs <= 0) {
      return;
    }
    this.stats.uiFreezeTimeMs += durationMs;
    this.stats.lastUpdatedAt = this.now();
    this.onUiFreeze?.(durationMs);
    this.emitStats();
  }

  resetStats(): void {
    this.stats = createInitialStats(this.now());
    this.emitStats();
  }

  subscribeStats(
    listener: (stats: NetworkTelemetryStats) => void,
  ): () => void {
    this.statsListeners.add(listener);
    return () => {
      this.statsListeners.delete(listener);
    };
  }

  async request<T = unknown>(
    url: string,
    options: AdaptiveFetchOptions = {},
  ): Promise<AdaptiveFetchOutcome<T>> {
    const method: AdaptiveHttpMethod = options.method ?? 'GET';
    const priority: RequestPriority = options.priority ?? 'P0_CRITICAL';
    const reactiveMode = this.isStandardReactiveMode();
    const networkState = this.getNetworkState();
    const isMutation = isMutationMethod(method);
    const startedAt = this.now();

    this.stats.totalRequestsCount += 1;
    this.stats.lastUpdatedAt = startedAt;

    if (options.signal?.aborted) {
      const networkMode: NetworkMode =
        reactiveMode || networkState === 'HEALTHY' ? 'standard' : 'lite';
      const idempotencyKey = reactiveMode
        ? (options.idempotencyKey ?? null)
        : isMutation
          ? (options.idempotencyKey ?? generateUuid())
          : null;
      this.stats.failedRequestsCount += 1;
      this.emitStats();
      return {
        ok: false,
        status: 0,
        queued: false,
        idempotencyKey,
        aborted: true,
        fromCache: false,
        networkMode,
        compressed: false,
        rawBytes: 0,
        wireBytes: 0,
        bytesSaved: 0,
        latencyMs: 0,
        data: null,
        response: null,
        error: 'Request aborted by caller',
      };
    }

    if (reactiveMode) {
      return this.executeReactiveRequest<T>(
        url,
        method,
        isMutation,
        options,
        startedAt,
      );
    }

    return this.executePredictiveRequest<T>(
      url,
      method,
      isMutation,
      priority,
      networkState,
      options,
      startedAt,
    );
  }

  private async executeReactiveRequest<T>(
    url: string,
    method: AdaptiveHttpMethod,
    isMutation: boolean,
    options: AdaptiveFetchOptions,
    startedAt: number,
  ): Promise<AdaptiveFetchOutcome<T>> {
    const networkMode: NetworkMode = 'standard';
    const timeoutMs = options.timeoutMs ?? this.reactiveTimeoutMs;
    const headers = cloneHeaders(options.headers);
    setHeaderIgnoreCase(headers, 'X-Network-Mode', networkMode);
    removeHeaderIgnoreCase(headers, 'Content-Encoding');

    const idempotencyKey = options.idempotencyKey ?? null;
    if (idempotencyKey !== null) {
      setHeaderIgnoreCase(headers, 'Idempotency-Key', idempotencyKey);
    }

    const serialized = this.serializeRequestBody(options.body, headers);

    const exec = await this.performFetchWithTimeout<T>(
      url,
      method,
      headers,
      serialized.text,
      timeoutMs,
      options.signal,
    );

    const latencyMs = Math.max(0, this.now() - startedAt);
    const rawBytes = serialized.rawBytes + exec.resRawBytes;
    const wireBytes = serialized.rawBytes + exec.resWireBytes;
    const bytesSaved = Math.max(0, rawBytes - wireBytes);

    if (exec.ok) {
      this.accumulateTransferBytes(rawBytes, wireBytes, bytesSaved);
      this.emitStats();
      return {
        ok: true,
        status: exec.status,
        queued: false,
        idempotencyKey,
        aborted: false,
        fromCache: false,
        networkMode,
        compressed: false,
        rawBytes,
        wireBytes,
        bytesSaved,
        latencyMs,
        data: exec.data,
        response: exec.response,
        error: null,
      };
    }

    // Reactive mode never falls back to outbox; failed/timed-out writes lose data and freeze UI.
    this.stats.failedRequestsCount += 1;
    if (!exec.callerAborted) {
      if (isMutation) {
        this.stats.dataLostCount += 1;
        this.stats.uiFreezeTimeMs += latencyMs;
        if (latencyMs > 0) {
          this.onUiFreeze?.(latencyMs);
        }
      } else if (exec.timedOut) {
        this.stats.uiFreezeTimeMs += latencyMs;
        if (latencyMs > 0) {
          this.onUiFreeze?.(latencyMs);
        }
      }
    }

    if (exec.response) {
      this.accumulateTransferBytes(rawBytes, wireBytes, bytesSaved);
    }
    this.stats.lastUpdatedAt = this.now();
    this.emitStats();

    return {
      ok: false,
      status: exec.status,
      queued: false,
      idempotencyKey,
      aborted: exec.aborted,
      fromCache: false,
      networkMode,
      compressed: false,
      rawBytes,
      wireBytes,
      bytesSaved,
      latencyMs,
      data: exec.data,
      response: exec.response,
      error: exec.error,
    };
  }

  private async executePredictiveRequest<T>(
    url: string,
    method: AdaptiveHttpMethod,
    isMutation: boolean,
    priority: RequestPriority,
    networkState: NetworkState,
    options: AdaptiveFetchOptions,
    startedAt: number,
  ): Promise<AdaptiveFetchOutcome<T>> {
    const networkMode: NetworkMode =
      networkState === 'HEALTHY' ? 'standard' : 'lite';
    if (networkMode === 'lite') {
      this.stats.liteModeRequestsCount += 1;
    }

    const headers = cloneHeaders(options.headers);
    setHeaderIgnoreCase(headers, 'X-Network-Mode', networkMode);

    if (!isMutation) {
      if (
        networkState === 'PREDICTED_DEGRADATION' &&
        priority === 'P1_BACKGROUND'
      ) {
        const latencyMs = Math.max(0, this.now() - startedAt);
        this.stats.lastUpdatedAt = this.now();
        this.emitStats();
        return {
          ok: false,
          status: 503,
          queued: false,
          idempotencyKey: null,
          aborted: false,
          fromCache: false,
          networkMode,
          compressed: false,
          rawBytes: 0,
          wireBytes: 0,
          bytesSaved: 0,
          latencyMs,
          data: null,
          response: null,
          error: 'Deferred P1_BACKGROUND GET request during PREDICTED_DEGRADATION',
        };
      }

      if (networkState === 'OFFLINE_FIRST') {
        const latencyMs = Math.max(0, this.now() - startedAt);
        this.stats.lastUpdatedAt = this.now();
        this.emitStats();
        return {
          ok: false,
          status: 503,
          queued: false,
          idempotencyKey: null,
          aborted: false,
          fromCache: false,
          networkMode,
          compressed: false,
          rawBytes: 0,
          wireBytes: 0,
          bytesSaved: 0,
          latencyMs,
          data: null,
          response: null,
          error: 'Short-circuited GET request in OFFLINE_FIRST mode',
        };
      }

      const timeoutMs =
        options.timeoutMs ??
        (networkState === 'HEALTHY'
          ? this.healthyTimeoutMs
          : this.degradedTimeoutMs);

      const exec = await this.performFetchWithTimeout<T>(
        url,
        method,
        headers,
        null,
        timeoutMs,
        options.signal,
      );

      const latencyMs = Math.max(0, this.now() - startedAt);
      const rawBytes = exec.resRawBytes;
      const wireBytes = exec.resWireBytes;
      const bytesSaved = Math.max(0, rawBytes - wireBytes);

      if (exec.response) {
        this.accumulateTransferBytes(rawBytes, wireBytes, bytesSaved);
      }
      if (!exec.ok) {
        this.stats.failedRequestsCount += 1;
      }
      this.stats.lastUpdatedAt = this.now();
      this.emitStats();

      return {
        ok: exec.ok,
        status: exec.status,
        queued: false,
        idempotencyKey: null,
        aborted: exec.aborted,
        fromCache: false,
        networkMode,
        compressed: false,
        rawBytes,
        wireBytes,
        bytesSaved,
        latencyMs,
        data: exec.data,
        response: exec.response,
        error: exec.error,
      };
    }

    // Mutation routing (POST / PUT / PATCH / DELETE)
    const mutationMethod: OutboxItem['method'] = method as OutboxItem['method'];
    const idempotencyKey = options.idempotencyKey ?? generateUuid();
    setHeaderIgnoreCase(headers, 'Idempotency-Key', idempotencyKey);

    const outboxHeaders = cloneHeaders(headers);
    removeHeaderIgnoreCase(outboxHeaders, 'Content-Encoding');

    const serialized = this.serializeRequestBody(options.body, headers);
    if (serialized.addedJsonContentType) {
      setHeaderIgnoreCase(outboxHeaders, 'Content-Type', 'application/json');
    }

    const outboxBody = toOutboxBody(options.body);
    const entityType = inferEntityType(url, options.entityType);
    const entityId = inferEntityId(options.entityId, outboxBody);

    const shouldQueueImmediately =
      !options.skipQueueOnDegraded &&
      (networkState === 'OFFLINE_FIRST' ||
        (networkState === 'PREDICTED_DEGRADATION' &&
          priority === 'P1_BACKGROUND'));

    if (shouldQueueImmediately) {
      await this.outbox.enqueue({
        idempotencyKey,
        priority,
        method: mutationMethod,
        url,
        body: outboxBody,
        headers: outboxHeaders,
        entityType,
        entityId,
      });
      this.stats.queuedRequestsCount += 1;
      const latencyMs = Math.max(0, this.now() - startedAt);
      this.stats.lastUpdatedAt = this.now();
      this.emitStats();

      return {
        ok: true,
        status: 202,
        queued: true,
        idempotencyKey,
        aborted: false,
        fromCache: false,
        networkMode,
        compressed: false,
        rawBytes: serialized.rawBytes,
        wireBytes: 0,
        bytesSaved: 0,
        latencyMs,
        data: null,
        response: null,
        error: null,
      };
    }

    if (networkState === 'OFFLINE_FIRST' && options.skipQueueOnDegraded) {
      this.stats.failedRequestsCount += 1;
      const latencyMs = Math.max(0, this.now() - startedAt);
      this.stats.lastUpdatedAt = this.now();
      this.emitStats();

      return {
        ok: false,
        status: 503,
        queued: false,
        idempotencyKey,
        aborted: false,
        fromCache: false,
        networkMode,
        compressed: false,
        rawBytes: serialized.rawBytes,
        wireBytes: 0,
        bytesSaved: 0,
        latencyMs,
        data: null,
        response: null,
        error: 'Offline-first mode: request skipped outbox per skipQueueOnDegraded',
      };
    }

    // Live mutation attempt (HEALTHY, or PREDICTED_DEGRADATION P0_CRITICAL)
    let wireBody: BodyInit | null = serialized.text;
    let reqWireBytes = serialized.rawBytes;
    let compressed = false;

    const shouldCompress =
      networkState !== 'HEALTHY' &&
      options.compressBody !== false &&
      serialized.text !== null &&
      serialized.text.length > 0 &&
      supportsCompressionStream();

    if (shouldCompress && serialized.text !== null) {
      const gzipped = await compressGzipBytes(serialized.text);
      const bodyBytes = new Uint8Array(gzipped.byteLength);
      bodyBytes.set(gzipped);
      wireBody = bodyBytes;
      reqWireBytes = bodyBytes.byteLength;
      compressed = true;
      setHeaderIgnoreCase(headers, 'Content-Encoding', 'gzip');
      this.stats.compressedRequestsCount += 1;
    }

    const timeoutMs =
      options.timeoutMs ??
      (networkState === 'HEALTHY'
        ? this.healthyTimeoutMs
        : this.degradedTimeoutMs);

    const exec = await this.performFetchWithTimeout<T>(
      url,
      method,
      headers,
      wireBody,
      timeoutMs,
      options.signal,
    );

    const latencyMs = Math.max(0, this.now() - startedAt);
    const rawBytes = serialized.rawBytes + exec.resRawBytes;
    const wireBytes = reqWireBytes + exec.resWireBytes;
    const bytesSaved = Math.max(0, rawBytes - wireBytes);

    if (exec.ok) {
      this.accumulateTransferBytes(rawBytes, wireBytes, bytesSaved);
      this.emitStats();
      return {
        ok: true,
        status: exec.status,
        queued: false,
        idempotencyKey,
        aborted: false,
        fromCache: false,
        networkMode,
        compressed,
        rawBytes,
        wireBytes,
        bytesSaved,
        latencyMs,
        data: exec.data,
        response: exec.response,
        error: null,
      };
    }

    // Fallback to IndexedDB outbox on network failure, timeout, or 5xx (never on explicit caller abort or 4xx)
    const isTransientFailure =
      !exec.callerAborted && (exec.status === 0 || exec.status >= 500 || exec.timedOut);

    if (isTransientFailure && !options.skipQueueOnDegraded) {
      await this.outbox.enqueue({
        idempotencyKey,
        priority,
        method: mutationMethod,
        url,
        body: outboxBody,
        headers: outboxHeaders,
        entityType,
        entityId,
      });
      this.stats.queuedRequestsCount += 1;
      this.accumulateTransferBytes(rawBytes, wireBytes, bytesSaved);
      this.emitStats();

      return {
        ok: true,
        status: 202,
        queued: true,
        idempotencyKey,
        aborted: false,
        fromCache: false,
        networkMode,
        compressed,
        rawBytes,
        wireBytes,
        bytesSaved,
        latencyMs,
        data: null,
        response: null,
        error: null,
      };
    }

    this.stats.failedRequestsCount += 1;
    this.accumulateTransferBytes(rawBytes, wireBytes, bytesSaved);
    this.emitStats();

    return {
      ok: false,
      status: exec.status,
      queued: false,
      idempotencyKey,
      aborted: exec.aborted,
      fromCache: false,
      networkMode,
      compressed,
      rawBytes,
      wireBytes,
      bytesSaved,
      latencyMs,
      data: exec.data,
      response: exec.response,
      error: exec.error,
    };
  }

  private serializeRequestBody(
    body: Record<string, unknown> | string | null | undefined,
    headers: Record<string, string>,
  ): {
    text: string | null;
    rawBytes: number;
    addedJsonContentType: boolean;
  } {
    if (body === null || body === undefined) {
      return { text: null, rawBytes: 0, addedJsonContentType: false };
    }

    if (typeof body === 'string') {
      return {
        text: body,
        rawBytes: utf8ByteLength(body),
        addedJsonContentType: false,
      };
    }

    const text = JSON.stringify(body);
    let addedJsonContentType = false;
    if (!hasHeaderIgnoreCase(headers, 'Content-Type')) {
      setHeaderIgnoreCase(headers, 'Content-Type', 'application/json');
      addedJsonContentType = true;
    }
    return {
      text,
      rawBytes: utf8ByteLength(text),
      addedJsonContentType,
    };
  }

  private async performFetchWithTimeout<T>(
    url: string,
    method: AdaptiveHttpMethod,
    headers: Record<string, string>,
    body: BodyInit | null,
    timeoutMs: number,
    externalSignal?: AbortSignal,
  ): Promise<{
    ok: boolean;
    status: number;
    aborted: boolean;
    callerAborted: boolean;
    timedOut: boolean;
    data: T | null;
    response: Response | null;
    resRawBytes: number;
    resWireBytes: number;
    error: string | null;
  }> {
    if (externalSignal?.aborted) {
      return {
        ok: false,
        status: 0,
        aborted: true,
        callerAborted: true,
        timedOut: false,
        data: null,
        response: null,
        resRawBytes: 0,
        resWireBytes: 0,
        error: 'Request aborted by caller',
      };
    }

    const controller = new AbortController();
    let callerAborted = false;
    let timedOut = false;

    const onExternalAbort = (): void => {
      callerAborted = true;
      controller.abort(externalSignal?.reason);
    };

    if (externalSignal) {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const effectiveTimeoutMs = Math.max(1, timeoutMs);
    const timerId = setTimeout(() => {
      if (!callerAborted) {
        timedOut = true;
        controller.abort(
          new DOMException(
            `Request timed out after ${effectiveTimeoutMs}ms`,
            'TimeoutError',
          ),
        );
      }
    }, effectiveTimeoutMs);

    try {
      const init: RequestInit = {
        method,
        headers,
        signal: controller.signal,
      };
      if (body !== null && method !== 'GET') {
        init.body = body;
      }

      const response = await this.baseFetch(resolveApiUrl(url), init);
      const parsed = await readResponsePayloadAndBytes<T>(response);

      if (response.ok) {
        return {
          ok: true,
          status: response.status,
          aborted: false,
          callerAborted: false,
          timedOut: false,
          data: parsed.data,
          response,
          resRawBytes: parsed.rawBytes,
          resWireBytes: parsed.wireBytes,
          error: null,
        };
      }

      return {
        ok: false,
        status: response.status,
        aborted: false,
        callerAborted: false,
        timedOut: false,
        data: parsed.data,
        response,
        resRawBytes: parsed.rawBytes,
        resWireBytes: parsed.wireBytes,
        error: `HTTP ${response.status}`,
      };
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Network request failed';
      const isAbortError =
        callerAborted ||
        timedOut ||
        (err instanceof DOMException &&
          (err.name === 'AbortError' || err.name === 'TimeoutError'));

      return {
        ok: false,
        status: 0,
        aborted: isAbortError,
        callerAborted,
        timedOut,
        data: null,
        response: null,
        resRawBytes: 0,
        resWireBytes: 0,
        error: timedOut
          ? `Request timed out after ${effectiveTimeoutMs}ms`
          : message,
      };
    } finally {
      clearTimeout(timerId);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  private accumulateTransferBytes(
    rawBytes: number,
    wireBytes: number,
    bytesSaved: number,
  ): void {
    this.stats.rawBytesTotal += rawBytes;
    this.stats.wireBytesTotal += wireBytes;
    this.stats.bytesSavedTotal += bytesSaved;
    this.stats.lastUpdatedAt = this.now();
  }

  private emitStats(): void {
    if (this.statsListeners.size === 0) {
      return;
    }
    const snapshot = this.getStats();
    for (const listener of this.statsListeners) {
      listener(snapshot);
    }
  }
}

/**
 * Factory creating a configured `AdaptiveFetchClient`.
 */
export function createAdaptiveFetchClient(
  options: AdaptiveFetchClientOptions = {},
): AdaptiveFetchClient {
  return new AdaptiveFetchClient(options);
}
