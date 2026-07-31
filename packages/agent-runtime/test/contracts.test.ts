import assert from "node:assert/strict";
import test from "node:test";

import { sha256Digest } from "@gamestudioflow/protocol";

import {
  AGENT_RUNTIME_CONTRACT_VERSION,
  assertValidExecutionSnapshot,
  assertValidPrepareExecutionInput,
  assertValidRuntimeAttestation,
  assertValidRuntimeChangeSnapshot,
  assertValidRuntimeOperationReceipt,
  assertValidStartExecutionInput,
  assertValidStopReceipt,
  createPrepareExecutionInput,
  createStartExecutionInput,
  runtimeAttestationDigest,
  runtimeChangeFingerprint,
  runtimeMutationLedgerDigest,
  type ExecutionSnapshot,
  type RuntimeAttestation,
  type RuntimeChangeSnapshot,
  type RuntimeMutationLedgerEntry,
  type StopReceipt,
} from "../src/index.ts";

const NOW = "2026-07-31T00:00:00.000Z";
const COMMIT = "a".repeat(40);
const NEXT_COMMIT = "b".repeat(40);
const EMPTY_DIGEST = sha256Digest("");

function attestation(issuedAt = NOW): RuntimeAttestation {
  return {
    contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
    adapterId: "local-agent-sim",
    runtimeId: "local-agent-runtime",
    runtimeVersion: "0.1.0",
    runtimeArtifactDigest: sha256Digest("runtime"),
    protocol: {
      name: "in-process",
      version: "1",
      transport: "in_process",
      artifactDigest: sha256Digest("protocol"),
    },
    provider: {
      providerId: "scripted",
      profileId: "deterministic",
      modelId: "fixture-v1",
    },
    sandbox: {
      kind: "tool-broker",
      enforced: true,
      filesystem: "brokered",
      network: "denied",
      process: "isolated",
      credentials: "none",
      attestationDigest: sha256Digest("sandbox"),
    },
    capabilities: [
      "authoritative_read",
      "change_snapshot",
      "conditional_mutations",
      "hint_subscription",
      "irreversible_stop",
      "operation_lookup",
      "process_termination",
      "single_external_turn",
    ],
    tools: [
      {
        name: "read_tracked_file",
        effect: "read",
        inputSchemaDigest: sha256Digest("read-schema"),
      },
      {
        name: "replace_exact_text",
        effect: "write",
        inputSchemaDigest: sha256Digest("replace-schema"),
      },
    ],
    issuedAt,
  };
}

function executionSnapshot(): ExecutionSnapshot {
  const prompt = "Change the fixture";
  const response = "Changed the fixture.";
  return {
    contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
    adapterId: "local-agent-sim",
    runtimeAttestationDigest: runtimeAttestationDigest(attestation()),
    jobId: "job-1",
    sessionId: "session-1",
    executionId: "execution-1",
    pinnedTurnId: "turn-1",
    revision: 3,
    state: "IDLE",
    acceptedPromptCount: 1,
    turns: [{
      turnId: "turn-1",
      promptDigest: sha256Digest(prompt),
      state: "COMPLETED",
      firstSequence: 1,
      lastSequence: 2,
      messageIds: ["message-1", "message-2"],
      startedAt: NOW,
      completedAt: NOW,
    }],
    messages: [
      {
        messageId: "message-1",
        turnId: "turn-1",
        sequence: 1,
        createdAt: NOW,
        kind: "prompt",
        role: "user",
        content: prompt,
        contentDigest: sha256Digest(prompt),
      },
      {
        messageId: "message-2",
        turnId: "turn-1",
        sequence: 2,
        createdAt: NOW,
        kind: "agent_text",
        role: "assistant",
        content: response,
        contentDigest: sha256Digest(response),
        final: true,
      },
    ],
    pendingMutations: [],
    process: {
      state: "RUNNING",
      workerId: "worker-1",
      startedAt: NOW,
    },
    journal: {
      firstSequence: 1,
      lastSequence: 2,
      headDigest: sha256Digest("journal-head"),
      complete: true,
    },
    resumable: true,
    observedAt: NOW,
  };
}

function changeSnapshot(): RuntimeChangeSnapshot {
  const entries: readonly RuntimeMutationLedgerEntry[] = [{
    mutationId: "mutation-1",
    sequence: 1,
    toolCallId: "tool-call-1",
    toolName: "replace_exact_text",
    path: "src/fixture.ts",
    state: "APPLIED",
    intentDigest: sha256Digest("intent"),
    beforeDigest: sha256Digest("before"),
    afterDigest: sha256Digest("after"),
  }];
  const ledger = {
    intentCount: 1,
    appliedCount: 1,
    pendingCount: 0,
    entries,
    headDigest: runtimeMutationLedgerDigest(entries),
    complete: true,
  } as const;
  const source = {
    executionId: "execution-1",
    sessionId: "session-1",
    turnId: "turn-1",
    baseCommit: COMMIT,
    headCommit: NEXT_COMMIT,
    files: [{
      path: "src/fixture.ts",
      status: "modified" as const,
      baseDigest: sha256Digest("before"),
      currentDigest: sha256Digest("after"),
    }],
    ledger,
    complete: true,
    truncated: false,
  };
  return {
    contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
    ...source,
    revision: 3,
    fingerprint: runtimeChangeFingerprint(source),
    observedAt: NOW,
  };
}

