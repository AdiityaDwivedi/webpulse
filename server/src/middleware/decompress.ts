import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../types.js';

const gunzipAsync = promisify(gunzip);
const DEFAULT_MAX_DECOMPRESSED_BYTES = 10 * 1024 * 1024;
const METHODS_WITHOUT_BODY = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface DecompressMiddlewareOptions {
  maxOutputBytes?: number;
}

function hasGzipEncoding(headerValue: string | undefined): boolean {
  if (!headerValue) {
    return false;
  }
  return headerValue
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .some((encoding) => encoding === 'gzip' || encoding === 'x-gzip');
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/**
 * Detects `Content-Encoding: gzip` on incoming requests, decompresses the body
 * via Node's native `zlib.gunzip`, validates JSON when applicable, and rewrites
 * the underlying `Request` so downstream Hono `.json()` / `.text()` reads work cleanly.
 */
export function decompressMiddleware(
  options: DecompressMiddlewareOptions = {},
): MiddlewareHandler<AppEnv> {
  const maxOutputBytes =
    options.maxOutputBytes ?? DEFAULT_MAX_DECOMPRESSED_BYTES;

  return async (c, next) => {
    const method = c.req.method.toUpperCase();
    if (METHODS_WITHOUT_BODY.has(method)) {
      await next();
      return;
    }

    const contentEncoding = c.req.header('content-encoding');
    if (!hasGzipEncoding(contentEncoding)) {
      await next();
      return;
    }

    let compressedBytes: ArrayBuffer;
    try {
      compressedBytes = await c.req.raw.arrayBuffer();
    } catch {
      return c.json({ error: 'Unable to read compressed request body' }, 400);
    }

    if (compressedBytes.byteLength === 0) {
      await next();
      return;
    }

    let decompressedBuffer: Buffer;
    try {
      decompressedBuffer = await gunzipAsync(Buffer.from(compressedBytes), {
        maxOutputLength: maxOutputBytes,
      });
    } catch {
      return c.json({ error: 'Invalid gzip-compressed request body' }, 400);
    }

    const decodedText = decompressedBuffer.toString('utf8');
    const contentType = (c.req.header('content-type') ?? '').toLowerCase();

    if (contentType.includes('application/json') && decodedText.trim().length > 0) {
      try {
        JSON.parse(decodedText);
      } catch {
        return c.json(
          { error: 'Decompressed request body is not valid JSON' },
          400,
        );
      }
    }

    c.set('rawBodyText', decodedText);

    const nextHeaders = new Headers(c.req.raw.headers);
    nextHeaders.delete('content-encoding');
    nextHeaders.set(
      'content-length',
      String(Buffer.byteLength(decodedText, 'utf8')),
    );
    if (!nextHeaders.has('content-type') && decodedText.trim().length > 0) {
      nextHeaders.set('content-type', 'application/json; charset=utf-8');
    }

    const bodyInit = toArrayBuffer(new Uint8Array(decompressedBuffer));
    const replacementRequest = new Request(c.req.url, {
      method: c.req.method,
      headers: nextHeaders,
      body: bodyInit,
    });

    c.req.raw = replacementRequest;
    await next();
  };
}
