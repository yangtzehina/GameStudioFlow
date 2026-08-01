import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { sha256Digest } from "@gamestudioflow/protocol";

import {
  CONVERSATION_EVENT_SCHEMA_V1,
  CONVERSATION_RETENTION_7D_MS,
  CONVERSATION_RETENTION_90D_MS,
  CONVERSATION_RETENTION_RETRY_BASE_MS,
  ConversationCursorConflictError,
  ConversationEventConflictError,
  ConversationLegacyConsumerOffersUnresolvedError,
  ConversationRetentionConflictError,
  SqliteConversationIndex,
  type ConversationEventMetadataV1,
} from "../src/application/conversations/index.ts";

function databaseFile(): { readonly directory: string; readonly file: string } {
  const directory = mkdtempSync(path.join(tmpdir(), "gsf-conversation-index-"));
  return { directory, file: path.join(directory, "bridge.sqlite") };
}

function event(
  index: number,
  overrides: Partial<ConversationEventMetadataV1> = {},
): ConversationEventMetadataV1 {
  const timestamp = new Date(Date.UTC(2026, 6, 31, 0, 0, index)).toISOString();
  return {
    schemaVersion: CONVERSATION_EVENT_SCHEMA_V1,
    eventId: `event-${index}`,
    kind: "message_created",
    provider: "mattermost",
    channelId: "channel-1",
    threadId: "thread-1",
    messageId: `message-${index}`,
    authorSubjectId: `user-${index}`,
    sourceCursor: `cursor-${index}`,
    sourceCreatedAt: timestamp,
    sourceUpdatedAt: timestamp,
    observedAt: timestamp,
    contentDigest: sha256Digest(`message body ${index}`),
    attachmentCount: 0,
    ...overrides,
  };
}

test("metadata index appends exact events, rejects drift, and stores no message body", () => {
  const database = databaseFile();
  const store = new SqliteConversationIndex(database.file, {
    now: () => new Date("2026-07-31T01:00:00.000Z"),
  });
  try {
    const first = store.appendEvent(event(1));
    assert.equal(first.duplicate, false);
    assert.equal(first.event.sequence, 1);
    assert.equal(store.appendEvent(event(1)).duplicate, true);
    assert.throws(
      () => store.appendEvent(event(1, { attachmentCount: 1 })),
      ConversationEventConflictError,
    );

    const second = store.appendEvent(event(2));
    assert.ok(second.event.sequence > first.event.sequence);
    assert.deepEqual(
      store.listEventsAfter("mattermost", "channel-1", 0).map((item) => item.eventId),
      ["event-1", "event-2"],
    );
    assert.equal(
      store.latestSequence("mattermost", "channel-1"),
      second.event.sequence,
    );

    const state = store.advanceAgentChannelState({
      agentId: "agent-1",
      provider: "mattermost",
      channelId: "channel-1",
      sourceCursor: "cursor-2",
      indexedThroughSequence: second.event.sequence,
    });
    assert.equal(state.indexedThroughSequence, second.event.sequence);
    assert.equal(
      store.agentChannelState("agent-1", "mattermost", "channel-1")?.sourceCursor,
      "cursor-2",
    );
    assert.throws(
      () => store.advanceAgentChannelState({
        agentId: "agent-1",
        provider: "mattermost",
        channelId: "channel-1",
        sourceCursor: "cursor-1",
        indexedThroughSequence: first.event.sequence,
      }),
      /cannot move backwards/,
    );

    const raw = new DatabaseSync(database.file, { readOnly: true });
    try {
      const columns = raw.prepare(
        "PRAGMA table_info(conversation_event_index)",
      ).all() as Array<Record<string, unknown>>;
      const names = columns.map((column) => String(column.name));
      assert.equal(names.includes("content"), false);
      assert.equal(names.includes("message_body"), false);
      assert.equal(names.includes("raw_payload"), false);
      assert.ok(names.includes("content_digest"));
      const row = raw.prepare(`
        SELECT * FROM conversation_event_index WHERE event_id = 'event-1'
      `).get() as Record<string, unknown>;
      assert.equal(Object.values(row).includes("message body 1"), false);
    } finally {
      raw.close();
    }
  } finally {
    store.close();
    rmSync(database.directory, { force: true, recursive: true });
  }
});

