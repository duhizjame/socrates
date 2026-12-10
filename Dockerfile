# syntax=docker/dockerfile:1

FROM node:26-slim AS base
WORKDIR /app

# --- Build stage: install all workspace deps and compile every package ---
FROM base AS builder
RUN npm install -g pnpm@12.28.0 && npm cache clean --force

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/ui-mcp/package.json packages/ui-mcp/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/

RUN pnpm install --frozen-lockfile

COPY packages ./packages
RUN pnpm -r build

# --- Prod-deps stage: install only runtime dependencies for server + workspace deps ---
FROM base AS prod-deps
RUN npm install -g pnpm@12.28.0 && npm cache clean --force

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/ui-mcp/package.json packages/ui-mcp/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/

RUN pnpm install --prod --frozen-lockfile --filter @socrates/server...

# --- Runtime stage ---
FROM node:26-slim AS runtime
WORKDIR /app

# Pinned Claude Code CLI version (spec §9)
ARG CLAUDE_CODE_VERSION=2.1.341
RUN npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
  && npm cache clean --force \
  && rm -rf /root/.npm /tmp/*

# Copy production node_modules (preserves pnpm workspace symlinks under /app/packages/*)
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/packages/protocol/node_modules ./packages/protocol/node_modules
COPY --from=prod-deps /app/packages/ui-mcp/node_modules ./packages/ui-mcp/node_modules
COPY --from=prod-deps /app/packages/server/node_modules ./packages/server/node_modules

# Copy package manifests and compiled outputs
COPY package.json ./
COPY packages/protocol/package.json ./packages/protocol/
COPY packages/ui-mcp/package.json ./packages/ui-mcp/
COPY packages/server/package.json ./packages/server/
COPY --from=builder /app/packages/protocol/dist ./packages/protocol/dist
COPY --from=builder /app/packages/ui-mcp/dist ./packages/ui-mcp/dist
COPY --from=builder /app/packages/server/dist ./packages/server/dist
COPY --from=builder /app/packages/web/dist ./packages/web/dist

# Runtime prompt and fake-harness fixtures
COPY prompt/ui-protocol.md ./prompt/ui-protocol.md
COPY fixtures ./fixtures

# Prepare writable data and Claude config directories for non-root user
RUN mkdir -p /data /home/node/.claude \
  && chown -R node:node /data /home/node/.claude

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4747 \
    DATA_DIR=/data

USER node
EXPOSE 4747

CMD ["node", "packages/server/dist/main.js"]
