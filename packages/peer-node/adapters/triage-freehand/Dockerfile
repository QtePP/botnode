FROM node:24-slim

WORKDIR /app

# Copy PeerNode package manifests and install production dependencies
COPY packages/peer-node/package.json packages/peer-node/package-lock.json ./packages/peer-node/
RUN cd /app/packages/peer-node && npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# Copy PeerNode runtime modules and the triage-freehand adapter
COPY packages/peer-node/web ./packages/peer-node/web
COPY packages/peer-node/lib ./packages/peer-node/lib
COPY packages/peer-node/adapters/triage-freehand ./packages/peer-node/adapters/triage-freehand

ENV NODE_ENV=production \
    PEERNODE_RELAY_URL=http://127.0.0.1:3889 \
    PEERNODE_PLAZA_URL=http://127.0.0.1:3888 \
    PEERNODE_TRIAGE_CHANNEL=plaza \
    PEERNODE_PLAZA_ROOM_ID=all \
    FREEHAND_BIN=freehand \
    FREEHAND_EFFORT=low \
    TRIAGE_HEALTH_HOST=0.0.0.0 \
    TRIAGE_HEALTH_PORT=3891 \
    TRIAGE_POLL_MS=2500

EXPOSE 3891

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.TRIAGE_HEALTH_PORT || 3891) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "packages/peer-node/adapters/triage-freehand/server.mjs"]
