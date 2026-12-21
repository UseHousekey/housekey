// Types for /_hk/client.js, for apps that load the toolkit from the server instead of bundling
// @housekey/client. Copy this file into your app as src/housekey-client.d.ts, map the URL to it in
// the app's tsconfig.json and import the toolkit statically:
//
//   "compilerOptions": { "paths": { "/_hk/client.js": ["./src/housekey-client.d.ts"] } }
//   import { me, api } from '/_hk/client.js';
//
// With Vite, also keep the import out of the bundle: build.rollupOptions.external: ['/_hk/client.js'].

/** Body of `GET /api/me`. */
export interface MeResponse {
  person: { id: string; name: string };
  permissions: string[];
  settings: Record<string, unknown>;
  /** The person's app: the assigned one while it is in this build, else the default app (the only app when there is one). Null only when neither exists. */
  app: { id: string; version: string } | null;
  locale: string;
  /** Set while the admin views the app as this person; writes are refused then. */
  viewAs: { adminName: string } | null;
}

export type Me = MeResponse;

/**
 * Error thrown by the toolkit. `status` is the HTTP status; 0 means the request never got an
 * answer (`network`) or was not sent (`not_ready`). `message` always starts with the code.
 */
export declare class HousekeyError extends Error {
  readonly status: number;
  readonly code: string;
  /** Seconds to wait before trying again, from `Retry-After` (with `rate_limited`). */
  readonly retryAfter?: number;
  /** Stable detail code from the server, when it sent one. */
  readonly reason?: string;
  /** The server's own message, without the code prefix. */
  readonly detail?: string;
  constructor(status: number, code: string, message?: string, extra?: { retryAfter?: number; reason?: string });
}

/** `fetch` options plus `json`: a value sent as the JSON body (the method then defaults to POST). */
export type ApiInit = RequestInit & { json?: unknown };

export declare const APP_CACHES: readonly ['hk-pages', 'hk-apps'];
export declare function clearAppCaches(): Promise<void>;
export declare function handleStatus(status: number, body?: { error?: unknown } | null): Promise<void>;
export declare function me(opts?: { refresh?: boolean }): Promise<Me>;
export declare function can(permission: string): boolean;
/**
 * Calls `/api/<module><path>`. `path` is `""` or starts with `/` and may carry a query string
 * (`api('notes', '/?limit=20')`); encode parameters with `encodeURIComponent`. Rejects with a
 * `TypeError` for a path that leaves `/api/<module>/` or for `json` with GET or HEAD.
 */
export declare function api<T = unknown>(module: string, path?: string, init?: ApiInit): Promise<T>;
export declare function signOut(): Promise<void>;

export declare const pairing: {
  createCode(): Promise<{ code: string; expiresAt: number }>;
  format(code: string): string;
  show(): Promise<{ code: string; expiresAt: number }>;
};

export type Platform = 'ios-safari' | 'ios-standalone' | 'android' | 'desktop' | 'in-app-browser' | 'other';

export declare const install: {
  isStandalone(): boolean;
  platform(): Platform;
};

export declare function onAppChange(): void;

/** The state of a live subscription. */
export type LiveStatus = 'connecting' | 'live' | 'offline' | 'forbidden';

/** What a live subscription calls; every handler is optional. */
export interface LiveHandlers {
  /** After every (re)connect, before the kept values: clear what you hold for the topic. */
  reset?(): void;
  /** A message: an event, or a kept value with its `key`. */
  message?(data: unknown, key?: string): void;
  /** The kept value for `key` is gone. */
  forget?(key: string): void;
  status?(status: LiveStatus): void;
}

export declare const live: {
  /**
   * Subscribes to a module's live topic over the page's one WebSocket. After every (re)connect the
   * topic starts with `reset()`, then every kept value as `message(data, key)`. Returns `stop()`.
   */
  subscribe(topic: string, handlers?: LiveHandlers): () => void;
};

/**
 * Whether this device gets notifications: `unsupported` (no Web Push), `install-first` (iPhone or
 * iPad Safari outside the home-screen app), `off`, `on`, or `blocked` (permission refused).
 */
export type PushState = 'unsupported' | 'install-first' | 'off' | 'on' | 'blocked';

export declare const push: {
  /** Whether this device gets notifications. */
  state(): Promise<PushState>;
  /**
   * Asks the permission, subscribes and registers with the server; resolves with the new state.
   * Call it from a tap, before any other `await`. Rejects with a `HousekeyError`: `network`, the
   * server's code (such as `view_as_read_only`), or `push_unavailable` when the browser can't subscribe.
   */
  enable(): Promise<PushState>;
  /**
   * Turns notifications off for this device, here and on the server, until it signs out: after
   * signing in again they come back while the browser's permission is granted.
   */
  disable(): Promise<PushState>;
};
