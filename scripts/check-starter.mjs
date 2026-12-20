// Compares the notes example and the Cloudflare configuration of this repository with a checkout of
// the starter (github.com/UseHousekey/housekey-starter), where owners get their own copy of them.
//
//   npm run check:starter -- <starter folder>      (or set HOUSEKEY_STARTER)
//
// Intended differences are ignored: the package names and descriptions, which are the owner's in the
// starter (also where src/modules.ts imports the notes module), and the "extends" line of a
// tsconfig.json, whose path depends on the folder depth.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Folders of this repository and where the same files live in the starter. */
export const PAIRS = [
  ['examples/apps/notes', 'apps/notes'],
  ['examples/modules/notes', 'modules/notes'],
  ['wrangler.jsonc', 'wrangler.jsonc'],
  ['.dev.vars.example', '.dev.vars.example'],
  ['src/worker.ts', 'src/worker.ts'],
  ['src/server.ts', 'src/server.ts'],
  ['src/modules.ts', 'src/modules.ts'],
];

const SKIPPED = new Set(['node_modules', 'dist', '.wrangler', '.vite']);

function listFiles(base) {
  if (!existsSync(base)) return [];
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIPPED.has(entry.name) || entry.name.endsWith('.tsbuildinfo')) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else out.push(relative(base, path).replaceAll('\\', '/'));
    }
  };
  walk(base);
  return out.sort();
}

/** The file's content with the intended differences taken out. */
export function normalise(name, content) {
  if (content.includes('\0')) return content;
  const text = content.replace(/\r\n/g, '\n');
  if (name.endsWith('package.json')) {
    const { name: _name, description: _description, ...rest } = JSON.parse(text);
    return JSON.stringify(rest, null, 2);
  }
  if (name.endsWith('tsconfig.json')) return text.replace(/^\s*"extends":.*$/m, '');
  if (name === 'src/modules.ts') return text.replaceAll("'@housekey/example-notes-module'", "'notes-module'");
  return text;
}

/** Differences between this repository's files and the starter's, one line each; empty when they match. */
export function compareStarter(frameworkRoot, starterRoot) {
  const problems = [];
  for (const [ours, theirs] of PAIRS) {
    const a = join(frameworkRoot, ours);
    const b = join(starterRoot, theirs);
    const single = existsSync(a) ? statSync(a).isFile() : !existsSync(b) || statSync(b).isFile();
    const files = single ? [''] : [...new Set([...listFiles(a), ...listFiles(b)])].sort();
    for (const file of files) {
      const left = join(a, file);
      const right = join(b, file);
      const label = file ? `${theirs}/${file}` : theirs;
      if (!existsSync(right)) problems.push(`${label}: missing in the starter`);
      else if (!existsSync(left)) problems.push(`${label}: only in the starter (not in ${ours})`);
      else if (normalise(label, readFileSync(left, 'latin1')) !== normalise(label, readFileSync(right, 'latin1'))) problems.push(`${label}: differs from ${file ? `${ours}/${file}` : ours}`);
    }
  }
  return [...problems, ...manifestProblems(frameworkRoot, starterRoot)];
}

const readJson = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {});

/** What the starter's package.json must keep: the Deploy form text, the build order and the Node version. */
function manifestProblems(frameworkRoot, starterRoot) {
  const starter = readJson(join(starterRoot, 'package.json'));
  const framework = readJson(join(frameworkRoot, 'package.json'));
  const scripts = starter.scripts ?? {};
  const problems = [];
  const description = starter.cloudflare?.bindings?.SETUP_CODE?.description;
  if (typeof description !== 'string' || !/random code of 16 or more characters/.test(description) || !/shorter than 12 characters/.test(description)) {
    problems.push('package.json: cloudflare.bindings.SETUP_CODE.description must tell the Deploy to Cloudflare form what .dev.vars.example says about SETUP_CODE');
  }
  if (!/housekey-build check-size$/.test(scripts.build ?? '')) problems.push('package.json: scripts.build must end with housekey-build check-size');
  for (const name of ['dev', 'deploy']) if (!(scripts[name] ?? '').startsWith('npm run build && ')) problems.push(`package.json: scripts.${name} must start with npm run build &&`);
  if (!(scripts.test ?? '').includes('--passWithNoTests')) problems.push('package.json: scripts.test must pass with no test files (--passWithNoTests)');
  if (starter.engines?.node !== framework.engines?.node) problems.push(`package.json: engines.node must be ${framework.engines?.node}`);
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const starter = process.argv[2] ?? process.env.HOUSEKEY_STARTER;
  if (!starter) {
    console.error('usage: npm run check:starter -- <starter folder> (or set HOUSEKEY_STARTER)');
    process.exit(2);
  }
  if (!existsSync(join(starter, 'package.json'))) {
    console.error(`check-starter: no package.json in ${resolve(starter)}; pass the folder of a starter checkout`);
    process.exit(2);
  }
  const problems = compareStarter(resolve(fileURLToPath(import.meta.url), '../..'), resolve(starter));
  if (problems.length > 0) {
    console.error(`check-starter: the starter differs from this repository:\n${problems.map((p) => `  ${p}`).join('\n')}`);
    console.error('Change both the same way, so owners who start from the starter get what this repository tests.');
    process.exit(1);
  }
  console.log('check-starter: the starter matches the notes example, the entries and wrangler.jsonc');
}
