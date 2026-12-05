import { createHash, randomUUID } from 'node:crypto';
import { desc, eq, sql } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  BatchSyncNotesRequest,
  BatchSyncNotesResponse,
  UpsertNoteInput,
} from '@webpulse/shared';
import type { WebPulseDbExecutor } from '../db/index.js';
import { idempotencyKeys, notes, type NoteRow } from '../db/schema.js';
import type { AppEnv } from '../types.js';
import {
  parseBoundedIntQuery,
  parseJsonBody,
  rowToNote,
  UUID_PARAM_REGEX,
} from '../utils/serializers.js';

export const noteRoutes = new Hono<AppEnv>();

const BATCH_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

const CreateNoteBodySchema = z.object({
  id: z.string().uuid().optional(),
  moduleId: z.string().uuid().nullable().optional(),
  title: z.string().min(1).max(240),
  body: z.string(),
  tags: z.array(z.string()).optional(),
  version: z.number().int().positive().optional(),
  clientUpdatedAt: z.string().optional(),
});

function isForeignKeyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  if (code === '23503') {
    return true;
  }
  const cause = (error as { cause?: unknown }).cause;
  return (
    typeof cause === 'object' &&
    cause !== null &&
    (cause as { code?: unknown }).code === '23503'
  );
}

async function upsertNoteRecord(
  executor: WebPulseDbExecutor,
  input: UpsertNoteInput,
): Promise<NoteRow> {
  const clientUpdatedAtDate = new Date(input.clientUpdatedAt);
  const safeClientUpdatedAt = Number.isNaN(clientUpdatedAtDate.getTime())
    ? new Date()
    : clientUpdatedAtDate;
  const now = new Date();

  const upserted = await executor
    .insert(notes)
    .values({
      id: input.id,
      moduleId: input.moduleId,
      title: input.title,
      body: input.body,
      tags: input.tags,
      version: input.version,
      clientUpdatedAt: safeClientUpdatedAt,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: notes.id,
      set: {
        moduleId: sql`CASE WHEN ${notes.clientUpdatedAt} <= ${safeClientUpdatedAt} THEN excluded.module_id ELSE ${notes.moduleId} END`,
        title: sql`CASE WHEN ${notes.clientUpdatedAt} <= ${safeClientUpdatedAt} THEN excluded.title ELSE ${notes.title} END`,
        body: sql`CASE WHEN ${notes.clientUpdatedAt} <= ${safeClientUpdatedAt} THEN excluded.body ELSE ${notes.body} END`,
        tags: sql`CASE WHEN ${notes.clientUpdatedAt} <= ${safeClientUpdatedAt} THEN excluded.tags ELSE ${notes.tags} END`,
        version: sql`CASE WHEN ${notes.clientUpdatedAt} <= ${safeClientUpdatedAt} THEN GREATEST(excluded.version, ${notes.version}) ELSE ${notes.version} END`,
        clientUpdatedAt: sql`GREATEST(${notes.clientUpdatedAt}, ${safeClientUpdatedAt})`,
        updatedAt: now,
      },
    })
    .returning();

  const row = upserted[0];
  if (row) {
    return row;
  }

  const existing = await executor
    .select()
    .from(notes)
    .where(eq(notes.id, input.id))
    .limit(1);
  if (!existing[0]) {
    throw new Error(`Failed to persist note ${input.id}`);
  }
  return existing[0];
}

noteRoutes.get('/notes', async (c) => {
  const db = c.get('db');
  const maxPageLimit = c.get('maxPageLimit');
  const moduleId = c.req.query('moduleId')?.trim();

  if (moduleId && !UUID_PARAM_REGEX.test(moduleId)) {
    return c.json({ error: 'Invalid moduleId UUID query parameter' }, 400);
  }

  const requestedLimit = parseBoundedIntQuery(c.req.query('limit'), 50, 1, 200);
  const limit = Math.min(requestedLimit, maxPageLimit);

  const rows = moduleId
    ? await db
        .select()
        .from(notes)
        .where(eq(notes.moduleId, moduleId))
        .orderBy(desc(notes.updatedAt))
        .limit(limit)
    : await db
        .select()
        .from(notes)
        .orderBy(desc(notes.updatedAt))
        .limit(limit);

  const items = rows.map(rowToNote);
  return c.json({
    notes: items,
    items,
    total: items.length,
  });
});

noteRoutes.post('/notes', async (c) => {
  const parsed = await parseJsonBody(c, CreateNoteBodySchema);
  if (!parsed.ok) {
    return parsed.response;
  }

  const data = parsed.data;
  const input: UpsertNoteInput = {
    id: data.id ?? randomUUID(),
    moduleId: data.moduleId ?? null,
    title: data.title,
    body: data.body,
    tags: data.tags ?? [],
    version: data.version ?? 1,
    clientUpdatedAt: data.clientUpdatedAt ?? new Date().toISOString(),
  };

  const executor: WebPulseDbExecutor = c.get('dbTx') ?? c.get('db');
  try {
    const savedRow = await upsertNoteRecord(executor, input);
    return c.json(
      {
        note: rowToNote(savedRow),
        deduplicated: false,
      },
      201,
    );
  } catch (err) {
    if (isForeignKeyError(err)) {
      return c.json({ error: 'Referenced moduleId does not exist' }, 400);
    }
    throw err;
  }
});

