import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  changelogProblems,
  changelogSections,
  changesOtherThanChangelog,
  changelogVersions,
  compareVersions,
  distTag,
  lockWithVersion,
  parseChecksums,
  parsePublishOrder,
  parseVersion,
  publishOrder,
  releaseChangelog,
  tagProblems,
  withVersion,
  // @ts-expect-error plain .mjs script without type declarations
} from '../../scripts/release.mjs';

type Manifest = { name: string; version: string; private?: boolean } & Partial<Record<'dependencies' | 'devDependencies' | 'peerDependencies', Record<string, string>>>;

const root = join(import.meta.dirname, '../..');
const REPO = 'https://github.com/UseHousekey/housekey';
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const published = readdirSync(join(root, 'packages'))
  .map((folder) => JSON.parse(read(`packages/${folder}/package.json`)) as Manifest)
  .filter((m) => !m.private);

const changelog = (unreleased: string, released = '') => `# Changelog

Intro text.

## [Unreleased]
${unreleased}
${released}
[unreleased]: ${REPO}/commits/main
`;

describe('versions', () => {
  it('parse full semantic versions only', () => {
    expect(parseVersion('0.2.0')).toEqual({ major: 0, minor: 2, patch: 0, prerelease: [] });
    expect(parseVersion('1.0.0-beta.1')).toEqual({ major: 1, minor: 0, patch: 0, prerelease: ['beta', '1'] });
    for (const bad of ['v0.2.0', '0.2', '^0.2.0', '01.2.3', '0.2.0-', '0.2.0-01', '', '*']) expect(parseVersion(bad), bad).toBeNull();
  });

  it('compare by semantic version precedence', () => {
    const sorted = ['0.1.0', '0.1.1', '0.2.0-alpha', '0.2.0-alpha.1', '0.2.0-alpha.beta', '0.2.0-beta', '0.2.0-beta.2', '0.2.0-beta.11', '0.2.0-rc.1', '0.2.0', '0.10.0', '1.0.0'];
    for (let i = 1; i < sorted.length; i++) {
      expect(compareVersions(sorted[i - 1], sorted[i]), `${sorted[i - 1]} < ${sorted[i]}`).toBeLessThan(0);
      expect(compareVersions(sorted[i], sorted[i - 1])).toBeGreaterThan(0);
    }
    expect(compareVersions('0.2.0', '0.2.0+build.5')).toBe(0);
  });

  it('give prereleases the next tag, so npm install never picks one', () => {
    expect(distTag('0.1.0')).toBe('latest');
    expect(distTag('1.2.3')).toBe('latest');
    expect(distTag('0.3.0-beta.1')).toBe('next');
  });
});

