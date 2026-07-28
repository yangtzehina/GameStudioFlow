# Local deployment

This Compose slice runs Mattermost, its PostgreSQL database, and the
GameStudioFlow Workflow Bridge.

Kandev remains an independently installed Agent runtime because its launcher,
credentials, Agent CLIs, worktrees, Linux sandbox, and upgrade lifecycle differ
from the collaboration stack. Set `KANDEV_URL` to the authenticated private
endpoint reachable from the Bridge container.

## Bootstrap the one-host layout

The audited Kandev commit does not honor a separately configurable task
worktree base: its worktree provider uses `<KANDEV_HOME_DIR>/tasks`. Keep that
home below the common Agent root, but expose only its `tasks` child to Bridge.
Keep source repositories in a sibling so Kandev storage maintenance does not
classify them as task directories.

Run Kandev as the same dedicated, unprivileged host user that owns these
directories:

```bash
export AGENT_WORKSPACE_ROOT=/srv/gamestudioflow-agent
export KANDEV_SHARED_GID="$(id -g)"
sudo install -d -o "$(id -u)" -g "$KANDEV_SHARED_GID" -m 2750 \
  "$AGENT_WORKSPACE_ROOT" \
  "$AGENT_WORKSPACE_ROOT/repositories" \
  "$AGENT_WORKSPACE_ROOT/kandev-home" \
  "$AGENT_WORKSPACE_ROOT/kandev-home/tasks"
```

The long-form Compose bind mounts use `create_host_path: false`, so a typo
fails instead of silently creating a root-owned host directory.

Clone and build the exact audited Kandev source rather than a moving release:

```bash
mkdir -p "$HOME/src"
git clone https://github.com/kdlbs/kandev.git "$HOME/src/kandev"
git -C "$HOME/src/kandev" checkout --detach \
  5b2cd5954566fddf3ae1136f9a8ec2d12bc81324
(
  cd "$HOME/src/kandev"
  scripts/bootstrap-dev-env --without-hooks
  export PATH="$HOME/.local/bin:$PATH"
  mise exec -- make build
)
```

Install and authenticate Codex under that same host user. Start Kandev with
auth enabled, a stable JWT secret, the required home, and only loopback plus
the Docker host-gateway address:

```bash
export DOCKER_HOST_GATEWAY="$(
  docker network inspect bridge \
    --format '{{(index .IPAM.Config 0).Gateway}}'
)"
export KANDEV_HOME_DIR="$AGENT_WORKSPACE_ROOT/kandev-home"
export KANDEV_FEATURES_AUTH=true
export KANDEV_AUTH_JWTSECRET=replace-with-a-stable-random-secret
export KANDEV_SERVER_HOST="127.0.0.1,$DOCKER_HOST_GATEWAY"
umask 0027
"$HOME/src/kandev/apps/backend/bin/kandev" start --port 38429
```

Use the loopback UI to complete initial admin setup and create a dedicated PAT
for Bridge. Configure the host firewall to accept port `38429` only from
loopback and Docker bridge ranges; do not publish it on a public interface.
Create one neutral Workflow/step, one structured non-passthrough Codex profile
with auto-approve/full-access disabled, and use the built-in
`exec-worktree` executor plus an empty worktree profile. Record their opaque
IDs for `.env`. The current pin still launches an unversioned ACP bridge, so
this remains a private validation setup rather than a production recipe.

## Start the collaboration stack

```bash
cd deploy
cp .env.example .env
```

Edit `.env` to set a strong PostgreSQL password, a pinned Mattermost image, the
public Mattermost site URL, the real Kandev endpoint, the exact audited
`KANDEV_AGENT_PROFILE_ID`, the three exact paths created above, and the
dedicated Kandev PAT. Set `KANDEV_SHARED_GID` to the numeric group printed
above. `POSTGRES_PASSWORD` is interpolated into a URI, so use only RFC 3986
unreserved characters (`A-Z a-z 0-9 . _ ~ -`). Never select an auto-approve
or full-access profile.

The simplest M1 topology is one host: Mattermost and Bridge in Compose, with
Kandev and Agent CLIs running natively as an unprivileged user. Compose builds
a sparse read-only view from `AGENT_SOURCE_ROOT` and `KANDEV_TASKS_ROOT` at
their identical absolute paths. It never mounts the Kandev home wholesale, so
`data/`, the master key, and CLI credentials stay outside Bridge. A private
`workflow-bridge-control` volume holds host-owned Git metadata outside Agent
writable roots. Set `KANDEV_SHARED_GID` to the host user's numeric group;
Compose adds only that supplementary group to Bridge, and Kandev's `0027`
umask plus setgid directories keep future worktrees group-readable. Git
metadata discovery marks only the already-canonicalized worktree as
`safe.directory`, so no broad wildcard is needed. Then run:

