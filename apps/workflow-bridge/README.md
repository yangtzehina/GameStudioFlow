# Workflow Bridge

`workflow-bridge` is the thin integration boundary between Mattermost, Kandev,
and `@gamestudioflow/context-kernel`.

The long-running HTTP service opens the Context Kernel and Kandev client at
startup and exposes:

- `GET /healthz` — process liveness.
- `GET /readyz` — Context Kernel health plus a live Kandev/Codex capability
  probe; returns `503` when either dependency is not ready.

Mattermost commands/webhooks are not implemented yet. Kandev execution is
currently exposed through the separate bounded `m1:slice` CLI rather than an
HTTP mutation endpoint.

## Requirements

- Node.js 24 or newer.
- npm 11 or newer.

## Configuration

| Variable | Required | Description |
| --- | --- | --- |
| `DATABASE_PATH` | yes | SQLite Context Kernel database path. |
| `ARTIFACT_DIRECTORY` | no | Local CAS directory; defaults to an `artifacts` sibling of the database. |
| `MATTERMOST_URL` | yes | Absolute HTTP(S) base URL for Mattermost. |
| `KANDEV_URL` | yes | Absolute HTTP(S) base URL for Kandev. |
| `KANDEV_TOKEN` | no | Kandev PAT; omit only for a private single-user development instance. |
| `KANDEV_AGENT_PROFILE_ID` | yes | Exact audited Codex profile used by both `/readyz` and M1 execution; never use auto-approve/full-access. |
| `KANDEV_REQUEST_TIMEOUT_MS` | no | Positive HTTP/WS request timeout; defaults to `10000`. |
| `HOST` | no | Listen address; defaults to `0.0.0.0`. |
| `PORT` | no | Listen port; defaults to `8787`. |

URLs containing inline credentials are rejected. Tokens are read separately
and are not written to task metadata or logs.

## Run locally

```bash
cd ../..
npm install
export DATABASE_PATH=/tmp/workflow-bridge.sqlite
export ARTIFACT_DIRECTORY=/tmp/workflow-bridge-artifacts
export MATTERMOST_URL=http://127.0.0.1:8065
export KANDEV_URL=http://127.0.0.1:38429
export KANDEV_AGENT_PROFILE_ID=<codex-profile-id>
npm --workspace @gamestudioflow/workflow-bridge run dev
```

Then verify the service:

```bash
curl --fail http://127.0.0.1:8787/healthz
curl --fail http://127.0.0.1:8787/readyz
```

## Run the M1 Codex slice

Use a disposable standalone Git repository, a structured Codex profile, and
Kandev's system worktree executor. Discover the worktree executor profile ID
from the same Kandev instance:

```bash
export WORKTREE_PROFILE_ID="$(
  curl --fail --silent "$KANDEV_URL/api/v1/executor-profiles" |
    jq -er '.profiles[] | select(.executor_type == "worktree") | .id' |
    head -n 1
)"
```

Then run:

```bash
npm --workspace @gamestudioflow/workflow-bridge run m1:slice -- \
  --repo /absolute/path/to/disposable-game-repository \
  --workspace-id <workspace-id> \
  --workflow-id <workflow-id> \
  --workflow-step-id <workflow-step-id> \
  --profile-id "$KANDEV_AGENT_PROFILE_ID" \
  --executor-id exec-worktree \
  --executor-profile-id "$WORKTREE_PROFILE_ID"
```

With Compose, put both the source repository and Kandev worktrees below the
configured `AGENT_WORKSPACE_ROOT`, then run the compiled CLI in the existing
Bridge container so it shares the Kernel database, CAS, and exact workspace
mount:

```bash
cd deploy
docker compose exec workflow-bridge \
  npm -w @gamestudioflow/workflow-bridge run m1:slice:prod -- \
  --repo /srv/gamestudioflow-agent/game-repository \
  --workspace-id <workspace-id> \
  --workflow-id <workflow-id> \
  --workflow-step-id <workflow-step-id> \
  --executor-id exec-worktree \
  --executor-profile-id <worktree-profile-id>
```

