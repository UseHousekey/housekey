import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkModules, findPlatformImports } from '../src/portability';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'housekey-portability-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
}

async function importsOf(source: string): Promise<string[]> {
  write({ 'module.ts': source });
  return (await findPlatformImports({ root, entries: ['module.ts'] })).platform.map((i) => i.specifier);
}

describe('findPlatformImports', () => {
  it('finds every way to import a platform', async () => {
    expect(await importsOf("import { env } from 'cloudflare:workers';\nexport const x = env;")).toEqual(['cloudflare:workers']);
    expect(await importsOf("import fs from 'node:fs';\nimport path from 'path';\nexport const x = [fs, path];")).toEqual(['node:fs', 'path']);
    expect(await importsOf("export const x = await import('crypto');")).toEqual(['crypto']);
    expect(await importsOf("export const x = require('os');")).toEqual(['os']);
    expect(await importsOf("export * from 'fs/promises';")).toEqual(['fs/promises']);
    expect(await importsOf("import 'node:sqlite';")).toEqual(['node:sqlite']);
    expect(await importsOf("import { drizzle } from 'drizzle-orm/d1';\nexport const x = drizzle;")).toEqual(['drizzle-orm/d1']);
    expect(await importsOf("import { openDatabase } from '@housekey/node';\nexport const x = openDatabase;")).toEqual(['@housekey/node']);
    expect(await importsOf("import { d1Drizzle } from '@housekey/core/drivers';\nexport const x = d1Drizzle;")).toEqual(['@housekey/core/drivers']);
  });

  it('accepts type-only imports, comments, the core and other packages', async () => {
    expect(await importsOf("import type { Server } from 'node:http';\nimport { type Socket } from 'node:net';\n// import 'node:fs'\nexport type X = Server | Socket;")).toEqual([]);
    expect(await importsOf("import { remoteModule } from '@housekey/core';\nimport { sql } from 'drizzle-orm';\nexport const x = [remoteModule, sql, \"import 'node:fs'\"];")).toEqual([]);
  });

  it('exempts only the entry files of an instance, and follows them into local files and npm packages', async () => {
    write({
      'src/worker.ts': "import { createWorker } from '@housekey/cloudflare';\nimport { env } from 'cloudflare:workers';\nimport { notes } from '../modules/notes/src/index';\nimport { lights } from 'housekey-lights';\nimport { apps } from './generated/registry';\nexport default createWorker({ apps, env, modules: [notes, lights] });",
      'modules/notes/src/index.ts': "import { read } from './read';\nexport const notes = read;",
      'modules/notes/src/read.ts': "import { readFile } from 'node:fs/promises';\nexport const read = readFile;",
      'modules/notes/test/notes.test.ts': "import 'node:assert';",
      'node_modules/housekey-lights/package.json': JSON.stringify({ name: 'housekey-lights', type: 'module', exports: './index.js' }),
      'node_modules/housekey-lights/index.js': "import net from 'net';\nexport const lights = net;",
    });
    expect((await findPlatformImports({ root, entries: ['src/worker.ts'], instanceEntries: true })).platform).toEqual([
      { file: 'modules/notes/src/read.ts', specifier: 'node:fs/promises' },
      { file: 'node_modules/housekey-lights/index.js', specifier: 'net' },
    ]);
  });

  it('accepts an npm package named like a Node built-in, and one that replaces it for browsers', async () => {
    write({
      'node_modules/events/package.json': JSON.stringify({ name: 'events', main: 'events.js' }),
      'node_modules/events/events.js': 'module.exports = {};',
      'node_modules/hash/package.json': JSON.stringify({ name: 'hash', main: 'node.js', browser: { crypto: false } }),
      'node_modules/hash/node.js': "module.exports = require('crypto');",
    });
    expect(await importsOf("import events from 'events';\nimport hash from 'hash';\nexport const x = [events, hash];")).toEqual([]);
  });

  it('still reports what it found when another import does not resolve, and names what it could not check', async () => {
    expect(await importsOf("import { a } from './missing';\nimport fs from 'node:fs';\nexport const x = [a, fs];")).toEqual(['node:fs']);
    const { problems } = await findPlatformImports({ root, entries: ['module.ts'] });
    expect(problems).toEqual([{ location: 'module.ts:1', text: expect.stringContaining('./missing'), unloadable: false }]);
  });

  it('warns about the core\'s internal entry points in modules, and allows its Drizzle', async () => {
    write({ 'module.ts': "import { schema } from '@housekey/core/internal';\nimport { eq } from '@housekey/core/drizzle';\nimport { sqliteTable } from '@housekey/core/drizzle/sqlite-core';\nexport const x = [schema, eq, sqliteTable];" });
    const result = await findPlatformImports({ root, entries: ['module.ts'] });
    expect(result.internal).toEqual([{ file: 'module.ts', specifier: '@housekey/core/internal' }]);
    expect((await checkModules(root, ['module.ts'], false)).warnings[0]).toContain('module.ts imports "@housekey/core/internal"');
  });

  it('fails a module repository on anything it could not check, but only warns for an instance before its first build', async () => {
    write({ 'broken.ts': 'export const = 1;', 'needs.ts': "import { x } from 'not-installed';\nexport const y = x;" });
    for (const file of ['broken.ts', 'needs.ts']) expect((await checkModules(root, [file], false)).errors[0]).toMatch(/^could not check the modules:\n  [\w.]+:1: /);
    write({ 'src/worker.ts': "import { apps } from './generated/registry';\nimport { modules } from './modules';\nexport default { apps, modules };", 'src/modules.ts': "import { notes } from './missing';\nexport const modules = [notes];" });
    expect(await checkModules(root, ['src/worker.ts'], true)).toEqual({ errors: [], warnings: [expect.stringContaining('src/modules.ts:1: Could not resolve "./missing"')] });
  });

  it('skips the generated registry of an instance, which is not module code and missing before the first build', async () => {
    write({ 'src/worker.ts': "import { apps } from './generated/registry';\nimport { modules } from './modules';\nexport default { apps, modules };", 'src/modules.ts': "import { readFileSync } from 'node:fs';\nexport const modules = [readFileSync];" });
    expect(await checkModules(root, ['src/worker.ts'], true)).toEqual({ errors: [expect.stringContaining('src/modules.ts imports "node:fs"')], warnings: [] });
  });

  it('fails also for an instance when a module imports a file no bundler can load', async () => {
    write({ 'src/worker.ts': "import { notes } from '../modules/notes';\nexport default notes;", 'modules/notes.ts': "import sql from './init.sql';\nexport const notes = sql;", 'modules/init.sql': 'CREATE TABLE notes_note (id TEXT);' });
    expect((await checkModules(root, ['src/worker.ts'], true)).errors[0]).toContain('No loader is configured for ".sql" files');
  });

  it('starts from a package folder through its package.json, and refuses a folder without one', async () => {
    write({ 'lights/package.json': JSON.stringify({ exports: { '.': { types: './index.d.ts', import: './src/index.js' } } }), 'lights/src/index.js': "import 'node:net';" });
    expect((await findPlatformImports({ root, entries: ['lights'] })).platform).toEqual([{ file: 'lights/src/index.js', specifier: 'node:net' }]);
    write({ 'empty/x.ts': '' });
    await expect(findPlatformImports({ root, entries: ['empty'] })).rejects.toThrow('empty is a folder without a package.json');
  });
});
