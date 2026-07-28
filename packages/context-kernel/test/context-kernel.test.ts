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
  type PromotionDecision,
  type RunEnvelope,
} from "@gamestudioflow/protocol";

import { ContextKernel } from "../src/index.ts";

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

function recordOutput(kernel: ContextKernel, run: RunEnvelope): string {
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

test("publishes an immutable context and starts a pinned run", () => {
  const kernel = new ContextKernel();
  const snapshot = kernel.publishContext("PROP-0001", manifest("PROP-0001"));
  const run = kernel.startRun("PROP-0001", "codex");

  assert.equal(snapshot.ref.revision, 1);
  assert.equal(run.baseContext.revision, snapshot.ref.revision);
  assert.equal(run.baseContext.digest, snapshot.ref.digest);
  assert.deepEqual(run.requiredEvidenceKinds, ["tests"]);
  assert.equal(run.requireApproval, true);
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
