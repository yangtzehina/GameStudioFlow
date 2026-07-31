import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { Ajv2020 } from "ajv/dist/2020.js";

import {
  sha256Digest,
  type ApprovalActor,
  type ContextManifest,
  type JsonValue,
  type PromotionDecision,
  type RunEnvelope,
  type Sha256Digest,
} from "@gamestudioflow/protocol";

import {
  ContextKernel,
  OutputDeadlineExceededError,
  type RecordOutputInput,
  type RunExecutionState,
} from "../src/index.ts";

const schemaDirectory = new URL("../../protocol/schemas/", import.meta.url);

function loadSchema(filename: string): object {
  return JSON.parse(
    readFileSync(new URL(filename, schemaDirectory), "utf8"),
  ) as object;
}

function protocolValidators(): Readonly<Record<string, (value: unknown) => boolean>> {
  const ajv = new Ajv2020({
    allErrors: true,
    strict: true,
    strictRequired: false,
  });
  const contextSchema = loadSchema("context.schema.json");
  ajv.addSchema(contextSchema);
  const schemas: Array<readonly [string, object]> = [
    ["context", contextSchema],
    ["run", loadSchema("run-envelope.schema.json")],
    ["output", loadSchema("output-envelope.schema.json")],
    ["evidence", loadSchema("evidence.schema.json")],
    ["approval", loadSchema("approval.schema.json")],
    ["promotion", loadSchema("promotion-decision.schema.json")],
  ];

  return Object.fromEntries(
    schemas.map(([name, schema]) => [name, ajv.compile(schema)]),
  );
}

const CI_PRODUCER = {
  kind: "ci",
  id: "test-ci",
} as const;

function reviewer(subjectId: string): ApprovalActor {
  return {
    subjectId,
    provider: "mattermost",
  };
}

function reason(decision: PromotionDecision): string | undefined {
  return decision.reasons[0];
}

function manifest(
  proposalId: string,
  options: {
    title?: string;
    requiredEvidenceKinds?: string[];
    requireApproval?: boolean;
  } = {},
): ContextManifest {
  return {
    proposalId,
    title: options.title ?? "Perfect Parry",
    inputs: {
      planning: [{
        kind: "planning",
        logicalId: "PRD-perfect-parry",
        revision: 1,
        uri: "git://game/.gameflow/proposals/PROP-0001/prd.md",
        digest: sha256Digest("perfect-parry-prd-v1"),
      }],
      source: [{
        kind: "source",
        logicalId: "game-source",
        revision: "abc123",
        uri: "git://game@abc123",
        digest: sha256Digest("source-tree-abc123"),
      }],
    },
    promotionPolicy: {
      requiredEvidenceKinds:
        options.requiredEvidenceKinds ?? ["tests"],
      requireApproval: options.requireApproval ?? true,
    },
  };
}

function recordOutput(
  kernel: ContextKernel,
  run: RunEnvelope,
  agentSessionId?: string,
  agentTurnId?: string,
): string {
  const bytes = `artifact:${run.runId}`;
  const digest = sha256Digest(bytes);
  kernel.recordOutput(run.runId, {
    basedOn: run.baseContext,
    artifact: {
      kind: "candidate",
      uri: `inline://${run.runId}/artifact`,
      digest,
    },
    artifactBytes: bytes,
    ...(agentSessionId === undefined ? {} : { agentSessionId }),
    ...(agentTurnId === undefined ? {} : { agentTurnId }),
  });
  return digest;
}

function recordPassingEvidence(
  kernel: ContextKernel,
  run: RunEnvelope,
  kind = "tests",
): void {
  kernel.recordEvidence(run.runId, {
    kind,
    passed: true,
    uri: `inline://${run.runId}/${kind}`,
    content: `${kind} passed`,
    producer: CI_PRODUCER,
  });
}

function readyRun(
  kernel: ContextKernel,
  proposalId: string,
  executor = "codex",
): RunEnvelope {
  kernel.publishContext(proposalId, manifest(proposalId));
  const run = kernel.startRun(proposalId, executor);
  recordOutput(kernel, run);
  recordPassingEvidence(kernel, run);
  kernel.approve(run.runId, reviewer("user-1"));
  return run;
}

function externalTaskId(run: RunEnvelope): string {
  return `task:${run.runId}`;
}

function externalSessionId(run: RunEnvelope): string {
  return `session:${run.runId}`;
}

function externalTurnId(run: RunEnvelope): string {
  return `turn:${run.runId}`;
}

function externalPromptDigest(run: RunEnvelope): Sha256Digest {
  return sha256Digest(`raw-prompt:${run.runId}`);
}

function externalRuntimeDigest(run: RunEnvelope): Sha256Digest {
  return sha256Digest(`runtime-snapshot:${run.runId}`);
}

function bindKandev(kernel: ContextKernel, run: RunEnvelope): void {
  kernel.bindExecution(run.runId, {
    adapterId: "kandev",
    externalTaskId: externalTaskId(run),
    externalSessionId: externalSessionId(run),
    context: run.baseContext,
  });
}

function pinKandev(kernel: ContextKernel, run: RunEnvelope): void {
  kernel.pinExecutionTurn(run.runId, {
    adapterId: "kandev",
    externalTaskId: externalTaskId(run),
    externalSessionId: externalSessionId(run),
    externalTurnId: externalTurnId(run),
    externalPromptDigest: externalPromptDigest(run),
    externalRuntimeDigest: externalRuntimeDigest(run),
  });
}

function readyBoundRun(
  kernel: ContextKernel,
  proposalId: string,
): RunEnvelope {
  kernel.publishContext(proposalId, manifest(proposalId));
  const run = kernel.startRun(proposalId, "codex");
  bindKandev(kernel, run);
  pinKandev(kernel, run);
  observeKandev(
    kernel,
    run,
    `ready-bound:${run.runId}`,
    "CANDIDATE_READY",
    "2026-07-28T10:59:59Z",
  );
  recordOutput(
    kernel,
    run,
    externalSessionId(run),
    externalTurnId(run),
  );
  recordPassingEvidence(kernel, run);
  kernel.approve(run.runId, reviewer("user-1"));
  return run;
}

function observeKandev(
  kernel: ContextKernel,
  run: RunEnvelope,
  eventKey: string,
  state: RunExecutionState,
  sourceUpdatedAt: string,
  payload: JsonValue = { state },
) {
  return kernel.observeExecution(run.runId, {
    adapterId: "kandev",
    eventKey,
    eventType: "session.snapshot",
    externalTaskId: externalTaskId(run),
    externalSessionId: externalSessionId(run),
    state,
    sourceUpdatedAt,
    payload,
  });
}

test("publishes an immutable context and starts a pinned run", () => {
  const kernel = new ContextKernel();
  const snapshot = kernel.publishContext("PROP-0001", manifest("PROP-0001"));
  const run = kernel.startRun("PROP-0001", "codex");

  assert.equal(snapshot.ref.revision, 1);
  assert.equal(run.baseContext.revision, snapshot.ref.revision);
  assert.equal(run.baseContext.digest, snapshot.ref.digest);
  assert.deepEqual(run.requiredEvidenceKinds, ["tests"]);
  assert.equal(run.requireApproval, true);
  assert.deepEqual(kernel.run(run.runId), run);
  assert.throws(
    () => kernel.startRun(
      "PROP-0001",
      { adapterId: "kandev", tool: "codex", profile: "" },
    ),
    /agent\.profile/,
  );
  const untrustedAgent = {
    adapterId: "kandev",
    tool: "codex",
    model: "gpt-5",
    injected: true,
  };
  const normalized = kernel.startRun("PROP-0001", untrustedAgent);
  assert.deepEqual(normalized.agent, {
    adapterId: "kandev",
    tool: "codex",
    model: "gpt-5",
  });
  kernel.close();
});

test("kernel records satisfy all six public wire contracts", () => {
  const kernel = new ContextKernel();
  const snapshot = kernel.publishContext("PROP-WIRE", manifest("PROP-WIRE"));
  const run = kernel.startRun("PROP-WIRE", {
    adapterId: "kandev",
    tool: "codex",
    profile: "implementation",
  });
  const bytes = "wire candidate";
  const output = kernel.recordOutput(run.runId, {
    basedOn: run.baseContext,
    artifact: {
      kind: "candidate",
      uri: "git://game@candidate",
      digest: sha256Digest(bytes),
    },
    artifactBytes: bytes,
    agentSessionId: "kandev-session-1",
    agentTurnId: "kandev-turn-1",
  });
  const evidence = kernel.recordEvidence(run.runId, {
    kind: "tests",
    passed: true,
    uri: "ci://builds/1/tests",
    content: "25 tests passed",
    producer: CI_PRODUCER,
  }).record;
  const approval = kernel.approve(
    run.runId,
    reviewer("reviewer-1"),
    true,
    "Ready to promote",
  ).record;
  const promotion = kernel.promote(run.runId, "wire-contract-promotion");
  const validators = protocolValidators();

  for (const [name, record] of [
    ["context", snapshot],
    ["run", run],
    ["output", output],
    ["evidence", evidence],
    ["approval", approval],
    ["promotion", promotion],
  ] as const) {
    assert.equal(validators[name]?.(record), true, `${name} contract failed`);
  }

  kernel.close();
});

