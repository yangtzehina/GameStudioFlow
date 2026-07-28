FROM node:24-alpine AS build

WORKDIR /workspace

COPY package.json package-lock.json tsconfig.base.json ./
COPY apps/workflow-bridge/package.json apps/workflow-bridge/package.json
COPY packages/context-kernel/package.json packages/context-kernel/package.json
COPY packages/protocol/package.json packages/protocol/package.json
RUN npm ci --ignore-scripts

COPY apps/workflow-bridge/tsconfig.json apps/workflow-bridge/tsconfig.json
COPY apps/workflow-bridge/tsconfig.build.json apps/workflow-bridge/tsconfig.build.json
COPY apps/workflow-bridge/src apps/workflow-bridge/src
RUN npm --workspace @gamestudioflow/workflow-bridge run build

FROM node:24-alpine AS runtime

ENV DATABASE_PATH=/var/lib/gamestudioflow/workflow-bridge.sqlite
ENV HOST=0.0.0.0
ENV NODE_ENV=production
ENV PORT=8787

WORKDIR /app

COPY apps/workflow-bridge/package.json ./
COPY --from=build --chown=node:node \
  /workspace/apps/workflow-bridge/dist \
  ./dist

RUN mkdir -p /var/lib/gamestudioflow \
    && chown node:node /var/lib/gamestudioflow

USER node

EXPOSE 8787
VOLUME ["/var/lib/gamestudioflow"]

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD wget --quiet --spider http://127.0.0.1:8787/healthz || exit 1

CMD ["node", "dist/index.js"]
