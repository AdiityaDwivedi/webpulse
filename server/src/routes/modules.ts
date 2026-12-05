import { and, asc, count, eq, type SQL } from 'drizzle-orm';
import { Hono } from 'hono';
import { ModuleDifficulty } from '@webpulse/shared';
import { modules } from '../db/schema.js';
import type { AppEnv } from '../types.js';
import {
  parseBoundedIntQuery,
  rowToModuleFull,
  UUID_PARAM_REGEX,
} from '../utils/serializers.js';

export const moduleRoutes = new Hono<AppEnv>();

moduleRoutes.get('/modules', async (c) => {
  const db = c.get('db');
  const networkMode = c.get('networkMode');
  const maxPageLimit = c.get('maxPageLimit');

  const defaultLimit = networkMode === 'lite' ? maxPageLimit : 20;
  const requestedLimit = parseBoundedIntQuery(
    c.req.query('limit'),
    defaultLimit,
    1,
    100,
  );
  const limit = Math.min(requestedLimit, maxPageLimit);
  const offset = parseBoundedIntQuery(
    c.req.query('offset'),
    0,
    0,
    100_000,
  );

  const category = c.req.query('category')?.trim();
  const rawDifficulty = c.req.query('difficulty')?.trim();

  const filters: SQL[] = [];
  if (category && category.length > 0) {
    filters.push(eq(modules.category, category));
  }
  if (rawDifficulty && rawDifficulty.length > 0) {
    const parsedDifficulty = ModuleDifficulty.safeParse(rawDifficulty);
    if (!parsedDifficulty.success) {
      return c.json({ error: 'Invalid difficulty filter' }, 400);
    }
    filters.push(eq(modules.difficulty, parsedDifficulty.data));
  }

  const whereClause = filters.length > 0 ? and(...filters) : undefined;

  const [rows, countResult] = await Promise.all([
    db
      .select()
      .from(modules)
      .where(whereClause)
      .orderBy(asc(modules.sequenceOrder))
      .limit(limit)
      .offset(offset),
    db.select({ total: count() }).from(modules).where(whereClause),
  ]);

  const items = rows.map(rowToModuleFull);
  const total = Number(countResult[0]?.total ?? 0);

  return c.json({
    items,
    total,
    mode: 'standard',
  });
});

moduleRoutes.get('/modules/index', async (c) => {
  const db = c.get('db');
  const rows = await db
    .select({
      id: modules.id,
      slug: modules.slug,
      sequenceOrder: modules.sequenceOrder,
      title: modules.title,
      summary: modules.summary,
      category: modules.category,
      difficulty: modules.difficulty,
      durationSec: modules.durationSec,
      tags: modules.tags,
      mediaAssets: modules.mediaAssets,
      updatedAt: modules.updatedAt,
    })
    .from(modules)
    .orderBy(asc(modules.sequenceOrder))
    .limit(1000);

  const items = rows.map((row) => ({
    id: row.id,
    slug: row.slug,
    sequenceOrder: row.sequenceOrder,
    title: row.title,
    summary: row.summary,
    category: row.category,
    difficulty: row.difficulty,
    durationSec: row.durationSec,
    tags: Array.isArray(row.tags) ? row.tags : [],
    audioUrl: row.mediaAssets.audioUrl,
    updatedAt: row.updatedAt.toISOString(),
  }));

  c.header('Cache-Control', 'public, max-age=300');
  return c.json({
    items,
    total: items.length,
    mode: 'index' as const,
  });
});

moduleRoutes.get('/modules/:id', async (c) => {
  const db = c.get('db');
  const idOrSlug = c.req.param('id').trim();
  if (idOrSlug.length === 0) {
    return c.json({ error: 'Module identifier is required' }, 400);
  }

  const condition = UUID_PARAM_REGEX.test(idOrSlug)
    ? eq(modules.id, idOrSlug)
    : eq(modules.slug, idOrSlug);

  const rows = await db.select().from(modules).where(condition).limit(1);
  const row = rows[0];
  if (!row) {
    return c.json({ error: 'Module not found' }, 404);
  }

  return c.json(rowToModuleFull(row));
});

moduleRoutes.get('/modules/:id/transcript', async (c) => {
  const db = c.get('db');
  const idOrSlug = c.req.param('id').trim();
  if (idOrSlug.length === 0) {
    return c.json({ error: 'Module identifier is required' }, 400);
  }

  const condition = UUID_PARAM_REGEX.test(idOrSlug)
    ? eq(modules.id, idOrSlug)
    : eq(modules.slug, idOrSlug);

  const rows = await db
    .select({
      id: modules.id,
      title: modules.title,
      transcript: modules.transcript,
      durationSec: modules.durationSec,
      updatedAt: modules.updatedAt,
    })
    .from(modules)
    .where(condition)
    .limit(1);

  const row = rows[0];
  if (!row) {
    return c.json({ error: 'Module not found' }, 404);
  }

  return c.json({
    id: row.id,
    title: row.title,
    transcript: row.transcript,
    durationSec: row.durationSec,
    updatedAt: row.updatedAt.toISOString(),
  });
});