describe('releaseChangelog', () => {
  const first = changelog('\n### Added\n\n- Everything.\n');

  it('turns Unreleased into the version with a date and leaves an empty Unreleased section', () => {
    const released = releaseChangelog(first, '0.1.0', '2027-01-15', REPO);
    expect(released).toBe(`# Changelog

Intro text.

## [Unreleased]

## [0.1.0] - 2027-01-15

### Added

- Everything.

[unreleased]: ${REPO}/compare/v0.1.0...HEAD
[0.1.0]: ${REPO}/releases/tag/v0.1.0
`);
    expect(changelogProblems(released)).toEqual([]);
  });

  it('links each later version to a comparison with the one before', () => {
    const once = releaseChangelog(first, '0.1.0', '2027-01-15', REPO);
    const twice = releaseChangelog(once.replace('## [Unreleased]\n', '## [Unreleased]\n\n### Fixed\n\n- A fix.\n'), '0.2.0', '2027-02-01', REPO);
    expect(changelogVersions(twice).map((s: { name: string; date: string }) => [s.name, s.date])).toEqual([
      ['0.2.0', '2027-02-01'],
      ['0.1.0', '2027-01-15'],
    ]);
    expect(twice).toContain('## [0.2.0] - 2027-02-01\n\n### Fixed\n\n- A fix.\n\n## [0.1.0] - 2027-01-15\n\n### Added');
    expect(twice.endsWith(`[unreleased]: ${REPO}/compare/v0.2.0...HEAD\n[0.2.0]: ${REPO}/compare/v0.1.0...v0.2.0\n[0.1.0]: ${REPO}/releases/tag/v0.1.0\n`)).toBe(true);
    expect(changelogProblems(twice)).toEqual([]);
  });

  it('refuses an empty Unreleased section, an existing or lower version and invalid input', () => {
    expect(() => releaseChangelog(changelog('\n'), '0.1.0', '2027-01-15', REPO)).toThrow(/empty/);
    const once = releaseChangelog(first, '0.2.0', '2027-01-15', REPO).replace('## [Unreleased]\n', '## [Unreleased]\n\n- More.\n');
    expect(() => releaseChangelog(once, '0.2.0', '2027-01-16', REPO)).toThrow(/already has an entry/);
    expect(() => releaseChangelog(once, '0.1.9', '2027-01-16', REPO)).toThrow(/higher than 0.1.9/);
    expect(() => releaseChangelog(first, 'v0.1.0', '2027-01-15', REPO)).toThrow(/not a valid version/);
    expect(() => releaseChangelog(first, '0.1.0', '15-01-2027', REPO)).toThrow(/not a date/);
    expect(() => releaseChangelog('# Changelog\n', '0.1.0', '2027-01-15', REPO)).toThrow(/no "## \[Unreleased\]"/);
  });

  it('keeps link references of its own and in the entries, and reads yanked versions', () => {
    const text = `# C

See [the docs][docs].

## [Unreleased]

- Uses [Drizzle][drizzle].

[drizzle]: https://orm.drizzle.team

## [0.1.0] - 2027-01-01 [YANKED]

- First.

[docs]: https://example.com/docs
[unreleased]: ${REPO}/compare/v0.1.0...HEAD
[0.1.0]: ${REPO}/releases/tag/v0.1.0
`;
    expect(changelogSections(text).map((s: { name: string; date: string; yanked: boolean }) => [s.name, s.date, s.yanked])).toEqual([
      ['Unreleased', null, false],
      ['0.1.0', '2027-01-01', true],
    ]);
    expect(changelogProblems(text)).toEqual([]);
    const released = releaseChangelog(text, '0.2.0', '2027-02-01', REPO);
    expect(released).toContain('## [0.2.0] - 2027-02-01\n\n- Uses [Drizzle][drizzle].\n\n[drizzle]: https://orm.drizzle.team\n\n## [0.1.0] - 2027-01-01 [YANKED]');
    expect(released).toContain('[docs]: https://example.com/docs\n');
    expect(released.match(/^\[unreleased\]:/gm)).toHaveLength(1);
    expect(released.endsWith(`[0.2.0]: ${REPO}/compare/v0.1.0...v0.2.0\n[0.1.0]: ${REPO}/releases/tag/v0.1.0\n`)).toBe(true);
  });

  it('reports versions out of order or without a date', () => {
    const text = '# C\n\n## [Unreleased]\n\n## [0.1.0] - 2027-01-01\n\n- a\n\n## [0.2.0]\n\n- b\n';
    expect(changelogProblems(text)).toEqual(['0.2.0 has no date (## [0.2.0] - YYYY-MM-DD)', '0.1.0 is listed above 0.2.0 but is not higher']);
  });
});

describe('withVersion', () => {
  const names = new Set(['@housekey/core', '@housekey/client']);

  it('sets the version and exact sibling references, and leaves ranges, file: references and other packages alone', () => {
    const manifest = {
      name: '@housekey/client',
      version: '0.1.0',
      dependencies: { '@housekey/core': '0.1.0', hono: '5.0.3' },
      devDependencies: { '@housekey/client': 'file:packages/client' },
      peerDependencies: { '@housekey/core': '*' },
    };
    expect(withVersion(manifest, '0.2.0', names, true)).toEqual({
      name: '@housekey/client',
      version: '0.2.0',
      dependencies: { '@housekey/core': '0.2.0', hono: '5.0.3' },
      devDependencies: { '@housekey/client': 'file:packages/client' },
      peerDependencies: { '@housekey/core': '*' },
    });
    expect(manifest.version).toBe('0.1.0');
    expect(withVersion({ name: 'example', version: '0.0.0', dependencies: { '@housekey/core': '0.1.0' } }, '0.2.0', names, false)).toEqual({
      name: 'example',
      version: '0.0.0',
      dependencies: { '@housekey/core': '0.2.0' },
    });
  });

  it('updates the workspace entries of the lock file, not the links in node_modules or the root', () => {
    const lock = {
      packages: {
        '': { name: 'housekey', dependencies: { '@housekey/core': 'file:packages/core' } },
        'node_modules/@housekey/core': { resolved: 'packages/core', link: true },
        'packages/core': { name: '@housekey/core', version: '0.1.0' },
        'packages/client': { name: '@housekey/client', version: '0.1.0', dependencies: { '@housekey/core': '0.1.0' } },
        'examples/apps/notes': { name: 'example', version: '0.0.0', dependencies: { '@housekey/client': '*' } },
      },
    };
    const updated = lockWithVersion(lock, '0.2.0', names, new Set(['packages/core', 'packages/client']));
    expect(updated.packages['packages/core'].version).toBe('0.2.0');
    expect(updated.packages['packages/client']).toEqual({ name: '@housekey/client', version: '0.2.0', dependencies: { '@housekey/core': '0.2.0' } });
    expect(updated.packages['examples/apps/notes']).toEqual(lock.packages['examples/apps/notes']);
    expect(updated.packages['']).toEqual(lock.packages['']);
    expect(updated.packages['node_modules/@housekey/core']).toEqual(lock.packages['node_modules/@housekey/core']);
  });
});

