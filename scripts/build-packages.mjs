// Builds every publishable package: tsc writes the dist folders, Vite the admin section, and esbuild
// the browser scripts and the service worker that @housekey/build ships ready to copy.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { build } from 'esbuild';

const packages = join(import.meta.dirname, '../packages');
const require = createRequire(import.meta.url);

function run(packageName, bin, args, cwd) {
  const manifest = require.resolve(`${packageName}/package.json`);
  const { bin: bins } = JSON.parse(readFileSync(manifest, 'utf8'));
  const result = spawnSync(process.execPath, [join(dirname(manifest), bins[bin]), ...args], { cwd, stdio: 'inherit' });
  if (result.status !== 0) {
    console.error(`build-packages: ${bin} ${args.join(' ')} failed in ${cwd}`);
    process.exit(result.status ?? 1);
  }
}

// In dependency order. The old output goes first, so a renamed source file leaves nothing behind in a package.
for (const name of ['core', 'cloudflare', 'node', 'client', 'build', 'testing', 'create']) {
  const folder = join(packages, name);
  rmSync(join(folder, 'dist'), { recursive: true, force: true });
  run('typescript', 'tsc', ['-p', 'tsconfig.build.json'], folder);
}
run('vite', 'vite', ['build', '--logLevel', 'warn'], join(packages, 'admin-ui'));

const browser = { bundle: true, minify: true, target: 'es2022', platform: 'browser', legalComments: 'none', logLevel: 'warning', metafile: true };
const script = (entry, name, format, options = {}) =>
  build({ ...browser, ...options, entryPoints: [join(packages, entry)], outfile: join(packages, 'build/dist/browser', name), format });
const bundles = await Promise.all([
  script('client/src/index.ts', 'client.js', 'esm'),
  script('client/src/boot.ts', 'boot.js', 'iife'),
  script('client/src/clear-page.ts', 'clear.js', 'iife'),
  script('build/runtime/offline.ts', 'offline.js', 'iife'),
  script('admin-ui/src/setup.ts', 'setup.js', 'iife'),
  script('admin-ui/src/signin.ts', 'signin.js', 'iife'),
  script('build/runtime/sw.ts', 'sw.js', 'iife', { define: { 'process.env.NODE_ENV': '"production"' } }),
]);

/**
 * The licences of the libraries bundled into a package's browser files, which ask to travel with every copy.
 * `files` adds works kept in this repository with their licence beside them, such as fonts.
 */
function writeLicenses(name, libraries, files = {}) {
  const texts = libraries.map((library) => {
    const folder = require.resolve
      .paths(library)
      .map((path) => join(path, library))
      .find((path) => existsSync(path));
    const license = folder && readdirSync(folder).find((file) => /^licen[cs]e/i.test(file));
    if (!license) throw new Error(`no licence file found for ${library}`);
    return `${library}\n\n${readFileSync(join(folder, license), 'utf8').replace(/\r\n/g, '\n').trim()}\n`;
  });
  for (const [work, license] of Object.entries(files)) texts.push(`${work}\n\n${readFileSync(join(packages, name, license), 'utf8').replace(/\r\n/g, '\n').trim()}\n`);
  writeFileSync(join(packages, name, 'THIRD-PARTY-LICENSES.txt'), `The browser files in this package contain ${Object.keys(files).length ? 'code and fonts from these projects' : 'code from these libraries'}.\n\n${texts.join(`\n${'-'.repeat(80)}\n\n`)}`);
}
writeLicenses('admin-ui', ['preact', '@simplewebauthn/browser'], { 'Plus Jakarta Sans (the font files in dist/assets)': 'src/fonts/LICENSE' });
const bundled = bundles.flatMap(({ metafile }) => Object.keys(metafile.inputs)).flatMap((file) => /.*node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(file)?.[1] ?? []);
writeLicenses('build', [...new Set(bundled)].sort());
console.log('build-packages: packages built');
