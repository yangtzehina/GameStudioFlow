import {
  canonicalJson,
  sha256Digest,
  type ContentRef,
} from "@gamestudioflow/protocol";

import type {
  AssembleConversationContextInputV1,
  ConversationArtifactStorePort,
  ConversationContextAssemblerPort,
  ConversationRetentionRegistryPort,
  ConversationSourcePort,
} from "./contracts.js";
import {
  CONVERSATION_SNAPSHOT_SCHEMA_V1,
  type ConversationAttachmentMetadataV1,
  type ConversationContextArtifactV1,
  type ConversationRetentionObjectV1,
  type ConversationSnapshotMessageV1,
  type ConversationSnapshotV1,
  type ConversationSourceMessageV1,
  type ConversationTruncationReason,
} from "./types.js";
import {
  assertBoundedText,
  assertCanonicalTimestamp,
  assertConversationSnapshotV1,
  assertDigest,
  assertNonNegativeInteger,
  assertPositiveInteger,
  compareConversationPosition,
  utf8ByteLength,
} from "./validation.js";

export const CONVERSATION_ARTIFACT_KIND =
  "conversation/transcript+json" as const;

function cloneAttachment(
  attachment: ConversationAttachmentMetadataV1,
): ConversationAttachmentMetadataV1 {
  return {
    attachmentId: attachment.attachmentId,
    ...(attachment.fileName === undefined
      ? {}
      : { fileName: attachment.fileName }),
    ...(attachment.mediaType === undefined
      ? {}
      : { mediaType: attachment.mediaType }),
    ...(attachment.sizeBytes === undefined
      ? {}
      : { sizeBytes: attachment.sizeBytes }),
    ...(attachment.digest === undefined
      ? {}
      : { digest: attachment.digest }),
  };
}

function normalizedAttachments(
  attachments: readonly ConversationAttachmentMetadataV1[],
  messageId: string,
): readonly ConversationAttachmentMetadataV1[] {
  const seen = new Set<string>();
  return attachments
    .map((attachment) => {
      const allowedKeys = new Set([
        "attachmentId",
        "fileName",
        "mediaType",
        "sizeBytes",
        "digest",
      ]);
      const unsupported = Object.keys(attachment).find(
        (key) => !allowedKeys.has(key),
      );
      if (unsupported !== undefined) {
        throw new Error(
          `Conversation message ${messageId} attachment contains forbidden field ${unsupported}`,
        );
      }
      assertBoundedText(
        attachment.attachmentId,
        `message ${messageId} attachmentId`,
      );
      if (attachment.fileName !== undefined) {
        assertBoundedText(
          attachment.fileName,
          `message ${messageId} attachment fileName`,
          1_024,
        );
      }
      if (attachment.mediaType !== undefined) {
        assertBoundedText(
          attachment.mediaType,
          `message ${messageId} attachment mediaType`,
          512,
        );
      }
      if (attachment.sizeBytes !== undefined) {
        assertNonNegativeInteger(
          attachment.sizeBytes,
          `message ${messageId} attachment sizeBytes`,
        );
      }
      if (attachment.digest !== undefined) {
        assertDigest(
          attachment.digest,
          `message ${messageId} attachment digest`,
        );
      }
      if (seen.has(attachment.attachmentId)) {
        throw new Error(
          `Conversation message ${messageId} repeats attachment ${attachment.attachmentId}`,
        );
      }
      seen.add(attachment.attachmentId);
      return cloneAttachment(attachment);
    })
    .sort((left, right) => left.attachmentId.localeCompare(right.attachmentId));
}

