// Installs the packages of this repository into a copy of the starter, the way an owner gets them,
// and checks that the copy works: install, type check, tests, both builds, the end-to-end tests on
// wrangler dev and on Node, the Docker image, and an update to a next version with the data kept.
//
//   npm run test:starter -- [<starter folder or git URL>] [--skip-docker] [--packs <folder>] [--allow-drift] [--keep]
//
// The starter defaults to HOUSEKEY_STARTER, then to ../housekey-starter. Only its tracked files are
// used, and the copy is made by the packed @housekey/create. The packages come from a registry this
// script serves on the loopback address for the @housekey scope only, so npm resolves the starter's
// version ranges and writes its lock file as it would from npmjs.com; everything else comes from the
// usual registry. --packs uses tarballs written earlier by `release.mjs pack` (as the release
// workflow does) instead of building and packing them here. --allow-drift reports a difference between
// the starter's configuration and entry files and this repository's (scripts/check-starter.mjs) as a
// warning: in CI the starter's main can trail a change here until the release it needs.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(fileURLToPath(import.meta.url), '../..');

/** Whether `^x.y.z` (the form the starter's package.json uses) allows `version`; prereleases never match. */
export function caretAllows(range, version) {
  const r = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(range)?.slice(1).map(Number);
  const v = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)?.slice(1).map(Number);
  if (!r || !v || v[0] !== r[0]) return false;
  if (r[0] > 0) return v[1] > r[1] || (v[1] === r[1] && v[2] >= r[2]);
  if (v[1] !== r[1]) return false;
  return r[1] > 0 ? v[2] >= r[2] : v[2] === r[2];
}

/** The package.json of a repacked next version: its own version and its exact @housekey references moved to `next`. */
export function bumpManifest(manifest, next) {
  const out = { ...manifest, version: next };
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    if (!manifest[field]) continue;
    out[field] = Object.fromEntries(Object.entries(manifest[field]).map(([name, range]) => [name, name.startsWith('@housekey/') && range === manifest.version ? next : range]));
  }
  return out;
}

/**
 * What in an installed lock file could come from anywhere but the registry: `file:` or path
 * dependencies, links other than the instance's own workspaces, and @housekey packages resolved
 * from another registry.
 */
export function lockProblems(lock, registry, workspaces) {
  const problems = [];
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    if (path === '') continue;
    const name = path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);
    if (entry.link) {
      if (!workspaces.includes(entry.resolved)) problems.push(`${path} links to ${entry.resolved}`);
      continue;
    }
    if (!path.includes('node_modules/')) {
      if (!workspaces.includes(path)) problems.push(`${path} is a local package`);
      continue;
    }
    const resolved = String(entry.resolved ?? '');
    if (!/^https?:\/\//.test(resolved)) problems.push(`${path} is resolved from ${resolved || 'nowhere'}`);
    if (name.startsWith('@housekey/') && !resolved.startsWith(registry)) problems.push(`${path} is resolved from ${resolved}, not the test registry`);
  }
  return problems;
}

const sha = (algorithm, data, encoding) => createHash(algorithm).update(data).digest(encoding);

/**
 * An npm registry for the @housekey scope, serving packuments and tarballs from memory on the
 * loopback address; `listenAlso` adds the address Docker's build reaches on Linux.
 */