describe('release inputs', () => {
  it('allow a working tree that changed only CHANGELOG.md', () => {
    expect(changesOtherThanChangelog('')).toEqual([]);
    expect(changesOtherThanChangelog(' M CHANGELOG.md\n')).toEqual([]);
    expect(changesOtherThanChangelog('M  CHANGELOG.md\n?? notes.txt\n M docs/CHANGELOG.md\n')).toEqual(['?? notes.txt', ' M docs/CHANGELOG.md']);
  });

  it('read SHA256SUMS and publish-order.txt, and refuse anything else', () => {
    const hash = 'a'.repeat(64);
    expect(parseChecksums(`${hash}  housekey-core-0.2.0.tgz\n${'b'.repeat(64)} *housekey-node-0.2.0.tgz\n`)).toEqual(
      new Map([
        ['housekey-core-0.2.0.tgz', hash],
        ['housekey-node-0.2.0.tgz', 'b'.repeat(64)],
      ]),
    );
    expect(() => parseChecksums('abc  file.tgz')).toThrow(/SHA256SUMS/);
    expect(parsePublishOrder('housekey-core-0.2.0.tgz @housekey/core 0.2.0\r\nhousekey-node-0.2.0.tgz @housekey/node 0.2.0\n')).toEqual([
      { file: 'housekey-core-0.2.0.tgz', name: '@housekey/core', version: '0.2.0' },
      { file: 'housekey-node-0.2.0.tgz', name: '@housekey/node', version: '0.2.0' },
    ]);
    expect(() => parsePublishOrder('a.tgz @housekey/core 0.2.0\nb.tgz @housekey/node 0.1.0\n')).toThrow(/different versions/);
    expect(() => parsePublishOrder('a.tgz @housekey/core\n')).toThrow(/publish-order.txt/);
    expect(() => parsePublishOrder('\n')).toThrow(/empty/);
  });
});

describe('publishOrder', () => {
  it('puts every package after the packages it depends on', () => {
    const order = publishOrder(published) as string[];
    expect([...order].sort()).toEqual(published.map((m) => m.name).sort());
    expect(order[0]).toBe('@housekey/core');
    for (const manifest of published) {
      for (const field of ['dependencies', 'devDependencies', 'peerDependencies'] as const) {
        for (const dep of Object.keys(manifest[field] ?? {}).filter((d) => d.startsWith('@housekey/'))) {
          expect(order.indexOf(dep), `${dep} before ${manifest.name}`).toBeLessThan(order.indexOf(manifest.name));
        }
      }
    }
  });

  it('refuses a cycle', () => {
    expect(() => publishOrder([{ name: 'a', dependencies: { b: '1.0.0' } }, { name: 'b', devDependencies: { a: '1.0.0' } }])).toThrow(/cycle: a -> b -> a/);
  });
});

