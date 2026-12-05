import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { getDb, type WebPulseDb } from './db/index.js';
import { decompressMiddleware } from './middleware/decompress.js';
import { idempotencyMiddleware } from './middleware/idempotency.js';
import { litePayloadMiddleware } from './middleware/litePayload.js';
import { computeRoutes } from './routes/compute.js';
import { arenaMediaRoutes } from './routes/arenaMedia.js';
import { mediaRoutes } from './routes/media.js';
import { moduleRoutes } from './routes/modules.js';
import { noteRoutes } from './routes/notes.js';
import { telemetryRoutes } from './routes/telemetry.js';
import type { AppEnv } from './types.js';

export interface CreateAppOptions {
  db?: WebPulseDb;
}

const NON_DB_ROUTE_PREFIXES = ['/api/ping', '/api/health', '/api/arena/'] as const;

function requiresDatabase(path: string): boolean {
  return !NON_DB_ROUTE_PREFIXES.some(
    (prefix) => path === prefix || path.startsWith(prefix),
  );
}

/**
 * Builds the configured WebPulse Hono application with decompression,
 * Lite DTO transformation/compression, transactional idempotency, and API routes.
 */
export function createApp(options: CreateAppOptions = {}): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use(
    '*',
    cors({
      origin: '*',
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowHeaders: [
        'Content-Type',
        'Authorization',
        'Idempotency-Key',
        'X-Network-Mode',
        'Content-Encoding',
        'Accept-Encoding',
      ],
      exposeHeaders: [
        'Content-Encoding',
        'Content-Length',
        'X-Payload-Saved-Bytes',
        'X-Lite-Uncompressed-Saved-Bytes',
        'X-Uncompressed-Length',
        'X-Network-Mode',
        'X-Idempotency-Status',
        'X-Idempotency-Replay',
        'X-Media-Tier',
        'X-Media-Resolution',
        'X-Media-Bitrate-Kbps',
        'X-Media-Segment',
        'X-Chunk-Bytes',
        'X-Arena-Tier',
        'X-Arena-Seq',
        'X-Arena-Bitrate-Kbps',
        'X-Arena-Chunk-Bytes',
      ],
    }),
  );

  app.use('/api/*', async (c, next) => {
    if (!requiresDatabase(c.req.path)) {
      await next();
      return;
    }

    if (options.db) {
      c.set('db', options.db);
      await next();
      return;
    }

    if (!process.env.DATABASE_URL) {
      return c.json(
        { error: 'Database unavailable: DATABASE_URL is not configured.' },
        503,
      );
    }

    c.set('db', getDb());
    await next();
  });

  app.use('/api/*', decompressMiddleware());
  app.use('/api/*', litePayloadMiddleware());
  app.use('/api/*', idempotencyMiddleware());

  app.get('/api/ping', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json({
      ok: true,
      ts: Date.now(),
    });
  });

  app.get('/api/health', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json({
      ok: true,
      service: 'webpulse-server',
      timestamp: Date.now(),
    });
  });

  app.route('/api', moduleRoutes);
  app.route('/api', mediaRoutes);
  app.route('/api', arenaMediaRoutes);
  app.route('/api', computeRoutes);
  app.route('/api', noteRoutes);
  app.route('/api', telemetryRoutes);

  app.notFound((c) => {
    return c.json({ error: `Route not found: ${c.req.path}` }, 404);
  });

  app.onError((err, c) => {
    console.error('Unhandled API error:', err);
    return c.json({ error: 'Internal server error' }, 500);
  });

  return app;
}

export const app = createApp();
export default app;
