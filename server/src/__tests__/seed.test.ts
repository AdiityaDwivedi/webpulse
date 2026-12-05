import { describe, expect, it } from 'vitest';
import { ModuleFull, ModuleLite, Note, toModuleLite } from '@webpulse/shared';
import { buildSeedModules, buildSeedNotes, seedRowToModuleFull } from '../db/seed';

describe('module seed generator', () => {
  it('generates 500 unique valid modules with >80% Lite DTO savings', () => {
    const rows = buildSeedModules(500);
    expect(rows).toHaveLength(500);

    const ids = new Set<string>();
    const slugs = new Set<string>();

    let totalFullBytes = 0;
    let totalLiteBytes = 0;

    for (const row of rows) {
      const full = ModuleFull.parse(seedRowToModuleFull(row));
      const lite = ModuleLite.parse(toModuleLite(full));

      ids.add(full.id);
      slugs.add(full.slug);

      totalFullBytes += Buffer.byteLength(JSON.stringify(full), 'utf8');
      totalLiteBytes += Buffer.byteLength(JSON.stringify(lite), 'utf8');
    }

    expect(ids.size).toBe(500);
    expect(slugs.size).toBe(500);

    const savingsRatio = (totalFullBytes - totalLiteBytes) / totalFullBytes;
    expect(savingsRatio).toBeGreaterThan(0.8);
  });

  it('generates 3 valid starter field notes linked to seeded modules', () => {
    const notes = buildSeedNotes();
    expect(notes).toHaveLength(3);
    for (const row of notes) {
      const parsed = Note.parse({
        ...row,
        clientUpdatedAt: row.clientUpdatedAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      });
      expect(parsed.title.length).toBeGreaterThan(0);
      expect(parsed.moduleId).not.toBeNull();
    }
  });
});
