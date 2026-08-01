import type {
  ContentRef,
  JsonValue,
  Sha256Digest,
} from "@gamestudioflow/protocol";

import type {
  ConversationAccessDecisionV1,
  ConversationAgentChannelStateV1,
  ConversationAppendReceiptV1,
  ConversationCaptureIdentityV1,
  ConversationContextArtifactV1,
  ConversationConsumerCursorV1,
  ConversationCutoffV1,
  ConversationEventMetadataV1,
  ConversationIndexRangeV1,
  ConversationParticipationLeaseV1,
  ConversationRetentionClass,
  ConversationRetentionObjectV1,
  ConversationScopeV1,
  ConversationSelectionMode,
  ConversationSourceMessageV1,
  ConversationSummaryPlanV1,
  ConversationSummaryTargetV1,
  ConversationSnapshotV1,
  ConversationTriggerV1,
  ConversationTruncationReason,
  IndexedConversationEventV1,
} from "./types.js";

export interface ReadConversationSourceInputV1 {
  readonly scope: ConversationScopeV1;
  readonly cutoff: ConversationCutoffV1;
  readonly mode: ConversationSelectionMode;
  /** A source may use these as query bounds; the assembler enforces them again. */
  readonly suggestedMaxMessages: number;
  readonly suggestedMaxContentBytes: number;
  /** Messages that an adapter must retain before applying its own bounds. */
  readonly mandatoryMessageIds?: readonly string[];
  readonly indexRange?: ConversationIndexRangeV1;
}

export interface ReadConversationSourceResultV1 {
  /** True only when every provider page in the requested source window was read. */
  readonly complete: boolean;
  readonly capturedAt: string;
  readonly sourceCursor: string;
  readonly messages: readonly ConversationSourceMessageV1[];
  /** Candidate count before an adapter applies its own bounded sub-policies. */
  readonly availableMessageCount?: number;
  /** Explicit adapter-level truncation merged into the frozen snapshot. */
  readonly truncationReasons?: readonly ConversationTruncationReason[];
}

export interface ConversationSourcePort {
  read(
    input: ReadConversationSourceInputV1,
  ): Promise<ReadConversationSourceResultV1>;
}

export interface ConversationArtifactStorePort {
  put(
    kind: string,
    content: string | Uint8Array,
    options?: { readonly logicalId?: string; readonly revision?: string | number },
  ): ContentRef;
  read(digest: Sha256Digest, kind?: string): Uint8Array;
}

export interface ConversationIndexPort {
  appendEvent(event: ConversationEventMetadataV1): ConversationAppendReceiptV1;
  listEventsAfter(
    provider: string,
    channelId: string,
    sequence: number,
    limit?: number,
  ): readonly IndexedConversationEventV1[];
  latestMessageEvent(
    provider: string,
    channelId: string,
    messageId: string,
    beforeSequence?: number,
  ): IndexedConversationEventV1 | undefined;
  latestSequence(provider: string, channelId: string): number;

  agentChannelState(
    agentId: string,
    provider: string,
    channelId: string,
  ): ConversationAgentChannelStateV1 | undefined;
  advanceAgentChannelState(input: {
    readonly agentId: string;
    readonly provider: string;
    readonly channelId: string;
    readonly sourceCursor: string;
    readonly indexedThroughSequence: number;
  }): ConversationAgentChannelStateV1;

  consumerCursor(
    consumerId: string,
    provider: string,
    channelId: string,
  ): ConversationConsumerCursorV1;
  offerConsumerCursor(
    consumerId: string,
    provider: string,
    channelId: string,
    sequence: number,
  ): ConversationConsumerCursorV1;
  pendingConsumerOfferSequences(
    consumerId: string,
    provider: string,
    channelId: string,
  ): readonly number[];
  consumerOfferState(
    consumerId: string,
    provider: string,
    channelId: string,
    sequence: number,
  ): "offered" | "committed" | undefined;
  /**
   * Commits through an exact, durably-recorded offer. Earlier offers form the
   * same acknowledged prefix; a non-offer sequence is always rejected.
   */
  commitConsumerOffer(
    consumerId: string,
    provider: string,
    channelId: string,
    sequence: number,
  ): ConversationConsumerCursorV1;
  commitConsumerCursor(
    consumerId: string,
    provider: string,
    channelId: string,
    sequence: number,
  ): ConversationConsumerCursorV1;

  acquireParticipationLease(input: {
    readonly agentId: string;
    readonly provider: string;
    readonly channelId: string;
    readonly threadId: string;
    readonly holderId: string;
  }): ConversationParticipationLeaseV1 | undefined;
  activeParticipationLease(
    agentId: string,
    provider: string,
    channelId: string,
    threadId: string,
  ): ConversationParticipationLeaseV1 | undefined;
  renewParticipationLease(input: {
    readonly leaseId: string;
    readonly agentId: string;
    readonly provider: string;
    readonly channelId: string;
    readonly threadId: string;
    readonly holderId: string;
  }): ConversationParticipationLeaseV1;
  releaseParticipationLease(input: {
    readonly leaseId: string;
    readonly agentId: string;
    readonly provider: string;
    readonly channelId: string;
    readonly threadId: string;
    readonly holderId: string;
  }): boolean;
}