test("attestation is strict and its stable digest excludes issuedAt", () => {
  const current = attestation();
  assert.doesNotThrow(() => assertValidRuntimeAttestation(current));
  assert.equal(
    runtimeAttestationDigest(current),
    runtimeAttestationDigest(attestation("2026-07-31T00:00:01.000Z")),
  );
  assert.throws(
    () => assertValidRuntimeAttestation({ ...current, unexpected: true }),
    /additional property is not allowed/,
  );
  assert.throws(
    () => assertValidRuntimeAttestation({
      ...current,
      capabilities: [...current.capabilities].reverse(),
    }),
    /strictly ascending/,
  );
});

test("mutation constructors bind exact canonical request and prompt bytes", () => {
  const prepared = createPrepareExecutionInput({
    contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
    operationId: "prepare-1",
    expectedRevision: 0,
    binding: {
      runId: "run-1",
      proposalId: "proposal-1",
      contextRevision: 1,
      contextDigest: sha256Digest("context"),
    },
    worktree: {
      repositoryPath: "/tmp/source",
      path: "/tmp/worktree",
      baseCommit: COMMIT,
    },
    promptDigest: sha256Digest("prompt"),
    runtimeAttestationDigest: runtimeAttestationDigest(attestation()),
    deadlineAt: "2026-07-31T01:00:00.000Z",
    metadata: { scenarioId: "exact-edit" },
  });
  assert.doesNotThrow(() => assertValidPrepareExecutionInput(prepared));
  assert.throws(
    () => assertValidPrepareExecutionInput({ ...prepared, deadlineAt: NOW }),
    /canonical prepare request/,
  );

  const { requestDigest: _requestDigest, ...prepareRequest } = prepared;
  for (const unsafePath of [
    "//tmp/worktree",
    "/tmp//worktree",
    "/tmp/./worktree",
    "/tmp/worktree/",
    "/tmp\\worktree",
    "/tmp/cafe\u0301",
  ]) {
    assert.throws(
      () => assertValidPrepareExecutionInput(createPrepareExecutionInput({
        ...prepareRequest,
        worktree: { ...prepareRequest.worktree, path: unsafePath },
      })),
      /normalized absolute POSIX path/,
    );
  }

  const started = createStartExecutionInput({
    contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
    operationId: "start-1",
    executionId: "execution-1",
    expectedRevision: 1,
    expectedTurnId: "turn-1",
    prompt: "prompt",
    promptDigest: sha256Digest("prompt"),
  });
  assert.doesNotThrow(() => assertValidStartExecutionInput(started));
  assert.throws(
    () => assertValidStartExecutionInput({ ...started, prompt: "changed" }),
    /exact UTF-8 prompt bytes/,
  );
});

test("execution snapshots validate authoritative message and stopped-process invariants", () => {
  const snapshot = executionSnapshot();
  assert.doesNotThrow(() => assertValidExecutionSnapshot(snapshot));
  assert.throws(
    () => assertValidExecutionSnapshot({
      ...snapshot,
      messages: snapshot.messages.map((message) =>
        message.kind === "prompt"
          ? { ...message, contentDigest: EMPTY_DIGEST }
          : message),
    }),
    /does not match content bytes/,
  );
  assert.throws(
    () => assertValidExecutionSnapshot({
      ...snapshot,
      journal: {
        ...snapshot.journal,
        firstSequence: 2,
      },
    }),
    /journal bounds must contain every projected message sequence/,
  );
  assert.throws(
    () => assertValidExecutionSnapshot({
      ...snapshot,
      state: "STOPPED",
      resumable: false,
    }),
    /terminated process/,
  );
  assert.doesNotThrow(() => assertValidExecutionSnapshot({
    ...snapshot,
    revision: 4,
    state: "STOPPED",
    process: {
      ...snapshot.process,
      state: "TERMINATED",
      terminatedAt: NOW,
    },
    resumable: false,
  }));
});

test("change snapshots bind sorted file details and a complete mutation ledger", () => {
  const snapshot = changeSnapshot();
  assert.doesNotThrow(() => assertValidRuntimeChangeSnapshot(snapshot));
  assert.throws(
    () => assertValidRuntimeChangeSnapshot({
      ...snapshot,
      ledger: { ...snapshot.ledger, pendingCount: 1 },
    }),
    /aggregate counts/,
  );
  assert.throws(
    () => assertValidRuntimeChangeSnapshot({
      ...snapshot,
      files: [{ ...snapshot.files[0], path: "../escape" }],
    }),
    /safe repository-relative/,
  );
  assert.throws(
    () => assertValidRuntimeChangeSnapshot({ ...snapshot, revision: 99, fingerprint: EMPTY_DIGEST }),
    /canonical change snapshot/,
  );
  const laterObservation = { ...snapshot, revision: 99 };
  assert.equal(
    snapshot.fingerprint,
    runtimeChangeFingerprint(laterObservation),
    "observation revision must not perturb the worktree/ledger fingerprint",
  );
});

test("stop receipt is an irreversible, terminated, non-resumable receipt", () => {
  const receipt: StopReceipt = {
    contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
    kind: "stop",
    operationId: "stop-1",
    requestDigest: sha256Digest("request"),
    executionId: "execution-1",
    sessionId: "session-1",
    turnId: "turn-1",
    revision: 4,
    state: "STOPPED",
    irreversible: true,
    resumable: false,
    workerTerminated: true,
    stoppedAt: NOW,
  };
  assert.doesNotThrow(() => assertValidStopReceipt(receipt));
  assert.doesNotThrow(() => assertValidRuntimeOperationReceipt(receipt));
  assert.throws(
    () => assertValidStopReceipt({ ...receipt, workerTerminated: false }),
    /expected true/,
  );
});
