import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import {
  canonicalJson,
  sha256Digest,
  type Sha256Digest,
} from "@gamestudioflow/protocol";

import type {
  ConversationIndexPort,
  ConversationRetentionRegistryPort,
  ConversationRetentionSweepRegistryPort,
} from "./contracts.js";
import {
  CONVERSATION_EVENT_SCHEMA_V1,
  type ConversationAgentChannelStateV1,
  type ConversationAppendReceiptV1,
  type ConversationConsumerCursorV1,
  type ConversationEventKind,
  type ConversationEventMetadataV1,
  type ConversationParticipationLeaseV1,
  type ConversationRetentionClass,
  type ConversationRetentionObjectV1,
  type IndexedConversationEventV1,
} from "./types.js";
import {
  assertBoundedText,
  assertCanonicalTimestamp,
  assertDigest,
  assertNonNegativeInteger,
  assertPositiveInteger,
} from "./validation.js";

type SqlRow = Record<string, unknown>;

export const PARTICIPATION_LEASE_TTL_MS = 24 * 60 * 60 * 1_000;
export const CONVERSATION_RETENTION_7D_MS = 7 * 24 * 60 * 60 * 1_000;
export const CONVERSATION_RETENTION_90D_MS = 90 * 24 * 60 * 60 * 1_000;
export const CONVERSATION_RETENTION_RETRY_BASE_MS = 2 * 60 * 60 * 1_000;
export const CONVERSATION_RETENTION_RETRY_MAX_MS = 24 * 60 * 60 * 1_000;

const EPOCH = "1970-01-01T00:00:00.000Z";
const EVENT_KINDS = new Set<ConversationEventKind>([
  "message_created",
  "message_updated",
  "message_deleted",
  "reaction_added",
  "reaction_removed",
]);

export class ConversationEventConflictError extends Error {
  constructor(provider: string, eventId: string) {
    super(`Conversation event was replayed with different metadata: ${provider}/${eventId}`);
    this.name = "ConversationEventConflictError";
  }
}

export class ConversationCursorConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConversationCursorConflictError";
  }
}

export class ConversationLegacyConsumerOffersUnresolvedError extends Error {
  constructor(
    consumerId: string,
    provider: string,
    channelId: string,
    committedSequence: number,
    offeredSequence: number,
  ) {
    super(
      "Legacy conversation consumer has an unresolved offered range " +
        `without durable per-offer records: ${consumerId}/${provider}/${channelId} ` +
        `(${committedSequence}, ${offeredSequence}]`,
    );
    this.name = "ConversationLegacyConsumerOffersUnresolvedError";
  }
}

export class ConversationLeaseConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConversationLeaseConflictError";
  }
}

export class ConversationRetentionConflictError extends Error {
  constructor(objectUri: string) {
    super(`Conversation retention object was registered differently: ${objectUri}`);
    this.name = "ConversationRetentionConflictError";
  }
}

export interface SqliteConversationIndexOptions {
  readonly now?: () => Date;
  readonly leaseId?: () => string;
  readonly participationLeaseMs?: number;
}

function text(row: SqlRow, key: string): string {
  const value = row[key];
  if (typeof value !== "string") throw new Error(`Stored ${key} is invalid`);
  return value;
}

function optionalText(row: SqlRow, key: string): string | undefined {
  const value = row[key];
  return value === null || value === undefined ? undefined : String(value);
}

