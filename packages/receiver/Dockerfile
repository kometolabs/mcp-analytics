# Build context: the repository root.
#   docker build -f packages/receiver/Dockerfile -t mcp-analytics-receiver .
# Targets: `receiver` (default; the published image) and `demo` (the synthetic
# demo's seed and MCP server, used by the repository's Compose demo profile).

FROM node:26.13.1-alpine3.24 AS build
WORKDIR /src
RUN npm install --global pnpm@12.23.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages
COPY examples ./examples
COPY sql ./sql
COPY grafana ./grafana
RUN pnpm install --frozen-lockfile --ignore-scripts
RUN pnpm -r build
RUN pnpm --filter @kometolabs/mcp-analytics --filter @kometolabs/mcp-analytics-receiver pack --pack-destination /packed

# The synthetic demo runs from the workspace build.
FROM build AS demo
ENV NODE_ENV=production DEMO_HOST=0.0.0.0
USER node
EXPOSE 4318
CMD ["node", "examples/demo/dist/cli.js", "serve"]

# The receiver as an operator installs it: the packed SDK and receiver tarballs
# and their production dependencies. Both bins are on PATH:
# mcp-analytics-receiver (the default command) and mcp-analytics-admin.
FROM node:26.13.1-alpine3.24 AS receiver
WORKDIR /app
COPY --from=build /packed /tmp/packed
RUN npm install --omit=dev --no-audit --no-fund --no-update-notifier /tmp/packed/*.tgz \
  && rm -rf /tmp/packed /root/.npm
ENV NODE_ENV=production MCP_ANALYTICS_HOST=0.0.0.0 MCP_ANALYTICS_PORT=4318 PATH=/app/node_modules/.bin:$PATH
USER node
EXPOSE 4318
CMD ["mcp-analytics-receiver"]
