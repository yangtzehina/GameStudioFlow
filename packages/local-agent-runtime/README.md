# Local Agent Runtime

Deterministic, headless runtime used to measure the cost of owning the agent
loop inside GameStudioFlow. It implements `AuditedAgentRuntimePort`; it is not a
production model runtime and does not replace Kandev.

The scripted provider runs in a Worker Thread. All filesystem effects remain in
the main-thread `TrackedFileToolBroker`, which only exposes tracked text-file
list/read/search and unique exact replacement. The broker has no shell,
network, credential, file-create, delete, or rename capability. A Worker Thread
is not an OS security boundary, so the runtime attests process access as
`none`, not `isolated`.

```ts
import {
  AGENT_RUNTIME_CONTRACT_VERSION,
  createPrepareExecutionInput,
  runtimeAttestationDigest,
} from "@gamestudioflow/agent-runtime";
import { sha256Digest } from "@gamestudioflow/protocol";
import {
  LocalAgentRuntime,
  ScriptedProvider,
} from "@gamestudioflow/local-agent-runtime";

const runtime = new LocalAgentRuntime({
  databaseFile: "./local-agent.sqlite",
  provider: new ScriptedProvider({
    default: [{ kind: "text", text: "Deterministic answer" }],
  }),
});

const attestation = await runtime.preflight({
  contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
  requiredCapabilities: ["authoritative_read", "single_external_turn"],
});

const prepared = await runtime.prepare(
  createPrepareExecutionInput({
    contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
    operationId: "prepare-example",
    expectedRevision: 0,
    binding: {
      runId: "run-example",
      proposalId: "proposal-example",
      contextRevision: 1,
      contextDigest: sha256Digest("context"),
    },
    worktree: {
      repositoryPath: "/absolute/source-repository",
      path: "/absolute/isolated-worktree",
      baseCommit: "0123456789abcdef0123456789abcdef01234567",
    },
    promptDigest: sha256Digest("Pinned prompt"),
    runtimeAttestationDigest: runtimeAttestationDigest(attestation),
    deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    metadata: { scenarioId: "default" },
  }),
);
```

`prepare` reserves the only external turn. `start` accepts its exact pinned
prompt once. Stop is conditional, idempotent, irreversible, and non-resumable.
SQLite persists sessions, command receipts, and a digest-chained event journal;
an intent without a matching applied record recovers as
`UNCERTAIN_SIDE_EFFECT` and cannot produce a complete change snapshot.
