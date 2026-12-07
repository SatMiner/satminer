FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS runtime

WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4173 \
    SATMINER_LEDGER_FILE=/var/lib/satminer/ledger.json

RUN install -d -m 0700 -o node -g node /var/lib/satminer

COPY package.json package-lock.json deployment.json server.mjs ./
RUN npm ci --omit=dev --ignore-scripts
COPY app/ ./app/
COPY lib/ ./lib/
COPY server/ ./server/

USER node
EXPOSE 4173
VOLUME ["/var/lib/satminer"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=3s \
    CMD ["node", "--input-type=module", "-e", "const r = await fetch('http://127.0.0.1:' + process.env.PORT + '/health', { signal: AbortSignal.timeout(3000) }); const state = await r.json(); if (!r.ok || !state.ok || state.liveEnabled !== false) process.exit(1)"]
ENTRYPOINT ["node", "server.mjs"]

FROM runtime AS test
COPY scripts/check.mjs scripts/mainnet-bootstrap.mjs scripts/mainnet-canary.mjs ./scripts/
COPY tests/ ./tests/
RUN npm test && npm run check

FROM runtime AS package
LABEL org.opencontainers.image.source="https://github.com/SatMiner/satminer" \
      org.opencontainers.image.description="SatMiner site and server-backed practice with simulated WBTC"
