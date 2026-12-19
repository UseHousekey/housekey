/**
 * A page navigation: `Sec-Fetch-Mode: navigate`, or, for older WebViews without Fetch Metadata,
 * no `Sec-Fetch-Mode` and an `Accept` that asks for HTML. Only these get an app document, so a
 * missing script or a relative `fetch()` never receives HTML with status 200.
 */
export function isNavigation(request: Request): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  const mode = request.headers.get('Sec-Fetch-Mode');
  if (mode !== null) return mode === 'navigate';
  return (request.headers.get('Accept') ?? '').toLowerCase().includes('text/html');
}
