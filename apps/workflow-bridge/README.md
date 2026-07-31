# Workflow Bridge

`workflow-bridge` is the thin integration boundary between Mattermost, Kandev,
and `@gamestudioflow/context-kernel`.

The long-running HTTP service opens the Context Kernel and Kandev client at
startup and exposes:

- `GET /healthz` — process liveness.
- `GET /readyz` — Context Kernel health plus a live Kandev/Codex capability
  probe; returns `503` when either dependency is not ready.
- `POST /mattermost/actions` — legacy compatibility callback for signed Draft
  cards created by older deployments; the route is absent unless the bot
  integration is enabled, and current ingress does not create new cards.

With `MATTERMOST_BOT_TOKEN` configured, the service authenticates a dedicated
Mattermost bot, receives mention events over WebSocket, and replies in the
source thread. Deterministic `run/status/cancel/candidate/approve/promote`
commands keep their existing contracts. Any other nonempty addressed text is
routed to an allowlisted repository and immediately starts a sandboxed
Kandev/Codex Agent Turn; no Draft or button confirmation is created. The Bridge
does not classify the request as chat or coding. Codex may return final text or
work in the isolated worktree, while Mattermost never receives a repository
path or Kandev credential.

## Source layout and runtime boundaries

The Bridge keeps collaboration features, application contracts, and backend
assurance logic separate:

```text
src/
  application/agent-runs/    neutral outcomes, ports, CAS, Context/workspace/Git rules
  features/mattermost/       bot ingress, commands, replies, configuration, and stores
  integrations/kandev/       Kandev launch, reconcile, sealing, recovery, and readiness
  integrations/local-agent/  strict local reference-runtime coordinator
  cli/                       explicit validation entrypoints
  config.ts                  compatibility configuration facade
  index.ts                   composition root
  server.ts                  HTTP liveness, readiness, and legacy action route
```

`AgentRunOutcome`, `AgentRunExecutionPort`, and `ManagedAgentRunBackendPort`
form the application-level contract. Mattermost depends only on the managed
backend shape; it does not import Kandev DTOs. The Kandev integration implements
that managed backend and retains its own fail-closed Task/Session/turn and
candidate-sealing state machine. The Local coordinator implements the common
execution shape over the stricter `AuditedAgentRuntimePort`.

The strict port is deliberately unchanged: it requires an authoritative
journal, complete mutation ledger, runtime attestation, and irreversible stop
receipt. Kandev currently proves a different set of facts through authoritative
control-plane reads, a Bridge-owned Host Git view, and a quiescence fence after
one `session.stop(force:true)`. It does not implement or emulate the strict
port. `@gamestudioflow/kandev-adapter` remains the transport-only package for
HTTP/WebSocket, DTO, normalization, and wire validation.

## Requirements

- Node.js 24 or newer.
- npm 11 or newer.

## Configuration

