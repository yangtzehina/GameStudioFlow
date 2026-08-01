import {
  canonicalJson,
  sha256Digest,
  type Sha256Digest,
} from "@gamestudioflow/protocol";

import type {
  ConversationIndexPort,
  ConversationSummaryPlannerPort,
  TextAgentRuntimeInputV1,
  TextAgentRuntimePort,
  TextAgentRuntimeResultV1,
} from "./contracts.js";
import type {
  ConversationConsumerCursorV1,
  ConversationSnapshotMessageV1,
  ConversationSummaryPlanV1,
  ConversationSummaryTargetV1,
  IndexedConversationEventV1,
} from "./types.js";
import {
  assertBoundedText,
  assertCanonicalTimestamp,
  assertDigest,
  assertNonNegativeInteger,
  assertPositiveInteger,
  compareConversationPosition,
  utf8ByteLength,
} from "./validation.js";

export const SUMMARY_MAX_MESSAGES_PER_SEGMENT = 100;
export const SUMMARY_MAX_CONTENT_BYTES_PER_SEGMENT = 40 * 1_024;
export const SUMMARY_RUNTIME_DISABLED_STATUS =
  "disabled_pending_hard_read_only" as const;

export class SummaryRuntimeDisabledError extends Error {
  constructor() {
    super(
      "Summary runtime is disabled until hard read-only, no-MCP execution is proven",
    );
    this.name = "SummaryRuntimeDisabledError";
  }
}

/**
 * Deliberately has no provider/delegate field, so calling run can record an
 * attempt but can never cross a model boundary.
 */
export class DisabledTextAgentRuntime implements TextAgentRuntimePort {
  readonly enabled = false;
  readonly status = SUMMARY_RUNTIME_DISABLED_STATUS;
  readonly modelInvocationCount = 0;
  #runAttempts = 0;

  get runAttempts(): number {
    return this.#runAttempts;
  }

  async run(
    _input: TextAgentRuntimeInputV1,
  ): Promise<TextAgentRuntimeResultV1> {
    this.#runAttempts += 1;
    throw new SummaryRuntimeDisabledError();
  }
}

export interface ConversationSummarySegmentV1 {
  readonly segmentId: Sha256Digest;
  readonly index: number;
  readonly messageCount: number;
  readonly contentBytes: number;
  readonly messages: readonly ConversationSnapshotMessageV1[];
}

function validateSummaryMessage(message: ConversationSnapshotMessageV1): void {
  assertBoundedText(message.messageId, "summary messageId");
  assertCanonicalTimestamp(message.createdAt, "summary message createdAt");
  assertCanonicalTimestamp(message.updatedAt, "summary message updatedAt");
  if (Date.parse(message.updatedAt) < Date.parse(message.createdAt)) {
    throw new Error("Summary message updatedAt precedes createdAt");
  }
  assertDigest(message.contentDigest, "summary message contentDigest");
  if (
    message.content !== undefined &&
    sha256Digest(message.content) !== message.contentDigest
  ) {
    throw new Error("Summary message contentDigest does not match content");
  }
  if (message.content === undefined && message.deletedAt === undefined) {
    throw new Error("Summary message has neither content nor a deletion marker");
  }
  if (message.deletedAt !== undefined) {
    assertCanonicalTimestamp(message.deletedAt, "summary message deletedAt");
    if (message.content !== undefined) {
      throw new Error("Summary message cannot retain content after deletion");
    }
  }
}

/** Deterministically divides ordered transcript messages into <=100 / <=40KB. */
export function segmentConversationSummaryMessages(
  messages: readonly ConversationSnapshotMessageV1[],
): readonly ConversationSummarySegmentV1[] {
  const ordered = [...messages].sort(compareConversationPosition);
  const seen = new Set<string>();
  for (const message of ordered) {
    validateSummaryMessage(message);
    if (seen.has(message.messageId)) {
      throw new Error(`Summary input repeats message ${message.messageId}`);
    }
    seen.add(message.messageId);
    const bytes = message.content === undefined
      ? 0
      : utf8ByteLength(message.content);
    if (bytes > SUMMARY_MAX_CONTENT_BYTES_PER_SEGMENT) {
      throw new Error(
        `Summary message ${message.messageId} exceeds the 40KB segment limit`,
      );
    }
  }

  const result: ConversationSummarySegmentV1[] = [];
  let current: ConversationSnapshotMessageV1[] = [];
  let currentBytes = 0;
  const flush = (): void => {
    if (current.length === 0) return;
    const index = result.length;
    const frozenMessages = [...current];
    result.push({
      segmentId: sha256Digest({
        schema: "gamestudioflow.conversation-summary-segment.v1",
        index,
        messages: frozenMessages,
      }),
      index,
      messageCount: frozenMessages.length,
      contentBytes: currentBytes,
      messages: frozenMessages,
    });
    current = [];
    currentBytes = 0;
  };

  for (const message of ordered) {
    const bytes = message.content === undefined
      ? 0
      : utf8ByteLength(message.content);
    if (
      current.length === SUMMARY_MAX_MESSAGES_PER_SEGMENT ||
      currentBytes + bytes > SUMMARY_MAX_CONTENT_BYTES_PER_SEGMENT
    ) {
      flush();
    }
    current.push(message);
    currentBytes += bytes;
  }
  flush();
  return result;
}

function validateSummaryTarget(target: ConversationSummaryTargetV1): void {
  for (const [name, value] of Object.entries({
    agentId: target.agentId,
    consumerId: target.consumerId,
    provider: target.provider,
    channelId: target.channelId,
  })) {
    assertBoundedText(value, `summary target ${name}`);
  }
}

