/**
 * Paths that must reach the Worker before static assets. On Cloudflare this is
 * `assets.run_worker_first` in `wrangler.jsonc`; `housekey-build check-size` stops when an entry is missing.
 * `/admin` and `/admin/*` are security-relevant: the admin bundle is only served after a permission check.
 */
export const WORKER_FIRST_PATHS: readonly string[] = [
  '/',
  '/join/*',
  '/pair',
  '/setup',
  '/api/*',
  '/admin',
  '/admin/*',
  '/manifest/*',
];
