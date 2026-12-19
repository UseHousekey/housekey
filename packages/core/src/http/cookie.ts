export const SESSION_COOKIE = '__Host-hk_session';
export const SESSION_MAX_AGE_SECONDS = 34560000;

export function parseCookies(header: string | null): Map<string, string> {
  const out = new Map<string, string>();
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (!name || out.has(name)) continue;
    out.set(name, part.slice(eq + 1).trim());
  }
  return out;
}

export function readSessionToken(request: Request): string | null {
  const value = parseCookies(request.headers.get('Cookie')).get(SESSION_COOKIE);
  return value && /^[A-Za-z0-9_-]{16,128}$/.test(value) ? value : null;
}

// There is deliberately no non-__Host-/non-Secure variant: browsers treat http://localhost as secure.
export function sessionCookie(token: string): string {
  return `${SESSION_COOKIE}=${token}; Max-Age=${SESSION_MAX_AGE_SECONDS}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`;
}
