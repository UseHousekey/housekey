import { CreateError } from './errors.js';
import { LIMITS } from './tar.js';

const HOST = 'codeload.github.com';
const REGISTRY = 'registry.npmjs.org';
const REDIRECTS = [301, 302, 303, 307, 308];

/** A repository whose archives may be downloaded, and how messages name what it holds. */
export interface Source {
  /** `owner/name` on GitHub. */
  repository: string;
  /** Lower case with its article, as it reads mid-sentence: "the starter", "the Home Assistant template". */
  label: string;
  /** Where else to get it, a clause starting with "or": "or use --template with a copy of the starter". */
  instead: string;
}

export const STARTER: Source = { repository: 'UseHousekey/housekey-starter', label: 'the starter', instead: 'or use --template with a copy of the starter' };

/** A repository's archive on GitHub at a tag (`v0.1.0`) or branch (`main`). */
export function archiveUrl(ref: { tag: string } | { branch: string }, source: Source = STARTER): string {
  const path = 'tag' in ref ? `refs/tags/${ref.tag}` : `refs/heads/${ref.branch}`;
  return `https://codeload.github.com/${source.repository}/tar.gz/${path}`;
}

export class NotFound extends Error {}

/** The text with its first letter in upper case, for a label at the start of a sentence. */
export const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * Only HTTPS to codeload.github.com and only the source's own archives, also after a redirect, so a
 * renamed or transferred repository can never be served in its place.
 */
export function checkUrl(url: URL, source: Source = STARTER): void {
  const path = url.pathname.toLowerCase();
  // An encoded slash, backslash or dot could step out of the repository's path on a server that decodes it.
  if (/%(?:2f|5c|2e)/.test(path) || url.protocol !== 'https:' || url.hostname !== HOST || url.port !== '' || url.username !== '' || url.password !== '' || !path.startsWith(`/${source.repository.toLowerCase()}/`)) {
    throw new CreateError(`Refusing to download from ${url.origin}${url.pathname}: ${source.label} only comes from codeload.github.com/${source.repository} over HTTPS.`);
  }
}

function proxyHint(env: NodeJS.ProcessEnv): string {
  return env.HTTPS_PROXY || env.https_proxy ? ' Behind a proxy, run it with NODE_USE_ENV_PROXY=1 set (Node 22.21 or later).' : '';
}

function networkMessage(error: unknown): string {
  const cause = (error as { cause?: { code?: string; message?: string } }).cause;
  if ((error as Error).name === 'TimeoutError') return 'the download took too long';
  return cause?.code ?? cause?.message ?? (error as Error).message;
}

async function readBody(body: ReadableStream<Uint8Array>, maxBytes: number, tooLarge: string, brokeOff: string, env: NodeJS.ProcessEnv): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of body) {
      size += chunk.length;
      if (size > maxBytes) throw new CreateError(tooLarge);
      chunks.push(Buffer.from(chunk));
    }
  } catch (error) {
    if (error instanceof CreateError) throw error;
    throw new CreateError(`${brokeOff} (${networkMessage(error)}). Try again.${proxyHint(env)}`);
  }
  return Buffer.concat(chunks);
}

/**
 * Downloads `url` into memory, following at most three redirects within the source's archives, and stops past the
 * size limit. A 404 throws `NotFound`; no connection or another status throws a `CreateError`.
 */