test("legacy observed-at event digests migrate transactionally to provider identity v2", () => {
  const database = databaseFile();
  const legacy = new DatabaseSync(database.file);
  const value = event(1);
  const legacyDigest = sha256Digest(value);
  try {
    legacy.exec(`
      CREATE TABLE conversation_event_index (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        schema_version TEXT NOT NULL,
        provider TEXT NOT NULL,
        event_id TEXT NOT NULL,
        event_kind TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        thread_id TEXT,
        message_id TEXT NOT NULL,
        author_subject_id TEXT NOT NULL,
        source_cursor TEXT NOT NULL,
        source_created_at TEXT NOT NULL,
        source_updated_at TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        content_digest TEXT,
        attachment_count INTEGER NOT NULL,
        event_digest TEXT NOT NULL,
        indexed_at TEXT NOT NULL,
        UNIQUE (provider, event_id)
      )
    `);
    legacy.prepare(`
      INSERT INTO conversation_event_index (
        schema_version, provider, event_id, event_kind, channel_id, thread_id,
        message_id, author_subject_id, source_cursor, source_created_at,
        source_updated_at, observed_at, content_digest, attachment_count,
        event_digest, indexed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      value.schemaVersion,
      value.provider,
      value.eventId,
      value.kind,
      value.channelId,
      value.threadId ?? null,
      value.messageId,
      value.authorSubjectId,
      value.sourceCursor,
      value.sourceCreatedAt,
      value.sourceUpdatedAt,
      value.observedAt,
      value.contentDigest ?? null,
      value.attachmentCount,
      legacyDigest,
      value.observedAt,
    );
  } finally {
    legacy.close();
  }

  const migrated = new SqliteConversationIndex(database.file);
  try {
    const [stored] = migrated.listEventsAfter("mattermost", "channel-1", 0);
    assert.ok(stored);
    assert.notEqual(stored.eventDigest, legacyDigest);
    const raw = new DatabaseSync(database.file, { readOnly: true });
    try {
      const row = raw.prepare(`
        SELECT digest_version FROM conversation_event_index WHERE sequence = 1
      `).get() as Record<string, unknown>;
      assert.equal(row.digest_version, 2);
    } finally {
      raw.close();
    }
  } finally {
    migrated.close();
    rmSync(database.directory, { force: true, recursive: true });
  }
});

test("tampered legacy event digest aborts migration and remains fail-closed on reopen", () => {
  const database = databaseFile();
  const first = event(1);
  const second = event(2);
  const seeded = new SqliteConversationIndex(database.file);
  try {
    seeded.appendEvent(first);
    seeded.appendEvent(second);
  } finally {
    seeded.close();
  }

  const legacy = new DatabaseSync(database.file);
  const firstLegacyDigest = sha256Digest(first);
  const secondLegacyDigest = sha256Digest(second);
  try {
    legacy.prepare(`
      UPDATE conversation_event_index
      SET event_digest = ?, digest_version = 1
      WHERE event_id = ?
    `).run(firstLegacyDigest, first.eventId);
    legacy.prepare(`
      UPDATE conversation_event_index
      SET event_digest = ?, digest_version = 1, message_id = ?
      WHERE event_id = ?
    `).run(secondLegacyDigest, "tampered-message", second.eventId);
  } finally {
    legacy.close();
  }

  try {
    assert.throws(
      () => new SqliteConversationIndex(database.file),
      /Stored legacy conversation event digest is invalid/,
    );

    const raw = new DatabaseSync(database.file, { readOnly: true });
    try {
      const rows = raw.prepare(`
        SELECT event_id, event_digest, digest_version
        FROM conversation_event_index
        ORDER BY sequence
      `).all() as Array<Record<string, unknown>>;
      assert.deepEqual(rows.map((row) => ({ ...row })), [
        {
          event_id: first.eventId,
          event_digest: firstLegacyDigest,
          digest_version: 1,
        },
        {
          event_id: second.eventId,
          event_digest: secondLegacyDigest,
          digest_version: 1,
        },
      ]);
    } finally {
      raw.close();
    }

    assert.throws(
      () => new SqliteConversationIndex(database.file),
      /Stored legacy conversation event digest is invalid/,
    );
  } finally {
    rmSync(database.directory, { force: true, recursive: true });
  }
});

test("consumer offered watermark may advance while commit remains explicit", () => {
  const database = databaseFile();
  const store = new SqliteConversationIndex(database.file);
  try {
    for (let index = 1; index <= 7; index += 1) store.appendEvent(event(index));

    const offeredFive = store.offerConsumerCursor(
      "summary-1",
      "mattermost",
      "channel-1",
      5,
    );
    assert.equal(offeredFive.offeredSequence, 5);
    assert.equal(offeredFive.committedSequence, 0);
    assert.deepEqual(
      store.pendingConsumerOfferSequences(
        "summary-1",
        "mattermost",
        "channel-1",
      ),
      [5],
    );

    const offeredSeven = store.offerConsumerCursor(
      "summary-1",
      "mattermost",
      "channel-1",
      7,
    );
    assert.equal(offeredSeven.offeredSequence, 7);
    assert.equal(offeredSeven.committedSequence, 0);
    assert.deepEqual(
      store.pendingConsumerOfferSequences(
        "summary-1",
        "mattermost",
        "channel-1",
      ),
      [5, 7],
    );
    assert.equal(
      store.consumerOfferState("summary-1", "mattermost", "channel-1", 5),
      "offered",
    );
    assert.equal(
      store.consumerOfferState("summary-1", "mattermost", "channel-1", 6),
      undefined,
    );
    assert.equal(
      store.consumerOfferState("summary-1", "mattermost", "channel-1", 7),
      "offered",
    );
    assert.throws(
      () => store.offerConsumerCursor(
        "summary-1",
        "mattermost",
        "channel-1",
        6,
      ),
      ConversationCursorConflictError,
    );
    assert.throws(
      () => store.commitConsumerOffer(
        "summary-1",
        "mattermost",
        "channel-1",
        6,
      ),
      /not a durable offer/,
    );
    const committedFive = store.commitConsumerOffer(
      "summary-1",
      "mattermost",
      "channel-1",
      5,
    );
    assert.equal(committedFive.offeredSequence, 7);
    assert.equal(committedFive.committedSequence, 5);
    assert.deepEqual(
      store.pendingConsumerOfferSequences(
        "summary-1",
        "mattermost",
        "channel-1",
      ),
      [7],
    );
    assert.equal(
      store.consumerOfferState("summary-1", "mattermost", "channel-1", 5),
      "committed",
    );

    const committed = store.commitConsumerOffer(
      "summary-1",
      "mattermost",
      "channel-1",
      7,
    );
    assert.equal(committed.offeredSequence, 7);
    assert.equal(committed.committedSequence, 7);
    assert.deepEqual(
      store.pendingConsumerOfferSequences(
        "summary-1",
        "mattermost",
        "channel-1",
      ),
      [],
    );
    assert.deepEqual(
      store.commitConsumerOffer("summary-1", "mattermost", "channel-1", 7),
      committed,
    );
    assert.deepEqual(
      store.offerConsumerCursor("summary-1", "mattermost", "channel-1", 5),
      committed,
      "a replay below a newer committed watermark must be idempotent",
    );
  } finally {
    store.close();
    rmSync(database.directory, { force: true, recursive: true });
  }
});

test("legacy pending watermark fails closed instead of inventing one offer", () => {
  const database = databaseFile();
  const original = new SqliteConversationIndex(database.file);
  original.appendEvent(event(1));
  original.offerConsumerCursor(
    "coding-thread-1",
    "mattermost",
    "channel-1",
    1,
  );
  original.close();

  const legacy = new DatabaseSync(database.file);
  legacy.exec("DROP TABLE conversation_consumer_offers");
  legacy.close();

  try {
    assert.throws(
      () => new SqliteConversationIndex(database.file),
      ConversationLegacyConsumerOffersUnresolvedError,
    );
    const verified = new DatabaseSync(database.file, { readOnly: true });
    try {
      const offersTable = verified.prepare(`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name = 'conversation_consumer_offers'
      `).get();
      assert.equal(
        offersTable,
        undefined,
        "a failed legacy migration must not manufacture a partial offer table",
      );
    } finally {
      verified.close();
    }
  } finally {
    rmSync(database.directory, { force: true, recursive: true });
  }
});

test("legacy settled watermark can add the durable offer table safely", () => {
  const database = databaseFile();
  const original = new SqliteConversationIndex(database.file);
  const appended = original.appendEvent(event(1));
  original.offerConsumerCursor(
    "coding-thread-1",
    "mattermost",
    "channel-1",
    appended.event.sequence,
  );
  original.commitConsumerOffer(
    "coding-thread-1",
    "mattermost",
    "channel-1",
    appended.event.sequence,
  );
  original.close();

  const legacy = new DatabaseSync(database.file);
  legacy.exec("DROP TABLE conversation_consumer_offers");
  legacy.close();

  const migrated = new SqliteConversationIndex(database.file);
  try {
    const cursor = migrated.consumerCursor(
      "coding-thread-1",
      "mattermost",
      "channel-1",
    );
    assert.equal(cursor.offeredSequence, appended.event.sequence);
    assert.equal(cursor.committedSequence, appended.event.sequence);
    assert.equal(
      migrated.consumerOfferState(
        "coding-thread-1",
        "mattermost",
        "channel-1",
        appended.event.sequence,
      ),
      undefined,
    );
  } finally {
    migrated.close();
    rmSync(database.directory, { force: true, recursive: true });
  }
});

test("participation leases are isolated by thread and use a configurable TTL", () => {
  const database = databaseFile();
  let now = Date.parse("2026-07-31T00:00:00.000Z");
  let leaseNumber = 0;
  const store = new SqliteConversationIndex(database.file, {
    now: () => new Date(now),
    leaseId: () => `lease-${++leaseNumber}`,
    participationLeaseMs: 1_000,
  });
  try {
    const first = store.acquireParticipationLease({
      agentId: "agent-1",
      provider: "mattermost",
      channelId: "channel-1",
      threadId: "thread-1",
      holderId: "worker-a",
    });
    assert.ok(first);
    assert.equal(Date.parse(first.expiresAt) - Date.parse(first.acquiredAt), 1_000);
    assert.equal(
      store.acquireParticipationLease({
        agentId: "agent-1",
        provider: "mattermost",
        channelId: "channel-1",
        threadId: "thread-1",
        holderId: "worker-b",
      }),
      undefined,
    );

    const otherThread = store.acquireParticipationLease({
      agentId: "agent-1",
      provider: "mattermost",
      channelId: "channel-1",
      threadId: "thread-2",
      holderId: "worker-b",
    });
    assert.ok(otherThread);
    assert.notEqual(otherThread.leaseId, first.leaseId);

    now += 500;
    const renewed = store.renewParticipationLease({
      ...first,
      holderId: "worker-a",
    });
    assert.equal(Date.parse(renewed.expiresAt), now + 1_000);
    now += 1_001;
    assert.equal(
      store.activeParticipationLease(
        "agent-1",
        "mattermost",
        "channel-1",
        "thread-1",
      ),
      undefined,
    );
    const replacement = store.acquireParticipationLease({
      agentId: "agent-1",
      provider: "mattermost",
      channelId: "channel-1",
      threadId: "thread-1",
      holderId: "worker-b",
    });
    assert.ok(replacement);
    assert.notEqual(replacement.leaseId, first.leaseId);
    assert.equal(store.releaseParticipationLease({
      ...replacement,
      holderId: "wrong-worker",
    }), false);
    assert.equal(store.releaseParticipationLease(replacement), true);
  } finally {
    store.close();
    rmSync(database.directory, { force: true, recursive: true });
  }
});

test("retention registry distinguishes 7 and 90 day objects and deletes by exact digest", () => {
  const database = databaseFile();
  const startedAt = Date.parse("2026-07-31T00:00:00.000Z");
  let now = startedAt;
  const store = new SqliteConversationIndex(database.file, {
    now: () => new Date(now),
  });
  try {
    const transient = store.registerRetentionObject({
      objectUri: "cas://sha256/transient",
      digest: sha256Digest("transient"),
      kind: "conversation/snapshot+json",
      retentionClass: "transient_7d",
    });
    const audit = store.registerRetentionObject({
      objectUri: "cas://sha256/audit",
      digest: sha256Digest("audit"),
      kind: "conversation/audit+json",
      retentionClass: "audit_90d",
    });
    assert.equal(Date.parse(transient.expiresAt) - startedAt, CONVERSATION_RETENTION_7D_MS);
    assert.equal(Date.parse(audit.expiresAt) - startedAt, CONVERSATION_RETENTION_90D_MS);
    assert.deepEqual(
      store.registerRetentionObject({
        objectUri: transient.objectUri,
        digest: transient.digest,
        kind: transient.kind,
        retentionClass: transient.retentionClass,
      }),
      transient,
    );
    assert.throws(
      () => store.registerRetentionObject({
        objectUri: transient.objectUri,
        digest: sha256Digest("different"),
        kind: transient.kind,
        retentionClass: transient.retentionClass,
      }),
      ConversationRetentionConflictError,
    );

    now += 24 * 60 * 60 * 1_000;
    const renewedAudit = store.registerRetentionObject({
      objectUri: audit.objectUri,
      digest: audit.digest,
      kind: audit.kind,
      retentionClass: audit.retentionClass,
    });
    assert.equal(
      Date.parse(renewedAudit.expiresAt) - Date.parse(audit.expiresAt),
      24 * 60 * 60 * 1_000,
    );

    now += CONVERSATION_RETENTION_7D_MS + 1;
    assert.deepEqual(
      store.listExpiredRetentionObjects(new Date(now).toISOString()).map(
        (object) => object.objectUri,
      ),
      [transient.objectUri],
    );
    const deleted = store.markRetentionObjectDeleted(
      transient.objectUri,
      transient.digest,
    );
    assert.equal(deleted.state, "deleted");
    const reRegistered = store.registerRetentionObject({
      objectUri: transient.objectUri,
      digest: transient.digest,
      kind: transient.kind,
      retentionClass: transient.retentionClass,
    });
    assert.equal(reRegistered.state, "registered");
    assert.deepEqual(
      store.listExpiredRetentionObjects(new Date(now).toISOString()),
      [],
    );
    assert.throws(
      () => store.markRetentionObjectDeleted(
        audit.objectUri,
        sha256Digest("wrong"),
      ),
      ConversationRetentionConflictError,
    );
  } finally {
    store.close();
    rmSync(database.directory, { force: true, recursive: true });
  }
});

test("legacy retention registry migrates durable retry quarantine state", () => {
  const database = databaseFile();
  const digest = sha256Digest("legacy retention registry row");
  const objectUri = `cas://sha256/${digest.slice("sha256:".length)}`;
  const legacy = new DatabaseSync(database.file);
  try {
    legacy.exec(`
      CREATE TABLE conversation_retention_registry (
        object_uri TEXT PRIMARY KEY,
        digest TEXT NOT NULL,
        kind TEXT NOT NULL,
        retention_class TEXT NOT NULL,
        registered_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        state TEXT NOT NULL,
        deleted_at TEXT
      )
    `);
    legacy.prepare(`
      INSERT INTO conversation_retention_registry (
        object_uri, digest, kind, retention_class, registered_at, expires_at,
        state, deleted_at
      ) VALUES (?, ?, ?, 'transient_7d', ?, ?, 'registered', NULL)
    `).run(
      objectUri,
      digest,
      "conversation/transcript+json",
      "2026-07-31T00:00:00.000Z",
      "2026-08-07T00:00:00.000Z",
    );
  } finally {
    legacy.close();
  }

  let now = Date.parse("2026-08-08T00:00:00.000Z");
  const migrated = new SqliteConversationIndex(database.file, {
    now: () => new Date(now),
  });
  let deferred;
  try {
    const [due] = migrated.listExpiredRetentionObjects(
      new Date(now).toISOString(),
    );
    assert.ok(due);
    assert.equal(due.deletionFailureCount, 0);
    assert.equal(due.lastDeletionAttemptAt, undefined);
    assert.equal(due.nextDeletionAttemptAt, undefined);
    deferred = migrated.deferRetentionObjectDeletion(objectUri, digest);
    assert.equal(deferred.deletionFailureCount, 1);
    assert.equal(deferred.lastDeletionAttemptAt, new Date(now).toISOString());
    assert.equal(
      deferred.nextDeletionAttemptAt,
      new Date(now + CONVERSATION_RETENTION_RETRY_BASE_MS).toISOString(),
    );
  } finally {
    migrated.close();
  }

  try {
    const raw = new DatabaseSync(database.file, { readOnly: true });
    try {
      const columns = raw.prepare(
        "PRAGMA table_info(conversation_retention_registry)",
      ).all() as Array<Record<string, unknown>>;
      const names = new Set(columns.map((column) => String(column.name)));
      assert.ok(names.has("deletion_failure_count"));
      assert.ok(names.has("last_deletion_attempt_at"));
      assert.ok(names.has("next_deletion_attempt_at"));
    } finally {
      raw.close();
    }

    now += 60 * 60 * 1_000;
    const reopened = new SqliteConversationIndex(database.file, {
      now: () => new Date(now),
    });
    try {
      assert.deepEqual(
        reopened.listExpiredRetentionObjects(new Date(now).toISOString()),
        [],
      );
      assert.deepEqual(
        reopened.listExpiredRetentionObjects(deferred.nextDeletionAttemptAt!),
        [deferred],
      );
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(database.directory, { force: true, recursive: true });
  }
});