test("rejects malformed manifests at the runtime persistence boundary", () => {
  const kernel = new ContextKernel();
  const valid = manifest("PROP-RUNTIME-VALIDATION", {
    requireApproval: false,
  });
  const malformed = [
    {
      ...valid,
      promotionPolicy: {
        requiredEvidenceKinds: ["tests"],
      },
    },
    {
      ...valid,
      promotionPolicy: {
        requiredEvidenceKinds: ["tests"],
        requireApproval: "yes",
      },
    },
    {
      ...valid,
      inputs: {
        planning: [{
          kind: "planning",
          uri: "git://game/prd.md",
          digest: "sha256:not-a-valid-digest",
        }],
      },
    },
  ];

  for (const candidate of malformed) {
    assert.throws(
      () => kernel.publishContext(
        "PROP-RUNTIME-VALIDATION",
        candidate as unknown as ContextManifest,
      ),
      TypeError,
    );
  }

  kernel.publishContext("PROP-RUNTIME-VALIDATION", valid);
  assert.equal(
    kernel.startRun("PROP-RUNTIME-VALIDATION", "codex").requireApproval,
    false,
  );
  kernel.close();
});

test("promotes a current, evidenced, approved output", () => {
  const kernel = new ContextKernel();
  const run = readyRun(kernel, "PROP-CURRENT");

  const decision = kernel.promote(run.runId);
  assert.equal(decision.status, "promoted");
  assert.equal(decision.runId, run.runId);
  assert.deepEqual(decision.reasons, ["atomic_result_head_cas"]);
  assert.equal(decision.basedOn.digest, run.baseContext.digest);
  assert.equal(decision.observedCurrentContext.digest, run.baseContext.digest);
  assert.equal(decision.resultingResultGeneration, 1);
  assert.equal(kernel.proposalState("PROP-CURRENT").currentResult?.runId, run.runId);
  kernel.close();
});

test("text-only agent responses are never promotable outputs", () => {
  const kernel = new ContextKernel();
  kernel.publishContext(
    "PROP-AGENT-RESPONSE",
    manifest("PROP-AGENT-RESPONSE", {
      requiredEvidenceKinds: ["tests"],
      requireApproval: false,
    }),
  );
  const run = kernel.startRun("PROP-AGENT-RESPONSE", "codex");
  const response = "This request does not require a repository change.";
  const digest = sha256Digest(response);
  kernel.recordOutput(run.runId, {
    basedOn: run.baseContext,
    artifact: {
      kind: "agent/text-response",
      uri: `inline://${run.runId}/response`,
      digest,
    },
    artifactBytes: response,
    summary: response,
    metadata: {
      outcome_kind: "agent_response",
      response_digest: digest,
    },
  });

  assert.equal(
    reason(kernel.promote(run.runId)),
    "non_promotable_output",
  );
  assert.equal(kernel.proposalState("PROP-AGENT-RESPONSE").currentResult, null);
  kernel.close();
});

test("bound executions promote only from CANDIDATE_READY", () => {
  const kernel = new ContextKernel();
  for (const state of ["RUNNING", "FAILED", "CANCELLED"] as const) {
    const proposalId = `PROP-EXECUTION-GATE-${state}`;
    kernel.publishContext(proposalId, manifest(proposalId));
    const run = kernel.startRun(proposalId, "codex");
    bindKandev(kernel, run);
    pinKandev(kernel, run);
    observeKandev(
      kernel,
      run,
      `execution-gate-${state}`,
      state,
      "2026-07-28T11:00:00Z",
    );

    const idempotencyKey = `execution-gate:${state}`;
    const decision = kernel.promote(run.runId, idempotencyKey);
    assert.equal(
      reason(decision),
      state === "RUNNING"
        ? "execution_not_candidate_ready"
        : state === "FAILED"
          ? "execution_failed"
          : "execution_cancelled",
    );
    assert.equal(decision.status, "hold");
    assert.equal(kernel.proposalState(proposalId).currentResult, null);

    if (state === "RUNNING") {
      observeKandev(
        kernel,
        run,
        "execution-gate-running-now-ready",
        "CANDIDATE_READY",
        "2026-07-28T11:00:01Z",
      );
      recordOutput(
        kernel,
        run,
        externalSessionId(run),
        externalTurnId(run),
      );
      recordPassingEvidence(kernel, run);
      kernel.approve(run.runId, reviewer("user-1"));
      const promoted = kernel.promote(run.runId, idempotencyKey);
      assert.equal(promoted.status, "promoted");
      assert.deepEqual(
        kernel.promote(run.runId, idempotencyKey),
        promoted,
      );
    }
  }

  const candidate = readyBoundRun(
    kernel,
    "PROP-EXECUTION-GATE-CANDIDATE_READY",
  );
  const promoted = kernel.promote(
    candidate.runId,
    "execution-gate:CANDIDATE_READY",
  );
  assert.equal(promoted.status, "promoted");
  assert.equal(reason(promoted), "atomic_result_head_cas");

  kernel.close();
});

test("evidence-set digests are independent of insertion order and generated ids", () => {
  const kernel = new ContextKernel();
  kernel.publishContext(
    "PROP-EVIDENCE-ORDER",
    manifest("PROP-EVIDENCE-ORDER", {
      requiredEvidenceKinds: ["tests", "tests|lint"],
      requireApproval: false,
    }),
  );
  const first = kernel.startRun("PROP-EVIDENCE-ORDER", "codex");
  const second = kernel.startRun("PROP-EVIDENCE-ORDER", "claude-code");
  const outputBytes = "identical candidate output";
  const outputDigest = sha256Digest(outputBytes);
  for (const run of [first, second]) {
    kernel.recordOutput(run.runId, {
      basedOn: run.baseContext,
      artifact: {
        kind: "candidate",
        uri: "inline://shared/candidate",
        digest: outputDigest,
      },
      artifactBytes: outputBytes,
    });
  }

  const evidence = [
    {
      kind: "tests",
      passed: true,
      uri: "inline://shared/tests|unit",
      content: "unit|tests passed",
      producer: CI_PRODUCER,
    },
    {
      kind: "tests|lint",
      passed: true,
      uri: "inline://shared/tests",
      content: "lint passed",
      producer: CI_PRODUCER,
    },
  ] as const;
  let firstSetDigest = sha256Digest([]);
  for (const item of evidence) {
    firstSetDigest = kernel.recordEvidence(first.runId, item).evidenceSetDigest;
  }
  let secondSetDigest = sha256Digest([]);
  for (const item of [...evidence].reverse()) {
    secondSetDigest = kernel.recordEvidence(second.runId, item).evidenceSetDigest;
  }

  assert.equal(firstSetDigest, secondSetDigest);
  kernel.close();
});

test("failed evidence recording rolls back without leaving a partial row", () => {
  const kernel = new ContextKernel();
  kernel.publishContext("PROP-EVIDENCE-ROLLBACK", manifest("PROP-EVIDENCE-ROLLBACK"));
  const run = kernel.startRun("PROP-EVIDENCE-ROLLBACK", "codex");
  recordOutput(kernel, run);
  const evidence = {
    kind: "tests",
    passed: true,
    uri: "inline://shared/rollback",
    content: "tests passed",
    producer: CI_PRODUCER,
  };

  assert.throws(
    () => kernel.recordEvidence(run.runId, {
      ...evidence,
      subjectDigest: sha256Digest("wrong output"),
    }),
    /not bound/,
  );
  assert.doesNotThrow(() => kernel.recordEvidence(run.runId, evidence));
  kernel.close();
});

test("holds an old run after a new desired context is published", () => {
  const kernel = new ContextKernel();
  const run = readyRun(kernel, "PROP-STALE");
  kernel.publishContext(
    "PROP-STALE",
    manifest("PROP-STALE", { title: "Perfect Parry v2" }),
  );

  const decision = kernel.promote(run.runId);
  assert.equal(decision.status, "hold");
  assert.deepEqual(decision.reasons, ["stale_context"]);
  assert.notEqual(
    decision.observedCurrentContext.digest,
    decision.basedOn.digest,
  );
  kernel.close();
});

test("recording any new evidence invalidates an earlier approval", () => {
  const kernel = new ContextKernel();
  kernel.publishContext(
    "PROP-APPROVAL-BINDING",
    manifest("PROP-APPROVAL-BINDING"),
  );
  const run = kernel.startRun("PROP-APPROVAL-BINDING", "codex");
  recordOutput(kernel, run);
  recordPassingEvidence(kernel, run);
  kernel.approve(run.runId, reviewer("reviewer"));

  recordPassingEvidence(kernel, run, "lint");
  assert.equal(reason(kernel.promote(run.runId)), "approval_binding_mismatch");

  kernel.approve(run.runId, reviewer("reviewer"));
  assert.equal(kernel.promote(run.runId).status, "promoted");
  kernel.close();
});

test("holds an output that does not echo the run context", () => {
  const kernel = new ContextKernel();
  kernel.publishContext("PROP-BINDING", manifest("PROP-BINDING"));
  const run = kernel.startRun("PROP-BINDING", "claude-code");
  const bytes = "mismatched output";
  kernel.recordOutput(run.runId, {
    basedOn: {
      revision: 999,
      digest: sha256Digest("different context"),
    },
    artifact: {
      kind: "candidate",
      uri: "inline://mismatched",
      digest: sha256Digest(bytes),
    },
    artifactBytes: bytes,
  });
  recordPassingEvidence(kernel, run);
  kernel.approve(run.runId, reviewer("user-1"));

  assert.equal(reason(kernel.promote(run.runId)), "output_context_mismatch");
  kernel.close();
});

test("reads required evidence from the frozen context policy", () => {
  const kernel = new ContextKernel();
  kernel.publishContext(
    "PROP-POLICY",
    manifest("PROP-POLICY", {
      requiredEvidenceKinds: ["tests", "art-review"],
    }),
  );
  const run = kernel.startRun("PROP-POLICY", "kimi");
  recordOutput(kernel, run);
  recordPassingEvidence(kernel, run, "tests");
  kernel.approve(run.runId, reviewer("art-director"));

  assert.equal(reason(kernel.promote(run.runId)), "evidence_failed_or_missing");
  recordPassingEvidence(kernel, run, "art-review");
  assert.equal(reason(kernel.promote(run.runId)), "approval_binding_mismatch");
  kernel.approve(run.runId, reviewer("art-director"));
  assert.equal(kernel.promote(run.runId).status, "promoted");
  kernel.close();
});

