declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    ASSETS: Fetcher;
    LOCALE: string;
  }
  interface GlobalProps {
    mainModule: typeof import('../src/worker');
  }
}
