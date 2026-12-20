import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createAdaptorServer, type HttpBindings } from '@hono/node-server';
import { announceSetup, createHousekey, ModuleError, validateModules, type HousekeyOptions } from '@housekey/core';
import { staticAssets } from './assets.js';
import { clientIp, normalizeIp } from './client-ip.js';
import { ConfigError, readConfig, type NodeConfig, type NodeEnv } from './config.js';
import { openDatabase, sqliteDb } from './db.js';

/** Core options other than the ones the adapter builds from the environment; passed through as is. */
export interface CreateNodeServerOptions extends Omit<HousekeyOptions, 'db' | 'assets' | 'config'> {
  /** Where the configuration and module secrets are read from; defaults to `process.env`. */
  env?: NodeEnv;
}

export interface NodeServer {
  readonly config: NodeConfig;
  /** Handles one request as if it arrived on a socket from `peer`. */
  handle(request: Request, peer: string | undefined): Promise<Response>;
  /**
   * Starts listening, and on SIGTERM or SIGINT shuts down gracefully (see `close`). A second signal
   * during shutdown ends the process at once (exit code 1), also as PID 1 in a container. Once the server accepts connections, runs pending
   * migrations and, while setup is not finished, prints where to open it (and a generated setup
   * code), then resolves with the address. Can be called again after it failed.
   */
  listen(): Promise<AddressInfo>;
  /**
   * Stops accepting connections, lets requests in flight finish (open connections are cut after
   * `drainMs`), waits for requests still running and work handed to `waitUntil` for at most one
   * more second, then closes the database. Safe to call twice.
   */
  close(options?: { drainMs?: number }): Promise<void>;
}

/** The build writes the server bundle to `dist/server/` and the static files to `dist/assets/`. */
const DEFAULT_ASSETS_DIR = fileURLToPath(new URL('../assets', import.meta.url).href);

/** How long requests in flight get to finish on shutdown; Docker's default stop timeout is 10 s. */
const DRAIN_MS = 8_000;

/**
 * Longer than reverse proxies keep idle connections to us (Caddy 2 min), so the proxy closes them
 * first; otherwise a request it sends just as we close one fails with a 502.
 */
const KEEP_ALIVE_MS = 125_000;

/** How much longer than the drain shutdown waits for handlers and background work still running. */
const SETTLE_MS = 1_000;

/** Distinct values a warning is repeated for, so a client sending made-up headers can't flood the log. */
const WARN_LIMIT = 5;

function warnOncePer(limit: number): (key: string, message: string) => void {
  const seen = new Set<string>();
  return (key, message) => {
    if (seen.has(key) || seen.size >= limit) return;
    seen.add(key);
    console.warn(message);
  };
}

/**
 * Creates the Node server. Reads and checks the configuration (see `readConfig`), opens the
 * database and reads the static files' `_headers` right away, so a bad setting stops the process
 * at startup with an explanation. Module secrets are read from the environment once, here, so a
 * changed value needs a restart. A remote module with a Cloudflare service binding as its target is
 * refused here: on Node a remote module needs a URL. The core runs its pending migrations before the first request.
 * Every request URL is rebuilt from `PUBLIC_ORIGIN`; the client address is the socket peer, or the
 * forwarded address when the peer is a trusted proxy.
 */
