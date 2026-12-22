import {
  startAuthentication,
  startRegistration,
} from "@simplewebauthn/browser";

// The step-up token lives in this tab's sessionStorage; every app document removes it, so a tab
// that navigates from the admin section to an app doesn't keep it.
import { STEPUP_STORAGE_KEY } from "@housekey/core/shared";

export { STEPUP_STORAGE_KEY };
const STEPUP_HEADER = "X-HK-Stepup";
const ADMIN_PAGE_HEADER = "X-HK-Admin-Page";

/** Per-session value the server puts into the admin page; every admin action requires it. */
const adminPageNonce =
  document
    .querySelector('meta[name="hk-admin-page"]')
    ?.getAttribute("content") ?? "";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
    /** Machine-readable detail for some errors, such as `fresh` or `last_passkey`. */
    readonly reason?: string,
  ) {
    super(message ?? code);
    this.name = "ApiError";
  }
}

export function stepUpToken(): string | null {
  try {
    return sessionStorage.getItem(STEPUP_STORAGE_KEY);
  } catch {
    return null;
  }
}

function storeToken(token: string | null): void {
  try {
    if (token) sessionStorage.setItem(STEPUP_STORAGE_KEY, token);
    else sessionStorage.removeItem(STEPUP_STORAGE_KEY);
  } catch {
    // Without sessionStorage the admin steps up again after a reload.
  }
}

type Listener = () => void;
const stepUpListeners = new Set<Listener>();

/** Called when the server no longer accepts the step-up token. */
export function onStepUpRequired(listener: Listener): () => void {
  stepUpListeners.add(listener);
  return () => stepUpListeners.delete(listener);
}

async function send<T>(
  method: string,
  path: string,
  body?: unknown,
  withToken = true,
): Promise<T> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    [ADMIN_PAGE_HEADER]: adminPageNonce,
  };
  const token = withToken ? stepUpToken() : null;
  if (token) headers[STEPUP_HEADER] = token;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: "same-origin",
    });
  } catch (err) {
    throw new ApiError(
      0,
      "network",
      err instanceof Error ? err.message : undefined,
    );
  }
  if (res.status === 204) return undefined as T;
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    // Not JSON; handled below.
  }
  if (!res.ok) {
    const error = data as { error?: string; message?: string; reason?: string } | null;
    const code = typeof error?.error === "string" ? error.error : "http_error";
    // Only a rejected token means the step-up is gone; a failed confirmation leaves a valid token alone.
    if (withToken && code === "stepup_required" && error?.reason !== "fresh") {
      storeToken(null);
      for (const listener of stepUpListeners) listener();
    }
    throw new ApiError(
      res.status,
      code,
      typeof error?.message === "string" ? error.message : undefined,
      typeof error?.reason === "string" ? error.reason : undefined,
    );
  }
  return data as T;
}

export const api = {
  get: <T>(path: string) => send<T>("GET", `/api/admin${path}`),
  post: <T>(path: string, body: unknown = {}) =>
    send<T>("POST", `/api/admin${path}`, body),
  put: <T>(path: string, body: unknown) =>
    send<T>("PUT", `/api/admin${path}`, body),
  patch: <T>(path: string, body: unknown) =>
    send<T>("PATCH", `/api/admin${path}`, body),
  delete: <T>(path: string) => send<T>("DELETE", `/api/admin${path}`),
};

export function hasStepUp(): boolean {
  return stepUpToken() !== null;
}

/** Runs the passkey confirmation and keeps the returned step-up token in this tab. */
export async function stepUp(): Promise<void> {
  const { challengeId, options } = await send<{
    challengeId: string;
    options: Parameters<typeof startAuthentication>[0]["optionsJSON"];
  }>("POST", "/api/admin/stepup/options", {}, false);
  const response = await startAuthentication({ optionsJSON: options });
  const result = await send<{ token: string; until: number }>(
    "POST",
    "/api/admin/stepup/verify",
    { challengeId, response },
    false,
  );
  storeToken(result.token);
}

