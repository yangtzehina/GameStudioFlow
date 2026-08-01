import {
  isSha256Digest,
  sha256Digest,
  type Sha256Digest,
} from "@gamestudioflow/protocol";

import {
  CONVERSATION_SNAPSHOT_SCHEMA_V1,
  type ConversationAttachmentMetadataV1,
  type ConversationSnapshotMessageV1,
  type ConversationSnapshotV1,
} from "./types.js";

export function assertNonEmpty(value: string, name: string): void {
  if (value.trim() === "") throw new Error(`${name} must not be empty`);
}

export function assertBoundedText(
  value: string,
  name: string,
  maximumLength = 2_048,
): void {
  assertNonEmpty(value, name);
  if (value.length > maximumLength) {
    throw new Error(`${name} exceeds ${maximumLength} characters`);
  }
}

export function assertCanonicalTimestamp(value: string, name: string): void {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new Error(`${name} must be a canonical RFC 3339 UTC timestamp`);
  }
}

export function assertNonNegativeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative safe integer`);
  }
}

export function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive safe integer`);
  }
}

export function assertDigest(value: string, name: string): asserts value is Sha256Digest {
  if (!isSha256Digest(value)) throw new Error(`${name} must be a SHA-256 digest`);
}

export function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

export function compareConversationPosition(
  left: { readonly createdAt: string; readonly messageId: string },
  right: { readonly createdAt: string; readonly messageId: string },
): number {
  const time = Date.parse(left.createdAt) - Date.parse(right.createdAt);
  return time === 0 ? left.messageId.localeCompare(right.messageId) : time;
}

function assertAttachmentMetadata(
  attachment: ConversationAttachmentMetadataV1,
  name: string,
): void {
  const allowedKeys = new Set([
    "attachmentId",
    "fileName",
    "mediaType",
    "sizeBytes",
    "digest",
  ]);
  const unsupported = Object.keys(attachment).find((key) => !allowedKeys.has(key));
  if (unsupported !== undefined) {
    throw new Error(`${name} contains forbidden field ${unsupported}`);
  }
  assertBoundedText(attachment.attachmentId, `${name}.attachmentId`);
  if (attachment.fileName !== undefined) {
    assertBoundedText(attachment.fileName, `${name}.fileName`, 1_024);
  }
  if (attachment.mediaType !== undefined) {
    assertBoundedText(attachment.mediaType, `${name}.mediaType`, 512);
  }
  if (attachment.sizeBytes !== undefined) {
    assertNonNegativeInteger(attachment.sizeBytes, `${name}.sizeBytes`);
  }
  if (attachment.digest !== undefined) {
    assertDigest(attachment.digest, `${name}.digest`);
  }
}

function assertSnapshotMessage(
  message: ConversationSnapshotMessageV1,
  name: string,
): void {
  assertBoundedText(message.messageId, `${name}.messageId`);
  assertBoundedText(message.authorSubjectId, `${name}.authorSubjectId`);
  assertCanonicalTimestamp(message.createdAt, `${name}.createdAt`);
  assertCanonicalTimestamp(message.updatedAt, `${name}.updatedAt`);
  if (Date.parse(message.updatedAt) < Date.parse(message.createdAt)) {
    throw new Error(`${name}.updatedAt precedes createdAt`);
  }
  if (message.threadId !== undefined) {
    assertBoundedText(message.threadId, `${name}.threadId`);
  }
  if (message.deletedAt !== undefined) {
    assertCanonicalTimestamp(message.deletedAt, `${name}.deletedAt`);
  }
  if (message.content === undefined && message.deletedAt === undefined) {
    throw new Error(`${name} must contain content or a deletion marker`);
  }
  assertDigest(message.contentDigest, `${name}.contentDigest`);
  if (
    message.content !== undefined &&
    sha256Digest(message.content) !== message.contentDigest
  ) {
    throw new Error(`${name}.contentDigest does not match content`);
  }
  message.attachments.forEach((attachment, index) => {
    assertAttachmentMetadata(attachment, `${name}.attachments[${index}]`);
  });
}

