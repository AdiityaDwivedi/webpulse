import {
  SearchComputeRequest,
  type ModuleLite,
  type SearchComputeResponse,
  type SearchFacetBucket,
} from '@webpulse/shared';
import type { CachedModuleRecord } from '../network/contracts';
import {
  getWebPulseDb,
  searchIndexRecordToCachedStub,
  type WebPulseDB,
} from '../network/db';

const SCORE_TITLE = 25;
const SCORE_TITLE_EXACT_PHRASE = 10;
const SCORE_TAGS = 8;
const SCORE_CATEGORY = 7;
const SCORE_SUMMARY = 3;
const SCORE_SLUG = 2;
const SCORE_TRANSCRIPT = 1;
const TRANSCRIPT_PREVIEW_MAX_LEN = 160;
const TRANSCRIPT_PREVIEW_SLICE_LEN = 157;

interface ScoredRecord {
  record: CachedModuleRecord;
  score: number;
}

function defaultNowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function tokenizeQuery(rawQuery: string): string[] {
  const trimmed = rawQuery.trim().toLowerCase();
  if (trimmed.length === 0) {
    return [];
  }
  return trimmed.split(/\s+/).filter((token) => token.length > 0);
}

function scoreRecord(
  record: CachedModuleRecord,
  tokens: readonly string[],
  normalizedQueryLower: string,
): number | null {
  if (tokens.length === 0) {
    return 0;
  }

  const titleLower = record.title.toLowerCase();
  const summaryLower = record.summary.toLowerCase();
  const categoryLower = record.category.toLowerCase();
  const slugLower = record.slug.toLowerCase();
  const transcriptLower = record.transcript.toLowerCase();
  const tagsLower = record.tags.map((tag) => tag.toLowerCase());

  let score = 0;

  for (const token of tokens) {
    const inTitle = titleLower.includes(token);
    const inTags = tagsLower.some((tag) => tag.includes(token));
    const inCategory = categoryLower.includes(token);
    const inSummary = summaryLower.includes(token);
    const inSlug = slugLower.includes(token);
    const inTranscript = transcriptLower.includes(token);

    if (
      !inTitle &&
      !inTags &&
      !inCategory &&
      !inSummary &&
      !inSlug &&
      !inTranscript
    ) {
      return null;
    }

    if (inTitle) {
      score += SCORE_TITLE;
    }
    if (inTags) {
      score += SCORE_TAGS;
    }
    if (inCategory) {
      score += SCORE_CATEGORY;
    }
    if (inSummary) {
      score += SCORE_SUMMARY;
    }
    if (inSlug) {
      score += SCORE_SLUG;
    }
    if (inTranscript) {
      score += SCORE_TRANSCRIPT;
    }
  }

  if (
    titleLower === normalizedQueryLower ||
    (tokens.length > 1 && titleLower.includes(normalizedQueryLower))
  ) {
    score += SCORE_TITLE_EXACT_PHRASE;
  }

  return score;
}

function toSortedFacetBuckets(counts: ReadonlyMap<string, number>): SearchFacetBucket[] {
  return Array.from(counts.entries())
    .map(([label, count]) => ({ label, count }))
    .sort((a, b) => {
      if (b.count !== a.count) {
        return b.count - a.count;
      }
      return a.label.localeCompare(b.label);
    });
}

function projectToModuleLite(record: CachedModuleRecord): ModuleLite {
  const transcriptPreview =
    record.transcript.length > TRANSCRIPT_PREVIEW_MAX_LEN
      ? `${record.transcript.slice(0, TRANSCRIPT_PREVIEW_SLICE_LEN).trimEnd()}...`
      : record.transcript;
  const audioUrl = record.audioUrl || record.mediaAssets?.audioUrl || '';

  return {
    id: record.id,
    slug: record.slug,
    sequenceOrder: record.sequenceOrder,
    title: record.title,
    summary: record.summary,
    category: record.category,
    difficulty: record.difficulty,
    durationSec: record.durationSec,
    tags: [...record.tags],
    audioUrl,
    transcriptPreview,
    updatedAt: record.updatedAt,
  };
}

