export interface MattermostUser {
  readonly id: string;
  readonly username: string;
  readonly first_name?: string;
  readonly last_name?: string;
}

export type MattermostChannelType = "O" | "P" | "D" | "G";

/** Authorization-relevant channel identity; names and arbitrary data omitted. */
export interface MattermostChannel {
  readonly id: string;
  readonly type: MattermostChannelType;
}

export interface MattermostChannelMember {
  readonly channelId: string;
  readonly userId: string;
}

export interface MattermostPost {
  readonly id: string;
  readonly user_id: string;
  readonly channel_id: string;
  readonly root_id: string;
  readonly message: string;
  readonly create_at: number;
  readonly update_at?: number;
  /** Content edit time; unlike update_at it does not advance for reply counts. */
  readonly edit_at?: number;
  readonly delete_at?: number;
  readonly file_ids?: readonly string[];
  /** Safe attachment metadata only; download URLs and credentials are omitted. */
  readonly files?: readonly MattermostFileMetadata[];
  readonly props?: Readonly<Record<string, unknown>>;
}

export interface MattermostFileMetadata {
  readonly id: string;
  readonly name: string;
  readonly extension?: string;
  readonly mime_type?: string;
  readonly size?: number;
  readonly create_at?: number;
  readonly update_at?: number;
  readonly delete_at?: number;
}

export const MATTERMOST_IDEMPOTENCY_PROP =
  "gamestudioflow_idempotency_key" as const;

export interface CreateMattermostPostInput {
  readonly channelId: string;
  readonly rootId?: string;
  readonly message: string;
  readonly props?: Readonly<Record<string, unknown>>;
  /**
   * Stable application key used to reconcile a lost create response. Mattermost
   * does not enforce uniqueness; callers must use the reconciliation methods.
   */
  readonly idempotencyKey?: string;
}

export interface MattermostPostedEvent {
  readonly event: "posted";
  readonly post: MattermostPost;
}

export interface MattermostPostEditedEvent {
  readonly event: "post_edited";
  readonly post: MattermostPost;
}

export interface MattermostPostDeletedEvent {
  readonly event: "post_deleted";
  readonly post: MattermostPost;
  readonly deleteBy?: string;
}

export type MattermostPostEvent =
  | MattermostPostedEvent
  | MattermostPostEditedEvent
  | MattermostPostDeletedEvent;

export type MattermostPostListener = (
  event: MattermostPostedEvent,
) => void | Promise<void>;

export type MattermostPostEventListener = (
  event: MattermostPostEvent,
) => void | Promise<void>;

export interface MattermostPostsSinceOptions {
  /** Re-read this many milliseconds before the durable cursor. */
  readonly overlapMs?: number;
}

export interface MattermostPostApi {
  createPost(input: CreateMattermostPostInput): Promise<MattermostPost>;
  postsSince(
    channelId: string,
    since: number,
    options?: MattermostPostsSinceOptions,
  ): Promise<MattermostPostSweep>;
}

export interface MattermostPostSweep {
  readonly posts: readonly MattermostPost[];
  /** False when Mattermost's fixed 1000-row since limit was reached. */
  readonly complete: boolean;
}

export interface MattermostPostPage {
  readonly posts: readonly MattermostPost[];
  readonly page: number;
  readonly perPage: number;
  readonly hasNext: boolean;
  readonly nextPostId?: string;
  readonly previousPostId?: string;
}

export interface MattermostChannelPageOptions {
  readonly page?: number;
  readonly perPage?: number;
}

export interface FindOwnMattermostPostInput {
  readonly channelId: string;
  /** When supplied, reconciliation reads the complete canonical thread. */
  readonly threadId?: string;
  readonly idempotencyKey: string;
}

export interface MattermostBotClient extends MattermostPostApi {
  start(listener: MattermostPostListener): Promise<MattermostUser>;
  userById(userId: string): Promise<MattermostUser>;
  close(): void;
}