Replace `/srv/gamestudioflow-agent` with the absolute value configured in
Compose `.env`. The container automatically uses `KANDEV_AGENT_PROFILE_ID`;
an explicit `--profile-id`, when supplied, must exactly match it so readiness
and execution cannot silently select different Codex profiles.

Both executor arguments are mandatory. The coordinator rejects any executor
other than `exec-worktree`. The executor profile must have empty config, MCP
policy, scripts, and environment bindings. The source repository is
canonicalized with `realpath`; symlink aliases cannot disguise it as a
worktree. The authoritative Repository must be the same local path and have no
pull, setup, cleanup, dev, copy, or repository-script hooks.

This M1 slice is deliberately limited to one repository. Its frozen Context
must contain exactly one `source/git-tree` input whose revision is a full
lowercase Git object ID. Before Task creation, the selected Workflow must be a
dedicated neutral workflow/step: no inherited profile, prompt, events, or
auto-advance. The structured Codex profile must use exact `agent` mode with
auto-approve and passthrough disabled, and with no config options, enabled CLI
flags, environment bindings, command prefix, or profile MCP servers.

Launch is deliberately two-stage. `prepare` creates the isolated workspace but
does not start the agent subprocess. The bridge validates the authoritative
Task, Repository, profile snapshot, runtime execution ID, frozen base commit,
and worktree, then binds them to the Kernel. Only then does `start_created`
start that same Session. The Task must have exactly one Session throughout the
run. The bridge pins its sole turn, Kandev's full raw prompt, and the turn's
runtime snapshot as one tuple. The default hidden-template digest is
`sha256:c7ccf2e3f56ff169842a06f2f65701ac28a7811242fb72d0601252af1df40485`;
it is the audited Kandev commit's neutral task prompt after `TrimSpace` and
Task/Session ID normalization. Runtime provider defaults are accepted only
when every selected option equals the same-ID write-once baseline; model,
mode, unknown fields, duplicate options, and later drift are checked
fail-closed.

The live agent profile and MCP control plane are re-read immediately before
start and on every reconcile, and the prepared profile snapshot is checked
against a strict field allowlist. Kandev does not expose CLI flags, environment
bindings, or command prefix in that snapshot, so preventing a control-plane
mutation in the remaining request race is explicitly a trusted loopback
Kandev/Agent-Host boundary. An empty profile MCP configuration only excludes
profile-configured external servers: the audited Kandev Task mode still
registers 29 built-in tools. That surface includes cross-Task mutation,
plan/walkthrough/review writes, repository/workspace changes, interaction,
workflow completion, and reads that can introduce unfrozen control-plane
context. The bridge rejects every persisted `*_kandev` tool invocation, not
only a short mutation denylist. Detection covers the pinned backend's real
`tool_execute` title/content plus generic names and permission details; an
empty shell execution with no provable repository-local command also fails
closed. The bridge still cannot remove the capability before execution.
Production isolation therefore requires an upstream restricted M1 task-MCP
mode. Until then this is only suitable for a trusted single-user control plane,
and an operator holding the same Kandev PAT must not spawn/resume Sessions or
mutate the Task after collection. Detection happens after a tool invocation,
so it cannot undo a mutation that already happened.

The audited Kandev commit also launches
`@agentclientprotocol/codex-acp` through an unversioned `npx` command. The
current runtime snapshot pins model/mode/options, not the resolved bridge
package version or artifact digest. A production Agent Host must lock that
package, and upstream must expose its attestation for prepare/start/reconcile;
the observed probe version alone is not a trust anchor.

