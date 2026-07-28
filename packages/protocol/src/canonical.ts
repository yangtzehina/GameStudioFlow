import { createHash } from "node:crypto";

import type {
  ContentRef,
  ContextManifest,
  ContextSnapshot,
  EvidenceRecord,
  JsonValue,
  Sha256Digest,
} from "./types.js";

type PlainRecord = Record<string, unknown>;

function failValidation(path: string, message: string): never {
  throw new TypeError(`Invalid context at ${path}: ${message}`);
}

function assertPlainRecord(value: unknown, path: string): PlainRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return failValidation(path, "expected an object");
  }

  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype !== Object.prototype && prototype !== null) {
    return failValidation(path, "expected a plain object");
  }

  if (Object.getOwnPropertySymbols(value).length > 0) {
    return failValidation(path, "symbol properties are not allowed");
  }

  return value as PlainRecord;
}

function assertAllowedKeys(
  record: PlainRecord,
  allowedKeys: ReadonlySet<string>,
  path: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) {
      failValidation(`${path}.${key}`, "additional property is not allowed");
    }
  }
}

function hasOwn(record: PlainRecord, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function assertNonEmptyString(value: unknown, path: string): asserts value is string {
  if (typeof value !== "string" || value.length === 0) {
    failValidation(path, "expected a non-empty string");
  }
}

function assertDigest(value: unknown, path: string): asserts value is Sha256Digest {
  if (typeof value !== "string" || !isSha256Digest(value)) {
    failValidation(path, "expected a lowercase sha256:<64 hex characters> digest");
  }
}

function assertJsonValue(
  value: unknown,
  path: string,
  ancestors = new WeakSet<object>(),
): asserts value is JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return;
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      failValidation(path, "non-finite numbers are not valid JSON");
    }
    return;
  }

  if (value === undefined || typeof value !== "object") {
    failValidation(path, "expected a JSON value");
  }

  if (ancestors.has(value)) {
    failValidation(path, "cycles are not valid JSON");
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) {
        if (!(index in value)) {
          failValidation(`${path}[${index}]`, "sparse arrays are not valid JSON");
        }
        assertJsonValue(value[index], `${path}[${index}]`, ancestors);
      }
      return;
    }

    const record = assertPlainRecord(value, path);
    for (const [key, child] of Object.entries(record)) {
      assertJsonValue(child, `${path}.${key}`, ancestors);
    }
  } finally {
    ancestors.delete(value);
  }
}

function assertContentRef(value: unknown, path: string): asserts value is ContentRef {
  const record = assertPlainRecord(value, path);
  assertAllowedKeys(
    record,
    new Set(["kind", "uri", "digest", "logicalId", "revision"]),
    path,
  );
  assertNonEmptyString(record["kind"], `${path}.kind`);
  assertNonEmptyString(record["uri"], `${path}.uri`);
  assertDigest(record["digest"], `${path}.digest`);

  if (hasOwn(record, "logicalId")) {
    assertNonEmptyString(record["logicalId"], `${path}.logicalId`);
  }

  if (hasOwn(record, "revision")) {
    const revision = record["revision"];
    if (
      !(
        (typeof revision === "string" && revision.length > 0) ||
        (typeof revision === "number" && Number.isFinite(revision))
      )
    ) {
      failValidation(
        `${path}.revision`,
        "expected a non-empty string or finite number",
      );
    }
  }
}

const MANIFEST_KEYS = new Set([
  "proposalId",
  "title",
  "inputs",
  "promotionPolicy",
  "metadata",
]);
const POLICY_KEYS = new Set(["requiredEvidenceKinds", "requireApproval"]);
const SNAPSHOT_KEYS = new Set(["ref", "manifest"]);
const CONTEXT_REF_KEYS = new Set(["proposalId", "revision", "digest"]);

/**
 * Runtime validation for an untrusted context manifest.
 *
 * This mirrors context.schema.json without bringing Ajv into production. It is
 * intentionally strict about additional properties and rejects JavaScript
 * values that cannot be represented faithfully as JSON.
 */
