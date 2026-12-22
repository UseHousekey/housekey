import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

// What npm would publish. Needs the built packages (npm test builds them first).
const root = join(import.meta.dirname, '../..');
const PACKAGES = readdirSync(join(root, 'packages'));

interface Manifest {
  name: string;
  version: string;
  private?: boolean;
  description?: string;
  license?: string;
  type?: string;
  repository?: { url?: string; directory?: string };
  engines?: { node?: string };
  publishConfig?: { access?: string };
  bin?: Record<string, string>;
  exports: Record<string, string | Record<string, string>>;
  imports?: Record<string, Record<string, string>>;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

const manifest = (folder: string) => JSON.parse(readFileSync(join(root, 'packages', folder, 'package.json'), 'utf8')) as Manifest;
const rootManifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Manifest;

const EVERYWHERE = [/^package\.json$/, /^README\.md$/, /^LICENSE$/];
const COMPILED = /^dist\/[\w./-]+\.(?:js|d\.ts)$/;
const ALLOWED: Record<string, RegExp[]> = {
  core: [COMPILED, /^assets\/_hk\/[\w-]+\.(?:css|svg)$/],
  cloudflare: [COMPILED],
  node: [COMPILED],
  client: [COMPILED, /^client\.d\.ts$/],
  testing: [COMPILED],
  create: [COMPILED, /^bin\/create-housekey\.mjs$/],
  build: [COMPILED, /^bin\/housekey-build\.mjs$/, /^seed\.example\.json$/, /^THIRD-PARTY-LICENSES\.txt$/],
  'admin-ui': [/^dist\/(?:index\.html|manifest\.webmanifest|icon-[\w-]+\.png|assets\/[\w-]+\.(?:js|css|woff2))$/, /^THIRD-PARTY-LICENSES\.txt$/],
};
const UNWANTED = /(?:^|\/)(?:test|tests|fixtures|node_modules)\/|\.map$|\.test\.|tsconfig|\.env|\.dev\.vars|\.tsbuildinfo$/;

function npmPack(): Record<string, string[]> {
  const args = ['pack', '--dry-run', '--json', ...PACKAGES.map((name) => `--workspace=@housekey/${name}`)];
  const npm = /npm-cli\.[cm]?js$/.test(process.env.npm_execpath ?? '') ? process.env.npm_execpath : undefined;
  const options = { cwd: root, encoding: 'utf8' } as const;
  const result = npm ? spawnSync(process.execPath, [npm, ...args], options) : spawnSync(`npm ${args.join(' ')}`, { ...options, shell: true });
  if (result.status !== 0) throw new Error(`npm pack failed:\n${result.stderr}`);
  // An array up to npm 11, an object keyed by package name in later versions.
  const packed = Object.values(JSON.parse(result.stdout) as Record<string, { name: string; files: { path: string }[] }>);
  return Object.fromEntries(packed.map((p) => [p.name.replace('@housekey/', ''), p.files.map((f) => f.path).sort()]));
}

function targets(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return value && typeof value === 'object' ? Object.values(value).flatMap(targets) : [];
}

describe('published packages', () => {
  let files: Record<string, string[]>;
  beforeAll(() => {
    files = npmPack();
  }, 60_000);

  it('cover every folder in packages', () => {
    expect(Object.keys(ALLOWED).sort()).toEqual([...PACKAGES].sort());
    expect(Object.keys(files).sort()).toEqual([...PACKAGES].sort());
  });

  describe.each(PACKAGES)('%s', (folder) => {
    const pkg = manifest(folder);

    it('contains only the files it should', () => {
      const list = files[folder]!;
      for (const required of ['package.json', 'README.md', 'LICENSE']) expect(list).toContain(required);
      const unexpected = list.filter((file) => UNWANTED.test(file) || ![...EVERYWHERE, ...ALLOWED[folder]!].some((pattern) => pattern.test(file)));
      expect(unexpected).toEqual([]);
    });

    it('contains every file its package.json points to, with types for every JavaScript entry', () => {
      const list = files[folder]!;
      for (const target of [pkg.exports, pkg.imports, pkg.bin].flatMap(targets)) {
        const path = target.replace(/^\.\//, '');
        const [before, after] = path.split('*') as [string, string?];
        const present = after === undefined ? list.includes(path) : list.some((file) => file.startsWith(before) && file.endsWith(after));
        expect(present, target).toBe(true);
      }
      for (const [entry, conditions] of Object.entries(pkg.exports)) {
        if (typeof conditions === 'object') expect(Object.keys(conditions), entry).toEqual(['types', 'default']);
        else expect(conditions, entry).not.toMatch(/\.[cm]?[jt]s$/);
      }
    });

    it('has compiled files that import with file extensions and no source maps or local paths', () => {
      for (const file of files[folder]!.filter((f) => /\.(?:js|mjs|css|html|ts)$/.test(f))) {
        const text = readFileSync(join(root, 'packages', folder, file), 'utf8');
        expect(text, file).not.toContain('sourceMappingURL');
        expect(text.includes(root) || text.includes(root.replaceAll('\\', '/')), file).toBe(false);
        for (const [, specifier] of text.matchAll(/^(?:import|export)\b.*?\bfrom ['"](\.[^'"]*)['"]/gm)) expect(specifier, file).toMatch(/\.js$/);
      }
    });

    it('has complete metadata, no install scripts and the licence of the repository', () => {
      expect(pkg).toMatchObject({
        name: `@housekey/${folder}`,
        license: 'MIT',
        type: 'module',
        description: expect.stringMatching(/.{20,}/),
        repository: { url: 'git+https://github.com/UseHousekey/housekey.git', directory: `packages/${folder}` },
        engines: rootManifest.engines,
        publishConfig: { access: 'public' },
      });
      expect(pkg.private).toBeUndefined();
      for (const script of ['preinstall', 'install', 'postinstall', 'prepare', 'prepublish', 'prepack', 'postpack']) expect(pkg.scripts ?? {}).not.toHaveProperty(script);
      expect(readFileSync(join(root, 'packages', folder, 'LICENSE'), 'utf8')).toBe(readFileSync(join(root, 'LICENSE'), 'utf8'));
    });

    it('has the same version as the others, and depends on them at exactly that version', () => {
      const { version } = manifest('core');
      expect(pkg.version).toBe(version);
      expect(version).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
      for (const dependencies of [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies]) {
        for (const [name, range] of Object.entries(dependencies ?? {})) if (name.startsWith('@housekey/')) expect(range, name).toBe(version);
      }
    });

    it('pins its other dependencies, at one version across all packages', () => {
      for (const [name, range] of Object.entries(pkg.dependencies ?? {}).filter(([dep]) => !dep.startsWith('@housekey/'))) {
        expect(range, name).toMatch(/^\d+\.\d+\.\d+$/);
        for (const other of PACKAGES.map(manifest)) expect([undefined, range], `${name} in ${other.name}`).toContain(other.dependencies?.[name]);
      }
    });

    it('leaves Drizzle to the core, so an instance has one copy and gets it with the core', () => {
      const lists = [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies];
      if (folder === 'core') expect(pkg.dependencies?.['drizzle-orm']).toMatch(/^\d+\.\d+\.\d+$/);
      else for (const list of lists) expect(list ?? {}).not.toHaveProperty('drizzle-orm');
      expect(pkg.peerDependencies ?? {}).not.toHaveProperty('drizzle-orm');
    });
  });

  it('keeps @housekey/create free of dependencies, since npm create downloads it on every use', () => {
    const create = manifest('create');
    expect([create.dependencies, create.peerDependencies].map((list) => Object.keys(list ?? {}))).toEqual([[], []]);
  });
});
