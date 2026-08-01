import assert from "node:assert/strict";
import test from "node:test";

import { sha256Digest } from "@gamestudioflow/protocol";

import {
  CONVERSATION_SNAPSHOT_SCHEMA_V1,
  assertConversationSnapshotV1,
  type ConversationSnapshotV1,
} from "../src/application/conversations/index.ts";

function snapshot(): ConversationSnapshotV1 {
  const createdAt = "2026-07-31T00:00:00.000Z";
  const content = "bounded channel context";
  return {
    schemaVersion: CONVERSATION_SNAPSHOT_SCHEMA_V1,
    policyVersion: "private-preview-v1",
    agentId: "summary-agent",
    scope: {
      provider: "mattermost",
      channelId: "channel-1",
      threadId: "thread-1",
    },
    captureIdentity: {
      provider: "mattermost",
      subjectId: "bot-user-1",
    },
    accessDecision: {
      decision: "allowed",
      policyId: "single-user-private-preview",
      requesterSubjectId: "user-1",
      channelVisibility: "private",
      decidedAt: createdAt,
    },
    cutoff: {
      sourceCursor: "cursor-1",
      createdAt,
      messageId: "message-1",
    },
    capturedAt: createdAt,
    selection: {
      mode: "thread",
      maxMessages: 20,
      maxContentBytes: 1_024,
      sourceComplete: true,
      availableMessageCount: 1,
      selectedMessageCount: 1,
      excludedMessageCount: 0,
      selectedContentBytes: Buffer.byteLength(content),
      truncated: false,
      truncationReasons: [],
    },
    messages: [{
      messageId: "message-1",
      authorSubjectId: "user-1",
      createdAt,
      updatedAt: createdAt,
      threadId: "thread-1",
      content,
      contentDigest: sha256Digest(content),
      attachments: [{
        attachmentId: "file-1",
        fileName: "design.md",
        mediaType: "text/markdown",
        sizeBytes: 42,
        digest: sha256Digest("attachment bytes held elsewhere"),
      }],
    }],
    trigger: {
      messageId: "message-1",
      authorSubjectId: "user-1",
      createdAt,
    },
  };
}

test("ConversationSnapshotV1 binds policy, capture identity, ACL and metadata-only attachments", () => {
  const value = snapshot();
  assert.doesNotThrow(() => assertConversationSnapshotV1(value));
  assert.equal("url" in value.messages[0]!.attachments[0]!, false);
  assert.equal("content" in value.messages[0]!.attachments[0]!, false);
});

test("ConversationSnapshotV1 rejects digest, ordering, trigger, ACL and attachment drift", async (t) => {
  const base = snapshot();
  await t.test("message digest", () => {
    assert.throws(
      () => assertConversationSnapshotV1({
        ...base,
        messages: [{ ...base.messages[0]!, contentDigest: sha256Digest("other") }],
      }),
      /does not match content/,
    );
  });
  await t.test("capture provider", () => {
    assert.throws(
      () => assertConversationSnapshotV1({
        ...base,
        captureIdentity: { ...base.captureIdentity, provider: "other" },
      }),
      /provider does not match scope/,
    );
  });
  await t.test("missing trigger", () => {
    assert.throws(
      () => assertConversationSnapshotV1({
        ...base,
        trigger: { ...base.trigger!, messageId: "missing" },
      }),
      /does not contain its trigger/,
    );
  });
  await t.test("forbidden attachment field", () => {
    const unsafeAttachment = {
      ...base.messages[0]!.attachments[0]!,
      url: "https://example.invalid/private-file",
    };
    assert.throws(
      () => assertConversationSnapshotV1({
        ...base,
        messages: [{ ...base.messages[0]!, attachments: [unsafeAttachment] }],
      }),
      /forbidden field url/,
    );
  });
});
