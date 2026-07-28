# `@gamestudioflow/protocol`

Stable, transport-neutral contracts shared by the GameStudioFlow context
kernel and its Mattermost, Kandev, and Git adapters.

The package intentionally contains no database, HTTP, or agent-runtime code.
It defines:

- immutable context snapshots and content references;
- frozen run inputs and evidence requirements;
- outputs and evidence bound to the exact context used by a run, with optional
  agent session and target-turn provenance;
- approval records bound to an output and evidence set;
- promotion decisions carrying the observed context and CAS generation.

## Digest convention

All digests use `sha256:<lowercase hex>`. `sha256Digest()` hashes strings as
UTF-8 bytes, `Uint8Array` values as exact bytes, and structured JSON values
using `canonicalJson()`. `evidenceSetDigest()` canonicalizes the
promotion-relevant Evidence fields and is stable across ingestion order,
generated IDs, and timestamps.

```ts
import {
  assertValidContextManifest,
  createContextSnapshot,
  sha256Digest,
  type ContextManifest,
} from "@gamestudioflow/protocol";

const manifest: ContextManifest = {
  proposalId: "PROP-0001",
  title: "Perfect parry",
  inputs: {
    design: [
      {
        kind: "design",
        uri: "git:docs/perfect-parry.md",
        digest: sha256Digest("# Perfect parry"),
      },
    ],
  },
  promotionPolicy: {
    requiredEvidenceKinds: ["unit-tests", "gameplay-tests"],
    requireApproval: true,
  },
};

assertValidContextManifest(manifest);
const snapshot = createContextSnapshot(manifest, 1);
```

The JSON Schemas in `schemas/` use JSON Schema Draft 2020-12. Adapters should
validate untrusted wire data before treating it as one of these TypeScript
types. Runtime code that does not otherwise need Ajv can use
`assertValidContextManifest()` or `assertValidContextSnapshot()`; the latter
also checks proposal identity and the canonical manifest digest.

Promotion decisions are discriminated by `status`. A promoted decision always
has an output reference and resulting generation. A hold or rejection may omit
the paired `outputId`/`outputDigest` when no candidate output exists yet.
