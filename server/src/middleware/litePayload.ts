import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { MiddlewareHandler } from 'hono';
import { ModuleFull, toModuleLite } from '@webpulse/shared';
import type { AppEnv } from '../types.js';

const gzipAsync = promisify(gzip);

export const LITE_MAX_PAGE_SIZE = 8;

const VERBOSE_KEYS_TO_STRIP = new Set([
  'rawTranscript',
  'extendedMetadata',
  'highResAssets',
  'transcript',
  'metadata',
  'mediaAssets',
]);

export interface LitePayloadMiddlewareOptions {
  maxItems?: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toTranscriptPreview(transcript: string): string {
  return transcript.length > 160
    ? `${transcript.slice(0, 157).trimEnd()}...`
    : transcript;
}

function acceptsGzipResponse(acceptEncoding: string | undefined): boolean {
  if (!acceptEncoding || acceptEncoding.trim().length === 0) {
    return true;
  }
  const normalized = acceptEncoding.toLowerCase();
  if (normalized.includes('gzip') && !normalized.includes('gzip;q=0')) {
    return true;
  }
  // Respect explicit `Accept-Encoding: identity` without gzip opt-in.
  if (normalized === 'identity') {
    return false;
  }
  return normalized.includes('*') && !normalized.includes('*;q=0');
}

function stripRecordFieldsForLite(
  record: Record<string, unknown>,
  maxItems: number,
  depth = 0,
): unknown {
  // If the object conforms cleanly to `ModuleFull`, project it with shared `toModuleLite`.
  const parsedFull = ModuleFull.safeParse(record);
  if (parsedFull.success) {
    return toModuleLite(parsedFull.data);
  }

  const next: Record<string, unknown> = {};

  // Preserve lightweight audio/preview fields if raw shapes use alternative keys
  // (`rawTranscript`, `extendedMetadata`, `highResAssets`) prior to stripping.
  const rawTranscript =
    typeof record.rawTranscript === 'string'
      ? record.rawTranscript
      : typeof record.transcript === 'string'
        ? record.transcript
        : null;
  if (rawTranscript !== null && typeof record.transcriptPreview !== 'string') {
    next.transcriptPreview = toTranscriptPreview(rawTranscript);
  }

  if (typeof record.audioUrl !== 'string') {
    const assetCandidate = isPlainRecord(record.mediaAssets)
      ? record.mediaAssets
      : isPlainRecord(record.highResAssets)
        ? record.highResAssets
        : null;
    if (assetCandidate && typeof assetCandidate.audioUrl === 'string') {
      next.audioUrl = assetCandidate.audioUrl;
    }
  }

  for (const [key, value] of Object.entries(record)) {
    if (VERBOSE_KEYS_TO_STRIP.has(key)) {
      continue;
    }
    if (key === 'mode' && depth === 0 && value === 'standard') {
      next[key] = 'lite';
      continue;
    }
    if (key === 'items' && Array.isArray(value)) {
      const capped = value.slice(0, maxItems);
      next[key] = capped.map((entry) =>
        stripValueForLite(entry, maxItems, depth + 1),
      );
      continue;
    }
    next[key] = stripValueForLite(value, maxItems, depth + 1);
  }

  return next;
}

/**
 * Strips verbose module/metadata fields and enforces the lite pagination cap.
 */
export function stripValueForLite(
  value: unknown,
  maxItems = LITE_MAX_PAGE_SIZE,
  depth = 0,
): unknown {
  if (Array.isArray(value)) {
    const sliced = depth === 0 ? value.slice(0, maxItems) : value;
    return sliced.map((entry) => stripValueForLite(entry, maxItems, depth + 1));
  }
  if (isPlainRecord(value)) {
    return stripRecordFieldsForLite(value, maxItems, depth);
  }
  return value;
}

function appendVaryHeader(headers: Headers, valueToAdd: string): void {
  const existing = headers.get('vary');
  if (!existing) {
    headers.set('vary', valueToAdd);
    return;
  }
  const existingSet = new Set(
    existing
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter((item) => item.length > 0),
  );
  const additions = valueToAdd
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0 && !existingSet.has(item.toLowerCase()));
  if (additions.length > 0) {
    headers.set('vary', `${existing}, ${additions.join(', ')}`);
  }
}

