import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { BuildError } from './errors.js';
import { listFiles } from './files.js';
import { wranglerScript } from './wrangler.js';

const MiB = 1024 * 1024;
/** Cloudflare's Worker size limit (uncompressed, on every plan; there is no compressed limit). */
export const FAIL_BYTES = 64 * MiB;
/** Large Workers start slower, and Cloudflare allows a Worker 1 s to start. */
export const WARN_BYTES = 10 * MiB;

export interface BundleSize {
  files: { name: string; bytes: number; gzipBytes: number }[];
  totalBytes: number;
  totalGzipBytes: number;
}

/** Uncompressed and gzip size of every file wrangler would upload as Worker code (source maps and its README excluded). */
export function measureBundle(dir: string): BundleSize {
  const files = listFiles(dir)
    .filter(({ rel }) => !rel.endsWith('.map') && rel.split('/').at(-1) !== 'README.md')
    .map(({ rel, abs, size }) => ({ name: rel, bytes: size, gzipBytes: gzipSync(readFileSync(abs)).length }));
  return {
    files,
    totalBytes: files.reduce((sum, f) => sum + f.bytes, 0),
    totalGzipBytes: files.reduce((sum, f) => sum + f.gzipBytes, 0),
  };
}

const kib = (bytes: number) => `${(bytes / 1024).toFixed(1)} KiB`;

export function judgeBundle(totalBytes: number, totalGzipBytes: number): { level: 'ok' | 'warn' | 'fail'; message: string } {
  const size = `${kib(totalBytes)} (${kib(totalGzipBytes)} gzip)`;
  if (totalBytes > FAIL_BYTES) return { level: 'fail', message: `Worker bundle is ${size}, above Cloudflare's 64 MiB limit` };
  if (totalBytes > WARN_BYTES) return { level: 'warn', message: `Worker bundle is ${size}, above 10 MiB; large Workers start slower` };
  return { level: 'ok', message: `Worker bundle is ${size}` };
}

/** Bundles the Worker the way `wrangler deploy` would, without uploading, and judges its size. Throws when it is over the limit. */
export function checkBundleSize(root: string, config?: string): { level: 'ok' | 'warn'; message: string } {
  const wrangler = wranglerScript(root);
  const outDir = mkdtempSync(join(tmpdir(), 'housekey-bundle-'));
  try {
    const run = spawnSync(process.execPath, [wrangler, 'deploy', '--dry-run', '--outdir', outDir, ...(config ? ['--config', config] : [])], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, WRANGLER_HIDE_BANNER: 'true', WRANGLER_SEND_METRICS: 'false' },
    });
    if (run.status !== 0) throw new BuildError(`bundle size check: wrangler deploy --dry-run failed:\n${run.stdout}${run.stderr}`);
    const { totalBytes, totalGzipBytes } = measureBundle(outDir);
    const { level, message } = judgeBundle(totalBytes, totalGzipBytes);
    if (level === 'fail') throw new BuildError(message);
    return { level, message };
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}
