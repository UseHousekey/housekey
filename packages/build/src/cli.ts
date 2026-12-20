import { resolve } from 'node:path';
import { buildInstance } from './build';
import { BuildError } from './errors';

const args = process.argv.slice(2);
const registryOnly = args.includes('--registry-only');
const rootIndex = args.indexOf('--root');
const root = resolve(rootIndex >= 0 ? args[rootIndex + 1]! : process.cwd());
const option = (name: string) => {
  const index = args.indexOf(name);
  return index >= 0 ? resolve(args[index + 1]!) : undefined;
};
const configFile = option('--config');
const outDir = option('--out');
const registryFile = option('--registry');

try {
  let warnings = 0;
  const result = await buildInstance({
    root,
    registryOnly,
    configFile,
    outDir,
    registryFile,
    info: (message) => console.log(`housekey build: ${message}`),
    warn: (message) => {
      warnings++;
      console.warn(`housekey build: warning: ${message}`);
    },
  });
  const ids = result.apps.map((a) => a.id).join(', ') || 'none';
  if (registryOnly) console.log(`housekey build: registry written (apps: ${ids})`);
  else console.log(`housekey build: ${result.assetFileCount} asset files, ${result.precache.length} precached, apps: ${ids}${warnings ? `, ${warnings} warning(s)` : ''}`);
} catch (err) {
  if (err instanceof BuildError) {
    console.error(`housekey build: error: ${err.message}`);
    process.exit(1);
  }
  throw err;
}
