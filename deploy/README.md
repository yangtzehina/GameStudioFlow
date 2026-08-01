# Local deployment

This Compose slice runs Mattermost, its PostgreSQL database, and the
GameStudioFlow Workflow Bridge.

Kandev remains an independently installed Agent runtime because its launcher,
credentials, Agent CLIs, worktrees, Agent sandbox, and upgrade lifecycle differ
from the collaboration stack. Set `KANDEV_URL` to the authenticated private
endpoint reachable from the Bridge container.

## Bootstrap the one-host layout (Linux reference)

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
export KANDEV_SERVER_PORT=38429
export KANDEV_AGENT_STANDALONE_PORT=39429
export KANDEV_SERVER_HOST="127.0.0.1,$DOCKER_HOST_GATEWAY"
export AGENTCTL_LISTEN_HOST=127.0.0.1
: "${KANDEV_AUTH_JWTSECRET:?load a stable value from the host secret store}"
umask 0027
"$HOME/src/kandev/apps/backend/bin/kandev" __backend \
  -port "$KANDEV_SERVER_PORT"
```

At the audited commit, the `start` launcher's supervisor manifest uses a fixed
environment allowlist. It forwards the home and port variables above but does
not forward `KANDEV_AUTH_JWTSECRET` (or the auth feature and bind-host
overrides) to a restarted backend. A backend restarted through that manifest
can therefore use a new development secret or a broader bind than the operator
intended. For authenticated private validation, run `__backend` from the same
fixed binary under an operator-owned service/terminal that explicitly supplies
the environment shown above. Do not put the JWT secret in a command argument,
checked-in file, shell history, or log.

Use the loopback UI to complete initial admin setup and create a dedicated PAT
for Bridge. Configure the host firewall to accept port `38429` only from
loopback and Docker bridge ranges; do not publish it on a public interface.
Create one neutral Workflow/step, one structured non-passthrough Codex profile
with auto-approve/full-access disabled, and use the built-in
`exec-worktree` executor plus an empty worktree profile. Record their opaque
IDs for `.env`. The current pin still launches an unversioned ACP bridge, so
this remains a private validation setup rather than a production recipe.

## Apple Silicon Mac validation layout

Mac private validation does not require a Linux VM or cloud host. Use Docker
Desktop with Apple Virtualization Framework, Rosetta enabled, Kubernetes off,
and about 6 GB of Docker memory. Mattermost runs as `linux/amd64`; PostgreSQL
and Bridge remain native arm64. Run Kandev and Codex natively so Codex uses the
macOS Seatbelt sandbox.

Create the shared path as the signed-in, unprivileged Mac user:

```bash
export AGENT_WORKSPACE_ROOT="$HOME/GameStudioFlowAgent"
export AGENT_SOURCE_ROOT="$AGENT_WORKSPACE_ROOT/repositories"
export KANDEV_HOME_DIR="$AGENT_WORKSPACE_ROOT/kandev-home"
export KANDEV_TASKS_ROOT="$KANDEV_HOME_DIR/tasks"
export KANDEV_SHARED_GID=20
install -d -m 0750 \
  "$AGENT_WORKSPACE_ROOT" \
  "$AGENT_SOURCE_ROOT" \
  "$KANDEV_HOME_DIR" \
  "$KANDEV_TASKS_ROOT"
```

Install only Kandev's required `mise` and `pkgconf` prerequisites, check out the
same audited commit shown above, and build it with `mise exec -- make build`.
Do not run a broad bootstrap that installs unrelated software or rewrites shell
startup files. Because the pinned `start` supervisor does not preserve the full
auth environment, launch the exact built binary in `__backend` mode:

```bash
export KANDEV_CHECKOUT="$HOME/src/kandev"
test "$(git -C "$KANDEV_CHECKOUT" rev-parse HEAD)" = \
  5b2cd5954566fddf3ae1136f9a8ec2d12bc81324
