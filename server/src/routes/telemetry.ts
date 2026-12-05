import { randomUUID } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  ExecutionMode,
  NetworkState,
  TelemetryEvent,
} from '@webpulse/shared';
import { telemetryEvents } from '../db/schema.js';
import type { AppEnv } from '../types.js';
import { parseJsonBody } from '../utils/serializers.js';

export const telemetryRoutes = new Hono<AppEnv>();

type NewTelemetryEventRow = typeof telemetryEvents.$inferInsert;

const FlexibleTelemetryInput = z.object({
  id: z.string().uuid().optional(),
  sessionId: z.string().min(1).default('default-session'),
  mode: ExecutionMode.default('PREDICTIVE'),
  eventType: z.string().min(1),
  networkState: NetworkState.default('HEALTHY'),
  rttMs: z.number().nonnegative().nullable().optional(),
  slopeMsPerSec: z.number().nullable().optional(),
  bytesTransferred: z.number().int().nonnegative().nullable().optional(),
  latencyMs: z.number().nonnegative().nullable().optional(),
  payload: z.record(z.string(), z.unknown()).default({}),
  recordedAt: z.string().optional(),
});

const TelemetryBodySchema = z.union([
  z.object({
    events: z.array(z.union([TelemetryEvent, FlexibleTelemetryInput])).min(1).max(200),
  }),
  TelemetryEvent,
  FlexibleTelemetryInput,
]);

async function handleTelemetryIngest(c: Context<AppEnv>): Promise<Response> {
  const parsed = await parseJsonBody(c, TelemetryBodySchema);
  if (!parsed.ok) {
    return parsed.response;
  }

  const rawEvents =
    'events' in parsed.data ? parsed.data.events : [parsed.data];

  const rows: NewTelemetryEventRow[] = rawEvents.map((event) => {
    const parsedDate = event.recordedAt ? new Date(event.recordedAt) : new Date();
    return {
      id: event.id ?? randomUUID(),
      sessionId: event.sessionId,
      mode: event.mode,
      eventType: event.eventType,
      networkState: event.networkState,
      rttMs: event.rttMs ?? null,
      slopeMsPerSec: event.slopeMsPerSec ?? null,
      bytesTransferred: event.bytesTransferred ?? null,
      latencyMs: event.latencyMs ?? null,
      payload: event.payload,
      recordedAt: Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate,
    };
  });

  const executor = c.get('dbTx') ?? c.get('db');
  await executor
    .insert(telemetryEvents)
    .values(rows)
    .onConflictDoNothing({ target: telemetryEvents.id });

  return c.json(
    {
      accepted: rows.length,
      ids: rows.map((row) => row.id),
    },
    202,
  );
}

telemetryRoutes.post('/telemetry', handleTelemetryIngest);
telemetryRoutes.post('/telemetry/batch', handleTelemetryIngest);
