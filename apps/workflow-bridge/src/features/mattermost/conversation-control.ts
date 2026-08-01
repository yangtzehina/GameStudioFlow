import { sha256Digest } from "@gamestudioflow/protocol";

import type { FrozenConversationContext } from "../../application/agent-runs/contracts.js";
import type {
  ConversationAttentionDecisionV1,
  ConversationAttentionPort,
  ConversationContextAssemblerPort,
  ConversationIndexPort,
} from "../../application/conversations/contracts.js";
import {
  CONVERSATION_EVENT_SCHEMA_V1,
  type ConversationAppendReceiptV1,
  type ConversationEventMetadataV1,
  type ConversationParticipationLeaseV1,
} from "../../application/conversations/types.js";
import { hasExactMattermostMention } from "./command-parser.js";
import type {
  MattermostPost,
  MattermostPostEvent,
} from "./client.js";

const PROVIDER = "mattermost" as const;
export const CODING_CONVERSATION_POLICY_VERSION =
  "mattermost-coding-context-v1" as const;

export type MattermostConversationEventOrigin = "live" | "backfill";

export type MattermostConversationIngress =
  | Readonly<{ action: "outside_allowlist" }>
  | Readonly<{
      action: "indexed";
      attention: Exclude<ConversationAttentionDecisionV1, { action: "wake" }>;
      receipt: ConversationAppendReceiptV1;
      threadId: string;
      consumerId: string;
      contextChanged: boolean;
    }>
  | Readonly<{
      action: "wake";
      reason: "direct_mention" | "active_participation";
      receipt: ConversationAppendReceiptV1;
      threadId: string;
      consumerId: string;
      post: MattermostPost;
      contextChanged: boolean;
      /** Ordered authorized wake requests merged into this delivery. */
      requestPosts?: readonly MattermostPost[];
      /** Provider-position cutoff may differ from the last local wake. */
      cutoff?: Readonly<{
        post: MattermostPost;
        event: ConversationAppendReceiptV1["event"];
      }>;
      /** Exact durable offer endpoint acknowledged by the outbox. */
      commitThroughSequence?: number;
    }>;

export interface MattermostPendingConversationWake {
  readonly consumerId: string;
  readonly threadId: string;
  readonly channelId: string;
  readonly messageId: string;
  readonly sequence: number;
  readonly requests: readonly Readonly<{
    messageId: string;
    sequence: number;
  }>[];
  readonly cutoffMessageId: string;
  readonly invalidatedBy?: "edit" | "delete" | "attachment";
}

export class MattermostPendingRevisionConflictError extends Error {
  constructor() {
    super("Pending Mattermost wake was edited or deleted after it was offered");
    this.name = "MattermostPendingRevisionConflictError";
  }
}

export interface MattermostConversationControlOptions {
  readonly agentId: string;
  readonly botUsername: string;
  readonly botUserId: string;
  readonly baseConsumerId: string;
  readonly allowedUserIds: ReadonlySet<string>;
  readonly allowedChannelIds: ReadonlySet<string>;
  readonly channelVisibility: (
    channelId: string,
  ) => Promise<"public" | "private" | "direct">;
  /**
   * Optional synchronously cached membership proof used only by ingestion.
   * When provided, a cache miss is fail-closed instead of adding REST calls to
   * the globally ordered event queue. Snapshot capture always revalidates via
   * `channelVisibility` above.
   */
  readonly indexedChannelVisibility?: (
    channelId: string,
  ) => "public" | "private" | "direct" | undefined;
  readonly policyVersion?: string;
  readonly now?: () => Date;
}

function canonicalTimestamp(milliseconds: number): string {
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) {
    throw new Error("Mattermost timestamp must be a non-negative integer");
  }
  return new Date(milliseconds).toISOString();
}

function threadId(post: MattermostPost): string {
  return post.root_id === "" ? post.id : post.root_id;
}

function eventRevision(post: MattermostPost): number {
  return Math.max(post.create_at, post.edit_at ?? 0, post.delete_at ?? 0);
}

