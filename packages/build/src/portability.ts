import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { build as esbuild, type Message, type Plugin } from 'esbuild';
import { BuildError } from './errors.js';

/** An import found in the checked code. */
export interface FoundImport {
  /** The importing file, relative to the root, with `/` separators. */
  file: string;
  specifier: string;
}

/** Something that kept part of the code from being checked, such as an import that doesn't resolve. */
export interface CheckProblem {
  /** `file:line`, relative to the root, when esbuild knows it. */
  location: string | null;
  text: string;
  /** A file type no bundler can load (a module importing `.sql`), which also breaks the real build. */
  unloadable: boolean;
}

export interface PortabilityResult {
  /** Imports that tie code to one platform. */
  platform: FoundImport[];
  /** Imports of the core's entry points for the other Housekey packages, which may change in any release. */
  internal: FoundImport[];
  problems: CheckProblem[];
}

export interface PortabilityOptions {
  /** Folder that entries and reported paths are relative to. */
  root: string;
  /** Files, or package folders, to start from; everything they import is checked too, npm packages included. */
  entries: readonly string[];
  /**
   * The entries are an instance's `src/worker.ts` and `src/server.ts`: those two files may import
   * their adapter and anything else of their platform, only what they load is checked.
   */
  instanceEntries?: boolean;
}

// An instance may have only one of them, for one platform.
const INSTANCE_ENTRIES = ['src/worker.ts', 'src/server.ts'];

const NODE_BUILTINS = new Set(builtinModules.map((name) => name.split('/')[0]!));
const PLATFORM_IMPORT =
  /^(?:cloudflare:|node:|@cloudflare\/|wrangler$|drizzle-orm\/(?:d1|better-sqlite3|libsql|bun-sqlite)(?:\/|$)|@housekey\/(?:cloudflare|node)$|@housekey\/core\/drivers$)/;
const PUBLIC_CORE = /^@housekey\/core(?:\/drizzle(?:\/sqlite-core)?)?$/;
const RESOLVING = Symbol('resolving');

