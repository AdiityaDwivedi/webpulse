import { config } from 'dotenv';
import { Pool } from '@neondatabase/serverless';
import { drizzle, type NeonDatabase } from 'drizzle-orm/neon-serverless';
import * as schema from './schema.js';

config({ path: '../.env' });
config();

export type WebPulseDb = NeonDatabase<typeof schema>;
export type WebPulseTransaction = Parameters<
  Parameters<WebPulseDb['transaction']>[0]
>[0];
export type WebPulseDbExecutor = WebPulseDb | WebPulseTransaction;

let cachedPool: Pool | null = null;
let cachedDb: WebPulseDb | null = null;

/**
 * Creates a Drizzle instance backed by `@neondatabase/serverless` `Pool`
 * so interactive Postgres ACID transactions (`db.transaction`) are supported.
 */
export function createDb(connectionString?: string): {
  db: WebPulseDb;
  pool: Pool;
} {
  const url = connectionString ?? process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      'DATABASE_URL environment variable is required to connect to Neon Postgres.',
    );
  }
  const pool = new Pool({ connectionString: url });
  const db = drizzle(pool, { schema });
  return { db, pool };
}

/**
 * Returns the shared WebPulse Drizzle database singleton.
 */
export function getDb(): WebPulseDb {
  if (!cachedDb) {
    const created = createDb();
    cachedPool = created.pool;
    cachedDb = created.db;
  }
  return cachedDb;
}

/**
 * Gracefully drains and closes the underlying Neon connection pool.
 */
export async function closeDb(): Promise<void> {
  if (cachedPool) {
    const poolToClose = cachedPool;
    cachedPool = null;
    cachedDb = null;
    await poolToClose.end();
  }
}

export { schema };
export * from './schema.js';