function compareMattermostCursor(left: string, right: string): number {
  const parse = (value: string): readonly [number, string] => {
    const separator = value.indexOf(":");
    const revision = Number(value.slice(0, separator));
    const postId = value.slice(separator + 1);
    if (
      separator < 1 ||
      !Number.isSafeInteger(revision) ||
      revision < 0 ||
      postId === ""
    ) {
      throw new Error("Mattermost source cursor is invalid");
    }
    return [revision, postId];
  };
  const [leftRevision, leftPostId] = parse(left);
  const [rightRevision, rightPostId] = parse(right);
  return leftRevision - rightRevision || leftPostId.localeCompare(rightPostId);
}

function eventMetadata(
  event: MattermostPostEvent,
  observedAt: string,
): ConversationEventMetadataV1 {
  const post = event.post;
  const revision = eventRevision(post);
  const kind = event.event === "posted"
    ? "message_created"
    : event.event === "post_edited"
      ? "message_updated"
      : "message_deleted";
  return {
    schemaVersion: CONVERSATION_EVENT_SCHEMA_V1,
    eventId: `${event.event}:${post.id}:${revision}`,
    kind,
    provider: PROVIDER,
    channelId: post.channel_id,
    threadId: threadId(post),
    messageId: post.id,
    authorSubjectId: post.user_id,
    sourceCursor: `${revision}:${post.id}`,
    sourceCreatedAt: canonicalTimestamp(post.create_at),
    sourceUpdatedAt: canonicalTimestamp(revision),
    observedAt,
    ...(event.event === "post_deleted"
      ? {}
      : { contentDigest: sha256Digest(post.message) }),
    attachmentCount: Math.max(
      post.file_ids?.length ?? 0,
      post.files?.length ?? 0,
    ),
  };
}

/**
 * Visibility, delivery bookkeeping, attention and Context capture are kept
 * separate. This class never stores message bodies and never hands a Bot token
 * to an Agent runtime.
 */
export class MattermostConversationControlPlane {
  readonly #index: ConversationIndexPort;
  readonly #assembler: ConversationContextAssemblerPort;
  readonly #attention: ConversationAttentionPort;
  readonly #options: MattermostConversationControlOptions;
  readonly #policyVersion: string;
  readonly #now: () => Date;

  constructor(
    index: ConversationIndexPort,
    assembler: ConversationContextAssemblerPort,
    attention: ConversationAttentionPort,
    options: MattermostConversationControlOptions,
  ) {
    this.#index = index;
    this.#assembler = assembler;
    this.#attention = attention;
    this.#options = options;
    this.#policyVersion = options.policyVersion ??
      CODING_CONVERSATION_POLICY_VERSION;
    this.#now = options.now ?? (() => new Date());
  }

