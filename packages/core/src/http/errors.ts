export type ErrorCode =
  | 'unauthenticated'
  | 'revoked'
  | 'forbidden'
  | 'bad_origin'
  | 'stepup_required'
  | 'view_as_read_only'
  | 'not_found'
  | 'payload_too_large'
  | 'unsupported_media_type'
  | 'invalid_body'
  | 'rate_limited'
  | 'single_admin'
  | 'setup_required'
  | 'module_unconfigured'
  | 'upstream_unavailable'
  | 'upstream_timeout'
  | 'live_unavailable'
  | 'internal';

export const ERROR_STATUS: Record<ErrorCode, number> = {
  unauthenticated: 401,
  revoked: 401,
  forbidden: 403,
  bad_origin: 403,
  stepup_required: 403,
  view_as_read_only: 403,
  not_found: 404,
  payload_too_large: 413,
  unsupported_media_type: 415,
  invalid_body: 400,
  rate_limited: 429,
  single_admin: 409,
  setup_required: 503,
  module_unconfigured: 503,
  upstream_unavailable: 502,
  upstream_timeout: 504,
  live_unavailable: 503,
  internal: 500,
};

/** Thrown inside handlers; the error handler turns it into the standard JSON error. */
export class HkHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
    readonly headers: Record<string, string> = {},
    /** Stable machine-readable detail, e.g. which field was invalid; clients translate it. */
    readonly reason?: string,
  ) {
    super(message ?? code);
    this.name = 'HkHttpError';
  }

  static of(code: ErrorCode, message?: string, headers?: Record<string, string>, reason?: string): HkHttpError {
    return new HkHttpError(ERROR_STATUS[code], code, message, headers, reason);
  }
}

/** The standard error body `{ error, reason?, message? }`: `reason` is a stable code, `message` English text. */
export function jsonError(status: number, code: string, message?: string, headers: Record<string, string> = {}, reason?: string): Response {
  const body: { error: string; reason?: string; message?: string } = { error: code };
  if (reason !== undefined) body.reason = reason;
  if (message !== undefined) body.message = message;
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });
}

export function errorResponse(code: ErrorCode, message?: string, headers?: Record<string, string>, reason?: string): Response {
  return jsonError(ERROR_STATUS[code], code, message, headers, reason);
}
