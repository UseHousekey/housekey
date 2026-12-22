/**
 * Error thrown by the toolkit. `status` is the HTTP status; 0 means the request never got an
 * answer (`network`), was not sent (`not_ready`), or the browser can't show its install dialog
 * (`install_unavailable`). `message` always starts with the code, so it
 * stays useful where only the message survives (for example a Blazor `JSException`).
 */
export class HousekeyError extends Error {
  /** Seconds to wait before trying again, from `Retry-After` (with `rate_limited`). */
  readonly retryAfter?: number;
  /** Stable detail code from the server, when it sent one. */
  readonly reason?: string;
  /** The server's own message, without the code prefix. */
  readonly detail?: string;

  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
    extra: { retryAfter?: number; reason?: string } = {},
  ) {
    super(message ? `${code}: ${message}` : code);
    this.name = 'HousekeyError';
    if (message !== undefined) this.detail = message;
    if (extra.retryAfter !== undefined) this.retryAfter = extra.retryAfter;
    if (extra.reason !== undefined) this.reason = extra.reason;
  }
}

function retryAfterOf(res: Response): number | undefined {
  const value = Number(res.headers.get('Retry-After'));
  return Number.isFinite(value) && value >= 0 && res.headers.has('Retry-After') ? value : undefined;
}

type ErrorBody = { error?: unknown; message?: unknown; reason?: unknown };

/** The `HousekeyError` for a failed response, from the framework's error body when it has one. */
export async function errorOfResponse(res: Response): Promise<{ error: HousekeyError; body: ErrorBody | null }> {
  let body: ErrorBody | null = null;
  try {
    body = (await res.json()) as ErrorBody;
  } catch {
    // Not a framework error body; keep the generic code.
  }
  const code = typeof body?.error === 'string' ? body.error : 'http_error';
  const message = typeof body?.message === 'string' ? body.message : undefined;
  const reason = typeof body?.reason === 'string' ? body.reason : undefined;
  return { error: new HousekeyError(res.status, code, message, { retryAfter: retryAfterOf(res), reason }), body };
}
