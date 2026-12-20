// Release helpers. All @housekey packages share one version and depend on each other at exactly that
// version, so they are always released together.
//
//   npm run release:version -- <version> [--date YYYY-MM-DD]
//   node scripts/release.mjs check-tag <tag>          used by the release workflow
//   node scripts/release.mjs dist-tag <version>       npm dist-tag for a release
//   node scripts/release.mjs pack <folder>            tarballs, publish-order.txt and SHA256SUMS
//   node scripts/release.mjs publish <folder> [--dry-run]   publishes a packed release by hand
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;

/** Parses a full semantic version (no leading `v`, no ranges); null when invalid. */
export function parseVersion(text) {
  const match = SEMVER.exec(String(text));
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease: match[4] ? match[4].split('.') : [] };
}

/** Semantic version precedence: negative when `a` is lower, 0 when equal (build metadata ignored). */
export function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) throw new Error(`not a version: ${x ? b : a}`);
  for (const key of ['major', 'minor', 'patch']) if (x[key] !== y[key]) return x[key] - y[key];
  if (x.prerelease.length === 0 || y.prerelease.length === 0) return y.prerelease.length - x.prerelease.length;
  for (let i = 0; i < Math.max(x.prerelease.length, y.prerelease.length); i++) {
    const p = x.prerelease[i];
    const q = y.prerelease[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    const pNum = /^\d+$/.test(p);
    const qNum = /^\d+$/.test(q);
    if (pNum && qNum) return Number(p) - Number(q);
    if (pNum !== qNum) return pNum ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

export const isPrerelease = (version) => parseVersion(version)?.prerelease.length > 0;

const VERSION_HEADING = /^## \[([^\]]+)\](?:\s+-\s+(\S+))?(\s+\[YANKED\])?\s*$/;

/** A link reference this script writes: `[unreleased]: …` or `[<version>]: …`. Other link references are left alone. */
function isGeneratedLink(line) {
  const label = /^\[([^\]]+)\]:\s/.exec(line)?.[1];
  return label !== undefined && (label.toLowerCase() === 'unreleased' || parseVersion(label) !== null);
}

/** Reads the `## [...]` sections of a Keep a Changelog file, in file order. */
export function changelogSections(text) {
  const lines = text.split('\n');
  const sections = [];
  for (const [index, line] of lines.entries()) {
    const match = VERSION_HEADING.exec(line);
    if (match) sections.push({ name: match[1], date: match[2] ?? null, yanked: Boolean(match[3]), line: index });
  }
  return sections.map((section, i) => {
    const end = i + 1 < sections.length ? sections[i + 1].line : lines.length;
    const body = lines
      .slice(section.line + 1, end)
      .filter((line) => !isGeneratedLink(line))
      .join('\n')
      .trim();
    return { ...section, body };
  });
}

/** The released versions of a changelog, in file order (newest first). */
export function changelogVersions(text) {
  return changelogSections(text).filter((s) => s.name.toLowerCase() !== 'unreleased');
}

function linkBlock(repoUrl, versions) {
  const lines = [`[unreleased]: ${versions.length ? `${repoUrl}/compare/v${versions[0]}...HEAD` : `${repoUrl}/commits/main`}`];
  versions.forEach((version, i) => {
    const previous = versions[i + 1];
    lines.push(`[${version}]: ${previous ? `${repoUrl}/compare/v${previous}...v${version}` : `${repoUrl}/releases/tag/v${version}`}`);
  });
  return lines.join('\n');
}

/**
 * Moves the `Unreleased` section's entries under a new heading for `version` and `date`, leaves an
 * empty `Unreleased` section above it, and rewrites the link references at the end of the file.
 */
export function releaseChangelog(text, version, date, repoUrl) {
  if (!parseVersion(version)) throw new Error(`"${version}" is not a valid version`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`"${date}" is not a date like 2027-01-31`);
  const sections = changelogSections(text);
  const unreleased = sections.find((s) => s.name.toLowerCase() === 'unreleased');
  if (!unreleased) throw new Error('CHANGELOG.md has no "## [Unreleased]" section');
  if (sections[0] !== unreleased) throw new Error('"## [Unreleased]" must be the first section of CHANGELOG.md');
  if (!unreleased.body) throw new Error('the "Unreleased" section of CHANGELOG.md is empty: describe the changes first');
  const released = changelogVersions(text).map((s) => s.name);
  if (released.includes(version)) throw new Error(`CHANGELOG.md already has an entry for ${version}`);
  const newer = released.find((v) => parseVersion(v) && compareVersions(v, version) > 0);
  if (newer) throw new Error(`CHANGELOG.md already has ${newer}, which is higher than ${version}`);

  const lines = text.split('\n');
  const end = sections[1]?.line ?? lines.length;
  const head = lines.slice(0, unreleased.line);
  const rest = lines.slice(end).filter((line) => !isGeneratedLink(line));
  const out = [...head, '## [Unreleased]', '', `## [${version}] - ${date}`, '', unreleased.body, '', ...rest];
  const body = out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
  return `${body}\n\n${linkBlock(repoUrl, [version, ...released])}\n`;
}

/** Checks that a changelog has an `Unreleased` section first and well-formed, descending versions with dates. */
export function changelogProblems(text) {
  const problems = [];
  const sections = changelogSections(text);
  if (sections[0]?.name.toLowerCase() !== 'unreleased') problems.push('the first section must be "## [Unreleased]"');
  const released = changelogVersions(text);
  for (const section of released) {
    if (!parseVersion(section.name)) problems.push(`"${section.name}" is not a version`);
    if (!section.date || !/^\d{4}-\d{2}-\d{2}$/.test(section.date)) problems.push(`${section.name} has no date (## [${section.name}] - YYYY-MM-DD)`);
    if (!section.body) problems.push(`${section.name} is empty`);
  }
  for (let i = 1; i < released.length; i++) {
    const [newer, older] = [released[i - 1].name, released[i].name];
    if (parseVersion(newer) && parseVersion(older) && compareVersions(newer, older) <= 0) problems.push(`${newer} is listed above ${older} but is not higher`);
  }
  return problems;
}

const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];

