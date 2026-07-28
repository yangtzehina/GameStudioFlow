# `@gamestudioflow/kandev-adapter`

Fail-closed adapter between GameStudioFlow and a separately deployed Kandev
control plane. It uses Node 24's native `fetch` and `WebSocket`; there are no
production dependencies and no Kandev source is linked or vendored.

The contract was source-audited against:

- repository: `https://github.com/kdlbs/kandev`
- audited commit: `5b2cd5954566fddf3ae1136f9a8ec2d12bc81324`
- nearest release: `v0.82.0` (`cbc3b97b2973b8b342832160a381e1b0f6265208`)

Kandev calls its WebSocket protocol an internal, unversioned application
protocol. Keep this package as the only integration boundary and run its
contract tests before upgrading Kandev.

## Usage

```ts
import { KandevClient } from "@gamestudioflow/kandev-adapter";

const kandev = new KandevClient({
  baseUrl: "http://127.0.0.1:38429",
  token: process.env.KANDEV_PAT,
  requestTimeoutMs: 10_000,
});

const agent = await kandev.negotiateAgent("codex", {
  profileName: "Codex implementation",
});

await kandev.connect();
const task = await kandev.createTask({
  workspaceId: "workspace-id",
  workflowId: "workflow-id",
  workflowStepId: "implementation-step-id",
  title: "Implement approved gameplay slice",
  description: "Use the frozen context manifest supplied by GameStudioFlow.",
  agentProfileId: agent.profile.id,
});
await kandev.subscribeTask(task.id);
```

`codex` resolves to Kandev's `codex-acp` agent name. A database profile ID is
still required to launch work; the adapter never confuses that UUID with the
agent slug.

Before creating or launching a task, callers can inspect every Kandev policy
surface that can change the process or repository:

```ts
const profileMcp = await kandev.getAgentProfileMcpConfig(agent.profile.id);
const executor = await kandev.getExecutorProfile(executorProfileId);
const repository = await kandev.getRepository(repositoryId);
const scripts = await kandev.listRepositoryScripts(repositoryId);
const workflow = await kandev.getWorkflowSnapshot(workflowId);
```

Agent and executor environment entries are projected as `{ key, source }`;
literal values and secret-store identifiers never leave the adapter. MCP
servers similarly expose only safety metadata such as transport, presence,
argument count, environment keys, and header names. Profile, MCP, executor,
repository, script, workflow, step, event, and action records reject fields
outside the source-audited allowlists so a new upstream command-policy field
cannot be silently ignored.

The pinned Kandev snapshot DTO does not serialize
`auto_advance_requires_signal`. `getWorkflowSnapshot()` therefore also reads
`/api/v1/workflows/:id/workflow/steps`, requires the boolean there, and
reconciles both step sets before returning. Treating the missing snapshot field
as `false` would allow a stored `true` value to bypass preflight.

When a human has explicitly chosen a one-shot permission option from a
persisted `permission_request` message, forward its opaque identifiers without
inventing or translating them:

```ts
await kandev.respondPermission(
  sessionId,
  permission.metadata.pending_id,
  allowOnceOption.option_id,
);
```

This sends Kandev's `permission.respond` action with `cancelled: false` and
`rejected: false`. It does not choose an option, auto-approve, or retry. The
upstream operation consumes a pending request and is not safely retryable after
an ambiguous transport failure; reconcile the persisted permission message
before deciding what to do next.

## Trust and reconciliation rules

- HTTP requests use `Authorization: Bearer <PAT>`.
- Browser-compatible WebSocket auth uses `/ws?token=<PAT>`.
- WebSocket notifications are emitted only after shape validation and are
  labelled `source: "websocket_hint"` plus `authoritative: false`.
- Notifications have no sequence, acknowledgement, or replay contract. After a
  completion hint, reconnect, timeout, or cancellation, reconcile with
  `getSession()`, `getSessionMessages()`, `getSessionTurns()`, and
  `cumulativeDiff()`.
- Unknown states, unknown notification variants, mismatched response actions,
  and malformed response bodies are rejected or ignored. They are never mapped
  to success.
- `close()` and an unexpected socket close reject all outstanding requests.
  The client correlates responses by request ID, so out-of-order responses are
  safe.
- Reconnect is explicit. After reconnecting, callers must repeat task/session
  subscriptions and fetch authoritative snapshots.

The audited main snapshot includes `foreground_activity` and
`active_subagent_count` in the REST session DTO. `active_subagent_count` is
required by this adapter because GameStudioFlow must not declare a run settled
while background subagents remain. Kandev `v0.82.0` predates those DTO fields,
so it cannot satisfy this safety contract. If the required count is absent,
`getSession()` throws `KandevCompatibilityError` and the run must fail closed;
use commit `5b2cd5954566fddf3ae1136f9a8ec2d12bc81324` or a later compatible
release containing the fields.

## Operational boundaries

Kandev agent-profile mutation endpoints use a per-boot SPA settings interlock
and reject Bearer-authenticated requests. Provision the Codex ACP profile in
Kandev's UI before starting the bridge, then use `negotiateAgent()` to resolve
and verify it. Do not write Kandev's database directly.

For Codex, use the structured ACP profile (`cli_passthrough: false`) and keep
automatic approval disabled for the first slice. Kandev launches:

```text
npx --yes --prefer-offline @agentclientprotocol/codex-acp
```

The upstream command does not pin the ACP bridge package version. Record the
observed Kandev commit, Codex version, bridge version, agent profile ID,
executor profile ID, session ID, worktree path/branch, and cumulative diff in
the GameStudioFlow run evidence. The current adapter does not receive a
verifiable bridge package version or artifact digest from Kandev, so an
observed version is not an attestation; production requires an Agent-Host
package lock plus an upstream identity field that can be frozen and
reconciled.

Kandev `v0.82.0` also predates a post-release multi-user authorization fix
(`c3d235b8`). Never expose that release directly to untrusted users. For M1,
bind Kandev to loopback and let the workflow bridge be the policy boundary.