function normalizeMessage(
  message: ConversationSourceMessageV1,
  input: AssembleConversationContextInputV1,
): ConversationSnapshotMessageV1 {
  for (const [name, value] of Object.entries({
    provider: message.provider,
    channelId: message.channelId,
    messageId: message.messageId,
    authorSubjectId: message.authorSubjectId,
  })) {
    assertBoundedText(value, `source message ${name}`);
  }
  assertCanonicalTimestamp(message.createdAt, "source message createdAt");
  assertCanonicalTimestamp(message.updatedAt, "source message updatedAt");
  if (Date.parse(message.updatedAt) < Date.parse(message.createdAt)) {
    throw new Error("Conversation source message updatedAt precedes createdAt");
  }
  if (
    message.provider !== input.scope.provider ||
    message.channelId !== input.scope.channelId
  ) {
    throw new Error("Conversation source returned a message outside the requested scope");
  }
  if (
    compareConversationPosition(message, input.cutoff) > 0
  ) {
    throw new Error("Conversation source returned a message beyond the frozen cutoff");
  }
  if (input.mode === "thread") {
    const threadId = input.scope.threadId;
    if (
      threadId === undefined ||
      (message.messageId !== threadId && message.threadId !== threadId)
    ) {
      throw new Error("Conversation source returned a message outside the requested thread");
    }
  }
  if (message.threadId !== undefined) {
    assertBoundedText(message.threadId, "source message threadId");
  }
  if (message.deletedAt !== undefined) {
    assertCanonicalTimestamp(message.deletedAt, "source message deletedAt");
  } else if (message.content === undefined) {
    throw new Error("Conversation source message has neither content nor a deletion marker");
  }
  if (typeof message.sourceRevision === "string") {
    assertBoundedText(message.sourceRevision, "source message sourceRevision");
  } else if (typeof message.sourceRevision === "number") {
    assertNonNegativeInteger(message.sourceRevision, "source message sourceRevision");
  }

  // Deleted content is represented only by a tombstone. Even if a provider
  // returns stale body bytes with its delete event, those bytes are not frozen.
  const content = message.deletedAt === undefined ? message.content : undefined;
  const attachments = message.deletedAt === undefined
    ? normalizedAttachments(message.attachments, message.messageId)
    : [];
  return {
    messageId: message.messageId,
    authorSubjectId: message.authorSubjectId,
    createdAt: message.createdAt,
    updatedAt: message.updatedAt,
    ...(message.threadId === undefined ? {} : { threadId: message.threadId }),
    ...(message.sourceRevision === undefined
      ? {}
      : { sourceRevision: message.sourceRevision }),
    ...(content === undefined ? {} : { content }),
    contentDigest: sha256Digest(content ?? ""),
    ...(message.deletedAt === undefined
      ? {}
      : { deletedAt: message.deletedAt }),
    attachments,
  };
}