export function assertConversationSnapshotV1(
  value: unknown,
): asserts value is ConversationSnapshotV1 {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Conversation snapshot must be an object");
  }
  const snapshot = value as ConversationSnapshotV1;
  if (snapshot.schemaVersion !== CONVERSATION_SNAPSHOT_SCHEMA_V1) {
    throw new Error("Conversation snapshot schemaVersion is unsupported");
  }
  assertBoundedText(snapshot.policyVersion, "snapshot.policyVersion");
  assertBoundedText(snapshot.agentId, "snapshot.agentId");
  assertBoundedText(snapshot.scope.provider, "snapshot.scope.provider");
  assertBoundedText(snapshot.scope.channelId, "snapshot.scope.channelId");
  if (snapshot.scope.threadId !== undefined) {
    assertBoundedText(snapshot.scope.threadId, "snapshot.scope.threadId");
  }
  assertBoundedText(
    snapshot.captureIdentity.provider,
    "snapshot.captureIdentity.provider",
  );
  assertBoundedText(
    snapshot.captureIdentity.subjectId,
    "snapshot.captureIdentity.subjectId",
  );
  if (snapshot.captureIdentity.provider !== snapshot.scope.provider) {
    throw new Error("Conversation capture identity provider does not match scope");
  }
  if (snapshot.accessDecision.decision !== "allowed") {
    throw new Error("Conversation snapshot access decision must be allowed");
  }
  assertBoundedText(
    snapshot.accessDecision.policyId,
    "snapshot.accessDecision.policyId",
  );
  assertBoundedText(
    snapshot.accessDecision.requesterSubjectId,
    "snapshot.accessDecision.requesterSubjectId",
  );
  assertCanonicalTimestamp(
    snapshot.accessDecision.decidedAt,
    "snapshot.accessDecision.decidedAt",
  );
  if (
    snapshot.accessDecision.channelVisibility !== "public" &&
    snapshot.accessDecision.channelVisibility !== "private" &&
    snapshot.accessDecision.channelVisibility !== "direct"
  ) {
    throw new Error("Conversation snapshot channel visibility is unsupported");
  }
  assertBoundedText(snapshot.cutoff.sourceCursor, "snapshot.cutoff.sourceCursor", 8_192);
  assertCanonicalTimestamp(snapshot.cutoff.createdAt, "snapshot.cutoff.createdAt");
  assertBoundedText(snapshot.cutoff.messageId, "snapshot.cutoff.messageId");
  assertCanonicalTimestamp(snapshot.capturedAt, "snapshot.capturedAt");
  assertPositiveInteger(snapshot.selection.maxMessages, "snapshot.selection.maxMessages");
  assertPositiveInteger(
    snapshot.selection.maxContentBytes,
    "snapshot.selection.maxContentBytes",
  );
  assertNonNegativeInteger(
    snapshot.selection.availableMessageCount,
    "snapshot.selection.availableMessageCount",
  );
  assertNonNegativeInteger(
    snapshot.selection.selectedMessageCount,
    "snapshot.selection.selectedMessageCount",
  );
  assertNonNegativeInteger(
    snapshot.selection.excludedMessageCount,
    "snapshot.selection.excludedMessageCount",
  );
  assertNonNegativeInteger(
    snapshot.selection.selectedContentBytes,
    "snapshot.selection.selectedContentBytes",
  );
  if (snapshot.selection.selectedMessageCount !== snapshot.messages.length) {
    throw new Error("Conversation snapshot selectedMessageCount is inconsistent");
  }
  if (
    snapshot.selection.availableMessageCount -
        snapshot.selection.selectedMessageCount !==
      snapshot.selection.excludedMessageCount
  ) {
    throw new Error("Conversation snapshot excludedMessageCount is inconsistent");
  }
  if (snapshot.messages.length > snapshot.selection.maxMessages) {
    throw new Error("Conversation snapshot exceeds its message limit");
  }
  if (snapshot.selection.selectedContentBytes > snapshot.selection.maxContentBytes) {
    throw new Error("Conversation snapshot exceeds its content byte limit");
  }
  if (
    snapshot.selection.truncated !==
      (snapshot.selection.truncationReasons.length > 0)
  ) {
    throw new Error("Conversation snapshot truncation marker is inconsistent");
  }
  const ids = new Set<string>();
  let previous: ConversationSnapshotMessageV1 | undefined;
  let selectedBytes = 0;
  snapshot.messages.forEach((message, index) => {
    assertSnapshotMessage(message, `snapshot.messages[${index}]`);
    if (ids.has(message.messageId)) {
      throw new Error(`Conversation snapshot repeats message ${message.messageId}`);
    }
    ids.add(message.messageId);
    if (previous !== undefined && compareConversationPosition(previous, message) >= 0) {
      throw new Error("Conversation snapshot messages are not strictly ordered");
    }
    previous = message;
    selectedBytes += message.content === undefined
      ? 0
      : utf8ByteLength(message.content);
  });
  if (selectedBytes !== snapshot.selection.selectedContentBytes) {
    throw new Error("Conversation snapshot selectedContentBytes is inconsistent");
  }
  if (snapshot.trigger !== undefined) {
    assertBoundedText(snapshot.trigger.messageId, "snapshot.trigger.messageId");
    assertBoundedText(
      snapshot.trigger.authorSubjectId,
      "snapshot.trigger.authorSubjectId",
    );
    assertCanonicalTimestamp(snapshot.trigger.createdAt, "snapshot.trigger.createdAt");
    if (!ids.has(snapshot.trigger.messageId)) {
      throw new Error("Conversation snapshot does not contain its trigger message");
    }
  }
  if (snapshot.requests !== undefined) {
    if (snapshot.requests.length === 0 || snapshot.trigger === undefined) {
      throw new Error("Conversation snapshot requests require a primary trigger");
    }
    const requestIds = new Set<string>();
    for (const [index, request] of snapshot.requests.entries()) {
      assertBoundedText(
        request.messageId,
        `snapshot.requests[${index}].messageId`,
      );
      assertBoundedText(
        request.authorSubjectId,
        `snapshot.requests[${index}].authorSubjectId`,
      );
      assertCanonicalTimestamp(
        request.createdAt,
        `snapshot.requests[${index}].createdAt`,
      );
      if (requestIds.has(request.messageId)) {
        throw new Error("Conversation snapshot requests repeat a message");
      }
      requestIds.add(request.messageId);
      const message = snapshot.messages.find((item) =>
        item.messageId === request.messageId
      );
      if (
        message === undefined ||
        message.authorSubjectId !== request.authorSubjectId ||
        message.createdAt !== request.createdAt
      ) {
        throw new Error(
          "Conversation snapshot request metadata does not match its message",
        );
      }
    }
    const primary = snapshot.requests.at(-1);
    if (
      primary?.messageId !== snapshot.trigger.messageId ||
      primary.authorSubjectId !== snapshot.trigger.authorSubjectId ||
      primary.createdAt !== snapshot.trigger.createdAt
    ) {
      throw new Error(
        "Conversation snapshot primary trigger must be the last request",
      );
    }
  }
  if (snapshot.consumerId !== undefined) {
    assertBoundedText(snapshot.consumerId, "snapshot.consumerId");
  }
  if (snapshot.indexRange !== undefined) {
    assertNonNegativeInteger(
      snapshot.indexRange.fromExclusive,
      "snapshot.indexRange.fromExclusive",
    );
    assertPositiveInteger(
      snapshot.indexRange.toInclusive,
      "snapshot.indexRange.toInclusive",
    );
    if (snapshot.indexRange.toInclusive <= snapshot.indexRange.fromExclusive) {
      throw new Error("Conversation snapshot indexRange is empty or reversed");
    }
  }
}
