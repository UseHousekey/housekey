// EXAMPLE app build. Housekey serves the built folder (dist) at /apps/notes/, so every URL in the
// output must be relative: base './'. The web app manifest and the icons live in public/ and are copied as is.
import { defineConfig } from 'vite';

// Optional faster loop: `npm run dev` in this folder next to `npm run dev` in the root (wrangler on
// :8787). Join through an invite link on :8787 first; the session cookie then also works here.
const target = 'http://localhost:8787';
const port = 5173;
const devOrigin = `http://localhost:${port}`;
const proxy = {
  target,
  // The framework refuses writes whose Origin isn't its own. Present this dev server's own requests
  // as same-origin, and pass any other Origin through unchanged so the framework still refuses it.
  configure: (p: {
    on(event: 'proxyReq', listener: (proxyReq: { setHeader(name: string, value: string): void }, req: { headers: Record<string, string | string[] | undefined> }) => void): void;
  }) =>
    p.on('proxyReq', (proxyReq, req) => {
      if (req.headers.origin === devOrigin) proxyReq.setHeader('origin', target);
    }),
};

export default defineConfig({
  base: './',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    modulePreload: { polyfill: false },
  },
  server: {
    port,
    strictPort: true,
    proxy: { '/api': proxy, '/_hk': proxy, '/manifest': proxy },
  },
});
