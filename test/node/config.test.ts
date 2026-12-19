import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WORKER_FIRST_PATHS } from '../../packages/core/src/worker-first';
import { parseJsonc } from './jsonc';

const root = join(import.meta.dirname, '../..');

interface WranglerConfig {
  main: string;
  assets: { directory: string; binding: string; run_worker_first: string[]; html_handling: string; not_found_handling: string };
  d1_databases: { binding: string; database_name: string; database_id?: string }[];
  vars: Record<string, string>;
  preview_urls: boolean;
  observability: { enabled: boolean };
}

const wrangler = parseJsonc(readFileSync(join(root, 'wrangler.jsonc'), 'utf8')) as WranglerConfig;
const testWrangler = parseJsonc(readFileSync(join(root, 'test/wrangler.jsonc'), 'utf8')) as WranglerConfig;

describe('wrangler.jsonc', () => {
  it('routes every core worker-first path to the Worker, in both configurations', () => {
    for (const config of [wrangler, testWrangler]) {
      for (const path of WORKER_FIRST_PATHS) expect(config.assets.run_worker_first).toContain(path);
    }
    expect(WORKER_FIRST_PATHS).toContain('/admin');
    expect(WORKER_FIRST_PATHS).toContain('/admin/*');
  });

  it('tests run with the deploy settings, but their own entry and asset folder', () => {
    const { main, assets, ...rest } = testWrangler;
    const { main: _main, assets: deployAssets, ...deployRest } = wrangler;
    expect(main).toBe('worker.ts');
    expect(assets.directory).toBe('../dist/test/assets');
    expect({ ...assets, directory: deployAssets.directory }).toEqual(deployAssets);
    expect({ ...rest, $schema: undefined }).toEqual({ ...deployRest, $schema: undefined });
  });

  it('uses the expected deploy settings', () => {
    expect(wrangler.main).toBe('src/worker.ts');
    expect(wrangler.assets).toMatchObject({ directory: 'dist/assets', binding: 'ASSETS', html_handling: 'none', not_found_handling: 'none' });
    expect(wrangler.d1_databases).toEqual([{ binding: 'DB', database_name: 'housekey' }]);
    expect(wrangler.vars).toEqual({ LOCALE: 'en' });
    expect(wrangler.preview_urls).toBe(false);
    expect(wrangler.observability.enabled).toBe(true);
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
