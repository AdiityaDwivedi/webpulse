import {
  index,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import type {
  ExecutionMode,
  ModuleDifficulty,
  ModuleMediaAssets,
  ModuleVerboseMetadata,
  NetworkState,
} from '@webpulse/shared';

export const modules = pgTable(
  'modules',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    slug: text('slug').notNull().unique(),
    sequenceOrder: integer('sequence_order').notNull(),
    title: text('title').notNull(),
    summary: text('summary').notNull(),
    category: text('category').notNull(),
    difficulty: text('difficulty').$type<ModuleDifficulty>().notNull(),
    durationSec: integer('duration_sec').notNull(),
    tags: jsonb('tags').$type<string[]>().notNull(),
    mediaAssets: jsonb('media_assets').$type<ModuleMediaAssets>().notNull(),
    transcript: text('transcript').notNull(),
    metadata: jsonb('metadata').$type<ModuleVerboseMetadata>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index('modules_category_idx').on(table.category),
    index('modules_difficulty_idx').on(table.difficulty),
    index('modules_sequence_order_idx').on(table.sequenceOrder),
  ],
);

export const notes = pgTable(
  'notes',
  {
    id: uuid('id').primaryKey(),
    moduleId: uuid('module_id').references(() => modules.id, {
      onDelete: 'set null',
    }),
    title: text('title').notNull(),
    body: text('body').notNull(),
    tags: jsonb('tags').$type<string[]>().notNull(),
    version: integer('version').default(1).notNull(),
    clientUpdatedAt: timestamp('client_updated_at', {
      withTimezone: true,
    }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [index('notes_module_id_idx').on(table.moduleId)],
);

export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    key: uuid('key').primaryKey(),
    method: text('method').notNull(),
    path: text('path').notNull(),
    requestHash: text('request_hash').notNull(),
    statusCode: integer('status_code').notNull(),
    responseBody: jsonb('response_body').$type<unknown>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [index('idempotency_keys_expires_at_idx').on(table.expiresAt)],
);

export const telemetryEvents = pgTable(
  'telemetry_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sessionId: text('session_id').notNull(),
    mode: text('mode').$type<ExecutionMode>().notNull(),
    eventType: text('event_type').notNull(),
    networkState: text('network_state').$type<NetworkState>().notNull(),
    rttMs: real('rtt_ms'),
    slopeMsPerSec: real('slope_ms_per_sec'),
    bytesTransferred: integer('bytes_transferred'),
    latencyMs: real('latency_ms'),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index('telemetry_events_session_id_idx').on(table.sessionId),
    index('telemetry_events_mode_idx').on(table.mode),
    index('telemetry_events_recorded_at_idx').on(table.recordedAt),
  ],
);

export type ModuleRow = typeof modules.$inferSelect;
export type NewModuleRow = typeof modules.$inferInsert;
export type NoteRow = typeof notes.$inferSelect;
export type NewNoteRow = typeof notes.$inferInsert;
export type IdempotencyKeyRow = typeof idempotencyKeys.$inferSelect;
export type TelemetryEventRow = typeof telemetryEvents.$inferSelect;