export function startRegistry() {
  const packages = new Map();
  const tarballs = new Map();
  const handler = (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' });
      return res.end();
    }
    let path;
    try {
      path = decodeURIComponent(new URL(req.url, 'http://registry').pathname);
    } catch {
      res.writeHead(400);
      return res.end();
    }
    const tarball = tarballs.get(path);
    if (tarball) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': tarball.length });
      return res.end(tarball);
    }
    const packument = packages.get(path.slice(1));
    if (!packument) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end('{"error":"not found"}');
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(packument));
  };
  const servers = [createServer(handler)];
  return new Promise((resolveStarted) => {
    servers[0].listen(0, '127.0.0.1', () => {
      const { port } = servers[0].address();
      const url = `http://127.0.0.1:${port}/`;
      resolveStarted({
        url,
        port,
        listenAlso: (host) =>
          new Promise((done, reject) => {
            const extra = createServer(handler);
            extra.once('error', reject);
            extra.listen(port, host, () => done(servers.push(extra)));
          }),
        close: () => Promise.all(servers.map((server) => new Promise((done) => server.close(done)))),
        add(manifest, data) {
          const file = `/${manifest.name}/-/${manifest.name.split('/')[1]}-${manifest.version}.tgz`;
          tarballs.set(file, data);
          const packument = packages.get(manifest.name) ?? { name: manifest.name, 'dist-tags': {}, versions: {}, time: {} };
          packument.versions[manifest.version] = {
            ...manifest,
            _id: `${manifest.name}@${manifest.version}`,
            dist: { tarball: `${url}${file.slice(1)}`, shasum: sha('sha1', data, 'hex'), integrity: `sha512-${sha('sha512', data, 'base64')}` },
          };
          packument['dist-tags'].latest = manifest.version;
          packument.time[manifest.version] = new Date().toISOString();
          packages.set(manifest.name, packument);
        },
      });
    });
  });
}

function log(message) {
  console.log(`\ntest-starter: ${message}`);
}

function fail(message) {
  throw Object.assign(new Error(message), { expected: true });
}

/** npm without a shell; on Windows through its own script, since `npm` is a .cmd file there. */
function npmCommand() {
  const fromNpm = process.env.npm_execpath;
  if (fromNpm && /npm-cli\.[cm]?js$/.test(fromNpm)) return [process.execPath, fromNpm];
  const beside = join(dirname(process.execPath), process.platform === 'win32' ? '' : '../lib', 'node_modules/npm/bin/npm-cli.js');
  if (existsSync(beside)) return [process.execPath, beside];
  return ['npm'];
}

/**
 * Runs a command without blocking: the test registry answers from this process, so npm must never
 * wait on a synchronous spawn.
 */
export function run(command, args, { cwd, env = {}, capture = false, allowFailure = false } = {}) {
  const [file, ...pre] = command === 'npm' ? npmCommand() : [command];
  const shown = `${command} ${args.join(' ')}`;
  console.log(`> ${shown}${cwd ? `   (in ${cwd})` : ''}`);
  const child = spawn(file, [...pre, ...args], {
    cwd,
    env: { ...process.env, npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false', WRANGLER_SEND_METRICS: 'false', ...env },
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'inherit', 'inherit'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (d) => (stdout += d));
  child.stderr?.on('data', (d) => (stderr += d));
  return new Promise((done, reject) => {
    child.on('error', (error) => reject(Object.assign(new Error(`${shown} could not start: ${error.message}`), { expected: true })));
    child.on('close', (status) => {
      if (status !== 0 && !allowFailure) reject(Object.assign(new Error(`${shown} failed (exit ${status})${capture ? `:\n${stdout}\n${stderr}` : ''}`), { expected: true }));
      else done({ status, stdout, stderr });
    });
  });
}

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const writeJson = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
const inside = (parent, child) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);

function parseArgs(argv) {
  const options = { docker: true, keep: false, allowDrift: false, packs: undefined, starter: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--skip-docker') options.docker = false;
    else if (arg === '--keep') options.keep = true;
    else if (arg === '--allow-drift') options.allowDrift = true;
    else if (arg === '--packs') options.packs = argv[++i] ?? fail('--packs needs a folder');
    else if (arg.startsWith('-')) fail(`unknown option ${arg}\nusage: npm run test:starter -- [<starter folder or git URL>] [--skip-docker] [--packs <folder>] [--allow-drift] [--keep]`);
    else if (options.starter) fail('give one starter folder or URL');
    else options.starter = arg;
  }
  options.starter ??= process.env.HOUSEKEY_STARTER || resolve(root, '../housekey-starter');
  return options;
}

/** The starter's tracked files, copied to `target` (a clone first when given a URL). */
async function copyStarter(source, work, target) {
  let folder = source;
  if (/^(?:https:\/\/|git@|ssh:\/\/)/.test(source)) {
    folder = join(work, 'starter-clone');
    await run('git', ['clone', '--quiet', '--depth', '1', source, folder]);
  }
  folder = resolve(folder);
  if (!existsSync(join(folder, 'package.json'))) fail(`no starter in ${folder}: pass the folder of a starter checkout, or set HOUSEKEY_STARTER`);
  const files = (await run('git', ['-C', folder, 'ls-files', '-z'], { capture: true })).stdout.split('\0').filter(Boolean);
  for (const file of files) {
    if (!existsSync(join(folder, file))) continue;
    mkdirSync(dirname(join(target, file)), { recursive: true });
    cpSync(join(folder, file), join(target, file));
  }
  const clean = (await run('git', ['-C', folder, 'status', '--porcelain'], { capture: true })).stdout.trim() === '';
  const untracked = (await run('git', ['-C', folder, 'ls-files', '-z', '--others', '--exclude-standard'], { capture: true })).stdout.split('\0').filter(Boolean);
  const commit = (await run('git', ['-C', folder, 'rev-parse', 'HEAD'], { capture: true })).stdout.trim();
  return { folder, files: files.filter((file) => existsSync(join(folder, file))).sort(), clean, untracked, commit };
}

function listFiles(base) {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else out.push(relative(base, path).split(sep).join('/'));
    }
  };
  walk(base);
  return out.sort();
}

