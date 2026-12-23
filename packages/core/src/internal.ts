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
  type TickPlatform,
  CLEAR_SITE_DATA,
  hasJobs,
  migrateApp,
  registerAppRoutes,
  runScheduled,
} from './app.js';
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
} from './apps.js';
export type { HkBatchItems, HkDb, HkOrm } from './db.js';
export { escapeAttr, escapeHtml, html, rawHtml, SafeHtml } from './escape.js';
export { base64url, defaultRandom, newId, newToken, secretsEqual, sha256Hex, type RandomBytes } from './crypto.js';
export { checkJobs, isJobDue, JOB_ID_PATTERN, JOB_LIMITS, JobScheduler, type JobContext, type JobTickOptions, type ModuleJob } from './jobs.js';
export {
  canonicalTimeZone,
  DEFAULT_TIME_ZONE,
  instanceTimeZone,
  localTime,
  storedTimeZone,
  TIME_ZONE_META,
  type InstanceTimeZone,
  type TimeZoneSource,
} from './timezone.js';
export { ERROR_STATUS, errorResponse, HkHttpError, jsonError, type ErrorCode } from './http/errors.js';
export { DEFAULT_MAX_BODY_BYTES, readFormField, readJsonBody } from './http/body.js';
export { SESSION_COOKIE, SESSION_MAX_AGE_SECONDS, parseCookies } from './http/cookie.js';
export { API_CSP, APP_CSP, PAGE_CSP } from './http/headers.js';
export { isNavigation } from './http/navigation.js';
export { isOriginAllowed } from './http/origin.js';
export { catalogs, DEFAULT_LOCALE, resolveLocale, translator, type MessageKey } from './i18n/index.js';
export {
  createMigrationGate,
  migrate,
  MigrationError,
  MIGRATIONS_TABLE_DDL,
  splitStatements,
  type Migration,
} from './migrator.js';
export { coreMigrations } from './migrations.generated.js';
export { lintCoreMigrationSql, lintModuleMigrationSql } from './migration-lint.js';
export {
  LIVE_CLOSE,
  LIVE_LIMITS,
  LIVE_PATH,
  LiveHub,
  livePublisher,
  type CreateLiveHubOptions,
  type LiveIdentity,
  type LiveMessage,
  type LivePlatform,
  type LiveSocket,
  type LiveSourceContext,
  type LiveTimers,
  type LiveTopic,
  type ModuleLive,
} from './live.js';
export {
  createLiveHub,
  defineModule,
  describeModules,
  localText,
  moduleRedactor,
  MODULE_ID_PATTERN,
  MODULE_MIGRATION_ID_PATTERN,
  ModuleError,
  moduleMigrations,
  readModuleSecrets,
  RESERVED_MODULE_IDS,
  RESERVED_SECRET_IDS,
  RESERVED_SECRET_PREFIXES,
  SECRET_ROUTE_FAILURE_LIMIT,
  SECRET_ROUTE_FAILURE_WINDOW_MS,
  SECRET_ROUTE_MIN_LENGTH,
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
  type SecretRouteContext,
  type SecretRouteHandler,
  type SecretSource,
  type SecretValues,
} from './modules.js';
export {
  checkNotification,
  INSTANCE_ORIGIN_META,
  Notifier,
  notifier,
  pushBudget,
  VAPID_KEY_META,
  type Notify,
  type NotifyDelivery,
  type NotifyOptions,
  type NotifyRecord,
  type NotifyResult,
  type ObservingPushTransport,
  type PushBudget,
  type PushPayload,
} from './notify.js';
export {
  base64urlDecode,
  checkSubscription,
  ecdhParams,
  encryptPayload,
  isKnownPushService,
  PUSH_LIMITS,
  pushTopic,
  pushTransportOf,
  TEST_PUSH_TRANSPORT,
  testPushTransportOption,
  vapidToken,
  type PushSubscriptionInput,
  type PushTransport,
} from './push.js';
export { isInAppBrowser, templateCsp, withoutName } from './pages.js';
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
} from './remote.js';
export * from './schema.js';
export * as audit from './services/audit.js';
export { claimThenInsertSession, SESSION_LIFETIME_MS, type ClaimedSession, type ClaimOptions } from './services/claim.js';
export { DAY_MS, type ServiceContext } from './services/context.js';
export * as invites from './services/invites.js';
export * as pairing from './services/pairing.js';
export * as people from './services/people.js';
export { ipBucket, RATE_WINDOW_MS } from './services/rate.js';
export { instanceKey, type InstanceKey } from './services/secret.js';
export { metaKeyPair, signEs256 } from './services/meta-key.js';
export { SIGNING_KEY_META, tokenSigner, type PublicJwk, type TokenSigner } from './services/signing.js';
export { type Person } from './services/people.js';
export { SingleAdminError, ValidationError } from './services/errors.js';
export { ADMIN_PERMISSION, adminHolders, assertSingleAdmin, type AdminChange } from './services/admins.js';
export * as housekeeping from './services/housekeeping.js';
export * as passkeys from './services/passkeys.js';
export * as setup from './services/setup.js';
export * as signin from './services/signin.js';
export * as stepup from './services/stepup.js';
export { ADMIN_PAGE_HEADER, FRESH_ASSERTION_MS, STEPUP_CAP_MS, STEPUP_EXTEND_EVERY_MS, STEPUP_HEADER, STEPUP_WINDOW_MS } from './services/stepup.js';
export * as viewAs from './services/viewas.js';
export * as webauthn from './services/webauthn.js';
export type { AdminPersonSummary } from './admin-routes.js';
export * as permissions from './services/permissions.js';
export { effectivePermissions, PERMISSION_PATTERN } from './services/permissions.js';
export * as roles from './services/roles.js';
export * as sessions from './services/sessions.js';
export { readSetupCompleted, SETUP_CODE_MIN_LENGTH } from './services/setup.js';
export { WORKER_FIRST_PATHS } from './worker-first.js';
