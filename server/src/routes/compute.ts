import { and, asc, count, desc, eq, ilike, or, sql, type SQL } from 'drizzle-orm';
import { Hono } from 'hono';
import {
  SearchComputeRequest,
  SearchComputeResponse,
  toModuleLite,
  type SearchFacetBucket,
} from '@webpulse/shared';
import { modules } from '../db/schema.js';
import type { AppEnv } from '../types.js';
import { parseJsonBody, rowToModuleFull } from '../utils/serializers.js';

export const computeRoutes = new Hono<AppEnv>();

function escapeIlikePattern(token: string): string {
  return token.replace(/[\\%_]/g, (match) => `\\${match}`);
}

function buildRelevanceSql(
  tokens: readonly string[],
  rawQueryTrimmed: string,
): SQL<number> {
  if (tokens.length === 0) {
    return sql<number>`0`;
  }

  const terms: SQL<number>[] = tokens.map((token) => {
    const pattern = `%${escapeIlikePattern(token)}%`;
    return sql<number>`(
      CASE WHEN ${modules.title} ILIKE ${pattern} THEN 25 ELSE 0 END +
      CASE WHEN (${modules.tags})::text ILIKE ${pattern} THEN 8 ELSE 0 END +
      CASE WHEN ${modules.category} ILIKE ${pattern} THEN 7 ELSE 0 END +
      CASE WHEN ${modules.summary} ILIKE ${pattern} THEN 3 ELSE 0 END +
      CASE WHEN ${modules.slug} ILIKE ${pattern} THEN 2 ELSE 0 END +
      CASE WHEN ${modules.transcript} ILIKE ${pattern} THEN 1 ELSE 0 END
    )`;
  });

  if (tokens.length > 1) {
    const phrasePattern = `%${escapeIlikePattern(rawQueryTrimmed)}%`;
    terms.push(
      sql<number>`(CASE WHEN ${modules.title} ILIKE ${phrasePattern} THEN 10 ELSE 0 END)`,
    );
  }

  return sql.join(terms, sql` + `) as SQL<number>;
}

function sortFacetBuckets(
  rows: readonly { label: string; count: number }[],
): SearchFacetBucket[] {
  return rows
    .map((row) => ({ label: row.label, count: Number(row.count) }))
    .sort((a, b) => {
      if (b.count !== a.count) {
        return b.count - a.count;
      }
      return a.label.localeCompare(b.label);
    });
}

computeRoutes.post('/compute/search', async (c) => {
  const startedMs = performance.now();
  const parsed = await parseJsonBody(c, SearchComputeRequest);
  if (!parsed.ok) {
    return parsed.response;
  }

  const db = c.get('db');
  const maxPageLimit = c.get('maxPageLimit');
  const reqData = parsed.data;
  const effectiveLimit = Math.min(reqData.limit, maxPageLimit);

  const normalizedQuery = reqData.query.trim();
  const tokens =
    normalizedQuery.length > 0
      ? normalizedQuery
          .toLowerCase()
          .split(/\s+/)
          .filter((token) => token.length > 0)
      : [];

  const filters: SQL[] = [];
  if (reqData.category && reqData.category.trim().length > 0) {
    filters.push(eq(modules.category, reqData.category.trim()));
  }
  if (reqData.difficulty) {
    filters.push(eq(modules.difficulty, reqData.difficulty));
  }

  for (const token of tokens) {
    const pattern = `%${escapeIlikePattern(token)}%`;
    const tokenCondition = or(
      ilike(modules.title, pattern),
      ilike(modules.summary, pattern),
      ilike(modules.category, pattern),
      ilike(modules.slug, pattern),
      ilike(modules.transcript, pattern),
      sql`(${modules.tags})::text ILIKE ${pattern}`,
    );
    if (tokenCondition) {
      filters.push(tokenCondition);
    }
  }

  const whereClause = filters.length > 0 ? and(...filters) : undefined;
  const orderByClauses =
    tokens.length > 0
      ? [desc(buildRelevanceSql(tokens, normalizedQuery)), asc(modules.sequenceOrder)]
      : [asc(modules.sequenceOrder)];

  const [matchedRows, totalsResult, categoryRows, difficultyRows] =
    await Promise.all([
      db
        .select()
        .from(modules)
        .where(whereClause)
        .orderBy(...orderByClauses)
        .limit(effectiveLimit)
        .offset(reqData.offset),
      db
        .select({
          totalCount: count(),
          totalDurationSec: sql<number>`COALESCE(SUM(${modules.durationSec}), 0)`,
        })
        .from(modules)
        .where(whereClause),
      db
        .select({
          label: modules.category,
          count: count(),
        })
        .from(modules)
        .where(whereClause)
        .groupBy(modules.category),
      db
        .select({
          label: modules.difficulty,
          count: count(),
        })
        .from(modules)
        .where(whereClause)
        .groupBy(modules.difficulty),
    ]);

  const items = matchedRows.map((row) => toModuleLite(rowToModuleFull(row)));
  const totalCount = Number(totalsResult[0]?.totalCount ?? 0);
  const totalDurationSec = Number(totalsResult[0]?.totalDurationSec ?? 0);
  const latencyMs = Number(
    Math.max(0, performance.now() - startedMs).toFixed(2),
  );

  const responsePayload = SearchComputeResponse.parse({
    items,
    totalCount,
    analytics: {
      byCategory: sortFacetBuckets(categoryRows),
      byDifficulty: sortFacetBuckets(difficultyRows),
      totalDurationSec,
    },
    location: 'SERVER',
    latencyMs,
  });

  return c.json(responsePayload);
});
