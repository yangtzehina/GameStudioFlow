# Local deployment

This Compose slice runs Mattermost, its PostgreSQL database, and the
GameStudioFlow Workflow Bridge.

Kandev remains an independently installed service because its launcher,
credentials, agent binaries, worktrees, and upgrade lifecycle differ from the
stateless collaboration stack. Set `KANDEV_URL` to the authenticated Kandev
endpoint reachable from the Bridge container.

## Start

```bash
cd deploy
cp .env.example .env
```

Edit `.env` to set a strong PostgreSQL password, a pinned Mattermost image, the
public Mattermost site URL, and the real Kandev endpoint. Then run:

```bash
docker compose config
docker compose up --build --detach
docker compose ps
```

Health endpoints:

- Mattermost: `http://localhost:8065`
- Workflow Bridge: `http://localhost:8787/healthz`

## Current boundary

The Bridge does not yet send requests to Mattermost or Kandev and does not open
its SQLite database. The configured URLs and path establish the deployment
contract for the next implementation slice without performing external writes.

For a production host, place both exposed services behind TLS, keep Kandev on a
private network or VPN, pin all image versions, and back up the named volumes.
