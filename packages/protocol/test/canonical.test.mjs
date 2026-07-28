import assert from "node:assert/strict";
import test from "node:test";

import {
  assertValidContextManifest,
  assertValidContextSnapshot,
  canonicalJson,
  createContextSnapshot,
  evidenceSetDigest,
  isValidContextManifest,
  isValidContextSnapshot,
  isSha256Digest,
  sha256Digest,
  verifyContextSnapshot,
} from "../dist/index.js";

test("canonicalJson recursively sorts object keys while retaining array order", () => {
  const left = {
    z: 1,
    a: {
      beta: [3, { y: true, x: null }],
      alpha: "value",
    },
  };
  const right = {
    a: {
      alpha: "value",
      beta: [3, { x: null, y: true }],
    },
    z: 1,
  };

  const expected =
    '{"a":{"alpha":"value","beta":[3,{"x":null,"y":true}]},"z":1}';
  assert.equal(canonicalJson(left), expected);
  assert.equal(canonicalJson(right), expected);
  assert.equal(sha256Digest(left), sha256Digest(right));
});

test("sha256Digest hashes strings as UTF-8 and bytes exactly", () => {
  const expected =
    "sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

  assert.equal(sha256Digest("hello"), expected);
  assert.equal(sha256Digest(new TextEncoder().encode("hello")), expected);
  assert.equal(isSha256Digest(expected), true);
  assert.equal(isSha256Digest(expected.toUpperCase()), false);
  assert.equal(isSha256Digest("sha256:not-a-digest"), false);
});

test("evidenceSetDigest is order-independent but semantics-sensitive", () => {
  const outputDigest = sha256Digest("candidate");
  const contextDigest = sha256Digest("context");
  const evidence = (evidenceId, kind, producedAt) => ({
    protocolVersion: "1.0",
    evidenceId,
    runId: `run-${evidenceId}`,
    outputId: `output-${evidenceId}`,
    outputDigest,
    basedOn: { revision: 1, digest: contextDigest },
    kind,
    passed: true,
    artifact: {
      kind: `evidence/${kind}`,
      uri: `ci://checks/${kind}`,
      digest: sha256Digest(`${kind} passed`),
    },
    producer: { kind: "ci", id: "github-actions" },
    producedAt,
  });
  const tests = evidence("tests-a", "tests", "2026-01-01T00:00:00.000Z");
  const lint = evidence("lint-a", "lint", "2026-01-01T00:01:00.000Z");
  const retriedTests = {
    ...tests,
    evidenceId: "tests-retry",
    runId: "run-retry",
    outputId: "output-retry",
    producedAt: "2026-01-02T00:00:00.000Z",
  };

  assert.equal(
    evidenceSetDigest([tests, lint]),
    evidenceSetDigest([lint, retriedTests]),
  );
  assert.notEqual(
    evidenceSetDigest([tests, lint]),
    evidenceSetDigest([{ ...tests, passed: false }, lint]),
  );
});

test("canonicalJson rejects values that JSON would silently change", () => {
  assert.throws(() => canonicalJson({ missing: undefined }), /Unsupported value/);
  assert.throws(() => canonicalJson({ invalid: Number.NaN }), /Non-finite/);
  assert.throws(() => canonicalJson(new Date()), /Non-plain object/);

  const sparse = [];
  sparse.length = 1;
  assert.throws(() => canonicalJson(sparse), /Sparse array/);

  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => canonicalJson(cyclic), /Cycle detected/);
});

test("context snapshots are content addressed and verifiable", () => {
  const manifest = {
    proposalId: "PROP-0001",
    title: "Perfect parry",
    inputs: {
      design: [
        {
          kind: "design",
          uri: "git:docs/perfect-parry.md",
          digest: sha256Digest("# Perfect parry"),
          revision: 7,
        },
      ],
    },
    promotionPolicy: {
      requiredEvidenceKinds: ["unit-tests", "gameplay-tests"],
      requireApproval: true,
    },
    metadata: {
      owner: "combat-team",
    },
  };

  const snapshot = createContextSnapshot(manifest, 7);
  assert.deepEqual(snapshot.ref, {
    proposalId: "PROP-0001",
    revision: 7,
    digest: sha256Digest(manifest),
  });
  assert.equal(verifyContextSnapshot(snapshot), true);

  const changed = {
    ...snapshot,
    manifest: {
      ...snapshot.manifest,
      title: "Changed after snapshot",
    },
  };
  assert.equal(verifyContextSnapshot(changed), false);
  assert.throws(() => createContextSnapshot(manifest, 0), /positive safe integer/);
});

test("runtime manifest validation mirrors strict context schema requirements", () => {
  const valid = {
    proposalId: "PROP-0001",
    title: "Perfect parry",
    inputs: {
      design: [{
        kind: "design",
        uri: "git:docs/perfect-parry.md",
        digest: sha256Digest("design"),
      }],
    },
    promotionPolicy: {
      requiredEvidenceKinds: ["unit-tests", "gameplay-tests"],
      requireApproval: false,
    },
    metadata: { priority: 1, tags: ["combat"] },
  };

  assert.doesNotThrow(() => assertValidContextManifest(valid));
  assert.equal(isValidContextManifest(valid), true);

  const cases = [
    {
      ...valid,
      promotionPolicy: {
        requiredEvidenceKinds: ["unit-tests"],
      },
    },
    {
      ...valid,
      promotionPolicy: {
        requiredEvidenceKinds: [],
        requireApproval: false,
      },
    },
    {
      ...valid,
      promotionPolicy: {
        requiredEvidenceKinds: ["unit-tests", "unit-tests"],
        requireApproval: false,
      },
    },
    {
      ...valid,
      inputs: {
        design: [{
          kind: "design",
          uri: "git:design.md",
          digest: "sha256:short",
        }],
      },
    },
    { ...valid, unexpected: true },
  ];

  for (const invalid of cases) {
    assert.equal(isValidContextManifest(invalid), false);
    assert.throws(() => assertValidContextManifest(invalid), TypeError);
  }

  const cyclicMetadata = {};
  cyclicMetadata.self = cyclicMetadata;
  assert.throws(
    () => assertValidContextManifest({ ...valid, metadata: cyclicMetadata }),
    /cycles are not valid JSON/,
  );
});

test("snapshot validation rejects invalid revisions and cross-proposal refs", () => {
  const manifest = {
    proposalId: "PROP-0001",
    title: "Perfect parry",
    inputs: {},
    promotionPolicy: {
      requiredEvidenceKinds: ["unit-tests"],
      requireApproval: true,
    },
  };
  const valid = createContextSnapshot(manifest, 1);

  assert.doesNotThrow(() => assertValidContextSnapshot(valid));
  assert.equal(isValidContextSnapshot(valid), true);

  for (const revision of [
    0,
    -1,
    1.5,
    Number.MAX_SAFE_INTEGER + 1,
    Number.NaN,
  ]) {
    const invalid = {
      ...valid,
      ref: { ...valid.ref, revision },
    };
    assert.equal(verifyContextSnapshot(invalid), false);
  }

  assert.equal(
    verifyContextSnapshot({
      ...valid,
      ref: { ...valid.ref, proposalId: "PROP-OTHER" },
    }),
    false,
  );
  assert.equal(
    verifyContextSnapshot({
      ...valid,
      ref: { ...valid.ref, extra: true },
    }),
    false,
  );
});
