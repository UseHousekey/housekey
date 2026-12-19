import { readdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const coreSrc = join(import.meta.dirname, '../../packages/core/src');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx|js|mjs)$/.test(entry.name) ? [path] : [];
  });
}

const SPECIFIER = /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|import\s+['"]([^'"]+)['"]|require\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

const nodeBuiltins = new Set(builtinModules.flatMap((m) => [m, m.split('/')[0]!]));

export function forbiddenImports(source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(SPECIFIER)) {
    const spec = match[1] ?? match[2] ?? match[3] ?? match[4]!;
    if (spec.startsWith('cloudflare:') || spec.startsWith('node:') || nodeBuiltins.has(spec) || nodeBuiltins.has(spec.split('/')[0]!)) {
      found.push(spec);
    }
    if (spec.startsWith('@cloudflare/') || spec === 'drizzle-orm/d1' || spec === 'wrangler') found.push(spec);
  }
  return found;
}

describe('core portability', () => {
  it('has no cloudflare:, Node built-in or Cloudflare-specific imports in packages/core/src', () => {
    const files = sourceFiles(coreSrc);
    expect(files.length).toBeGreaterThan(10);
    const offenders = files.flatMap((file) => forbiddenImports(readFileSync(file, 'utf8')).map((spec) => `${relative(coreSrc, file)}: ${spec}`));
    expect(offenders).toEqual([]);
  });

  it('detects forbidden imports', () => {
    expect(forbiddenImports("import { env } from 'cloudflare:workers';")).toEqual(['cloudflare:workers']);
    expect(forbiddenImports("import fs from 'node:fs';\nimport path from 'path';")).toEqual(['node:fs', 'path']);
    expect(forbiddenImports("const x = await import('crypto');")).toEqual(['crypto']);
    expect(forbiddenImports("export * from 'fs/promises';")).toEqual(['fs/promises']);
    expect(forbiddenImports("import { drizzle } from 'drizzle-orm/d1';")).toEqual(['drizzle-orm/d1']);
    expect(forbiddenImports("import { Hono } from 'hono';\nimport { sql } from 'drizzle-orm';")).toEqual([]);
  });
});
