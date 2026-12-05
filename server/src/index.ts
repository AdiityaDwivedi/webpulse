import { config } from 'dotenv';
import { pathToFileURL } from 'node:url';
import { serve } from '@hono/node-server';
import { app, createApp } from './app.js';

config({ path: '../.env' });
config();

export { app, createApp };

const isMainEntry =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

const port = Number(process.env.PORT ?? 3001);

if (process.env.NODE_ENV !== 'test' && isMainEntry) {
  serve({ fetch: app.fetch, port }, (info) => {
    console.log(`WebPulse server listening on http://localhost:${info.port}`);
  });
}