/**
 * Returns a copy of a manifest (or a lock file's workspace entry) with the new version: `version`
 * itself when `published`, and every exact reference to one of `names`. Ranges such as `"*"` and
 * `file:` references stay as they are.
 */
export function withVersion(manifest, version, names, published) {
  const copy = structuredClone(manifest);
  if (published) copy.version = version;
  for (const field of DEPENDENCY_FIELDS) {
    for (const [name, range] of Object.entries(copy[field] ?? {})) {
      if (names.has(name) && parseVersion(range)) copy[field][name] = version;
    }
  }
  return copy;
}

/** Applies `withVersion` to the workspace entries of a package-lock.json. */
export function lockWithVersion(lock, version, names, publishedFolders) {
  const copy = structuredClone(lock);
  for (const [path, entry] of Object.entries(copy.packages ?? {})) {
    if (path === '' || path.startsWith('node_modules/') || path.includes('/node_modules/')) continue;
    copy.packages[path] = withVersion(entry, version, names, publishedFolders.has(path));
  }
  return copy;
}

/** Package names in an order where each comes after the @housekey packages it depends on. */
export function publishOrder(manifests) {
  const byName = new Map(manifests.map((m) => [m.name, m]));
  const order = [];
  const state = new Map();
  const visit = (name, path) => {
    if (state.get(name) === 'done') return;
    if (state.get(name) === 'visiting') throw new Error(`dependency cycle: ${[...path, name].join(' -> ')}`);
    state.set(name, 'visiting');
    const manifest = byName.get(name);
    const deps = DEPENDENCY_FIELDS.flatMap((field) => Object.keys(manifest[field] ?? {})).filter((dep) => byName.has(dep));
    for (const dep of [...new Set(deps)].sort()) visit(dep, [...path, name]);
    state.set(name, 'done');
    order.push(name);
  };
  for (const name of [...byName.keys()].sort()) visit(name, []);
  return order;
}