function validateInput(input: AssembleConversationContextInputV1): void {
  for (const [name, value] of Object.entries({
    policyVersion: input.policyVersion,
    agentId: input.agentId,
    provider: input.scope.provider,
    channelId: input.scope.channelId,
    captureProvider: input.captureIdentity.provider,
    captureSubjectId: input.captureIdentity.subjectId,
    accessPolicyId: input.accessDecision.policyId,
    requesterSubjectId: input.accessDecision.requesterSubjectId,
    cutoffCursor: input.cutoff.sourceCursor,
    cutoffMessageId: input.cutoff.messageId,
  })) {
    assertBoundedText(value, `conversation.${name}`, name === "cutoffCursor" ? 8_192 : 2_048);
  }
  if (input.scope.threadId !== undefined) {
    assertBoundedText(input.scope.threadId, "conversation.threadId");
  }
  if (
    input.mode !== "thread" &&
    input.mode !== "coding_context" &&
    input.mode !== "channel_tail" &&
    input.mode !== "channel_range"
  ) {
    throw new Error("Conversation selection mode is unsupported");
  }
  if (
    (input.mode === "thread" || input.mode === "coding_context") &&
    input.scope.threadId === undefined
  ) {
    throw new Error("Thread-aware conversation selection requires scope.threadId");
  }
  if (input.mode === "channel_range" && input.indexRange === undefined) {
    throw new Error("Channel range conversation selection requires indexRange");
  }
  if (input.captureIdentity.provider !== input.scope.provider) {
    throw new Error("Conversation capture identity provider does not match scope");
  }
  if (input.accessDecision.decision !== "allowed") {
    throw new Error("Conversation access must be allowed before capture");
  }
  if (
    !["public", "private", "direct"].includes(
      input.accessDecision.channelVisibility,
    )
  ) {
    throw new Error("Conversation channel visibility is unsupported");
  }
  assertCanonicalTimestamp(input.accessDecision.decidedAt, "accessDecision.decidedAt");
  assertCanonicalTimestamp(input.cutoff.createdAt, "cutoff.createdAt");
  assertPositiveInteger(input.maxMessages, "maxMessages");
  assertPositiveInteger(input.maxContentBytes, "maxContentBytes");
  if (input.trigger !== undefined) {
    assertBoundedText(input.trigger.messageId, "trigger.messageId");
    assertBoundedText(input.trigger.authorSubjectId, "trigger.authorSubjectId");
    assertCanonicalTimestamp(input.trigger.createdAt, "trigger.createdAt");
    if (
      input.trigger.authorSubjectId !==
      input.accessDecision.requesterSubjectId
    ) {
      throw new Error("Conversation trigger actor does not match access decision");
    }
  }
  if (input.requests !== undefined) {
    if (input.requests.length === 0 || input.trigger === undefined) {
      throw new Error("Conversation requests require a primary trigger");
    }
    const requestIds = new Set<string>();
    for (const [index, request] of input.requests.entries()) {
      assertBoundedText(request.messageId, `requests[${index}].messageId`);
      assertBoundedText(
        request.authorSubjectId,
        `requests[${index}].authorSubjectId`,
      );
      assertCanonicalTimestamp(
        request.createdAt,
        `requests[${index}].createdAt`,
      );
      if (requestIds.has(request.messageId)) {
        throw new Error("Conversation requests repeat a message");
      }
      requestIds.add(request.messageId);
    }
    const primary = input.requests.at(-1);
    if (
      primary?.messageId !== input.trigger.messageId ||
      primary.authorSubjectId !== input.trigger.authorSubjectId ||
      primary.createdAt !== input.trigger.createdAt
    ) {
      throw new Error("Conversation primary trigger must be the last request");
    }
  }
  if (input.consumerId !== undefined) {
    assertBoundedText(input.consumerId, "consumerId");
  }
  if (input.indexRange !== undefined) {
    assertNonNegativeInteger(input.indexRange.fromExclusive, "indexRange.fromExclusive");
    assertPositiveInteger(input.indexRange.toInclusive, "indexRange.toInclusive");
    if (input.indexRange.toInclusive <= input.indexRange.fromExclusive) {
      throw new Error("Conversation indexRange is empty or reversed");
    }
  }
  if (
    input.retentionClass !== undefined &&
    input.retentionClass !== "transient_7d" &&
    input.retentionClass !== "audit_90d"
  ) {
    throw new Error("Conversation retention class is unsupported");
  }
}

function messageBytes(message: ConversationSnapshotMessageV1): number {
  return message.content === undefined ? 0 : utf8ByteLength(message.content);
}

