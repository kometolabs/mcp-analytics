# Build context: the repository root.
#   docker build -f packages/receiver/Dockerfile -t mcp-analytics-receiver .
# Targets: `receiver` (default; the published image) and `demo` (the synthetic
# demo's seed and MCP server, used by the repository's Compose demo profile).

# Node, pinned by digest so a re-pushed tag cannot change what gets built.
# Bump the tag and digest together (docker buildx imagetools inspect <tag>).
ARG NODE_IMAGE=node:26.13.1-alpine3.24@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5

FROM ${NODE_IMAGE} AS build
WORKDIR /src
# pnpm's official Alpine build, pinned by digest (the Node image ships no
# corepack). Keep the tag equal to packageManager in package.json.
COPY --from=ghcr.io/pnpm/pnpm:12.23.0-alpine@sha256:f0acb1f42d79e8221951554858d4474f3a48f4e287f612ad8bfd4ed874b4ab12 /opt/pnpm /opt/pnpm
RUN ln -s /opt/pnpm/pnpm /usr/local/bin/pnpm
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages
COPY examples ./examples
COPY sql ./sql
COPY grafana ./grafana
RUN pnpm install --frozen-lockfile --ignore-scripts
RUN pnpm -r build
# The receiver's published files and its production dependencies at the
# versions pnpm-lock.yaml pins, with the SDK copied in as a regular package.
RUN pnpm --filter @kometolabs/mcp-analytics-receiver deploy --prod --ignore-scripts /deploy \
  && chmod +x /deploy/dist/cli.js /deploy/dist/admin.js

# The synthetic demo runs from the workspace build.
FROM build AS demo
ENV NODE_ENV=production DEMO_HOST=0.0.0.0
USER node
EXPOSE 4318
CMD ["node", "examples/demo/dist/cli.js", "serve"]

# The receiver as the npm package ships it, with exactly the dependency
# versions the workspace was tested with; nothing is resolved at image build
# time. Both bins are on PATH: mcp-analytics-receiver (the default command)
# and mcp-analytics-admin. npm is removed: nothing runs it at runtime, and its
# bundled dependencies would otherwise ship (and carry advisories) in the image.
FROM ${NODE_IMAGE} AS receiver
WORKDIR /app
COPY --from=build /deploy /app
RUN ln -s /app/dist/cli.js /usr/local/bin/mcp-analytics-receiver \
  && ln -s /app/dist/admin.js /usr/local/bin/mcp-analytics-admin \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
ENV NODE_ENV=production MCP_ANALYTICS_HOST=0.0.0.0 MCP_ANALYTICS_PORT=4318 PATH=/app/node_modules/.bin:$PATH
USER node
EXPOSE 4318
CMD ["mcp-analytics-receiver"]
