import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  sha256Digest,
  type Sha256Digest,
} from "@gamestudioflow/protocol";

import {
  CONVERSATION_RETENTION_7D_MS,
  CONVERSATION_RETENTION_90D_MS,
  CONVERSATION_RETENTION_RETRY_BASE_MS,
  SqliteConversationIndex,
} from "../src/application/conversations/sqlite-index.ts";
import {
  ConversationCasRetentionDeleter,
  ConversationRetentionCollector,
} from "../src/application/conversations/retention.ts";
import type { ConversationRetentionObjectV1 } from "../src/application/conversations/types.ts";
import { ContentAddressedArtifactStore } from "../src/application/agent-runs/artifact-store.ts";

function casUri(digest: Sha256Digest): string {
  return `cas://sha256/${digest.slice("sha256:".length)}`;
}

class RecordingCasStore {
  readonly objects = new Set<Sha256Digest>();
  readonly calls: Sha256Digest[] = [];

  delete(digest: Sha256Digest): boolean {
    this.calls.push(digest);
    return this.objects.delete(digest);
  }
}

function retentionObject(
  digest: Sha256Digest,
  objectUri = casUri(digest),
): ConversationRetentionObjectV1 {
  return {
    objectUri,
    digest,
    kind: "conversation/transcript+json",
    retentionClass: "transient_7d",
    registeredAt: "2026-07-31T00:00:00.000Z",
    expiresAt: "2026-08-07T00:00:00.000Z",
    state: "registered",
  };
}

test("retention collector deletes only registered expired CAS objects and leaves tombstones", async () => {
  const startedAt = Date.parse("2026-07-31T00:00:00.000Z");
  let now = startedAt;
  const registry = new SqliteConversationIndex(":memory:", {
    now: () => new Date(now),
  });
  const cas = new RecordingCasStore();
  const collector = new ConversationRetentionCollector(
    registry,
    new ConversationCasRetentionDeleter(cas),
  );
  try {
    const transientDigest = sha256Digest("transient-present");
    const absentDigest = sha256Digest("transient-already-absent");
    const auditDigest = sha256Digest("audit-present");
    const unregisteredDigest = sha256Digest("never-registered");
    for (const [digest, retentionClass] of [
      [transientDigest, "transient_7d"],
      [absentDigest, "transient_7d"],
      [auditDigest, "audit_90d"],
    ] as const) {
      registry.registerRetentionObject({
        objectUri: casUri(digest),
        digest,
        kind: "conversation/transcript+json",
        retentionClass,
      });
    }
    cas.objects.add(transientDigest);
    cas.objects.add(auditDigest);
    cas.objects.add(unregisteredDigest);

    now += CONVERSATION_RETENTION_7D_MS + 1;
    const first = await collector.collect(new Date(now).toISOString());

    assert.equal(first.inspected, 2);
    assert.equal(first.physicallyDeleted, 1);
    assert.equal(first.alreadyAbsent, 1);
    assert.equal(first.failed, 0);
    assert.deepEqual(first.failures, []);
    assert.ok(first.tombstones.every((object) => object.state === "deleted"));
    assert.deepEqual(new Set(cas.calls), new Set([
      transientDigest,
      absentDigest,
    ]));
    assert.equal(cas.objects.has(transientDigest), false);
    assert.equal(cas.objects.has(auditDigest), true);
    assert.equal(cas.objects.has(unregisteredDigest), true);
    assert.deepEqual(
      registry.listExpiredRetentionObjects(new Date(now).toISOString()),
      [],
    );

    now = startedAt + CONVERSATION_RETENTION_90D_MS + 1;
    const second = await collector.collect(new Date(now).toISOString());
    assert.equal(second.inspected, 1);
    assert.equal(second.physicallyDeleted, 1);
    assert.equal(second.failed, 0);
    assert.deepEqual(second.failures, []);
    assert.equal(cas.objects.has(auditDigest), false);
    assert.equal(cas.objects.has(unregisteredDigest), true);
  } finally {
    registry.close();
  }
});

test("retention collector preserves a live registry row when physical deletion fails", async () => {
  let now = Date.parse("2026-07-31T00:00:00.000Z");
  const registry = new SqliteConversationIndex(":memory:", {
    now: () => new Date(now),
  });
  const digest = sha256Digest("retry-me");
  const object = registry.registerRetentionObject({
    objectUri: casUri(digest),
    digest,
    kind: "conversation/transcript+json",
    retentionClass: "transient_7d",
  });
  const collector = new ConversationRetentionCollector(registry, {
    async deleteObject(): Promise<boolean> {
      throw new Error("temporary CAS failure");
    },
  });
  try {
    now += CONVERSATION_RETENTION_7D_MS + 1;
    const cutoff = new Date(now).toISOString();
    const receipt = await collector.collect(cutoff);
    assert.equal(receipt.inspected, 1);
    assert.equal(receipt.failed, 1);
    assert.deepEqual(receipt.failures, [{
      objectUri: object.objectUri,
      digest: object.digest,
      kind: object.kind,
      error: "delete_failed",
    }]);
    assert.deepEqual(receipt.tombstones, []);
    assert.deepEqual(registry.listExpiredRetentionObjects(cutoff), []);
    const retryAt = new Date(
      now + CONVERSATION_RETENTION_RETRY_BASE_MS,
    ).toISOString();
    assert.deepEqual(registry.listExpiredRetentionObjects(retryAt), [{
      ...object,
      deletionFailureCount: 1,
      lastDeletionAttemptAt: cutoff,
      nextDeletionAttemptAt: retryAt,
    }]);
  } finally {
    registry.close();
  }
});

