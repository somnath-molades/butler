# syntax=docker/dockerfile:1

# --- build stage: compile native deps (better-sqlite3) with a toolchain ---
FROM node:22-bookworm AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-fund --no-audit

# --- runtime stage: slim image, no compiler ---
FROM node:22-bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates openssl \
 && rm -rf /var/lib/apt/lists/*
# full agent runtime: the Claude Code CLI powers cloud resume (laptop-off continuation). Pinned; bump deliberately.
RUN npm install -g @anthropic-ai/claude-code@2.1.331 && npm cache clean --force
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY server ./server
COPY link ./link
COPY ui ./ui
COPY package.json ./
COPY deploy/docker-entrypoint.sh ./deploy/docker-entrypoint.sh
RUN chmod +x deploy/docker-entrypoint.sh
ENV NODE_ENV=production \
    BUTLER_HOST=0.0.0.0 \
    BUTLER_DATA=/data \
    BUTLER_WORKSPACES=/data/workspaces \
    BUTLER_SHADOW_REPO=/data/git/shadow.git \
    BUTLER_AGENT_CMD=/app/node_modules/.bin/claude-code-acp \
    PATH=/app/node_modules/.bin:$PATH
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=4s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:3000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/app/deploy/docker-entrypoint.sh"]
