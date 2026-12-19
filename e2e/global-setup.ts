import { buildAndSeed, freePort, startWrangler, stopProcessTree, waitForServer } from './server';

export default async function globalSetup(): Promise<() => Promise<void>> {
  const port = await freePort();
  const baseUrl = `http://localhost:${port}`;
  const links = buildAndSeed(baseUrl);
  const server = startWrangler(port);
  try {
    await waitForServer(baseUrl);
  } catch (err) {
    stopProcessTree(server);
    throw err;
  }
  process.env.HK_E2E_BASE_URL = baseUrl;
  process.env.HK_E2E_LINKS = JSON.stringify(links);
  return async () => stopProcessTree(server);
}