export function assertValidContextManifest(
  value: unknown,
): asserts value is ContextManifest {
  const manifest = assertPlainRecord(value, "$.manifest");
  assertAllowedKeys(manifest, MANIFEST_KEYS, "$.manifest");
  assertNonEmptyString(manifest["proposalId"], "$.manifest.proposalId");
  assertNonEmptyString(manifest["title"], "$.manifest.title");

  const inputs = assertPlainRecord(manifest["inputs"], "$.manifest.inputs");
  for (const [inputKind, refs] of Object.entries(inputs)) {
    assertNonEmptyString(inputKind, "$.manifest.inputs.<key>");
    if (!Array.isArray(refs)) {
      failValidation(`$.manifest.inputs.${inputKind}`, "expected an array");
    }
    for (let index = 0; index < refs.length; index += 1) {
      if (!(index in refs)) {
        failValidation(
          `$.manifest.inputs.${inputKind}[${index}]`,
          "sparse arrays are not valid JSON",
        );
      }
      assertContentRef(refs[index], `$.manifest.inputs.${inputKind}[${index}]`);
    }
  }

  const policy = assertPlainRecord(
    manifest["promotionPolicy"],
    "$.manifest.promotionPolicy",
  );
  assertAllowedKeys(policy, POLICY_KEYS, "$.manifest.promotionPolicy");
  if (!Array.isArray(policy["requiredEvidenceKinds"])) {
    failValidation(
      "$.manifest.promotionPolicy.requiredEvidenceKinds",
      "expected a non-empty array",
    );
  }
  if (policy["requiredEvidenceKinds"].length === 0) {
    failValidation(
      "$.manifest.promotionPolicy.requiredEvidenceKinds",
      "expected a non-empty array",
    );
  }

  const evidenceKinds = new Set<string>();
  for (let index = 0; index < policy["requiredEvidenceKinds"].length; index += 1) {
    const evidenceKind = policy["requiredEvidenceKinds"][index];
    assertNonEmptyString(
      evidenceKind,
      `$.manifest.promotionPolicy.requiredEvidenceKinds[${index}]`,
    );
    if (evidenceKinds.has(evidenceKind)) {
      failValidation(
        `$.manifest.promotionPolicy.requiredEvidenceKinds[${index}]`,
        "duplicate evidence kind",
      );
    }
    evidenceKinds.add(evidenceKind);
  }

  if (typeof policy["requireApproval"] !== "boolean") {
    failValidation(
      "$.manifest.promotionPolicy.requireApproval",
      "expected a boolean",
    );
  }

  if (hasOwn(manifest, "metadata")) {
    const metadata = assertPlainRecord(manifest["metadata"], "$.manifest.metadata");
    for (const [key, metadataValue] of Object.entries(metadata)) {
      assertJsonValue(metadataValue, `$.manifest.metadata.${key}`);
    }
  }
}

