import { resolve } from 'node:path';
import { build as esbuild } from 'esbuild';
import { BuildError } from './errors.js';

export interface ServerBundleOptions {
  root: string;
  /** Default `src/server.ts`. */
  entry?: string;
  /** Default `dist/server/server.mjs`. The server looks for the static files in `../assets` next to this file's folder. */
  outfile?: string;
}

/**
 * Bundles a Node server entry, with the core and every npm dependency, into one ES module file, so
 * the server runs with plain `node` and needs no `node_modules`. Returns the path written.
 */
export async function bundleServer({ root, entry = 'src/server.ts', outfile = 'dist/server/server.mjs' }: ServerBundleOptions): Promise<string> {
  const written = resolve(root, outfile);
  const bundling = esbuild({
    absWorkingDir: root,
    entryPoints: [resolve(root, entry)],
    outfile: written,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22.19',
    // Some bundled dependencies are CommonJS and call require() for Node built-ins.
    banner: { js: "import { createRequire as __hkCreateRequire } from 'node:module';\nconst require = __hkCreateRequire(import.meta.url);" },
    legalComments: 'none',
    logLevel: 'warning',
  });
  await bundling.catch(() => {
    throw new BuildError(`bundling ${entry} failed (see above)`);
  });
  return written;
}