/**
 * Every link in node_modules must stay inside the instance, @housekey packages must be real folders,
 * and no folder above the copy may offer @housekey packages to Node's lookup.
 */
function checkNodeModules(site) {
  const problems = [];
  const walk = (folder) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isSymbolicLink() || (entry.isDirectory() && lstatSync(path).isSymbolicLink())) {
        let target;
        try {
          target = realpathSync(path);
        } catch {
          target = resolve(folder, readlinkSync(path));
        }
        if (!inside(site, target)) problems.push(`${relative(site, path)} links to ${target}`);
        if (relative(site, path).split(sep).includes('@housekey')) problems.push(`${relative(site, path)} is a link, not an installed package`);
      } else if (entry.isDirectory()) {
        if (entry.name.startsWith('@') || entry.name === '.bin') walk(path);
        else if (existsSync(join(path, 'node_modules'))) walk(join(path, 'node_modules'));
      }
    }
  };
  walk(join(site, 'node_modules'));
  for (let folder = dirname(site); folder !== dirname(folder); folder = dirname(folder)) {
    if (existsSync(join(folder, 'node_modules/@housekey'))) problems.push(`${join(folder, 'node_modules/@housekey')} exists above the copy, so Node could load packages from it`);
  }
  return problems;
}

function installedVersions(site) {
  const scope = join(site, 'node_modules/@housekey');
  return Object.fromEntries(readdirSync(scope).map((name) => [`@housekey/${name}`, readJson(join(scope, name, 'package.json')).version]));
}

async function checkInstall(site, registry, version, names) {
  const lock = readJson(join(site, 'package-lock.json'));
  const patterns = (readJson(join(site, 'package.json')).workspaces ?? []).map((pattern) => new RegExp(`^${pattern.replaceAll('.', '\\.').replace('*', '[^/]+')}$`));
  const workspaces = Object.keys(lock.packages).filter((path) => patterns.some((pattern) => pattern.test(path)));
  const problems = [...lockProblems(lock, registry, workspaces), ...checkNodeModules(site)];
  const lockText = readFileSync(join(site, 'package-lock.json'), 'utf8');
  for (const path of [root, root.replaceAll('\\', '/'), root.replaceAll('\\', '\\\\')]) if (lockText.includes(path)) problems.push(`package-lock.json mentions ${path}`);
  const installed = installedVersions(site);
  for (const name of names) if (installed[name] !== version) problems.push(`${name} is ${installed[name] ?? 'not installed'}, expected ${version}`);
  for (const [name, found] of Object.entries(installed)) if (found !== version) problems.push(`${name} is ${found}, expected ${version}`);
  await run('npm', ['ls', '--all'], { cwd: site, capture: true });
  if (problems.length) fail(`the install is not what an owner would get:\n  ${problems.join('\n  ')}`);
  console.log(`install ok: ${Object.keys(installed).length} @housekey packages at ${version}, all from the test registry; ${workspaces.length} workspaces; no links outside the copy`);
}

async function waitFor(url, timeoutMs, check = (res) => res.ok) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (check(await fetch(url))) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  fail(`${url} did not answer within ${timeoutMs / 1000} s`);
}

