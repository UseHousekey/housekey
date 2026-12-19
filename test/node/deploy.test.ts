import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs script without type declarations
import { FAIL_BYTES, judgeBundle, measureBundle, WARN_BYTES } from '../../scripts/check-bundle-size.mjs';

const root = join(import.meta.dirname, '../..');

interface RootPackage {
  scripts: Record<string, string>;
  engines: { node: string };
  dependencies?: Record<string, string>;
  cloudflare?: { bindings?: Record<string, { description?: string }> };
}

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as RootPackage;

describe('bundle size check', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('passes up to 10 MiB, warns above it and fails above 64 MiB uncompressed', () => {
    expect(WARN_BYTES).toBe(10 * 1024 * 1024);
    expect(FAIL_BYTES).toBe(64 * 1024 * 1024);
    expect(judgeBundle(WARN_BYTES, 1).level).toBe('ok');
    expect(judgeBundle(WARN_BYTES + 1, 1).level).toBe('warn');
    expect(judgeBundle(FAIL_BYTES, 1).level).toBe('warn');
    expect(judgeBundle(FAIL_BYTES + 1, 1)).toMatchObject({ level: 'fail', message: expect.stringContaining('64 MiB') });
    expect(judgeBundle(2048, 1024).message).toBe('Worker bundle is 2.0 KiB (1.0 KiB gzip)');
  });

  it('measures every bundled module, uncompressed and gzipped, without source maps', () => {
    dir = mkdtempSync(join(tmpdir(), 'housekey-size-'));
    mkdirSync(join(dir, 'chunks'));
    writeFileSync(join(dir, 'worker.js'), 'a'.repeat(100_000));
    writeFileSync(join(dir, 'chunks/lib.wasm'), Buffer.from([0, 97, 115, 109]));
    writeFileSync(join(dir, 'worker.js.map'), 'x'.repeat(100_000));
    writeFileSync(join(dir, 'README.md'), 'notes');
    const result = measureBundle(dir) as { files: { name: string }[]; totalBytes: number; totalGzipBytes: number };
    expect(result.files.map((f) => f.name).sort()).toEqual(['chunks/lib.wasm', 'worker.js']);
    expect(result.totalBytes).toBe(100_004);
    expect(result.totalGzipBytes).toBeLessThan(1000);
  });
});

describe('deploy scripts', () => {
  it('always builds before deploying, and the build ends with the size check', () => {
    expect(pkg.scripts.deploy).toBe('npm run build && wrangler deploy');
    expect(pkg.scripts.build).toMatch(/node scripts\/check-bundle-size\.mjs$/);
    expect(pkg.scripts.dev).toMatch(/^npm run build && wrangler dev/);
  });

  it('describes SETUP_CODE for the Deploy to Cloudflare form', () => {
    expect(pkg.cloudflare?.bindings?.SETUP_CODE?.description).toMatch(/random code of 16 or more characters/);
    expect(pkg.cloudflare?.bindings?.SETUP_CODE?.description).toMatch(/shorter than 12 characters/);
    expect(readFileSync(join(root, '.dev.vars.example'), 'utf8')).toMatch(/random code of 16 or more characters/);
  });

  it('takes the instance entry dependencies from this repository, never from the npm registry', () => {
    expect(pkg.dependencies).toMatchObject({
      '@housekey/core': 'file:packages/core',
      '@housekey/cloudflare': 'file:packages/cloudflare',
    });
    for (const spec of Object.values(pkg.dependencies ?? {})) expect(spec).toMatch(/^file:/);
  });

  it('requires a Node version that wrangler supports', () => {
    expect(pkg.engines.node).toBe('>=22.19.0');
  });
});
