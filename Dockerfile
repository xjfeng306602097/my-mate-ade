FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git tini \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -o node -g node -m 0700 /data /workspace
WORKDIR /opt/ade

FROM runtime AS build
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
# Skip Electron's desktop download. Only the Linux PTY needs a native install.
RUN npm ci --ignore-scripts --no-fund --no-audit \
    && npm_config_nodedir=/usr/local npm rebuild node-pty
COPY tsconfig.json LICENSE NOTICE ./
COPY src/ src/
COPY web/ web/
COPY android/src/ android/src/
COPY scripts/ scripts/
COPY cloudflare-relay/ cloudflare-relay/
RUN npm run build && npm run verify:build \
    && npm prune --omit=dev --ignore-scripts --no-fund --no-audit \
    && node -e "require('node-pty')"

FROM runtime
LABEL org.opencontainers.image.title="My Mate ADE headless" org.opencontainers.image.licenses="Apache-2.0"
COPY --from=build /opt/ade/package.json /opt/ade/LICENSE /opt/ade/NOTICE ./
COPY --from=build /opt/ade/dist/ dist/
COPY --from=build /opt/ade/web/ web/
COPY --from=build /opt/ade/scripts/ade-cli.mjs scripts/
COPY --from=build /opt/ade/node_modules/ node_modules/
ENV NODE_ENV=production
USER node
EXPOSE 6385
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node","-e","fetch('http://127.0.0.1:6385/healthz').then(async r=>{if(!r.ok||!(await r.json()).ok) process.exit(1)}).catch(()=>process.exit(1))"]
ENTRYPOINT ["/usr/bin/tini","--","node","--experimental-sqlite","scripts/ade-cli.mjs","serve","--host","0.0.0.0","--port","6385","--store","/data"]
CMD ["--access","read","--workspace","/workspace"]
