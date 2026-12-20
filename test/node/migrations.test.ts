import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { lintCoreMigrationSql } from '../../packages/core/src/migration-lint';
// @ts-expect-error plain .mjs script without type declarations
import { generatedModulePath, readCoreMigrations, renderModule } from '../../scripts/bundle-migrations.mjs';

type Migration = { id: string; sql: string };

describe('core migrations', () => {
  const migrations = readCoreMigrations() as Migration[];

  it('are bundled: the generated module matches the committed SQL', () => {
    expect(readFileSync(generatedModulePath as string, 'utf8')).toBe(renderModule(migrations));
  });

  it('pass the migration lint', () => {
    for (const m of migrations) expect(lintCoreMigrationSql(m.sql), m.id).toEqual([]);
  });

  it('insert the instance secret and the setup row in the initial migration', () => {
    const init = migrations[0]!;
    expect(init.id).toBe('hk/0000_init');
    expect(init.sql).toContain("('hmac_secret', lower(hex(randomblob(32))))");
    expect(init.sql).toMatch(/INSERT INTO `hk_setup`/);
    expect(init.sql).not.toMatch(/hk_migrations/);
  });
});
