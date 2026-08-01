import type {
  ConversationAttachmentMetadataV1,
  ConversationSourceMessageV1,
  ConversationTruncationReason,
} from "../../application/conversations/types.js";
import type {
  ConversationSourcePort,
  ReadConversationSourceInputV1,
  ReadConversationSourceResultV1,
} from "../../application/conversations/contracts.js";

import { sha256Digest } from "@gamestudioflow/protocol";

import type {
  MattermostConversationClient,
  MattermostPost,
} from "./client.js";

const MATTERMOST_PROVIDER = "mattermost";
const CHANNEL_PAGE_SIZE = 200;

export const MATTERMOST_CODING_CONTEXT_POLICY = Object.freeze({
  threadMaxMessages: 200,
  threadMaxContentBytes: 60 * 1_024,
  channelMaxMessages: 50,
  channelMaxContentBytes: 20 * 1_024,
});

export interface MattermostConversationSourceOptions {
  readonly now?: () => Date;
}

export interface MattermostCodingConversationPolicy {
  readonly threadMaxMessages: number;
  readonly threadMaxContentBytes: number;
  readonly channelMaxMessages: number;
  readonly channelMaxContentBytes: number;
}

function requirePositiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
}

function parseCutoff(value: string): number {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new Error("Mattermost conversation cutoff must be canonical UTC time");
  }
  return parsed.getTime();
}

function comparePostPosition(left: MattermostPost, right: MattermostPost): number {
  return left.create_at - right.create_at || left.id.localeCompare(right.id);
}

function isAtOrBeforeCutoff(
  post: MattermostPost,
  cutoffAt: number,
  cutoffMessageId: string,
): boolean {
  return post.create_at < cutoffAt ||
    (post.create_at === cutoffAt && post.id.localeCompare(cutoffMessageId) <= 0);
}

function assertRevisionsAtOrBeforeCutoff(
  posts: readonly MattermostPost[],
  cutoffAt: number,
): void {
  for (const post of posts) {
    const revision = Math.max(
      post.create_at,
      post.edit_at ?? 0,
      post.delete_at ?? 0,
    );
    if (revision > cutoffAt) {
      throw new Error(
        `Mattermost post ${post.id} has a revision after the frozen cutoff`,
      );
    }
  }
}

function timestamp(milliseconds: number, name: string): string {
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) {
    throw new Error(`Mattermost ${name} must be a non-negative integer`);
  }
  return new Date(milliseconds).toISOString();
}

function safeAttachments(
  post: MattermostPost,
): readonly ConversationAttachmentMetadataV1[] {
  const metadataById = new Map(
    (post.files ?? []).map((file) => [file.id, file] as const),
  );
  const ids = new Set<string>([
    ...(post.file_ids ?? []),
    ...metadataById.keys(),
  ]);
  return [...ids].sort().map((attachmentId) => {
    const metadata = metadataById.get(attachmentId);
    return {
      attachmentId,
      ...(metadata?.name === undefined ? {} : { fileName: metadata.name }),
      ...(metadata?.mime_type === undefined
        ? {}
        : { mediaType: metadata.mime_type }),
      ...(metadata?.size === undefined ? {} : { sizeBytes: metadata.size }),
    };
  });
}

function sourceMessage(
  post: MattermostPost,
  threadId: string,
): ConversationSourceMessageV1 {
  const deleteAt = post.delete_at ?? 0;
  const updateAt = Math.max(post.create_at, post.edit_at ?? 0, deleteAt);
  return {
    provider: MATTERMOST_PROVIDER,
    channelId: post.channel_id,
    threadId,
    messageId: post.id,
    authorSubjectId: post.user_id,
    createdAt: timestamp(post.create_at, "post create_at"),
    updatedAt: timestamp(updateAt, "post update_at"),
    sourceRevision: updateAt,
    ...(deleteAt > 0
      ? { deletedAt: timestamp(deleteAt, "post delete_at") }
      : { content: post.message }),
    attachments: safeAttachments(post),
  };
}

function contentBytes(post: MattermostPost): number {
  return (post.delete_at ?? 0) > 0 ? 0 : Buffer.byteLength(post.message, "utf8");
}

interface MattermostPostStability {
  readonly id: string;
  readonly channelId: string;
  readonly authorId: string;
  readonly createAt: number;
  readonly updateAt: number;
  readonly deleteAt: number;
  readonly contentDigest: string;
  readonly attachmentDigest: string;
}