export interface AssembleConversationContextInputV1 {
  readonly policyVersion: string;
  readonly agentId: string;
  readonly scope: ConversationScopeV1;
  readonly captureIdentity: ConversationCaptureIdentityV1;
  readonly accessDecision: ConversationAccessDecisionV1;
  readonly cutoff: ConversationCutoffV1;
  readonly mode: ConversationSelectionMode;
  readonly maxMessages: number;
  readonly maxContentBytes: number;
  readonly requireComplete: boolean;
  readonly trigger?: ConversationTriggerV1;
  /** Authorized wake requests in durable delivery order. */
  readonly requests?: readonly ConversationTriggerV1[];
  readonly consumerId?: string;
  readonly indexRange?: ConversationIndexRangeV1;
  readonly retentionClass?: ConversationRetentionClass;
}

export interface ConversationContextAssemblerPort {
  assemble(
    input: AssembleConversationContextInputV1,
  ): Promise<ConversationContextArtifactV1>;
  /** Re-read the frozen selection and prove its included revisions are current. */
  verifyCurrent?(
    content: ContentRef,
  ): Promise<ConversationSnapshotV1>;
  renewRetention?(
    content: ContentRef,
    retentionClass: ConversationRetentionClass,
  ): ConversationRetentionObjectV1;
}

export type ConversationAttentionDecisionV1 =
  | Readonly<{ action: "ignore"; reason: "unauthorized" | "self_event" }>
  | Readonly<{ action: "index_only"; reason: "ambient_message" }>
  | Readonly<{
      action: "wake";
      reason: "direct_mention" | "active_participation";
    }>;

export interface ConversationAttentionInputV1 {
  readonly agentId: string;
  readonly provider: string;
  readonly channelId: string;
  readonly threadId: string;
  readonly actorSubjectId: string;
  readonly authorized: boolean;
  readonly actorIsAgent: boolean;
  readonly addressedToAgent: boolean;
  readonly continuesAgentThread: boolean;
}

export interface ConversationAttentionPort {
  decide(
    input: ConversationAttentionInputV1,
  ): Promise<ConversationAttentionDecisionV1>;
}

export interface TextAgentRuntimeInputV1 {
  readonly requestId: string;
  readonly agentId: string;
  readonly instruction: string;
  readonly context: ConversationContextArtifactV1;
  readonly deadlineAt: string;
  readonly metadata?: Readonly<Record<string, JsonValue>>;
}

export interface TextAgentRuntimeResultV1 {
  readonly requestId: string;
  readonly text: string;
  readonly producedAt: string;
  readonly metadata?: Readonly<Record<string, JsonValue>>;
}

/** Text-only runtime: no repository, shell, approval, or promotion capability. */
export interface TextAgentRuntimePort {
  readonly enabled: boolean;
  run(input: TextAgentRuntimeInputV1): Promise<TextAgentRuntimeResultV1>;
}

export interface ConversationRetentionRegistryPort {
  registerRetentionObject(input: {
    readonly objectUri: string;
    readonly digest: Sha256Digest;
    readonly kind: string;
    readonly retentionClass: ConversationRetentionClass;
  }): ConversationRetentionObjectV1;
  listExpiredRetentionObjects(
    beforeOrAt: string,
    limit?: number,
  ): readonly ConversationRetentionObjectV1[];
  markRetentionObjectDeleted(
    objectUri: string,
    digest: Sha256Digest,
  ): ConversationRetentionObjectV1;
}

/** Registry mutations required by the retention sweeper, not by assemblers. */
export interface ConversationRetentionSweepRegistryPort
  extends ConversationRetentionRegistryPort {
  deferRetentionObjectDeletion(
    objectUri: string,
    digest: Sha256Digest,
  ): ConversationRetentionObjectV1;
}

export interface ConversationRetentionObjectDeleterPort {
  /** False means the explicitly registered object was already absent. */
  deleteObject(object: ConversationRetentionObjectV1): Promise<boolean>;
}

export interface ConversationSummaryPlannerPort {
  plan(
    target: ConversationSummaryTargetV1,
    maximumEvents?: number,
  ): ConversationSummaryPlanV1 | undefined;
  commit(plan: ConversationSummaryPlanV1): ConversationConsumerCursorV1;
}

export interface ConversationSummaryQueuePort {
  enqueue(plan: ConversationSummaryPlanV1): Promise<void>;
}