function executeSearch(
  records: readonly CachedModuleRecord[],
  request: Partial<SearchComputeRequest>,
): Omit<SearchComputeResponse, 'latencyMs'> {
  const normalized = SearchComputeRequest.parse(request);
  const tokens = tokenizeQuery(normalized.query);
  const normalizedQueryLower = normalized.query.trim().toLowerCase();
  const categoryFilter = normalized.category?.trim();
  const categoryFilterLower =
    categoryFilter && categoryFilter.length > 0 ? categoryFilter.toLowerCase() : null;
  const difficultyFilter = normalized.difficulty;

  const matched: ScoredRecord[] = [];
  const categoryCounts = new Map<string, number>();
  const difficultyCounts = new Map<string, number>();
  let totalDurationSec = 0;

  for (const record of records) {
    if (
      categoryFilterLower !== null &&
      record.category.toLowerCase() !== categoryFilterLower
    ) {
      continue;
    }

    if (difficultyFilter !== undefined && record.difficulty !== difficultyFilter) {
      continue;
    }

    const score = scoreRecord(record, tokens, normalizedQueryLower);
    if (score === null) {
      continue;
    }

    matched.push({ record, score });
    categoryCounts.set(record.category, (categoryCounts.get(record.category) ?? 0) + 1);
    difficultyCounts.set(
      record.difficulty,
      (difficultyCounts.get(record.difficulty) ?? 0) + 1,
    );
    totalDurationSec += record.durationSec;
  }

  matched.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    if (a.record.sequenceOrder !== b.record.sequenceOrder) {
      return a.record.sequenceOrder - b.record.sequenceOrder;
    }
    return a.record.id.localeCompare(b.record.id);
  });

  const totalCount = matched.length;
  const page = matched.slice(normalized.offset, normalized.offset + normalized.limit);

  return {
    items: page.map((entry) => projectToModuleLite(entry.record)),
    totalCount,
    analytics: {
      byCategory: toSortedFacetBuckets(categoryCounts),
      byDifficulty: toSortedFacetBuckets(difficultyCounts),
      totalDurationSec,
    },
    location: 'CLIENT_WORKER',
  };
}

/**
 * Runs deterministic multi-token full-text search, relevance scoring, and
 * facet/duration aggregation over an in-memory array of cached module records.
 */
export function searchCachedModuleRecords(
  records: readonly CachedModuleRecord[],
  request: Partial<SearchComputeRequest>,
  nowMs: () => number = defaultNowMs,
): SearchComputeResponse {
  const startMs = nowMs();
  const result = executeSearch(records, request);
  const latencyMs = Math.max(0, nowMs() - startMs);

  return {
    ...result,
    latencyMs,
  };
}

/**
 * Loads searchable records from the lightweight IndexedDB `searchIndex` table
 * enriched with any full transcripts/assets cached in `db.modules`, falling back cleanly
 * to `db.modules` when `searchIndex` is empty (e.g., isolated unit-test fixtures).
 */
export async function loadSearchableModuleRecords(
  db: WebPulseDB,
): Promise<CachedModuleRecord[]> {
  const [cachedModules, indexRecords] = await Promise.all([
    db.modules.toArray(),
    typeof db.searchIndex?.toArray === 'function'
      ? db.searchIndex.toArray()
      : Promise.resolve([]),
  ]);

  if (indexRecords.length === 0) {
    return cachedModules;
  }

  const cachedById = new Map<string, CachedModuleRecord>();
  for (const mod of cachedModules) {
    cachedById.set(mod.id, mod);
  }

  const merged: CachedModuleRecord[] = [];
  const seenIds = new Set<string>();
  for (const idxRow of indexRecords) {
    seenIds.add(idxRow.id);
    merged.push(cachedById.get(idxRow.id) ?? searchIndexRecordToCachedStub(idxRow));
  }
  for (const mod of cachedModules) {
    if (!seenIds.has(mod.id)) {
      merged.push(mod);
    }
  }
  return merged;
}

/**
 * Loads searchable module records from IndexedDB via Dexie and executes full-text
 * search + analytics aggregation inside the caller's execution context (e.g. Web Worker).
 */
export async function searchIndexedDbModules(
  request: Partial<SearchComputeRequest>,
  db?: WebPulseDB,
  nowMs: () => number = defaultNowMs,
): Promise<SearchComputeResponse> {
  const startMs = nowMs();
  const targetDb = db ?? getWebPulseDb();
  const records = await loadSearchableModuleRecords(targetDb);
  const result = executeSearch(records, request);
  const latencyMs = Math.max(0, nowMs() - startMs);

  return {
    ...result,
    latencyMs,
  };
}