test("durable quarantine prevents 100 legacy poisons from starving a modern object", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gameflow-retention-legacy-"));
  const databaseFile = path.join(directory, "retention.sqlite");
  let now = Date.parse("2026-07-31T00:00:00.000Z");
  let registry = new SqliteConversationIndex(databaseFile, {
    now: () => new Date(now),
  });
  const store = new ContentAddressedArtifactStore(directory);
  const modern = store.put(
    "conversation/transcript+json",
    "modern namespaced bytes 29",
  );
  const poisons: Array<ReturnType<ContentAddressedArtifactStore["put"]>> = [];
  for (let index = 0; poisons.length < 100; index += 1) {
    const poison = store.put("candidate/result", `legacy poison ${index}`);
    if (poison.digest < modern.digest) poisons.push(poison);
  }
  assert.equal(new Set(poisons.map((poison) => poison.digest)).size, 100);
  const poisonObjects = poisons.map((poison) =>
    registry.registerRetentionObject({
      objectUri: casUri(poison.digest),
      digest: poison.digest,
      kind: "conversation/transcript+json",
      retentionClass: "transient_7d",
    })
  );
  const modernObject = registry.registerRetentionObject({
    objectUri: casUri(modern.digest),
    digest: modern.digest,
    kind: modern.kind,
    retentionClass: "transient_7d",
  });
  let collector = new ConversationRetentionCollector(
    registry,
    new ConversationCasRetentionDeleter(store),
  );
  try {
    now += CONVERSATION_RETENTION_7D_MS + 1;
    const firstAttemptAt = new Date(now).toISOString();
    const first = await collector.collect(firstAttemptAt);
    assert.equal(first.inspected, 100);
    assert.equal(first.physicallyDeleted, 0);
    assert.equal(first.alreadyAbsent, 0);
    assert.equal(first.failed, 100);
    assert.ok(first.failures.every((failure) => failure.error === "delete_failed"));
    assert.deepEqual(first.tombstones, []);
    assert.deepEqual(
      registry.listExpiredRetentionObjects(firstAttemptAt, 1_000),
      [modernObject],
    );

    registry.close();
    now += 60 * 60 * 1_000;
    registry = new SqliteConversationIndex(databaseFile, {
      now: () => new Date(now),
    });
    collector = new ConversationRetentionCollector(
      registry,
      new ConversationCasRetentionDeleter(store),
    );
    const secondAttemptAt = new Date(now).toISOString();
    assert.deepEqual(
      registry.listExpiredRetentionObjects(secondAttemptAt, 1_000),
      [modernObject],
    );
    const second = await collector.collect(secondAttemptAt);
    assert.equal(second.inspected, 1);
    assert.equal(second.physicallyDeleted, 1);
    assert.equal(second.alreadyAbsent, 0);
    assert.equal(second.failed, 0);
    assert.deepEqual(second.failures, []);
    assert.deepEqual(second.tombstones.map((object) => object.objectUri), [
      modernObject.objectUri,
    ]);
    assert.deepEqual(
      registry.listExpiredRetentionObjects(secondAttemptAt, 1_000),
      [],
    );
    assert.throws(() => store.read(modern.digest, modern.kind), /ENOENT/);

    now += 60 * 60 * 1_000;
    const retryAt = new Date(now).toISOString();
    const due = registry.listExpiredRetentionObjects(retryAt, 1_000);
    assert.equal(due.length, 100);
    assert.ok(due.every((object) => object.deletionFailureCount === 1));
    assert.ok(due.every((object) => object.nextDeletionAttemptAt === retryAt));
    const third = await collector.collect(retryAt);
    assert.equal(third.inspected, 100);
    assert.equal(third.failed, 100);
    assert.deepEqual(third.tombstones, []);
    assert.deepEqual(registry.listExpiredRetentionObjects(retryAt, 1_000), []);

    now += 4 * 60 * 60 * 1_000;
    const secondRetry = registry.listExpiredRetentionObjects(
      new Date(now).toISOString(),
      1_000,
    );
    assert.equal(secondRetry.length, 100);
    assert.ok(secondRetry.every((object) => object.deletionFailureCount === 2));
    const firstPoison = poisons[0];
    assert.ok(firstPoison);
    assert.equal(
      Buffer.from(store.read(firstPoison.digest, firstPoison.kind)).toString(),
      "legacy poison 0",
    );
    assert.equal(poisonObjects.length, 100);
  } finally {
    registry.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("CAS retention adapter rejects every URI that does not exactly bind the digest", async () => {
  const store = new RecordingCasStore();
  const deleter = new ConversationCasRetentionDeleter(store);
  const digest = sha256Digest("expected");
  const otherDigest = sha256Digest("other");
  store.objects.add(digest);

  await assert.rejects(
    () => deleter.deleteObject(retentionObject(digest, casUri(otherDigest))),
    /exactly bind/,
  );
  await assert.rejects(
    () => deleter.deleteObject(retentionObject(digest, `file://${digest}`)),
    /exactly bind/,
  );
  await assert.rejects(
    () => deleter.deleteObject(retentionObject(digest, `${casUri(digest)}/extra`)),
    /exactly bind/,
  );
  assert.deepEqual(store.calls, []);

  assert.equal(await deleter.deleteObject(retentionObject(digest)), true);
  assert.deepEqual(store.calls, [digest]);
});
