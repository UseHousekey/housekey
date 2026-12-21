import { buildAndSeed, freePort, INSTANCE, startHelloService, startServer, stopProcessTree, waitForHelloService, waitForServer } from './server';

export default async function globalSetup(): Promise<() => Promise<void>> {
  const port = await freePort();
  const baseUrl = `http://localhost:${port}`;
  const links = buildAndSeed(baseUrl);
  // An instance has no remote module, so the example service behind the test one is left out.
  const helloPort = INSTANCE ? undefined : await freePort();
  const helloUrl = `http://localhost:${helloPort}`;
  if (helloPort) process.env.HK_E2E_HELLO_URL = helloUrl;
  const hello = helloPort ? startHelloService(helloPort, baseUrl) : undefined;
  let server: ReturnType<typeof startHelloService> | undefined;
  try {
    if (hello) await waitForHelloService(helloUrl);
    server = await startServer(port);
    await waitForServer(baseUrl);
  } catch (err) {
    if (server) stopProcessTree(server);
    if (hello) stopProcessTree(hello);
    throw err;
  }
  process.env.HK_E2E_BASE_URL = baseUrl;
  process.env.HK_E2E_LINKS = JSON.stringify(links);
  return async () => {
    stopProcessTree(server!);
    if (hello) stopProcessTree(hello);
  };
}