function integer(row: SqlRow, key: string): number {
  const value = Number(row[key]);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Stored ${key} is invalid`);
  }
  return value;
}

function providerEventDigest(
  event: ConversationEventMetadataV1,
): Sha256Digest {
  const { observedAt: _observedAt, ...providerEvent } = event;
  return sha256Digest(providerEvent);
}

function legacyObservedEventDigest(
  event: ConversationEventMetadataV1,
): Sha256Digest {
  return sha256Digest(event);
}

function eventMetadataFromRow(row: SqlRow): ConversationEventMetadataV1 {
  if (text(row, "schema_version") !== CONVERSATION_EVENT_SCHEMA_V1) {
    throw new Error("Stored conversation event schema is unsupported");
  }
  const kind = text(row, "event_kind") as ConversationEventKind;
  if (!EVENT_KINDS.has(kind)) throw new Error(`Stored event kind is invalid: ${kind}`);
  const contentDigest = optionalText(row, "content_digest");
  if (contentDigest !== undefined) {
    assertDigest(contentDigest, "stored content digest");
  }
  const threadId = optionalText(row, "thread_id");
  const event: ConversationEventMetadataV1 = {
    schemaVersion: CONVERSATION_EVENT_SCHEMA_V1,
    eventId: text(row, "event_id"),
    kind,
    provider: text(row, "provider"),
    channelId: text(row, "channel_id"),
    ...(threadId === undefined ? {} : { threadId }),
    messageId: text(row, "message_id"),
    authorSubjectId: text(row, "author_subject_id"),
    sourceCursor: text(row, "source_cursor"),
    sourceCreatedAt: text(row, "source_created_at"),
    sourceUpdatedAt: text(row, "source_updated_at"),
    observedAt: text(row, "observed_at"),
    ...(contentDigest === undefined ? {} : { contentDigest }),
    attachmentCount: integer(row, "attachment_count"),
  };
  validateEvent(event);
  return event;
}

function eventFromRow(row: SqlRow): IndexedConversationEventV1 {
  const digestVersion = integer(row, "digest_version");
  if (digestVersion !== 2) {
    throw new Error("Stored conversation event digest version is unsupported");
  }
  const digest = text(row, "event_digest");
  assertDigest(digest, "stored event digest");
  const event = eventMetadataFromRow(row);
  if (providerEventDigest(event) !== digest) {
    throw new Error("Stored conversation event digest is invalid");
  }
  return {
    ...event,
    sequence: integer(row, "sequence"),
    eventDigest: digest as Sha256Digest,
    indexedAt: text(row, "indexed_at"),
  };
}

function agentStateFromRow(row: SqlRow): ConversationAgentChannelStateV1 {
  return {
    agentId: text(row, "agent_id"),
    provider: text(row, "provider"),
    channelId: text(row, "channel_id"),
    sourceCursor: text(row, "source_cursor"),
    indexedThroughSequence: integer(row, "indexed_through_sequence"),
    updatedAt: text(row, "updated_at"),
  };
}

function consumerCursorFromRow(row: SqlRow): ConversationConsumerCursorV1 {
  return {
    consumerId: text(row, "consumer_id"),
    provider: text(row, "provider"),
    channelId: text(row, "channel_id"),
    offeredSequence: integer(row, "offered_sequence"),
    committedSequence: integer(row, "committed_sequence"),
    updatedAt: text(row, "updated_at"),
  };
}

function leaseFromRow(row: SqlRow): ConversationParticipationLeaseV1 {
  return {
    leaseId: text(row, "lease_id"),
    agentId: text(row, "agent_id"),
    provider: text(row, "provider"),
    channelId: text(row, "channel_id"),
    threadId: text(row, "thread_id"),
    holderId: text(row, "holder_id"),
    acquiredAt: text(row, "acquired_at"),
    renewedAt: text(row, "renewed_at"),
    expiresAt: text(row, "expires_at"),
  };
}

function retentionFromRow(row: SqlRow): ConversationRetentionObjectV1 {
  const digest = text(row, "digest");
  assertDigest(digest, "stored retention digest");
  const retentionClass = text(row, "retention_class");
  if (retentionClass !== "transient_7d" && retentionClass !== "audit_90d") {
    throw new Error("Stored retention class is invalid");
  }
  const state = text(row, "state");
  if (state !== "registered" && state !== "deleted") {
    throw new Error("Stored retention state is invalid");
  }
  const deletedAt = optionalText(row, "deleted_at");
  const deletionFailureCount = integer(row, "deletion_failure_count");
  const lastDeletionAttemptAt = optionalText(row, "last_deletion_attempt_at");
  const nextDeletionAttemptAt = optionalText(row, "next_deletion_attempt_at");
  if (deletionFailureCount === 0) {
    if (lastDeletionAttemptAt !== undefined || nextDeletionAttemptAt !== undefined) {
      throw new Error("Stored retention retry state is inconsistent");
    }
  } else {
    if (lastDeletionAttemptAt === undefined || nextDeletionAttemptAt === undefined) {
      throw new Error("Stored retention retry state is incomplete");
    }
    assertCanonicalTimestamp(
      lastDeletionAttemptAt,
      "stored retention lastDeletionAttemptAt",
    );
    assertCanonicalTimestamp(
      nextDeletionAttemptAt,
      "stored retention nextDeletionAttemptAt",
    );
    if (Date.parse(nextDeletionAttemptAt) < Date.parse(lastDeletionAttemptAt)) {
      throw new Error("Stored retention retry time precedes its attempt");
    }
  }
  return {
    objectUri: text(row, "object_uri"),
    digest,
    kind: text(row, "kind"),
    retentionClass,
    registeredAt: text(row, "registered_at"),
    expiresAt: text(row, "expires_at"),
    state,
    ...(deletedAt === undefined ? {} : { deletedAt }),
    deletionFailureCount,
    ...(lastDeletionAttemptAt === undefined ? {} : { lastDeletionAttemptAt }),
    ...(nextDeletionAttemptAt === undefined ? {} : { nextDeletionAttemptAt }),
  };
}

function validateEvent(event: ConversationEventMetadataV1): void {
  if (event.schemaVersion !== CONVERSATION_EVENT_SCHEMA_V1) {
    throw new Error("Conversation event schemaVersion is unsupported");
  }
  if (!EVENT_KINDS.has(event.kind)) {
    throw new Error(`Conversation event kind is unsupported: ${String(event.kind)}`);
  }
  for (const [name, value] of Object.entries({
    eventId: event.eventId,
    provider: event.provider,
    channelId: event.channelId,
    messageId: event.messageId,
    authorSubjectId: event.authorSubjectId,
    sourceCursor: event.sourceCursor,
  })) {
    assertBoundedText(value, `event.${name}`, name === "sourceCursor" ? 8_192 : 2_048);
  }
  if (event.threadId !== undefined) {
    assertBoundedText(event.threadId, "event.threadId");
  }
  assertCanonicalTimestamp(event.sourceCreatedAt, "event.sourceCreatedAt");
  assertCanonicalTimestamp(event.sourceUpdatedAt, "event.sourceUpdatedAt");
  assertCanonicalTimestamp(event.observedAt, "event.observedAt");
  if (Date.parse(event.sourceUpdatedAt) < Date.parse(event.sourceCreatedAt)) {
    throw new Error("event.sourceUpdatedAt precedes sourceCreatedAt");
  }
  if (event.contentDigest !== undefined) {
    assertDigest(event.contentDigest, "event.contentDigest");
  }
  assertNonNegativeInteger(event.attachmentCount, "event.attachmentCount");
}

/**
 * Durable control-plane index. Conversation bodies never enter these tables;
 * only stable identity, ordering, digest and lifecycle metadata are persisted.
 */
export class SqliteConversationIndex
  implements
    ConversationIndexPort,
    ConversationRetentionRegistryPort,
    ConversationRetentionSweepRegistryPort {
  readonly #db: DatabaseSync;
  readonly #now: () => Date;
  readonly #leaseId: () => string;
  readonly #participationLeaseMs: number;

  constructor(filename: string, options: SqliteConversationIndexOptions = {}) {
    assertBoundedText(filename, "filename", 8_192);
    this.#db = new DatabaseSync(filename);
    this.#db.exec("PRAGMA foreign_keys = ON");
    this.#db.exec("PRAGMA busy_timeout = 5000");
    if (filename !== ":memory:") this.#db.exec("PRAGMA journal_mode = WAL");
    this.#now = options.now ?? (() => new Date());
    this.#leaseId = options.leaseId ?? (() => `lease_${randomUUID()}`);
    this.#participationLeaseMs = options.participationLeaseMs ??
      PARTICIPATION_LEASE_TTL_MS;
    assertPositiveInteger(this.#participationLeaseMs, "participationLeaseMs");
    try {
      this.#migrate();
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close(): void {
    this.#db.close();
  }

  appendEvent(event: ConversationEventMetadataV1): ConversationAppendReceiptV1 {
    validateEvent(event);
    // `observedAt` is local receipt metadata, not provider event identity. A
    // WS event and its overlapping REST replay must remain idempotent even
    // though they are observed at different wall-clock times.
    const eventDigest = providerEventDigest(event);
    const indexedAt = this.#timestamp();
    const result = this.#db.prepare(`
      INSERT INTO conversation_event_index (
        schema_version, provider, event_id, event_kind, channel_id, thread_id,
        message_id, author_subject_id, source_cursor, source_created_at,
        source_updated_at, observed_at, content_digest, attachment_count,
        event_digest, digest_version, indexed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 2, ?)
      ON CONFLICT(provider, event_id) DO NOTHING
    `).run(
      event.schemaVersion,
      event.provider,
      event.eventId,
      event.kind,
      event.channelId,
      event.threadId ?? null,
      event.messageId,
      event.authorSubjectId,
      event.sourceCursor,
      event.sourceCreatedAt,
      event.sourceUpdatedAt,
      event.observedAt,
      event.contentDigest ?? null,
      event.attachmentCount,
      eventDigest,
      indexedAt,
    );
    const row = this.#db.prepare(`
      SELECT * FROM conversation_event_index
      WHERE provider = ? AND event_id = ?
    `).get(event.provider, event.eventId) as SqlRow | undefined;
    if (row === undefined) throw new Error("Conversation event append failed");
    const stored = eventFromRow(row);
    if (stored.eventDigest !== eventDigest) {
      throw new ConversationEventConflictError(event.provider, event.eventId);
    }
    return { event: stored, duplicate: result.changes === 0 };
  }

  listEventsAfter(
    provider: string,
    channelId: string,
    sequence: number,
    limit = 100,
  ): readonly IndexedConversationEventV1[] {
    this.#assertScope(provider, channelId);
    assertNonNegativeInteger(sequence, "sequence");
    assertPositiveInteger(limit, "limit");
    if (limit > 1_000) throw new Error("limit must not exceed 1000");
    return (this.#db.prepare(`
      SELECT * FROM conversation_event_index
      WHERE provider = ? AND channel_id = ? AND sequence > ?
      ORDER BY sequence
      LIMIT ?
    `).all(provider, channelId, sequence, limit) as SqlRow[]).map(eventFromRow);
  }

  latestMessageEvent(
    provider: string,
    channelId: string,
    messageId: string,
    beforeSequence?: number,
  ): IndexedConversationEventV1 | undefined {
    this.#assertScope(provider, channelId);
    assertBoundedText(messageId, "messageId");
    if (beforeSequence !== undefined) {
      assertPositiveInteger(beforeSequence, "beforeSequence");
    }
    const row = (beforeSequence === undefined
      ? this.#db.prepare(`
          SELECT * FROM conversation_event_index
          WHERE provider = ? AND channel_id = ? AND message_id = ?
          ORDER BY sequence DESC
          LIMIT 1
        `).get(provider, channelId, messageId)
      : this.#db.prepare(`
          SELECT * FROM conversation_event_index
          WHERE provider = ? AND channel_id = ? AND message_id = ?
            AND sequence < ?
          ORDER BY sequence DESC
          LIMIT 1
        `).get(provider, channelId, messageId, beforeSequence)) as
      SqlRow | undefined;
    return row === undefined ? undefined : eventFromRow(row);
  }

  latestSequence(provider: string, channelId: string): number {
    this.#assertScope(provider, channelId);
    const row = this.#db.prepare(`
      SELECT COALESCE(MAX(sequence), 0) AS sequence
      FROM conversation_event_index
      WHERE provider = ? AND channel_id = ?
    `).get(provider, channelId) as SqlRow;
    return integer(row, "sequence");
  }

  agentChannelState(
    agentId: string,
    provider: string,
    channelId: string,
  ): ConversationAgentChannelStateV1 | undefined {
    this.#assertAgentScope(agentId, provider, channelId);
    const row = this.#db.prepare(`
      SELECT * FROM conversation_agent_channel_state
      WHERE agent_id = ? AND provider = ? AND channel_id = ?
    `).get(agentId, provider, channelId) as SqlRow | undefined;
    return row === undefined ? undefined : agentStateFromRow(row);
  }

  advanceAgentChannelState(input: {
    readonly agentId: string;
    readonly provider: string;
    readonly channelId: string;
    readonly sourceCursor: string;
    readonly indexedThroughSequence: number;
  }): ConversationAgentChannelStateV1 {
    this.#assertAgentScope(input.agentId, input.provider, input.channelId);
    assertBoundedText(input.sourceCursor, "sourceCursor", 8_192);
    assertNonNegativeInteger(input.indexedThroughSequence, "indexedThroughSequence");
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#assertSequenceInScope(
        input.provider,
        input.channelId,
        input.indexedThroughSequence,
      );
      const current = this.agentChannelState(
        input.agentId,
        input.provider,
        input.channelId,
      );
      if (
        current !== undefined &&
        input.indexedThroughSequence < current.indexedThroughSequence
      ) {
        throw new ConversationCursorConflictError(
          "Agent channel state cannot move backwards",
        );
      }
      const updatedAt = this.#timestamp();
      this.#db.prepare(`
        INSERT INTO conversation_agent_channel_state (
          agent_id, provider, channel_id, source_cursor,
          indexed_through_sequence, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(agent_id, provider, channel_id) DO UPDATE SET
          source_cursor = excluded.source_cursor,
          indexed_through_sequence = excluded.indexed_through_sequence,
          updated_at = excluded.updated_at
      `).run(
        input.agentId,
        input.provider,
        input.channelId,
        input.sourceCursor,
        input.indexedThroughSequence,
        updatedAt,
      );
      const state = this.agentChannelState(
        input.agentId,
        input.provider,
        input.channelId,
      );
      if (state === undefined) throw new Error("Agent channel state update failed");
      this.#db.exec("COMMIT");
      return state;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  consumerCursor(
    consumerId: string,
    provider: string,
    channelId: string,
  ): ConversationConsumerCursorV1 {
    this.#assertConsumerScope(consumerId, provider, channelId);
    const row = this.#db.prepare(`
      SELECT * FROM conversation_consumer_cursors
      WHERE consumer_id = ? AND provider = ? AND channel_id = ?
    `).get(consumerId, provider, channelId) as SqlRow | undefined;
    return row === undefined
      ? {
          consumerId,
          provider,
          channelId,
          offeredSequence: 0,
          committedSequence: 0,
          updatedAt: EPOCH,
        }
      : consumerCursorFromRow(row);
  }

  offerConsumerCursor(
    consumerId: string,
    provider: string,
    channelId: string,
    sequence: number,
  ): ConversationConsumerCursorV1 {
    this.#assertConsumerScope(consumerId, provider, channelId);
    assertNonNegativeInteger(sequence, "sequence");
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.consumerCursor(consumerId, provider, channelId);
      this.#assertSequenceInScope(provider, channelId, sequence);
      // Replays at or below the committed watermark are already acknowledged,
      // even when a newer offer has since advanced the offered watermark.
      if (sequence <= current.committedSequence) {
        this.#db.exec("COMMIT");
        return current;
      }
      if (sequence < current.offeredSequence) {
        throw new ConversationCursorConflictError(
          "Consumer offered cursor cannot move backwards",
        );
      }
      const updatedAt = this.#timestamp();
      this.#db.prepare(`
        INSERT INTO conversation_consumer_offers (
          consumer_id, provider, channel_id, sequence, state,
          offered_at, committed_at
        ) VALUES (?, ?, ?, ?, 'offered', ?, NULL)
        ON CONFLICT(consumer_id, provider, channel_id, sequence) DO NOTHING
      `).run(consumerId, provider, channelId, sequence, updatedAt);
      if (sequence === current.offeredSequence) {
        this.#db.exec("COMMIT");
        return current;
      }
      this.#upsertConsumerCursor(
        consumerId,
        provider,
        channelId,
        sequence,
        current.committedSequence,
        updatedAt,
      );
      const updated = this.consumerCursor(consumerId, provider, channelId);
      this.#db.exec("COMMIT");
      return updated;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  pendingConsumerOfferSequences(
    consumerId: string,
    provider: string,
    channelId: string,
  ): readonly number[] {
    this.#assertConsumerScope(consumerId, provider, channelId);
    const cursor = this.consumerCursor(consumerId, provider, channelId);
    return (this.#db.prepare(`
      SELECT sequence FROM conversation_consumer_offers
      WHERE consumer_id = ? AND provider = ? AND channel_id = ?
        AND state = 'offered' AND sequence > ? AND sequence <= ?
      ORDER BY sequence
    `).all(
      consumerId,
      provider,
      channelId,
      cursor.committedSequence,
      cursor.offeredSequence,
    ) as SqlRow[]).map((row) => integer(row, "sequence"));
  }

  consumerOfferState(
    consumerId: string,
    provider: string,
    channelId: string,
    sequence: number,
  ): "offered" | "committed" | undefined {
    this.#assertConsumerScope(consumerId, provider, channelId);
    assertPositiveInteger(sequence, "sequence");
    const row = this.#db.prepare(`
      SELECT state FROM conversation_consumer_offers
      WHERE consumer_id = ? AND provider = ? AND channel_id = ?
        AND sequence = ?
    `).get(consumerId, provider, channelId, sequence) as SqlRow | undefined;
    if (row === undefined) return undefined;
    const state = text(row, "state");
    if (state !== "offered" && state !== "committed") {
      throw new Error("Stored conversation consumer offer state is invalid");
    }
    return state;
  }

  commitConsumerOffer(
    consumerId: string,
    provider: string,
    channelId: string,
    sequence: number,
  ): ConversationConsumerCursorV1 {
    return this.#commitConsumerCursor(
      consumerId,
      provider,
      channelId,
      sequence,
      true,
    );
  }

  commitConsumerCursor(
    consumerId: string,
    provider: string,
    channelId: string,
    sequence: number,
  ): ConversationConsumerCursorV1 {
    return this.#commitConsumerCursor(
      consumerId,
      provider,
      channelId,
      sequence,
      false,
    );
  }

  #commitConsumerCursor(
    consumerId: string,
    provider: string,
    channelId: string,
    sequence: number,
    requireExactOffer: boolean,
  ): ConversationConsumerCursorV1 {
    this.#assertConsumerScope(consumerId, provider, channelId);
    assertNonNegativeInteger(sequence, "sequence");
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.consumerCursor(consumerId, provider, channelId);
      this.#assertSequenceInScope(provider, channelId, sequence);
      const exactOfferState = requireExactOffer
        ? this.consumerOfferState(consumerId, provider, channelId, sequence)
        : undefined;
      if (requireExactOffer && exactOfferState === undefined) {
        throw new ConversationCursorConflictError(
          "Consumer commit sequence is not a durable offer",
        );
      }
      if (sequence <= current.committedSequence) {
        if (requireExactOffer && exactOfferState !== "committed") {
          throw new ConversationCursorConflictError(
            "Consumer committed cursor disagrees with its durable offer",
          );
        }
        this.#db.exec("COMMIT");
        return current;
      }
      if (
        sequence > current.offeredSequence
      ) {
        throw new ConversationCursorConflictError(
          "Consumer commit must move forward within its offered watermark",
        );
      }
      if (requireExactOffer && exactOfferState !== "offered") {
        throw new ConversationCursorConflictError(
          "Consumer pending cursor disagrees with its durable offer",
        );
      }
      const committedAt = this.#timestamp();
      this.#db.prepare(`
        UPDATE conversation_consumer_offers
        SET state = 'committed', committed_at = ?
        WHERE consumer_id = ? AND provider = ? AND channel_id = ?
          AND state = 'offered' AND sequence <= ?
      `).run(committedAt, consumerId, provider, channelId, sequence);
      this.#upsertConsumerCursor(
        consumerId,
        provider,
        channelId,
        current.offeredSequence,
        sequence,
        committedAt,
      );
      const updated = this.consumerCursor(consumerId, provider, channelId);
      this.#db.exec("COMMIT");
      return updated;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  acquireParticipationLease(input: {
    readonly agentId: string;
    readonly provider: string;
    readonly channelId: string;
    readonly threadId: string;
    readonly holderId: string;
  }): ConversationParticipationLeaseV1 | undefined {
    this.#assertLeaseInput(input);
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const now = this.#timestamp();
      const current = this.#lease(input);
      if (current !== undefined && Date.parse(current.expiresAt) > Date.parse(now)) {
        this.#db.exec("COMMIT");
        return current.holderId === input.holderId ? current : undefined;
      }
      const leaseId = this.#leaseId();
      assertBoundedText(leaseId, "leaseId");
      const expiresAt = new Date(
        Date.parse(now) + this.#participationLeaseMs,
      ).toISOString();
      this.#db.prepare(`
        INSERT INTO conversation_participation_leases (
          agent_id, provider, channel_id, thread_id, lease_id, holder_id,
          acquired_at, renewed_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(agent_id, provider, channel_id, thread_id) DO UPDATE SET
          lease_id = excluded.lease_id,
          holder_id = excluded.holder_id,
          acquired_at = excluded.acquired_at,
          renewed_at = excluded.renewed_at,
          expires_at = excluded.expires_at
      `).run(
        input.agentId,
        input.provider,
        input.channelId,
        input.threadId,
        leaseId,
        input.holderId,
        now,
        now,
        expiresAt,
      );
      const lease = this.#lease(input);
      if (lease === undefined) throw new Error("Participation lease acquisition failed");
      this.#db.exec("COMMIT");
      return lease;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  activeParticipationLease(
    agentId: string,
    provider: string,
    channelId: string,
    threadId: string,
  ): ConversationParticipationLeaseV1 | undefined {
    this.#assertLeaseInput({ agentId, provider, channelId, threadId, holderId: "lookup" });
    const lease = this.#lease({ agentId, provider, channelId, threadId });
    return lease !== undefined && Date.parse(lease.expiresAt) > Date.parse(this.#timestamp())
      ? lease
      : undefined;
  }

  renewParticipationLease(input: {
    readonly leaseId: string;
    readonly agentId: string;
    readonly provider: string;
    readonly channelId: string;
    readonly threadId: string;
    readonly holderId: string;
  }): ConversationParticipationLeaseV1 {
    this.#assertLeaseInput(input);
    assertBoundedText(input.leaseId, "leaseId");
    const now = this.#timestamp();
    const current = this.#lease(input);
    if (
      current === undefined ||
      current.leaseId !== input.leaseId ||
      current.holderId !== input.holderId ||
      Date.parse(current.expiresAt) <= Date.parse(now)
    ) {
      throw new ConversationLeaseConflictError(
        "Participation lease is missing, expired, or owned by another holder",
      );
    }
    const expiresAt = new Date(
      Date.parse(now) + this.#participationLeaseMs,
    ).toISOString();
    const result = this.#db.prepare(`
      UPDATE conversation_participation_leases
      SET renewed_at = ?, expires_at = ?
      WHERE agent_id = ? AND provider = ? AND channel_id = ? AND thread_id = ?
        AND lease_id = ? AND holder_id = ? AND expires_at > ?
    `).run(
      now,
      expiresAt,
      input.agentId,
      input.provider,
      input.channelId,
      input.threadId,
      input.leaseId,
      input.holderId,
      now,
    );
    if (result.changes !== 1) throw new ConversationLeaseConflictError("Lease renewal raced");
    const lease = this.#lease(input);
    if (lease === undefined) throw new Error("Renewed lease disappeared");
    return lease;
  }

  releaseParticipationLease(input: {
    readonly leaseId: string;
    readonly agentId: string;
    readonly provider: string;
    readonly channelId: string;
    readonly threadId: string;
    readonly holderId: string;
  }): boolean {
    this.#assertLeaseInput(input);
    assertBoundedText(input.leaseId, "leaseId");
    const result = this.#db.prepare(`
      DELETE FROM conversation_participation_leases
      WHERE agent_id = ? AND provider = ? AND channel_id = ? AND thread_id = ?
        AND lease_id = ? AND holder_id = ?
    `).run(
      input.agentId,
      input.provider,
      input.channelId,
      input.threadId,
      input.leaseId,
      input.holderId,
    );
    return result.changes === 1;
  }

  registerRetentionObject(input: {
    readonly objectUri: string;
    readonly digest: Sha256Digest;
    readonly kind: string;
    readonly retentionClass: ConversationRetentionClass;
  }): ConversationRetentionObjectV1 {
    assertBoundedText(input.objectUri, "objectUri", 8_192);
    assertDigest(input.digest, "digest");
    assertBoundedText(input.kind, "kind");
    const duration = input.retentionClass === "transient_7d"
      ? CONVERSATION_RETENTION_7D_MS
      : input.retentionClass === "audit_90d"
        ? CONVERSATION_RETENTION_90D_MS
        : undefined;
    if (duration === undefined) throw new Error("retentionClass is unsupported");
    const registeredAt = this.#timestamp();
    const expiresAt = new Date(Date.parse(registeredAt) + duration).toISOString();
    const result = this.#db.prepare(`
      INSERT INTO conversation_retention_registry (
        object_uri, digest, kind, retention_class, registered_at, expires_at,
        state, deleted_at, deletion_failure_count,
        last_deletion_attempt_at, next_deletion_attempt_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'registered', NULL, 0, NULL, NULL)
      ON CONFLICT(object_uri) DO UPDATE SET
        registered_at = excluded.registered_at,
        expires_at = excluded.expires_at,
        state = 'registered',
        deleted_at = NULL,
        deletion_failure_count = 0,
        last_deletion_attempt_at = NULL,
        next_deletion_attempt_at = NULL
      WHERE conversation_retention_registry.digest = excluded.digest
        AND conversation_retention_registry.kind = excluded.kind
        AND conversation_retention_registry.retention_class = excluded.retention_class
    `).run(
      input.objectUri,
      input.digest,
      input.kind,
      input.retentionClass,
      registeredAt,
      expiresAt,
    );
    const row = this.#retention(input.objectUri);
    if (row === undefined) throw new Error("Retention object registration failed");
    if (
      row.digest !== input.digest ||
      row.kind !== input.kind ||
      row.retentionClass !== input.retentionClass
    ) {
      throw new ConversationRetentionConflictError(input.objectUri);
    }
    if (result.changes === 0) {
      throw new ConversationRetentionConflictError(input.objectUri);
    }
    return row;
  }

  listExpiredRetentionObjects(
    beforeOrAt: string,
    limit = 100,
  ): readonly ConversationRetentionObjectV1[] {
    assertCanonicalTimestamp(beforeOrAt, "beforeOrAt");
    assertPositiveInteger(limit, "limit");
    if (limit > 1_000) throw new Error("limit must not exceed 1000");
    return (this.#db.prepare(`
      SELECT * FROM conversation_retention_registry
      WHERE state = 'registered' AND expires_at <= ?
        AND (
          next_deletion_attempt_at IS NULL OR next_deletion_attempt_at <= ?
        )
      ORDER BY expires_at, object_uri
      LIMIT ?
    `).all(beforeOrAt, beforeOrAt, limit) as SqlRow[]).map(retentionFromRow);
  }

  deferRetentionObjectDeletion(
    objectUri: string,
    digest: Sha256Digest,
  ): ConversationRetentionObjectV1 {
    assertBoundedText(objectUri, "objectUri", 8_192);
    assertDigest(digest, "digest");
    const attemptedAt = this.#timestamp();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.#retention(objectUri);
      if (
        current === undefined ||
        current.digest !== digest ||
        current.state !== "registered"
      ) {
        throw new ConversationRetentionConflictError(objectUri);
      }
      if (
        current.nextDeletionAttemptAt !== undefined &&
        Date.parse(current.nextDeletionAttemptAt) > Date.parse(attemptedAt)
      ) {
        throw new Error("Conversation retention deletion retry is not due");
      }
      const failureCount = current.deletionFailureCount ?? 0;
      if (failureCount >= Number.MAX_SAFE_INTEGER) {
        throw new Error("Conversation retention failure count overflow");
      }
      const retryDelay = Math.min(
        CONVERSATION_RETENTION_RETRY_MAX_MS,
        CONVERSATION_RETENTION_RETRY_BASE_MS *
          (2 ** Math.min(failureCount, 30)),
      );
      const nextDeletionAttemptAt = new Date(
        Date.parse(attemptedAt) + retryDelay,
      ).toISOString();
      const result = this.#db.prepare(`
        UPDATE conversation_retention_registry
        SET deletion_failure_count = deletion_failure_count + 1,
            last_deletion_attempt_at = ?,
            next_deletion_attempt_at = ?
        WHERE object_uri = ? AND digest = ? AND state = 'registered'
          AND deletion_failure_count = ?
      `).run(
        attemptedAt,
        nextDeletionAttemptAt,
        objectUri,
        digest,
        failureCount,
      );
      if (result.changes !== 1) {
        throw new ConversationRetentionConflictError(objectUri);
      }
      const deferred = this.#retention(objectUri);
      if (
        deferred === undefined ||
        deferred.deletionFailureCount !== failureCount + 1 ||
        deferred.lastDeletionAttemptAt !== attemptedAt ||
        deferred.nextDeletionAttemptAt !== nextDeletionAttemptAt
      ) {
        throw new Error("Conversation retention retry deferral was not durable");
      }
      this.#db.exec("COMMIT");
      return deferred;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  markRetentionObjectDeleted(
    objectUri: string,
    digest: Sha256Digest,
  ): ConversationRetentionObjectV1 {
    assertBoundedText(objectUri, "objectUri", 8_192);
    assertDigest(digest, "digest");
    const current = this.#retention(objectUri);
    if (current === undefined || current.digest !== digest) {
      throw new ConversationRetentionConflictError(objectUri);
    }
    if (current.state === "deleted") return current;
    this.#db.prepare(`
      UPDATE conversation_retention_registry
      SET state = 'deleted', deleted_at = ?
      WHERE object_uri = ? AND digest = ? AND state = 'registered'
    `).run(this.#timestamp(), objectUri, digest);
    const updated = this.#retention(objectUri);
    if (updated === undefined) throw new Error("Deleted retention object disappeared");
    return updated;
  }

  #timestamp(): string {
    const value = this.#now();
    if (!Number.isFinite(value.getTime())) throw new Error("now() returned an invalid date");
    return value.toISOString();
  }

  #assertScope(provider: string, channelId: string): void {
    assertBoundedText(provider, "provider");
    assertBoundedText(channelId, "channelId");
  }

  #assertAgentScope(agentId: string, provider: string, channelId: string): void {
    assertBoundedText(agentId, "agentId");
    this.#assertScope(provider, channelId);
  }

  #assertConsumerScope(
    consumerId: string,
    provider: string,
    channelId: string,
  ): void {
    assertBoundedText(consumerId, "consumerId");
    this.#assertScope(provider, channelId);
  }

  #assertLeaseInput(input: {
    readonly agentId: string;
    readonly provider: string;
    readonly channelId: string;
    readonly threadId: string;
    readonly holderId: string;
  }): void {
    this.#assertAgentScope(input.agentId, input.provider, input.channelId);
    assertBoundedText(input.threadId, "threadId");
    assertBoundedText(input.holderId, "holderId");
  }

  #assertSequenceInScope(provider: string, channelId: string, sequence: number): void {
    if (sequence === 0) return;
    const row = this.#db.prepare(`
      SELECT 1 AS present FROM conversation_event_index
      WHERE provider = ? AND channel_id = ? AND sequence = ?
    `).get(provider, channelId, sequence) as SqlRow | undefined;
    if (row === undefined) {
      throw new ConversationCursorConflictError(
        "Cursor sequence does not belong to the requested provider/channel",
      );
    }
  }

  #upsertConsumerCursor(
    consumerId: string,
    provider: string,
    channelId: string,
    offeredSequence: number,
    committedSequence: number,
    updatedAt: string,
  ): void {
    this.#db.prepare(`
      INSERT INTO conversation_consumer_cursors (
        consumer_id, provider, channel_id, offered_sequence,
        committed_sequence, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(consumer_id, provider, channel_id) DO UPDATE SET
        offered_sequence = excluded.offered_sequence,
        committed_sequence = excluded.committed_sequence,
        updated_at = excluded.updated_at
    `).run(
      consumerId,
      provider,
      channelId,
      offeredSequence,
      committedSequence,
      updatedAt,
    );
  }

  #lease(input: {
    readonly agentId: string;
    readonly provider: string;
    readonly channelId: string;
    readonly threadId: string;
  }): ConversationParticipationLeaseV1 | undefined {
    const row = this.#db.prepare(`
      SELECT * FROM conversation_participation_leases
      WHERE agent_id = ? AND provider = ? AND channel_id = ? AND thread_id = ?
    `).get(
      input.agentId,
      input.provider,
      input.channelId,
      input.threadId,
    ) as SqlRow | undefined;
    return row === undefined ? undefined : leaseFromRow(row);
  }

  #retention(objectUri: string): ConversationRetentionObjectV1 | undefined {
    const row = this.#db.prepare(`
      SELECT * FROM conversation_retention_registry WHERE object_uri = ?
    `).get(objectUri) as SqlRow | undefined;
    return row === undefined ? undefined : retentionFromRow(row);
  }

  #migrate(): void {
    const tableExists = (name: string): boolean =>
      this.#db.prepare(`
        SELECT 1 AS present FROM sqlite_master
        WHERE type = 'table' AND name = ?
      `).get(name) !== undefined;
    const cursorsExisted = tableExists("conversation_consumer_cursors");
    const offersExisted = tableExists("conversation_consumer_offers");
    if (cursorsExisted && !offersExisted) {
      const unresolved = this.#db.prepare(`
        SELECT * FROM conversation_consumer_cursors
        WHERE offered_sequence > committed_sequence
        ORDER BY consumer_id, provider, channel_id
        LIMIT 1
      `).get() as SqlRow | undefined;
      if (unresolved !== undefined) {
        throw new ConversationLegacyConsumerOffersUnresolvedError(
          text(unresolved, "consumer_id"),
          text(unresolved, "provider"),
          text(unresolved, "channel_id"),
          integer(unresolved, "committed_sequence"),
          integer(unresolved, "offered_sequence"),
        );
      }
    }
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_event_index (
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
        attachment_count INTEGER NOT NULL CHECK (attachment_count >= 0),
        event_digest TEXT NOT NULL,
        digest_version INTEGER NOT NULL DEFAULT 2 CHECK (digest_version IN (1, 2)),
        indexed_at TEXT NOT NULL,
        UNIQUE (provider, event_id)
      );

      CREATE INDEX IF NOT EXISTS conversation_event_index_channel_sequence
      ON conversation_event_index (provider, channel_id, sequence);

      CREATE TABLE IF NOT EXISTS conversation_agent_channel_state (
        agent_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        source_cursor TEXT NOT NULL,
        indexed_through_sequence INTEGER NOT NULL CHECK (indexed_through_sequence >= 0),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (agent_id, provider, channel_id)
      );

      CREATE TABLE IF NOT EXISTS conversation_consumer_cursors (
        consumer_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        offered_sequence INTEGER NOT NULL CHECK (offered_sequence >= 0),
        committed_sequence INTEGER NOT NULL CHECK (committed_sequence >= 0),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (consumer_id, provider, channel_id),
        CHECK (committed_sequence <= offered_sequence)
      );

      CREATE TABLE IF NOT EXISTS conversation_consumer_offers (
        consumer_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        sequence INTEGER NOT NULL CHECK (sequence > 0),
        state TEXT NOT NULL CHECK (state IN ('offered', 'committed')),
        offered_at TEXT NOT NULL,
        committed_at TEXT,
        PRIMARY KEY (consumer_id, provider, channel_id, sequence),
        CHECK (
          (state = 'offered' AND committed_at IS NULL) OR
          (state = 'committed' AND committed_at IS NOT NULL)
        )
      );

      CREATE INDEX IF NOT EXISTS conversation_consumer_offers_pending
      ON conversation_consumer_offers (
        consumer_id, provider, channel_id, state, sequence
      );

      CREATE TABLE IF NOT EXISTS conversation_participation_leases (
        agent_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        lease_id TEXT NOT NULL UNIQUE,
        holder_id TEXT NOT NULL,
        acquired_at TEXT NOT NULL,
        renewed_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        PRIMARY KEY (agent_id, provider, channel_id, thread_id)
      );

      CREATE TABLE IF NOT EXISTS conversation_retention_registry (
        object_uri TEXT PRIMARY KEY,
        digest TEXT NOT NULL,
        kind TEXT NOT NULL,
        retention_class TEXT NOT NULL CHECK (
          retention_class IN ('transient_7d', 'audit_90d')
        ),
        registered_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('registered', 'deleted')),
        deleted_at TEXT,
        deletion_failure_count INTEGER NOT NULL DEFAULT 0 CHECK (
          deletion_failure_count >= 0
        ),
        last_deletion_attempt_at TEXT,
        next_deletion_attempt_at TEXT,
        CHECK (
          (deletion_failure_count = 0 AND last_deletion_attempt_at IS NULL
            AND next_deletion_attempt_at IS NULL) OR
          (deletion_failure_count > 0 AND last_deletion_attempt_at IS NOT NULL
            AND next_deletion_attempt_at IS NOT NULL)
        )
      );

      CREATE INDEX IF NOT EXISTS conversation_retention_registry_expiry
      ON conversation_retention_registry (state, expires_at, object_uri);
    `);
    const columns = this.#db.prepare(
      "PRAGMA table_info(conversation_event_index)",
    ).all() as SqlRow[];
    if (!columns.some((column) => text(column, "name") === "digest_version")) {
      this.#db.exec(
        "ALTER TABLE conversation_event_index ADD COLUMN digest_version INTEGER NOT NULL DEFAULT 1",
      );
    }
    const retentionColumns = this.#db.prepare(
      "PRAGMA table_info(conversation_retention_registry)",
    ).all() as SqlRow[];
    const retentionColumnNames = new Set(
      retentionColumns.map((column) => text(column, "name")),
    );
    if (!retentionColumnNames.has("deletion_failure_count")) {
      this.#db.exec(`
        ALTER TABLE conversation_retention_registry
        ADD COLUMN deletion_failure_count INTEGER NOT NULL DEFAULT 0
          CHECK (deletion_failure_count >= 0)
      `);
    }
    if (!retentionColumnNames.has("last_deletion_attempt_at")) {
      this.#db.exec(`
        ALTER TABLE conversation_retention_registry
        ADD COLUMN last_deletion_attempt_at TEXT
      `);
    }
    if (!retentionColumnNames.has("next_deletion_attempt_at")) {
      this.#db.exec(`
        ALTER TABLE conversation_retention_registry
        ADD COLUMN next_deletion_attempt_at TEXT
      `);
    }
    this.#db.exec(`
      CREATE INDEX IF NOT EXISTS conversation_retention_registry_retry_due
      ON conversation_retention_registry (
        state, expires_at, next_deletion_attempt_at, object_uri
      )
    `);
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const legacy = this.#db.prepare(`
        SELECT * FROM conversation_event_index WHERE digest_version = 1
        ORDER BY sequence
      `).all() as SqlRow[];
      const migrations = legacy.map((row) => {
        const event = eventMetadataFromRow(row);
        const storedDigest = text(row, "event_digest");
        assertDigest(storedDigest, "stored legacy event digest");
        if (legacyObservedEventDigest(event) !== storedDigest) {
          throw new Error("Stored legacy conversation event digest is invalid");
        }
        return {
          digest: providerEventDigest(event),
          sequence: integer(row, "sequence"),
        };
      });
      const update = this.#db.prepare(`
        UPDATE conversation_event_index
        SET event_digest = ?, digest_version = 2
        WHERE sequence = ? AND digest_version = 1
      `);
      for (const migration of migrations) {
        const result = update.run(migration.digest, migration.sequence);
        if (result.changes !== 1) {
          throw new Error("Conversation event digest migration lost its row");
        }
      }
      const missingOffer = this.#db.prepare(`
        SELECT cursor.* FROM conversation_consumer_cursors AS cursor
        WHERE cursor.offered_sequence > cursor.committed_sequence
          AND NOT EXISTS (
            SELECT 1 FROM conversation_consumer_offers AS offer
            WHERE offer.consumer_id = cursor.consumer_id
              AND offer.provider = cursor.provider
              AND offer.channel_id = cursor.channel_id
              AND offer.sequence = cursor.offered_sequence
              AND offer.state = 'offered'
          )
        LIMIT 1
      `).get();
      if (missingOffer !== undefined) {
        const row = missingOffer as SqlRow;
        throw new ConversationLegacyConsumerOffersUnresolvedError(
          text(row, "consumer_id"),
          text(row, "provider"),
          text(row, "channel_id"),
          integer(row, "committed_sequence"),
          integer(row, "offered_sequence"),
        );
      }
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }
}