export function createNodeServer(options: CreateNodeServerOptions = {}): NodeServer {
  const { env = process.env, ...coreOptions } = options;
  validateModules(coreOptions.modules ?? []);
  // Before the database is opened, so nothing is left open.
  const bound = (coreOptions.modules ?? []).filter(({ remote }) => typeof remote?.target === 'object' && 'binding' in remote.target);
  if (bound.length > 0) {
    throw new ModuleError(
      bound.map(({ id }) => `module "${id}": a service binding target only works on Cloudflare; on Node give the service's URL instead (target: "https://…", or { secret: "${id.toUpperCase()}_URL" })`),
    );
  }
  const config = readConfig(env, { assetsDir: DEFAULT_ASSETS_DIR });
  const assets = staticAssets(config.assetsDir);
  const database = openDatabase(config.databasePath);
  const app = createHousekey({
    ...coreOptions,
    db: sqliteDb(database),
    assets,
    config: { locale: config.locale, setupCode: config.setupCode, setupCodeSource: 'server-output', secrets: (id) => (Object.hasOwn(env, id) ? env[id] : undefined) },
  });

  if (!config.insecureLocal && !config.trustedProxies) {
    console.warn(
      'housekey: TRUSTED_PROXIES is not set, so rate limits and modules\' client IP treat every visitor as the address of your reverse proxy; set it to your reverse proxy\'s address',
    );
  }
  for (const entry of config.trustedProxies?.catchAll ?? []) {
    console.warn(
      `housekey: TRUSTED_PROXIES contains ${entry}, which trusts every address; anyone who reaches this port directly can choose their own address for rate limits and modules' client IP`,
    );
  }
  const warnForwarded = warnOncePer(WARN_LIMIT);
  const warnOrigin = warnOncePer(WARN_LIMIT);

  const pending = new Set<Promise<unknown>>();
  function track(promise: Promise<unknown>, onError: (error: unknown) => void): void {
    const tracked = promise.catch(onError).finally(() => pending.delete(tracked));
    pending.add(tracked);
  }
  function waitUntil(promise: Promise<unknown>): void {
    track(promise, (error) => console.error('housekey: background task failed', error));
  }

  let origin = config.publicOrigin;
  let server: Server | null = null;
  let closing: Promise<void> | null = null;
  let removeSignalHandlers = () => {};

  async function handle(request: Request, peer: string | undefined): Promise<Response> {
    const url = new URL(request.url);
    // Never X-Forwarded-Host or -Proto: the origin is configuration, not something a client can claim.
    // Concatenated, not resolved: a path such as `//other.example/` must not become another host.
    const target = new URL(origin + url.pathname + url.search);
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
    const rebuilt = new Request(target, {
      method: request.method,
      headers: request.headers,
      body: hasBody ? request.body : null,
      redirect: 'manual',
      signal: request.signal,
      ...(hasBody ? { duplex: 'half' } : {}),
    } as RequestInit);
    const forwardedFor = request.headers.get('X-Forwarded-For');
    if (forwardedFor !== null && peer && !config.trustedProxies?.has(peer)) {
      const address = normalizeIp(peer);
      warnForwarded(address, `housekey: ignored X-Forwarded-For from ${address}; if that is your reverse proxy, add it to TRUSTED_PROXIES`);
    }
    const requestOrigin = request.headers.get('Origin');
    if (hasBody && requestOrigin !== null && requestOrigin !== origin) {
      warnOrigin(
        requestOrigin,
        `housekey: a browser sent Origin ${requestOrigin} but PUBLIC_ORIGIN is ${origin}; its requests are refused. If people open Housekey at ${requestOrigin}, set PUBLIC_ORIGIN to it`,
      );
    }
    const platform = { clientIp: clientIp(peer, forwardedFor, config.trustedProxies), waitUntil };
    const response = (async () => app.fetch(rebuilt, { platform }))();
    // The caller sees a rejection; tracking only lets shutdown wait for it.
    track(response, () => {});
    return response;
  }

  async function shutdown(drainMs: number): Promise<void> {
    const deadline = Date.now() + drainMs + SETTLE_MS;
    if (server) {
      const s = server;
      const closed = new Promise<void>((resolve) => s.close(() => resolve()));
      s.closeIdleConnections();
      const timer = setTimeout(() => s.closeAllConnections(), drainMs);
      await closed;
      clearTimeout(timer);
    }
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<'late'>((resolve) => (timer = setTimeout(() => resolve('late'), Math.max(0, deadline - Date.now()))));
    // Settled tasks can start new ones, so wait until none are left or time is up.
    while (pending.size > 0) {
      if ((await Promise.race([Promise.allSettled([...pending]), late])) === 'late') break;
    }
    clearTimeout(timer);
    if (pending.size > 0) console.warn(`housekey: ${pending.size} tasks still running at shutdown were abandoned`);
    database.close();
    // Only now: as PID 1 a signal without a handler is ignored, so a second one must still find ours.
    removeSignalHandlers();
  }

  async function announce(): Promise<void> {
    try {
      if (await announceSetup(app)) console.log(`housekey: setup is not finished: open ${origin}/setup`);
    } catch (error) {
      // The core retries the migrations on the next request and answers with an error page meanwhile.
      console.error(`housekey: could not prepare the database at startup: ${(error as Error).message}`);
    }
  }

  const nodeServer: NodeServer = {
    config,
    handle,
    listen() {
      if (server) throw new Error('The server is already listening');
      const s = createAdaptorServer({
        fetch: (request, bindings) => handle(request, (bindings as HttpBindings).incoming.socket.remoteAddress),
        overrideGlobalObjects: false,
      }) as Server;
      server = s;
      s.keepAliveTimeout = KEEP_ALIVE_MS;
      // A keep-alive connection that finishes a request after shutdown began would otherwise stay open until the drain timeout.
      s.on('request', (_req, res) => res.once('finish', () => setImmediate(() => closing && s.closeIdleConnections())));
      return new Promise((resolve, reject) => {
        const failed = (error: Error) => {
          server = null;
          reject(error);
        };
        s.once('error', failed);
        s.listen(config.port, config.host, () => {
          s.off('error', failed);
          const address = s.address() as AddressInfo;
          if (config.insecureLocal) {
            origin = `http://localhost:${address.port}`;
            console.warn(
              `housekey: HOUSEKEY_INSECURE_LOCAL is set: plain HTTP for this computer only. Open ${origin} (not 127.0.0.1). Never use this for a server other people reach; set PUBLIC_ORIGIN and use HTTPS.`,
            );
          }
          const host = address.address === '::' || address.address === '0.0.0.0' ? 'all interfaces' : address.address;
          console.log(`housekey: listening on ${host}:${address.port} for ${origin}`);
          console.log(`housekey: database ${config.databasePath}`);
          const onSignal = (signal: NodeJS.Signals) => {
            if (closing) {
              console.log(`housekey: ${signal} received again, exiting now`);
              process.exit(1);
            }
            console.log(`housekey: ${signal} received, shutting down`);
            void nodeServer.close().catch((error: unknown) => {
              console.error('housekey: shutdown failed', error);
              process.exitCode = 1;
            });
          };
          process.on('SIGTERM', onSignal);
          process.on('SIGINT', onSignal);
          removeSignalHandlers = () => {
            process.off('SIGTERM', onSignal);
            process.off('SIGINT', onSignal);
          };
          const announced = announce();
          track(announced, () => {});
          void announced.then(() => resolve(address));
        });
      });
    },
    close(closeOptions = {}) {
      closing ??= shutdown(closeOptions.drainMs ?? DRAIN_MS);
      return closing;
    },
  };
  return nodeServer;
}

/**
 * Entry point for a server script: creates the server and starts listening. A configuration
 * problem is printed as a plain message (no stack trace) and the process exits with code 1.
 */
export async function startNodeServer(options: CreateNodeServerOptions = {}): Promise<NodeServer> {
  let server: NodeServer;
  try {
    server = createNodeServer(options);
  } catch (error) {
    if (error instanceof ModuleError) console.error(error.message);
    else if (error instanceof ConfigError) console.error(`housekey: ${error.message}`);
    else throw error;
    process.exit(1);
  }
  try {
    await server.listen();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const { port, host } = server.config;
    if (code === 'EADDRINUSE') console.error(`housekey: port ${port} on ${host ?? 'all interfaces'} is already in use; stop the other program or set PORT`);
    else if (code === 'EACCES') console.error(`housekey: not allowed to listen on port ${port}; use a port above 1023 or set PORT`);
    else throw error;
    await server.close({ drainMs: 0 });
    process.exit(1);
  }
  return server;
}