| Variable | Required | Description |
| --- | --- | --- |
| `DATABASE_PATH` | yes | SQLite Context Kernel database path. |
| `ARTIFACT_DIRECTORY` | no | Local CAS directory; defaults to an `artifacts` sibling of the database. |
| `MATTERMOST_URL` | yes | Absolute HTTP(S) base URL for Mattermost. |
| `MATTERMOST_BOT_TOKEN` | no | Dedicated bot token. If absent, all Mattermost mutation handling stays disabled. |
| `MATTERMOST_BOT_USERNAME` | bot only | Username belonging to the token; defaults to `gamestudioflow-agent`. |
| `MATTERMOST_ACTION_URL` | bot only | Legacy Draft callback URL, normally `http://workflow-bridge:8787/mattermost/actions` in Compose; retained for already-issued cards. |
| `MATTERMOST_ACTION_SECRET` | bot only | Random secret of at least 32 characters used to validate already-issued Draft actions; keep it stable until those cards settle. |
| `MATTERMOST_ALLOWED_USER_IDS` | bot only | Comma-separated allowlist of authenticated Mattermost user IDs. |
| `MATTERMOST_ALLOWED_CHANNEL_IDS` | no | Optional comma-separated channel allowlist; empty allows real-time WebSocket handling in visible channels but disables REST backfill. |
| `MATTERMOST_REPOSITORIES_JSON` | bot only | JSON alias-to-absolute-path map. Paths must be existing descendants of `AGENT_WORKSPACE_ROOT`. |
| `MATTERMOST_RUN_TIMEOUT_MS` | no | M1 deadline per bot run; defaults to `900000`. |
| `MATTERMOST_MAX_CONCURRENT_RUNS` | no | Bounded background Kandev concurrency; defaults to `1`. |
| `MATTERMOST_NLU_URL` / `MATTERMOST_NLU_MODEL` | no | Optional strict-JSON OpenAI-compatible routing endpoint. With one alias, no NLU provider is needed. |
| `MATTERMOST_NLU_API_KEY` | no | Separate NLU provider key; never reuse Codex CLI ChatGPT login. |
| `KANDEV_URL` | yes | Absolute HTTP(S) base URL for Kandev. |
| `KANDEV_TOKEN` | no | Kandev PAT; omit only for a private single-user development instance. |
| `KANDEV_AGENT_PROFILE_ID` | yes | Exact audited Codex profile used by both `/readyz` and M1 execution; never use auto-approve/full-access. |
| `KANDEV_WORKSPACE_ID` / `KANDEV_WORKFLOW_ID` / `KANDEV_WORKFLOW_STEP_ID` | bot only | Exact neutral Kandev destination pinned for Mattermost runs. |
| `KANDEV_EXECUTOR_ID` / `KANDEV_EXECUTOR_PROFILE_ID` | bot only | Must select the audited `exec-worktree` executor and empty safe profile. |
| `KANDEV_REQUEST_TIMEOUT_MS` | no | Positive HTTP/WS request timeout; defaults to `10000`. |
| `AGENT_WORKSPACE_ROOT` | yes | Existing narrow absolute root containing source/worktrees; it must not contain the host temporary directory. |
| `BRIDGE_CONTROL_ROOT` | yes | Existing Bridge-only absolute directory for isolated Git metadata; it must be owner-controlled and outside both the Agent root and host temporary directory. |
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
export AGENT_WORKSPACE_ROOT="$HOME/GameStudioFlowAgent"
install -d -m 0700 "$PWD/.local-bridge-control"
export BRIDGE_CONTROL_ROOT="$PWD/.local-bridge-control"
export HOST=127.0.0.1
npm --workspace @gamestudioflow/workflow-bridge run dev
```

Then verify the service:

```bash
curl --fail http://127.0.0.1:8787/healthz
curl --fail http://127.0.0.1:8787/readyz
```

## Mattermost commands

Add the dedicated bot to the intended team and channel, then mention it at the
start of a message:

```text
@gamestudioflow-agent run combat Implement perfect parry and run tests
@gamestudioflow-agent status run_...
@gamestudioflow-agent candidate run_...
@gamestudioflow-agent approve run_...
@gamestudioflow-agent promote run_...
```

Natural-language input such as `@gamestudioflow-agent 请修改格挡逻辑` starts a
repository-bound Kandev/Codex Agent Turn immediately after user/channel
authorization and repository routing. It does not create a new Draft and does
not wait for a confirmation button. Duplicate Mattermost `post_id` values replay
the same Turn/Run instead of launching again. Codex decides whether to answer or
work in the repository: authoritative final text with a clean worktree is
replied to the source thread without a Candidate, while a verified non-empty Git
diff enters the existing Candidate path. Empty, incomplete, or unsafe outcomes
fail closed. The explicit `run <repo> <instruction>` command remains the strict
code-producing path and still requires a valid Candidate.

The Draft tables, action configuration, and `POST /mattermost/actions` remain
only so signed cards created before this behavior change can still be confirmed
or rejected. They are not the default path and no new Draft card is generated.

`approve` records the authenticated Mattermost actor. `promote` only invokes
the Context Kernel freshness/evidence/approval/CAS gate and replies with the
decision; it performs no commit, push, PR, or other Git mutation. Until trusted
CI Evidence is recorded, the expected result is `HOLD` with
`evidence_failed_or_missing`.

See [Mattermost + Kandev integration](../../docs/mattermost-kandev-integration.md)
and the standalone [HTML architecture diagram](../../docs/mattermost-kandev-architecture.html).

## Run the M1 Codex slice

Use a disposable standalone Git repository, a structured Codex profile, and
Kandev's system worktree executor. Discover the worktree executor profile ID
from the same Kandev instance:

```bash
export WORKTREE_PROFILE_ID="$(
  curl --fail --silent \
    --header "Authorization: Bearer $KANDEV_TOKEN" \
    "$KANDEV_URL/api/v1/executor-profiles" |
    jq -er '.profiles[] | select(.executor_type == "worktree") | .id' |
    head -n 1
)"
```

Run the compiled CLI in the existing Bridge container, as shown in the
[deployment runbook](../../deploy/README.md). That is the supported M1
topology: the CLI shares the Kernel database and CAS, sees only sparse
read-only source/tasks mounts, and writes isolated Git metadata to a private
control volume that the native Agent cannot access. Running `m1:slice`
directly beside a same-UID native Agent is not a supported security boundary.
`MATTERMOST_URL` is intentionally not required by the standalone CLI
configuration loader.

Both executor arguments are mandatory. The coordinator rejects any executor
other than `exec-worktree`. The executor profile must have empty config, MCP
policy, scripts, and environment bindings. The source repository is
canonicalized with `realpath`; symlink aliases cannot disguise it as a
worktree. Source and prepared worktree must be strict descendants of
`AGENT_WORKSPACE_ROOT`, exact Git top levels, and clean before Agent start; the
real index tree and worktree content must both match HEAD, and the prepared HEAD
must equal the frozen base commit. The authoritative Repository must be the
same local path and have no pull, setup, cleanup, dev, copy, or
repository-script hooks.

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
runtime attestation as one tuple. The default hidden-template digest is
`sha256:c7ccf2e3f56ff169842a06f2f65701ac28a7811242fb72d0601252af1df40485`;
it is the audited Kandev commit's neutral task prompt after `TrimSpace` and
Task/Session ID normalization. Kandev creates the turn before ACP model
negotiation necessarily settles, so that immutable turn snapshot is treated
as intent, not sufficient proof that the provider accepted it. Launch waits
for a write-once provider baseline plus two consecutive matching live
`runtime_config`, model-selector, mode-selector, and `session_mode` reads. The
provider baseline model may legitimately differ from the requested model;
live model/mode, the audited option set, unknown fields, duplicate options,
and later drift are checked fail-closed.

The live agent profile and MCP control plane are re-read immediately before
start and on every reconcile, and the prepared profile snapshot is checked
against a strict field allowlist. After start, Kandev asynchronously projects
the provider's current model into `agent_profile_snapshot.model`; runtime
provenance therefore comes from the pinned provider attestation while all
other profile identity and safety fields remain strict. Kandev does not expose CLI flags, environment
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
The authoritative candidate bytes come from an isolated host Git view running
`git diff --no-ext-diff --no-textconv --binary --full-index <base> --` against
the bound worktree. The view first copies the linked worktree's real index into
the Bridge-only control volume, rejects unmerged stages, and includes its
digest in the seal fingerprint. It then rebuilds a content index from HEAD and
does not load repository-local Git configuration or attributes, so
Agent-controlled filters, fsmonitor, textconv, and external diff helpers
cannot execute on the Bridge host. This is intentionally raw-byte semantics:
M1 rejects staged but uncommitted new files and does not yet support Git
LFS/filter-based worktrees.
Gitlink/submodule entries are rejected rather than silently ignored. Local
`git status` rejects untracked files and unresolved conflicts. The
Bridge/CLI and Kandev executor must share the worktree filesystem at the same
absolute path.

Before recording Output, the collector sends exactly one
`session.stop(force:true)` and never cancels the already-completed target turn.
It then polls the authoritative Session plus `task.session.status` until the
Session is `CANCELLED`, `is_agent_running=false`, and all activity is quiescent,
while observing two identical local Git fingerprints. A lost stop response is
resolved through those read-only observations rather than a second mutation.
The collector stores the host Git patch, Kandev Diff snapshot, manifest, raw
prompt/runtime digests, and a seal receipt in the local CAS/Kernel. This is a
best-effort quiescence fence, not an irreversible runtime seal: a PAT holder can
still resume or mutate the Session later. The `verifyPromotionFreshness(runId)` API must be
called immediately before a future Promotion entrypoint; no such HTTP
entrypoint exists yet. After a successful record, the expected state is remote
Session `CANCELLED` plus Kernel execution `CANDIDATE_READY`; later reconcile
accepts that combination only while the stored seal receipt and current
provenance still match. The coordinator itself deliberately has no `promote()`
capability.

`deadline_at` is persisted with the execution. A later process wait uses the
earlier of that absolute deadline and its relative timeout, so restarting a
wait cannot extend the agent's budget. The Kernel enforces the same deadline at
the final output transaction boundary. On expiry, the Bridge first reads the
authoritative Session and liveness state. It cancels the turn only when Agent
activity is proven, sends at most one force stop per convergence attempt, then
uses read-only checks to settle the result; it records no uncertain candidate.

At service startup, the M1 supervisor scans open Kernel executions before the
HTTP listener starts. Missing or expired persisted deadlines are cancelled;
other executions are re-subscribed, polled, reconciled, and collected when
candidate-ready under the original absolute deadline. A subscription recovery
failure is isolated to that Run: the supervisor reconnects, reads authoritative
liveness, conditionally cancels an active turn, converges force-stop, retries
failed cleanup in memory, and continues recovering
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
production-ready boundary. On 2026-07-30 the slice succeeded twice on an Apple
Silicon Mac with native Kandev/Codex Seatbelt and a containerized Bridge,
producing non-empty, byte-verified Candidates. Linux remains a supported target
when normal Codex `workspace-write` sandboxing is available. In either case the
default topology may be one machine with Kandev/Agent native and
Mattermost/Bridge containerized; do not enable blanket full access or
auto-approve.

## Verify

```bash
npm --workspace @gamestudioflow/workflow-bridge run typecheck
npm --workspace @gamestudioflow/workflow-bridge test
npm --workspace @gamestudioflow/workflow-bridge run build
```

The coordinator receives a narrow Context Kernel port that exposes candidate
recording but not Promotion. That application boundary is intentional.