```bash
docker compose config
docker compose up --build --detach
docker compose ps
```

Health endpoints:

- Mattermost: `http://localhost:8065`
- Workflow Bridge: `http://localhost:8787/healthz`
- Workflow readiness: `http://localhost:8787/readyz`

## Current boundary

At startup the Bridge opens its SQLite Context Kernel. `/readyz` checks the
Kernel and performs a live Kandev/Codex capability negotiation, so the Compose
health check remains unhealthy when Kandev or the selected Codex profile is not
ready. `ARTIFACT_DIRECTORY` stores content-addressed Candidate Diff/manifest
blobs in the same named volume.

The service still does not expose Mattermost command/webhook mutations.
The M1 Task/Session execution path is a separate operator-run CLI and therefore
is not started by this Compose file. Candidate collection runs host Git against
the exact worktree path returned by Kandev. The Bridge/CLI and Kandev executor
must therefore see the worktree through the same absolute path, and both source
and worktree must be strict descendants of `AGENT_WORKSPACE_ROOT`. At the
audited pin, source should be below `AGENT_SOURCE_ROOT` and generated worktrees
will be below `KANDEV_TASKS_ROOT`.

Run the compiled M1 CLI inside the existing Bridge container so it shares the
same SQLite Kernel, CAS, and read-only workspace mount:

```bash
docker compose exec workflow-bridge \
  npm -w @gamestudioflow/workflow-bridge run m1:slice:prod -- \
  --repo /srv/gamestudioflow-agent/repositories/game-repository \
  --workspace-id <workspace-id> \
  --workflow-id <workflow-id> \
  --workflow-step-id <workflow-step-id> \
  --executor-id exec-worktree \
  --executor-profile-id <worktree-profile-id>
```

Replace `/srv/gamestudioflow-agent` with the exact value from `.env`. The
container uses `KANDEV_AGENT_PROFILE_ID` from its environment; an explicit
`--profile-id`, if supplied, must match it. Normally the CLI owns and waits for
the Run it creates. The Bridge supervisor adopts only executions present when
the service starts; it does not periodically claim Runs created later because
no persistent ownership lease exists. If this CLI dies abnormally, restart
`workflow-bridge` to trigger startup recovery.
Recovery is isolated per Run: a failed subscription is followed by a reconnect
plus cancel/force-stop attempt, and later Runs are still recovered. Cleanup
retries are currently in-memory, so another crash can still lose the retry
intent.

The M1 adapter is pinned to Kandev commit
`5b2cd5954566fddf3ae1136f9a8ec2d12bc81324`. The `v0.82.0` release is not
compatible with the M1 settlement contract because its Session DTO lacks the
live activity fields used to prove quiescence; it also predates an upstream
multi-user authorization fix. A development instance based on that release
must remain loopback-only and single-trusted-user. Do not expose it directly to
an untrusted or multi-user network.

The audited pin still registers 29 built-in Task MCP tools; an empty profile
MCP config does not remove them. They include cross-Task operations,
plan/walkthrough/review writes, repository/workspace mutation, interaction,
step completion, and reads of unfrozen control-plane state. The current Bridge
rejects every persisted built-in `*_kandev` invocation, including the pinned
backend's real `tool_execute` title/content shape; ambiguous empty shell records
also fail closed. Detection is still after invocation and therefore cannot
undo a mutation that already happened.
It also cannot turn Kandev's asynchronous `session.stop` ACK into proof that
the executor process has irreversibly exited. Consequently this M1 deployment
is not production-ready: until upstream supplies a restricted M1 mode, Kandev
must remain a trusted single-user control plane, and the holder of the Bridge
PAT must not resume/spawn/mutate a Session after candidate sealing.

For a private validation deployment, place exposed collaboration services
behind TLS, keep Kandev on a private network or VPN, pin all image and source
versions, and back up the named volumes. Run Kandev and Agent CLIs on a
Linux host where Codex can use its normal `workspace-write` sandbox
(bubblewrap plus unprivileged user namespaces). Use only `exec-worktree`; the
sparse mounts share only the source and `<KANDEV_HOME_DIR>/tasks` subtrees at
the same absolute paths, never the rest of Kandev home, Agent credentials, or
unrelated repositories. Keep auto-approve and full access disabled. The
audited Kandev source currently
starts `@agentclientprotocol/codex-acp` through unversioned `npx`; treat the
missing runtime version/digest attestation as a production blocker.

This VM did not provide Docker, so the checked-in Compose configuration has not
been runtime-validated here; application builds and contract tests are a
separate verification track.
