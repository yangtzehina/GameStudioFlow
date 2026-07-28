# Context Kernel

The Context Kernel is the transactional authority for proposal context, frozen
agent runs, external execution projections, evidence/approval bindings, and
atomic promotion.

It deliberately does not manage Mattermost conversations or create Kandev
sessions. Adapters bind a stable external task/session to a run, then project
authoritative session snapshots into this kernel. `contextForRun` always
returns the exact immutable context revision pinned when that run started.
When the external turn is discovered only after launch, `pinExecutionTurn`
fills the dedicated `externalTurnId` exactly once in a transaction. Exact
retries are safe, but a different turn or mismatched task/session binding is
rejected; this is deliberately narrower than a generic metadata patch.

Production callers only receive the safe `promote` operation. There are no
flags for bypassing context, evidence, approval, or compare-and-swap checks.

M1 execution projections use `CREATED`, `STARTING`, `RUNNING`,
`CANDIDATE_READY`, `FAILED`, and `CANCELLED`. External completion means only
that a candidate may be collected; it never promotes a result. Promotion still
requires a bound execution to be `CANDIDATE_READY` (when one exists), a
verified output, the frozen policy's evidence, any required approval, and the
atomic result-head compare-and-swap. `CANDIDATE_READY` may still terminalize as
`FAILED` or `CANCELLED` before promotion. The underlying run remains either
`running` or `promoted`; a `hold` or `rejected` value is a promotion decision,
not a persisted run state.

`terminalizeExecution` records a coordinator-local `FAILED` or `CANCELLED`
decision and its immutable reason in one transaction. It does not fabricate an
external source timestamp. Exact retries are idempotent, while a different
terminal state or reason is rejected; the Promotion Gate observes the terminal
state immediately and holds the run.

Every normalized external observation is stored in a transactional inbox under
`(adapterId, eventKey)`. An exact replay returns the existing result, reuse of a
key with different content is rejected, and an older RFC 3339 source timestamp
cannot roll the execution projection backwards. `listOpenExecutions`
recovers active executions after process restart, including candidates whose
output has not yet been recorded. `recordOutputOnce` makes collection retries
safe while rejecting a different second output. A new output may also carry an
RFC 3339 `notAfter`; the kernel compares it with the persisted execution
deadline inside the write transaction and rejects at the earlier boundary with
`OutputDeadlineExceededError`. An already-recorded identical output remains
replayable after that boundary.

When a run has an execution binding, both a new Output and an idempotent replay
must supply the same `agentSessionId` as the execution's immutable external
session. Once `externalTurnId` is pinned, they must also supply the same
`agentTurnId`. The Promotion Gate independently rechecks both values in the
stored Output envelope, so an M0-style Output written before a later execution
bind or turn pin is held with `execution_output_binding_mismatch`. Runs without
an execution may omit both fields; an execution whose turn has not been pinned
requires only its session for prepare/recovery compatibility.

Context, Run, Output, Evidence, Approval, and Promotion values use the public
protocol records and are checked against all six JSON Schemas in the contract
suite. The kernel recomputes digests for supplied bytes and verifies all
bindings. The adapter remains responsible for authenticating the external
source and fetching artifacts; CI provenance, approver identity, blob
retention, and outbox dispatch/retry remain outside the kernel.

Successful promotion stores its idempotency receipt and a unique outbox record
in the same SQLite transaction.

Build the publishable ESM and declaration output:

```bash
npm run build --workspace @gamestudioflow/context-kernel
```

The package exports `dist/index.js` and `dist/index.d.ts`; repository tests
continue to run directly against TypeScript source.
