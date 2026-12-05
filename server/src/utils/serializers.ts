import type { Context } from 'hono';
import type { z } from 'zod';
import type { ModuleFull, Note } from '@webpulse/shared';
import type { ModuleRow, NoteRow } from '../db/schema.js';
import type { AppEnv } from '../types.js';

export const UUID_PARAM_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Converts a Postgres `modules` row into a shared `ModuleFull` DTO.
 */
export function rowToModuleFull(row: ModuleRow): ModuleFull {
  return {
    id: row.id,
    slug: row.slug,
    sequenceOrder: row.sequenceOrder,
    title: row.title,
    summary: row.summary,
    category: row.category,
    difficulty: row.difficulty,
    durationSec: row.durationSec,
    tags: row.tags,
    mediaAssets: row.mediaAssets,
    transcript: row.transcript,
    metadata: row.metadata,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Converts a Postgres `notes` row into a shared `Note` DTO.
 */
export function rowToNote(row: NoteRow): Note {
  return {
    id: row.id,
    moduleId: row.moduleId,
    title: row.title,
    body: row.body,
    tags: row.tags,
    version: row.version,
    clientUpdatedAt: row.clientUpdatedAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Parses JSON request body (reusing cached decompressed text if available)
 * and validates it against a Zod schema, returning a structured 400 error on failure.
 */
export async function parseJsonBody<TSchema extends z.ZodTypeAny>(
  c: Context<AppEnv>,
  schema: TSchema,
): Promise<
  | { ok: true; data: z.output<TSchema> }
  | { ok: false; response: Response }
> {
  let rawJson: unknown;
  const cachedText = c.get('rawBodyText');

  try {
    if (typeof cachedText === 'string') {
      rawJson = cachedText.trim().length > 0 ? JSON.parse(cachedText) : {};
    } else {
      rawJson = await c.req.json();
    }
  } catch {
    return {
      ok: false,
      response: c.json({ error: 'Malformed JSON request body' }, 400),
    };
  }

  const parsed = schema.safeParse(rawJson);
  if (!parsed.success) {
    return {
      ok: false,
      response: c.json(
        {
          error: 'Validation failed',
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        },
        400,
      ),
    };
  }

  return { ok: true, data: parsed.data };
}

/**
 * Parses an optional query integer within inclusive bounds.
 */
export function parseBoundedIntQuery(
  rawValue: string | undefined,
  defaultValue: number,
  minValue: number,
  maxValue: number,
): number {
  if (!rawValue) {
    return defaultValue;
  }
  const parsed = Number.parseInt(rawValue, 10);
  if (!Number.isFinite(parsed) || Number.isNaN(parsed)) {
    return defaultValue;
  }
  return Math.max(minValue, Math.min(maxValue, parsed));
}