/** Extended transport used by the channel-aware conversation control plane. */
export interface MattermostConversationClient extends MattermostBotClient {
  startEvents(listener: MattermostPostEventListener): Promise<MattermostUser>;
  getChannel(channelId: string): Promise<MattermostChannel>;
  getChannelMember(
    channelId: string,
    userId: string,
  ): Promise<MattermostChannelMember>;
  getPost(postId: string): Promise<MattermostPost>;
  getThread(postId: string): Promise<readonly MattermostPost[]>;
  channelPostsPage(
    channelId: string,
    options?: MattermostChannelPageOptions,
  ): Promise<MattermostPostPage>;
  ownPostsInThread(postId: string): Promise<readonly MattermostPost[]>;
  ownPostsInChannelPage(
    channelId: string,
    options?: MattermostChannelPageOptions,
  ): Promise<MattermostPostPage>;
  findOwnPostByIdempotencyKey(
    input: FindOwnMattermostPostInput,
  ): Promise<MattermostPost | undefined>;
  /**
   * WebSocket continuity is deliberately sticky. A reconnect restores low
   * latency delivery, but cannot prove that edits/deletes were not missed.
   */
  conversationEventsHealth?(): Readonly<{
    authenticated: boolean;
    continuous: boolean;
  }>;
}

interface MattermostWebSocketEnvelope {
  readonly event?: string;
  readonly status?: string;
  readonly seq?: number;
  readonly seq_reply?: number;
  readonly data?: Readonly<Record<string, unknown>>;
}

interface ParsedMattermostPostList {
  readonly posts: readonly MattermostPost[];
  readonly hasNext?: boolean;
  readonly nextPostId?: string;
  readonly previousPostId?: string;
}

const MATTERMOST_PAGE_MAXIMUM = 200;
const MATTERMOST_SINCE_LIMIT = 1_000;

function requireString(
  record: Readonly<Record<string, unknown>>,
  key: string,
): string {
  const value = record[key];
  if (typeof value !== "string") {
    throw new Error(`Mattermost response is missing ${key}`);
  }
  return value;
}

function requireNumber(
  record: Readonly<Record<string, unknown>>,
  key: string,
): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Mattermost response is missing ${key}`);
  }
  return value;
}

function parseChannel(value: unknown): MattermostChannel {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Mattermost channel response is invalid");
  }
  const record = value as Readonly<Record<string, unknown>>;
  const type = requireString(record, "type");
  if (type !== "O" && type !== "P" && type !== "D" && type !== "G") {
    throw new Error(`Mattermost channel response has unsupported type ${type}`);
  }
  return { id: requireString(record, "id"), type };
}

function parseChannelMember(value: unknown): MattermostChannelMember {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Mattermost channel member response is invalid");
  }
  const record = value as Readonly<Record<string, unknown>>;
  return {
    channelId: requireString(record, "channel_id"),
    userId: requireString(record, "user_id"),
  };
}

function optionalNumber(
  record: Readonly<Record<string, unknown>>,
  key: string,
): number | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Mattermost response has invalid ${key}`);
  }
  return value;
}

function optionalString(
  record: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new Error(`Mattermost response has invalid ${key}`);
  }
  return value;
}

function parseFileMetadata(value: unknown): MattermostFileMetadata {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Mattermost file metadata must be an object");
  }
  const record = value as Readonly<Record<string, unknown>>;
  const extension = optionalString(record, "extension");
  const mimeType = optionalString(record, "mime_type");
  const size = optionalNumber(record, "size");
  const createAt = optionalNumber(record, "create_at");
  const updateAt = optionalNumber(record, "update_at");
  const editAt = optionalNumber(record, "edit_at");
  const deleteAt = optionalNumber(record, "delete_at");
  return {
    id: requireString(record, "id"),
    name: requireString(record, "name"),
    ...(extension === undefined ? {} : { extension }),
    ...(mimeType === undefined ? {} : { mime_type: mimeType }),
    ...(size === undefined ? {} : { size }),
    ...(createAt === undefined ? {} : { create_at: createAt }),
    ...(updateAt === undefined ? {} : { update_at: updateAt }),
    ...(editAt === undefined ? {} : { edit_at: editAt }),
    ...(deleteAt === undefined ? {} : { delete_at: deleteAt }),
  };
}

