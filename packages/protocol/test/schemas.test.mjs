import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import Ajv2020 from "ajv/dist/2020.js";

import {
  PROTOCOL_VERSION,
  createContextSnapshot,
  sha256Digest,
} from "../dist/index.js";

const packageDirectory = join(dirname(fileURLToPath(import.meta.url)), "..");
const schemaDirectory = join(packageDirectory, "schemas");
const schemaFiles = [
  "context.schema.json",
  "run-envelope.schema.json",
  "output-envelope.schema.json",
  "evidence.schema.json",
  "approval.schema.json",
  "promotion-decision.schema.json",
];

const schemas = schemaFiles.map((file) =>
  JSON.parse(readFileSync(join(schemaDirectory, file), "utf8")),
);

function createValidator() {
  const ajv = new Ajv2020({
    allErrors: true,
    strict: true,
    strictRequired: false,
  });
  for (const schema of schemas) {
    ajv.addSchema(schema);
  }
  return ajv;
}

const digest = sha256Digest("candidate-result");
const artifact = {
  kind: "git-commit",
  uri: "git:refs/heads/run/RUN-0001@abc123",
  digest,
  logicalId: "candidate",
  revision: 7,
};
const manifest = {
  proposalId: "PROP-0001",
  title: "Perfect parry",
  inputs: {
    design: [
      {
        kind: "design",
        uri: "git:docs/perfect-parry.md",
        digest: sha256Digest("# Perfect parry"),
        revision: "v7",
      },
    ],
  },
  promotionPolicy: {
    requiredEvidenceKinds: ["unit-tests"],
    requireApproval: true,
  },
  metadata: {
    tags: ["combat", "player"],
  },
};
const snapshot = createContextSnapshot(manifest, 7);
const basedOn = {
  revision: snapshot.ref.revision,
  digest: snapshot.ref.digest,
};
const run = {
  protocolVersion: PROTOCOL_VERSION,
  runId: "RUN-0001",
  proposalId: manifest.proposalId,
  baseContext: basedOn,
  baseResultGeneration: 3,
  requiredEvidenceKinds: ["unit-tests"],
  requireApproval: true,
  agent: {
    adapterId: "kandev",
    tool: "codex",
    profile: "default",
  },
  taskKind: "implement",
  createdAt: "2026-07-28T20:00:00.000Z",
};
const output = {
  protocolVersion: PROTOCOL_VERSION,
  outputId: "OUT-0001",
  runId: run.runId,
  proposalId: run.proposalId,
  basedOn,
  basedOnResultGeneration: run.baseResultGeneration,
  resultDigest: digest,
  artifacts: [artifact],
  producedAt: "2026-07-28T20:05:00.000Z",
  agentSessionId: "SESSION-0001",
  agentTurnId: "TURN-0001",
};
const evidence = {
  protocolVersion: PROTOCOL_VERSION,
  evidenceId: "EVIDENCE-0001",
  runId: run.runId,
  outputId: output.outputId,
  outputDigest: output.resultDigest,
  basedOn,
  kind: "unit-tests",
  passed: true,
  artifact: {
    kind: "test-report",
    uri: "file:.gameflow/evidence/unit-tests.json",
    digest: sha256Digest('{"passed":true}'),
  },
  producer: {
    kind: "ci",
    id: "github-actions",
  },
  producedAt: "2026-07-28T20:06:00.000Z",
};
const evidenceSetDigest = sha256Digest([evidence]);
const approval = {
  protocolVersion: PROTOCOL_VERSION,
  approvalId: "APPROVAL-0001",
  proposalId: run.proposalId,
  runId: run.runId,
  outputId: output.outputId,
  outputDigest: output.resultDigest,
  basedOn,
  evidenceSetDigest,
  decision: "approved",
  actor: {
    subjectId: "mattermost:user-42",
    provider: "mattermost",
    displayName: "Reviewer",
  },
  decidedAt: "2026-07-28T20:07:00.000Z",
};
const promotion = {
  protocolVersion: PROTOCOL_VERSION,
  decisionId: "PROMOTION-0001",
  idempotencyKey: "promote:RUN-0001:OUT-0001",
  proposalId: run.proposalId,
  runId: run.runId,
  outputId: output.outputId,
  status: "promoted",
  basedOn,
  observedCurrentContext: basedOn,
  expectedResultGeneration: run.baseResultGeneration,
  resultingResultGeneration: 4,
  outputDigest: output.resultDigest,
  evidenceSetDigest,
  approvalDigest: sha256Digest(approval),
  reasons: [],
  decidedAt: "2026-07-28T20:08:00.000Z",
};

