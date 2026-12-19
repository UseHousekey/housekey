import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '../..');
const MESSAGE = 'src/worker.ts and src/server.ts must load the same modules';

function entry(file: string): { imports: string[]; modules: string } {
  const text = readFileSync(join(root, file), 'utf8');
  const imports = text
    .split(/\r?\n/)
    .filter((line) => line.startsWith('import ') && !/'@housekey\/(cloudflare|node)'/.test(line))
    .sort();
  const modules = /modules:\s*\[([^\]]*)\]/.exec(text)?.[1]?.replace(/\s+/g, ' ').trim();
  if (modules === undefined) throw new Error(`${file} has no modules: [...] list`);
  return { imports, modules };
}

describe('instance entries', () => {
  it('load the same modules on Cloudflare and on Node', () => {
    const worker = entry('src/worker.ts');
    const server = entry('src/server.ts');
    expect(server.imports, MESSAGE).toEqual(worker.imports);
    expect(server.modules, MESSAGE).toBe(worker.modules);
  });
});