: "${KANDEV_HOME_DIR:?set the dedicated Kandev home created above}"
export KANDEV_FEATURES_AUTH=true
export KANDEV_SERVER_HOST=127.0.0.1
export KANDEV_SERVER_PORT=38429
export KANDEV_AGENT_STANDALONE_PORT=39429
export AGENTCTL_LISTEN_HOST=127.0.0.1
: "${KANDEV_AUTH_JWTSECRET:?load a stable value from the Mac secret store}"
umask 0027
"$KANDEV_CHECKOUT/apps/backend/bin/kandev" __backend \
  -port "$KANDEV_SERVER_PORT"
```

Keep the JWT value outside the repository and `deploy/.env`; Bridge does not
need it. `AGENTCTL_LISTEN_HOST` is also required: at the pinned Kandev commit,
authenticated agentctl control and instance servers otherwise default to all
interfaces, while some internal MCP transport routes intentionally omit Bearer
authentication. The loopback override covers both the control port and the
dynamic instance range without changing Kandev source. The Bridge container
reaches the main Kandev loopback listener through
`http://host.docker.internal:38429`. If that route does not work on the selected
Docker Desktop networking mode, stop the validation rather than changing the
bind to `0.0.0.0`.

Keep a local, uncommitted Compose override such as:

```yaml
services:
  mattermost:
    platform: linux/amd64
```

The checked-in Compose already binds Mattermost and Bridge to `127.0.0.1` and
uses identical, read-only absolute-path mounts. Put the three Compose path
values above plus `KANDEV_SHARED_GID=20` in the ignored `deploy/.env`.

After Kandev is ready and before starting or restarting Bridge, verify that the
configured opaque PAT still authenticates and that its matching server-side
record is not expired. This check consumes the token from the environment,
matches only its non-secret eight-character display prefix, and never prints
the raw token or API response:

```bash
(
  set -o pipefail
  : "${KANDEV_URL:?set the private Kandev URL}"
  : "${KANDEV_TOKEN:?load the dedicated Bridge PAT from deploy/.env or a secret store}"
  KANDEV_PAT_DISPLAY_PREFIX="${KANDEV_TOKEN#kandev_pat_}"
  KANDEV_PAT_DISPLAY_PREFIX="${KANDEV_PAT_DISPLAY_PREFIX%%_*}"
  export KANDEV_PAT_DISPLAY_PREFIX
  curl --fail --silent --show-error \
    --header "Authorization: Bearer $KANDEV_TOKEN" \
    "${KANDEV_URL%/}/api/v1/auth/tokens" |
    node -e '
      let body = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", chunk => { body += chunk; });
      process.stdin.on("end", () => {
        const records = JSON.parse(body).tokens;
        const record = records.find(
          item => item.prefix === process.env.KANDEV_PAT_DISPLAY_PREFIX,
        );
        const safetyWindowMs = 5 * 60 * 1000;
        const expiryMs = record?.expires_at
          ? Date.parse(record.expires_at)
          : undefined;
        if (
          !record ||
          (expiryMs !== undefined &&
            (!Number.isFinite(expiryMs) ||
              expiryMs <= Date.now() + safetyWindowMs))
        ) {
          console.error("Configured Kandev PAT is missing, expired, or near expiry");
          process.exit(1);
        }
      });
    '
)
```

If the check fails, mint a replacement PAT in the authenticated Kandev UI and
replace only the ignored local `KANDEV_TOKEN` value before bringing Bridge up.
Never paste either the PAT or JWT secret into documentation, chat, command
output, or committed configuration.

## Start the collaboration stack

```bash
cd deploy
cp .env.example .env
```

Edit `.env` to set a strong PostgreSQL password, a pinned Mattermost image, the
public Mattermost site URL, the real Kandev endpoint, the exact audited
`KANDEV_AGENT_PROFILE_ID`, Kandev workspace/workflow/step/executor IDs, the
three exact paths created above, and the dedicated Kandev PAT. Set
`KANDEV_SHARED_GID` to the numeric group printed above.
`POSTGRES_PASSWORD` is interpolated into a URI, so use only RFC 3986 unreserved
characters (`A-Z a-z 0-9 . _ ~ -`). Never select an auto-approve or full-access
profile.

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

- Mattermost: `http://127.0.0.1:8065`
- Workflow Bridge: `http://localhost:8787/healthz`
- Workflow readiness: `http://localhost:8787/readyz`

## Add the Kandev-backed bot to Mattermost