function eventsInPlanRange(
  index: ConversationIndexPort,
  target: ConversationSummaryTargetV1,
  fromExclusive: number,
  toInclusive: number,
): readonly IndexedConversationEventV1[] {
  const events = index.listEventsAfter(
    target.provider,
    target.channelId,
    fromExclusive,
    1_000,
  ).filter((event) => event.sequence <= toInclusive);
  if (
    events.length === 0 ||
    events[events.length - 1]?.sequence !== toInclusive
  ) {
    throw new Error("Summary plan range is no longer present in the event index");
  }
  return events;
}

function summaryPlanId(
  target: ConversationSummaryTargetV1,
  fromExclusive: number,
  toInclusive: number,
  events: readonly IndexedConversationEventV1[],
): Sha256Digest {
  return sha256Digest(canonicalJson({
    schema: "gamestudioflow.conversation-summary-plan.v1",
    target: {
      agentId: target.agentId,
      consumerId: target.consumerId,
      provider: target.provider,
      channelId: target.channelId,
    },
    fromExclusive,
    toInclusive,
    events: events.map((event) => ({
      sequence: event.sequence,
      digest: event.eventDigest,
    })),
  }));
}

/** Durable offered/committed planning over the metadata-only event index. */
export class ConversationSummaryPlanner
  implements ConversationSummaryPlannerPort {
  readonly #index: ConversationIndexPort;

  constructor(index: ConversationIndexPort) {
    this.#index = index;
  }

  plan(
    target: ConversationSummaryTargetV1,
    maximumEvents = SUMMARY_MAX_MESSAGES_PER_SEGMENT,
  ): ConversationSummaryPlanV1 | undefined {
    validateSummaryTarget(target);
    assertPositiveInteger(maximumEvents, "summary maximumEvents");
    if (maximumEvents > SUMMARY_MAX_MESSAGES_PER_SEGMENT) {
      throw new Error("summary maximumEvents must not exceed 100");
    }
    const cursor = this.#index.consumerCursor(
      target.consumerId,
      target.provider,
      target.channelId,
    );

    let events: readonly IndexedConversationEventV1[];
    if (cursor.offeredSequence > cursor.committedSequence) {
      events = eventsInPlanRange(
        this.#index,
        target,
        cursor.committedSequence,
        cursor.offeredSequence,
      );
    } else {
      events = this.#index.listEventsAfter(
        target.provider,
        target.channelId,
        cursor.committedSequence,
        maximumEvents,
      );
      if (events.length === 0) return undefined;
      const offered = events[events.length - 1]?.sequence;
      if (offered === undefined) return undefined;
      const offeredCursor = this.#index.offerConsumerCursor(
        target.consumerId,
        target.provider,
        target.channelId,
        offered,
      );
      if (
        offeredCursor.committedSequence !== cursor.committedSequence ||
        offeredCursor.offeredSequence !== offered
      ) {
        throw new Error("Summary offered cursor raced with another planner");
      }
    }

    if (events.length > SUMMARY_MAX_MESSAGES_PER_SEGMENT) {
      throw new Error("Pending summary plan exceeds 100 events");
    }
    const last = events[events.length - 1];
    if (last === undefined) return undefined;
    const fromExclusive = cursor.committedSequence;
    const toInclusive = last.sequence;
    return {
      ...target,
      planId: summaryPlanId(target, fromExclusive, toInclusive, events),
      fromExclusive,
      toInclusive,
      eventCount: events.length,
      // The latest immutable index timestamp makes retries byte-for-byte stable.
      createdAt: last.indexedAt,
    };
  }

  commit(plan: ConversationSummaryPlanV1): ConversationConsumerCursorV1 {
    validateSummaryTarget(plan);
    assertDigest(plan.planId, "summary planId");
    assertNonNegativeInteger(plan.fromExclusive, "summary fromExclusive");
    assertPositiveInteger(plan.toInclusive, "summary toInclusive");
    assertPositiveInteger(plan.eventCount, "summary eventCount");
    assertCanonicalTimestamp(plan.createdAt, "summary createdAt");
    if (plan.toInclusive <= plan.fromExclusive) {
      throw new Error("Summary plan range is empty or reversed");
    }
    const events = eventsInPlanRange(
      this.#index,
      plan,
      plan.fromExclusive,
      plan.toInclusive,
    );
    if (events.length !== plan.eventCount) {
      throw new Error("Summary plan event count no longer matches its range");
    }
    const last = events[events.length - 1];
    if (last === undefined || plan.createdAt !== last.indexedAt) {
      throw new Error("Summary plan timestamp does not match its event range");
    }
    const expected = summaryPlanId(
      plan,
      plan.fromExclusive,
      plan.toInclusive,
      events,
    );
    if (expected !== plan.planId) {
      throw new Error("Summary plan digest does not match its event range");
    }
    const cursor = this.#index.consumerCursor(
      plan.consumerId,
      plan.provider,
      plan.channelId,
    );
    if (
      cursor.committedSequence !== plan.fromExclusive ||
      cursor.offeredSequence !== plan.toInclusive
    ) {
      throw new Error("Summary plan is not the consumer's current offered range");
    }
    return this.#index.commitConsumerCursor(
      plan.consumerId,
      plan.provider,
      plan.channelId,
      plan.toInclusive,
    );
  }
}

export interface CommittedConversationSummary<T> {
  readonly value: T;
  readonly cursor: ConversationConsumerCursorV1;
}

/** Advances the summary cursor only after the caller confirms publication. */
export async function commitConversationSummaryOnSuccess<T>(
  planner: ConversationSummaryPlannerPort,
  plan: ConversationSummaryPlanV1,
  publish: (plan: ConversationSummaryPlanV1) => Promise<T>,
): Promise<CommittedConversationSummary<T>> {
  const value = await publish(plan);
  const cursor = planner.commit(plan);
  return { value, cursor };
}