function selectMessages(
  messages: readonly ConversationSnapshotMessageV1[],
  input: AssembleConversationContextInputV1,
): {
  readonly selected: readonly ConversationSnapshotMessageV1[];
  readonly selectedBytes: number;
  readonly reasons: readonly ConversationTruncationReason[];
} {
  const byId = new Map(messages.map((message) => [message.messageId, message]));
  const mandatoryIds = new Set<string>();
  if (input.mode === "thread" || input.mode === "coding_context") {
    const rootId = input.scope.threadId;
    if (rootId === undefined || !byId.has(rootId)) {
      throw new Error("Conversation thread snapshot is missing its root message");
    }
    mandatoryIds.add(rootId);
  }
  if (input.trigger !== undefined) {
    const trigger = byId.get(input.trigger.messageId);
    if (trigger === undefined) {
      throw new Error("Conversation snapshot is missing its trigger message");
    }
    if (
      trigger.authorSubjectId !== input.trigger.authorSubjectId ||
      trigger.createdAt !== input.trigger.createdAt
    ) {
      throw new Error("Conversation trigger metadata does not match source");
    }
    mandatoryIds.add(trigger.messageId);
  }
  for (const request of input.requests ?? []) {
    const message = byId.get(request.messageId);
    if (message === undefined) {
      throw new Error(
        `Conversation snapshot is missing request message ${request.messageId}`,
      );
    }
    if (
      message.authorSubjectId !== request.authorSubjectId ||
      message.createdAt !== request.createdAt
    ) {
      throw new Error("Conversation request metadata does not match source");
    }
    mandatoryIds.add(request.messageId);
  }

  const mandatory = [...mandatoryIds].map((id) => {
    const message = byId.get(id);
    if (message === undefined) throw new Error(`Missing mandatory message ${id}`);
    return message;
  });
  const mandatoryBytes = mandatory.reduce(
    (total, message) => total + messageBytes(message),
    0,
  );
  if (mandatory.length > input.maxMessages) {
    throw new Error("Conversation message limit cannot retain root and trigger");
  }
  if (mandatoryBytes > input.maxContentBytes) {
    throw new Error("Conversation byte limit cannot retain root and trigger");
  }

  const selectedIds = new Set(mandatoryIds);
  let selectedBytes = mandatoryBytes;
  let omittedForMessageLimit = false;
  let omittedForByteLimit = false;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === undefined || selectedIds.has(message.messageId)) continue;
    if (selectedIds.size >= input.maxMessages) {
      omittedForMessageLimit = true;
      continue;
    }
    const bytes = messageBytes(message);
    if (selectedBytes + bytes > input.maxContentBytes) {
      omittedForByteLimit = true;
      continue;
    }
    selectedIds.add(message.messageId);
    selectedBytes += bytes;
  }

  const selected = messages.filter((message) => selectedIds.has(message.messageId));
  const reasons: ConversationTruncationReason[] = [];
  if (omittedForMessageLimit) reasons.push("message_limit");
  if (omittedForByteLimit) reasons.push("content_byte_limit");
  return { selected, selectedBytes, reasons };
}

