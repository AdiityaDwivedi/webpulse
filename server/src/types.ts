import type { NetworkMode } from '@webpulse/shared';
import type { WebPulseDb, WebPulseTransaction } from './db/index.js';

export interface AppVariables {
  db: WebPulseDb;
  dbTx?: WebPulseTransaction;
  networkMode: NetworkMode;
  maxPageLimit: number;
  baselineFullBytes?: number;
  idempotencyKey?: string;
  rawBodyText?: string;
}

export type AppEnv = {
  Variables: AppVariables;
};
