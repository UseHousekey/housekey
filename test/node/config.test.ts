import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WORKER_FIRST_PATHS } from '../../packages/core/src/worker-first';
import { parseJsonc } from '../../packages/build/src/jsonc';

const root = join(import.meta.dirname, '../..');

interface WranglerConfig {
  main: string;
  assets: { directory: string; binding: string; run_worker_first: string[]; html_handling: string; not_found_handling: string };
  d1_databases: { binding: string; database_name: string; database_id?: string }[];
  vars: Record<string, string>;
  preview_urls: boolean;
  workers_dev?: boolean;
  observability: { enabled: boolean; logs?: { enabled?: boolean; invocation_logs?: boolean } };
  durable_objects: { bindings: { name: string; class_name: string }[] };
  migrations: { tag: string; new_sqlite_classes?: string[] }[];
  triggers: { crons: string[] };
}

const wrangler = parseJsonc(readFileSync(join(root, 'wrangler.jsonc'), 'utf8')) as WranglerConfig;
const testWrangler = parseJsonc(readFileSync(join(root, 'test/wrangler.jsonc'), 'utf8')) as WranglerConfig;
const oneAppWrangler = parseJsonc(readFileSync(join(root, 'test/wrangler.one-app.jsonc'), 'utf8')) as WranglerConfig;

// Owners' copies legitimately differ here: the Deploy button writes the database id (and the name
// chosen in its form) back into wrangler.jsonc, and owners with their own domain turn off workers.dev.
function withoutOwnerChoices(config: WranglerConfig): Omit<WranglerConfig, 'workers_dev'> {
  const { workers_dev: _workersDev, ...rest } = config;
  return { ...rest, d1_databases: config.d1_databases.map(({ binding }) => ({ binding, database_name: '' })) };
}

describe('wrangler.jsonc', () => {
  it('routes every core worker-first path to the Worker, in every configuration', () => {
    for (const config of [wrangler, testWrangler, oneAppWrangler]) {
      for (const path of WORKER_FIRST_PATHS) expect(config.assets.run_worker_first).toContain(path);
    }
    expect(WORKER_FIRST_PATHS).toContain('/admin');
    expect(WORKER_FIRST_PATHS).toContain('/admin/*');
  });

  it('tests run with the deploy settings, but their own entry and asset folder', () => {
    const { main, assets, ...rest } = withoutOwnerChoices(testWrangler);
    const { main: _main, assets: deployAssets, ...deployRest } = withoutOwnerChoices(wrangler);
    expect(main).toBe('worker.ts');
    expect(assets.directory).toBe('../dist/test/assets');
    expect({ ...assets, directory: deployAssets.directory }).toEqual(deployAssets);
    expect({ ...rest, $schema: undefined }).toEqual({ ...deployRest, $schema: undefined });
  });

  it('keeps the single-app test configuration equal to the test configuration except its entry', () => {
    expect(oneAppWrangler.main).toBe('worker-one-app.ts');
    expect({ ...oneAppWrangler, main: testWrangler.main }).toEqual(testWrangler);
  });

  it('uses the expected deploy settings', () => {
    expect(wrangler.main).toBe('src/worker.ts');
    expect(wrangler.assets).toMatchObject({ directory: 'dist/assets', binding: 'ASSETS', html_handling: 'none', not_found_handling: 'none' });
    expect(wrangler.d1_databases).toHaveLength(1);
    expect(wrangler.d1_databases[0]).toMatchObject({ binding: 'DB', database_name: expect.any(String) });
    expect(['string', 'undefined']).toContain(typeof wrangler.d1_databases[0]!.database_id);
    expect(['boolean', 'undefined']).toContain(typeof wrangler.workers_dev);
    expect(wrangler.vars).toEqual({ LOCALE: 'en' });
    expect(wrangler.preview_urls).toBe(false);
    expect(wrangler.observability).toEqual({ enabled: true, logs: { enabled: true, invocation_logs: false } });
    expect(wrangler.durable_objects).toEqual({ bindings: [{ name: 'HK_LIVE', class_name: 'HousekeyLive' }] });
    expect(wrangler.migrations).toEqual([{ tag: 'v1', new_sqlite_classes: ['HousekeyLive'] }]);
    expect(wrangler.triggers).toEqual({ crons: ['* * * * *'] });
  });
});

describe('repository', () => {
  it('uses the Workers Vitest plugin', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { devDependencies: Record<string, string> };
    expect(pkg.devDependencies['@cloudflare/vitest-plugin']).toBeDefined();
    expect(pkg.devDependencies['@cloudflare/vitest-pool-workers']).toBeUndefined();
  });

  it('normalises line endings to LF', () => {
    expect(readFileSync(join(root, '.gitattributes'), 'utf8')).toContain('* text=auto eol=lf');
  });

  it('declares SETUP_CODE in .dev.vars.example', () => {
    expect(readFileSync(join(root, '.dev.vars.example'), 'utf8')).toMatch(/^SETUP_CODE=/m);
  });
});