/** The npm dist-tag for a release: prereleases go to `next`, so `npm install` never picks one. */
export function distTag(version) {
  return isPrerelease(version) ? 'next' : 'latest';
}

/** Lines of `git status --porcelain` other than a change to CHANGELOG.md, which is written before a release. */
export function changesOtherThanChangelog(porcelain) {
  return porcelain.split('\n').filter((line) => line.trim() && line.slice(3) !== 'CHANGELOG.md');
}

/** Reads a `sha256sum` file into a map from file name to hash. */
export function parseChecksums(text) {
  const sums = new Map();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line.trimEnd());
    if (!match) throw new Error(`SHA256SUMS has a line that isn't "<sha256>  <file>": ${line}`);
    sums.set(match[2], match[1]);
  }
  return sums;
}

/** Reads publish-order.txt (`<file> <name> <version>` per line); all versions must be equal. */
export function parsePublishOrder(text) {
  const entries = text
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      const parts = line.trim().split(/\s+/);
      if (parts.length !== 3 || !parseVersion(parts[2]) || !parts[0].endsWith('.tgz')) throw new Error(`publish-order.txt has a line that isn't "<file>.tgz <name> <version>": ${line}`);
      return { file: parts[0], name: parts[1], version: parts[2] };
    });
  if (entries.length === 0) throw new Error('publish-order.txt is empty');
  const versions = new Set(entries.map((e) => e.version));
  if (versions.size !== 1) throw new Error(`publish-order.txt has different versions: ${[...versions].join(', ')}`);
  return entries;
}

/** Problems with releasing `tag`: it must be `v` plus the packages' one version, with a changelog entry. */
export function tagProblems(tag, versions, changelog) {
  const problems = [];
  const distinct = [...new Set(Object.values(versions))];
  if (distinct.length !== 1) problems.push(`the packages have different versions: ${Object.entries(versions).map(([n, v]) => `${n}@${v}`).join(', ')}`);
  const version = distinct[0];
  if (tag !== `v${version}`) problems.push(`tag "${tag}" does not match the packages' version ${version} (expected v${version})`);
  if (!changelogVersions(changelog).some((s) => s.name === version)) problems.push(`CHANGELOG.md has no entry for ${version}`);
  problems.push(...changelogProblems(changelog));
  return problems;
}

const root = resolve(fileURLToPath(import.meta.url), '../..');

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function workspaces() {
  const patterns = readJson(join(root, 'package.json')).workspaces ?? [];
  const found = [];
  for (const pattern of patterns) {
    if (!pattern.endsWith('/*') || pattern.slice(0, -2).includes('*')) throw new Error(`unsupported workspace pattern ${pattern}`);
    const parent = pattern.slice(0, -2);
    if (!existsSync(join(root, parent))) continue;
    for (const entry of readdirSync(join(root, parent), { withFileTypes: true })) {
      const file = join(root, parent, entry.name, 'package.json');
      if (entry.isDirectory() && existsSync(file)) found.push({ folder: `${parent}/${entry.name}`, file, manifest: readJson(file) });
    }
  }
  return found;
}

const published = () => workspaces().filter((w) => w.folder.startsWith('packages/') && !w.manifest.private);

function repoUrl() {
  const { repository } = readJson(join(root, 'package.json'));
  return String(repository?.url ?? repository).replace(/^git\+/, '').replace(/\.git$/, '');
}

function git(...args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (result.error) throw result.error;
  return result;
}

function fail(message) {
  console.error(`release: ${message}`);
  process.exit(1);
}