test("only trusted CI evidence can satisfy a required promotion kind", () => {
  const kernel = new ContextKernel();
  kernel.publishContext(
    "PROP-TRUSTED-CI",
    manifest("PROP-TRUSTED-CI"),
  );
  const run = kernel.startRun("PROP-TRUSTED-CI", "codex");
  recordOutput(kernel, run);
  kernel.recordEvidence(run.runId, {
    kind: "tests",
    passed: true,
    uri: `inline://${run.runId}/agent-tests`,
    content: "agent claims tests passed",
    producer: { kind: "agent", id: "codex" },
  });
  kernel.approve(run.runId, reviewer("reviewer"));

  assert.equal(reason(kernel.promote(run.runId)), "evidence_failed_or_missing");

  recordPassingEvidence(kernel, run);
  assert.equal(reason(kernel.promote(run.runId)), "approval_binding_mismatch");
  kernel.approve(run.runId, reviewer("reviewer"));
  assert.equal(kernel.promote(run.runId).status, "promoted");
  kernel.close();
});

test("a held promotion can continue after approval is supplied", () => {
  const kernel = new ContextKernel();
  kernel.publishContext("PROP-APPROVAL", manifest("PROP-APPROVAL"));
  const run = kernel.startRun("PROP-APPROVAL", "pi");
  recordOutput(kernel, run);
  recordPassingEvidence(kernel, run);

  assert.equal(reason(kernel.promote(run.runId)), "approval_missing");
  kernel.approve(run.runId, reviewer("user-2"));
  assert.equal(kernel.promote(run.runId).status, "promoted");
  kernel.close();
});

test("only one run from the same result generation can become current", () => {
  const kernel = new ContextKernel();
  kernel.publishContext("PROP-WINNER", manifest("PROP-WINNER"));
  const first = kernel.startRun("PROP-WINNER", "codex");
  const second = kernel.startRun("PROP-WINNER", "claude-code");
  for (const run of [first, second]) {
    recordOutput(kernel, run);
    recordPassingEvidence(kernel, run);
    kernel.approve(run.runId, reviewer("user-1"));
  }

  assert.equal(kernel.promote(first.runId).status, "promoted");
  assert.equal(reason(kernel.promote(second.runId)), "result_head_advanced");
  assert.equal(kernel.proposalState("PROP-WINNER").currentResult?.runId, first.runId);
  kernel.close();
});

test("promotion retries are idempotent and keys cannot cross requests", () => {
  const kernel = new ContextKernel();
  const first = readyRun(kernel, "PROP-IDEM-1");
  const second = readyRun(kernel, "PROP-IDEM-2");

  const promoted = kernel.promote(first.runId, "shared-key");
  assert.equal(promoted.status, "promoted");
  assert.deepEqual(kernel.promote(first.runId, "shared-key"), promoted);
  assert.equal(
    reason(kernel.promote(second.runId, "shared-key")),
    "idempotency_key_reused_with_different_request",
  );
  kernel.close();
});

test("run creation receipts survive caller receipt loss and database reopen", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gamestudioflow-run-once-"));
  const filename = path.join(directory, "kernel.sqlite");
  const requestDigest = sha256Digest({
    instruction: "Implement the requested change",
    repository: "combat",
  });
  let kernel = new ContextKernel(filename);
  kernel.publishContext("PROP-RUN-ONCE", manifest("PROP-RUN-ONCE"));
  const first = kernel.startRunOnce(
    "PROP-RUN-ONCE",
    "codex",
    "implementation",
    "mattermost:start-run:post-1",
    requestDigest,
  );
  assert.equal(first.duplicate, false);
  assert.deepEqual(
    kernel.lookupStartRunReceipt(
      "mattermost:start-run:post-1",
      requestDigest,
    ),
    { run: first.run, duplicate: true },
  );
  assert.deepEqual(
    kernel.startRunOnce(
      "PROP-RUN-ONCE",
      "codex",
      "implementation",
      "mattermost:start-run:post-1",
      requestDigest,
    ),
    { run: first.run, duplicate: true },
  );
  assert.throws(
    () => kernel.startRunOnce(
      "PROP-RUN-ONCE",
      "codex",
      "implementation",
      "mattermost:start-run:post-1",
      sha256Digest("different request"),
    ),
    /different request/,
  );
  kernel.close();

  kernel = new ContextKernel(filename);
  assert.deepEqual(
    kernel.lookupStartRunReceipt(
      "mattermost:start-run:post-1",
      requestDigest,
    ),
    { run: first.run, duplicate: true },
  );
  assert.deepEqual(
    kernel.startRunOnce(
      "PROP-RUN-ONCE",
      "codex",
      "implementation",
      "mattermost:start-run:post-1",
      requestDigest,
    ),
    { run: first.run, duplicate: true },
  );
  kernel.close();
  rmSync(directory, { recursive: true, force: true });
});

test("a new desired context marks the promoted result stale", () => {
  const kernel = new ContextKernel();
  const run = readyRun(kernel, "PROP-DRIFT");
  kernel.promote(run.runId);
  assert.equal(kernel.proposalState("PROP-DRIFT").currentResult?.isStale, false);

  kernel.publishContext(
    "PROP-DRIFT",
    manifest("PROP-DRIFT", { title: "Perfect Parry balance pass" }),
  );
  const state = kernel.proposalState("PROP-DRIFT");
  assert.equal(state.desiredContext.revision, 2);
  assert.equal(state.currentResult?.contextRevision, 1);
  assert.equal(state.currentResult?.isStale, true);
  kernel.close();
});

test("state survives a database reopen", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gamestudioflow-"));
  const filename = path.join(directory, "kernel.sqlite");
  let kernel = new ContextKernel(filename);
  const run = readyRun(kernel, "PROP-REOPEN");
  kernel.close();

  kernel = new ContextKernel(filename);
  assert.equal(kernel.promote(run.runId).status, "promoted");
  kernel.close();
  rmSync(directory, { recursive: true, force: true });
});

test("promotion recomputes and rejects a tampered stored evidence-set digest", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gamestudioflow-tamper-"));
  const filename = path.join(directory, "kernel.sqlite");
  let kernel = new ContextKernel(filename);
  const run = readyRun(kernel, "PROP-EVIDENCE-TAMPER");
  kernel.close();

  const database = new DatabaseSync(filename);
  database
    .prepare("UPDATE runs SET evidence_set_digest = ? WHERE run_id = ?")
    .run(sha256Digest("forged evidence set"), run.runId);
  database.close();

  kernel = new ContextKernel(filename);
  assert.equal(
    reason(kernel.promote(run.runId)),
    "evidence_set_digest_mismatch",
  );
  kernel.close();
  rmSync(directory, { recursive: true, force: true });
});

