FROM node:26.13.1-alpine3.24

WORKDIR /app
RUN npm install --global pnpm@12.23.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages
COPY examples ./examples
COPY sql ./sql
RUN pnpm install --frozen-lockfile --ignore-scripts
RUN pnpm --filter @kometolabs/mcp-analytics-receiver... build

ENV NODE_ENV=production ANALYTICS_HOST=0.0.0.0 ANALYTICS_PORT=4318
USER node
EXPOSE 4318
CMD ["node", "packages/receiver/dist/cli.js"]