  async ingest(
    event: MattermostPostEvent,
    origin: MattermostConversationEventOrigin,
  ): Promise<MattermostConversationIngress> {
    const post = event.post;
    if (!this.#options.allowedChannelIds.has(post.channel_id)) {
      return { action: "outside_allowlist" };
    }
    // Production ingestion uses a startup/readiness-refreshed membership
    // cache so an ambient message cannot add two serialized REST round trips.
    // Tests and alternative adapters may omit the cache and use the
    // authoritative check directly.
    if (this.#options.indexedChannelVisibility !== undefined) {
      if (
        this.#options.indexedChannelVisibility(post.channel_id) === undefined
      ) {
        throw new Error(
          "Mattermost channel membership is not currently authorized",
        );
      }
    } else {
      await this.#options.channelVisibility(post.channel_id);
    }
    const observedAt = this.#timestamp();
    const metadata = eventMetadata(event, observedAt);
    const previous = this.#index.latestMessageEvent(
      PROVIDER,
      post.channel_id,
      post.id,
    );
    const receipt = this.#index.appendEvent(metadata);
    // Mattermost can emit post_edited for root bookkeeping (for example reply
    // count changes). Only bytes visible to a future Snapshot are material.
    const contextChanged = !receipt.duplicate && (
      previous === undefined ||
      previous.threadId !== metadata.threadId ||
      previous.authorSubjectId !== metadata.authorSubjectId ||
      previous.sourceCreatedAt !== metadata.sourceCreatedAt ||
      previous.sourceUpdatedAt !== metadata.sourceUpdatedAt ||
      previous.contentDigest !== metadata.contentDigest ||
      previous.attachmentCount !== metadata.attachmentCount ||
      // The metadata index intentionally stores no attachment details. Treat
      // every provider revision of an attached post as material so replacing
      // one file with another cannot evade the freshness fence merely because
      // the attachment count stayed constant.
      (event.event !== "posted" &&
        (previous.attachmentCount > 0 || metadata.attachmentCount > 0)) ||
      (previous.kind === "message_deleted") !==
        (metadata.kind === "message_deleted")
    );
    const currentState = this.#index.agentChannelState(
      this.#options.agentId,
      PROVIDER,
      post.channel_id,
    );
    // REST overlap and initial backfill intentionally replay old revisions.
    // Track the newest provider cursor independently from the local append
    // sequence, and never ask the durable state to move backwards on replay.
    if (
      currentState === undefined ||
      receipt.event.sequence >= currentState.indexedThroughSequence
    ) {
      this.#index.advanceAgentChannelState({
        agentId: this.#options.agentId,
        provider: PROVIDER,
        channelId: post.channel_id,
        sourceCursor: currentState === undefined ||
            compareMattermostCursor(
              receipt.event.sourceCursor,
              currentState.sourceCursor,
            ) > 0
          ? receipt.event.sourceCursor
          : currentState.sourceCursor,
        indexedThroughSequence: receipt.event.sequence,
      });
    }
    const rootId = threadId(post);
    const consumerId = this.consumerId(rootId);
    const lease = this.#index.activeParticipationLease(
      this.#options.agentId,
      PROVIDER,
      post.channel_id,
      rootId,
    );
    const authorized = this.#options.allowedUserIds.has(post.user_id);
    const actorIsAgent = post.user_id === this.#options.botUserId;
    const addressedToAgent = event.event !== "post_deleted" &&
      hasExactMattermostMention(post.message, this.#options.botUsername);
    const attention = origin === "backfill"
      ? { action: "index_only", reason: "ambient_message" } as const
      : await this.#attention.decide({
          agentId: this.#options.agentId,
          provider: PROVIDER,
          channelId: post.channel_id,
          threadId: rootId,
          actorSubjectId: post.user_id,
          authorized,
          actorIsAgent,
          addressedToAgent,
          continuesAgentThread: post.root_id !== "" && lease !== undefined,
        });

    if (attention.action !== "wake" || event.event !== "posted") {
      return {
        action: "indexed",
        attention: attention.action === "wake"
          ? { action: "index_only", reason: "ambient_message" }
          : attention,
        receipt,
        threadId: rootId,
        consumerId,
        contextChanged,
      };
    }

    // Authorized activity keeps an already-participating Thread alive for a
    // fresh TTL; a direct mention creates the lease when one does not exist.
    if (addressedToAgent || attention.reason === "active_participation") {
      this.#renewOrAcquireLease(post.channel_id, rootId);
    }
    return {
      action: "wake",
      reason: attention.reason,
      receipt,
      threadId: rootId,
      consumerId,
      post,
      contextChanged,
    };
  }

  offer(ingress: Extract<MattermostConversationIngress, { action: "wake" }>): void {
    this.#index.offerConsumerCursor(
      ingress.consumerId,
      PROVIDER,
      ingress.post.channel_id,
      ingress.receipt.event.sequence,
    );
  }

  async capture(
    ingress: Extract<MattermostConversationIngress, { action: "wake" }>,
  ): Promise<FrozenConversationContext> {
    const post = ingress.post;
    const requestPosts = ingress.requestPosts ?? [post];
    if (requestPosts.some((request) =>
      Math.max(
        request.file_ids?.length ?? 0,
        request.files?.length ?? 0,
      ) > 0
    )) {
      throw new Error(
        "Attachment content is not supported by the coding Agent; restate the request as text",
      );
    }
    const cutoffPost = ingress.cutoff?.post ?? post;
    const cutoffEvent = ingress.cutoff?.event ?? ingress.receipt.event;
    const capturedAt = this.#timestamp();
    const artifact = await this.#assembler.assemble({
      policyVersion: this.#policyVersion,
      agentId: this.#options.agentId,
      scope: {
        provider: PROVIDER,
        channelId: post.channel_id,
        threadId: ingress.threadId,
      },
      captureIdentity: {
        provider: PROVIDER,
        subjectId: this.#options.botUserId,
      },
      accessDecision: {
        decision: "allowed",
        policyId: "mattermost-membership-and-allowlist-v1",
        requesterSubjectId: post.user_id,
        channelVisibility: await this.#options.channelVisibility(post.channel_id),
        decidedAt: capturedAt,
      },
      cutoff: {
        sourceCursor: cutoffEvent.sourceCursor,
        createdAt: cutoffEvent.sourceCreatedAt,
        messageId: cutoffPost.id,
      },
      mode: "coding_context",
      maxMessages: 250,
      maxContentBytes: 80 * 1_024,
      requireComplete: true,
      trigger: {
        messageId: post.id,
        authorSubjectId: post.user_id,
        createdAt: ingress.receipt.event.sourceCreatedAt,
      },
      requests: requestPosts.map((request) => ({
        messageId: request.id,
        authorSubjectId: request.user_id,
        createdAt: canonicalTimestamp(request.create_at),
      })),
      consumerId: ingress.consumerId,
      retentionClass: "audit_90d",
    });
    return {
      artifact: artifact.content,
      agentId: this.#options.agentId,
      provider: PROVIDER,
      channelId: post.channel_id,
      threadId: ingress.threadId,
      triggerPostId: post.id,
      requestPostIds: requestPosts.map((request) => request.id),
      actorUserId: post.user_id,
      cutoff: cutoffEvent.sourceCursor,
      policyVersion: this.#policyVersion,
    };
  }

  async verifyCurrent(
    frozen: FrozenConversationContext,
  ): Promise<void> {
    if (this.#assembler.verifyCurrent === undefined) {
      throw new Error("Conversation freshness verifier is unavailable");
    }
    if (
      frozen.agentId !== this.#options.agentId ||
      frozen.provider !== PROVIDER ||
      !this.#options.allowedChannelIds.has(frozen.channelId)
    ) {
      throw new Error("Frozen conversation does not belong to this Agent");
    }
    // Membership and visibility are authoritative at the time of promotion;
    // the cached ingestion proof is intentionally insufficient here.
    await this.#options.channelVisibility(frozen.channelId);
    const snapshot = await this.#assembler.verifyCurrent(frozen.artifact);
    if (
      snapshot.agentId !== frozen.agentId ||
      snapshot.scope.provider !== frozen.provider ||
      snapshot.scope.channelId !== frozen.channelId ||
      snapshot.scope.threadId !== frozen.threadId ||
      snapshot.trigger?.messageId !== frozen.triggerPostId ||
      snapshot.trigger?.authorSubjectId !== frozen.actorUserId ||
      (frozen.requestPostIds !== undefined &&
        JSON.stringify(snapshot.requests?.map((request) => request.messageId)) !==
          JSON.stringify(frozen.requestPostIds)) ||
      snapshot.cutoff.sourceCursor !== frozen.cutoff ||
      snapshot.policyVersion !== frozen.policyVersion
    ) {
      throw new Error("Frozen conversation provenance does not match its binding");
    }
  }

  renewRetention(frozen: FrozenConversationContext): void {
    if (this.#assembler.renewRetention === undefined) {
      throw new Error("Conversation retention renewal is unavailable");
    }
    this.#assembler.renewRetention(frozen.artifact, "audit_90d");
  }

  commit(ingress: Extract<MattermostConversationIngress, { action: "wake" }>): void {
    this.commitCursor({
      consumerId: ingress.consumerId,
      provider: PROVIDER,
      channelId: ingress.post.channel_id,
      sequence: ingress.commitThroughSequence ?? ingress.receipt.event.sequence,
    });
  }

  commitCursor(input: {
    readonly consumerId: string;
    readonly provider: string;
    readonly channelId: string;
    readonly sequence: number;
  }): void {
    if (input.provider !== PROVIDER) {
      throw new Error("Mattermost control plane cannot commit another provider");
    }
    this.#index.commitConsumerOffer(
      input.consumerId,
      input.provider,
      input.channelId,
      input.sequence,
    );
  }

  pending(
    channelId: string,
    rootId: string,
    afterConsumedSequence = 0,
  ): MattermostPendingConversationWake | undefined {
    if (
      !Number.isSafeInteger(afterConsumedSequence) ||
      afterConsumedSequence < 0
    ) {
      throw new Error(
        "Conversation consumed sequence must be a non-negative safe integer",
      );
    }
    const consumerId = this.consumerId(rootId);
    const cursor = this.#index.consumerCursor(
      consumerId,
      PROVIDER,
      channelId,
    );
    if (afterConsumedSequence > cursor.offeredSequence) {
      throw new Error(
        "Conversation consumed sequence exceeds its offered watermark",
      );
    }
    if (cursor.offeredSequence === cursor.committedSequence) return undefined;
    const consumedFloor = Math.max(
      cursor.committedSequence,
      afterConsumedSequence,
    );
    const durablePendingOffers = this.#index.pendingConsumerOfferSequences(
      consumerId,
      PROVIDER,
      channelId,
    );
    if (durablePendingOffers.length === 0) {
      throw new Error("Conversation offered cursor has no durable wake offer");
    }
    const offeredSequences = durablePendingOffers.filter(
      (sequence) => sequence > consumedFloor,
    );
    // A reply may still be awaiting remote confirmation even though every
    // durable offer in its prefix has already been bound to a Run. That is a
    // transport-recovery concern, not permission to execute the request again.
    if (offeredSequences.length === 0) return undefined;
    const offered = new Set(offeredSequences);
    let after = cursor.committedSequence;
    const wakeEvents: ConversationAppendReceiptV1["event"][] = [];
    const revisions = new Map<
      string,
      ConversationAppendReceiptV1["event"][]
    >();
    const scanThrough = this.#index.latestSequence(PROVIDER, channelId);
    for (;;) {
      const page = this.#index.listEventsAfter(PROVIDER, channelId, after, 1_000)
        .filter((event) => event.sequence <= scanThrough);
      for (const event of page) {
        if (event.threadId !== rootId) continue;
        if (offered.has(event.sequence)) wakeEvents.push(event);
        const history = revisions.get(event.messageId) ?? [];
        history.push(event);
        revisions.set(event.messageId, history);
      }
      const last = page.at(-1);
      if (last === undefined || last.sequence >= scanThrough) break;
      if (last.sequence <= after) {
        throw new Error("Conversation pending cursor scan did not advance");
      }
      after = last.sequence;
    }
    if (wakeEvents.length !== offeredSequences.length) {
      throw new Error("Conversation durable wake offer is missing its event");
    }
    const valid: ConversationAppendReceiptV1["event"][] = [];
    let selected: ConversationAppendReceiptV1["event"] | undefined;
    let invalidatedBy: MattermostPendingConversationWake["invalidatedBy"];
    for (const offeredEvent of wakeEvents) {
      if (offeredEvent.kind !== "message_created") {
        throw new Error("Conversation wake offer is not a created message");
      }
      const later = revisions.get(offeredEvent.messageId)?.filter(
        (event) => event.sequence > offeredEvent.sequence,
      ) ?? [];
      const material = later.find((event) =>
        event.kind === "message_deleted" ||
        event.contentDigest !== offeredEvent.contentDigest ||
        event.attachmentCount !== offeredEvent.attachmentCount
      );
      const reason = offeredEvent.attachmentCount > 0
        ? "attachment" as const
        : material?.kind === "message_deleted"
          ? "delete" as const
          : material === undefined
            ? undefined
            : "edit" as const;
      if (reason !== undefined) {
        // Preserve every earlier valid wake. Commit/dead-letter only the first
        // invalid boundary after those have been merged into their own Run.
        if (valid.length === 0) {
          selected = offeredEvent;
          invalidatedBy = reason;
        }
        break;
      }
      valid.push(offeredEvent);
      selected = offeredEvent;
    }
    if (selected === undefined) {
      throw new Error("Conversation offered cursor has no pending wake event");
    }
    const requests = invalidatedBy === undefined
      ? valid
      : [selected];
    const cutoff = requests.reduce((latest, event) => {
      const created = Date.parse(event.sourceCreatedAt);
      const latestCreated = Date.parse(latest.sourceCreatedAt);
      return created > latestCreated ||
          (created === latestCreated &&
            event.messageId.localeCompare(latest.messageId) > 0)
        ? event
        : latest;
    });
    return {
      consumerId,
      threadId: rootId,
      channelId,
      messageId: selected.messageId,
      sequence: selected.sequence,
      requests: requests.map((event) => ({
        messageId: event.messageId,
        sequence: event.sequence,
      })),
      cutoffMessageId: cutoff.messageId,
      ...(invalidatedBy === undefined ? {} : { invalidatedBy }),
    };
  }

  resumePending(
    pending: MattermostPendingConversationWake,
    posts: readonly MattermostPost[],
  ): Extract<MattermostConversationIngress, { action: "wake" }> {
    const byId = new Map(posts.map((post) => [post.id, post] as const));
    if (byId.size !== posts.length || byId.size !== pending.requests.length) {
      throw new Error("Mattermost pending wake posts do not match its offers");
    }
    const post = byId.get(pending.messageId);
    const cutoffPost = byId.get(pending.cutoffMessageId);
    if (post === undefined || cutoffPost === undefined) {
      throw new Error("Mattermost pending wake is missing its primary or cutoff post");
    }
    if (
      post.id !== pending.messageId ||
      post.channel_id !== pending.channelId ||
      threadId(post) !== pending.threadId
    ) {
      throw new Error("Mattermost pending wake post does not match its cursor");
    }
    if (pending.invalidatedBy !== undefined) {
      throw new MattermostPendingRevisionConflictError();
    }
    const resolved = pending.requests.map((request) => {
      const [event] = this.#index.listEventsAfter(
        PROVIDER,
        pending.channelId,
        request.sequence - 1,
        1,
      );
      const requestPost = byId.get(request.messageId);
      if (
        event === undefined ||
        requestPost === undefined ||
        event.sequence !== request.sequence ||
        event.messageId !== request.messageId
      ) {
        throw new Error("Mattermost pending wake event is no longer available");
      }
      if (
        event.sourceCursor !== `${eventRevision(requestPost)}:${requestPost.id}` ||
        event.contentDigest !== sha256Digest(requestPost.message) ||
        event.attachmentCount !== Math.max(
          requestPost.file_ids?.length ?? 0,
          requestPost.files?.length ?? 0,
        ) ||
        (requestPost.delete_at ?? 0) > 0
      ) {
        throw new MattermostPendingRevisionConflictError();
      }
      return { event, post: requestPost };
    });
    const primary = resolved.find((item) => item.event.sequence === pending.sequence);
    const cutoff = resolved.find((item) =>
      item.post.id === pending.cutoffMessageId
    );
    if (primary === undefined || cutoff === undefined) {
      throw new Error("Mattermost pending wake delivery is internally inconsistent");
    }
    return {
      action: "wake",
      reason: "active_participation",
      receipt: { event: primary.event, duplicate: true },
      threadId: pending.threadId,
      consumerId: pending.consumerId,
      post,
      requestPosts: resolved.map((item) => item.post),
      cutoff,
      commitThroughSequence: pending.sequence,
      contextChanged: false,
    };
  }

  releaseThread(channelId: string, rootId: string): boolean {
    const lease = this.#index.activeParticipationLease(
      this.#options.agentId,
      PROVIDER,
      channelId,
      rootId,
    );
    if (lease === undefined) return false;
    return this.#index.releaseParticipationLease({
      leaseId: lease.leaseId,
      agentId: lease.agentId,
      provider: lease.provider,
      channelId: lease.channelId,
      threadId: lease.threadId,
      holderId: lease.holderId,
    });
  }

  consumerId(rootId: string): string {
    return `${this.#options.baseConsumerId}:thread:${rootId}`;
  }

  #renewOrAcquireLease(
    channelId: string,
    rootId: string,
  ): ConversationParticipationLeaseV1 {
    const current = this.#index.activeParticipationLease(
      this.#options.agentId,
      PROVIDER,
      channelId,
      rootId,
    );
    if (current !== undefined) {
      return this.#index.renewParticipationLease({
        leaseId: current.leaseId,
        agentId: current.agentId,
        provider: current.provider,
        channelId: current.channelId,
        threadId: current.threadId,
        holderId: current.holderId,
      });
    }
    const acquired = this.#index.acquireParticipationLease({
      agentId: this.#options.agentId,
      provider: PROVIDER,
      channelId,
      threadId: rootId,
      holderId: this.#options.agentId,
    });
    if (acquired === undefined) {
      throw new Error("Mattermost participation lease is owned by another holder");
    }
    return acquired;
  }

  #timestamp(): string {
    const value = this.#now();
    if (!Number.isFinite(value.getTime())) throw new Error("now() returned an invalid date");
    return value.toISOString();
  }
}