/** Registers another passkey. Needs a passkey confirmation from the last few minutes, so it confirms first when needed. */
export async function addPasskey(name: string): Promise<void> {
  type Options = {
    challengeId: string;
    options: Parameters<typeof startRegistration>[0]["optionsJSON"];
  };
  let started: Options;
  try {
    started = await api.post<Options>("/passkeys/options");
  } catch (err) {
    if (!(
      err instanceof ApiError &&
      err.code === "stepup_required" &&
      err.reason === "fresh"
    ))
      throw err;
    await stepUp();
    started = await api.post<Options>("/passkeys/options");
  }
  const response = await startRegistration({ optionsJSON: started.options });
  await api.post("/passkeys", {
    challengeId: started.challengeId,
    response,
    name,
  });
}

/** Creates a pairing code for one of the admin's own devices (needs the step-up token). */
export async function createOwnPairCode(): Promise<{
  code: string;
  expiresAt: number;
}> {
  return send("POST", "/api/me/pair-code");
}

export async function exitViewAsWithoutStepUp(): Promise<void> {
  await send("POST", "/api/me/view-as/exit", undefined, false);
}

export async function fetchLocale(): Promise<string> {
  try {
    const me = await send<{ locale?: string }>(
      "GET",
      "/api/me",
      undefined,
      false,
    );
    return me.locale ?? "en";
  } catch {
    return "en";
  }
}

export interface AdminState {
  admin: { id: string; name: string };
  sessionId: string;
  stepupUntil: number | null;
  viewAs: { personId: string; name: string } | null;
  apps: {
    id: string;
    name: string;
    description: string | null;
    permissions: string[];
  }[];
  /** The app of people without an assignment: the configured default, else the only app. */
  defaultAppId: string | null;
  permissions: string[];
  modules: ModuleSummary[];
  /** The zone daily jobs run by: from the TIMEZONE variable, from setup, or the UTC default. */
  /** `invalid`: TIMEZONE was set to `rejected`, which is no time zone name; `zone` is the one used instead. */
  timeZone: { zone: string; source: 'variable' | 'setup' | 'default' } | { zone: string; source: 'invalid'; rejected: string };
  locale: string;
}

export interface ModuleSummary {
  id: string;
  name: string;
  permissions: { id: string; label: string; description: string }[];
  secrets: { id: string; description: string; set: boolean; optional: boolean; tooShort: boolean }[];
}

export interface PersonSummary {
  id: string;
  name: string;
  appId: string | null;
  effectiveAppId: string | null;
  createdAt: number;
  disabledAt: number | null;
  roleIds: string[];
  activeSessions: number;
  lastSeenAt: number | null;
  liveInvites: number;
}

export interface Role {
  id: string;
  name: string;
  permissions: string[];
  createdAt: number;
}

export interface Session {
  id: string;
  personId: string;
  personName?: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  revokedAt: number | null;
  createdVia: "invite" | "pair" | "setup" | "passkey";
  userAgent: string | null;
  label: string | null;
  active?: boolean;
  /** The device receives notifications. */
  notifications: boolean;
}

export interface Invite {
  id: string;
  createdAt: number;
  expiresAt: number;
  usedAt: number | null;
  revokedAt: number | null;
  sessionId: string | null;
  sessionLabel: string | null;
  sessionUserAgent: string | null;
  status: "live" | "used" | "revoked" | "expired";
}

export interface PersonDetail {
  person: {
    id: string;
    name: string;
    appId: string | null;
    settings: Record<string, unknown>;
    createdAt: number;
    disabledAt: number | null;
  };
  /** The app the person gets: the assigned one while it exists, else the default app. */
  effectiveAppId: string | null;
  roleIds: string[];
  overrides: { permission: string; effect: "allow" | "deny" }[];
  permissions: string[];
  sessions: Session[];
  invites: Invite[];
}

export interface Passkey {
  id: string;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
  transports: string[];
}

export interface AuditEntry {
  id: string;
  at: number;
  actorPersonId: string | null;
  actorName: string | null;
  /** The actor was a person who has since been deleted. */
  actorDeleted: boolean;
  action: string;
  target: string | null;
  targetName: string | null;
  targetDevice: {
    personName: string | null;
    label: string | null;
    userAgent: string | null;
  } | null;
  /** The target was a person who has since been deleted. */
  targetDeleted: boolean;
  detail: Record<string, unknown>;
}
