// Constants shared with browser code (boot script, admin section) and the build; no server imports here.

/** sessionStorage key of the admin's step-up token. Every app document removes it. */
export const STEPUP_STORAGE_KEY = 'hk.stepup';

/** Baseline for app documents: blocks plugins, base-tag hijacking and framing, and keeps WebAssembly apps working. */
export const APP_CSP = "object-src 'none'; base-uri 'self'; frame-ancestors 'none'";

/**
 * Headers for every static file (app files, framework files), which the host serves without the
 * Worker. On Cloudflare the build writes them to the asset root `_headers`; another adapter's
 * static file server must send the same.
 */
export const STATIC_ASSET_HEADERS: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': APP_CSP,
};
