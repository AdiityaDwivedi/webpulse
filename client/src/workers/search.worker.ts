import type {
  CachedModuleRecord,
  SearchWorkerRequestMessage,
  SearchWorkerResponseMessage,
} from '../network/contracts';
import { createWebPulseDb, getWebPulseDb } from '../network/db';
import {
  loadSearchableModuleRecords,
  searchCachedModuleRecords,
  searchIndexedDbModules,
} from './searchEngine';

interface DedicatedSearchWorkerScope {
  onmessage: ((event: MessageEvent<SearchWorkerRequestMessage>) => void) | null;
  postMessage(message: SearchWorkerResponseMessage): void;
}

const DEFAULT_CACHE_KEY = '__default__';
const warmedCatalogByDb = new Map<string, CachedModuleRecord[]>();

function isWorkerControlMessage(
  value: unknown,
): value is SearchWorkerRequestMessage {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Partial<SearchWorkerRequestMessage>;
  if (typeof candidate.requestId !== 'string') {
    return false;
  }
  if (candidate.type === 'WARMUP_INDEX') {
    return true;
  }
  return (
    candidate.type === 'SEARCH_MODULES' &&
    typeof candidate.payload === 'object' &&
    candidate.payload !== null
  );
}

function isDedicatedWorkerContext(): boolean {
  if (typeof self === 'undefined') {
    return false;
  }
  const scope = self as unknown as {
    postMessage?: unknown;
  };
  return (
    !('localStorage' in scope) &&
    typeof scope.postMessage === 'function'
  );
}

/**
 * Executes a single worker search request against IndexedDB (or warmed in-memory
 * catalog when explicitly preloaded in the dedicated worker) without throwing.
 */
export async function executeSearchWorkerRequest(
  request: SearchWorkerRequestMessage,
  options: { useWarmCache?: boolean } = {},
): Promise<SearchWorkerResponseMessage> {
  if (request.type === 'WARMUP_INDEX') {
    const cacheKey = request.dbName ?? DEFAULT_CACHE_KEY;
    try {
      const existing = warmedCatalogByDb.get(cacheKey);
      if (existing && existing.length > 0 && !request.forceRefresh) {
        return {
          type: 'WARMUP_OK',
          requestId: request.requestId,
          count: existing.length,
        };
      }
      const db = request.dbName
        ? createWebPulseDb({ name: request.dbName })
        : getWebPulseDb();
      const records = await loadSearchableModuleRecords(db);
      if (records.length > 0) {
        warmedCatalogByDb.set(cacheKey, records);
      }
      return {
        type: 'WARMUP_OK',
        requestId: request.requestId,
        count: records.length,
      };
    } catch (error) {
      return {
        type: 'SEARCH_ERROR',
        requestId: request.requestId,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  const { requestId, payload, dbName } = request;
  const cacheKey = dbName ?? DEFAULT_CACHE_KEY;
  try {
    if (options.useWarmCache) {
      const warmed = warmedCatalogByDb.get(cacheKey);
      if (warmed && warmed.length > 0) {
        const result = searchCachedModuleRecords(warmed, payload);
        return {
          type: 'SEARCH_RESULT',
          requestId,
          payload: result,
        };
      }
    }

    const db = dbName ? createWebPulseDb({ name: dbName }) : getWebPulseDb();
    const result = await searchIndexedDbModules(payload, db);
    if (options.useWarmCache) {
      const cachedCount = warmedCatalogByDb.get(cacheKey)?.length ?? 0;
      if (cachedCount === 0) {
        const loaded = await loadSearchableModuleRecords(db);
        if (loaded.length > 0) {
          warmedCatalogByDb.set(cacheKey, loaded);
        }
      }
    }
    return {
      type: 'SEARCH_RESULT',
      requestId,
      payload: result,
    };
  } catch (error) {
    return {
      type: 'SEARCH_ERROR',
      requestId,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Handles an incoming MessageEvent in the dedicated search Web Worker and posts
 * the SearchWorkerResponseMessage back to the main thread.
 */
export async function handleSearchWorkerMessage(
  event: MessageEvent<SearchWorkerRequestMessage>,
  postResponse: (response: SearchWorkerResponseMessage) => void,
): Promise<void> {
  const rawData: unknown = event.data;
  if (!isWorkerControlMessage(rawData)) {
    return;
  }
  const response = await executeSearchWorkerRequest(rawData, {
    useWarmCache: isDedicatedWorkerContext(),
  });
  postResponse(response);
}

if (isDedicatedWorkerContext()) {
  const workerSelf = self as unknown as DedicatedSearchWorkerScope;
  workerSelf.onmessage = (event: MessageEvent<SearchWorkerRequestMessage>) => {
    void handleSearchWorkerMessage(event, (response) => {
      workerSelf.postMessage(response);
    });
  };
}
