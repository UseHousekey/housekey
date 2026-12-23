// Type-checked only (npm run typecheck): the hand-written client.d.ts must match the real toolkit.
import type * as Shipped from '../client';
import type * as Real from '../src/index';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;

export type Checks = [
  Assert<Equal<keyof typeof Shipped, keyof typeof Real>>,
  Assert<Equal<Shipped.MeResponse, Real.MeResponse>>,
  Assert<Equal<Shipped.Me, Real.Me>>,
  Assert<Equal<Shipped.ApiInit, Real.ApiInit>>,
  Assert<Equal<Shipped.Platform, Real.Platform>>,
  Assert<Equal<Shipped.HousekeyError, Real.HousekeyError>>,
  Assert<Equal<ConstructorParameters<typeof Shipped.HousekeyError>, ConstructorParameters<typeof Real.HousekeyError>>>,
  Assert<Equal<typeof Shipped.APP_CACHES, typeof Real.APP_CACHES>>,
  Assert<Equal<typeof Shipped.clearAppCaches, typeof Real.clearAppCaches>>,
  Assert<Equal<typeof Shipped.handleStatus, typeof Real.handleStatus>>,
  Assert<Equal<typeof Shipped.me, typeof Real.me>>,
  Assert<Equal<typeof Shipped.can, typeof Real.can>>,
  Assert<Equal<typeof Shipped.onMeChange, typeof Real.onMeChange>>,
  Assert<Equal<typeof Shipped.api, typeof Real.api>>,
  Assert<Equal<typeof Shipped.signOut, typeof Real.signOut>>,
  Assert<Equal<typeof Shipped.pairing, typeof Real.pairing>>,
  Assert<Equal<Shipped.InstallState, Real.InstallState>>,
  Assert<Equal<typeof Shipped.install, typeof Real.install>>,
  Assert<Equal<typeof Shipped.onAppChange, typeof Real.onAppChange>>,
  Assert<Equal<Shipped.LiveStatus, Real.LiveStatus>>,
  Assert<Equal<Shipped.LiveHandlers, Real.LiveHandlers>>,
  Assert<Equal<typeof Shipped.live, typeof Real.live>>,
  Assert<Equal<Shipped.PushState, Real.PushState>>,
  Assert<Equal<typeof Shipped.push, typeof Real.push>>,
];
