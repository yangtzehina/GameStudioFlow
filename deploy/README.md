# Local deployment

This Compose slice runs Mattermost, its PostgreSQL database, and the
GameStudioFlow Workflow Bridge.

Kandev remains an independently installed Agent Host because its launcher,
credentials, Agent CLIs, worktrees, Linux sandbox, and upgrade lifecycle differ
from the collaboration stack. Set `KANDEV_URL` to the authenticated private
endpoint reachable from the Bridge container.

## Start

```bash
cd deploy
cp .env.example .env
```

Edit `.env` to set a strong PostgreSQL password, a pinned Mattermost image, the
public Mattermost site URL, the real Kandev endpoint, the exact audited
`KANDEV_AGENT_PROFILE_ID`, and an absolute `AGENT_WORKSPACE_ROOT`. Never select
an auto-approve or full-access profile. Both source repositories and Kandev
worktrees must live below that root; the Compose service bind-mounts it at the
identical container path. If Kandev is on another machine, provide a shared
filesystem mounted at that same path on both hosts. Keep the root narrow and
ensure the container's unprivileged `node` user can read the resulting
worktrees. Then run:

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
is not started by this Compose file. Candidate collection now runs host Git
against the exact worktree path returned by Kandev. The Bridge/CLI and Kandev
executor must therefore see the worktree through the same absolute path.
Compose mounts only the configured `AGENT_WORKSPACE_ROOT`; it cannot collect
candidates outside that root. `/readyz` checks Kandev capability, not whether a
future Session path is actually visible through the mount.

Run the compiled M1 CLI inside the existing Bridge container so it shares the
same SQLite Kernel, CAS and workspace mount:

```bash
docker compose exec workflow-bridge \
  npm -w @gamestudioflow/workflow-bridge run m1:slice:prod -- \
  --repo /srv/gamestudioflow-agent/game-repository \
  --workspace-id <workspace-id> \
  --workflow-id <workflow-id> \
  --workflow-step-id <workflow-step-id> \
  --executor-id exec-worktree \
  --executor-profile-id <worktree-profile-id>
```

Replace `/srv/gamestudioflow-agent` with the exact value from `.env`. The
container uses `KANDEV_AGENT_PROFILE_ID` from its environment; an explicit
`--profile-id`, if supplied, must match it. Normally the CLI owns and waits for
the Run it creates. The Bridge supervisor adopts
only executions present when the service starts; it does not periodically
claim Runs created later because no persistent ownership lease exists. If this
CLI dies abnormally, restart `workflow-bridge` to trigger startup recovery.
Recovery is isolated per Run: a failed subscription is followed by a
reconnect plus cancel/force-stop attempt, and later Runs are still recovered.
Cleanup retries are currently in-memory, so another crash can still lose the
retry intent.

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
dedicated Linux Agent Host where Codex can use its normal `workspace-write`
sandbox (bubblewrap plus unprivileged user namespaces). Use only
`exec-worktree`; share only its worktree root with the Bridge, at the same
absolute path, and do not mount unrelated repositories or secrets. Keep
auto-approve and full access disabled. The audited Kandev source currently
starts `@agentclientprotocol/codex-acp` through unversioned `npx`; lock that
package on the Agent Host and treat the missing runtime version/digest
attestation as a production blocker.

This VM did not provide Docker, so the checked-in Compose configuration has not
been runtime-validated here; application builds and contract tests are a
separate verification track.
