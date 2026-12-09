# syntax=docker/dockerfile:1

# ==============================================================================
# VISCANER Backend + Web Production Image (Google Cloud Run)
# Multi-stage build:
#   1) builder    - compiles Vite frontend (dist/) & server bundle (dist-server/server.mjs)
#   2) prod-deps  - installs production-only runtime dependencies
#   3) runner     - minimal Node.js 22 non-root runtime listening on $PORT (default 8080)
#
# SECURITY:
#   - Never bake .env files, API keys, or Service Account JSON into this image.
#   - Inject all secrets at runtime via Google Cloud Run + Secret Manager.
# ==============================================================================

FROM oven/bun:1-slim AS builder
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY . .
RUN rm -rf public/assets/aistudio && \
    bun run build && \
    bun run build:server && \
    rm -rf dist/assets/aistudio

FROM oven/bun:1-slim AS prod-deps
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile

FROM node:22-slim AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080

COPY --from=prod-deps --chown=node:node /app/package.json ./package.json
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/dist ./dist
COPY --from=builder --chown=node:node /app/dist-server ./dist-server

USER node

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist-server/server.mjs"]
