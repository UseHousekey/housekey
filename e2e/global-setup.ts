import { buildAndSeed, freePort, startHelloService, startServer, stopProcessTree, waitForHelloService, waitForServer } from './server';

export default async function globalSetup(): Promise<() => Promise<void>> {
  const port = await freePort();
  const baseUrl = `http://localhost:${port}`;
  const links = buildAndSeed(baseUrl);
  const helloPort = await freePort();
  const helloUrl = `http://localhost:${helloPort}`;
  process.env.HK_E2E_HELLO_URL = helloUrl;
  const hello = startHelloService(helloPort, baseUrl);
  let server: ReturnType<typeof startHelloService> | undefined;
  try {
    await waitForHelloService(helloUrl);
    server = await startServer(port);
    await waitForServer(baseUrl);
  } catch (err) {
    if (server) stopProcessTree(server);
    stopProcessTree(hello);
    throw err;
  }
  process.env.HK_E2E_BASE_URL = baseUrl;
  process.env.HK_E2E_LINKS = JSON.stringify(links);
  return async () => {
    stopProcessTree(server!);
    stopProcessTree(hello);
  };
}