function stopTree(child) {
  if (child.exitCode !== null || child.pid === undefined) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else child.kill('SIGTERM');
}

async function freePort() {
  const server = createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  await new Promise((r) => server.close(r));
  return port;
}

/** Starts the instance's Node server on `database`, runs `use` against it and stops it. */
async function withNodeServer(site, database, use) {
  const port = await freePort();
  const base = `http://localhost:${port}`;
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'dist/server/server.mjs'], {
    cwd: site,
    env: { ...process.env, HOUSEKEY_INSECURE_LOCAL: '1', PUBLIC_ORIGIN: '', PORT: String(port), DATABASE_PATH: database, LOCALE: 'en', SETUP_CODE: '' },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  try {
    await waitFor(`${base}/api/hk/health`, 30_000);
    return await use(base);
  } finally {
    stopTree(child);
  }
}

async function expectStatus(response, status, what) {
  if (response.status !== status) fail(`${what}: expected ${status}, got ${response.status}: ${(await response.text()).slice(0, 300)}`);
  return response;
}

const KEPT = { thing: 'telescope', light: 'violet' };

/** Joins with an invite link, lights the window in the starter's Full house app and decorates it; returns the session cookie. */
async function writeData(base, invite) {
  await expectStatus(await fetch(invite), 200, 'the invite page');
  const joined = await expectStatus(await fetch(invite, { method: 'POST', redirect: 'manual', headers: { Origin: base } }), 303, 'joining');
  const cookie = joined.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const headers = { Cookie: cookie, Origin: base, 'Content-Type': 'application/json' };
  await expectStatus(await fetch(`${base}/api/house/hello`, { method: 'POST', headers, body: JSON.stringify({ locale: 'en' }) }), 200, 'lighting the window');
  await expectStatus(await fetch(`${base}/api/house/window`, { method: 'PUT', headers, body: JSON.stringify(KEPT) }), 200, 'decorating the window');
  return cookie;
}

async function readData(base, cookie, label) {
  const me = await (await expectStatus(await fetch(`${base}/api/me`, { headers: { Cookie: cookie } }), 200, `${label}: /api/me`)).json();
  const house = await (await expectStatus(await fetch(`${base}/api/house`, { headers: { Cookie: cookie } }), 200, `${label}: /api/house`)).json();
  const alice = house.people?.find((person) => person.id === me.person.id);
  if (me.person.name !== 'Alice' || !alice?.lit || alice.thing !== KEPT.thing || alice.light !== KEPT.light) fail(`${label}: the session or Alice's window is gone (${JSON.stringify({ me, house })})`);
  for (const path of ['/_hk/hk.css', '/apps/full-house/manifest.webmanifest']) await expectStatus(await fetch(`${base}${path}`), 200, `${label}: ${path}`);
}