function parseFileIds(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (value === null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error("Mattermost post file_ids must be an array of strings");
  }
  return [...value] as string[];
}

function parsePostFiles(
  record: Readonly<Record<string, unknown>>,
): readonly MattermostFileMetadata[] | undefined {
  const metadata = record.metadata;
  if (metadata === undefined || metadata === null) return undefined;
  if (typeof metadata !== "object" || Array.isArray(metadata)) {
    throw new Error("Mattermost post metadata must be an object");
  }
  const files = (metadata as Readonly<Record<string, unknown>>).files;
  if (files === undefined || files === null) return undefined;
  if (!Array.isArray(files)) {
    throw new Error("Mattermost post metadata files must be an array");
  }
  return files.map(parseFileMetadata);
}

function parsePost(value: unknown): MattermostPost {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Mattermost post must be an object");
  }
  const record = value as Readonly<Record<string, unknown>>;
  const props = record.props;
  if (
    props !== undefined &&
    (props === null || typeof props !== "object" || Array.isArray(props))
  ) {
    throw new Error("Mattermost post props must be an object");
  }
  const updateAt = optionalNumber(record, "update_at");
  const editAt = optionalNumber(record, "edit_at");
  const deleteAt = optionalNumber(record, "delete_at");
  const fileIds = parseFileIds(record.file_ids);
  const files = parsePostFiles(record);
  return {
    id: requireString(record, "id"),
    user_id: requireString(record, "user_id"),
    channel_id: requireString(record, "channel_id"),
    root_id: requireString(record, "root_id"),
    message: requireString(record, "message"),
    create_at: requireNumber(record, "create_at"),
    ...(updateAt === undefined ? {} : { update_at: updateAt }),
    ...(editAt === undefined ? {} : { edit_at: editAt }),
    ...(deleteAt === undefined ? {} : { delete_at: deleteAt }),
    ...(fileIds === undefined ? {} : { file_ids: fileIds }),
    ...(files === undefined ? {} : { files }),
    ...(props === undefined
      ? {}
      : { props: props as Readonly<Record<string, unknown>> }),
  };
}

function parsePostList(value: unknown): ParsedMattermostPostList {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Mattermost post list response is invalid");
  }
  const response = value as Readonly<Record<string, unknown>>;
  const rawPosts = response.posts;
  const rawOrder = response.order;
  if (
    rawPosts === null ||
    typeof rawPosts !== "object" ||
    Array.isArray(rawPosts)
  ) {
    throw new Error("Mattermost post list response is missing posts");
  }
  if (
    !Array.isArray(rawOrder) ||
    rawOrder.some((postId) => typeof postId !== "string")
  ) {
    throw new Error("Mattermost post list response is missing order");
  }

  const orderedIds = rawOrder as string[];
  if (new Set(orderedIds).size !== orderedIds.length) {
    throw new Error("Mattermost post list response repeats an ordered post");
  }
  const posts = orderedIds.map((postId) => {
    if (!Object.hasOwn(rawPosts, postId)) {
      throw new Error("Mattermost post list response omits an ordered post");
    }
    const post = parsePost(
      (rawPosts as Readonly<Record<string, unknown>>)[postId],
    );
    if (post.id !== postId) {
      throw new Error("Mattermost post list response has a mismatched post ID");
    }
    return post;
  });
  const hasNext = response.has_next;
  if (hasNext !== undefined && typeof hasNext !== "boolean") {
    throw new Error("Mattermost post list response has invalid has_next");
  }
  const nextPostId = optionalString(response, "next_post_id");
  const previousPostId = optionalString(response, "prev_post_id");
  return {
    posts,
    ...(hasNext === undefined ? {} : { hasNext }),
    ...(nextPostId === undefined || nextPostId === ""
      ? {}
      : { nextPostId }),
    ...(previousPostId === undefined || previousPostId === ""
      ? {}
      : { previousPostId }),
  };
}

