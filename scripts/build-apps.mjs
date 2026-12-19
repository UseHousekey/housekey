// Builds every app workspace (examples/apps/* and apps/*) that has a `build` script, such as a Vite
// app, before the Housekey build reads its output. `npm run build -w apps` can't be used: npm fails
// when a workspace folder has no packages yet.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = join(import.meta.dirname, '..');
const folders = ['examples/apps', 'apps'].flatMap((parent) => {
  const dir = join(root, parent);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(dir, entry.name));
});

for (const folder of folders) {
  const manifest = join(folder, 'package.json');
  if (!existsSync(manifest)) continue;
  const scripts = JSON.parse(readFileSync(manifest, 'utf8')).scripts ?? {};
  if (typeof scripts.build !== 'string') continue;
  const workspace = relative(root, folder).replaceAll('\\', '/');
  console.log(`build-apps: building ${workspace}`);
  // npm_execpath is set when this runs from an npm script; otherwise fall back to npm on PATH.
  const npm = /npm-cli\.[cm]?js$/.test(process.env.npm_execpath ?? '') ? process.env.npm_execpath : undefined;
  const result = npm
    ? spawnSync(process.execPath, [npm, 'run', 'build', '-w', workspace], { cwd: root, stdio: 'inherit' })
    : spawnSync('npm', ['run', 'build', '-w', workspace], { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
  if (result.status !== 0) {
    console.error(`build-apps: building ${workspace} failed`);
    process.exit(result.status ?? 1);
  }
}
