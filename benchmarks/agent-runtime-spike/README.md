# Agent Runtime deterministic benchmark

This directory contains a decision benchmark, not a model-quality benchmark.
Every adapter receives a deterministic text, edit, or failure script. The Pi
worker executes its actual provider/tool loop; the Kandev worker speaks ACP to
the pinned upstream `mock-agent`. The local GameStudioFlow worker is added by
the runtime spike and exercises the same lifecycle through
`AuditedAgentRuntimePort`.

The orchestrator runs 10 one-shot processes for each cold case, 30 sessions in
one process for each warm case, and 5 sessions for each fault case. It records
raw samples before calculating p50/p95; no sample is silently discarded.

Required local inputs:

- `PI_REPO`: built Pi checkout at revision
  `c13ffe1877c3a47ce9f2fc98d9880447d64a0e87`;
- `KANDEV_REPO`: Kandev checkout at revision
  `5b2cd5954566fddf3ae1136f9a8ec2d12bc81324`;
- `KANDEV_MOCK_AGENT_BIN`: mock-agent built from the pinned Kandev checkout;
- Node.js 24.

Run it with explicit machine-local paths; the generated public evidence records
only `<PI_REPO>` and `<KANDEV_REPO>` placeholders:

```bash
PI_REPO=/path/to/pi \
KANDEV_REPO=/path/to/kandev \
KANDEV_MOCK_AGENT_BIN=/path/to/kandev/apps/backend/bin/mock-agent \
npm run benchmark:agent-runtime
```

The Kandev edit workload deliberately uses an ACP tool-call fixture and a
minimal host-side exact-replace broker. It measures process/protocol/session
overhead, not Kandev's production worktree, database, or WebSocket control
plane. Those costs are reported separately and the numbers must not be used to
claim that one model or provider is better than another.