function postStability(post: MattermostPost): MattermostPostStability {
  const deleteAt = post.delete_at ?? 0;
  return {
    id: post.id,
    channelId: post.channel_id,
    authorId: post.user_id,
    createAt: post.create_at,
    updateAt: Math.max(post.create_at, post.edit_at ?? 0, deleteAt),
    deleteAt,
    contentDigest: sha256Digest(post.message),
    attachmentDigest: sha256Digest(safeAttachments(post)),
  };
}

function mattermostSourceCursor(post: MattermostPost): string {
  return `${Math.max(
    post.create_at,
    post.edit_at ?? 0,
    post.delete_at ?? 0,
  )}:${post.id}`;
}

function samePostStability(
  left: MattermostPost,
  right: MattermostPost,
): boolean {
  const leftStability = postStability(left);
  const rightStability = postStability(right);
  return Object.keys(leftStability).every((key) =>
    leftStability[key as keyof MattermostPostStability] ===
      rightStability[key as keyof MattermostPostStability]
  );
}

function samePostCollection(
  left: readonly MattermostPost[],
  right: readonly MattermostPost[],
): boolean {
  if (left.length !== right.length) return false;
  return left.every((post, index) => {
    const candidate = right[index];
    return candidate !== undefined && samePostStability(post, candidate);
  });
}

function sourceMessageBytes(message: ConversationSourceMessageV1): number {
  return message.content === undefined
    ? 0
    : Buffer.byteLength(message.content, "utf8");
}

function compareSourceMessagePosition(
  left: ConversationSourceMessageV1,
  right: ConversationSourceMessageV1,
): number {
  const time = Date.parse(left.createdAt) - Date.parse(right.createdAt);
  return time === 0 ? left.messageId.localeCompare(right.messageId) : time;
}

function selectRecentMessages(
  messages: readonly ConversationSourceMessageV1[],
  maximumMessages: number,
  maximumContentBytes: number,
  mandatoryIds: ReadonlySet<string> = new Set(),
): readonly ConversationSourceMessageV1[] {
  requirePositiveInteger(maximumMessages, "maximumMessages");
  requirePositiveInteger(maximumContentBytes, "maximumContentBytes");
  const ordered = [...messages].sort(compareSourceMessagePosition);
  const byId = new Map<string, ConversationSourceMessageV1>();
  for (const message of ordered) {
    if (byId.has(message.messageId)) {
      throw new Error(
        `Mattermost coding context repeats message ${message.messageId}`,
      );
    }
    byId.set(message.messageId, message);
  }
  const selectedIds = new Set<string>();
  let selectedBytes = 0;
  for (const messageId of mandatoryIds) {
    const message = byId.get(messageId);
    if (message === undefined) {
      throw new Error(
        `Mattermost coding context is missing mandatory message ${messageId}`,
      );
    }
    selectedIds.add(messageId);
    selectedBytes += sourceMessageBytes(message);
  }
  if (selectedIds.size > maximumMessages) {
    throw new Error("Mattermost coding context cannot retain mandatory messages");
  }
  if (selectedBytes > maximumContentBytes) {
    throw new Error(
      "Mattermost coding context mandatory messages exceed the byte budget",
    );
  }
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const message = ordered[index];
    if (message === undefined || selectedIds.has(message.messageId)) continue;
    if (selectedIds.size >= maximumMessages) continue;
    const bytes = sourceMessageBytes(message);
    if (selectedBytes + bytes > maximumContentBytes) continue;
    selectedIds.add(message.messageId);
    selectedBytes += bytes;
  }
  return ordered.filter((message) => selectedIds.has(message.messageId));
}

function selectionTruncationReasons(
  available: readonly ConversationSourceMessageV1[],
  selected: readonly ConversationSourceMessageV1[],
  maximumMessages: number,
  maximumContentBytes: number,
): readonly ConversationTruncationReason[] {
  if (selected.length === available.length) return [];
  const reasons: ConversationTruncationReason[] = [];
  if (available.length > maximumMessages) reasons.push("message_limit");
  const availableBytes = available.reduce(
    (total, message) => total + sourceMessageBytes(message),
    0,
  );
  if (availableBytes > maximumContentBytes) {
    reasons.push("content_byte_limit");
  }
  if (reasons.length === 0) {
    throw new Error("Mattermost coding source omitted a message without a bound");
  }
  return reasons;
}

