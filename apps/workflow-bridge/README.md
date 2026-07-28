# Workflow Bridge

`workflow-bridge` is the thin integration boundary between Mattermost, Kandev,
and `@gamestudioflow/context-kernel`.

This first slice deliberately has no outbound calls and does not open or mutate
the configured database. It validates configuration at startup and exposes:

- `GET /healthz` — process liveness.
- `GET /readyz` — configuration readiness only.

Kandev session control, Mattermost commands/webhooks, Context persistence, and
Promotion are intentionally outside this slice.

## Requirements

- Node.js 24 or newer.
- npm 11 or newer.

## Configuration

| Variable | Required | Description |
| --- | --- | --- |
| `DATABASE_PATH` | yes | Future SQLite database path. |
| `MATTERMOST_URL` | yes | Absolute HTTP(S) base URL for Mattermost. |
| `KANDEV_URL` | yes | Absolute HTTP(S) base URL for Kandev. |
| `HOST` | no | Listen address; defaults to `0.0.0.0`. |
| `PORT` | no | Listen port; defaults to `8787`. |

The service stores parsed URLs only in memory and never logs their credentials.

## Run locally

```bash
cd ../..
npm install
export DATABASE_PATH=/tmp/workflow-bridge.sqlite
export MATTERMOST_URL=http://127.0.0.1:8065
export KANDEV_URL=http://127.0.0.1:8080
npm --workspace @gamestudioflow/workflow-bridge run dev
```

Then verify the service:

```bash
curl --fail http://127.0.0.1:8787/healthz
curl --fail http://127.0.0.1:8787/readyz
```

## Verify

```bash
npm --workspace @gamestudioflow/workflow-bridge run typecheck
npm --workspace @gamestudioflow/workflow-bridge test
npm --workspace @gamestudioflow/workflow-bridge run build
```

The eventual Context Kernel import should remain behind a small application
interface. This package does not depend on an API that has not yet been
stabilized.
