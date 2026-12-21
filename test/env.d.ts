declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    ASSETS: Fetcher;
    LOCALE: string;
    HK_LIVE: DurableObjectNamespace<import('@housekey/cloudflare').HousekeyLive>;
  }
  interface GlobalProps {
    mainModule: typeof import('./worker');
  }
}