function sameSourceMessageRevision(
  left: ConversationSourceMessageV1,
  right: ConversationSourceMessageV1,
): boolean {
  return sha256Digest({
    provider: left.provider,
    channelId: left.channelId,
    threadId: left.threadId ?? null,
    messageId: left.messageId,
    authorSubjectId: left.authorSubjectId,
    createdAt: left.createdAt,
    updatedAt: left.updatedAt,
    sourceRevision: left.sourceRevision ?? null,
    content: left.content ?? null,
    deletedAt: left.deletedAt ?? null,
    attachments: left.attachments,
  }) === sha256Digest({
    provider: right.provider,
    channelId: right.channelId,
    threadId: right.threadId ?? null,
    messageId: right.messageId,
    authorSubjectId: right.authorSubjectId,
    createdAt: right.createdAt,
    updatedAt: right.updatedAt,
    sourceRevision: right.sourceRevision ?? null,
    content: right.content ?? null,
    deletedAt: right.deletedAt ?? null,
    attachments: right.attachments,
  });
}

function assertChannelPosts(
  posts: readonly MattermostPost[],
  channelId: string,
): void {
  for (const post of posts) {
    if (post.channel_id !== channelId) {
      throw new Error(
        `Mattermost returned post ${post.id} from an unexpected channel`,
      );
    }
  }
}

/**
 * Read-only Mattermost projection used while assembling an immutable snapshot.
 * This class has no storage and never downloads attachment bodies.
 */
export class MattermostConversationSource implements ConversationSourcePort {
  readonly #client: MattermostConversationClient;
  readonly #now: () => Date;

  constructor(
    client: MattermostConversationClient,
    options: MattermostConversationSourceOptions = {},
  ) {
    this.#client = client;
    this.#now = options.now ?? (() => new Date());
  }

  async read(
    input: ReadConversationSourceInputV1,
  ): Promise<ReadConversationSourceResultV1> {
    if (input.scope.provider !== MATTERMOST_PROVIDER) {
      throw new Error(
        `Mattermost conversation source cannot read provider ${input.scope.provider}`,
      );
    }
    if (input.mode === "coding_context") {
      throw new Error(
        "Mattermost coding_context requires MattermostCodingConversationSource",
      );
    }
    requirePositiveInteger(
      input.suggestedMaxMessages,
      "suggestedMaxMessages",
    );
    requirePositiveInteger(
      input.suggestedMaxContentBytes,
      "suggestedMaxContentBytes",
    );
    const cutoffAt = parseCutoff(input.cutoff.createdAt);
    if (
      input.mode === "thread" &&
      (input.scope.threadId === undefined || input.scope.threadId.trim() === "")
    ) {
      throw new Error("Mattermost thread mode requires scope.threadId");
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const before = await this.#client.getPost(input.cutoff.messageId);
      this.#assertCutoffPost(before, input, cutoffAt);
      const firstPosts = input.mode === "thread"
        ? await this.#readThread(input)
        : await this.#readChannel(input, cutoffAt);
      assertChannelPosts(firstPosts, input.scope.channelId);

      const firstSelected = firstPosts
        .filter((post) =>
          isAtOrBeforeCutoff(post, cutoffAt, input.cutoff.messageId)
        )
        .sort(comparePostPosition);
      assertRevisionsAtOrBeforeCutoff(firstSelected, cutoffAt);
      const secondPosts = input.mode === "thread"
        ? await this.#readThread(input)
        : await this.#readChannel(input, cutoffAt);
      assertChannelPosts(secondPosts, input.scope.channelId);
      const selected = secondPosts
        .filter((post) =>
          isAtOrBeforeCutoff(post, cutoffAt, input.cutoff.messageId)
        )
        .sort(comparePostPosition);
      assertRevisionsAtOrBeforeCutoff(selected, cutoffAt);
      const firstCutoff = firstSelected.find((post) =>
        post.id === input.cutoff.messageId
      );
      const secondCutoff = selected.find((post) =>
        post.id === input.cutoff.messageId
      );
      const after = await this.#client.getPost(input.cutoff.messageId);
      this.#assertCutoffPost(after, input, cutoffAt);
      if (
        firstCutoff !== undefined &&
        secondCutoff !== undefined &&
        samePostStability(before, after) &&
        samePostStability(before, firstCutoff) &&
        samePostStability(after, secondCutoff) &&
        samePostCollection(firstSelected, selected)
      ) {
        const rootId = input.mode === "thread"
          ? selected.find((post) => post.root_id === "")?.id ??
            input.scope.threadId
          : undefined;
        const messages = selected.map((post) =>
          sourceMessage(post, (rootId ?? post.root_id) || post.id)
        );
        return {
          complete: true,
          capturedAt: this.#now().toISOString(),
          sourceCursor: input.cutoff.sourceCursor,
          messages,
        };
      }
    }
    throw new Error(
      `Mattermost cutoff post ${input.cutoff.messageId} remained unstable after one retry`,
    );
  }