function parseSerializedPost(
  envelope: MattermostWebSocketEnvelope,
  event: MattermostPostEvent["event"],
): MattermostPost {
  const serializedPost = envelope.data?.post;
  if (typeof serializedPost !== "string") {
    throw new Error(
      `Mattermost ${event} event is missing serialized post data`,
    );
  }
  return parsePost(JSON.parse(serializedPost));
}

export function parseMattermostPostEvent(
  value: unknown,
): MattermostPostEvent | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const envelope = value as MattermostWebSocketEnvelope;
  if (
    envelope.event !== "posted" &&
    envelope.event !== "post_edited" &&
    envelope.event !== "post_deleted"
  ) return undefined;
  const post = parseSerializedPost(envelope, envelope.event);
  if (envelope.event === "post_deleted") {
    const deleteBy = envelope.data?.delete_by;
    if (deleteBy !== undefined && typeof deleteBy !== "string") {
      throw new Error("Mattermost post_deleted event has invalid delete_by");
    }
    return {
      event: "post_deleted",
      post,
      ...(deleteBy === undefined ? {} : { deleteBy }),
    };
  }
  return { event: envelope.event, post };
}

export function parseMattermostPostedEvent(
  value: unknown,
): MattermostPostedEvent | undefined {
  const event = parseMattermostPostEvent(value);
  return event?.event === "posted" ? event : undefined;
}

function comparePosts(left: MattermostPost, right: MattermostPost): number {
  return left.create_at - right.create_at || left.id.localeCompare(right.id);
}

function assertPage(page: number, perPage: number): void {
  if (!Number.isSafeInteger(page) || page < 0) {
    throw new Error("Mattermost page must be a non-negative integer");
  }
  if (
    !Number.isSafeInteger(perPage) ||
    perPage < 1 ||
    perPage > MATTERMOST_PAGE_MAXIMUM
  ) {
    throw new Error(
      `Mattermost perPage must be an integer from 1 to ${MATTERMOST_PAGE_MAXIMUM}`,
    );
  }
}

