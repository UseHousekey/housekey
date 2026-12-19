const SAFE_METHODS = new Set(['GET', 'HEAD']);

/**
 * CSRF check: every non-GET/HEAD request must carry an Origin equal to the request's own origin.
 * A missing Origin or the literal `null` fails.
 */
export function isOriginAllowed(request: Request): boolean {
  if (SAFE_METHODS.has(request.method.toUpperCase())) return true;
  const origin = request.headers.get('Origin');
  if (!origin || origin === 'null') return false;
  return origin === new URL(request.url).origin;
}