  #assertCutoffPost(
    post: MattermostPost,
    input: ReadConversationSourceInputV1,
    cutoffAt: number,
  ): void {
    if (post.id !== input.cutoff.messageId) {
      throw new Error("Mattermost returned a mismatched cutoff post");
    }
    if (post.channel_id !== input.scope.channelId) {
      throw new Error("Mattermost cutoff post belongs to another channel");
    }
    if (post.create_at !== cutoffAt) {
      throw new Error("Mattermost cutoff position does not match the cutoff post");
    }
    if (mattermostSourceCursor(post) !== input.cutoff.sourceCursor) {
      throw new Error("Mattermost cutoff revision does not match the indexed event");
    }
  }

  async #readThread(
    input: ReadConversationSourceInputV1,
  ): Promise<readonly MattermostPost[]> {
    const threadId = input.scope.threadId;
    if (threadId === undefined || threadId.trim() === "") {
      throw new Error("Mattermost thread mode requires scope.threadId");
    }
    const posts = await this.#client.getThread(threadId);
    if (posts.length === 0) {
      throw new Error("Mattermost thread response is empty");
    }
    const roots = posts.filter((post) => post.root_id === "");
    if (roots.length !== 1) {
      throw new Error("Mattermost thread response has no unique root post");
    }
    const rootId = roots[0]?.id;
    if (
      rootId === undefined ||
      posts.some((post) => post.id !== rootId && post.root_id !== rootId)
    ) {
      throw new Error("Mattermost thread response contains an unrelated post");
    }
    return posts;
  }

  async #readChannel(
    input: ReadConversationSourceInputV1,
    cutoffAt: number,
  ): Promise<readonly MattermostPost[]> {
    const posts: MattermostPost[] = [];
    const seen = new Set<string>();
    let eligibleCount = 0;
    let eligibleBytes = 0;

    for (let pageNumber = 0; ; pageNumber += 1) {
      if (pageNumber >= 100_000) {
        throw new Error("Mattermost channel pagination exceeded its safety bound");
      }
      const page = await this.#client.channelPostsPage(input.scope.channelId, {
        page: pageNumber,
        perPage: CHANNEL_PAGE_SIZE,
      });
      assertChannelPosts(page.posts, input.scope.channelId);
      for (const post of page.posts) {
        if (seen.has(post.id)) {
          throw new Error(
            `Mattermost channel pagination repeated post ${post.id}; completeness is unknown`,
          );
        }
        seen.add(post.id);
        posts.push(post);
        if (
          isAtOrBeforeCutoff(
            post,
            cutoffAt,
            input.cutoff.messageId,
          ) &&
          // coding_context passes its primary Thread as an exclusion hint so
          // that Thread traffic cannot consume the ambient-channel budget.
          (input.scope.threadId === undefined ||
            (post.root_id || post.id) !== input.scope.threadId)
        ) {
          eligibleCount += 1;
          eligibleBytes += contentBytes(post);
        }
      }

      if (input.mode === "channel_tail" && (
        eligibleCount > input.suggestedMaxMessages ||
        eligibleBytes > input.suggestedMaxContentBytes
      )) break;
      if (!page.hasNext) break;
      if (page.posts.length === 0) {
        throw new Error(
          "Mattermost channel pagination reported a next page without progress",
        );
      }
    }
    return posts;
  }
}

/**
 * Coding-specific composition: one bounded Thread plus a separately bounded
 * ambient channel tail. It preserves each message's real thread identity.
 */