Create a dedicated bot after the first Mattermost admin, team, and channel
exist. On the pinned Mattermost image, `bot create` explicitly rejects local
mode even though the inherited help displays a `--local` flag. Use the signed-in
UI instead (see the pinned
[`CreateBotCmd` precheck](https://github.com/mattermost/mattermost/blob/v11.7.7/server/cmd/mmctl/commands/bot.go#L29-L37)):

1. Open **System Console → Integrations → Bot Accounts**, enable bot account
   creation, and save.
2. Open **Integrations → Bot Accounts → Add Bot Account**. Create
   `gamestudioflow-agent` with display name `GameStudioFlow Agent` and the
   ordinary **Member** role. Leave `post:all`, `post:channels`, and System Admin
   disabled.
3. Copy the one-time token directly into the ignored local `.env` as
   `MATTERMOST_BOT_TOKEN`; never commit it or paste it into chat or logs.
4. Add the bot account to the intended Team, then add it as a member of the
   intended Channel.

Obtain the human user's and Channel's stable 26-character IDs from the System
Console, authenticated REST API, or a supported `mmctl` read command, and place
them in `MATTERMOST_ALLOWED_USER_IDS` and `MATTERMOST_ALLOWED_CHANNEL_IDS`.
An authenticated remote `mmctl bot create` is also suitable; local mode is not.
Generate `MATTERMOST_ACTION_SECRET` with a cryptographically secure generator,
for example `openssl rand -hex 32`. Set:

```dotenv
MATTERMOST_BOT_USERNAME=gamestudioflow-agent
MATTERMOST_ACTION_URL=http://workflow-bridge:8787/mattermost/actions
MATTERMOST_ALLOWED_USER_IDS=<user-id>
MATTERMOST_ALLOWED_CHANNEL_IDS=<channel-id>
MATTERMOST_REPOSITORIES_JSON={"combat":"/srv/gamestudioflow-agent/repositories/combat"}
MATTERMOST_MAX_CONCURRENT_RUNS=1
MATTERMOST_INITIAL_BACKFILL_DAYS=30
MATTERMOST_INITIAL_BACKFILL_MAX_POSTS=10000
MATTERMOST_PARTICIPATION_LEASE_MS=86400000
```

`MATTERMOST_REPOSITORIES_JSON` is an administrative allowlist; chat commands
accept only its aliases and never arbitrary filesystem paths. Restart the
Bridge after changing these settings, then send:

```text
@gamestudioflow-agent help
@gamestudioflow-agent run combat Implement the requested change and run tests
@gamestudioflow-agent 请修复 combat 仓库中的格挡判定并运行测试
```

An authorized mention anywhere in a post starts a repository-bound, sandboxed
Kandev/Codex Agent Turn immediately; there is no new Draft or confirmation
button. It also opens a 24-hour participation lease for that Thread, so later
authorized replies can wake a new, independent single-Turn Run without another
mention. Ordinary channel messages are indexed as metadata only and never call
the model. Use `@gamestudioflow-agent stop` to end the Thread lease. With one
repository alias this works without a separate routing provider. With multiple
aliases, configure the optional strict-JSON repository router or use the
deterministic `run <alias> <instruction>` command. The router only selects an
allowlisted repository and display title: it does not decide whether the request
is a question or a coding task. Codex makes that decision in the Agent Turn.
Final text with a clean worktree is posted to the source Thread without a
Candidate; verified non-empty changes enter the existing Candidate
Gate. The explicit `run` command remains the strict code-producing path.

The Compose file sets Mattermost's untrusted-internal-connection allowlist to
the single hostname `workflow-bridge`, which is needed for message-action
callbacks from Draft cards created by an older deployment. New messages do not
create such cards, but the legacy callback remains so already-issued signed
cards can settle. Do not replace the hostname with a broad Docker/private CIDR;
Mattermost's SSRF protection applies to webhooks, slash commands, and message
actions.

## Current boundary

At startup the Bridge opens its SQLite Context Kernel. `/readyz` checks the
Kernel and performs a live Kandev/Codex capability negotiation, so the Compose
health check remains unhealthy when Kandev or the selected Codex profile is not
ready. `ARTIFACT_DIRECTORY` stores content-addressed Candidate Diff/manifest
blobs in the same named volume.

When the bot token is present, the service receives Mattermost posts over an
authenticated WebSocket. Deterministic commands and addressed natural language
start a repository-bound Kandev Task/Session through the same audited runtime
boundary as the CLI. `POST /mattermost/actions` is a legacy compatibility
callback only for signed Draft cards that already exist; the current ingress
does not create new Drafts. For a code-changing outcome, Candidate collection
runs host Git against the exact worktree path returned by Kandev. The Bridge and Kandev
executor must therefore see the worktree through the same absolute path, and
both source and worktree must be strict descendants of
`AGENT_WORKSPACE_ROOT`. Source should be below `AGENT_SOURCE_ROOT`; generated
worktrees are below `KANDEV_TASKS_ROOT` at the audited pin.

Mattermost transport state (inbox dedupe, thread/run bindings, legacy Draft
decisions, and reply outbox) is persisted beside the Context Kernel. A command
or nonempty natural-language mention returns a `run_id` immediately while the
bounded background service launches Kandev. A text-only outcome is delivered by
the outbox and has no Candidate to approve or promote. Approval records the
authenticated Mattermost user only for a real Candidate. Promotion calls the
Kernel freshness/evidence/approval/CAS gate; it never commits, pushes, or creates
a PR. Without trusted CI Evidence, the expected Candidate decision is `HOLD`.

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
Recovery is isolated per Run: a failed subscription is followed by a reconnect,
an authoritative liveness read, conditional turn cancel, and force-stop
convergence; later Runs are still recovered. Cleanup
retries are currently in-memory, so another crash can still lose the retry
intent.

Compose gives Bridge a 120-second stop grace period. This covers the audited
95-second unknown-`start_created` fence plus drain margin; reducing it can let
Docker send `SIGKILL` before a starting Run has finished fail-closed cleanup.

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

The pinned Kandev writes the provider's `session/new` defaults before its
requested ACP model/config updates finish. Bridge therefore treats the
post-start `agent_profile_snapshot.model` as a mutable UI projection, not as
execution provenance. A fresh M1 launch remains in readiness until the
write-once provider baseline exists and `runtime_config`, `acp_model_state`,
the model/mode selectors, and `session_mode` agree with the audited Codex
profile in two consecutive reads. The normalized attestation is pinned to the
Run and rechecked during reconciliation, candidate sealing, and Promotion
freshness. A transition that never converges fails closed and produces no
Output.

After Kandev's asynchronous `session.stop` ACK, the Bridge waits until
`task.session.status` reports `is_agent_running=false`. The pinned Kandev may
report that value before asynchronous runtime teardown has fully completed, and
it does not make the Session irreversibly closed. Consequently this deployment is not
production-ready: until upstream supplies a restricted M1 mode, Kandev
must remain a trusted single-user control plane, and the holder of the Bridge
PAT must not resume/spawn/mutate a Session after candidate sealing.

For a private validation deployment, place exposed collaboration services
behind TLS, keep Kandev on a private network or VPN, pin all image and source
versions, and back up the named volumes. Run Kandev and Agent CLIs where Codex
can use its normal sandbox: Seatbelt on macOS or `workspace-write` with
bubblewrap/unprivileged user namespaces on Linux. Use only `exec-worktree`; the
sparse mounts share only the source and `<KANDEV_HOME_DIR>/tasks` subtrees at
the same absolute paths, never the rest of Kandev home, Agent credentials, or
unrelated repositories. Keep auto-approve and full access disabled. The
audited Kandev source currently
starts `@agentclientprotocol/codex-acp` through unversioned `npx`; treat the
missing ACP package version and executable digest attestation as a production
blocker. The semantic live model/mode attestation above does not prove those
artifact bytes.

The validated Apple Silicon Mac topology uses Docker Desktop for Mattermost/
PostgreSQL/Bridge and native Kandev/Codex. The checked-in Compose already binds
published ports to loopback. The temporary Mac override only pins Mattermost to
`linux/amd64`; use Docker Desktop's Apple Virtualization Framework with Rosetta
for that container. Do not expose validation ports to the LAN or Internet.
