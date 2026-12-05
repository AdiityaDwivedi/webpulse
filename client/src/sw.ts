import { clientsClaim } from 'workbox-core';
import {
  cleanupOutdatedCaches,
  precacheAndRoute,
  type PrecacheEntry,
} from 'workbox-precaching';
import { registerRoute } from 'workbox-routing';
import { CacheFirst, NetworkFirst } from 'workbox-strategies';
import {
  NetworkState,
  type NetworkState as NetworkStateType,
} from '@webpulse/shared';
import type {
  SwCacheStrategy,
  SwNetworkStateAckMessage,
  SwNetworkStateMessage,
} from './network/contracts';

export const WEBPULSE_API_CACHE = 'webpulse-api-v1';
export const WEBPULSE_MEDIA_CACHE = 'webpulse-media-v1';

export interface SwRuntimeGlobalScope {
  skipWaiting(): Promise<void>;
  addEventListener(
    type: string,
    listener: (event: SwMessageEventLike) => void,
  ): void;
  __WB_MANIFEST?: Array<PrecacheEntry | string>;
}

export type WebPulseServiceWorkerGlobalScope = SwRuntimeGlobalScope;

declare const self: SwRuntimeGlobalScope;

export interface SwReplyPortLike {
  postMessage(message: unknown): void;
}

export interface SwMessageEventLike {
  data: unknown;
  ports?: ReadonlyArray<SwReplyPortLike>;
}

export interface SwStrategyController {
  getStrategy(): SwCacheStrategy;
  setStrategy(strategy: SwCacheStrategy): void;
  handleMessageEvent(event: SwMessageEventLike): SwNetworkStateAckMessage | null;
}

function isValidNetworkState(value: unknown): value is NetworkStateType {
  return (
    typeof value === 'string' &&
    (NetworkState.options as readonly string[]).includes(value)
  );
}

/**
 * Resolves the active Workbox caching strategy for a network state and mode toggle.
 */
export function resolveSwStrategy(
  state: NetworkStateType,
  standardReactiveMode: boolean,
): SwCacheStrategy {
  if (
    !standardReactiveMode &&
    (state === 'PREDICTED_DEGRADATION' || state === 'OFFLINE_FIRST')
  ) {
    return 'CacheFirst';
  }
  return 'NetworkFirst';
}

/**
 * Type guard validating incoming WEBPULSE_NETWORK_STATE bridge messages.
 */
export function isSwNetworkStateMessage(
  value: unknown,
): value is SwNetworkStateMessage {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    candidate.type === 'WEBPULSE_NETWORK_STATE' &&
    isValidNetworkState(candidate.state) &&
    typeof candidate.standardReactiveMode === 'boolean' &&
    typeof candidate.timestamp === 'number'
  );
}

/**
 * Extracts and maps a valid network state bridge message to a SW cache strategy.
 */
export function selectStrategyFromMessage(
  message: unknown,
): SwCacheStrategy | null {
  if (!isSwNetworkStateMessage(message)) {
    return null;
  }
  return resolveSwStrategy(message.state, message.standardReactiveMode);
}

/**
 * Builds the acknowledgement payload sent back over MessageChannel ports[0].
 */
export function buildSwAckMessage(
  message: SwNetworkStateMessage,
): SwNetworkStateAckMessage {
  return {
    type: 'WEBPULSE_NETWORK_STATE_ACK',
    strategy: resolveSwStrategy(message.state, message.standardReactiveMode),
    state: message.state,
    standardReactiveMode: message.standardReactiveMode,
  };
}

export function isApiModulesPathname(pathname: string): boolean {
  return pathname === '/api/modules' || pathname.startsWith('/api/modules/');
}

export function isApiMediaPathname(pathname: string): boolean {
  return pathname === '/api/media' || pathname.startsWith('/api/media/');
}

/**
 * Creates a stateful strategy controller suitable for both Service Worker runtime and unit tests.
 */
export function createSwStrategyController(
  initialStrategy: SwCacheStrategy = 'NetworkFirst',
): SwStrategyController {
  let activeStrategy: SwCacheStrategy = initialStrategy;

  return {
    getStrategy(): SwCacheStrategy {
      return activeStrategy;
    },
    setStrategy(strategy: SwCacheStrategy): void {
      activeStrategy = strategy;
    },
    handleMessageEvent(
      event: SwMessageEventLike,
    ): SwNetworkStateAckMessage | null {
      if (!isSwNetworkStateMessage(event.data)) {
        return null;
      }
      activeStrategy = resolveSwStrategy(
        event.data.state,
        event.data.standardReactiveMode,
      );
      const ack = buildSwAckMessage(event.data);
      const replyPort = event.ports?.[0];
      if (replyPort) {
        replyPort.postMessage(ack);
      }
      return ack;
    },
  };
}

function isServiceWorkerRuntime(): boolean {
  return (
    typeof self !== 'undefined' &&
    typeof self === 'object' &&
    'skipWaiting' in self &&
    typeof (self as unknown as { skipWaiting?: unknown }).skipWaiting ===
      'function'
  );
}

if (isServiceWorkerRuntime()) {
  const strategyController = createSwStrategyController('NetworkFirst');

  cleanupOutdatedCaches();

  const rawManifest = self.__WB_MANIFEST;
  const precacheEntries: Array<PrecacheEntry | string> = Array.isArray(
    rawManifest,
  )
    ? rawManifest
    : [];
  precacheAndRoute(precacheEntries);

  self.addEventListener('install', () => {
    void self.skipWaiting();
  });
  clientsClaim();

  const apiStrategies: Record<SwCacheStrategy, NetworkFirst | CacheFirst> = {
    NetworkFirst: new NetworkFirst({
      cacheName: WEBPULSE_API_CACHE,
      networkTimeoutSeconds: 4,
    }),
    CacheFirst: new CacheFirst({
      cacheName: WEBPULSE_API_CACHE,
    }),
  };

  const mediaStrategies: Record<SwCacheStrategy, NetworkFirst | CacheFirst> = {
    NetworkFirst: new NetworkFirst({
      cacheName: WEBPULSE_MEDIA_CACHE,
      networkTimeoutSeconds: 4,
    }),
    CacheFirst: new CacheFirst({
      cacheName: WEBPULSE_MEDIA_CACHE,
    }),
  };

  registerRoute(
    ({ request, url }) =>
      request.method === 'GET' && isApiModulesPathname(url.pathname),
    (options) => apiStrategies[strategyController.getStrategy()].handle(options),
    'GET',
  );

  registerRoute(
    ({ request, url }) =>
      request.method === 'GET' && isApiMediaPathname(url.pathname),
    (options) =>
      mediaStrategies[strategyController.getStrategy()].handle(options),
    'GET',
  );

  self.addEventListener('message', (event: SwMessageEventLike) => {
    strategyController.handleMessageEvent(event);
  });
}
