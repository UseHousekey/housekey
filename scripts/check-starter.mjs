// Compares the Cloudflare configuration and the entry files of this repository with a checkout of the
// starter (github.com/UseHousekey/housekey-starter), where owners get their own copy of them, and
// checks what the starter's package.json must keep. The starter's apps and modules are its own: its
// example app lives only there, and src/modules.ts lists the starter's modules, not this repository's.
//
//   npm run check:starter -- <starter folder>      (or set HOUSEKEY_STARTER)
//
// Line endings are the only intended difference in the compared files.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Files of this repository that the starter must hold unchanged. */
export const FILES = ['wrangler.jsonc', '.dev.vars.example', 'src/worker.ts', 'src/server.ts'];

/** The file's content with the intended differences taken out. */
export function normalise(content) {
  return content.replace(/\r\n/g, '\n');
}

/** Differences between this repository's files and the starter's, one line each; empty when they match. */
export function compareStarter(frameworkRoot, starterRoot) {
  const problems = [];
  for (const file of FILES) {
    const ours = join(frameworkRoot, file);
    const theirs = join(starterRoot, file);
    if (!existsSync(theirs)) problems.push(`${file}: missing in the starter`);
    else if (normalise(readFileSync(ours, 'utf8')) !== normalise(readFileSync(theirs, 'utf8'))) problems.push(`${file}: differs from this repository's`);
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
  console.log(`check-starter: the starter's ${FILES.join(', ')} match this repository, and its package.json keeps what it must`);
}