function collector(root: string, exempt: ReadonlySet<string>, result: PortabilityResult): Plugin {
  const seen = new Set<string>();
  const add = (list: FoundImport[], importer: string, specifier: string) => {
    const file = relative(root, importer).replaceAll('\\', '/');
    if (seen.has(`${file}\0${specifier}`)) return;
    seen.add(`${file}\0${specifier}`);
    list.push({ file, specifier });
  };
  return {
    name: 'housekey-portability',
    setup(build) {
      build.onResolve({ filter: /.*/ }, async (args) => {
        if (args.kind === 'entry-point' || args.pluginData === RESOLVING) return undefined;
        const external = { path: args.path, external: true };
        const exempted = exempt.has(args.importer);
        // The build writes this registry; it is not module code, and it doesn't exist before the first build.
        if (exempted && /^\.\/generated\//.test(args.path)) return external;
        let platform = PLATFORM_IMPORT.test(args.path);
        if (!platform && /^@housekey\/core(?:\/|$)/.test(args.path)) {
          // The framework's own packages use the other entry points; they are not the module's code.
          if (!exempted && !PUBLIC_CORE.test(args.path) && !/[\\/]node_modules[\\/]@housekey[\\/]/.test(args.importer)) add(result.internal, args.importer, args.path);
          return external;
        }
        if (!platform && NODE_BUILTINS.has(args.path.split('/')[0]!)) {
          // An npm package may carry the name of a built-in (`events`, `buffer`) or replace it for browsers.
          const { kind, importer, resolveDir, namespace } = args;
          platform = (await build.resolve(args.path, { kind, importer, resolveDir, namespace, pluginData: RESOLVING })).errors.length > 0;
        }
        if (!platform) return undefined;
        if (!exempted) add(result.platform, args.importer, args.path);
        return external;
      });
    },
  };
}

/** A file, or a package folder through its `package.json` (`exports["."]`, else `main`). */
function entryFile(root: string, entry: string): string {
  const path = resolve(root, entry);
  if (!existsSync(path)) throw new BuildError(`${entry} not found`);
  if (!statSync(path).isDirectory()) return realpathSync(path);
  const manifest = join(path, 'package.json');
  if (!existsSync(manifest)) throw new BuildError(`${entry} is a folder without a package.json; name the module's entry file`);
  const { exports, main } = JSON.parse(readFileSync(manifest, 'utf8')) as { exports?: unknown; main?: unknown };
  let target: unknown = exports && typeof exports === 'object' && '.' in exports ? (exports as Record<string, unknown>)['.'] : exports;
  while (target && typeof target === 'object' && !Array.isArray(target)) {
    const conditions = target as Record<string, unknown>;
    target = conditions.workerd ?? conditions.worker ?? conditions.browser ?? conditions.import ?? conditions.default;
  }
  target ??= main;
  if (typeof target !== 'string') throw new BuildError(`${entry}/package.json names no entry file (exports or main); name the module's entry file`);
  return entryFile(root, join(entry, target));
}

function problem(root: string, message: Message): CheckProblem {
  const where = message.location;
  return {
    location: where ? `${relative(root, resolve(root, where.file)).replaceAll('\\', '/')}:${where.line}` : null,
    text: message.text,
    unloadable: /No loader is configured/.test(message.text),
  };
}

/**
 * Follows the imports of the given files as a bundler does and finds imports of Cloudflare
 * (`cloudflare:*`, `@cloudflare/*`), Node built-ins, platform database drivers and the core's
 * internal entry points. Type-only imports, comments and files that are never loaded (tests) don't
 * count. What kept part of the code from being checked is returned as problems.
 */
export async function findPlatformImports({ root, entries, instanceEntries = false }: PortabilityOptions): Promise<PortabilityResult> {
  const result: PortabilityResult = { platform: [], internal: [], problems: [] };
  if (entries.length === 0) return result;
  const base = realpathSync(root);
  const files = entries.map((entry) => entryFile(base, entry));
  try {
    await esbuild({
      absWorkingDir: base,
      entryPoints: files,
      outdir: join(base, 'unused'),
      bundle: true,
      write: false,
      format: 'esm',
      // How wrangler picks the files of a package that has different ones per platform.
      platform: 'browser',
      conditions: ['workerd', 'worker', 'browser'],
      logLevel: 'silent',
      plugins: [collector(base, new Set(instanceEntries ? files : []), result)],
    });
  } catch (err) {
    const errors = (err as { errors?: Message[] }).errors;
    if (!Array.isArray(errors)) throw err;
    result.problems = errors.map((message) => problem(base, message));
  }
  const order = (a: FoundImport, b: FoundImport) => (a.file + a.specifier < b.file + b.specifier ? -1 : 1);
  result.platform.sort(order);
  result.internal.sort(order);
  return result;
}

/** The instance's entry files that exist. */
export function instanceEntryFiles(root: string): string[] {
  return INSTANCE_ENTRIES.filter((entry) => existsSync(join(root, entry)));
}

/** One message for the deployer that names every file and import. */
export function describePlatformImports(imports: readonly FoundImport[]): string {
  return [
    'modules must run on both Cloudflare and Node, so they can only use web-standard APIs (fetch, crypto, URL, …):',
    ...imports.map(({ file, specifier }) => `  ${file} imports "${specifier}"`),
  ].join('\n');
}

export function describeInternalImports(imports: readonly FoundImport[]): string {
  return [
    'modules should import only @housekey/core and @housekey/core/drizzle; the core\'s other entry points may change in any release:',
    ...imports.map(({ file, specifier }) => `  ${file} imports "${specifier}"`),
  ].join('\n');
}

export function describeProblems(problems: readonly CheckProblem[]): string {
  return problems.map(({ location, text }) => `  ${location ? `${location}: ` : ''}${text}`).join('\n');
}

export interface ModuleCheck {
  /** Stops the build. */
  errors: string[];
  warnings: string[];
}

/**
 * The module check of a build or of `check-modules`. With the instance's entry files, imports that
 * don't resolve yet (the registry before the first build) and syntax errors are only warnings: the
 * bundler reports them anyway. With files a module repository names, nothing may stay unchecked.
 */
export async function checkModules(root: string, entries: readonly string[], ofInstance: boolean): Promise<ModuleCheck> {
  const { platform, internal, problems } = await findPlatformImports({ root, entries, instanceEntries: ofInstance });
  const errors: string[] = [];
  const warnings: string[] = [];
  if (platform.length > 0) errors.push(describePlatformImports(platform));
  if (internal.length > 0) warnings.push(describeInternalImports(internal));
  const fatal = ofInstance ? problems.filter((p) => p.unloadable) : problems;
  const minor = problems.filter((p) => !fatal.includes(p));
  if (fatal.length > 0) errors.push(`could not check the modules:\n${describeProblems(fatal)}`);
  if (minor.length > 0) warnings.push(`parts of the modules could not be checked:\n${describeProblems(minor)}`);
  return { errors, warnings };
}
