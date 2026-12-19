// Bundles a Node server entry, with the core and every npm dependency, into one ES module file, so
// the server runs with plain `node` and needs no node_modules at runtime. The server finds the
// static files in `../assets` next to the bundle's folder (override with ASSETS_DIR).
// Usage: node scripts/build-server.mjs [<entry> <outfile>]   (default: src/server.ts dist/server/server.mjs)
import { build } from 'esbuild';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const [entry = 'src/server.ts', outfile = 'dist/server/server.mjs'] = process.argv.slice(2);

await build({
  entryPoints: [join(root, entry)],
  outfile: join(root, outfile),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22.19',
  // Some bundled dependencies are CommonJS and call require() for Node built-ins.
  banner: { js: "import { createRequire as __hkCreateRequire } from 'node:module';\nconst require = __hkCreateRequire(import.meta.url);" },
  legalComments: 'none',
  logLevel: 'warning',
});
console.log(`housekey: server bundle written to ${relative(root, join(root, outfile)).replaceAll('\\', '/')}`);