/**
 * Middleware enforcing `X-Network-Mode: lite`:
 * - Caps pagination to 8 items
 * - Strips heavy metadata (`rawTranscript`, `extendedMetadata`, `highResAssets`, `transcript`, `metadata`, `mediaAssets`)
 * - Gzip-compresses JSON responses when permitted by `Accept-Encoding`
 * - Attaches `X-Payload-Saved-Bytes` and `X-Uncompressed-Length` headers
 */
export function litePayloadMiddleware(
  options: LitePayloadMiddlewareOptions = {},
): MiddlewareHandler<AppEnv> {
  const maxItems = options.maxItems ?? LITE_MAX_PAGE_SIZE;

  return async (c, next) => {
    const isLiteMode =
      c.req.header('x-network-mode')?.trim().toLowerCase() === 'lite';
    const isSearchIndexRoute = c.req.path === '/api/modules/index';
    const isTranscriptRoute = c.req.path.endsWith('/transcript');

    c.set('networkMode', isLiteMode ? 'lite' : 'standard');
    c.set('maxPageLimit', isLiteMode && !isSearchIndexRoute ? maxItems : isSearchIndexRoute ? 1000 : 100);

    await next();

    if (
      !isLiteMode ||
      c.req.method.toUpperCase() === 'HEAD' ||
      c.req.path === '/api/ping' ||
      c.req.path === '/api/health'
    ) {
      return;
    }

    if (c.res.status < 200 || c.res.status >= 400 || c.res.status === 204) {
      return;
    }

    const contentType = (c.res.headers.get('content-type') ?? '').toLowerCase();
    if (!contentType.includes('application/json')) {
      return;
    }

    const originalText = await c.res.text();
    if (originalText.trim().length === 0) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(originalText);
    } catch {
      return;
    }

    const strippedPayload =
      isSearchIndexRoute || isTranscriptRoute
        ? parsed
        : stripValueForLite(parsed, maxItems, 0);
    const liteJsonText = JSON.stringify(strippedPayload);
    const liteUncompressedBytes = Buffer.byteLength(liteJsonText, 'utf8');
    const baselineBytes = Math.max(
      c.get('baselineFullBytes') ?? 0,
      Buffer.byteLength(originalText, 'utf8'),
    );

    const headers = new Headers(c.res.headers);
    headers.set('content-type', 'application/json; charset=UTF-8');
    headers.set('x-network-mode', 'lite');
    headers.set('x-uncompressed-length', String(baselineBytes));
    appendVaryHeader(headers, 'Accept-Encoding, X-Network-Mode');

    let wireBuffer: Uint8Array;
    if (acceptsGzipResponse(c.req.header('accept-encoding'))) {
      const compressed = await gzipAsync(Buffer.from(liteJsonText, 'utf8'));
      wireBuffer = new Uint8Array(compressed);
      headers.set('content-encoding', 'gzip');
    } else {
      wireBuffer = new Uint8Array(Buffer.from(liteJsonText, 'utf8'));
      headers.delete('content-encoding');
    }

    const wireBytes = wireBuffer.byteLength;
    const savedBytes = Math.max(0, baselineBytes - wireBytes);
    headers.set('content-length', String(wireBytes));
    headers.set('x-payload-saved-bytes', String(savedBytes));
    headers.set(
      'x-lite-uncompressed-saved-bytes',
      String(Math.max(0, baselineBytes - liteUncompressedBytes)),
    );

    const copy = new Uint8Array(wireBuffer.byteLength);
    copy.set(wireBuffer);

    c.res = new Response(copy, {
      status: c.res.status,
      statusText: c.res.statusText,
      headers,
    });
  };
}
