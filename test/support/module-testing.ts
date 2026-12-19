/**
 * Test helpers for modules in this repository (`modules/<name>/test`, `examples/modules/<name>/test`),
 * imported as `@housekey/test-support`. They run a Housekey instance in the Workers test runtime
 * with a fresh database. In-repo only: no stability promise across releases.
 */
export { cookieHeader, emptyDb, joinAs, makeCore, ORIGIN, type TestCore } from './helpers';
export { adminApi, makeAdmin, type TestAdmin } from './admin';
export { people, roles } from '@housekey/core/internal';
