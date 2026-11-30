FROM node:24.21.0-bookworm-slim
WORKDIR /app
ENV PNPM_HOME=/pnpm \
    COREPACK_HOME=/pnpm/corepack \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    PATH=/pnpm:$PATH \
    HOME=/home/node \
    npm_config_verify_deps_before_run=false

RUN mkdir -p /pnpm \
    && corepack enable \
    && apt-get update && apt-get install -y --no-install-recommends curl ca-certificates tini \
    && rm -rf /var/lib/apt/lists/*

COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY apps/mcp/package.json ./apps/mcp/
COPY packages/db/package.json ./packages/db/
COPY packages/date-utils/package.json ./packages/date-utils/
COPY packages/meta/package.json ./packages/meta/
COPY packages/analytics/package.json ./packages/analytics/

# Full install (including devDependencies): the build step needs tsdown.
# --ignore-scripts also skips the root postinstall, which belongs to the
# crawler (playwright) and is unrelated to this image.
RUN package_manager=$(node -p "require('./package.json').packageManager") \
    && corepack prepare "$package_manager" --activate \
    && pnpm install --frozen-lockfile --filter "@mf-dashboard/mcp..." --ignore-scripts \
    && rm -rf /pnpm/store /var/lib/apt/lists/*

COPY . .

RUN pnpm --filter "@mf-dashboard/mcp" build \
    && mkdir -p /app/data

USER node

ENV MCP_TRANSPORT=http \
    MCP_PORT=8780

EXPOSE 8780

ENTRYPOINT ["/usr/bin/tini", "--", "node", "apps/mcp/dist/index.cjs"]
