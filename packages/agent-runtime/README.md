# `@gamestudioflow/agent-runtime`

Runtime-neutral contracts for an audited coding-agent host. The package does
not implement an Agent Loop, worktree manager, sandbox, provider, approval, or
promotion policy. It defines the narrow boundary those implementations must
meet before GameStudioFlow treats their observations as Candidate evidence.

## Contract shape

`AuditedAgentRuntimePort` separates mutations from authoritative reads:

- `preflight` returns a content-addressable Runtime, protocol, provider,
  sandbox, tool, and capability attestation.
- `prepare` reserves one external turn without accepting the prompt; `start`
  conditionally accepts the exact prompt bytes after Context binding.
- `read` and `readChanges` are authoritative. `subscribe` only emits wake-up
  hints and never replaces a read.
- every mutation has an operation id, canonical request digest, expected
  revision, and (after prepare) expected pinned turn.
- `findByOperationId` recovers a lost mutation response without retrying the
  side effect.
- `stop` succeeds only with an irreversible receipt proving a terminated,
  non-resumable worker. `close` releases the local client/adapter resources.

The execution snapshot exposes complete turn/message projections without
reasoning tokens. The change snapshot contains per-file digests and the full
mutation ledger. Host Git remains authoritative: callers must compare Runtime
files, ledger entries, and raw Git bytes before recording an Output.

## Validation and canonicalization

Use `createPrepareExecutionInput`, `createStartExecutionInput`,
`createCancelTurnInput`, and `createStopExecutionInput` to bind canonical
request digests. Wire values are untrusted and must pass the matching
`assertValid*` function. Validators reject unknown fields, invalid JSON,
unsorted identity-bearing lists, digest mismatches, unsafe repository paths,
incomplete ledger aggregates, and internally inconsistent terminal states.

`runtimeAttestationDigest` deliberately excludes `issuedAt` so repeated
preflight observations identify the same Runtime configuration.
`runtimeChangeFingerprint` deliberately excludes observation time and revision
so consecutive quiet observations compare the worktree and mutation ledger,
not polling metadata.
