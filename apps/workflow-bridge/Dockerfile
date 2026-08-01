FROM node:24-alpine AS build

WORKDIR /workspace

COPY package.json package-lock.json tsconfig.base.json ./
COPY apps/workflow-bridge/package.json apps/workflow-bridge/package.json
COPY packages/agent-runtime/package.json packages/agent-runtime/package.json
COPY packages/context-kernel/package.json packages/context-kernel/package.json
COPY packages/kandev-adapter/package.json packages/kandev-adapter/package.json
COPY packages/local-agent-runtime/package.json packages/local-agent-runtime/package.json
COPY packages/protocol/package.json packages/protocol/package.json
RUN npm ci --ignore-scripts

COPY apps/workflow-bridge/tsconfig.json apps/workflow-bridge/tsconfig.json
COPY apps/workflow-bridge/tsconfig.build.json apps/workflow-bridge/tsconfig.build.json
COPY apps/workflow-bridge/src apps/workflow-bridge/src
COPY packages/agent-runtime/tsconfig.json packages/agent-runtime/tsconfig.json
COPY packages/agent-runtime/tsconfig.build.json packages/agent-runtime/tsconfig.build.json
COPY packages/agent-runtime/src packages/agent-runtime/src
COPY packages/context-kernel/tsconfig.json packages/context-kernel/tsconfig.json
COPY packages/context-kernel/tsconfig.build.json packages/context-kernel/tsconfig.build.json
COPY packages/context-kernel/src packages/context-kernel/src
COPY packages/kandev-adapter/tsconfig.json packages/kandev-adapter/tsconfig.json
COPY packages/kandev-adapter/tsconfig.build.json packages/kandev-adapter/tsconfig.build.json
COPY packages/kandev-adapter/src packages/kandev-adapter/src
COPY packages/local-agent-runtime/tsconfig.json packages/local-agent-runtime/tsconfig.json
COPY packages/local-agent-runtime/tsconfig.build.json packages/local-agent-runtime/tsconfig.build.json
COPY packages/local-agent-runtime/src packages/local-agent-runtime/src
COPY packages/protocol/tsconfig.json packages/protocol/tsconfig.json
COPY packages/protocol/src packages/protocol/src
RUN npm run build

FROM node:24-alpine AS runtime

RUN apk add --no-cache git

ENV DATABASE_PATH=/var/lib/gamestudioflow/workflow-bridge.sqlite
ENV BRIDGE_CONTROL_ROOT=/var/lib/gamestudioflow-control
ENV HOST=0.0.0.0
ENV NODE_ENV=production
ENV PORT=8787

WORKDIR /workspace

COPY package.json package-lock.json tsconfig.base.json ./
COPY apps/workflow-bridge/package.json apps/workflow-bridge/package.json
COPY packages/agent-runtime/package.json packages/agent-runtime/package.json
COPY packages/context-kernel/package.json packages/context-kernel/package.json
COPY packages/kandev-adapter/package.json packages/kandev-adapter/package.json
COPY packages/local-agent-runtime/package.json packages/local-agent-runtime/package.json
COPY packages/protocol/package.json packages/protocol/package.json
RUN npm ci --ignore-scripts --omit=dev

COPY --from=build --chown=node:node \
  /workspace/apps/workflow-bridge/dist \
  apps/workflow-bridge/dist
COPY --from=build --chown=node:node \
  /workspace/packages/agent-runtime/dist \
  packages/agent-runtime/dist
COPY --from=build --chown=node:node \
  /workspace/packages/context-kernel/dist \
  packages/context-kernel/dist
COPY --from=build --chown=node:node \
  /workspace/packages/kandev-adapter/dist \
  packages/kandev-adapter/dist
COPY --from=build --chown=node:node \
  /workspace/packages/local-agent-runtime/dist \
  packages/local-agent-runtime/dist
COPY --from=build --chown=node:node \
  /workspace/packages/protocol/dist \
  packages/protocol/dist

RUN mkdir -p \
      /var/lib/gamestudioflow \
      /var/lib/gamestudioflow-control \
    && chown node:node \
      /var/lib/gamestudioflow \
      /var/lib/gamestudioflow-control \
    && chmod 0700 \
      /var/lib/gamestudioflow \
      /var/lib/gamestudioflow-control

USER node

EXPOSE 8787
VOLUME ["/var/lib/gamestudioflow", "/var/lib/gamestudioflow-control"]

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD wget --quiet --spider http://127.0.0.1:8787/healthz || exit 1

CMD ["node", "apps/workflow-bridge/dist/index.js"]
