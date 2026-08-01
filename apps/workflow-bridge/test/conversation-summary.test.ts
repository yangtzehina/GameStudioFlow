import assert from "node:assert/strict";
import test from "node:test";

import { sha256Digest } from "@gamestudioflow/protocol";

import {
  CONVERSATION_EVENT_SCHEMA_V1,
  type ConversationEventMetadataV1,
  type ConversationSnapshotMessageV1,
  type ConversationSummaryTargetV1,
} from "../src/application/conversations/types.ts";
import { SqliteConversationIndex } from "../src/application/conversations/sqlite-index.ts";
import {
  commitConversationSummaryOnSuccess,
  ConversationSummaryPlanner,
  DisabledTextAgentRuntime,
  segmentConversationSummaryMessages,
  SUMMARY_MAX_CONTENT_BYTES_PER_SEGMENT,
  SUMMARY_RUNTIME_DISABLED_STATUS,
  SummaryRuntimeDisabledError,
} from "../src/application/conversations/summary.ts";

const BASE_TIME = Date.parse("2026-07-31T00:00:00.000Z");

function timestamp(second: number): string {
  return new Date(BASE_TIME + second * 1_000).toISOString();
}

function message(
  index: number,
  content = `message-${index}`,
): ConversationSnapshotMessageV1 {
  return {
    messageId: `message-${String(index).padStart(3, "0")}`,
    authorSubjectId: `user-${index}`,
    createdAt: timestamp(index),
    updatedAt: timestamp(index),
    sourceRevision: index,
    content,
    contentDigest: sha256Digest(content),
    attachments: [],
  };
}

function event(index: number): ConversationEventMetadataV1 {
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
    sourceCreatedAt: timestamp(index),
    sourceUpdatedAt: timestamp(index),
    observedAt: timestamp(index),
    contentDigest: sha256Digest(`body-${index}`),
    attachmentCount: 0,
  };
}

const SUMMARY_TARGET: ConversationSummaryTargetV1 = {
  agentId: "summary",
  consumerId: "summary-daily-channel-1",
  provider: "mattermost",
  channelId: "channel-1",
};

test("disabled text runtime cannot invoke a model", async () => {
  const runtime = new DisabledTextAgentRuntime();

  assert.equal(runtime.enabled, false);
  assert.equal(runtime.status, SUMMARY_RUNTIME_DISABLED_STATUS);
  assert.equal(runtime.modelInvocationCount, 0);
  await assert.rejects(
    () => runtime.run({} as never),
    SummaryRuntimeDisabledError,
  );
  assert.equal(runtime.runAttempts, 1);
  assert.equal(runtime.modelInvocationCount, 0);
});

test("summary segmentation is deterministic and capped at 100 messages", () => {
  const messages = Array.from({ length: 101 }, (_, index) => message(index + 1));

  const first = segmentConversationSummaryMessages([...messages].reverse());
  const second = segmentConversationSummaryMessages(messages);

  assert.deepEqual(first.map((segment) => segment.messageCount), [100, 1]);
  assert.deepEqual(
    first.map((segment) => segment.segmentId),
    second.map((segment) => segment.segmentId),
  );
  assert.deepEqual(
    first.flatMap((segment) => segment.messages.map((item) => item.messageId)),
    messages.map((item) => item.messageId),
  );
});

test("summary segmentation enforces the 40KB UTF-8 content boundary", () => {
  const twentyKb = "a".repeat(20 * 1_024);
  const segments = segmentConversationSummaryMessages([
    message(1, twentyKb),
    message(2, twentyKb),
    message(3, "b"),
  ]);

  assert.deepEqual(segments.map((segment) => segment.messageCount), [2, 1]);
  assert.deepEqual(segments.map((segment) => segment.contentBytes), [
    SUMMARY_MAX_CONTENT_BYTES_PER_SEGMENT,
    1,
  ]);
  assert.throws(
    () => segmentConversationSummaryMessages([
      message(4, "x".repeat(SUMMARY_MAX_CONTENT_BYTES_PER_SEGMENT + 1)),
    ]),
    /exceeds the 40KB segment limit/,
  );
});

test("summary plan retries the same offered range and commits only after publish succeeds", async () => {
  const index = new SqliteConversationIndex(":memory:", {
    now: () => new Date("2026-07-31T01:00:00.000Z"),
  });
  const planner = new ConversationSummaryPlanner(index);
  try {
    for (let sequence = 1; sequence <= 101; sequence += 1) {
      index.appendEvent(event(sequence));
    }

    const first = planner.plan(SUMMARY_TARGET);
    assert.ok(first);
    assert.equal(first.fromExclusive, 0);
    assert.equal(first.toInclusive, 100);
    assert.equal(first.eventCount, 100);
    assert.deepEqual(planner.plan(SUMMARY_TARGET), first);
    const offered = index.consumerCursor(
      SUMMARY_TARGET.consumerId,
      SUMMARY_TARGET.provider,
      SUMMARY_TARGET.channelId,
    );
    assert.equal(offered.offeredSequence, 100);
    assert.equal(offered.committedSequence, 0);

    await assert.rejects(
      () => commitConversationSummaryOnSuccess(
        planner,
        first,
        async () => {
          throw new Error("Mattermost publish failed");
        },
      ),
      /Mattermost publish failed/,
    );
    assert.equal(index.consumerCursor(
      SUMMARY_TARGET.consumerId,
      SUMMARY_TARGET.provider,
      SUMMARY_TARGET.channelId,
    ).committedSequence, 0);
    assert.deepEqual(planner.plan(SUMMARY_TARGET), first);

    const committed = await commitConversationSummaryOnSuccess(
      planner,
      first,
      async (plan) => `post-for-${plan.planId}`,
    );
    assert.equal(committed.cursor.committedSequence, 100);
    assert.equal(committed.value, `post-for-${first.planId}`);

    const second = planner.plan(SUMMARY_TARGET);
    assert.ok(second);
    assert.equal(second.fromExclusive, 100);
    assert.equal(second.toInclusive, 101);
    assert.equal(second.eventCount, 1);
  } finally {
    index.close();
  }
});

test("summary commit rejects a forged plan binding", () => {
  const index = new SqliteConversationIndex(":memory:");
  const planner = new ConversationSummaryPlanner(index);
  try {
    index.appendEvent(event(1));
    const plan = planner.plan(SUMMARY_TARGET);
    assert.ok(plan);
    assert.throws(
      () => planner.commit({ ...plan, planId: sha256Digest("forged") }),
      /digest does not match/,
    );
    assert.throws(
      () => planner.commit({ ...plan, createdAt: timestamp(99) }),
      /timestamp does not match/,
    );
    assert.equal(index.consumerCursor(
      SUMMARY_TARGET.consumerId,
      SUMMARY_TARGET.provider,
      SUMMARY_TARGET.channelId,
    ).committedSequence, 0);
  } finally {
    index.close();
  }
});