// Without a shell: on Windows `npm` is a .cmd file, which spawnSync can only start through one.
function npm(args, options = {}) {
  const base = { cwd: root, encoding: 'utf8', ...options };
  if (process.platform !== 'win32') return spawnSync('npm', args, base);
  const fromNpm = /npm-cli\.[cm]?js$/.test(process.env.npm_execpath ?? '') ? process.env.npm_execpath : undefined;
  const cli = fromNpm ?? join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  if (!existsSync(cli)) fail(`cannot find npm next to Node (${cli}); run this through "npm run" instead`);
  return spawnSync(process.execPath, [cli, ...args], base);
}

function localDate() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function setVersion(version, date) {
  if (/^v\d/.test(version) && parseVersion(version.slice(1))) fail(`leave out the v: npm run release:version -- ${version.slice(1)}`);
  if (!parseVersion(version)) fail(`"${version}" is not a valid version, for example 0.2.0 or 0.2.0-beta.1`);
  const status = git('status', '--porcelain');
  if (status.status !== 0) fail(`git status failed: ${status.stderr.trim()}`);
  const other = changesOtherThanChangelog(status.stdout);
  if (other.length) fail(`the working tree has changes other than CHANGELOG.md; commit or remove them first:\n${other.join('\n')}`);
  if (git('rev-parse', '-q', '--verify', `refs/tags/v${version}`).status === 0) fail(`tag v${version} already exists`);

  const packages = published();
  const versions = [...new Set(packages.map((p) => p.manifest.version))];
  if (versions.length !== 1) fail(`the packages have different versions (${versions.join(', ')}); fix that by hand first`);
  const current = versions[0];
  const changelogPath = join(root, 'CHANGELOG.md');
  const changelog = readFileSync(changelogPath, 'utf8');
  const order = compareVersions(version, current);
  if (order < 0) fail(`${version} is lower than the current version ${current}`);
  if (order === 0 && changelogVersions(changelog).some((s) => s.name === current)) fail(`${version} is already released; choose a higher version`);

  let newChangelog;
  try {
    newChangelog = releaseChangelog(changelog, version, date, repoUrl());
  } catch (error) {
    fail(error.message);
  }

  const names = new Set(packages.map((p) => p.manifest.name));
  for (const workspace of workspaces()) {
    const updated = withVersion(workspace.manifest, version, names, names.has(workspace.manifest.name) && !workspace.manifest.private);
    if (JSON.stringify(updated) !== JSON.stringify(workspace.manifest)) writeJson(workspace.file, updated);
  }
  const lockPath = join(root, 'package-lock.json');
  writeJson(lockPath, lockWithVersion(readJson(lockPath), version, names, new Set(packages.map((p) => p.folder))));
  writeFileSync(changelogPath, newChangelog);

  const tag = `v${version}`;
  const what =
    current === version
      ? `Only CHANGELOG.md changed (the packages already have ${version}); it now has ${version} dated ${date}.`
      : `Version ${version} set in ${packages.length} packages (${current} before), package-lock.json and CHANGELOG.md (dated ${date}).`;
  console.log(`${what}
Nothing is committed. Next:

  npm ci && npm run typecheck && npm test
  git switch -c release-${version}
  git commit -am "Release ${version}"
  # open a pull request, check the CHANGELOG.md diff, merge it into main; then:
  git switch main && git pull
  git tag -a ${tag} -m "Release ${version}"
  git push origin ${tag}

The tag starts the release workflow; its publish job waits for approval in the "npm" environment.`);
}

function checkTag(tag) {
  const versions = Object.fromEntries(published().map((p) => [p.manifest.name, p.manifest.version]));
  const problems = tagProblems(tag, versions, readFileSync(join(root, 'CHANGELOG.md'), 'utf8'));
  if (problems.length) fail(`cannot release ${tag}:\n- ${problems.join('\n- ')}`);
  console.log(tag.slice(1));
}

