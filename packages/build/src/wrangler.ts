import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { BuildError } from './errors.js';

/** The instance's own wrangler, as a script to run with Node. */
export function wranglerScript(root: string): string {
  let manifest: string;
  try {
    manifest = createRequire(join(root, 'package.json')).resolve('wrangler/package.json');
  } catch {
    throw new BuildError(`wrangler is not installed in ${root}; run npm install --save-dev wrangler`);
  }
  const { bin } = JSON.parse(readFileSync(manifest, 'utf8')) as { bin: { wrangler: string } };
  return join(dirname(manifest), bin.wrangler);
}