noteRoutes.put('/notes/:id', async (c) => {
  const noteId = c.req.param('id').trim();
  if (!UUID_PARAM_REGEX.test(noteId)) {
    return c.json({ error: 'Invalid note ID UUID' }, 400);
  }

  const parsed = await parseJsonBody(c, CreateNoteBodySchema);
  if (!parsed.ok) {
    return parsed.response;
  }

  const data = parsed.data;
  if (data.id && data.id !== noteId) {
    return c.json(
      { error: 'Body note id does not match route parameter id' },
      400,
    );
  }

  const input: UpsertNoteInput = {
    id: noteId,
    moduleId: data.moduleId ?? null,
    title: data.title,
    body: data.body,
    tags: data.tags ?? [],
    version: data.version ?? 1,
    clientUpdatedAt: data.clientUpdatedAt ?? new Date().toISOString(),
  };

  const executor: WebPulseDbExecutor = c.get('dbTx') ?? c.get('db');
  try {
    const savedRow = await upsertNoteRecord(executor, input);
    return c.json({
      note: rowToNote(savedRow),
      deduplicated: false,
    });
  } catch (err) {
    if (isForeignKeyError(err)) {
      return c.json({ error: 'Referenced moduleId does not exist' }, 400);
    }
    throw err;
  }
});

noteRoutes.delete('/notes/:id', async (c) => {
  const noteId = c.req.param('id').trim();
  if (!UUID_PARAM_REGEX.test(noteId)) {
    return c.json({ error: 'Invalid note ID UUID' }, 400);
  }

  const executor: WebPulseDbExecutor = c.get('dbTx') ?? c.get('db');
  const deletedRows = await executor
    .delete(notes)
    .where(eq(notes.id, noteId))
    .returning({ id: notes.id });

  return c.json({
    deleted: deletedRows.length > 0,
    noteId,
    deduplicated: false,
  });
});

async function handleBatchSync(c: Context<AppEnv>): Promise<Response> {
  const parsed = await parseJsonBody(c, BatchSyncNotesRequest);
  if (!parsed.ok) {
    return parsed.response;
  }

  const { operations } = parsed.data;
  for (const op of operations) {
    if (op.op === 'upsert' && !op.note) {
      return c.json(
        {
          error: `Batch upsert operation for note ${op.noteId} is missing required note payload`,
        },
        400,
      );
    }
  }

  const appliedIds: string[] = [];
  const deduplicatedIds: string[] = [];

  const executeBatch = async (tx: WebPulseDbExecutor): Promise<void> => {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + BATCH_IDEMPOTENCY_TTL_MS);

    for (const op of operations) {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${op.idempotencyKey}))`,
      );

      const existingKeys = await tx
        .select()
        .from(idempotencyKeys)
        .where(eq(idempotencyKeys.key, op.idempotencyKey))
        .limit(1);

      const existingKey = existingKeys[0];
      if (existingKey && existingKey.expiresAt.getTime() > now.getTime()) {
        deduplicatedIds.push(op.noteId);
        continue;
      }

      if (existingKey) {
        await tx
          .delete(idempotencyKeys)
          .where(eq(idempotencyKeys.key, op.idempotencyKey));
      }

      if (op.op === 'upsert' && op.note) {
        await upsertNoteRecord(tx, {
          ...op.note,
          id: op.note.id || op.noteId,
        });
      } else if (op.op === 'delete') {
        await tx.delete(notes).where(eq(notes.id, op.noteId));
      }

      const opHash = createHash('sha256')
        .update(JSON.stringify(op), 'utf8')
        .digest('hex');

      await tx
        .insert(idempotencyKeys)
        .values({
          key: op.idempotencyKey,
          method: 'POST',
          path: c.req.path,
          requestHash: opHash,
          statusCode: 200,
          responseBody: { op: op.op, noteId: op.noteId },
          expiresAt,
        })
        .onConflictDoNothing({ target: idempotencyKeys.key });

      appliedIds.push(op.noteId);
    }
  };

  try {
    const activeTx = c.get('dbTx');
    if (activeTx) {
      await executeBatch(activeTx);
    } else {
      await c.get('db').transaction(async (tx) => {
        await executeBatch(tx);
      });
    }
  } catch (err) {
    if (isForeignKeyError(err)) {
      return c.json({ error: 'Referenced moduleId does not exist' }, 400);
    }
    throw err;
  }

  const responsePayload = BatchSyncNotesResponse.parse({
    appliedIds,
    deduplicatedIds,
    serverTimestamp: new Date().toISOString(),
  });

  return c.json(responsePayload);
}

noteRoutes.post('/sync/batch', handleBatchSync);
noteRoutes.post('/notes/batch', handleBatchSync);