/** Builds one deterministic, content-addressed conversation revision. */
export class ConversationContextAssembler
  implements ConversationContextAssemblerPort {
  readonly #source: ConversationSourcePort;
  readonly #artifacts: ConversationArtifactStorePort;
  readonly #retention: ConversationRetentionRegistryPort | undefined;

  constructor(
    source: ConversationSourcePort,
    artifacts: ConversationArtifactStorePort,
    retention?: ConversationRetentionRegistryPort,
  ) {
    this.#source = source;
    this.#artifacts = artifacts;
    this.#retention = retention;
  }

  /**
   * Promotion-time authority check. It re-reads the same bounded source scope
   * and compares every message that the frozen Snapshot actually supplied to
   * the runtime. No new CAS object is written during verification.
   */
  async verifyCurrent(content: ContentRef): Promise<ConversationSnapshotV1> {
    if (
      content.kind !== CONVERSATION_ARTIFACT_KIND ||
      content.uri !==
        `cas://sha256/${content.digest.slice("sha256:".length)}`
    ) {
      throw new Error("Conversation verification ContentRef is invalid");
    }
    assertDigest(content.digest, "conversation verification digest");
    const bytes = this.#artifacts.read(content.digest, content.kind);
    if (sha256Digest(bytes) !== content.digest) {
      throw new Error("Conversation verification artifact digest mismatch");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(bytes).toString("utf8"));
    } catch {
      throw new Error("Conversation verification artifact is not valid JSON");
    }
    assertConversationSnapshotV1(parsed);
    const snapshot = parsed;
    const input: AssembleConversationContextInputV1 = {
      policyVersion: snapshot.policyVersion,
      agentId: snapshot.agentId,
      scope: { ...snapshot.scope },
      captureIdentity: { ...snapshot.captureIdentity },
      accessDecision: { ...snapshot.accessDecision },
      cutoff: { ...snapshot.cutoff },
      mode: snapshot.selection.mode,
      maxMessages: snapshot.selection.maxMessages,
      maxContentBytes: snapshot.selection.maxContentBytes,
      requireComplete: true,
      ...(snapshot.trigger === undefined
        ? {}
        : { trigger: { ...snapshot.trigger } }),
      ...(snapshot.requests === undefined
        ? {}
        : { requests: snapshot.requests.map((request) => ({ ...request })) }),
      ...(snapshot.consumerId === undefined
        ? {}
        : { consumerId: snapshot.consumerId }),
      ...(snapshot.indexRange === undefined
        ? {}
        : { indexRange: { ...snapshot.indexRange } }),
    };
    validateInput(input);
    const source = await this.#source.read({
      scope: { ...input.scope },
      cutoff: { ...input.cutoff },
      mode: input.mode,
      suggestedMaxMessages: input.maxMessages,
      suggestedMaxContentBytes: input.maxContentBytes,
      ...(input.indexRange === undefined
        ? {}
        : { indexRange: { ...input.indexRange } }),
      ...(input.requests === undefined
        ? {}
        : { mandatoryMessageIds: input.requests.map((request) => request.messageId) }),
    });
    if (!source.complete || source.sourceCursor !== snapshot.cutoff.sourceCursor) {
      throw new Error("Conversation source is not complete at the frozen cutoff");
    }
    const current = new Map(
      source.messages.map((message) => {
        const normalized = normalizeMessage(message, input);
        return [normalized.messageId, normalized] as const;
      }),
    );
    if (current.size !== source.messages.length) {
      throw new Error("Conversation source repeats a message during verification");
    }
    for (const frozen of snapshot.messages) {
      const latest = current.get(frozen.messageId);
      if (
        latest === undefined ||
        canonicalJson(latest) !== canonicalJson(frozen)
      ) {
        throw new Error(
          `Conversation message ${frozen.messageId} changed after capture`,
        );
      }
    }
    return snapshot;
  }

  renewRetention(
    content: ContentRef,
    retentionClass: "transient_7d" | "audit_90d",
  ): ConversationRetentionObjectV1 {
    if (this.#retention === undefined) {
      throw new Error("Conversation retention registry is unavailable");
    }
    if (content.kind !== CONVERSATION_ARTIFACT_KIND) {
      throw new Error("Conversation retention refuses an unsupported kind");
    }
    const bytes = this.#artifacts.read(content.digest, content.kind);
    if (sha256Digest(bytes) !== content.digest) {
      throw new Error("Conversation retention artifact digest mismatch");
    }
    return this.#retention.registerRetentionObject({
      objectUri: content.uri,
      digest: content.digest,
      kind: content.kind,
      retentionClass,
    });
  }

  async assemble(
    input: AssembleConversationContextInputV1,
  ): Promise<ConversationContextArtifactV1> {
    validateInput(input);
    if (input.retentionClass !== undefined && this.#retention === undefined) {
      // Fail before writing an otherwise untracked CAS object.
      throw new Error("Conversation retention registry is required for retained snapshots");
    }
    const source = await this.#source.read({
      scope: { ...input.scope },
      cutoff: { ...input.cutoff },
      mode: input.mode,
      suggestedMaxMessages: input.maxMessages,
      suggestedMaxContentBytes: input.maxContentBytes,
      ...(input.indexRange === undefined
        ? {}
        : { indexRange: { ...input.indexRange } }),
      ...(input.requests === undefined
        ? {}
        : { mandatoryMessageIds: input.requests.map((request) => request.messageId) }),
    });
    assertCanonicalTimestamp(source.capturedAt, "source.capturedAt");
    assertBoundedText(source.sourceCursor, "source.sourceCursor", 8_192);
    if (source.sourceCursor !== input.cutoff.sourceCursor) {
      throw new Error("Conversation source cursor does not match the frozen cutoff");
    }
    if (Date.parse(source.capturedAt) < Date.parse(input.accessDecision.decidedAt)) {
      throw new Error("Conversation was captured before its access decision");
    }
    if (Date.parse(source.capturedAt) < Date.parse(input.cutoff.createdAt)) {
      throw new Error("Conversation capture precedes its cutoff");
    }
    if (!source.complete && input.requireComplete) {
      throw new Error("Conversation source is incomplete");
    }

    const normalized = source.messages
      .map((message) => normalizeMessage(message, input))
      .sort(compareConversationPosition);
    const messageIds = new Set<string>();
    for (const message of normalized) {
      if (messageIds.has(message.messageId)) {
        throw new Error(`Conversation source repeats message ${message.messageId}`);
      }
      messageIds.add(message.messageId);
    }

    const availableMessageCount = source.availableMessageCount ??
      normalized.length;
    assertNonNegativeInteger(
      availableMessageCount,
      "source.availableMessageCount",
    );
    if (availableMessageCount < normalized.length) {
      throw new Error("Conversation source available count is below returned messages");
    }
    const sourceReasons = source.truncationReasons ?? [];
    const supportedReasons = new Set<ConversationTruncationReason>([
      "message_limit",
      "content_byte_limit",
      "source_incomplete",
    ]);
    if (
      sourceReasons.some((reason) => !supportedReasons.has(reason)) ||
      new Set(sourceReasons).size !== sourceReasons.length
    ) {
      throw new Error("Conversation source truncation reasons are invalid");
    }
    if (
      availableMessageCount > normalized.length &&
      sourceReasons.length === 0
    ) {
      throw new Error("Conversation source omitted messages without a truncation reason");
    }

    const selection = selectMessages(normalized, input);
    const reasons = [...new Set([...sourceReasons, ...selection.reasons])];
    if (!source.complete) reasons.push("source_incomplete");
    const snapshot: ConversationSnapshotV1 = {
      schemaVersion: CONVERSATION_SNAPSHOT_SCHEMA_V1,
      policyVersion: input.policyVersion,
      agentId: input.agentId,
      scope: { ...input.scope },
      captureIdentity: { ...input.captureIdentity },
      accessDecision: { ...input.accessDecision },
      cutoff: { ...input.cutoff },
      capturedAt: source.capturedAt,
      selection: {
        mode: input.mode,
        maxMessages: input.maxMessages,
        maxContentBytes: input.maxContentBytes,
        sourceComplete: source.complete,
        availableMessageCount,
        selectedMessageCount: selection.selected.length,
        excludedMessageCount:
          availableMessageCount - selection.selected.length,
        selectedContentBytes: selection.selectedBytes,
        truncated: reasons.length > 0,
        truncationReasons: reasons,
      },
      messages: selection.selected,
      ...(input.trigger === undefined ? {} : { trigger: { ...input.trigger } }),
      ...(input.requests === undefined
        ? {}
        : { requests: input.requests.map((request) => ({ ...request })) }),
      ...(input.consumerId === undefined ? {} : { consumerId: input.consumerId }),
      ...(input.indexRange === undefined
        ? {}
        : { indexRange: { ...input.indexRange } }),
    };
    assertConversationSnapshotV1(snapshot);

    const canonicalBytes = canonicalJson(snapshot);
    const digest = sha256Digest(canonicalBytes);
    const content = this.#artifacts.put(
      CONVERSATION_ARTIFACT_KIND,
      canonicalBytes,
    );
    if (
      content.kind !== CONVERSATION_ARTIFACT_KIND ||
      content.digest !== digest ||
      content.uri !== `cas://sha256/${digest.slice("sha256:".length)}`
    ) {
      throw new Error("Conversation artifact store returned an invalid content reference");
    }
    const stored = this.#artifacts.read(digest, CONVERSATION_ARTIFACT_KIND);
    if (!Buffer.from(stored).equals(Buffer.from(canonicalBytes))) {
      throw new Error("Conversation artifact bytes do not match their canonical digest");
    }
    if (input.retentionClass !== undefined) {
      // The precondition above narrows the optional port without leaving an
      // unregistered object behind when retention was requested.
      const retention = this.#retention;
      if (retention === undefined) throw new Error("Conversation retention registry disappeared");
      const retained = retention.registerRetentionObject({
        objectUri: content.uri,
        digest,
        kind: content.kind,
        retentionClass: input.retentionClass,
      });
      if (
        retained.objectUri !== content.uri ||
        retained.digest !== digest ||
        retained.kind !== content.kind ||
        retained.retentionClass !== input.retentionClass ||
        retained.state !== "registered"
      ) {
        throw new Error("Conversation retention registration did not bind the snapshot");
      }
    }
    return { snapshot, canonicalBytes, digest, content };
  }
}
