export {
  announceSetup,
  createHousekey,
  type AssetFetcher,
  type HousekeyApp,
  type HousekeyConfig,
  type HousekeyOptions,
  type MeResponse,
  type Platform,
} from './app';
export type { HousekeyAppEntry, HousekeyAppIcon, HousekeyAppImage, HousekeyPageOptions, HousekeyPageTemplate } from './apps';
export type { HkBatchItems, HkDb, HkOrm } from './db';
export type { ErrorCode } from './http/errors';
export { lintModuleMigrationSql } from './migration-lint';
export {
  ModuleError,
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
  type ModuleSecret,
  type ModuleRouter,
  type RouteOptions,
  type SecretSource,
} from './modules';
export {
  remoteModule,
  type RemoteConfig,
  type RemoteModuleOptions,
  type RemoteTarget,
  type ServiceFetcher,
  type ServiceSource,
} from './remote';
/**
 * The people table, for modules that show who did something (join on it inside your own queries).
 * Read-only: never write to it. Only `id`, `name` and `disabledAt` are stable; its other columns
 * and every other framework table are internal and may change in any release.
 */
export { hkPerson } from './schema';
export { WORKER_FIRST_PATHS } from './worker-first';
