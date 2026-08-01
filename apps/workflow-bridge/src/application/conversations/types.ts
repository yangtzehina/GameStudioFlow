import type { ContentRef, Sha256Digest } from "@gamestudioflow/protocol";

export const CONVERSATION_SNAPSHOT_SCHEMA_V1 =
  "gamestudioflow.conversation-snapshot.v1" as const;
export const CONVERSATION_EVENT_SCHEMA_V1 =
  "gamestudioflow.conversation-event.v1" as const;

export type ConversationSelectionMode =
  | "thread"
  | "coding_context"
  | "channel_tail"
  | "channel_range";

export interface ConversationScopeV1 {
  readonly provider: string;
  readonly channelId: string;
  readonly threadId?: string;
}

export interface ConversationCutoffV1 {
  /** Opaque provider cursor observed while the source snapshot was read. */
  readonly sourceCursor: string;
  readonly createdAt: string;
  readonly messageId: string;
}

export interface ConversationTriggerV1 {
  readonly messageId: string;
  readonly authorSubjectId: string;
  readonly createdAt: string;
}

export interface ConversationCaptureIdentityV1 {
  readonly provider: string;
  /** Stable authenticated bot/service subject; never a token or display name. */
  readonly subjectId: string;
}

export interface ConversationAccessDecisionV1 {
  readonly decision: "allowed";
  readonly policyId: string;
  readonly requesterSubjectId: string;
  readonly channelVisibility: "public" | "private" | "direct";
  readonly decidedAt: string;
}

/** Attachment facts only. URLs and attachment body bytes are forbidden. */
export interface ConversationAttachmentMetadataV1 {
  readonly attachmentId: string;
  readonly fileName?: string;
  readonly mediaType?: string;
  readonly sizeBytes?: number;
  readonly digest?: Sha256Digest;
}

/**
 * Provider-neutral message bytes returned by a ConversationSource.
 *
 * Attachments are references rather than ambient URLs. A source adapter must
 * resolve and digest any attachment it elects to expose before assembly.
 */
export interface ConversationSourceMessageV1 {
  readonly provider: string;
  readonly channelId: string;
  readonly threadId?: string;
  readonly messageId: string;
  readonly authorSubjectId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly sourceRevision?: string | number;
  readonly content?: string;
  readonly deletedAt?: string;
  readonly attachments: readonly ConversationAttachmentMetadataV1[];
}

export interface ConversationSnapshotMessageV1 {
  readonly messageId: string;
  readonly authorSubjectId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly threadId?: string;
  readonly sourceRevision?: string | number;
  readonly content?: string;
  readonly contentDigest: Sha256Digest;
  readonly deletedAt?: string;
  readonly attachments: readonly ConversationAttachmentMetadataV1[];
}

export type ConversationTruncationReason =
  | "message_limit"
  | "content_byte_limit"
  | "source_incomplete";

export interface ConversationSnapshotSelectionV1 {
  readonly mode: ConversationSelectionMode;
  readonly maxMessages: number;
  readonly maxContentBytes: number;
  readonly sourceComplete: boolean;
  readonly availableMessageCount: number;
  readonly selectedMessageCount: number;
  readonly excludedMessageCount: number;
  readonly selectedContentBytes: number;
  readonly truncated: boolean;
  readonly truncationReasons: readonly ConversationTruncationReason[];
}

export interface ConversationIndexRangeV1 {
  readonly fromExclusive: number;
  readonly toInclusive: number;
}

/** Immutable, canonical JSON document stored as one content-addressed blob. */
export interface ConversationSnapshotV1 {
  readonly schemaVersion: typeof CONVERSATION_SNAPSHOT_SCHEMA_V1;
  readonly policyVersion: string;
  readonly agentId: string;
  readonly scope: ConversationScopeV1;
  readonly captureIdentity: ConversationCaptureIdentityV1;
  readonly accessDecision: ConversationAccessDecisionV1;
  readonly cutoff: ConversationCutoffV1;
  readonly capturedAt: string;
  readonly selection: ConversationSnapshotSelectionV1;
  readonly messages: readonly ConversationSnapshotMessageV1[];
  readonly trigger?: ConversationTriggerV1;
  /** Ordered authorized wake requests represented by this frozen Run. */
  readonly requests?: readonly ConversationTriggerV1[];
  readonly consumerId?: string;
  readonly indexRange?: ConversationIndexRangeV1;
}

export interface ConversationContextArtifactV1 {
  readonly snapshot: ConversationSnapshotV1;
  readonly canonicalBytes: string;
  readonly digest: Sha256Digest;
  readonly content: ContentRef;
}

export type ConversationEventKind =
  | "message_created"
  | "message_updated"
  | "message_deleted"
  | "reaction_added"
  | "reaction_removed";

/**
 * Append-only index record. It intentionally contains no message body,
 * attachment URL, access token, display name, or arbitrary provider payload.
 */
export interface ConversationEventMetadataV1 {
  readonly schemaVersion: typeof CONVERSATION_EVENT_SCHEMA_V1;
  readonly eventId: string;
  readonly kind: ConversationEventKind;
  readonly provider: string;
  readonly channelId: string;
  readonly threadId?: string;
  readonly messageId: string;
  readonly authorSubjectId: string;
  readonly sourceCursor: string;
  readonly sourceCreatedAt: string;
  readonly sourceUpdatedAt: string;
  readonly observedAt: string;
  readonly contentDigest?: Sha256Digest;
  readonly attachmentCount: number;
}

export interface IndexedConversationEventV1
  extends ConversationEventMetadataV1 {
  readonly sequence: number;
  readonly eventDigest: Sha256Digest;
  readonly indexedAt: string;
}

export interface ConversationAppendReceiptV1 {
  readonly event: IndexedConversationEventV1;
  readonly duplicate: boolean;
}

export interface ConversationAgentChannelStateV1 {
  readonly agentId: string;
  readonly provider: string;
  readonly channelId: string;
  readonly sourceCursor: string;
  readonly indexedThroughSequence: number;
  readonly updatedAt: string;
}

export interface ConversationConsumerCursorV1 {
  readonly consumerId: string;
  readonly provider: string;
  readonly channelId: string;
  readonly offeredSequence: number;
  readonly committedSequence: number;
  readonly updatedAt: string;
}

export interface ConversationParticipationLeaseV1 {
  readonly leaseId: string;
  readonly agentId: string;
  readonly provider: string;
  readonly channelId: string;
  readonly threadId: string;
  readonly holderId: string;
  readonly acquiredAt: string;
  readonly renewedAt: string;
  readonly expiresAt: string;
}

export type ConversationRetentionClass = "transient_7d" | "audit_90d";

export interface ConversationRetentionObjectV1 {
  readonly objectUri: string;
  readonly digest: Sha256Digest;
  readonly kind: string;
  readonly retentionClass: ConversationRetentionClass;
  readonly registeredAt: string;
  readonly expiresAt: string;
  readonly state: "registered" | "deleted";
  readonly deletedAt?: string;
  /** Omitted by legacy/in-memory ports; durable registries always return it. */
  readonly deletionFailureCount?: number;
  readonly lastDeletionAttemptAt?: string;
  readonly nextDeletionAttemptAt?: string;
}

export interface ConversationSummaryTargetV1 {
  readonly agentId: string;
  readonly consumerId: string;
  readonly provider: string;
  readonly channelId: string;
}

export interface ConversationSummaryPlanV1
  extends ConversationSummaryTargetV1 {
  readonly planId: Sha256Digest;
  readonly fromExclusive: number;
  readonly toInclusive: number;
  readonly eventCount: number;
  readonly createdAt: string;
}
