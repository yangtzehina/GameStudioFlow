# Context Kernel

The Context Kernel is the transactional authority for proposal context,
frozen agent runs, evidence/approval bindings, and atomic promotion.

It deliberately does not manage Mattermost conversations or Kandev sessions.
Those systems project state into this kernel through adapters.

Production callers only receive the safe `promote` operation. There are no
flags for bypassing context, evidence, approval, or compare-and-swap checks.

The current M0 implementation persists only `running` and `promoted` run
states. A `hold` or `rejected` result is a promotion decision, not a persisted
run state. Context, Run, Output, Evidence, Approval, and Promotion values use
the public protocol records and are checked against all six JSON Schemas in the
contract suite. The kernel recomputes digests for bytes supplied by its caller
and verifies context/output/evidence/approval bindings, but it does not yet
authenticate CI provenance or an approver identity.

Successful promotion stores its idempotency receipt and a unique outbox record
in the same SQLite transaction. Generic external-event deduplication and
outbox dispatch/retry are adapter milestones. Blob retention also remains an
adapter responsibility.

Build the publishable ESM and declaration output:

```bash
npm run build --workspace @gamestudioflow/context-kernel
```

The package exports `dist/index.js` and `dist/index.d.ts`; repository tests
continue to run directly against TypeScript source.
