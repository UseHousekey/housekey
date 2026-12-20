// Everything the framework packages and its tests use. Not a stable API: build instances and
// modules on the main entry point (`@housekey/core`) instead.
export {
  createHousekey,
  type ActiveAuth,
  type AssetFetcher,
  type AuthResult,
  type HkEnv,
  type HousekeyApp,
  type HousekeyConfig,
  type HousekeyOptions,
  type MeResponse,
  type Platform,
  CLEAR_SITE_DATA,
} from './app';
export {
  APP_ID_PATTERN,
  appFileUrl,
  AppRegistry,
  buildManifest,
  COLOR_PATTERN,
  isAppId,
  RUNTIME_PLACEHOLDER,
  type AppManifest,
  type HousekeyAppEntry,
  type HousekeyAppIcon,
  type HousekeyAppImage,
  type HousekeyPageOptions,
  type HousekeyPageTemplate,
} from './apps';
export type { HkBatchItems, HkDb, HkOrm } from './db';
export { escapeAttr, escapeHtml, html, rawHtml, SafeHtml } from './escape';
export { base64url, defaultRandom, newId, newToken, sha256Hex, type RandomBytes } from './crypto';
export { ERROR_STATUS, errorResponse, HkHttpError, jsonError, type ErrorCode } from './http/errors';
export { DEFAULT_MAX_BODY_BYTES, readFormField, readJsonBody } from './http/body';
export { SESSION_COOKIE, SESSION_MAX_AGE_SECONDS, parseCookies } from './http/cookie';
export { API_CSP, APP_CSP, PAGE_CSP } from './http/headers';
export { isNavigation } from './http/navigation';
export { isOriginAllowed } from './http/origin';
export { catalogs, DEFAULT_LOCALE, resolveLocale, translator, type MessageKey } from './i18n';
export {
  createMigrationGate,
  migrate,
  MigrationError,
  MIGRATIONS_TABLE_DDL,
  splitStatements,
  type Migration,
} from './migrator';
export { coreMigrations } from './migrations.generated';
export { lintCoreMigrationSql, lintModuleMigrationSql } from './migration-lint';
export {
  describeModules,
  localText,
  MODULE_ID_PATTERN,
  MODULE_MIGRATION_ID_PATTERN,
  ModuleError,
  moduleMigrations,
  readModuleSecrets,
  RESERVED_MODULE_IDS,
  RESERVED_SECRET_IDS,
  RESERVED_SECRET_PREFIXES,
  SIGNED_IN,
  validateModules,
  type HousekeyModule,
  type LocalText,
  type ModuleContext,
  type ModuleHandler,
  type ModuleMigration,
  type ModulePermission,
  type ModulePerson,
  type ModuleRouter,
  type ModuleSecret,
  type ModuleSecrets,
  type ModuleSummary,
  type RegisteredModule,
  type RouteOptions,
  type SecretSource,
} from './modules';
export { isInAppBrowser, templateCsp, withoutName } from './pages';
export {
  DEFAULT_REMOTE_MAX_BODY_BYTES,
  DEFAULT_REMOTE_TIMEOUT_MS,
  parseTargetUrl,
  REMOTE_TOKEN_LIFETIME_S,
  remoteModule,
  upstreamUrl,
  type RemoteConfig,
  type RemoteModuleOptions,
  type RemoteTarget,
  type ServiceFetcher,
  type ServiceSource,
} from './remote';
export * from './schema';
export * as audit from './services/audit';
export { claimThenInsertSession, SESSION_LIFETIME_MS, type ClaimedSession, type ClaimOptions } from './services/claim';
export { DAY_MS, type ServiceContext } from './services/context';
export * as invites from './services/invites';
export * as pairing from './services/pairing';
export * as people from './services/people';
export { ipBucket, RATE_WINDOW_MS } from './services/rate';
export { instanceKey, type InstanceKey } from './services/secret';
export { SIGNING_KEY_META, tokenSigner, type PublicJwk, type TokenSigner } from './services/signing';
export { type Person } from './services/people';
export { SingleAdminError, ValidationError } from './services/errors';
export { ADMIN_PERMISSION, adminHolders, assertSingleAdmin, type AdminChange } from './services/admins';
export * as housekeeping from './services/housekeeping';
export * as passkeys from './services/passkeys';
export * as setup from './services/setup';
export * as stepup from './services/stepup';
export { ADMIN_PAGE_HEADER, FRESH_ASSERTION_MS, STEPUP_CAP_MS, STEPUP_EXTEND_EVERY_MS, STEPUP_HEADER, STEPUP_WINDOW_MS } from './services/stepup';
export * as viewAs from './services/viewas';
export * as webauthn from './services/webauthn';
export type { AdminPersonSummary } from './admin-routes';
export * as permissions from './services/permissions';
export { effectivePermissions, PERMISSION_PATTERN } from './services/permissions';
export * as roles from './services/roles';
export * as sessions from './services/sessions';
export { readSetupCompleted, SETUP_CODE_MIN_LENGTH } from './services/setup';
export { WORKER_FIRST_PATHS } from './worker-first';