export class MattermostCodingConversationSource
  implements ConversationSourcePort {
  readonly #source: ConversationSourcePort;
  readonly #policy: MattermostCodingConversationPolicy;

  constructor(
    source: ConversationSourcePort,
    policy: MattermostCodingConversationPolicy =
      MATTERMOST_CODING_CONTEXT_POLICY,
  ) {
    for (const [name, value] of Object.entries(policy)) {
      requirePositiveInteger(value, `Mattermost coding policy ${name}`);
    }
    this.#source = source;
    this.#policy = Object.freeze({ ...policy });
  }

  async read(
    input: ReadConversationSourceInputV1,
  ): Promise<ReadConversationSourceResultV1> {
    if (input.mode !== "coding_context") {
      throw new Error(
        "MattermostCodingConversationSource requires coding_context mode",
      );
    }
    if (input.scope.provider !== MATTERMOST_PROVIDER) {
      throw new Error(
        `Mattermost coding context cannot read provider ${input.scope.provider}`,
      );
    }
    const threadId = input.scope.threadId;
    if (threadId === undefined || threadId.trim() === "") {
      throw new Error("Mattermost coding context requires scope.threadId");
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const thread = await this.#source.read({
        scope: { ...input.scope },
        cutoff: { ...input.cutoff },
        mode: "thread",
        suggestedMaxMessages: this.#policy.threadMaxMessages,
        suggestedMaxContentBytes: this.#policy.threadMaxContentBytes,
        ...(input.mandatoryMessageIds === undefined
          ? {}
          : { mandatoryMessageIds: [...input.mandatoryMessageIds] }),
        ...(input.indexRange === undefined
          ? {}
          : { indexRange: { ...input.indexRange } }),
      });
      const channel = await this.#source.read({
        scope: { ...input.scope },
        cutoff: { ...input.cutoff },
        mode: "channel_tail",
        suggestedMaxMessages: this.#policy.channelMaxMessages,
        suggestedMaxContentBytes: this.#policy.channelMaxContentBytes,
      });
      this.#assertCompleteResult(thread, input);
      this.#assertCompleteResult(channel, input);
      if (thread.messages.some((message) => message.threadId !== threadId)) {
        throw new Error(
          "Mattermost coding context Thread result contains another Thread",
        );
      }

      const threadCutoff = thread.messages.find((message) =>
        message.messageId === input.cutoff.messageId
      );
      const channelCutoff = channel.messages.find((message) =>
        message.messageId === input.cutoff.messageId
      );
      if (
        threadCutoff !== undefined &&
        channelCutoff !== undefined &&
        sameSourceMessageRevision(threadCutoff, channelCutoff)
      ) {
        const selectedThread = selectRecentMessages(
          thread.messages,
          this.#policy.threadMaxMessages,
          this.#policy.threadMaxContentBytes,
          new Set([
            threadId,
            input.cutoff.messageId,
            ...(input.mandatoryMessageIds ?? []),
          ]),
        );
        const channelCandidates = channel.messages.filter((message) =>
          message.threadId !== threadId
        );
        const selectedChannel = selectRecentMessages(
          channelCandidates,
          this.#policy.channelMaxMessages,
          this.#policy.channelMaxContentBytes,
        );
        const merged = new Map<string, ConversationSourceMessageV1>();
        for (const message of [...selectedThread, ...selectedChannel]) {
          if (!merged.has(message.messageId)) {
            merged.set(message.messageId, message);
          }
        }
        const truncationReasons = [...new Set([
          ...selectionTruncationReasons(
            thread.messages,
            selectedThread,
            this.#policy.threadMaxMessages,
            this.#policy.threadMaxContentBytes,
          ),
          ...selectionTruncationReasons(
            channelCandidates,
            selectedChannel,
            this.#policy.channelMaxMessages,
            this.#policy.channelMaxContentBytes,
          ),
        ])];
        return {
          complete: true,
          capturedAt: thread.capturedAt >= channel.capturedAt
            ? thread.capturedAt
            : channel.capturedAt,
          sourceCursor: input.cutoff.sourceCursor,
          messages: [...merged.values()].sort(compareSourceMessagePosition),
          availableMessageCount:
            thread.messages.length + channelCandidates.length,
          ...(truncationReasons.length === 0
            ? {}
            : { truncationReasons }),
        };
      }
    }
    throw new Error(
      `Mattermost coding context cutoff ${input.cutoff.messageId} remained unstable after one retry`,
    );
  }

  #assertCompleteResult(
    result: ReadConversationSourceResultV1,
    input: ReadConversationSourceInputV1,
  ): void {
    if (!result.complete) {
      throw new Error("Mattermost coding context source is incomplete");
    }
    if (result.sourceCursor !== input.cutoff.sourceCursor) {
      throw new Error("Mattermost coding context source cursor drifted");
    }
    if (result.messages.some((message) =>
      message.provider !== MATTERMOST_PROVIDER ||
      message.channelId !== input.scope.channelId
    )) {
      throw new Error(
        "Mattermost coding context source returned a foreign message",
      );
    }
  }
}