test("promotion requires immutable external prompt and runtime digests", () => {
  const directory = mkdtempSync(
    path.join(tmpdir(), "gamestudioflow-prompt-gate-"),
  );
  const filename = path.join(directory, "kernel.sqlite");
  let kernel: ContextKernel | null = new ContextKernel(filename);

  try {
    const promptRun = readyBoundRun(
      kernel,
      "PROP-PROMPT-DIGEST-GATE",
    );
    const runtimeRun = readyBoundRun(
      kernel,
      "PROP-RUNTIME-DIGEST-GATE",
    );
    kernel.close();
    kernel = null;

    const tamper = new DatabaseSync(filename);
    try {
      tamper
        .prepare(`
          UPDATE run_executions
          SET external_prompt_digest = NULL
          WHERE run_id = ?
        `)
        .run(promptRun.runId);
      tamper
        .prepare(`
          UPDATE run_executions
          SET external_runtime_digest = NULL
          WHERE run_id = ?
        `)
        .run(runtimeRun.runId);
    } finally {
      tamper.close();
    }

    kernel = new ContextKernel(filename);
    assert.equal(
      reason(kernel.promote(promptRun.runId)),
      "execution_output_binding_mismatch",
    );
    assert.equal(
      kernel.proposalState("PROP-PROMPT-DIGEST-GATE").currentResult,
      null,
    );
    assert.equal(
      reason(kernel.promote(runtimeRun.runId)),
      "execution_output_binding_mismatch",
    );
    assert.equal(
      kernel.proposalState("PROP-RUNTIME-DIGEST-GATE").currentResult,
      null,
    );
  } finally {
    kernel?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("output bytes are verified and promoted runs are immutable", () => {
  const kernel = new ContextKernel();
  kernel.publishContext("PROP-IMMUTABLE", manifest("PROP-IMMUTABLE"));
  const run = kernel.startRun("PROP-IMMUTABLE", "codex");
  assert.throws(
    () => kernel.recordOutput(run.runId, {
      basedOn: run.baseContext,
      artifact: {
        kind: "candidate",
        uri: "inline://tampered",
        digest: sha256Digest("different"),
      },
      artifactBytes: "actual",
    }),
    /does not match/,
  );

  recordOutput(kernel, run);
  recordPassingEvidence(kernel, run);
  kernel.approve(run.runId, reviewer("user-1"));
  kernel.promote(run.runId);

  assert.throws(
    () => recordPassingEvidence(kernel, run, "lint"),
    /promoted run is immutable/i,
  );
  assert.throws(
    () => kernel.approve(run.runId, reviewer("user-2")),
    /promoted run is immutable/i,
  );
  kernel.close();
});

test("retrieves the exact context frozen for a run after the desired context advances", () => {
  const kernel = new ContextKernel();
  const first = kernel.publishContext(
    "PROP-FROZEN-CONTEXT",
    manifest("PROP-FROZEN-CONTEXT", { title: "First revision" }),
  );
  const run = kernel.startRun("PROP-FROZEN-CONTEXT", "codex");
  kernel.publishContext(
    "PROP-FROZEN-CONTEXT",
    manifest("PROP-FROZEN-CONTEXT", { title: "Second revision" }),
  );

  assert.deepEqual(kernel.contextForRun(run.runId), first);
  assert.equal(
    kernel.proposalState("PROP-FROZEN-CONTEXT").desiredContext.revision,
    2,
  );
  assert.throws(() => kernel.contextForRun("run_unknown"), /Unknown run/);
  kernel.close();
});

test("rejects calendar timestamps that Date.parse would silently normalize", () => {
  const kernel = new ContextKernel();
  kernel.publishContext("PROP-TIMESTAMP", manifest("PROP-TIMESTAMP"));
  const run = kernel.startRun("PROP-TIMESTAMP", "codex");
  const binding = {
    adapterId: "kandev",
    externalTaskId: externalTaskId(run),
    externalSessionId: externalSessionId(run),
    context: run.baseContext,
  } as const;

  assert.throws(
    () => kernel.bindExecution(run.runId, {
      ...binding,
      deadlineAt: "2026-02-31T00:00:00Z",
    }),
    /RFC 3339 timestamp/,
  );
  kernel.bindExecution(run.runId, {
    ...binding,
    deadlineAt: "2028-02-29T23:59:59.999999999+14:00",
  });
  assert.throws(
    () => observeKandev(
      kernel,
      run,
      "event-invalid-calendar-time",
      "RUNNING",
      "2026-04-31T24:00:00Z",
    ),
    /RFC 3339 timestamp/,
  );
  const bytes = "invalid-not-after";
  assert.throws(
    () => kernel.recordOutputOnce(run.runId, {
      basedOn: run.baseContext,
      artifact: {
        kind: "candidate",
        uri: `inline://${run.runId}/invalid-not-after`,
        digest: sha256Digest(bytes),
      },
      artifactBytes: bytes,
      notAfter: "2026-02-31T00:00:00Z",
    }),
    /RFC 3339 timestamp/,
  );
  assert.equal(kernel.execution(run.runId).state, "CREATED");
  kernel.close();
});

test("binds one stable external session to the run and makes binding retries safe", () => {
  const kernel = new ContextKernel();
  kernel.publishContext("PROP-EXECUTION-BIND", manifest("PROP-EXECUTION-BIND"));
  const run = kernel.startRun("PROP-EXECUTION-BIND", "codex");
  const binding = {
    adapterId: "kandev",
    externalTaskId: externalTaskId(run),
    externalSessionId: externalSessionId(run),
    externalExecutionId: "execution-at-bind",
    context: run.baseContext,
    worktrees: [{
      worktreeId: "worktree-1",
      repositoryId: "game",
      path: "/workspace/game",
      branch: "agent/initial",
    }],
    deadlineAt: "2026-07-29T12:00:00Z",
    metadata: {
      transport: "http-snapshot",
    },
  } as const;

  const created = kernel.bindExecution(run.runId, binding);
  assert.equal(created.state, "CREATED");
  assert.deepEqual(created.context, run.baseContext);
  assert.deepEqual(created.worktrees, binding.worktrees);
  assert.deepEqual(created.metadata, binding.metadata);
  assert.deepEqual(kernel.bindExecution(run.runId, binding), created);
  assert.throws(
    () => kernel.bindExecution(run.runId, {
      ...binding,
      externalExecutionId: "conflicting-execution-before-observation",
    }),
    /already bound to a different execution/,
  );

  const observation = {
    adapterId: "kandev",
    eventType: "session.snapshot",
    externalTaskId: binding.externalTaskId,
    externalSessionId: binding.externalSessionId,
    state: "RUNNING",
    sourceUpdatedAt: "2026-07-28T12:00:00.000000001Z",
    payload: { status: "running" },
  } as const;
  assert.throws(
    () => kernel.observeExecution(run.runId, {
      ...observation,
      eventKey: "execution-identity-drift",
      externalExecutionId: "execution-after-restart",
      worktrees: binding.worktrees,
    }),
    /execution identity cannot drift/i,
  );
  assert.throws(
    () => kernel.observeExecution(run.runId, {
      ...observation,
      eventKey: "worktree-identity-drift",
      externalExecutionId: binding.externalExecutionId,
      worktrees: [{
        ...binding.worktrees[0],
        branch: "agent/resumed",
      }],
    }),
    /worktree identity cannot drift/i,
  );
  const advanced = kernel.observeExecution(run.runId, {
    ...observation,
    eventKey: "bind-retry-after-observation",
    externalExecutionId: binding.externalExecutionId,
    worktrees: binding.worktrees,
  });
  assert.deepEqual(kernel.bindExecution(run.runId, binding), advanced.execution);

  const second = kernel.startRun("PROP-EXECUTION-BIND", "claude-code");
  assert.throws(
    () => kernel.bindExecution(second.runId, {
      adapterId: "kandev",
      externalTaskId: externalTaskId(second),
      externalSessionId: externalSessionId(second),
      context: {
        revision: second.baseContext.revision,
        digest: sha256Digest("not the frozen context"),
      },
    }),
    /does not match the frozen run/,
  );
  assert.throws(
    () => kernel.bindExecution(second.runId, {
      adapterId: binding.adapterId,
      externalTaskId: externalTaskId(second),
      externalSessionId: binding.externalSessionId,
      context: second.baseContext,
    }),
    /already bound/,
  );
  kernel.close();
});

test("pins one immutable external turn without changing the execution projection", () => {
  const kernel = new ContextKernel();
  kernel.publishContext("PROP-EXECUTION-TURN", manifest("PROP-EXECUTION-TURN"));
  const run = kernel.startRun("PROP-EXECUTION-TURN", "codex");
  const binding = {
    adapterId: "kandev",
    externalTaskId: externalTaskId(run),
    externalSessionId: externalSessionId(run),
    externalExecutionId: "execution-before-turn",
    context: run.baseContext,
    worktrees: [{
      worktreeId: "turn-worktree",
      repositoryId: "game",
      path: "/workspace/turn-game",
      branch: "agent/turn",
    }],
    deadlineAt: "2999-01-01T00:00:00Z",
    metadata: {
      transport: "two-phase-start",
    },
  } as const;
  kernel.bindExecution(run.runId, binding);
  const observed = kernel.observeExecution(run.runId, {
    adapterId: binding.adapterId,
    eventKey: "turn-observed-before-pin",
    eventType: "session.snapshot",
    externalTaskId: binding.externalTaskId,
    externalSessionId: binding.externalSessionId,
    externalExecutionId: binding.externalExecutionId,
    state: "RUNNING",
    sourceUpdatedAt: "2026-07-28T12:30:00Z",
    worktrees: [{
      worktreeId: "turn-worktree",
      repositoryId: "game",
      path: "/workspace/turn-game",
      branch: "agent/turn",
    }],
    payload: { status: "running" },
  }).execution;
  const pin = {
    adapterId: binding.adapterId,
    externalTaskId: binding.externalTaskId,
    externalSessionId: binding.externalSessionId,
    externalTurnId: "turn-immutable-1",
    externalPromptDigest: externalPromptDigest(run),
    externalRuntimeDigest: externalRuntimeDigest(run),
  } as const;

  const pinned = kernel.pinExecutionTurn(run.runId, pin);
  assert.equal(pinned.externalTurnId, pin.externalTurnId);
  assert.equal(
    pinned.externalPromptDigest,
    pin.externalPromptDigest,
  );
  assert.equal(
    pinned.externalRuntimeDigest,
    pin.externalRuntimeDigest,
  );
  assert.equal(pinned.state, observed.state);
  assert.equal(pinned.sourceUpdatedAt, observed.sourceUpdatedAt);
  assert.equal(pinned.externalExecutionId, observed.externalExecutionId);
  assert.deepEqual(pinned.worktrees, observed.worktrees);
  assert.deepEqual(pinned.metadata, observed.metadata);
  assert.equal(pinned.deadlineAt, observed.deadlineAt);
  assert.deepEqual(kernel.pinExecutionTurn(run.runId, pin), pinned);
  assert.deepEqual(kernel.bindExecution(run.runId, binding), pinned);
  assert.deepEqual(
    kernel.bindExecution(run.runId, {
      ...binding,
      externalTurnId: pin.externalTurnId,
      externalPromptDigest: pin.externalPromptDigest,
      externalRuntimeDigest: pin.externalRuntimeDigest,
    }),
    pinned,
  );

  assert.throws(
    () => kernel.pinExecutionTurn(run.runId, {
      ...pin,
      externalTurnId: "turn-conflict",
    }),
    /different external turn/,
  );
  assert.throws(
    () => kernel.bindExecution(run.runId, {
      ...binding,
      externalTurnId: "turn-conflict",
      externalPromptDigest: pin.externalPromptDigest,
      externalRuntimeDigest: pin.externalRuntimeDigest,
    }),
    /different execution/,
  );
  assert.throws(
    () => kernel.pinExecutionTurn(run.runId, {
      ...pin,
      externalPromptDigest: sha256Digest("different raw prompt"),
    }),
    /different external turn, prompt digest, or runtime digest/,
  );
  assert.throws(
    () => kernel.pinExecutionTurn(run.runId, {
      ...pin,
      externalRuntimeDigest: sha256Digest("different runtime snapshot"),
    }),
    /different external turn, prompt digest, or runtime digest/,
  );
  assert.throws(
    () => kernel.observeExecution(run.runId, {
      adapterId: binding.adapterId,
      eventKey: "same-state-execution-drift-after-pin",
      eventType: "session.snapshot",
      externalTaskId: binding.externalTaskId,
      externalSessionId: binding.externalSessionId,
      externalExecutionId: "different-execution-after-pin",
      state: "RUNNING",
      sourceUpdatedAt: "2026-07-28T12:30:01Z",
      worktrees: binding.worktrees,
      payload: { status: "running" },
    }),
    /execution identity cannot drift/i,
  );
  assert.throws(
    () => kernel.observeExecution(run.runId, {
      adapterId: binding.adapterId,
      eventKey: "same-state-worktree-drift-after-pin",
      eventType: "session.snapshot",
      externalTaskId: binding.externalTaskId,
      externalSessionId: binding.externalSessionId,
      externalExecutionId: binding.externalExecutionId,
      state: "RUNNING",
      sourceUpdatedAt: "2026-07-28T12:30:01Z",
      worktrees: [{
        ...binding.worktrees[0],
        path: "/workspace/different-turn-game",
      }],
      payload: { status: "running" },
    }),
    /worktree identity cannot drift/i,
  );
  for (const mismatch of [
    { ...pin, adapterId: "other-adapter" },
    { ...pin, externalTaskId: "other-task" },
    { ...pin, externalSessionId: "other-session" },
  ]) {
    assert.throws(
      () => kernel.pinExecutionTurn(run.runId, mismatch),
      /does not match the run execution binding/,
    );
  }

  const terminal = kernel.terminalizeExecution(run.runId, {
    state: "FAILED",
    reason: "failed after the turn was pinned",
  });
  assert.deepEqual(kernel.pinExecutionTurn(run.runId, pin), terminal);
  assert.throws(
    () => kernel.pinExecutionTurn(run.runId, {
      ...pin,
      externalTurnId: "turn-after-terminal",
    }),
    /different external turn/,
  );

  kernel.publishContext(
    "PROP-EXECUTION-TURN-TERMINAL",
    manifest("PROP-EXECUTION-TURN-TERMINAL"),
  );
  const terminalRun = kernel.startRun(
    "PROP-EXECUTION-TURN-TERMINAL",
    "codex",
  );
  bindKandev(kernel, terminalRun);
  kernel.terminalizeExecution(terminalRun.runId, {
    state: "CANCELLED",
    reason: "cancelled before a turn was discovered",
  });
  assert.throws(
    () => kernel.pinExecutionTurn(terminalRun.runId, {
      adapterId: "kandev",
      externalTaskId: externalTaskId(terminalRun),
      externalSessionId: externalSessionId(terminalRun),
      externalTurnId: "turn-too-late",
      externalPromptDigest: externalPromptDigest(terminalRun),
      externalRuntimeDigest: externalRuntimeDigest(terminalRun),
    }),
    /terminal execution cannot pin/,
  );

  kernel.publishContext(
    "PROP-EXECUTION-TURN-AT-BIND",
    manifest("PROP-EXECUTION-TURN-AT-BIND"),
  );
  const atBindRun = kernel.startRun(
    "PROP-EXECUTION-TURN-AT-BIND",
    "codex",
  );
  const atBind = kernel.bindExecution(atBindRun.runId, {
    adapterId: "kandev",
    externalTaskId: externalTaskId(atBindRun),
    externalSessionId: externalSessionId(atBindRun),
    externalTurnId: "turn-at-bind",
    externalPromptDigest: externalPromptDigest(atBindRun),
    externalRuntimeDigest: externalRuntimeDigest(atBindRun),
    context: atBindRun.baseContext,
  });
  assert.equal(atBind.externalTurnId, "turn-at-bind");
  assert.deepEqual(
    kernel.pinExecutionTurn(atBindRun.runId, {
      adapterId: "kandev",
      externalTaskId: externalTaskId(atBindRun),
      externalSessionId: externalSessionId(atBindRun),
      externalTurnId: "turn-at-bind",
      externalPromptDigest: externalPromptDigest(atBindRun),
      externalRuntimeDigest: externalRuntimeDigest(atBindRun),
    }),
    atBind,
  );

  kernel.publishContext(
    "PROP-EXECUTION-TURN-INVALID",
    manifest("PROP-EXECUTION-TURN-INVALID"),
  );
  const invalidRun = kernel.startRun(
    "PROP-EXECUTION-TURN-INVALID",
    "codex",
  );
  assert.throws(
    () => kernel.bindExecution(invalidRun.runId, {
      adapterId: "kandev",
      externalTaskId: externalTaskId(invalidRun),
      externalSessionId: externalSessionId(invalidRun),
      externalTurnId: " ",
      context: invalidRun.baseContext,
    }),
    /must be a non-empty string/,
  );
  assert.throws(
    () => kernel.bindExecution(invalidRun.runId, {
      adapterId: "kandev",
      externalTaskId: externalTaskId(invalidRun),
      externalSessionId: externalSessionId(invalidRun),
      externalTurnId: "turn-without-prompt",
      context: invalidRun.baseContext,
    }),
    /must be bound together/,
  );
  assert.throws(
    () => kernel.bindExecution(invalidRun.runId, {
      adapterId: "kandev",
      externalTaskId: externalTaskId(invalidRun),
      externalSessionId: externalSessionId(invalidRun),
      externalTurnId: "turn-with-invalid-runtime",
      externalPromptDigest: externalPromptDigest(invalidRun),
      externalRuntimeDigest: "not-a-digest" as Sha256Digest,
      context: invalidRun.baseContext,
    }),
    /externalRuntimeDigest must be a lowercase SHA-256 digest/,
  );
  assert.throws(
    () => kernel.bindExecution(invalidRun.runId, {
      adapterId: "kandev",
      externalTaskId: externalTaskId(invalidRun),
      externalSessionId: externalSessionId(invalidRun),
      externalRuntimeDigest: externalRuntimeDigest(invalidRun),
      context: invalidRun.baseContext,
    }),
    /must be bound together/,
  );
  assert.throws(
    () => kernel.bindExecution(invalidRun.runId, {
      adapterId: "kandev",
      externalTaskId: externalTaskId(invalidRun),
      externalSessionId: externalSessionId(invalidRun),
      externalPromptDigest: externalPromptDigest(invalidRun),
      context: invalidRun.baseContext,
    }),
    /must be bound together/,
  );
  bindKandev(kernel, invalidRun);
  assert.throws(
    () => observeKandev(
      kernel,
      invalidRun,
      "candidate-before-turn-and-prompt-pin",
      "CANDIDATE_READY",
      "2026-07-28T12:45:00Z",
    ),
    /requires a pinned external turn, prompt digest, and runtime digest/,
  );
  assert.throws(
    () => kernel.pinExecutionTurn(invalidRun.runId, {
      adapterId: "kandev",
      externalTaskId: externalTaskId(invalidRun),
      externalSessionId: externalSessionId(invalidRun),
      externalTurnId: "",
      externalPromptDigest: externalPromptDigest(invalidRun),
      externalRuntimeDigest: externalRuntimeDigest(invalidRun),
    }),
    /must be a non-empty string/,
  );

  kernel.publishContext(
    "PROP-EXECUTION-IDENTITY-FROZEN-AT-PIN",
    manifest("PROP-EXECUTION-IDENTITY-FROZEN-AT-PIN"),
  );
  const frozenAtPinRun = kernel.startRun(
    "PROP-EXECUTION-IDENTITY-FROZEN-AT-PIN",
    "codex",
  );
  bindKandev(kernel, frozenAtPinRun);
  pinKandev(kernel, frozenAtPinRun);
  assert.throws(
    () => kernel.observeExecution(frozenAtPinRun.runId, {
      adapterId: "kandev",
      eventKey: "late-execution-identity-after-pin",
      eventType: "session.snapshot",
      externalTaskId: externalTaskId(frozenAtPinRun),
      externalSessionId: externalSessionId(frozenAtPinRun),
      externalExecutionId: "late-execution",
      state: "RUNNING",
      sourceUpdatedAt: "2026-07-28T12:46:00Z",
      payload: { status: "running" },
    }),
    /execution identity cannot drift/i,
  );
  assert.throws(
    () => kernel.observeExecution(frozenAtPinRun.runId, {
      adapterId: "kandev",
      eventKey: "late-worktree-identity-after-pin",
      eventType: "session.snapshot",
      externalTaskId: externalTaskId(frozenAtPinRun),
      externalSessionId: externalSessionId(frozenAtPinRun),
      state: "RUNNING",
      sourceUpdatedAt: "2026-07-28T12:46:00Z",
      worktrees: [{ repositoryId: "late-repository" }],
      payload: { status: "running" },
    }),
    /worktree identity cannot drift/i,
  );

  kernel.close();
});

test("deduplicates external events transactionally and rejects key collisions", () => {
  const kernel = new ContextKernel();
  kernel.publishContext("PROP-EVENT-INBOX", manifest("PROP-EVENT-INBOX"));
  const run = kernel.startRun("PROP-EVENT-INBOX", "codex");
  bindKandev(kernel, run);
  const observation = {
    adapterId: "kandev",
    eventKey: "event-running",
    eventType: "session.snapshot",
    externalTaskId: externalTaskId(run),
    externalSessionId: externalSessionId(run),
    state: "RUNNING",
    sourceUpdatedAt: "2026-07-28T13:00:00.000000001Z",
    payload: { status: "running" },
  } as const;

  const first = kernel.observeExecution(run.runId, observation);
  const replay = kernel.observeExecution(run.runId, observation);
  assert.equal(first.duplicate, false);
  assert.equal(replay.duplicate, true);
  assert.deepEqual(replay.execution, first.execution);
  assert.throws(
    () => kernel.observeExecution(run.runId, {
      ...observation,
      payload: { status: "changed-under-the-same-key" },
    }),
    /event key was reused with different content/i,
  );

  assert.throws(
    () => observeKandev(
      kernel,
      run,
      "event-that-must-roll-back",
      "STARTING",
      "2026-07-28T13:00:00.000000002Z",
    ),
    /Invalid execution state transition/,
  );
  pinKandev(kernel, run);
  const recovered = observeKandev(
    kernel,
    run,
    "event-that-must-roll-back",
    "CANDIDATE_READY",
    "2026-07-28T13:00:00.000000002Z",
  );
  assert.equal(recovered.execution.state, "CANDIDATE_READY");
  kernel.close();
});

test("never lets an older external snapshot roll the execution projection back", () => {
  const kernel = new ContextKernel();
  kernel.publishContext("PROP-MONOTONIC", manifest("PROP-MONOTONIC"));
  const run = kernel.startRun("PROP-MONOTONIC", "codex");
  bindKandev(kernel, run);

  observeKandev(
    kernel,
    run,
    "event-starting",
    "STARTING",
    "2026-07-28T14:00:00.100000002Z",
  );
  const stale = observeKandev(
    kernel,
    run,
    "event-stale-running",
    "RUNNING",
    "2026-07-28T14:00:00.100000001Z",
  );
  assert.equal(stale.ignoredAsStale, true);
  assert.equal(stale.execution.state, "STARTING");

  const staleReplay = observeKandev(
    kernel,
    run,
    "event-stale-running",
    "RUNNING",
    "2026-07-28T14:00:00.100000001Z",
  );
  assert.equal(staleReplay.duplicate, true);
  assert.equal(staleReplay.ignoredAsStale, true);

  const newer = kernel.observeExecution(run.runId, {
    adapterId: "kandev",
    eventKey: "event-newer-running",
    eventType: "session.snapshot",
    externalTaskId: externalTaskId(run),
    externalSessionId: externalSessionId(run),
    externalExecutionId: "execution-newer",
    state: "RUNNING",
    sourceUpdatedAt: "2026-07-28T14:00:00.100000003Z",
    worktrees: [{
      repositoryId: "game",
      branch: "agent/newer",
    }],
    payload: { status: "running", sequence: 3 },
  });
  assert.equal(newer.ignoredAsStale, false);
  assert.equal(newer.execution.state, "RUNNING");
  assert.equal(newer.execution.externalExecutionId, "execution-newer");
  assert.deepEqual(newer.execution.worktrees, [{
    repositoryId: "game",
    branch: "agent/newer",
  }]);

  pinKandev(kernel, run);
  const liveActivitySettled = observeKandev(
    kernel,
    run,
    "event-live-activity-settled",
    "CANDIDATE_READY",
    "2026-07-28T14:00:00.100000003Z",
    { status: "waiting_for_input", active_subagent_count: 0 },
  );
  assert.equal(liveActivitySettled.ignoredAsStale, false);
  assert.equal(liveActivitySettled.execution.state, "CANDIDATE_READY");
  assert.throws(
    () => observeKandev(
      kernel,
      run,
      "event-illegal-equal-time-regression",
      "RUNNING",
      "2026-07-28T14:00:00.100000003Z",
    ),
    /Invalid execution state transition/,
  );
  assert.equal(kernel.execution(run.runId).state, "CANDIDATE_READY");
  kernel.close();
});

test("candidate executions can terminalize after a deadline or cancellation", () => {
  const kernel = new ContextKernel();

  for (const terminalState of ["FAILED", "CANCELLED"] as const) {
    const proposalId = `PROP-CANDIDATE-TERMINAL-${terminalState}`;
    kernel.publishContext(proposalId, manifest(proposalId));
    const run = kernel.startRun(proposalId, "codex");
    bindKandev(kernel, run);
    pinKandev(kernel, run);
    observeKandev(
      kernel,
      run,
      `candidate-before-${terminalState}`,
      "CANDIDATE_READY",
      "2026-07-28T14:30:00Z",
    );
    const terminal = observeKandev(
      kernel,
      run,
      `candidate-to-${terminalState}`,
      terminalState,
      "2026-07-28T14:30:01Z",
    );
    assert.equal(terminal.execution.state, terminalState);
    assert.throws(
      () => observeKandev(
        kernel,
        run,
        `terminal-back-to-candidate-${terminalState}`,
        "CANDIDATE_READY",
        "2026-07-28T14:30:02Z",
      ),
      /Invalid execution state transition/,
    );
  }

  kernel.close();
});

test("locally terminalizes every nonterminal execution state", () => {
  const kernel = new ContextKernel();

  for (const sourceState of [
    "CREATED",
    "STARTING",
    "RUNNING",
    "CANDIDATE_READY",
  ] as const) {
    const proposalId = `PROP-LOCAL-TERMINAL-${sourceState}`;
    kernel.publishContext(proposalId, manifest(proposalId));
    const run = kernel.startRun(proposalId, "codex");
    bindKandev(kernel, run);
    if (sourceState === "CANDIDATE_READY") {
      pinKandev(kernel, run);
    }
    if (sourceState !== "CREATED") {
      observeKandev(
        kernel,
        run,
        `local-terminal-source-${sourceState}`,
        sourceState,
        "2026-07-28T14:45:00Z",
      );
    }

    const terminal = kernel.terminalizeExecution(run.runId, {
      state: "FAILED",
      reason: `local failure from ${sourceState}`,
    });
    assert.equal(terminal.state, "FAILED");
    assert.equal(terminal.terminalReason, `local failure from ${sourceState}`);
  }

  kernel.close();
});

test("local terminalization is idempotent and immediately blocks a ready candidate", () => {
  const kernel = new ContextKernel();

  for (const terminalState of ["FAILED", "CANCELLED"] as const) {
    const proposalId = `PROP-LOCAL-GATE-${terminalState}`;
    const run = readyBoundRun(kernel, proposalId);
    observeKandev(
      kernel,
      run,
      `local-gate-candidate-${terminalState}`,
      "CANDIDATE_READY",
      "2026-07-28T14:50:00Z",
    );
    const request = {
      state: terminalState,
      reason: `coordinator terminalized as ${terminalState}`,
    } as const;

    const terminal = kernel.terminalizeExecution(run.runId, request);
    assert.deepEqual(
      kernel.terminalizeExecution(run.runId, request),
      terminal,
    );
    assert.equal(terminal.terminalReason, request.reason);
    assert.equal(terminal.sourceUpdatedAt, "2026-07-28T14:50:00Z");
    assert.equal(
      reason(kernel.promote(run.runId)),
      terminalState === "FAILED"
        ? "execution_failed"
        : "execution_cancelled",
    );
    assert.equal(kernel.proposalState(proposalId).currentResult, null);
    assert.throws(
      () => kernel.terminalizeExecution(run.runId, {
        ...request,
        reason: "a conflicting terminal reason",
      }),
      /different reason/,
    );
    assert.throws(
      () => kernel.terminalizeExecution(run.runId, {
        state: terminalState === "FAILED" ? "CANCELLED" : "FAILED",
        reason: "a conflicting terminal state",
      }),
      /already terminalized/,
    );
    assert.throws(
      () => observeKandev(
        kernel,
        run,
        `local-gate-reverse-${terminalState}`,
        "CANDIDATE_READY",
        "2026-07-28T14:50:01Z",
      ),
      /Invalid execution state transition/,
    );
  }

  kernel.close();
});

test("treats external completion as a candidate and records its output once", () => {
  const kernel = new ContextKernel();
  kernel.publishContext("PROP-CANDIDATE", manifest("PROP-CANDIDATE"));
  const run = kernel.startRun("PROP-CANDIDATE", "codex");
  bindKandev(kernel, run);
  pinKandev(kernel, run);
  observeKandev(
    kernel,
    run,
    "event-candidate",
    "CANDIDATE_READY",
    "2026-07-28T15:00:00Z",
  );

  assert.deepEqual(
    kernel.listOpenExecutions("kandev").map((item) => item.runId),
    [run.runId],
  );
  assert.equal(reason(kernel.promote(run.runId)), "missing_output");
  assert.equal(kernel.proposalState("PROP-CANDIDATE").currentResult, null);

  const artifactBytes = "candidate diff";
  const outputRequest = {
    basedOn: run.baseContext,
    artifact: {
      kind: "candidate",
      uri: `inline://${run.runId}/candidate`,
      digest: sha256Digest(artifactBytes),
    },
    artifactBytes,
    agentSessionId: externalSessionId(run),
    agentTurnId: externalTurnId(run),
    summary: "Candidate collected from the external worktree.",
  };
  const output = kernel.recordOutputOnce(run.runId, outputRequest);
  assert.equal(output.agentTurnId, externalTurnId(run));
  assert.deepEqual(
    kernel.recordOutputOnce(run.runId, outputRequest),
    output,
  );
  assert.throws(
    () => kernel.recordOutputOnce(run.runId, {
      ...outputRequest,
      artifact: {
        ...outputRequest.artifact,
        uri: `inline://${run.runId}/different-candidate`,
      },
    }),
    /already has a different output/,
  );

  assert.deepEqual(kernel.listOpenExecutions("kandev"), []);
  assert.equal(reason(kernel.promote(run.runId)), "evidence_failed_or_missing");
  assert.equal(kernel.proposalState("PROP-CANDIDATE").currentResult, null);
  kernel.close();
});

test("binds new and replayed outputs to an execution session and pinned turn", () => {
  const kernel = new ContextKernel();
  kernel.publishContext(
    "PROP-OUTPUT-SESSION-BINDING",
    manifest("PROP-OUTPUT-SESSION-BINDING"),
  );
  const run = kernel.startRun("PROP-OUTPUT-SESSION-BINDING", "codex");
  bindKandev(kernel, run);
  kernel.pinExecutionTurn(run.runId, {
    adapterId: "kandev",
    externalTaskId: externalTaskId(run),
    externalSessionId: externalSessionId(run),
    externalTurnId: externalTurnId(run),
    externalPromptDigest: externalPromptDigest(run),
    externalRuntimeDigest: externalRuntimeDigest(run),
  });
  const bytes = `artifact:${run.runId}`;
  const request = {
    basedOn: run.baseContext,
    artifact: {
      kind: "candidate",
      uri: `inline://${run.runId}/session-bound`,
      digest: sha256Digest(bytes),
    },
    artifactBytes: bytes,
  } as const;

  assert.throws(
    () => kernel.recordOutput(run.runId, request),
    /must match the bound execution session/,
  );
  assert.throws(
    () => kernel.recordOutputOnce(run.runId, {
      ...request,
      agentSessionId: "wrong-session",
    }),
    /must match the bound execution session/,
  );

  const correctRequest = {
    ...request,
    agentSessionId: externalSessionId(run),
  };
  assert.throws(
    () => kernel.recordOutputOnce(run.runId, correctRequest),
    /must match the pinned execution turn/,
  );
  assert.throws(
    () => kernel.recordOutputOnce(run.runId, {
      ...correctRequest,
      agentTurnId: "",
    }),
    /must be a non-empty string/,
  );
  assert.throws(
    () => kernel.recordOutputOnce(run.runId, {
      ...correctRequest,
      agentTurnId: "wrong-turn",
    }),
    /must match the pinned execution turn/,
  );
  const fullyBoundRequest = {
    ...correctRequest,
    agentTurnId: externalTurnId(run),
  };
  observeKandev(
    kernel,
    run,
    "output-binding-candidate-ready",
    "CANDIDATE_READY",
    "2026-07-28T15:05:00Z",
  );
  const output = kernel.recordOutputOnce(run.runId, fullyBoundRequest);
  assert.equal(output.agentSessionId, externalSessionId(run));
  assert.equal(output.agentTurnId, externalTurnId(run));
  assert.deepEqual(
    kernel.recordOutputOnce(run.runId, fullyBoundRequest),
    output,
  );
  assert.throws(
    () => kernel.recordOutputOnce(run.runId, request),
    /must match the bound execution session/,
  );
  assert.throws(
    () => kernel.recordOutputOnce(run.runId, {
      ...request,
      agentSessionId: "wrong-session",
    }),
    /must match the bound execution session/,
  );
  assert.throws(
    () => kernel.recordOutputOnce(run.runId, correctRequest),
    /must match the pinned execution turn/,
  );
  assert.throws(
    () => kernel.recordOutputOnce(run.runId, {
      ...correctRequest,
      agentTurnId: "wrong-turn",
    }),
    /must match the pinned execution turn/,
  );

  kernel.publishContext(
    "PROP-OUTPUT-SESSION-M0",
    manifest("PROP-OUTPUT-SESSION-M0"),
  );
  const m0Run = kernel.startRun("PROP-OUTPUT-SESSION-M0", "codex");
  const m0Bytes = `artifact:${m0Run.runId}`;
  const m0Request = {
    basedOn: m0Run.baseContext,
    artifact: {
      kind: "candidate",
      uri: `inline://${m0Run.runId}/m0`,
      digest: sha256Digest(m0Bytes),
    },
    artifactBytes: m0Bytes,
  } as const;
  const m0Output = kernel.recordOutputOnce(m0Run.runId, m0Request);
  assert.equal(m0Output.agentSessionId, undefined);
  assert.equal(m0Output.agentTurnId, undefined);
  assert.deepEqual(
    kernel.recordOutputOnce(m0Run.runId, m0Request),
    m0Output,
  );

  kernel.close();
});

test("rejects new bound outputs before candidate readiness and after terminalization", () => {
  const kernel = new ContextKernel();

  const outputRequest = (
    run: RunEnvelope,
    pinned: boolean,
  ): RecordOutputInput => {
    const artifactBytes = `lifecycle:${run.runId}`;
    return {
      basedOn: run.baseContext,
      artifact: {
        kind: "candidate",
        uri: `inline://${run.runId}/lifecycle`,
        digest: sha256Digest(artifactBytes),
      },
      artifactBytes,
      agentSessionId: externalSessionId(run),
      ...(pinned ? { agentTurnId: externalTurnId(run) } : {}),
    };
  };

  for (const state of ["CREATED", "RUNNING"] as const) {
    const proposalId = `PROP-OUTPUT-UNPINNED-${state}`;
    kernel.publishContext(proposalId, manifest(proposalId));
    const run = kernel.startRun(proposalId, "codex");
    bindKandev(kernel, run);
    if (state === "RUNNING") {
      observeKandev(
        kernel,
        run,
        `output-unpinned-${state}`,
        state,
        "2026-07-28T15:06:00Z",
      );
    }
    assert.throws(
      () => kernel.recordOutputOnce(
        run.runId,
        outputRequest(run, false),
      ),
      /only from CANDIDATE_READY/,
    );
  }

  kernel.publishContext(
    "PROP-OUTPUT-PINNED-RUNNING",
    manifest("PROP-OUTPUT-PINNED-RUNNING"),
  );
  const running = kernel.startRun("PROP-OUTPUT-PINNED-RUNNING", "codex");
  bindKandev(kernel, running);
  pinKandev(kernel, running);
  observeKandev(
    kernel,
    running,
    "output-pinned-running",
    "RUNNING",
    "2026-07-28T15:07:00Z",
  );
  assert.throws(
    () => kernel.recordOutputOnce(
      running.runId,
      outputRequest(running, true),
    ),
    /only from CANDIDATE_READY/,
  );

  for (const state of ["FAILED", "CANCELLED"] as const) {
    const proposalId = `PROP-OUTPUT-TERMINAL-${state}`;
    kernel.publishContext(proposalId, manifest(proposalId));
    const run = kernel.startRun(proposalId, "codex");
    bindKandev(kernel, run);
    pinKandev(kernel, run);
    kernel.terminalizeExecution(run.runId, {
      state,
      reason: `terminal before output: ${state}`,
    });
    assert.throws(
      () => kernel.recordOutputOnce(
        run.runId,
        outputRequest(run, true),
      ),
      /only from CANDIDATE_READY/,
    );
  }

  kernel.publishContext(
    "PROP-OUTPUT-TERMINAL-REPLAY",
    manifest("PROP-OUTPUT-TERMINAL-REPLAY"),
  );
  const replayRun = kernel.startRun(
    "PROP-OUTPUT-TERMINAL-REPLAY",
    "codex",
  );
  bindKandev(kernel, replayRun);
  pinKandev(kernel, replayRun);
  observeKandev(
    kernel,
    replayRun,
    "output-terminal-replay-candidate",
    "CANDIDATE_READY",
    "2026-07-28T15:08:00Z",
  );
  const replayRequest = outputRequest(replayRun, true);
  const recorded = kernel.recordOutputOnce(replayRun.runId, replayRequest);
  kernel.terminalizeExecution(replayRun.runId, {
    state: "FAILED",
    reason: "terminal after output",
  });
  assert.deepEqual(
    kernel.recordOutputOnce(replayRun.runId, replayRequest),
    recorded,
  );
  assert.throws(
    () => kernel.recordOutputOnce(replayRun.runId, {
      ...replayRequest,
      summary: "different replay",
    }),
    /already has a different output/,
  );

  kernel.close();
});

test("holds a pre-binding output that does not identify the execution session", () => {
  const kernel = new ContextKernel();
  kernel.publishContext(
    "PROP-OUTPUT-BEFORE-BINDING",
    manifest("PROP-OUTPUT-BEFORE-BINDING"),
  );
  const run = kernel.startRun("PROP-OUTPUT-BEFORE-BINDING", "codex");
  const bytes = `artifact:${run.runId}`;
  const request = {
    basedOn: run.baseContext,
    artifact: {
      kind: "candidate",
      uri: `inline://${run.runId}/before-binding`,
      digest: sha256Digest(bytes),
    },
    artifactBytes: bytes,
  } as const;
  kernel.recordOutputOnce(run.runId, request);
  recordPassingEvidence(kernel, run);
  kernel.approve(run.runId, reviewer("user-before-binding"));

  bindKandev(kernel, run);
  pinKandev(kernel, run);
  observeKandev(
    kernel,
    run,
    "output-before-binding-candidate",
    "CANDIDATE_READY",
    "2026-07-28T15:15:00Z",
  );
  assert.throws(
    () => kernel.recordOutputOnce(run.runId, request),
    /must match the bound execution session/,
  );
  assert.equal(
    reason(kernel.promote(run.runId)),
    "execution_output_binding_mismatch",
  );
  assert.equal(
    kernel.proposalState("PROP-OUTPUT-BEFORE-BINDING").currentResult,
    null,
  );

  kernel.close();
});

test("holds a pre-pin output that does not identify the immutable execution turn", () => {
  const kernel = new ContextKernel();
  kernel.publishContext(
    "PROP-OUTPUT-BEFORE-TURN",
    manifest("PROP-OUTPUT-BEFORE-TURN"),
  );
  const run = kernel.startRun("PROP-OUTPUT-BEFORE-TURN", "codex");
  const bytes = `artifact:${run.runId}`;
  const request = {
    basedOn: run.baseContext,
    artifact: {
      kind: "candidate",
      uri: `inline://${run.runId}/before-turn`,
      digest: sha256Digest(bytes),
    },
    artifactBytes: bytes,
    agentSessionId: externalSessionId(run),
  } as const;
  kernel.recordOutputOnce(run.runId, request);
  recordPassingEvidence(kernel, run);
  kernel.approve(run.runId, reviewer("user-before-turn"));

  bindKandev(kernel, run);
  kernel.pinExecutionTurn(run.runId, {
    adapterId: "kandev",
    externalTaskId: externalTaskId(run),
    externalSessionId: externalSessionId(run),
    externalTurnId: externalTurnId(run),
    externalPromptDigest: externalPromptDigest(run),
    externalRuntimeDigest: externalRuntimeDigest(run),
  });
  observeKandev(
    kernel,
    run,
    "output-before-turn-candidate",
    "CANDIDATE_READY",
    "2026-07-28T15:20:00Z",
  );
  assert.throws(
    () => kernel.recordOutputOnce(run.runId, request),
    /must match the pinned execution turn/,
  );
  assert.equal(
    reason(kernel.promote(run.runId)),
    "execution_output_binding_mismatch",
  );
  assert.equal(
    kernel.proposalState("PROP-OUTPUT-BEFORE-TURN").currentResult,
    null,
  );

  kernel.close();
});

test("enforces output collection deadlines without breaking idempotent replay", () => {
  const kernel = new ContextKernel();
  const past = "2000-01-01T00:00:00Z";
  const future = "2999-01-01T00:00:00Z";

  kernel.publishContext(
    "PROP-OUTPUT-NOT-AFTER",
    manifest("PROP-OUTPUT-NOT-AFTER"),
  );
  const notAfterRun = kernel.startRun("PROP-OUTPUT-NOT-AFTER", "codex");
  const notAfterBytes = `artifact:${notAfterRun.runId}`;
  const notAfterRequest = {
    basedOn: notAfterRun.baseContext,
    artifact: {
      kind: "candidate",
      uri: `inline://${notAfterRun.runId}/artifact`,
      digest: sha256Digest(notAfterBytes),
    },
    artifactBytes: notAfterBytes,
  } as const;
  assert.throws(
    () => kernel.recordOutputOnce(notAfterRun.runId, {
      ...notAfterRequest,
      notAfter: past,
    }),
    (error: unknown) =>
      error instanceof OutputDeadlineExceededError &&
      error.runId === notAfterRun.runId &&
      error.deadline === past,
  );
  assert.throws(
    () => recordPassingEvidence(kernel, notAfterRun),
    /Output must be recorded/,
  );

  kernel.publishContext(
    "PROP-OUTPUT-EXECUTION-DEADLINE",
    manifest("PROP-OUTPUT-EXECUTION-DEADLINE"),
  );
  const expiredExecutionRun = kernel.startRun(
    "PROP-OUTPUT-EXECUTION-DEADLINE",
    "codex",
  );
  kernel.bindExecution(expiredExecutionRun.runId, {
    adapterId: "kandev",
    externalTaskId: externalTaskId(expiredExecutionRun),
    externalSessionId: externalSessionId(expiredExecutionRun),
    context: expiredExecutionRun.baseContext,
    deadlineAt: past,
  });
  pinKandev(kernel, expiredExecutionRun);
  observeKandev(
    kernel,
    expiredExecutionRun,
    "expired-deadline-candidate",
    "CANDIDATE_READY",
    "2026-07-28T15:30:00Z",
  );
  const expiredExecutionBytes = `artifact:${expiredExecutionRun.runId}`;
  assert.throws(
    () => kernel.recordOutputOnce(expiredExecutionRun.runId, {
      basedOn: expiredExecutionRun.baseContext,
      artifact: {
        kind: "candidate",
        uri: `inline://${expiredExecutionRun.runId}/artifact`,
        digest: sha256Digest(expiredExecutionBytes),
      },
      artifactBytes: expiredExecutionBytes,
      agentSessionId: externalSessionId(expiredExecutionRun),
      agentTurnId: externalTurnId(expiredExecutionRun),
      notAfter: future,
    }),
    (error: unknown) =>
      error instanceof OutputDeadlineExceededError &&
      error.runId === expiredExecutionRun.runId &&
      error.deadline === past,
  );
  assert.throws(
    () => recordPassingEvidence(kernel, expiredExecutionRun),
    /Output must be recorded/,
  );

  kernel.publishContext(
    "PROP-OUTPUT-BEFORE-DEADLINE",
    manifest("PROP-OUTPUT-BEFORE-DEADLINE"),
  );
  const beforeDeadlineRun = kernel.startRun(
    "PROP-OUTPUT-BEFORE-DEADLINE",
    "codex",
  );
  kernel.bindExecution(beforeDeadlineRun.runId, {
    adapterId: "kandev",
    externalTaskId: externalTaskId(beforeDeadlineRun),
    externalSessionId: externalSessionId(beforeDeadlineRun),
    context: beforeDeadlineRun.baseContext,
    deadlineAt: future,
  });
  pinKandev(kernel, beforeDeadlineRun);
  observeKandev(
    kernel,
    beforeDeadlineRun,
    "before-deadline-candidate",
    "CANDIDATE_READY",
    "2026-07-28T15:35:00Z",
  );
  const beforeDeadlineBytes = `artifact:${beforeDeadlineRun.runId}`;
  const beforeDeadlineRequest = {
    basedOn: beforeDeadlineRun.baseContext,
    artifact: {
      kind: "candidate",
      uri: `inline://${beforeDeadlineRun.runId}/artifact`,
      digest: sha256Digest(beforeDeadlineBytes),
    },
    artifactBytes: beforeDeadlineBytes,
    agentSessionId: externalSessionId(beforeDeadlineRun),
    agentTurnId: externalTurnId(beforeDeadlineRun),
    notAfter: future,
  } as const;
  const output = kernel.recordOutputOnce(
    beforeDeadlineRun.runId,
    beforeDeadlineRequest,
  );
  assert.deepEqual(
    kernel.recordOutputOnce(beforeDeadlineRun.runId, {
      ...beforeDeadlineRequest,
      notAfter: past,
    }),
    output,
  );
  recordPassingEvidence(kernel, beforeDeadlineRun);

  kernel.close();
});

test("recovers open external executions and inbox receipts after a restart", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gamestudioflow-m1-"));
  const filename = path.join(directory, "kernel.sqlite");
  let kernel: ContextKernel | null = new ContextKernel(filename);

  try {
    const snapshot = kernel.publishContext(
      "PROP-EXECUTION-REOPEN",
      manifest("PROP-EXECUTION-REOPEN"),
    );
    const run = kernel.startRun("PROP-EXECUTION-REOPEN", "codex");
    bindKandev(kernel, run);
    const observed = observeKandev(
      kernel,
      run,
      "event-before-restart",
      "RUNNING",
      "2026-07-28T16:00:00.123456789Z",
      { status: "running", source: "authoritative-session-snapshot" },
    );
    kernel.close();
    kernel = null;

    kernel = new ContextKernel(filename);
    assert.deepEqual(kernel.contextForRun(run.runId), snapshot);
    assert.deepEqual(kernel.execution(run.runId), observed.execution);
    assert.deepEqual(
      kernel.listOpenExecutions("kandev").map((item) => item.runId),
      [run.runId],
    );
    const replay = observeKandev(
      kernel,
      run,
      "event-before-restart",
      "RUNNING",
      "2026-07-28T16:00:00.123456789Z",
      { status: "running", source: "authoritative-session-snapshot" },
    );
    assert.equal(replay.duplicate, true);
    assert.deepEqual(replay.execution, observed.execution);
  } finally {
    kernel?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("migrates legacy execution rows and persists immutable local fields", () => {
  const directory = mkdtempSync(
    path.join(tmpdir(), "gamestudioflow-m1-terminal-"),
  );
  const filename = path.join(directory, "kernel.sqlite");
  const legacy = new DatabaseSync(filename);
  legacy.exec(`
    CREATE TABLE run_executions (
      run_id TEXT PRIMARY KEY,
      adapter_id TEXT NOT NULL,
      external_task_id TEXT NOT NULL,
      external_session_id TEXT NOT NULL,
      external_execution_id TEXT,
      state TEXT NOT NULL,
      context_revision INTEGER NOT NULL,
      context_digest TEXT NOT NULL,
      worktrees_json TEXT NOT NULL,
      deadline_at TEXT,
      source_updated_at TEXT,
      metadata_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (adapter_id, external_session_id)
    );
  `);
  legacy.close();

  let kernel: ContextKernel | null = new ContextKernel(filename);
  try {
    kernel.publishContext(
      "PROP-TERMINAL-MIGRATION",
      manifest("PROP-TERMINAL-MIGRATION"),
    );
    const run = kernel.startRun("PROP-TERMINAL-MIGRATION", "codex");
    bindKandev(kernel, run);
    kernel.pinExecutionTurn(run.runId, {
      adapterId: "kandev",
      externalTaskId: externalTaskId(run),
      externalSessionId: externalSessionId(run),
      externalTurnId: "turn-after-v6-migration",
      externalPromptDigest: externalPromptDigest(run),
      externalRuntimeDigest: externalRuntimeDigest(run),
    });
    kernel.terminalizeExecution(run.runId, {
      state: "CANCELLED",
      reason: "local shutdown could not be confirmed",
    });
    kernel.close();
    kernel = null;

    kernel = new ContextKernel(filename);
    assert.equal(kernel.execution(run.runId).state, "CANCELLED");
    assert.equal(
      kernel.execution(run.runId).externalTurnId,
      "turn-after-v6-migration",
    );
    assert.equal(
      kernel.execution(run.runId).externalPromptDigest,
      externalPromptDigest(run),
    );
    assert.equal(
      kernel.execution(run.runId).externalRuntimeDigest,
      externalRuntimeDigest(run),
    );
    assert.equal(
      kernel.execution(run.runId).terminalReason,
      "local shutdown could not be confirmed",
    );

    const reopened = new DatabaseSync(filename);
    try {
      const migrations = reopened
        .prepare(
          `
            SELECT version
            FROM schema_migrations
            WHERE version IN (3, 4, 5, 6, 7)
            ORDER BY version
          `,
        )
        .all() as Array<{ version: number }>;
      assert.deepEqual(
        migrations.map((item) => item.version),
        [3, 4, 5, 6, 7],
      );
    } finally {
      reopened.close();
    }
  } finally {
    kernel?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