async function docker(site, work, registry, gateway) {
  log('Docker: build the image, check health, user and a clean stop, and the compose file');
  const context = join(work, 'docker-context');
  cpSync(site, context, { recursive: true, filter: (path) => !/[\\/](?:node_modules|dist|\.wrangler|generated)$/.test(path) });
  // The image's build stage reaches the test registry on the host through Docker's host name for it.
  const dockerRegistry = registry.url.replace('127.0.0.1', 'host.docker.internal');
  for (const file of ['package-lock.json', '.npmrc']) writeFileSync(join(context, file), readFileSync(join(context, file), 'utf8').replaceAll(registry.url, dockerRegistry));
  const tag = `housekey-starter-test:${process.pid}-${Date.now()}`;
  const container = `housekey-starter-test-${process.pid}`;
  const hostGateway = gateway ? ['--add-host', `host.docker.internal:${gateway}`] : [];
  try {
    try {
      await run('docker', ['build', '--pull', ...hostGateway, '-t', tag, context]);
    } catch (error) {
      if (gateway) error.message += `\nThe image's build fetches @housekey packages from this script on ${gateway}:${registry.port}; a firewall that blocks Docker's bridge from the host stops it. Allow that port, or run with --skip-docker.`;
      throw error;
    }
    await run('docker', ['run', '-d', '--name', container, '-e', 'PUBLIC_ORIGIN=https://housekey.example', tag], { capture: true });
    let status = '';
    for (let i = 0; i < 60 && status !== 'healthy'; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      status = (await run('docker', ['inspect', '-f', '{{.State.Health.Status}}', container], { capture: true })).stdout.trim();
      if (status === 'unhealthy') break;
    }
    const logs = await run('docker', ['logs', container], { capture: true });
    if (status !== 'healthy') fail(`the container is ${status || 'not healthy'}:\n${logs.stdout}${logs.stderr}`);
    if (!/setup code/.test(logs.stdout + logs.stderr)) fail(`the container log has no setup code:\n${logs.stdout}${logs.stderr}`);
    const uid = (await run('docker', ['exec', container, 'node', '-e', 'console.log(process.getuid())'], { capture: true })).stdout.trim();
    if (uid === '0' || uid === '') fail(`the server runs as uid ${uid || 'unknown'}, not as a normal user`);
    await run('docker', ['stop', container], { capture: true });
    const exit = (await run('docker', ['inspect', '-f', '{{.State.ExitCode}}', container], { capture: true })).stdout.trim();
    if (exit !== '0') fail(`the container stopped with exit code ${exit}, not 0`);
    await run('docker', ['compose', '-f', 'compose.example.yaml', 'config', '-q'], { cwd: site, env: { HOUSEKEY_DOMAIN: 'housekey.example' } });
    console.log(`Docker ok: healthy, uid ${uid}, exit 0 on stop, compose.example.yaml valid`);
  } finally {
    spawnSync('docker', ['rm', '-f', container], { stdio: 'ignore' });
    spawnSync('docker', ['rmi', '-f', tag], { stdio: 'ignore' });
  }
}

/** Repacks the tarballs listed in `entries` from the folder `packs` as version `next`, the way a release would change them. */
async function packNext(packs, entries, next, work) {
  const { readTarGz, stripTopFolder } = await import(pathToFileURL(join(root, 'packages/create/dist/tar.js')).href);
  const { writeEntries } = await import(pathToFileURL(join(root, 'packages/create/dist/folder.js')).href);
  const out = join(work, `packs-${next}`);
  mkdirSync(out, { recursive: true });
  const repacked = [];
  for (const { file } of entries) {
    const folder = join(work, 'repack', file.replace(/\.tgz$/, ''));
    mkdirSync(folder, { recursive: true });
    writeEntries(folder, stripTopFolder(readTarGz(readFileSync(join(packs, file)))));
    writeJson(join(folder, 'package.json'), bumpManifest(readJson(join(folder, 'package.json')), next));
    const [packed] = JSON.parse((await run('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', out], { cwd: folder, capture: true })).stdout);
    repacked.push({ file: packed.filename, name: packed.name, version: packed.version });
  }
  return { packs: out, entries: repacked };
}

