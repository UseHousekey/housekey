/**
 * Invalid input to a service function; the HTTP layer answers 400 `invalid_body` with the message and,
 * when given, a stable `reason` code that clients can translate.
 */
export class ValidationError extends Error {
  constructor(
    message: string,
    readonly reason?: string,
  ) {
    super(message);
    this.name = 'ValidationError';
  }
}

/** A change would give a second person the `admin` permission or take it from the last admin; answered 409 `single_admin`. */
export class SingleAdminError extends Error {
  constructor(message = 'Housekey has exactly one admin') {
    super(message);
    this.name = 'SingleAdminError';
  }
}
