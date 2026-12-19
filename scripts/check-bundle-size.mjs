// Bundles the Worker the way `wrangler deploy` would (without uploading) and checks its size.
// Usage: node scripts/check-bundle-size.mjs [--config <wrangler.jsonc>]
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const MiB = 1024 * 1024;
/** Cloudflare's Worker size limit (uncompressed, on every plan; there is no compressed limit). */
export const FAIL_BYTES = 64 * MiB;
/** Large Workers start slower, and Cloudflare allows a Worker 1 s to start. */
export const WARN_BYTES = 10 * MiB;

/** Uncompressed and gzip size of every file wrangler would upload as Worker code (source maps and its README excluded). */
export function measureBundle(dir) {
  const files = [];
  const walk = (folder) => {
    for (const name of readdirSync(folder)) {
      const path = join(folder, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (!name.endsWith('.map') && name !== 'README.md') {
        const content = readFileSync(path);
        files.push({ name: relative(dir, path).replaceAll('\\', '/'), bytes: content.length, gzipBytes: gzipSync(content).length });
      }
    }
  };
  walk(dir);
  return {
    files,
    totalBytes: files.reduce((sum, f) => sum + f.bytes, 0),
    totalGzipBytes: files.reduce((sum, f) => sum + f.gzipBytes, 0),
  };
}

const kib = (bytes) => `${(bytes / 1024).toFixed(1)} KiB`;

export function judgeBundle(totalBytes, totalGzipBytes) {
  const size = `${kib(totalBytes)} (${kib(totalGzipBytes)} gzip)`;
  if (totalBytes > FAIL_BYTES) return { level: 'fail', message: `Worker bundle is ${size}, above Cloudflare's 64 MiB limit` };
  if (totalBytes > WARN_BYTES) return { level: 'warn', message: `Worker bundle is ${size}, above 10 MiB; large Workers start slower` };
  return { level: 'ok', message: `Worker bundle is ${size}` };
}

function main(args) {
  const configIndex = args.indexOf('--config');
  const config = configIndex >= 0 ? args[configIndex + 1] : undefined;
  const wranglerPackage = createRequire(import.meta.url).resolve('wrangler/package.json');
  const wrangler = join(dirname(wranglerPackage), JSON.parse(readFileSync(wranglerPackage, 'utf8')).bin.wrangler);
  const outDir = mkdtempSync(join(tmpdir(), 'housekey-bundle-'));
  try {
    const run = spawnSync(
      process.execPath,
      [wrangler, 'deploy', '--dry-run', '--outdir', outDir, ...(config ? ['--config', config] : [])],
      { encoding: 'utf8', env: { ...process.env, WRANGLER_HIDE_BANNER: 'true', WRANGLER_SEND_METRICS: 'false' } },
    );
    if (run.status !== 0) {
      process.stderr.write(run.stdout + run.stderr);
      console.error('bundle size check: wrangler deploy --dry-run failed');
      return 1;
    }
    const { totalBytes, totalGzipBytes } = measureBundle(outDir);
    const verdict = judgeBundle(totalBytes, totalGzipBytes);
    if (verdict.level === 'fail') {
      console.error(`error: ${verdict.message}`);
      return 1;
    }
    console.log(verdict.level === 'warn' ? `warning: ${verdict.message}` : verdict.message);
    return 0;
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
