import { APP_CSP } from '../shared.js';

export { APP_CSP };

export const API_CSP = "default-src 'none'; frame-ancestors 'none'; sandbox";

export const PAGE_CSP =
  "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";

/** Copies a response so its headers are mutable (asset responses have immutable headers). */
export function rewrap(response: Response): Response {
  return new Response(response.body, response);
}

export function appendVary(headers: Headers, value: string): void {
  const current = headers.get('Vary');
  if (!current) {
    headers.set('Vary', value);
    return;
  }
  const parts = current.split(',').map((p) => p.trim().toLowerCase());
  if (!parts.includes(value.toLowerCase()) && !parts.includes('*')) headers.set('Vary', `${current}, ${value}`);
}

/**
 * `withSession`: the request carried a session cookie. Its answer is then never stored, whatever the
 * route set: the page clears what apps kept on the device when the session ends, but it can't reach
 * the browser's HTTP cache.
 */
export function applyApiHeaders(response: Response, withSession = false): Response {
  const res = rewrap(response);
  res.headers.set('X-Content-Type-Options', 'nosniff');
  appendVary(res.headers, 'Cookie');
  if (withSession || !res.headers.has('Cache-Control')) res.headers.set('Cache-Control', 'private, no-store');
  res.headers.set('Content-Security-Policy', API_CSP);
  return res;
}

export interface PageHeaderOptions {
  referrerPolicy?: 'no-referrer' | 'same-origin';
  cacheControl?: string;
  extra?: Record<string, string>;
}

export function pageHeaders(options: PageHeaderOptions = {}): Record<string, string> {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': PAGE_CSP,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': options.referrerPolicy ?? 'same-origin',
    'Cache-Control': options.cacheControl ?? 'no-store',
    'Vary': 'Cookie',
    ...options.extra,
  };
}

export function appDocumentHeaders(options: { appId: string; viewAs: boolean }): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': APP_CSP,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
    'Cache-Control': 'no-store',
    'Vary': 'Cookie',
    // Lets the service worker reuse a cached `/` document for this app when offline.
    'X-Hk-App': options.appId,
  };
  if (options.viewAs) headers['X-Hk-View-As'] = '1';
  return headers;
}