test("all six schemas compile and accept their valid wire records", () => {
  const ajv = createValidator();
  const cases = [
    [schemas[0].$id, snapshot],
    [schemas[1].$id, run],
    [schemas[2].$id, output],
    [schemas[3].$id, evidence],
    [schemas[4].$id, approval],
    [schemas[5].$id, promotion],
  ];

  for (const [schemaId, value] of cases) {
    const validate = ajv.getSchema(schemaId);
    assert.ok(validate, `validator exists for ${schemaId}`);
    assert.equal(
      validate(value),
      true,
      `${schemaId}: ${JSON.stringify(validate.errors)}`,
    );
  }
});

test("schemas reject malformed digests, empty or duplicate policies, and extras", () => {
  const ajv = createValidator();
  const validateContext = ajv.getSchema(schemas[0].$id);
  const validateOutput = ajv.getSchema(schemas[2].$id);
  const validateEvidence = ajv.getSchema(schemas[3].$id);

  const badContext = structuredClone(snapshot);
  badContext.ref.digest = "sha256:short";
  badContext.manifest.promotionPolicy.requiredEvidenceKinds = [
    "unit-tests",
    "unit-tests",
  ];
  assert.equal(validateContext(badContext), false);

  const emptyPolicyContext = structuredClone(snapshot);
  emptyPolicyContext.manifest.promotionPolicy.requiredEvidenceKinds = [];
  assert.equal(validateContext(emptyPolicyContext), false);

  assert.equal(validateEvidence({ ...evidence, untrustedExtra: true }), false);
  assert.equal(validateOutput({ ...output, agentTurnId: "" }), false);
});

test("run policy is frozen explicitly, including approval requirement", () => {
  const ajv = createValidator();
  const validate = ajv.getSchema(schemas[1].$id);
  const withoutApprovalPolicy = { ...run };
  delete withoutApprovalPolicy.requireApproval;

  assert.equal(validate(withoutApprovalPolicy), false);
  assert.match(
    JSON.stringify(validate.errors),
    /requireApproval/,
  );

  assert.equal(
    validate({ ...run, requiredEvidenceKinds: [] }),
    false,
  );
});

test("promotion generation is present only for promoted decisions", () => {
  const ajv = createValidator();
  const validate = ajv.getSchema(schemas[5].$id);

  const promotedWithoutGeneration = { ...promotion };
  delete promotedWithoutGeneration.resultingResultGeneration;
  assert.equal(validate(promotedWithoutGeneration), false);

  const holdWithGeneration = {
    ...promotion,
    status: "hold",
    reasons: ["context_stale"],
  };
  assert.equal(validate(holdWithGeneration), false);

  const validHold = { ...holdWithGeneration };
  delete validHold.resultingResultGeneration;
  assert.equal(
    validate(validHold),
    true,
    JSON.stringify(validate.errors),
  );

  const holdWithoutOutput = { ...validHold };
  delete holdWithoutOutput.outputId;
  delete holdWithoutOutput.outputDigest;
  assert.equal(
    validate(holdWithoutOutput),
    true,
    JSON.stringify(validate.errors),
  );

  assert.equal(
    validate({ ...holdWithoutOutput, outputId: "OUT-0001" }),
    false,
  );

  const promotedWithoutOutput = { ...promotion };
  delete promotedWithoutOutput.outputId;
  delete promotedWithoutOutput.outputDigest;
  assert.equal(validate(promotedWithoutOutput), false);
});