function websocketUrl(baseUrl: URL): URL {
  const url = new URL("api/v4/websocket", baseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url;
}

export class MattermostClient implements MattermostConversationClient {
  readonly #baseUrl: URL;
  readonly #token: string;
  readonly #fetch: typeof fetch;
  readonly #webSocket: (url: URL) => WebSocket;
  #socket: WebSocket | undefined;
  #listener: MattermostPostEventListener | undefined;
  #closing = false;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #reconnectAttempt = 0;
  #user?: MattermostUser;
  #eventsAuthenticated = false;
  #eventsContinuous = false;
  #eventsContinuityBroken = false;
  #firstReceivedEventSequence: number | undefined;
  #lastReceivedEventSequence: number | undefined;
  #lastAppliedEventSequence: number | undefined;
  #eventTail: Promise<void> = Promise.resolve();

  constructor(
    baseUrl: URL,
    token: string,
    fetchImplementation: typeof fetch = fetch,
    webSocketFactory: (url: URL) => WebSocket = (url) => new WebSocket(url),
  ) {
    this.#baseUrl = baseUrl;
    this.#token = token;
    this.#fetch = fetchImplementation;
    this.#webSocket = webSocketFactory;
  }

  get user(): MattermostUser | undefined {
    return this.#user;
  }

  conversationEventsHealth(): Readonly<{
    authenticated: boolean;
    continuous: boolean;
  }> {
    return {
      authenticated: this.#eventsAuthenticated,
      continuous: this.#eventsContinuous,
    };
  }

  #redactToken(value: string): string {
    return this.#token === ""
      ? value
      : value.replaceAll(this.#token, "[REDACTED]");
  }

  async #request(pathname: string, init: RequestInit = {}): Promise<unknown> {
    const response = await this.#fetch(new URL(pathname, this.#baseUrl), {
      ...init,
      headers: {
        accept: "application/json",
        authorization: `Bearer ${this.#token}`,
        ...init.headers,
      },
      signal: init.signal ?? AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      const detail = this.#redactToken((await response.text()).slice(0, 500));
      throw new Error(
        `Mattermost ${init.method ?? "GET"} ${pathname} returned HTTP ${response.status}: ${detail}`,
      );
    }
    return response.json();
  }

  async currentUser(): Promise<MattermostUser> {
    const value = await this.#request("api/v4/users/me");
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("Mattermost current user response is invalid");
    }
    const record = value as Readonly<Record<string, unknown>>;
    const user: MattermostUser = {
      id: requireString(record, "id"),
      username: requireString(record, "username"),
      ...(typeof record.first_name === "string"
        ? { first_name: record.first_name }
        : {}),
      ...(typeof record.last_name === "string"
        ? { last_name: record.last_name }
        : {}),
    };
    this.#user = user;
    return user;
  }

  async userById(userId: string): Promise<MattermostUser> {
    const value = await this.#request(
      `api/v4/users/${encodeURIComponent(userId)}`,
    );
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("Mattermost user response is invalid");
    }
    const record = value as Readonly<Record<string, unknown>>;
    return {
      id: requireString(record, "id"),
      username: requireString(record, "username"),
      ...(typeof record.first_name === "string"
        ? { first_name: record.first_name }
        : {}),
      ...(typeof record.last_name === "string"
        ? { last_name: record.last_name }
        : {}),
    };
  }

  async getChannel(channelId: string): Promise<MattermostChannel> {
    if (channelId.trim() === "") {
      throw new Error("Mattermost channel ID must not be empty");
    }
    const channel = parseChannel(await this.#request(
      `api/v4/channels/${encodeURIComponent(channelId)}`,
    ));
    if (channel.id !== channelId) {
      throw new Error("Mattermost channel response has a mismatched channel ID");
    }
    return channel;
  }

  async getChannelMember(
    channelId: string,
    userId: string,
  ): Promise<MattermostChannelMember> {
    if (channelId.trim() === "" || userId.trim() === "") {
      throw new Error("Mattermost channel and user IDs must not be empty");
    }
    const member = parseChannelMember(await this.#request(
      `api/v4/channels/${encodeURIComponent(channelId)}/members/${encodeURIComponent(userId)}`,
    ));
    if (member.channelId !== channelId || member.userId !== userId) {
      throw new Error("Mattermost returned a mismatched channel membership");
    }
    return member;
  }

  async createPost(input: CreateMattermostPostInput): Promise<MattermostPost> {
    let props = input.props;
    if (input.idempotencyKey !== undefined) {
      const idempotencyKey = input.idempotencyKey.trim();
      if (idempotencyKey === "") {
        throw new Error("Mattermost idempotency key must not be empty");
      }
      const existing = input.props?.[MATTERMOST_IDEMPOTENCY_PROP];
      if (existing !== undefined && existing !== idempotencyKey) {
        throw new Error("Mattermost idempotency prop conflicts with idempotencyKey");
      }
      props = {
        ...input.props,
        [MATTERMOST_IDEMPOTENCY_PROP]: idempotencyKey,
      };
    }
    const value = await this.#request("api/v4/posts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        channel_id: input.channelId,
        message: input.message,
        ...(input.rootId === undefined || input.rootId === ""
          ? {}
          : { root_id: input.rootId }),
        ...(props === undefined ? {} : { props }),
      }),
    });
    return parsePost(value);
  }

  async getPost(postId: string): Promise<MattermostPost> {
    if (postId.trim() === "") {
      throw new Error("Mattermost post ID must not be empty");
    }
    return parsePost(await this.#request(
      `api/v4/posts/${encodeURIComponent(postId)}`,
    ));
  }

  async getThread(postId: string): Promise<readonly MattermostPost[]> {
    const requestedPost = await this.getPost(postId);
    const rootId = requestedPost.root_id || requestedPost.id;
    const postsById = new Map<string, MattermostPost>();
    let fromPost: string | undefined;
    let fromCreateAt: number | undefined;

    for (;;) {
      const query = new URLSearchParams({
        perPage: String(MATTERMOST_PAGE_MAXIMUM),
        direction: "down",
      });
      if (fromPost !== undefined && fromCreateAt !== undefined) {
        query.set("fromPost", fromPost);
        query.set("fromCreateAt", String(fromCreateAt));
      }
      const page = parsePostList(await this.#request(
        `api/v4/posts/${encodeURIComponent(rootId)}/thread?${query}`,
      ));
      for (const post of page.posts) postsById.set(post.id, post);

      const hasNext = page.hasNext ??
        page.posts.length >= MATTERMOST_PAGE_MAXIMUM;
      if (!hasNext) break;

      const cursor = [...page.posts]
        .filter((post) => post.id !== rootId)
        .sort(comparePosts)
        .at(-1);
      if (
        cursor === undefined ||
        (cursor.id === fromPost && cursor.create_at === fromCreateAt)
      ) {
        throw new Error("Mattermost thread pagination did not advance");
      }
      fromPost = cursor.id;
      fromCreateAt = cursor.create_at;
    }

    if (!postsById.has(rootId) || !postsById.has(requestedPost.id)) {
      throw new Error("Mattermost thread response omitted its root or requested post");
    }

    return [...postsById.values()].sort(comparePosts);
  }

  async channelPostsPage(
    channelId: string,
    options: MattermostChannelPageOptions = {},
  ): Promise<MattermostPostPage> {
    const page = options.page ?? 0;
    const perPage = options.perPage ?? MATTERMOST_PAGE_MAXIMUM;
    assertPage(page, perPage);
    const value = parsePostList(await this.#request(
      `api/v4/channels/${encodeURIComponent(channelId)}/posts?page=${page}&per_page=${perPage}`,
    ));
    return {
      posts: value.posts,
      page,
      perPage,
      hasNext: value.hasNext ?? value.posts.length >= perPage,
      ...(value.nextPostId === undefined
        ? {}
        : { nextPostId: value.nextPostId }),
      ...(value.previousPostId === undefined
        ? {}
        : { previousPostId: value.previousPostId }),
    };
  }

  async postsSince(
    channelId: string,
    since: number,
    options: MattermostPostsSinceOptions = {},
  ): Promise<MattermostPostSweep> {
    if (!Number.isSafeInteger(since) || since < 0) {
      throw new Error("Mattermost post cursor must be a non-negative integer");
    }
    const overlapMs = options.overlapMs ?? 0;
    if (!Number.isSafeInteger(overlapMs) || overlapMs < 0) {
      throw new Error("Mattermost overlap must be a non-negative integer");
    }
    const querySince = Math.max(0, since - overlapMs);
    const page = parsePostList(await this.#request(
      `api/v4/channels/${encodeURIComponent(channelId)}/posts?since=${querySince}`,
    ));
    const posts = [...page.posts].sort(comparePosts);
    return {
      posts,
      // The pinned server's GetPostsSince query has a non-pageable LIMIT 1000.
      // Exactly 1000 cannot prove completeness, so the durable cursor must not
      // advance and silently skip a larger backlog.
      complete: page.posts.length < MATTERMOST_SINCE_LIMIT,
    };
  }

  async ownPostsInThread(
    postId: string,
  ): Promise<readonly MattermostPost[]> {
    const user = this.#user ?? await this.currentUser();
    return (await this.getThread(postId)).filter(
      (post) => post.user_id === user.id,
    );
  }

  async ownPostsInChannelPage(
    channelId: string,
    options: MattermostChannelPageOptions = {},
  ): Promise<MattermostPostPage> {
    const user = this.#user ?? await this.currentUser();
    const page = await this.channelPostsPage(channelId, options);
    return {
      ...page,
      posts: page.posts.filter((post) => post.user_id === user.id),
    };
  }

  async findOwnPostByIdempotencyKey(
    input: FindOwnMattermostPostInput,
  ): Promise<MattermostPost | undefined> {
    const idempotencyKey = input.idempotencyKey.trim();
    if (idempotencyKey === "") {
      throw new Error("Mattermost idempotency key must not be empty");
    }
    const user = this.#user ?? await this.currentUser();
    const matches: MattermostPost[] = [];
    const inspect = (posts: readonly MattermostPost[]): void => {
      for (const post of posts) {
        if (
          post.user_id === user.id &&
          post.channel_id === input.channelId &&
          post.props?.[MATTERMOST_IDEMPOTENCY_PROP] === idempotencyKey
        ) matches.push(post);
      }
    };

    if (input.threadId !== undefined) {
      inspect(await this.getThread(input.threadId));
    } else {
      const seen = new Set<string>();
      for (let pageNumber = 0; ; pageNumber += 1) {
        if (pageNumber >= 10_000) {
          throw new Error("Mattermost channel reconciliation exceeded 10000 pages");
        }
        const page = await this.channelPostsPage(input.channelId, {
          page: pageNumber,
          perPage: MATTERMOST_PAGE_MAXIMUM,
        });
        const newPosts = page.posts.filter((post) => !seen.has(post.id));
        if (page.hasNext && newPosts.length === 0) {
          throw new Error("Mattermost channel pagination did not advance");
        }
        for (const post of newPosts) seen.add(post.id);
        inspect(newPosts);
        if (!page.hasNext) break;
      }
    }

    if (matches.length > 1) {
      throw new Error(
        `Mattermost idempotency key ${idempotencyKey} matched multiple own posts`,
      );
    }
    return matches[0];
  }

  async start(listener: MattermostPostListener): Promise<MattermostUser> {
    return this.#startEvents((event) => {
      if (event.event === "posted") return listener(event);
    });
  }

  async startEvents(
    listener: MattermostPostEventListener,
  ): Promise<MattermostUser> {
    return this.#startEvents(listener);
  }

  async #startEvents(
    listener: MattermostPostEventListener,
  ): Promise<MattermostUser> {
    if (this.#listener !== undefined) {
      throw new Error("Mattermost client is already started");
    }
    const user = await this.currentUser();
    this.#listener = listener;
    this.#closing = false;
    this.#eventsAuthenticated = false;
    this.#eventsContinuous = false;
    this.#eventsContinuityBroken = false;
    this.#firstReceivedEventSequence = undefined;
    this.#lastReceivedEventSequence = undefined;
    this.#lastAppliedEventSequence = undefined;
    await this.#connect(true);
    return user;
  }

  close(): void {
    this.#closing = true;
    this.#eventsAuthenticated = false;
    this.#firstReceivedEventSequence = undefined;
    this.#lastReceivedEventSequence = undefined;
    this.#lastAppliedEventSequence = undefined;
    this.#listener = undefined;
    if (this.#reconnectTimer !== undefined) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = undefined;
    }
    this.#socket?.close(1000, "workflow-bridge stopping");
    this.#socket = undefined;
  }

  async #connect(initial: boolean): Promise<void> {
    if (this.#closing) return;
    this.#eventsAuthenticated = false;
    const socket = this.#webSocket(websocketUrl(this.#baseUrl));
    this.#socket = socket;

    await new Promise<void>((resolve, reject) => {
      let authenticated = false;
      const timeout = setTimeout(() => {
        socket.close(1008, "authentication timeout");
        reject(new Error("Mattermost WebSocket authentication timed out"));
      }, 15_000);

      const settleAuthenticated = (): void => {
        if (authenticated) return;
        authenticated = true;
        clearTimeout(timeout);
        this.#reconnectAttempt = 0;
        this.#eventsAuthenticated = true;
        if (initial && !this.#eventsContinuityBroken) {
          this.#eventsContinuous = true;
        }
        resolve();
      };

      socket.addEventListener("open", () => {
        socket.send(JSON.stringify({
          seq: 1,
          action: "authentication_challenge",
          data: { token: this.#token },
        }));
      });
      socket.addEventListener("message", (event) => {
        if (typeof event.data !== "string") {
          this.#degradeConversationEvents();
          return;
        }
        let envelope: unknown;
        try {
          envelope = JSON.parse(event.data);
          if (
            envelope !== null &&
            typeof envelope === "object" &&
            !Array.isArray(envelope)
          ) {
            const message = envelope as MattermostWebSocketEnvelope;
            if (message.status === "OK" && message.seq_reply === 1) {
              settleAuthenticated();
              return;
            }
            if (message.event !== undefined) {
              if (
                !Number.isSafeInteger(message.seq) ||
                (message.seq ?? -1) < 0
              ) {
                this.#degradeConversationEvents();
              } else {
                const sequence = message.seq as number;
                if (
                  this.#lastReceivedEventSequence !== undefined &&
                  sequence !== this.#lastReceivedEventSequence + 1
                ) {
                  this.#degradeConversationEvents();
                }
                this.#firstReceivedEventSequence ??= sequence;
                this.#lastReceivedEventSequence = sequence;
              }
            }
          }
          const postEvent = parseMattermostPostEvent(envelope);
          const message = envelope as MattermostWebSocketEnvelope;
          if (message.event === undefined) return;
          const sequence = Number.isSafeInteger(message.seq) &&
              (message.seq ?? -1) >= 0
            ? message.seq as number
            : undefined;
          const listener = postEvent === undefined ? undefined : this.#listener;
          const applied = this.#eventTail.then(async () => {
            if (postEvent !== undefined) {
              if (listener === undefined) {
                this.#degradeConversationEvents();
                return;
              }
              await listener(postEvent);
            }
            if (this.#socket === socket && sequence !== undefined) {
              this.#advanceAppliedEventSequence(sequence);
            }
          });
          this.#eventTail = applied.catch((error) => {
            this.#degradeConversationEvents();
            if (postEvent !== undefined) {
              console.error(JSON.stringify({
                event: "mattermost_post_handler_failed",
                message: this.#redactToken(
                  error instanceof Error ? error.message : String(error),
                ),
                post_id: postEvent.post.id,
                post_event: postEvent.event,
              }));
            }
          });
        } catch (error) {
          this.#degradeConversationEvents();
          console.warn(JSON.stringify({
            event: "mattermost_websocket_message_rejected",
            message: this.#redactToken(
              error instanceof Error ? error.message : String(error),
            ),
          }));
        }
      });
      socket.addEventListener("error", () => {
        if (!authenticated) {
          clearTimeout(timeout);
          reject(new Error("Mattermost WebSocket connection failed"));
        }
      });
      socket.addEventListener("close", () => {
        clearTimeout(timeout);
        if (!authenticated) {
          reject(new Error("Mattermost WebSocket closed before authentication"));
        }
        if (!this.#closing && this.#socket === socket) {
          this.#eventsAuthenticated = false;
          // GetPostsSince only repairs newly-created Posts. It cannot prove
          // continuity for edits/deletes that happened during a disconnect.
          this.#degradeConversationEvents();
          this.#scheduleReconnect();
        }
      });
    });
  }

  #advanceAppliedEventSequence(sequence: number): void {
    const expected = this.#lastAppliedEventSequence === undefined
      ? this.#firstReceivedEventSequence
      : this.#lastAppliedEventSequence + 1;
    if (sequence !== expected) {
      this.#degradeConversationEvents();
      return;
    }
    this.#lastAppliedEventSequence = sequence;
  }

  #degradeConversationEvents(): void {
    this.#eventsContinuityBroken = true;
    this.#eventsContinuous = false;
  }

  #scheduleReconnect(): void {
    if (this.#reconnectTimer !== undefined || this.#closing) return;
    const delay = Math.min(30_000, 500 * 2 ** this.#reconnectAttempt);
    this.#reconnectAttempt += 1;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      void this.#connect(false).catch((error) => {
        console.warn(JSON.stringify({
          event: "mattermost_websocket_reconnect_failed",
          message: this.#redactToken(
            error instanceof Error ? error.message : String(error),
          ),
        }));
        this.#scheduleReconnect();
      });
    }, delay);
  }
}
