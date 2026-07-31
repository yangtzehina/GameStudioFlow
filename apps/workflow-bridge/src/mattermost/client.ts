export interface MattermostUser {
  readonly id: string;
  readonly username: string;
  readonly first_name?: string;
  readonly last_name?: string;
}

export interface MattermostPost {
  readonly id: string;
  readonly user_id: string;
  readonly channel_id: string;
  readonly root_id: string;
  readonly message: string;
  readonly create_at: number;
  readonly props?: Readonly<Record<string, unknown>>;
}

export interface CreateMattermostPostInput {
  readonly channelId: string;
  readonly rootId?: string;
  readonly message: string;
  readonly props?: Readonly<Record<string, unknown>>;
}

export interface MattermostPostedEvent {
  readonly event: "posted";
  readonly post: MattermostPost;
}

export type MattermostPostListener = (
  event: MattermostPostedEvent,
) => void | Promise<void>;

export interface MattermostPostApi {
  createPost(input: CreateMattermostPostInput): Promise<MattermostPost>;
  postsSince(channelId: string, since: number): Promise<MattermostPostSweep>;
}

export interface MattermostPostSweep {
  readonly posts: readonly MattermostPost[];
  /** False when Mattermost's fixed 1000-row since limit was reached. */
  readonly complete: boolean;
}

export interface MattermostBotClient extends MattermostPostApi {
  start(listener: MattermostPostListener): Promise<MattermostUser>;
  userById(userId: string): Promise<MattermostUser>;
  close(): void;
}

interface MattermostWebSocketEnvelope {
  readonly event?: string;
  readonly status?: string;
  readonly seq_reply?: number;
  readonly data?: Readonly<Record<string, unknown>>;
}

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
  return {
    id: requireString(record, "id"),
    user_id: requireString(record, "user_id"),
    channel_id: requireString(record, "channel_id"),
    root_id: requireString(record, "root_id"),
    message: requireString(record, "message"),
    create_at: requireNumber(record, "create_at"),
    ...(props === undefined
      ? {}
      : { props: props as Readonly<Record<string, unknown>> }),
  };
}

export function parseMattermostPostedEvent(
  value: unknown,
): MattermostPostedEvent | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const envelope = value as MattermostWebSocketEnvelope;
  if (envelope.event !== "posted") return undefined;
  const serializedPost = envelope.data?.post;
  if (typeof serializedPost !== "string") {
    throw new Error("Mattermost posted event is missing serialized post data");
  }
  return {
    event: "posted",
    post: parsePost(JSON.parse(serializedPost)),
  };
}

function websocketUrl(baseUrl: URL): URL {
  const url = new URL("api/v4/websocket", baseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url;
}

export class MattermostClient implements MattermostBotClient {
  readonly #baseUrl: URL;
  readonly #token: string;
  readonly #fetch: typeof fetch;
  #socket: WebSocket | undefined;
  #listener: MattermostPostListener | undefined;
  #closing = false;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #reconnectAttempt = 0;
  #user?: MattermostUser;

  constructor(
    baseUrl: URL,
    token: string,
    fetchImplementation: typeof fetch = fetch,
  ) {
    this.#baseUrl = baseUrl;
    this.#token = token;
    this.#fetch = fetchImplementation;
  }

  get user(): MattermostUser | undefined {
    return this.#user;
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
      const detail = (await response.text()).slice(0, 500);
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

  async createPost(input: CreateMattermostPostInput): Promise<MattermostPost> {
    const value = await this.#request("api/v4/posts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        channel_id: input.channelId,
        message: input.message,
        ...(input.rootId === undefined || input.rootId === ""
          ? {}
          : { root_id: input.rootId }),
        ...(input.props === undefined ? {} : { props: input.props }),
      }),
    });
    return parsePost(value);
  }

  async postsSince(
    channelId: string,
    since: number,
  ): Promise<MattermostPostSweep> {
    if (!Number.isSafeInteger(since) || since < 0) {
      throw new Error("Mattermost post cursor must be a non-negative integer");
    }
    const value = await this.#request(
      `api/v4/channels/${encodeURIComponent(channelId)}/posts?since=${since}`,
    );
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("Mattermost channel posts response is invalid");
    }
    const response = value as Readonly<Record<string, unknown>>;
    const rawPosts = response.posts;
    const rawOrder = response.order;
    if (
      rawPosts === null ||
      typeof rawPosts !== "object" ||
      Array.isArray(rawPosts)
    ) {
      throw new Error("Mattermost channel posts response is missing posts");
    }
    if (
      !Array.isArray(rawOrder) ||
      rawOrder.some((postId) => typeof postId !== "string")
    ) {
      throw new Error("Mattermost channel posts response is missing order");
    }

    const orderedIds = rawOrder as string[];
    if (new Set(orderedIds).size !== orderedIds.length) {
      throw new Error("Mattermost channel posts response repeats an ordered post");
    }
    const posts = orderedIds.map((postId) => {
      if (!Object.hasOwn(rawPosts, postId)) {
        throw new Error("Mattermost channel posts response omits an ordered post");
      }
      const post = parsePost((rawPosts as Readonly<Record<string, unknown>>)[postId]);
      if (post.id !== postId) {
        throw new Error("Mattermost channel posts response has a mismatched post ID");
      }
      return post;
    }).sort(
      (left, right) => left.create_at - right.create_at ||
        left.id.localeCompare(right.id),
    );
    return {
      posts,
      // The pinned server's GetPostsSince query has a non-pageable LIMIT 1000.
      // Exactly 1000 cannot prove completeness, so the durable cursor must not
      // advance and silently skip a larger backlog.
      complete: orderedIds.length < 1_000,
    };
  }

  async start(listener: MattermostPostListener): Promise<MattermostUser> {
    if (this.#listener !== undefined) {
      throw new Error("Mattermost client is already started");
    }
    const user = await this.currentUser();
    this.#listener = listener;
    this.#closing = false;
    await this.#connect(true);
    return user;
  }

  close(): void {
    this.#closing = true;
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
    const socket = new WebSocket(websocketUrl(this.#baseUrl));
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
        if (typeof event.data !== "string") return;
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
          }
          const posted = parseMattermostPostedEvent(envelope);
          if (posted !== undefined && this.#listener !== undefined) {
            void Promise.resolve(this.#listener(posted)).catch((error) => {
              console.error(JSON.stringify({
                event: "mattermost_post_handler_failed",
                message: error instanceof Error ? error.message : String(error),
                post_id: posted.post.id,
              }));
            });
          }
        } catch (error) {
          console.warn(JSON.stringify({
            event: "mattermost_websocket_message_rejected",
            message: error instanceof Error ? error.message : String(error),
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
        if (!authenticated && initial) {
          reject(new Error("Mattermost WebSocket closed before authentication"));
        }
        if (!this.#closing && this.#socket === socket) {
          this.#scheduleReconnect();
        }
      });
    });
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
          message: error instanceof Error ? error.message : String(error),
        }));
        this.#scheduleReconnect();
      });
    }, delay);
  }
}