export async function download(url: string, fetchImpl: typeof fetch = fetch, maxBytes = LIMITS.maxArchiveBytes, env: NodeJS.ProcessEnv = process.env, source: Source = STARTER): Promise<Buffer> {
  let current = new URL(url);
  const tooLarge = `${capital(source.label)} archive is larger than ${maxBytes / 1024 / 1024} MiB, more than a Housekey instance should be.`;
  for (let redirects = 0; ; redirects++) {
    checkUrl(current, source);
    let response: Response;
    try {
      response = await fetchImpl(current, { redirect: 'manual', signal: AbortSignal.timeout(120_000), headers: { 'User-Agent': 'housekey-create' } });
    } catch (error) {
      throw new CreateError(`Could not reach GitHub to download ${source.label} (${networkMessage(error)}). Check your internet connection and try again, ${source.instead}.${proxyHint(env)}`);
    }
    if (REDIRECTS.includes(response.status)) {
      const location = response.headers.get('location');
      if (!location || redirects >= 3) throw new CreateError(`GitHub sent too many redirects for ${url}.`);
      current = new URL(location, current);
      continue;
    }
    if (response.status === 404) throw new NotFound(current.href);
    if (!response.ok || !response.body) throw new CreateError(`GitHub answered ${response.status} for ${current.href}. Try again later.`);
    if (Number(response.headers.get('content-length')) > maxBytes) throw new CreateError(tooLarge);
    return readBody(response.body, maxBytes, tooLarge, `The download of ${source.label} broke off`, env);
  }
}

/** The npm registry's address for a package's metadata; a scoped name keeps its `/` encoded, as npm sends it. */
export function registryUrl(packageName: string): string {
  return `https://${REGISTRY}/${packageName.replace('/', '%2f')}`;
}

const SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;

/** The `latest` dist-tag from the registry's answer, which must be a semantic version: it becomes part of a URL. */
export function latestVersion(body: string, packageName: string): string {
  let latest: unknown;
  try {
    latest = (JSON.parse(body) as { 'dist-tags'?: { latest?: unknown } } | null)?.['dist-tags']?.latest;
  } catch {
    throw new CreateError(`The npm registry sent an answer for ${packageName} that is not JSON. Try again later.`);
  }
  if (latest === undefined) throw new CreateError(`The npm registry lists no released version of ${packageName}. Try again later.`);
  if (typeof latest !== 'string' || latest.length > 256 || !SEMVER.test(latest)) throw new CreateError(`The npm registry gives a latest version of ${packageName} that is not a version number.`);
  return latest;
}

/** A note when npm is set up to use another registry, which this tool doesn't follow. */
function mirrorHint(env: NodeJS.ProcessEnv): string {
  const configured = env.npm_config_registry;
  if (!configured) return '';
  const host = URL.canParse(configured) ? new URL(configured).hostname : undefined;
  return host === REGISTRY ? '' : ` This tool always asks ${REGISTRY}, not the registry set in your npm configuration.`;
}

/**
 * Asks registry.npmjs.org for a package's latest version. No redirects are followed. `instead` ("or …") ends the
 * message when the package is not there.
 */
export async function fetchLatestVersion(packageName: string, fetchImpl: typeof fetch = fetch, env: NodeJS.ProcessEnv = process.env, instead = '', maxBytes = LIMITS.maxArchiveBytes): Promise<string> {
  const url = new URL(registryUrl(packageName));
  if (url.protocol !== 'https:' || url.hostname !== REGISTRY || url.port !== '') throw new CreateError(`Refusing to ask ${url.origin} for ${packageName}: versions only come from ${REGISTRY}.`);
  let response: Response;
  try {
    response = await fetchImpl(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(60_000),
      // The short form npm itself asks for: dist-tags without every version's README.
      headers: { 'User-Agent': 'housekey-create', Accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8' },
    });
  } catch (error) {
    throw new CreateError(`Could not reach the npm registry to find the latest ${packageName} (${networkMessage(error)}). Check your internet connection and try again.${proxyHint(env)}${mirrorHint(env)}`);
  }
  if (response.status === 404) throw new CreateError(`${packageName} is not on npm yet, so this template has no release. Try again later${instead ? `, ${instead}` : ''}.`);
  if (!response.ok || !response.body) throw new CreateError(`The npm registry answered ${response.status} for ${packageName}. Try again later.`);
  const body = await readBody(response.body, maxBytes, `The npm registry's answer for ${packageName} is larger than ${maxBytes / 1024 / 1024} MiB.`, `The answer of the npm registry broke off`, env);
  return latestVersion(body.toString('utf8'), packageName);
}