function nextPatch(version) {
  const [major, minor, patch] = version.split(/[.-]/).map(Number);
  return `${major}.${minor}.${patch + 1}`;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.docker && spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { stdio: 'ignore' }).status !== 0) fail('Docker is not available; start it, or run with --skip-docker');
  const started = Date.now();
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'housekey-starter-test-')));
  if (inside(root, work)) fail(`the temporary folder ${work} is inside this repository`);
  const cleanups = [];
  let passed = false;
  let copied = false;
  let starter;
  try {
    log(`working in ${work}`);
    const starterFiles = join(work, 'starter');
    starter = await copyStarter(options.starter, work, starterFiles);
    copied = true;
    log(`starter: ${starter.folder} at ${starter.commit} (${starter.files.length} tracked files${starter.clean ? '' : ', with uncommitted changes'})`);
    if (starter.untracked.length) console.log(`${process.env.GITHUB_ACTIONS ? '::warning::' : ''}${starter.untracked.length} untracked file(s) in the starter are not part of the test, which uses tracked files only: ${starter.untracked.join(', ')}`);
    const drift = await run(process.execPath, [join(root, 'scripts/check-starter.mjs'), starterFiles], { allowFailure: options.allowDrift });
    if (drift.status !== 0) console.log(`${process.env.GITHUB_ACTIONS ? '::warning::' : ''}The starter's configuration differs from this repository's (see above); the test goes on because of --allow-drift.`);

    let packs = options.packs && resolve(options.packs);
    if (!packs) {
      log('building and packing the packages');
      packs = join(work, 'packs');
      await run(process.execPath, [join(root, 'scripts/build-packages.mjs')]);
      await run(process.execPath, [join(root, 'scripts/release.mjs'), 'pack', packs]);
    } else if (!existsSync(join(root, 'packages/create/dist/tar.js'))) {
      await run(process.execPath, [join(root, 'scripts/build-packages.mjs')]);
    }
    const entries = readFileSync(join(packs, 'publish-order.txt'), 'utf8').trim().split('\n').map((line) => {
      const [file, name, version] = line.split(' ');
      return { file, name, version };
    });
    const version = entries[0].version;
    const { readTarGz } = await import(pathToFileURL(join(root, 'packages/create/dist/tar.js')).href);
    const { TEMPLATE_IGNORES } = await import(pathToFileURL(join(root, 'packages/create/dist/folder.js')).href);
    const gitignore = readFileSync(join(starterFiles, '.gitignore'), 'utf8').split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
    const unmirrored = gitignore.filter((line) => !TEMPLATE_IGNORES.includes(line));
    if (unmirrored.length) fail(`@housekey/create's TEMPLATE_IGNORES (packages/create/src/folder.ts) lacks lines of the starter's .gitignore: ${unmirrored.join(', ')}`);
    const manifestOf = (file) => JSON.parse(readTarGz(readFileSync(file)).find((e) => e.path === 'package/package.json').data.toString('utf8'));

    const registry = await startRegistry();
    cleanups.push(() => registry.close());
    // Docker Desktop reaches the host's loopback address; on Linux the build reaches the host only on Docker's bridge.
    let gateway;
    if (options.docker && process.platform === 'linux') {
      gateway = (await run('docker', ['network', 'inspect', 'bridge', '-f', '{{(index .IPAM.Config 0).Gateway}}'], { capture: true })).stdout.trim();
      await registry.listenAlso(gateway);
    }
    for (const { file } of entries) registry.add(manifestOf(join(packs, file)), readFileSync(join(packs, file)));
    const npmrc = `@housekey:registry=${registry.url}\n`;
    log(`test registry on ${registry.url} with ${entries.map((e) => `${e.name}@${e.version}`).join(', ')}`);

    log('creating the instance with the packed @housekey/create, from the starter folder and from a git archive of it');
    writeFileSync(join(work, '.npmrc'), npmrc);
    // A cache of its own, so the test copy of @housekey/create never lands in the npx cache an owner's `npm create` would use.
    // npm reads a project .npmrc only at the project's root, so the scope's registry also goes in the environment.
    const createEnv = { npm_config_cache: join(work, 'npm-cache-create'), npm_config_yes: 'true', 'npm_config_@housekey:registry': registry.url };
    await run('npm', ['create', `@housekey@${version}`, 'site', '--', '--template', starterFiles, '--no-install', '--no-git'], { cwd: work, env: createEnv });
    const site = join(work, 'site');
    const archive = join(work, 'starter.tar.gz');
    await run('git', ['-C', starter.folder, 'archive', '--format=tar.gz', '--prefix=housekey-starter-test/', '-o', archive, 'HEAD']);
    await run('npm', ['create', `@housekey@${version}`, 'from-archive', '--', '--template', archive, '--no-install', '--no-git'], { cwd: work, env: createEnv });
    const fromFolder = listFiles(site);
    const fromArchive = listFiles(join(work, 'from-archive'));
    if (JSON.stringify(fromFolder) !== JSON.stringify(starter.files) || (starter.clean && JSON.stringify(fromArchive) !== JSON.stringify(starter.files))) {
      fail(`the created copies don't hold the starter's files:\n  folder: ${fromFolder.join(' ')}\n  archive: ${fromArchive.join(' ')}\n  starter: ${starter.files.join(' ')}`);
    }
    if (readJson(join(site, 'package.json')).name !== 'site') fail('@housekey/create did not set the package name');

    const manifest = readJson(join(site, 'package.json'));
    const names = [manifest.dependencies, manifest.devDependencies].flatMap((list) => Object.keys(list ?? {})).filter((name) => name.startsWith('@housekey/')).sort();
    const outside = names.filter((name) => !caretAllows((manifest.dependencies?.[name] ?? manifest.devDependencies?.[name]), version));
    if (outside.length) {
      // The starter follows a release once its packages are on npm, so right after a breaking version its ranges lag.
      console.log(`the starter's ranges don't allow ${version} for ${outside.join(', ')}; the copy uses ^${version}, as the starter will after the release`);
      for (const list of [manifest.dependencies, manifest.devDependencies]) for (const name of names) if (list?.[name]) list[name] = `^${version}`;
      writeJson(join(site, 'package.json'), manifest);
    }
    writeFileSync(join(site, '.npmrc'), npmrc);
    // The starter's lock file pins the packages already on npm; the test is about the ones built here.
    rmSync(join(site, 'package-lock.json'), { force: true });

    log(`npm install of ${version}`);
    await run('npm', ['install'], { cwd: site });
    await checkInstall(site, registry.url, version, names);

    log('type check, tests, Cloudflare build and dry-run deploy, Node build');
    await run('npm', ['run', 'typecheck'], { cwd: site });
    await run('npm', ['test'], { cwd: site });
    await run('npm', ['run', 'build'], { cwd: site });
    await run(process.execPath, [join(site, 'node_modules/wrangler/bin/wrangler.js'), 'deploy', '--dry-run'], { cwd: site });
    await run('npm', ['run', 'build:node'], { cwd: site });

    log('end-to-end tests against the copy: wrangler dev, then the Node server');
    const playwright = join(root, 'node_modules/@playwright/test/cli.js');
    await run(process.execPath, [playwright, 'test'], { cwd: root, env: { HK_E2E_INSTANCE: site } });
    await run(process.execPath, [playwright, 'test', '--config', 'playwright.node.config.ts'], { cwd: root, env: { HK_E2E_INSTANCE: site } });

    if (options.docker) await docker(site, work, registry, gateway);
    else log('Docker skipped (--skip-docker)');

    const next = nextPatch(version);
    log(`update: data on ${version}, then npm run update-housekey to ${next}`);
    const database = join(work, 'update.db');
    const links = join(work, 'links.json');
    const cookie = await withNodeServer(site, database, async (base) => {
      await run('npm', ['run', 'seed:local', '--', '--database', database, '--base-url', base, '--out', links], { cwd: site, capture: true });
      const invite = readJson(links).find((link) => link.name === 'Alice').url;
      return writeData(base, invite);
    });
    const repacked = await packNext(packs, entries, next, work);
    for (const { file } of repacked.entries) registry.add(manifestOf(join(repacked.packs, file)), readFileSync(join(repacked.packs, file)));
    const rangesBefore = JSON.stringify([manifest.dependencies, manifest.devDependencies]);
    await run('npm', ['run', 'update-housekey'], { cwd: site });
    const after = readJson(join(site, 'package.json'));
    if (JSON.stringify([after.dependencies, after.devDependencies]) !== rangesBefore) fail('a patch update changed the ranges in package.json');
    await checkInstall(site, registry.url, next, names);
    await run('npm', ['run', 'build'], { cwd: site, capture: true });
    await run('npm', ['run', 'build:node'], { cwd: site, capture: true });
    await withNodeServer(site, database, (base) => readData(base, cookie, `after the update to ${next}`));
    console.log(`update ok: every @housekey package moved from ${version} to ${next}; the session and Alice's lit, decorated window are still there`);

    passed = true;
    log(`passed in ${Math.round((Date.now() - started) / 1000)} s`);
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
    if (process.env.GITHUB_STEP_SUMMARY && starter) {
      writeFileSync(process.env.GITHUB_STEP_SUMMARY, `### Install test\n\nStarter ${options.starter} at commit \`${starter.commit}\`: **${passed ? 'passed' : 'failed'}**\n`, { flag: 'a' });
    }
    if (copied && (options.keep || !passed)) console.log(`test-starter: the copy is kept in ${work}`);
    else {
      try {
        rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
      } catch (error) {
        console.log(`test-starter: could not remove ${work} (${error.message})`);
      }
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`\ntest-starter: ${error.expected ? error.message : error.stack}`);
    process.exit(1);
  });
}
