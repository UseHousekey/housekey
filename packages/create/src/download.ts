import { CreateError } from './errors.js';
import { LIMITS } from './tar.js';

const REPOSITORY = 'UseHousekey/housekey-starter';
const HOST = 'codeload.github.com';

/** The starter's archive on GitHub at a tag (`v0.1.0`) or branch (`main`). */
export function archiveUrl(ref: { tag: string } | { branch: string }): string {
  const path = 'tag' in ref ? `refs/tags/${ref.tag}` : `refs/heads/${ref.branch}`;
  return `https://codeload.github.com/${REPOSITORY}/tar.gz/${path}`;
}

export class NotFound extends Error {}

/**
 * Only HTTPS to codeload.github.com and only the starter's own archives, also after a redirect, so a
 * renamed or transferred repository can never be served in its place.
 */
export function checkUrl(url: URL): void {
  const path = url.pathname.toLowerCase();
  if (url.protocol !== 'https:' || url.hostname !== HOST || url.port !== '' || url.username !== '' || url.password !== '' || !path.startsWith(`/${REPOSITORY.toLowerCase()}/`)) {
    throw new CreateError(`Refusing to download from ${url.origin}${url.pathname}: the starter only comes from codeload.github.com/${REPOSITORY} over HTTPS.`);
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

/**
 * Downloads `url` into memory, following at most three redirects within the starter's archives, and stops past the
 * size limit. A 404 throws `NotFound`; no connection or another status throws a `CreateError`.
 */
export async function download(url: string, fetchImpl: typeof fetch = fetch, maxBytes = LIMITS.maxArchiveBytes, env: NodeJS.ProcessEnv = process.env): Promise<Buffer> {
  let current = new URL(url);
  for (let redirects = 0; ; redirects++) {
    checkUrl(current);
    let response: Response;
    try {
      response = await fetchImpl(current, { redirect: 'manual', signal: AbortSignal.timeout(120_000), headers: { 'User-Agent': 'housekey-create' } });
    } catch (error) {
      throw new CreateError(`Could not reach GitHub to download the starter (${networkMessage(error)}). Check your internet connection and try again, or use --template with a copy of the starter.${proxyHint(env)}`);
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location || redirects >= 3) throw new CreateError(`GitHub sent too many redirects for ${url}.`);
      current = new URL(location, current);
      continue;
    }
    if (response.status === 404) throw new NotFound(current.href);
    if (!response.ok || !response.body) throw new CreateError(`GitHub answered ${response.status} ${response.statusText} for ${current.href}. Try again later.`);
    const declared = Number(response.headers.get('content-length'));
    if (declared > maxBytes) throw new CreateError(`The starter archive is larger than ${maxBytes / 1024 / 1024} MiB, more than a starter should be.`);
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > maxBytes) throw new CreateError(`The starter archive is larger than ${maxBytes / 1024 / 1024} MiB, more than a starter should be.`);
        chunks.push(Buffer.from(chunk));
      }
    } catch (error) {
      if (error instanceof CreateError) throw error;
      throw new CreateError(`The download of the starter broke off (${networkMessage(error)}). Try again.${proxyHint(env)}`);
    }
    return Buffer.concat(chunks);
  }
}
