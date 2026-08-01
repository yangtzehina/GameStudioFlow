import type { Sha256Digest } from "@gamestudioflow/protocol";

import type {
  ConversationRetentionObjectDeleterPort,
  ConversationRetentionSweepRegistryPort,
} from "./contracts.js";
import type { ConversationRetentionObjectV1 } from "./types.js";
import {
  assertBoundedText,
  assertCanonicalTimestamp,
  assertDigest,
  assertPositiveInteger,
} from "./validation.js";

export interface ConversationRetentionSweepReceipt {
  readonly cutoff: string;
  readonly inspected: number;
  readonly physicallyDeleted: number;
  readonly alreadyAbsent: number;
  readonly failed: number;
  readonly failures: readonly ConversationRetentionSweepFailure[];
  readonly tombstones: readonly ConversationRetentionObjectV1[];
}

export interface ConversationRetentionSweepFailure {
  readonly objectUri: string;
  readonly digest: Sha256Digest;
  readonly kind: string;
  /** Fixed identifier: arbitrary deleter errors may contain paths or secrets. */
  readonly error: "delete_failed";
}

export interface ConversationCasDeleteStore {
  /** Deletes exactly one digest-addressed object; false means already absent. */
  delete(digest: Sha256Digest, kind?: string): boolean;
}

/**
 * Narrows the general retention deleter to the local CAS URI grammar. It never
 * derives a filesystem path from registry data and never deletes by URI alone.
 */
export class ConversationCasRetentionDeleter
  implements ConversationRetentionObjectDeleterPort {
  readonly #store: ConversationCasDeleteStore;

  constructor(store: ConversationCasDeleteStore) {
    this.#store = store;
  }

  async deleteObject(object: ConversationRetentionObjectV1): Promise<boolean> {
    assertBoundedText(object.objectUri, "retention objectUri", 8_192);
    assertDigest(object.digest, "retention digest");
    const match = /^cas:\/\/sha256\/([0-9a-f]{64})$/.exec(object.objectUri);
    if (
      match === null ||
      `sha256:${match[1]}` !== object.digest
    ) {
      throw new Error(
        "Retention object URI must exactly bind its registered CAS digest",
      );
    }
    if (!object.kind.startsWith("conversation/")) {
      throw new Error("Retention collector refuses a non-conversation CAS kind");
    }
    return this.#store.delete(object.digest, object.kind);
  }
}

/**
 * Deletes only objects returned by the durable retention registry. A missing
 * CAS object is still tombstoned, while a deletion error leaves the registry
 * entry live so the same exact object can be retried.
 */
export class ConversationRetentionCollector {
  readonly #registry: ConversationRetentionSweepRegistryPort;
  readonly #deleter: ConversationRetentionObjectDeleterPort;

  constructor(
    registry: ConversationRetentionSweepRegistryPort,
    deleter: ConversationRetentionObjectDeleterPort,
  ) {
    this.#registry = registry;
    this.#deleter = deleter;
  }

  async collect(
    cutoff: string,
    limit = 100,
  ): Promise<ConversationRetentionSweepReceipt> {
    assertCanonicalTimestamp(cutoff, "retention cutoff");
    assertPositiveInteger(limit, "retention limit");
    if (limit > 1_000) throw new Error("retention limit must not exceed 1000");

    const expired = this.#registry.listExpiredRetentionObjects(cutoff, limit);
    const seen = new Set<string>();
    const tombstones: ConversationRetentionObjectV1[] = [];
    const failures: ConversationRetentionSweepFailure[] = [];
    let physicallyDeleted = 0;
    let alreadyAbsent = 0;
    for (const object of expired) {
      assertBoundedText(object.objectUri, "retention objectUri", 8_192);
      assertDigest(object.digest, "retention digest");
      assertBoundedText(object.kind, "retention kind");
      assertCanonicalTimestamp(object.registeredAt, "retention registeredAt");
      assertCanonicalTimestamp(object.expiresAt, "retention expiresAt");
      if (object.state !== "registered") {
        throw new Error("Retention registry returned a non-live object");
      }
      if (
        object.retentionClass !== "transient_7d" &&
        object.retentionClass !== "audit_90d"
      ) {
        throw new Error("Retention registry returned an unsupported retention class");
      }
      if (Date.parse(object.expiresAt) < Date.parse(object.registeredAt)) {
        throw new Error("Retention registry returned an expiry before registration");
      }
      if (Date.parse(object.expiresAt) > Date.parse(cutoff)) {
        throw new Error("Retention registry returned an object before expiry");
      }
      if (seen.has(object.objectUri)) {
        throw new Error("Retention registry returned the same object twice");
      }
      seen.add(object.objectUri);

      let removed: boolean;
      try {
        removed = await this.#deleter.deleteObject(object);
      } catch {
        const previousFailureCount = object.deletionFailureCount ?? 0;
        const deferred = this.#registry.deferRetentionObjectDeletion(
          object.objectUri,
          object.digest,
        );
        if (
          deferred.objectUri !== object.objectUri ||
          deferred.digest !== object.digest ||
          deferred.kind !== object.kind ||
          deferred.state !== "registered" ||
          deferred.deletionFailureCount !== previousFailureCount + 1 ||
          deferred.lastDeletionAttemptAt === undefined ||
          deferred.nextDeletionAttemptAt === undefined
        ) {
          throw new Error("Retention registry failed to quarantine a deletion failure");
        }
        failures.push({
          objectUri: object.objectUri,
          digest: object.digest,
          kind: object.kind,
          error: "delete_failed",
        });
        continue;
      }
      if (removed) physicallyDeleted += 1;
      else alreadyAbsent += 1;
      const tombstone = this.#registry.markRetentionObjectDeleted(
        object.objectUri,
        object.digest,
      );
      if (
        tombstone.state !== "deleted" ||
        tombstone.objectUri !== object.objectUri ||
        tombstone.digest !== object.digest ||
        tombstone.deletedAt === undefined
      ) {
        throw new Error("Retention registry failed to preserve a deletion tombstone");
      }
      tombstones.push(tombstone);
    }

    return {
      cutoff,
      inspected: expired.length,
      physicallyDeleted,
      alreadyAbsent,
      failed: failures.length,
      failures,
      tombstones,
    };
  }
}
