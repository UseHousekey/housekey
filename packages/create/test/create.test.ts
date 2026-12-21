import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseArgs } from '../src/args';
import { main, VERSION, type Io } from '../src/cli';
import { archiveUrl, checkUrl, download, NotFound } from '../src/download';
import { CreateError } from '../src/errors';
import { checkTarget, packageNameFor, readTemplateFolder, setPackageName, writeEntries } from '../src/folder';
import { readTar, readTarGz, safePath, stripTopFolder, type Limits } from '../src/tar';

interface TarItem {
  name: string;
  type?: string;
  data?: string | Buffer;
  linkname?: string;
  prefix?: string;
}

function header(item: TarItem, size: number): Buffer {
  const block = Buffer.alloc(512);
  block.write(item.name, 0, 100, 'utf8');
  block.write('0000644\0', 100);
  block.write('0000000\0', 108);
  block.write('0000000\0', 116);
  block.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
  block.write('00000000000\0', 136);
  block.write(item.type ?? '0', 156);
  if (item.linkname) block.write(item.linkname, 157, 100);
  block.write('ustar\0', 257);
  block.write('00', 263);
  if (item.prefix) block.write(item.prefix, 345, 155);
  block.fill(32, 148, 156);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return block;
}

/** A tar archive as git archive and GitHub write it: ustar headers, optional pax records. */
function tar(items: TarItem[]): Buffer {
  const parts: Buffer[] = [];
  for (const item of items) {
    const data = Buffer.from(item.data ?? '');
    parts.push(header(item, data.length), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

function pax(records: Record<string, string>): string {
  return Object.entries(records)
    .map(([key, value]) => {
      const body = ` ${key}=${value}\n`;
      let length = body.length + 1;
      while (`${length}${body}`.length !== length) length = `${length}${body}`.length;
      return `${length}${body}`;
    })
    .join('');
}

const STARTER: TarItem[] = [
  { name: 'pax_global_header', type: 'g', data: pax({ comment: '610ce54' }) },
  { name: 'housekey-starter-0.1.0/', type: '5' },
  { name: 'housekey-starter-0.1.0/package.json', data: '{\n  "name": "housekey",\n  "private": true\n}\n' },
  { name: 'housekey-starter-0.1.0/src/', type: '5' },
  { name: 'housekey-starter-0.1.0/src/worker.ts', data: 'export {};\n' },
  { name: 'housekey-starter-0.1.0/wrangler.jsonc', data: '{}\n' },
];

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'housekey create-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('parseArgs', () => {
  it('reads the folder and every option', () => {
    expect(parseArgs(['my-site'])).toEqual({ folder: 'my-site', yes: false, help: false, version: false });
    expect(parseArgs(['--yes', 'site', '--no-install', '--git', '--template', '../starter'])).toEqual({ folder: 'site', yes: true, install: false, git: true, template: '../starter', help: false, version: false });
    expect(parseArgs(['-y', '--template=x.tar.gz', '--install', '--no-git'])).toMatchObject({ yes: true, template: 'x.tar.gz', install: true, git: false });
    expect(parseArgs(['-h'])).toMatchObject({ help: true });
    expect(parseArgs(['--version'])).toMatchObject({ version: true });
    expect(parseArgs([])).toEqual({ yes: false, help: false, version: false });
  });

  it('takes everything after -- as the folder, also a name that starts with a dash', () => {
    expect(parseArgs(['--yes', '--', '-site'])).toMatchObject({ folder: '-site', yes: true });
  });

  it('refuses unknown options, a missing template, values on switches and two folders', () => {
    expect(() => parseArgs(['--force'])).toThrow('Unknown option --force');
    expect(() => parseArgs(['--template'])).toThrow('--template needs');
    expect(() => parseArgs(['--template', '--yes'])).toThrow('--template needs');
    expect(() => parseArgs(['--yes=no'])).toThrow('--yes takes no value');
    expect(() => parseArgs(['a', 'b'])).toThrow('Give one folder, not 2 (a, b)');
  });
});

describe('safePath', () => {
  it('splits ordinary paths and drops empty and . parts', () => {
    expect(safePath('a/./b//c.txt')).toEqual(['a', 'b', 'c.txt']);
    expect(safePath('apps/notes/public/icon-512.png')).toEqual(['apps', 'notes', 'public', 'icon-512.png']);
  });

  it.each([
    ['../outside', 'leads out'],
    ['a/../../outside', 'leads out'],
    ['/etc/passwd', 'absolute'],
    ['C:/Windows/x', 'colon'],
    ['file.txt:stream', 'colon'],
    ['a\\..\\b', 'backslash'],
    ['a\0b', 'NUL'],
    ['CON', 'reserves'],
    ['src/nul.txt', 'reserves'],
    ['src/name.', 'dot or a space'],
    ['src/name ', 'dot or a space'],
    ['src/a?b', 'Windows does not allow'],
    ['.git/config', 'no .git folder'],
    ['a/.GIT/x', 'no .git folder'],
    ['node_modules/x/index.js', 'no node_modules folder'],
  ])('refuses %j', (path, why) => {
    expect(() => safePath(path)).toThrow(why);
  });
});

describe('readTar', () => {
  it('reads files and folders of a GitHub-style archive and strips its top folder', () => {
    const entries = stripTopFolder(readTar(tar(STARTER)));
    expect(entries.map((e) => [e.path, e.type])).toEqual([
      ['package.json', 'file'],
      ['src', 'directory'],
      ['src/worker.ts', 'file'],
      ['wrangler.jsonc', 'file'],
    ]);
    expect(entries[2]!.data.toString()).toBe('export {};\n');
  });

  it('reads long names from pax records, GNU long names and the ustar prefix', () => {
    const long = `top/${'d'.repeat(120)}/file.txt`;
    const entries = readTar(tar([
      { name: 'PaxHeader', type: 'x', data: pax({ path: long }) },
      { name: 'truncated', data: 'a' },
      { name: '././@LongLink', type: 'L', data: `top/${'e'.repeat(110)}.txt\0` },
      { name: 'truncated2', data: 'b' },
      { name: 'file.txt', prefix: 'top/prefixed', data: 'c' },
    ]));
    expect(entries.map((e) => e.path)).toEqual([long, `top/${'e'.repeat(110)}.txt`, 'top/prefixed/file.txt']);
  });

  it('leaves an archive without one top folder as it is', () => {
    const entries = readTar(tar([{ name: 'package.json', data: '{}' }, { name: 'src/a.ts', data: '' }]));
    expect(stripTopFolder(entries).map((e) => e.path)).toEqual(['package.json', 'src/a.ts']);
    const single = readTar(tar([{ name: 'package.json', data: '{}' }]));
    expect(stripTopFolder(single).map((e) => e.path)).toEqual(['package.json']);
  });

  it.each([
    ['a symbolic link', [{ name: 'top/link', type: '2', linkname: '/etc/passwd' }], 'link'],
    ['a hard link', [{ name: 'top/link', type: '1', linkname: 'top/a' }], 'link'],
    ['a device', [{ name: 'top/dev', type: '3' }], 'unsupported type'],
    ['a FIFO', [{ name: 'top/fifo', type: '6' }], 'unsupported type'],
    ['a path out of the folder', [{ name: '../evil', data: 'x' }], 'leads out'],
    ['an absolute path', [{ name: '/tmp/evil', data: 'x' }], 'absolute'],
    ['a pax path out of the folder', [{ name: 'PaxHeader', type: 'x', data: pax({ path: 'top/../../evil' }) }, { name: 'top/harmless', data: 'x' }], 'leads out'],
    ['a .git folder', [{ name: 'top/.git/config', data: '[core]' }], 'no .git folder'],
    ['the same file twice', [{ name: 'top/a', data: '1' }, { name: 'top/a', data: '2' }], 'twice'],
    ['the same file in another case', [{ name: 'top/README.md', data: '1' }, { name: 'top/readme.md', data: '2' }], 'twice'],
    ['a file inside a file', [{ name: 'top/a', data: '1' }, { name: 'top/a/b', data: '2' }], 'inside a file'],
  ])('refuses %s', (_, items, message) => {
    expect(() => readTar(tar(items as TarItem[]))).toThrow(message);
  });

  it('refuses damaged and incomplete archives', () => {
    const archive = tar(STARTER);
    const damaged = Buffer.from(archive);
    damaged[1030] = damaged[1030]! ^ 1;
    expect(() => readTar(damaged)).toThrow('checksum');
    expect(() => readTar(archive.subarray(0, 1536))).toThrow('incomplete');
    expect(() => readTarGz(Buffer.from('not gzip'))).toThrow('not a valid .tar.gz');
  });

  it('stops at the entry, size and archive limits', () => {
    const limits: Limits = { maxArchiveBytes: 1024 * 1024, maxTotalBytes: 1000, maxEntries: 3 };
    expect(() => readTar(tar([1, 2, 3, 4].map((n) => ({ name: `f${n}`, data: 'x' }))), limits)).toThrow('more than 3 entries');
    expect(() => readTar(tar([{ name: 'a', data: Buffer.alloc(600) }, { name: 'b', data: Buffer.alloc(600) }]), limits)).toThrow('larger than');
    const bomb = gzipSync(tar([{ name: 'big', data: Buffer.alloc(5 * 1024 * 1024) }]));
    expect(bomb.length).toBeLessThan(limits.maxArchiveBytes);
    expect(() => readTarGz(bomb, limits)).toThrow('larger than');
    expect(() => readTarGz(Buffer.alloc(2 * 1024 * 1024), limits)).toThrow('larger than 1 MiB');
  });
});

describe('the target folder', () => {
  it('may be missing or empty, never a file or a folder with files', () => {
    expect(checkTarget(join(dir, 'new'))).toEqual({ exists: false });
    mkdirSync(join(dir, 'empty'));
    expect(checkTarget(join(dir, 'empty'))).toEqual({ exists: true });
    mkdirSync(join(dir, 'full'));
    writeFileSync(join(dir, 'full', '.hidden'), '');
    expect(() => checkTarget(join(dir, 'full'))).toThrow('is not empty');
    writeFileSync(join(dir, 'file'), '');
    expect(() => checkTarget(join(dir, 'file'))).toThrow('is not a folder');
  });

  it('refuses names Windows can not create and the top of a drive', () => {
    expect(() => checkTarget(join(dir, 'CON'))).toThrow('Windows reserves that name. Choose another name.');
    expect(() => checkTarget(join(dir, 'dot.'))).toThrow('ends with a dot or a space');
    expect(() => checkTarget(join(dir, 'a?b'))).toThrow('Windows does not allow');
    expect(() => checkTarget('C:\\', path.win32)).toThrow('is the top of a drive');
    expect(() => checkTarget('D:\\Sites\\..', path.win32)).toThrow('is the top of a drive');
  });

  it('gives the package name', () => {
    expect(packageNameFor('/home/alice/My Family Site')).toBe('my-family-site');
    expect(packageNameFor(join(dir, '.hidden_site'))).toBe('hidden_site');
    expect(packageNameFor('/tmp/Ünïcode!!')).toBe('n-code');
    expect(packageNameFor('/tmp/___')).toBe('housekey');
    expect(packageNameFor('/tmp/node_modules')).toBe('housekey');
  });

  it('sets the name in package.json and keeps the rest', () => {
    writeFileSync(join(dir, 'package.json'), '{\n    "name": "housekey",\n    "private": true\n}\n');
    setPackageName(dir, 'my-site');
    expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe('{\n    "name": "my-site",\n    "private": true\n}\n');
  });

  it('writes entries and never over an existing file', () => {
    writeEntries(dir, [{ path: 'src', type: 'directory', data: Buffer.alloc(0) }, { path: 'src/a.ts', type: 'file', data: Buffer.from('a') }]);
    expect(readFileSync(join(dir, 'src/a.ts'), 'utf8')).toBe('a');
    expect(() => writeEntries(dir, [{ path: 'src/a.ts', type: 'file', data: Buffer.from('b') }])).toThrow();
    expect(() => writeEntries(dir, [{ path: '../x', type: 'file', data: Buffer.from('b') }])).toThrow('unsafe path');
  });
});

describe('a template folder', () => {
  const git = (cwd: string, ...args: string[]) => {
    const result = spawnSync('git', ['-c', 'user.name=Alice', '-c', 'user.email=alice@example.com', ...args], { cwd, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  const write = (file: string, text = '') => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  };

  it('in a git checkout gives the files git would commit, untracked ones too, never local secrets', () => {
    write('starter/package.json', '{}');
    write('starter/wrangler.jsonc', '{}');
    write('starter/.gitignore', 'node_modules/\ndist/\n.dev.vars\n.wrangler/\n');
    write('starter/.dev.vars', 'SETUP_CODE=secret');
    write('starter/.dev.vars.example', 'SETUP_CODE=');
    write('starter/.wrangler/state/d1.sqlite', 'people');
    write('starter/node_modules/x/index.js');
    git(join(dir, 'starter'), 'init', '--quiet');
    git(join(dir, 'starter'), 'add', '-A');
    git(join(dir, 'starter'), 'commit', '--quiet', '-m', 'Start');
    write('starter/src/new.ts', 'export {};');
    write('starter/.npmrc', '//registry.npmjs.org/:_authToken=secret');
    git(join(dir, 'starter'), 'add', '-f', '.npmrc');
    expect(readTemplateFolder(join(dir, 'starter')).map((e) => e.path)).toEqual(['.dev.vars.example', '.gitignore', 'package.json', 'src/new.ts', 'wrangler.jsonc']);
  });

  it('elsewhere leaves out what the starter ignores, and local secrets', () => {
    for (const file of ['package.json', 'wrangler.jsonc', '.dev.vars.example', '.env.example', 'src/worker.ts', '.env', '.env.local', '.npmrc', '.dev.vars', '.dev.vars.prod', 'dist/server/server.mjs', '.wrangler/state/d1.sqlite', 'apps/notes/dist/index.html', 'src/generated/registry.ts', '.data/housekey.db', 'debug.log', 'node_modules/x/index.js']) write(`plain/${file}`);
    expect(readTemplateFolder(join(dir, 'plain')).map((e) => e.path).sort()).toEqual(['.dev.vars.example', '.env.example', 'package.json', 'src/worker.ts', 'wrangler.jsonc']);
  });

  it('refuses links', () => {
    write('plain/package.json', '{}');
    mkdirSync(join(dir, 'plain/src'));
    symlinkSync(join(dir, 'plain/src'), join(dir, 'plain/linked'), 'junction');
    expect(() => readTemplateFolder(join(dir, 'plain'))).toThrow('link');
  });
});

describe('download', () => {
  const response = (status: number, body = '', headers: Record<string, string> = {}) => new Response(status === 301 || status === 302 || status === 404 ? null : body, { status, headers });
  const starterUrl = 'https://codeload.github.com/UseHousekey/housekey-starter/tar.gz/refs/tags/v0.1.0';

  it('asks codeload.github.com for the tag of its own version', () => {
    expect(archiveUrl({ tag: 'v0.1.0' })).toBe(starterUrl);
    expect(archiveUrl({ branch: 'main' })).toBe('https://codeload.github.com/UseHousekey/housekey-starter/tar.gz/refs/heads/main');
  });

  it("only goes to the starter's archives on codeload over HTTPS, also after a redirect", async () => {
    expect(() => checkUrl(new URL('http://codeload.github.com/UseHousekey/housekey-starter/x'))).toThrow(CreateError);
    expect(() => checkUrl(new URL('https://example.com/UseHousekey/housekey-starter/x'))).toThrow('only comes from codeload.github.com');
    expect(() => checkUrl(new URL('https://github.com/UseHousekey/housekey-starter/archive/main.tar.gz'))).toThrow(CreateError);
    expect(() => checkUrl(new URL('https://codeload.github.com:8443/UseHousekey/housekey-starter/x'))).toThrow(CreateError);
    expect(() => checkUrl(new URL('https://codeload.github.com/UseHousekey/other/tar.gz/main'))).toThrow(CreateError);
    expect(() => checkUrl(new URL('https://codeload.github.com/UseHousekey/housekey-starter-evil/tar.gz/main'))).toThrow(CreateError);
    expect(() => checkUrl(new URL('https://codeload.github.com/USEHOUSEKEY/Housekey-Starter/tar.gz/main'))).not.toThrow();
    for (const location of ['https://github.com/UseHousekey/housekey-starter/archive/x.tar.gz', 'https://codeload.github.com/someone/housekey-starter/tar.gz/main']) {
      const asked: string[] = [];
      const fake = (async (url: URL) => {
        asked.push(url.href);
        return asked.length === 1 ? response(302, '', { location }) : response(200, 'x');
      }) as unknown as typeof fetch;
      await expect(download(starterUrl, fake)).rejects.toThrow('Refusing to download');
      expect(asked).toEqual([starterUrl]);
    }
  });

  it('follows a redirect within the starter and stops past the size limit', async () => {
    const fake = (async (url: URL) => (url.pathname.endsWith('v0.1.0') ? response(302, '', { location: '/usehousekey/housekey-starter/tar.gz/v0.1.0-moved' }) : response(200, 'archive'))) as unknown as typeof fetch;
    expect((await download(starterUrl, fake)).toString()).toBe('archive');
    const big = (async () => response(200, 'x'.repeat(100))) as unknown as typeof fetch;
    await expect(download(starterUrl, big, 50)).rejects.toThrow('larger than');
  });

  it('tells a 404, no connection and other answers apart, with a hint behind a proxy', async () => {
    await expect(download(starterUrl, (async () => response(404)) as unknown as typeof fetch)).rejects.toThrow(NotFound);
    await expect(download(starterUrl, (async () => response(503)) as unknown as typeof fetch)).rejects.toThrow('GitHub answered 503');
    const offline = (async () => {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND codeload.github.com'), { code: 'ENOTFOUND' }) });
    }) as unknown as typeof fetch;
    await expect(download(starterUrl, offline, undefined, {})).rejects.toThrow(/^Could not reach GitHub to download the starter \(ENOTFOUND\)\. Check your internet connection.*--template with a copy of the starter\.$/);
    await expect(download(starterUrl, offline, undefined, { HTTPS_PROXY: 'http://proxy:3128' })).rejects.toThrow('NODE_USE_ENV_PROXY=1');
  });
});

describe('main', () => {
  function io(overrides: Partial<Io> = {}): Io & { out: string[]; err: string[]; ran: string[] } {
    const out: string[] = [];
    const err: string[] = [];
    const ran: string[] = [];
    return {
      fetch: (async () => {
        throw new Error('no network in tests');
      }) as unknown as typeof fetch,
      interactive: false,
      ask: async () => '',
      log: (line) => out.push(line),
      error: (line) => err.push(line),
      run: (command, args, cwd) => {
        ran.push(`${command} ${args.join(' ')} in ${cwd}`);
        return { status: 0, pid: 1, output: [], stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), signal: null };
      },
      cwd: dir,
      env: {},
      out,
      err,
      ran,
      ...overrides,
    };
  }

  const starterFolder = () => {
    mkdirSync(join(dir, 'starter'));
    writeFileSync(join(dir, 'starter/package.json'), '{"name":"housekey"}');
    writeFileSync(join(dir, 'starter/wrangler.jsonc'), '{}');
  };

  it('creates an instance from a template archive, names it and prints the next steps', async () => {
    writeFileSync(join(dir, 'starter.tar.gz'), gzipSync(tar(STARTER)));
    const run = io();
    expect(await main(['My Site', '--template', 'starter.tar.gz'], run)).toBe(0);
    expect(readdirSync(join(dir, 'My Site')).sort()).toEqual(['package.json', 'src', 'wrangler.jsonc']);
    expect(JSON.parse(readFileSync(join(dir, 'My Site/package.json'), 'utf8'))).toEqual({ name: 'my-site', private: true });
    expect(run.ran).toEqual([]);
    const text = run.out.join('\n');
    expect(text).toContain('cd "My Site"\n  npm install\n  npm run dev            try it on http://localhost:8787 (the setup code is printed there)');
    expect(text).toContain('`npx wrangler login`, then `npm run deploy`');
    expect(text).not.toContain('Import a repository');
    expect(text).toContain('docker compose up -d --build');
  });

  it('creates into the current folder when it is empty, without a cd step', async () => {
    writeFileSync(join(dir, 'starter.tar.gz'), gzipSync(tar(STARTER)));
    mkdirSync(join(dir, 'here'));
    const run = io({ cwd: join(dir, 'here') });
    expect(await main(['.', '--template', '../starter.tar.gz'], run)).toBe(0);
    expect(run.out.join('\n')).toContain('Your Housekey is in this folder.');
    expect(run.out.join('\n')).not.toContain('  cd ');
  });

  it('runs npm install and git init on branch main with --yes, and asks when interactive', async () => {
    starterFolder();
    const yes = io();
    expect(await main(['a', '--template', 'starter', '--yes'], yes)).toBe(0);
    const a = join(dir, 'a');
    expect(yes.ran).toEqual([`npm install in ${a}`, `git init --quiet in ${a}`, `git symbolic-ref HEAD refs/heads/main in ${a}`]);
    expect(yes.out).toContain('Started a git repository (branch main).');
    expect(yes.out.join('\n')).not.toContain('  npm install');

    const questions: string[] = [];
    const asked = io({ interactive: true, ask: async (q) => (questions.push(q), q.includes('npm install') ? 'n' : '') });
    expect(await main(['b', '--template', 'starter'], asked)).toBe(0);
    expect(asked.ran.map((r) => r.split(' in ')[0])).toEqual(['git init --quiet', 'git symbolic-ref HEAD refs/heads/main']);
    expect(questions).toHaveLength(2);

    const flags = io({ interactive: true, ask: async () => 'y' });
    expect(await main(['c', '--template', 'starter', '--no-install', '--no-git'], flags)).toBe(0);
    expect(flags.ran).toEqual([]);
  });

  it('asks for the folder when none is given, and needs one without a terminal', async () => {
    starterFolder();
    const asked = io({ interactive: true, ask: async (q) => (q.startsWith('Folder') ? '' : 'n') });
    expect(await main(['--template', 'starter'], asked)).toBe(0);
    expect(existsSync(join(dir, 'my-housekey/package.json'))).toBe(true);
    const script = io();
    expect(await main(['--template', 'starter'], script)).toBe(2);
    expect(script.err[0]).toContain('Give the folder to create.');
  });

  it('points to --help on a wrong option, and to -- when npm took --template', async () => {
    const wrong = io();
    expect(await main(['--force'], wrong)).toBe(2);
    expect(wrong.err).toEqual(['Unknown option --force. Run with --help for the options.']);
    const npmTookIt = io({ env: { npm_config_template: '../starter' } });
    expect(await main(['site'], npmTookIt)).toBe(2);
    expect(npmTookIt.err[0]).toContain('npm create @housekey@latest my-housekey -- --template');
  });

  it('never writes into a folder with files, and leaves nothing behind when the starter is unsafe', async () => {
    mkdirSync(join(dir, 'taken'));
    writeFileSync(join(dir, 'taken/notes.txt'), 'mine');
    writeFileSync(join(dir, 'starter.tar.gz'), gzipSync(tar(STARTER)));
    const run = io();
    expect(await main(['taken', '--template', 'starter.tar.gz'], run)).toBe(1);
    expect(run.err[0]).toContain('is not empty');
    expect(readdirSync(join(dir, 'taken'))).toEqual(['notes.txt']);

    writeFileSync(join(dir, 'evil.tar.gz'), gzipSync(tar([...STARTER, { name: 'housekey-starter-0.1.0/../../evil', data: 'x' }])));
    const evil = io();
    expect(await main(['new', '--template', 'evil.tar.gz'], evil)).toBe(1);
    expect(evil.err[0]).toContain('unsafe path');
    expect(existsSync(join(dir, 'new'))).toBe(false);
    expect(existsSync(join(dir, '..', 'evil'))).toBe(false);
  });

  it('refuses a template without package.json or wrangler.jsonc', async () => {
    mkdirSync(join(dir, 'other'));
    writeFileSync(join(dir, 'other/package.json'), '{}');
    const run = io();
    expect(await main(['x', '--template', 'other'], run)).toBe(1);
    expect(run.err[0]).toContain('not a Housekey starter: it has no wrangler.jsonc');
    expect(existsSync(join(dir, 'x'))).toBe(false);
  });

  describe('when the tag of its version is missing', () => {
    function github(mainStatus = 200) {
      const asked: string[] = [];
      const fake = (async (url: URL) => {
        asked.push(url.href);
        if (url.pathname.includes('/refs/tags/')) return new Response(null, { status: 404 });
        return mainStatus === 200 ? new Response(gzipSync(tar(STARTER))) : new Response(null, { status: mainStatus });
      }) as unknown as typeof fetch;
      return { asked, fake };
    }

    it('stops with --yes or without a terminal, and never fetches main', async () => {
      for (const [args, interactive] of [[['site', '--yes'], true], [['site'], false]] as const) {
        const { asked, fake } = github();
        const run = io({ fetch: fake, interactive });
        expect(await main([...args], run)).toBe(1);
        expect(asked).toEqual([archiveUrl({ tag: `v${VERSION}` })]);
        expect(run.err).toEqual([expect.stringContaining(`The starter for Housekey ${VERSION} is not on GitHub yet`)]);
        expect(existsSync(join(dir, 'site'))).toBe(false);
      }
    });

    it('asks in a terminal, default no; yes takes the current starter', async () => {
      const no = github();
      const declined = io({ fetch: no.fake, interactive: true, ask: async () => '' });
      expect(await main(['site'], declined)).toBe(1);
      expect(no.asked).toHaveLength(1);
      expect(declined.err[0]).toContain('Nothing was created.');

      const yes = github();
      const questions: string[] = [];
      const accepted = io({ fetch: yes.fake, interactive: true, ask: async (q) => (questions.push(q), q.startsWith('The starter') ? 'y' : 'n') });
      expect(await main(['site'], accepted)).toBe(0);
      expect(yes.asked).toEqual([archiveUrl({ tag: `v${VERSION}` }), archiveUrl({ branch: 'main' })]);
      expect(questions[0]).toMatch(/is not out yet\. Use the current starter instead\?.*\(y\/N\) $/);
      expect(accepted.err).toEqual([]);
      expect(existsSync(join(dir, 'site/src/worker.ts'))).toBe(true);
    });

    it('says only "not found" when main is missing too', async () => {
      const { fake } = github(404);
      const run = io({ fetch: fake, interactive: true, ask: async () => 'y' });
      expect(await main(['site'], run)).toBe(1);
      expect(run.err).toEqual([expect.stringContaining('The starter was not found on GitHub')]);
    });
  });

  it('says so when offline and creates nothing', async () => {
    const offline = (async () => {
      throw new TypeError('fetch failed', { cause: { code: 'EAI_AGAIN' } });
    }) as unknown as typeof fetch;
    const run = io({ fetch: offline });
    expect(await main(['site'], run)).toBe(1);
    expect(run.err.join('\n')).toContain('Could not reach GitHub to download the starter (EAI_AGAIN)');
    expect(existsSync(join(dir, 'site'))).toBe(false);
  });

  it('reports a failed npm install but keeps the new folder', async () => {
    starterFolder();
    const run = io({ run: () => ({ status: 1, pid: 1, output: [], stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), signal: null }) });
    expect(await main(['s', '--template', 'starter', '--install', '--no-git'], run)).toBe(1);
    expect(run.err.join('\n')).toContain('npm install failed');
    expect(existsSync(join(dir, 's/package.json'))).toBe(true);
  });
});
