FROM node:24-bookworm-slim AS base
RUN corepack enable

WORKDIR /app

# Copy workspace root files
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY patches/ patches/

# Copy only the packages we need (mcp + directory + log-node).
# @atrib/directory is needed at runtime for the self-claim publish on boot
# (signClaim helper). Its WASM bridge artifacts ship inside
# packages/directory/wasm/ and load via dynamic import.
COPY packages/mcp/ packages/mcp/
COPY packages/directory/ packages/directory/
COPY services/log-node/ services/log-node/

# D054: bundle the public-explorer HTML + static assets (favicon, icons,
# OG images) so log-node can serve them. apps/dashboard/static/ holds the
# binary assets referenced by the HTML's <link> tags.
COPY apps/dashboard/ apps/dashboard/

# No package's install script runs in an image that gets deployed or published.
RUN pnpm install --frozen-lockfile --ignore-scripts --filter @atrib/log-node...
RUN pnpm --filter @atrib/mcp build
RUN pnpm --filter @atrib/directory build
RUN pnpm --filter @atrib/log-node build

EXPOSE 3100

ENV PORT=3100
ENV HOST=0.0.0.0

CMD ["node", "services/log-node/dist/main.js"]
