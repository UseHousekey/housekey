import { join } from 'node:path';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '../..');

describe('the Worker bundle', () => {
  // Wrangler bundles a Worker into one file and runs its top level in every new isolate. The WebAuthn
  // library and its certificate parsers are about half of it and build ASN.1 schemas as they load; a
  // dynamic import keeps them out of that top level until a passkey ceremony needs them.
  it('loads the WebAuthn library only through a dynamic import', async () => {
    const { metafile } = await build({
      absWorkingDir: root,
      entryPoints: ['src/worker.ts'],
      bundle: true,
      write: false,
      metafile: true,
      format: 'esm',
      platform: 'neutral',
      conditions: ['workerd', 'worker', 'browser'],
      mainFields: ['module', 'main'],
      external: ['cloudflare:*'],
      logLevel: 'silent',
    });
    const edges = Object.entries(metafile.inputs).flatMap(([from, input]) =>
      input.imports.filter((i) => i.path.includes('@simplewebauthn/server') && !from.includes('@simplewebauthn/')).map((i) => ({ from, kind: i.kind })),
    );
    expect(edges.length).toBeGreaterThan(0);
    expect(edges.filter((edge) => edge.kind !== 'dynamic-import')).toEqual([]);
  });
});
