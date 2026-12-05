import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ARENA_TOTAL_CHUNKS,
  buildArenaChunk,
  buildArenaDefaultManifest,
  hasRealDemoAssets,
} from '../routes/arenaMedia.js';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = resolve(THIS_DIR, '../../../client/dist/demo');
const TIERS = ['hd', 'sd', 'low'] as const;

function main(): void {
  if (!hasRealDemoAssets()) {
    console.warn('[exportDemoStatic] Demo WebM assets not found; skipping static demo export.');
    return;
  }

  mkdirSync(OUT_DIR, { recursive: true });
  const manifest = buildArenaDefaultManifest();
  writeFileSync(resolve(OUT_DIR, 'manifest.json'), JSON.stringify(manifest), 'utf8');

  let totalBytes = 0;
  for (const tier of TIERS) {
    const tierDir = resolve(OUT_DIR, 'chunks', tier);
    mkdirSync(tierDir, { recursive: true });
    for (let seq = 0; seq < ARENA_TOTAL_CHUNKS; seq++) {
      const built = buildArenaChunk(seq, tier);
      writeFileSync(resolve(tierDir, `${seq}.wpm2`), built.data);
      totalBytes += built.data.byteLength;
    }
  }

  console.log(
    `[exportDemoStatic] Exported ${ARENA_TOTAL_CHUNKS * TIERS.length} static WPM2 chunks (${(
      totalBytes /
      (1024 * 1024)
    ).toFixed(2)} MB) to ${OUT_DIR}`,
  );
}

main();
