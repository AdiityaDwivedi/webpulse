import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import type { MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { idempotencyKeys } from '../db/schema.js';
import type { AppEnv } from '../types.js';

const IDEMPOTENT_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const UuidSchema = z.string().uuid();

export interface IdempotencyMiddlewareOptions {
  ttlMs?: number;
}

function computeRequestHash(
  method: string,
  path: string,
  rawBodyText: string,
): string {
  let canonicalBody = rawBodyText;
  const trimmed = rawBodyText.trim();
  if (trimmed.length > 0) {
    try {
      canonicalBody = JSON.stringify(JSON.parse(trimmed));
    } catch {
      canonicalBody = rawBodyText;
    }
  }
  return createHash('sha256')
    .update(`${method.toUpperCase()}:${path}:${canonicalBody}`, 'utf8')
    .digest('hex');
}

async function readCanonicalBodyText(c: {
  get: (key: 'rawBodyText') => string | undefined;
  set: (key: 'rawBodyText', value: string) => void;
  req: {
    raw: Request;
    method: string;
    url: string;
  };
}): Promise<string> {
  const cached = c.get('rawBodyText');
  if (typeof cached === 'string') {
    return cached;
  }

  const text = await c.req.raw.text();
  c.set('rawBodyText', text);

  // Replace raw Request so downstream handlers can still call `c.req.json()` cleanly.
  const nextHeaders = new Headers(c.req.raw.headers);
  const bytes = Buffer.from(text, 'utf8');
  const buf = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buf).set(bytes);
  c.req.raw = new Request(c.req.url, {
    method: c.req.method,
    headers: nextHeaders,
    body: bytes.byteLength > 0 ? buf : undefined,
  });

  return text;
}

/**
 * Transactional `Idempotency-Key` middleware backed by `idempotency_keys`.
 *
 * Uses a transaction-scoped Postgres advisory lock (`pg_advisory_xact_lock`) inside
 * `db.transaction` so concurrent or delayed tunnel-recovery retries with the same key
 * and payload return the original cached response without creating duplicate rows.
 * Reusing the same key with a conflicting payload is rejected with `409 Conflict`.
 */
export function idempotencyMiddleware(
  options: IdempotencyMiddlewareOptions = {},
): MiddlewareHandler<AppEnv> {
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;

  return async (c, next) => {
    const method = c.req.method.toUpperCase();
    if (!IDEMPOTENT_METHODS.has(method)) {
      await next();
      return;
    }

    const rawKey = c.req.header('idempotency-key')?.trim();
    if (!rawKey) {
      await next();
      return;
    }

    const parsedKey = UuidSchema.safeParse(rawKey);
    if (!parsedKey.success) {
      return c.json(
        { error: 'Invalid Idempotency-Key header; expected RFC 4122 UUID' },
        400,
      );
    }

    const idempotencyKey = parsedKey.data;
    const rawBodyText = await readCanonicalBodyText(c);
    const requestHash = computeRequestHash(method, c.req.path, rawBodyText);
    const db = c.get('db');

    let replayResponse: Response | null = null;
    let routeThrewError: unknown = null;

    await db.transaction(async (tx) => {
      // Serialize concurrent tunnel-recovery retries targeting the exact same key.
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${idempotencyKey}))`,
      );

      const existingRows = await tx
        .select()
        .from(idempotencyKeys)
        .where(eq(idempotencyKeys.key, idempotencyKey))
        .limit(1);

      const existing = existingRows[0];
      const now = new Date();

      if (existing) {
        if (existing.expiresAt.getTime() > now.getTime()) {
          if (
            existing.method !== method ||
            existing.path !== c.req.path ||
            existing.requestHash !== requestHash
          ) {
            replayResponse = c.json(
              {
                error:
                  'Idempotency-Key conflict: key already used for a different request payload or endpoint',
                deduplicated: false,
              },
              409,
            );
            return;
          }

          const replayHeaders = new Headers({
            'content-type': 'application/json; charset=UTF-8',
            'x-idempotency-status': 'deduplicated',
            'x-idempotency-replay': 'true',
          });
          replayResponse = new Response(JSON.stringify(existing.responseBody), {
            status: existing.statusCode,
            headers: replayHeaders,
          });
          return;
        }

        // Remove expired key record before cleanly recording a fresh execution.
        await tx
          .delete(idempotencyKeys)
          .where(
            and(
              eq(idempotencyKeys.key, idempotencyKey),
              eq(idempotencyKeys.method, existing.method),
            ),
          );
      }

      c.set('dbTx', tx);
      c.set('idempotencyKey', idempotencyKey);

      try {
        await next();
      } catch (err) {
        routeThrewError = err;
        throw err;
      }

      if (c.error) {
        throw c.error;
      }

      if (c.res.status >= 200 && c.res.status < 300) {
        const resClone = c.res.clone();
        const resText = await resClone.text();
        let parsedBody: unknown = null;
        if (resText.trim().length > 0) {
          try {
            parsedBody = JSON.parse(resText);
          } catch {
            parsedBody = { raw: resText };
          }
        }

        await tx
          .insert(idempotencyKeys)
          .values({
            key: idempotencyKey,
            method,
            path: c.req.path,
            requestHash,
            statusCode: c.res.status,
            responseBody: parsedBody ?? {},
            expiresAt: new Date(Date.now() + ttlMs),
          })
          .onConflictDoNothing({ target: idempotencyKeys.key });

        const updatedHeaders = new Headers(c.res.headers);
        updatedHeaders.set('x-idempotency-status', 'processed');
        updatedHeaders.set('x-idempotency-replay', 'false');
        c.res = new Response(resText, {
          status: c.res.status,
          statusText: c.res.statusText,
          headers: updatedHeaders,
        });
      }
    });

    if (routeThrewError !== null) {
      throw routeThrewError;
    }

    if (replayResponse !== null) {
      c.res = replayResponse;
    }
  };
}
