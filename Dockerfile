# syntax=docker/dockerfile:1

# Node 22 on Debian 12. The tag follows Node 22's patch releases; run `docker compose build --pull`
# (or `docker build --pull`) to pick them up, or pin a digest here for byte-for-byte rebuilds.
ARG NODE_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS build
WORKDIR /src
COPY . .
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
RUN npm run build:node

FROM ${NODE_IMAGE}
ENV NODE_ENV=production \
    PORT=8787 \
    DATABASE_PATH=/data/housekey.db
WORKDIR /app
# The server is one self-contained bundle, so the image needs no node_modules.
COPY --from=build /src/dist/server/server.mjs dist/server/server.mjs
COPY --from=build /src/dist/assets dist/assets
# Package managers are not needed at runtime; removing them keeps their dependencies out of the
# running container and out of image scans.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg \
  && mkdir -m 700 /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8787
# fetch sends the Host header the server requires; the probe always goes to loopback, so it works
# whatever PUBLIC_ORIGIN says.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT || 8787}/api/hk/health`, { signal: AbortSignal.timeout(4000) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# Exec form, so Node is PID 1 and receives SIGTERM itself; it then drains for up to 8 seconds.
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/server/server.mjs"]
