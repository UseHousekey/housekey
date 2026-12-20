import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** npm's own script, so npm runs without a shell: cmd.exe would read `^` and `&` in arguments as its own syntax. */
function npmScript(): string | undefined {
  // npm_execpath is set when this runs from an npm script or npx.
  const fromNpm = process.env.npm_execpath;
  if (fromNpm && /npm-cli\.[cm]?js$/.test(fromNpm)) return fromNpm;
  const besideNode = join(dirname(process.execPath), process.platform === 'win32' ? '' : '../lib', 'node_modules/npm/bin/npm-cli.js');
  return existsSync(besideNode) ? besideNode : undefined;
}

export interface NpmOptions {
  cwd: string;
  /** Show npm's output to the user instead of returning it. */
  inherit?: boolean;
}

export function runNpm(args: string[], { cwd, inherit = false }: NpmOptions): SpawnSyncReturns<string> {
  const script = npmScript();
  const options = { cwd, encoding: 'utf8', stdio: inherit ? 'inherit' : 'pipe' } as const;
  if (script) return spawnSync(process.execPath, [script, ...args], options);
  return spawnSync(['npm', ...args.map((a) => `"${a}"`)].join(' '), { ...options, shell: true });
}