describe('the repository', () => {
  const text = read('CHANGELOG.md');
  const version = published[0]!.version;

  it('keeps the packages valid at a prerelease version', () => {
    const names = new Set(published.map((m) => m.name));
    for (const manifest of published.map((m) => withVersion(m, '0.3.0-beta.1', names, true) as Manifest)) {
      expect(manifest.version).toBe('0.3.0-beta.1');
      for (const field of ['dependencies', 'devDependencies', 'peerDependencies'] as const) {
        for (const [name, range] of Object.entries(manifest[field] ?? {})) {
          if (name.startsWith('@housekey/')) expect(range, `${name} in ${manifest.name}`).toBe('0.3.0-beta.1');
          else if (field === 'dependencies') expect(range, `${name} in ${manifest.name}`).toMatch(/^\d+\.\d+\.\d+$/);
        }
      }
    }
  });

  it('has one version for every published package', () => {
    expect(new Set(published.map((m) => m.version))).toEqual(new Set([version]));
  });

  it('has a well-formed changelog with an entry for the current version, or a first release being prepared', () => {
    expect(changelogProblems(text)).toEqual([]);
    const released = changelogVersions(text).map((s: { name: string }) => s.name) as string[];
    if (released.length > 0) expect(released).toContain(version);
    for (const v of released) expect(compareVersions(v, version), v).toBeLessThanOrEqual(0);
  });

  it('would refuse to publish a tag other than v<version>, or a version without a changelog entry', () => {
    const versions = Object.fromEntries(published.map((m) => [m.name, m.version]));
    const released = text.includes(`## [${version}] - `) ? text : releaseChangelog(text, version, '2027-01-15', REPO);
    expect(tagProblems(`v${version}`, versions, released)).toEqual([]);
    expect(tagProblems(`v${version}-beta.1`, versions, released)).toContain(`tag "v${version}-beta.1" does not match the packages' version ${version} (expected v${version})`);
    expect(tagProblems(`v${version}`, versions, changelog('\n- Pending.\n'))).toContain(`CHANGELOG.md has no entry for ${version}`);
    expect(tagProblems(`v${version}`, { ...versions, '@housekey/core': '9.9.9' }, released)[0]).toMatch(/different versions/);
  });
});

describe('the release workflow', () => {
  const workflow = read('.github/workflows/release.yml');
  const jobs = Object.fromEntries(
    workflow
      .slice(workflow.indexOf('\njobs:\n'))
      .split(/^ {2}(?=[a-z-]+:\n)/m)
      .slice(1)
      .map((block) => [block.slice(0, block.indexOf(':')), block]),
  );

  it('runs on version tags only, with no permissions by default', () => {
    expect(workflow).toMatch(/^on:\n {2}push:\n {4}tags: \['v\*'\]\n\n/m);
    expect(workflow).toMatch(/^permissions: \{\}$/m);
    expect(Object.keys(jobs)).toEqual(['test', 'pack', 'starter', 'publish']);
  });

  it('pins every action to a full commit SHA', () => {
    for (const file of readdirSync(join(root, '.github/workflows'))) {
      for (const [, action] of read(`.github/workflows/${file}`).matchAll(/uses:\s*(\S+)/g)) expect(action, file).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
    }
  });

  it('publishes only from the job behind the npm environment, without tokens', () => {
    expect(jobs.publish).toMatch(/^ {4}environment: npm$/m);
    expect(jobs.publish).toMatch(/^ {4}permissions:\n {6}id-token: write\n(?! {6})/m);
    expect(jobs.publish).toMatch(/^ {4}needs: \[test, pack, starter\]$/m);
    expect(jobs.publish).toContain("if: ${{ !cancelled() && github.repository == 'UseHousekey/housekey' && needs.test.result == 'success' && needs.pack.result == 'success' }}");
    expect(jobs.publish).toMatch(/^ {10}artifact-ids: \$\{\{ needs\.pack\.outputs\.artifact-id \}\}$/m);
    expect(jobs.publish).not.toMatch(/^ {10}name: packages$/m);
    expect(jobs.publish).toContain('echo "$SUMS  SHA256SUMS" | sha256sum --check --strict');
    expect(jobs.pack).toMatch(/^ {6}artifact-id: \$\{\{ steps\.upload\.outputs\.artifact-id \}\}$/m);
    expect(jobs.starter).not.toMatch(/^ {4}outputs:/m);
    for (const job of ['test', 'pack', 'starter']) {
      expect(jobs[job], job).toMatch(/^ {4}permissions:\n {6}contents: read\n(?! {6})/m);
      expect(jobs[job], job).not.toContain('npm publish');
    }
    expect(jobs.pack).not.toMatch(/playwright|npm test|npm run e2e/);
    expect(workflow).not.toMatch(/secrets\.|NODE_AUTH_TOKEN|NPM_TOKEN|_authToken/);
    expect(jobs.publish).toMatch(/npm publish "\.\/\$file" --access public --tag "\$DIST_TAG"/);
  });
});