export function isValidContextManifest(
  value: unknown,
): value is ContextManifest {
  try {
    assertValidContextManifest(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates both the context wire shape and its content-addressed invariants.
 */
export function assertValidContextSnapshot(
  value: unknown,
): asserts value is ContextSnapshot {
  const snapshot = assertPlainRecord(value, "$");
  assertAllowedKeys(snapshot, SNAPSHOT_KEYS, "$");

  const ref = assertPlainRecord(snapshot["ref"], "$.ref");
  assertAllowedKeys(ref, CONTEXT_REF_KEYS, "$.ref");
  assertNonEmptyString(ref["proposalId"], "$.ref.proposalId");
  if (!Number.isSafeInteger(ref["revision"]) || (ref["revision"] as number) < 1) {
    failValidation(
      "$.ref.revision",
      "expected a positive safe integer",
    );
  }
  assertDigest(ref["digest"], "$.ref.digest");
  assertValidContextManifest(snapshot["manifest"]);

  if (ref["proposalId"] !== snapshot["manifest"].proposalId) {
    failValidation(
      "$.ref.proposalId",
      "must match $.manifest.proposalId",
    );
  }

  if (ref["digest"] !== sha256Digest(snapshot["manifest"])) {
    failValidation(
      "$.ref.digest",
      "does not match the canonical manifest digest",
    );
  }
}

export function isValidContextSnapshot(
  value: unknown,
): value is ContextSnapshot {
  try {
    assertValidContextSnapshot(value);
    return true;
  } catch {
    return false;
  }
}

function describePath(path: readonly (string | number)[]): string {
  if (path.length === 0) {
    return "$";
  }

  return path.reduce<string>(
    (result, part) =>
      typeof part === "number"
        ? `${result}[${part}]`
        : `${result}.${part}`,
    "$",
  );
}

function serializeCanonical(
  value: unknown,
  ancestors: WeakSet<object>,
  path: readonly (string | number)[],
): string {
  if (value === null) {
    return "null";
  }

  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);

    case "number":
      if (!Number.isFinite(value)) {
        throw new TypeError(
          `Non-finite number at ${describePath(path)} is not valid JSON`,
        );
      }
      return JSON.stringify(value);

    case "object": {
      if (ancestors.has(value)) {
        throw new TypeError(`Cycle detected at ${describePath(path)}`);
      }

      ancestors.add(value);
      try {
        if (Array.isArray(value)) {
          const items: string[] = [];
          for (let index = 0; index < value.length; index += 1) {
            if (!(index in value)) {
              throw new TypeError(
                `Sparse array item at ${describePath([...path, index])} is not valid canonical JSON`,
              );
            }
            items.push(
              serializeCanonical(value[index], ancestors, [...path, index]),
            );
          }
          return `[${items.join(",")}]`;
        }

        const prototype = Object.getPrototypeOf(value) as object | null;
        if (prototype !== Object.prototype && prototype !== null) {
          throw new TypeError(
            `Non-plain object at ${describePath(path)} is not valid canonical JSON`,
          );
        }

        const symbolKeys = Object.getOwnPropertySymbols(value);
        if (symbolKeys.length > 0) {
          throw new TypeError(
            `Symbol key at ${describePath(path)} is not valid canonical JSON`,
          );
        }

        const record = value as Record<string, unknown>;
        const properties = Object.keys(record)
          .sort()
          .map((key) => {
            const propertyValue = record[key];
            if (
              propertyValue === undefined ||
              typeof propertyValue === "function" ||
              typeof propertyValue === "symbol" ||
              typeof propertyValue === "bigint"
            ) {
              throw new TypeError(
                `Unsupported value at ${describePath([...path, key])}`,
              );
            }
            return `${JSON.stringify(key)}:${serializeCanonical(
              propertyValue,
              ancestors,
              [...path, key],
            )}`;
          });

        return `{${properties.join(",")}}`;
      } finally {
        ancestors.delete(value);
      }
    }

    case "undefined":
    case "function":
    case "symbol":
    case "bigint":
      throw new TypeError(
        `Unsupported value at ${describePath(path)} is not valid canonical JSON`,
      );
  }

  throw new TypeError(
    `Unsupported value at ${describePath(path)} is not valid canonical JSON`,
  );
}

/**
 * Deterministically serializes JSON data.
 *
 * Object keys are sorted lexicographically, array order is retained, and values
 * JSON cannot represent are rejected instead of being silently discarded.
 */
export function canonicalJson(value: unknown): string {
  return serializeCanonical(value, new WeakSet<object>(), []);
}

/**
 * Returns a lowercase, prefixed SHA-256 digest.
 *
 * Strings are hashed as UTF-8 bytes, Uint8Arrays as their exact bytes, and all
 * other inputs as canonical JSON. This distinction avoids surprising quotes
 * when hashing file text while retaining deterministic structured-data hashes.
 */
export function sha256Digest(
  value: unknown | string | Uint8Array,
): Sha256Digest {
  const bytes =
    typeof value === "string" || value instanceof Uint8Array
      ? value
      : canonicalJson(value);

  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/**
 * Computes the canonical digest used to bind an approval to an evidence set.
 *
 * Transport identity and timestamps are deliberately excluded. The digest
 * covers the evidence semantics, producer, artifact, output, and context, then
 * sorts each normalized record by its canonical JSON representation. This
 * makes the result independent of ingestion order and generated evidence IDs
 * while preserving every field that can affect a promotion decision.
 */
export function evidenceSetDigest(
  records: readonly EvidenceRecord[],
): Sha256Digest {
  const normalized = records.map((record) => ({
    artifact: record.artifact,
    basedOn: record.basedOn,
    kind: record.kind,
    metadata: record.metadata ?? {},
    outputDigest: record.outputDigest,
    passed: record.passed,
    producer: record.producer,
  }));

  normalized.sort((left, right) => {
    const leftCanonical = canonicalJson(left);
    const rightCanonical = canonicalJson(right);
    return leftCanonical < rightCanonical
      ? -1
      : leftCanonical > rightCanonical
        ? 1
        : 0;
  });

  return sha256Digest(normalized);
}

export function isSha256Digest(value: string): value is Sha256Digest {
  return /^sha256:[a-f0-9]{64}$/.test(value);
}

export function createContextSnapshot(
  manifest: ContextManifest,
  revision: number,
): ContextSnapshot {
  assertValidContextManifest(manifest);

  if (!Number.isSafeInteger(revision) || revision < 1) {
    throw new RangeError("Context revision must be a positive safe integer");
  }

  return {
    ref: {
      proposalId: manifest.proposalId,
      revision,
      digest: sha256Digest(manifest),
    },
    manifest,
  };
}

export function verifyContextSnapshot(
  snapshot: unknown,
): snapshot is ContextSnapshot {
  return isValidContextSnapshot(snapshot);
}