function printDistTag(version) {
  if (!parseVersion(version)) fail(`"${version}" is not a valid version`);
  console.log(distTag(version));
}

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

function pack(out) {
  const destination = resolve(out);
  mkdirSync(destination, { recursive: true });
  const packages = published();
  const result = npm(['pack', '--json', '--pack-destination', destination, ...packages.map((p) => `--workspace=${p.manifest.name}`)], { maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) fail(`npm pack failed:\n${result.stderr}`);
  const packed = Object.values(JSON.parse(result.stdout));
  const files = new Map(packed.map((p) => [p.name, p]));
  const lines = publishOrder(packages.map((p) => p.manifest)).map((name) => {
    const entry = files.get(name);
    if (!entry) fail(`npm pack did not report ${name}`);
    return `${entry.filename} ${entry.name} ${entry.version}`;
  });
  writeFileSync(join(destination, 'publish-order.txt'), `${lines.join('\n')}\n`);
  const sums = [...files.values()].map((p) => `${sha256(join(destination, p.filename))}  ${p.filename}`).sort((a, b) => a.slice(66).localeCompare(b.slice(66)));
  writeFileSync(join(destination, 'SHA256SUMS'), `${sums.join('\n')}\n`);
  console.log(lines.join('\n'));
}

function publish(folder, dryRun) {
  const dir = resolve(folder);
  for (const file of ['SHA256SUMS', 'publish-order.txt']) if (!existsSync(join(dir, file))) fail(`${join(dir, file)} is missing; give the folder with the unpacked "packages" download`);
  let sums;
  let entries;
  try {
    sums = parseChecksums(readFileSync(join(dir, 'SHA256SUMS'), 'utf8'));
    entries = parsePublishOrder(readFileSync(join(dir, 'publish-order.txt'), 'utf8'));
  } catch (error) {
    fail(error.message);
  }
  for (const { file } of entries) {
    if (!sums.has(file)) fail(`${file} is not listed in SHA256SUMS`);
    if (!existsSync(join(dir, file))) fail(`${file} is missing: the download is incomplete`);
    if (sha256(join(dir, file)) !== sums.get(file)) fail(`${file} doesn't match its checksum: the download is incomplete or changed; download it again`);
  }
  if (!dryRun) {
    const who = npm(['whoami']);
    if (who.status !== 0) fail('npm does not know who you are: run npm login first');
    console.log(`Publishing as ${who.stdout.trim()}`);
  }
  const version = entries[0].version;
  const tag = distTag(version);
  for (const { file, name } of entries) {
    const existing = npm(['view', `${name}@${version}`, 'version']);
    if (existing.status === 0 && existing.stdout.trim() === version) {
      console.log(`${name}@${version} is already on npm, skipped`);
      continue;
    }
    const args = ['publish', join(dir, file), '--access', 'public', '--tag', tag, ...(dryRun ? ['--dry-run'] : [])];
    const result = npm(args, { stdio: 'inherit' });
    if (result.status !== 0) fail(`publishing ${name}@${version} failed; fix the cause and run this again: it skips what is already on npm`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, value, ...rest] = process.argv.slice(2);
  const dateIndex = rest.indexOf('--date');
  const date = dateIndex >= 0 ? rest[dateIndex + 1] : localDate();
  if (dateIndex >= 0 && (!date || date.startsWith('--'))) fail('--date needs a value like 2027-01-31');
  if (command === 'version' && value) setVersion(value, date);
  else if (command === 'check-tag' && value) checkTag(value);
  else if (command === 'dist-tag' && value) printDistTag(value);
  else if (command === 'pack' && value) pack(value);
  else if (command === 'publish' && value) publish(value, rest.includes('--dry-run'));
  else {
    fail(`usage:
  npm run release:version -- <version> [--date YYYY-MM-DD]
  node scripts/release.mjs publish <folder> [--dry-run]
  node scripts/release.mjs check-tag <tag> | dist-tag <version> | pack <folder>`);
  }
}
