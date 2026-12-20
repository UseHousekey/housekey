// EXAMPLE: runs the hello service on Node (22.19 or later runs TypeScript files directly):
//
//   HOUSEKEY_ORIGIN=https://home.example.com PORT=8790 node examples/services/hello/src/server.ts
//
// HOUSEKEY_ORIGIN is the address people open Housekey at; MODULE_ID is the remote module's id
// (default `hello`); JWKS_URL is where to fetch Housekey's public keys when that is an internal
// address (default `<HOUSEKEY_ORIGIN>/api/hk/jwks`). Point the module's target at this service, for example
// remoteModule({ id: 'hello', …, target: { secret: 'HELLO_URL' } }) with HELLO_URL=http://localhost:8790.
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { helloHandler } from './app.ts';
import { jwksKeys } from './verify.ts';

const origin = process.env.HOUSEKEY_ORIGIN?.replace(/\/+$/, '');
if (!origin) {
  console.error('hello: set HOUSEKEY_ORIGIN to the address of your Housekey instance');
  process.exit(1);
}
const port = Number(process.env.PORT ?? 8790);
const jwksUrl = process.env.JWKS_URL ?? `${origin}/api/hk/jwks`;
const handle = helloHandler({ issuer: origin, audience: process.env.MODULE_ID ?? 'hello', keys: jwksKeys(jwksUrl) });

const server = createServer(async (req, res) => {
  try {
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers.set(name, value);
      else if (Array.isArray(value)) for (const v of value) headers.append(name, v);
    }
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const request = new Request(`http://localhost${req.url ?? '/'}`, {
      method: req.method,
      headers,
      ...(hasBody ? { body: Readable.toWeb(req) as ReadableStream, duplex: 'half' } : {}),
    } as RequestInit);
    const response = await handle(request);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (err) {
    console.error('hello: request failed', err);
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end('{"error":"internal"}');
  }
});

server.listen(port, () => console.log(`hello: listening on port ${port} for ${origin}`));
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => server.close(() => process.exit(0)));