The candidate collector rejects the Session if any additional turn or user
message appears. It polls complete, correctly bound
Session/turn/message REST views every second and treats WebSocket notifications
only as acceleration hints. A turn is eligible only when `completedAt >
startedAt`, there are no live subagents/background activity, and no unresolved
permission or clarification request remains. The collector fingerprints an
authoritative candidate view and requires the Session to be
`WAITING_FOR_INPUT`; `COMPLETED` is not accepted because it cannot be sealed.
Permission options must be selected by a human and forwarded using their
opaque upstream IDs; the coordinator never auto-selects one.

Kandev's cumulative Diff must be successful, non-empty, non-truncated, and
match the frozen base and local HEAD, but it is only a corroborating snapshot.
The authoritative candidate bytes come from `git diff --binary --full-index
<base> --` executed by the Bridge against the bound worktree. Local
`git status` rejects untracked files (which Kandev currently omits) and
unresolved conflicts. This requires the Bridge/CLI and Kandev executor to share
the worktree filesystem at the same absolute path. The current Compose file
maps the operator-selected `AGENT_WORKSPACE_ROOT` to the identical container
path; candidates outside that root cannot be collected by the container.

Before recording Output, the collector repeatedly sends cancel/force-stop,
requires a `CANCELLED`, quiescent Session, and observes two identical local Git
fingerprints. It stores the host Git patch, Kandev Diff snapshot, manifest, raw
prompt/runtime digests, and a seal receipt in the local CAS/Kernel. This is a
best-effort quiescence fence, not an irreversible runtime seal:
Kandev `session.stop` is asynchronous and the current API does not prove the
executor process has exited. The `verifyPromotionFreshness(runId)` API must be
called immediately before a future Promotion entrypoint; no such HTTP
entrypoint exists yet. After a successful record, the expected state is remote
Session `CANCELLED` plus Kernel execution `CANDIDATE_READY`; later reconcile
accepts that combination only while the stored seal receipt and current
provenance still match. The coordinator itself deliberately has no `promote()`
capability.

`deadline_at` is persisted with the execution. A later process wait uses the
earlier of that absolute deadline and its relative timeout, so restarting a
wait cannot extend the agent's budget. The Kernel enforces the same deadline at
the final output transaction boundary. Expiry cancels the turn, force-stops the
Session, and records no candidate.

At service startup, the M1 supervisor scans open Kernel executions before the
HTTP listener starts. Missing or expired persisted deadlines are cancelled;
other executions are re-subscribed, polled, reconciled, and collected when
candidate-ready under the original absolute deadline. A subscription recovery
failure is isolated to that Run: the supervisor reconnects, attempts
cancel/force-stop, retries failed cleanup in memory, and continues recovering
later Runs. This is restart recovery only: the running service does not adopt
executions created later by a separate live `m1:slice` process because there is
no persisted ownership lease and two collectors could race sealing. After an
abnormal Compose CLI death, restart the Bridge container to trigger adoption;
a future online handoff needs explicit registration/lease ownership. An unknown
`start_created` result is stopped repeatedly for 95 seconds, covering the
audited backend request lifetime, before a final cancelled/quiescent check.
Unknown Task creation, late `prepare` completion, and a crash between a local
cleanup decision and the upstream stop call are not durably recovered yet;
cleanup retry intent is lost if the Bridge crashes.

The checked-in implementation and contract tests cover this foundation, not a
production-ready boundary. A real code-changing slice has not succeeded in
this workspace because the current VM cannot create Codex's nested
bubblewrap/user-namespace/host-proxy sandbox. Run the slice on a separate Agent
Host where normal Codex `workspace-write` sandboxing works; do not compensate
by enabling blanket agent full access or auto-approve.

## Verify

```bash
npm --workspace @gamestudioflow/workflow-bridge run typecheck
npm --workspace @gamestudioflow/workflow-bridge test
npm --workspace @gamestudioflow/workflow-bridge run build
```

The coordinator receives a narrow Context Kernel port that exposes candidate
recording but not Promotion. That application boundary is intentional.
