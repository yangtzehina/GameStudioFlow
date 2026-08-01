import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import {
  MATTERMOST_IDEMPOTENCY_PROP,
  MattermostClient,
  parseMattermostPostEvent,
  parseMattermostPostedEvent,
} from "../src/features/mattermost/client.ts";

const POST = {
  id: "p".repeat(26),
  user_id: "u".repeat(26),
  channel_id: "c".repeat(26),
  root_id: "",
  message: "@gamestudioflow-agent help",
  create_at: 123,
  props: {},
};

class TestWebSocket extends EventTarget {
  readonly sent: string[] = [];

  send(value: string): void {
    this.sent.push(value);
  }

  open(): void {
    this.dispatchEvent(new Event("open"));
  }

  message(value: unknown): void {
    this.dispatchEvent(new MessageEvent("message", {
      data: JSON.stringify(value),
    }));
  }

  close(): void {
    this.dispatchEvent(new Event("close"));
  }
}

test("parses Mattermost posted WebSocket events and ignores other events", () => {
  assert.deepEqual(parseMattermostPostedEvent({
    event: "posted",
    data: { post: JSON.stringify(POST) },
  }), { event: "posted", post: POST });
  assert.equal(parseMattermostPostedEvent({ event: "hello", data: {} }), undefined);
  assert.throws(
    () => parseMattermostPostedEvent({ event: "posted", data: {} }),
    /serialized post/,
  );
});

test("normalizes created, edited, and deleted post events with safe file metadata", () => {
  const richPost = {
    ...POST,
    update_at: 456,
    edit_at: 455,
    delete_at: 789,
    file_ids: ["f".repeat(26)],
    metadata: {
      token: "must-not-be-copied",
      files: [{
        id: "f".repeat(26),
        name: "design.png",
        extension: "png",
        mime_type: "image/png",
        size: 42,
      }],
    },
  };
  assert.deepEqual(parseMattermostPostEvent({
    event: "post_edited",
    data: { post: JSON.stringify(richPost) },
  }), {
    event: "post_edited",
    post: {
      ...POST,
      update_at: 456,
      edit_at: 455,
      delete_at: 789,
      file_ids: ["f".repeat(26)],
      files: [{
        id: "f".repeat(26),
        name: "design.png",
        extension: "png",
        mime_type: "image/png",
        size: 42,
      }],
    },
  });
  assert.deepEqual(parseMattermostPostEvent({
    event: "post_deleted",
    data: {
      post: JSON.stringify(richPost),
      delete_by: "a".repeat(26),
    },
  }), {
    event: "post_deleted",
    deleteBy: "a".repeat(26),
    post: {
      ...POST,
      update_at: 456,
      edit_at: 455,
      delete_at: 789,
      file_ids: ["f".repeat(26)],
      files: [{
        id: "f".repeat(26),
        name: "design.png",
        extension: "png",
        mime_type: "image/png",
        size: 42,
      }],
    },
  });
  assert.equal(parseMattermostPostEvent({ event: "hello" }), undefined);
  assert.equal(parseMattermostPostedEvent({
    event: "post_edited",
    data: { post: JSON.stringify(richPost) },
  }), undefined);
  assert.doesNotMatch(
    JSON.stringify(parseMattermostPostEvent({
      event: "posted",
      data: { post: JSON.stringify(richPost) },
    })),
    /must-not-be-copied/,
  );
});

test("WebSocket health detects sequence gaps and stays degraded after disconnect", async () => {
  let socket: TestWebSocket | undefined;
  const received: string[] = [];
  const client = new MattermostClient(
    new URL("http://mattermost.invalid"),
    "secret",
    (async () => Response.json({
      id: "b".repeat(26),
      username: "gamestudioflow-agent",
    })) as typeof fetch,
    () => {
      socket = new TestWebSocket();
      return socket as unknown as WebSocket;
    },
  );
  const starting = client.startEvents((event) => {
    received.push(event.post.id);
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(socket);
  assert.deepEqual(client.conversationEventsHealth(), {
    authenticated: false,
    continuous: false,
  });
  socket.open();
  socket.message({ status: "OK", seq_reply: 1 });
  await starting;
  assert.deepEqual(client.conversationEventsHealth(), {
    authenticated: true,
    continuous: true,
  });

  socket.message({
    event: "posted",
    seq: 7,
    data: { post: JSON.stringify(POST) },
  });
  socket.message({
    event: "posted",
    seq: 9,
    data: { post: JSON.stringify({ ...POST, id: "q".repeat(26) }) },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(received.length, 2);
  assert.deepEqual(client.conversationEventsHealth(), {
    authenticated: true,
    continuous: false,
  });

  socket.close();
  assert.deepEqual(client.conversationEventsHealth(), {
    authenticated: false,
    continuous: false,
  });
  client.close();
});

test("WebSocket health degrades on missing sequence, parse, or durable handler failure", async (t) => {
  async function connectedClient(
    listener: Parameters<MattermostClient["startEvents"]>[0],
  ): Promise<Readonly<{
    client: MattermostClient;
    socket: TestWebSocket;
  }>> {
    let socket: TestWebSocket | undefined;
    const client = new MattermostClient(
      new URL("http://mattermost.invalid"),
      "secret",
      (async () => Response.json({
        id: "b".repeat(26),
        username: "gamestudioflow-agent",
      })) as typeof fetch,
      () => {
        socket = new TestWebSocket();
        return socket as unknown as WebSocket;
      },
    );
    const starting = client.startEvents(listener);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(socket);
    socket.open();
    socket.message({ status: "OK", seq_reply: 1 });
    await starting;
    return { client, socket };
  }

  await t.test("missing event sequence", async () => {
    let handled = 0;
    const { client, socket } = await connectedClient(() => {
      handled += 1;
    });
    try {
      socket.message({
        event: "posted",
        data: { post: JSON.stringify(POST) },
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(handled, 1);
      assert.deepEqual(client.conversationEventsHealth(), {
        authenticated: true,
        continuous: false,
      });
    } finally {
      client.close();
    }
  });

  await t.test("target event parse failure", async () => {
    const { client, socket } = await connectedClient(() => undefined);
    try {
      socket.message({ event: "posted", seq: 1, data: {} });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(client.conversationEventsHealth(), {
        authenticated: true,
        continuous: false,
      });
    } finally {
      client.close();
    }
  });

  await t.test("durable handler failure", async () => {
    const { client, socket } = await connectedClient(() => {
      throw new Error("durable ingest failed");
    });
    try {
      socket.message({
        event: "posted",
        seq: 1,
        data: { post: JSON.stringify(POST) },
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(client.conversationEventsHealth(), {
        authenticated: true,
        continuous: false,
      });
    } finally {
      client.close();
    }
  });
});

test("Mattermost REST client authenticates and creates thread posts", async () => {
  const cappedPosts = Object.fromEntries(
    Array.from({ length: 1_000 }, (_, index) => {
      const id = index.toString().padStart(26, "0");
      return [id, { ...POST, id, create_at: index + 1 }];
    }),
  );
  const requests: Array<{
    readonly url: string;
    readonly authorization: string | undefined;
    readonly body: unknown;
  }> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const bodyText = Buffer.concat(chunks).toString("utf8");
    requests.push({
      url: request.url ?? "",
      authorization: request.headers.authorization,
      body: bodyText === "" ? undefined : JSON.parse(bodyText),
    });
    response.writeHead(200, { "content-type": "application/json" });
    if (request.url === "/api/v4/users/me") {
      response.end(JSON.stringify({
        id: "b".repeat(26),
        username: "gamestudioflow-agent",
      }));
      return;
    }
    if (request.url?.startsWith(`/api/v4/channels/${"c".repeat(26)}/posts?`)) {
      if (request.url.endsWith("since=200")) {
        response.end(JSON.stringify({
          order: Object.keys(cappedPosts),
          posts: cappedPosts,
        }));
        return;
      }
      response.end(JSON.stringify({
        order: [POST.id],
        posts: { [POST.id]: POST },
      }));
      return;
    }
    response.end(JSON.stringify({
      ...POST,
      user_id: "b".repeat(26),
      root_id: "r".repeat(26),
      message: "queued",
    }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address() as AddressInfo;
    const client = new MattermostClient(
      new URL(`http://127.0.0.1:${address.port}`),
      "bot-secret",
    );
    assert.equal((await client.currentUser()).username, "gamestudioflow-agent");
    await client.createPost({
      channelId: "c".repeat(26),
      rootId: "r".repeat(26),
      message: "queued",
      props: { integration: "gamestudioflow" },
      idempotencyKey: "reply:source:queued",
    });
    assert.deepEqual(await client.postsSince("c".repeat(26), 100), {
      posts: [POST],
      complete: true,
    });
    assert.equal(
      (await client.postsSince("c".repeat(26), 200)).complete,
      false,
    );
    assert.equal(requests.length, 4);
    assert.equal(requests[0]?.authorization, "Bearer bot-secret");
    assert.deepEqual(requests[1]?.body, {
      channel_id: "c".repeat(26),
      root_id: "r".repeat(26),
      message: "queued",
      props: {
        integration: "gamestudioflow",
        [MATTERMOST_IDEMPOTENCY_PROP]: "reply:source:queued",
      },
    });
    assert.equal(
      requests[2]?.url,
      `/api/v4/channels/${"c".repeat(26)}/posts?since=100`,
    );
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
});

test("reads exact posts, complete threads, and explicit channel pages", async () => {
  const root = {
    ...POST,
    id: "r".repeat(26),
    root_id: "",
    message: "root",
    create_at: 1,
  };
  const replyA = {
    ...POST,
    id: "a".repeat(26),
    root_id: root.id,
    message: "a",
    create_at: 2,
  };
  const replyB = {
    ...POST,
    id: "b".repeat(26),
    root_id: root.id,
    message: "b",
    create_at: 3,
  };
  const urls: string[] = [];
  const fakeFetch = (async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    urls.push(`${url.pathname}${url.search}`);
    let body: unknown;
    if (url.pathname === `/api/v4/posts/${replyA.id}`) {
      body = replyA;
    } else if (url.pathname === `/api/v4/posts/${root.id}/thread`) {
      if (url.searchParams.has("fromPost")) {
        body = {
          order: [root.id, replyB.id],
          posts: { [root.id]: root, [replyB.id]: replyB },
          has_next: false,
        };
      } else {
        body = {
          order: [root.id, replyA.id],
          posts: { [root.id]: root, [replyA.id]: replyA },
          has_next: true,
        };
      }
    } else if (url.pathname === `/api/v4/channels/${POST.channel_id}/posts`) {
      body = {
        order: [replyB.id, replyA.id],
        posts: { [replyA.id]: replyA, [replyB.id]: replyB },
        has_next: true,
        next_post_id: replyA.id,
      };
    } else if (url.pathname === `/api/v4/channels/${POST.channel_id}`) {
      body = {
        id: POST.channel_id,
        type: "P",
        display_name: "private-name",
        token: "must-not-be-copied",
      };
    } else if (
      url.pathname ===
        `/api/v4/channels/${POST.channel_id}/members/${POST.user_id}`
    ) {
      body = {
        channel_id: POST.channel_id,
        user_id: POST.user_id,
        roles: "channel_user",
      };
    } else {
      return new Response("missing", { status: 404 });
    }
    return Response.json(body);
  }) as typeof fetch;
  const client = new MattermostClient(
    new URL("http://mattermost.invalid"),
    "secret",
    fakeFetch,
  );

  assert.deepEqual(await client.getPost(replyA.id), replyA);
  assert.deepEqual(await client.getThread(replyA.id), [root, replyA, replyB]);
  assert.equal(
    urls[2],
    `/api/v4/posts/${root.id}/thread?perPage=200&direction=down`,
  );
  assert.equal(
    urls[3],
    `/api/v4/posts/${root.id}/thread?perPage=200&direction=down&fromPost=${replyA.id}&fromCreateAt=2`,
  );
  assert.deepEqual(await client.channelPostsPage(POST.channel_id, {
    page: 2,
    perPage: 2,
  }), {
    posts: [replyB, replyA],
    page: 2,
    perPage: 2,
    hasNext: true,
    nextPostId: replyA.id,
  });
  assert.equal(
    urls.at(-1),
    `/api/v4/channels/${POST.channel_id}/posts?page=2&per_page=2`,
  );
  assert.deepEqual(await client.getChannel(POST.channel_id), {
    id: POST.channel_id,
    type: "P",
  });
  assert.equal(urls.at(-1), `/api/v4/channels/${POST.channel_id}`);
  assert.deepEqual(
    await client.getChannelMember(POST.channel_id, POST.user_id),
    { channelId: POST.channel_id, userId: POST.user_id },
  );
});

test("overlaps since sweeps and reconciles only the authenticated Bot's post", async () => {
  const botId = "b".repeat(26);
  const root = {
    ...POST,
    id: "r".repeat(26),
    root_id: "",
    message: "root",
    create_at: 1,
  };
  const owned = {
    ...POST,
    id: "o".repeat(26),
    user_id: botId,
    root_id: root.id,
    message: "answer",
    create_at: 2,
    props: { [MATTERMOST_IDEMPOTENCY_PROP]: "outbox:answer" },
  };
  const other = {
    ...owned,
    id: "x".repeat(26),
    user_id: "x".repeat(26),
  };
  const urls: string[] = [];
  const fakeFetch = (async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    urls.push(`${url.pathname}${url.search}`);
    if (url.pathname === "/api/v4/users/me") {
      return Response.json({ id: botId, username: "coding-agent" });
    }
    if (url.pathname === `/api/v4/channels/${POST.channel_id}/posts`) {
      return Response.json({
        order: [owned.id],
        posts: { [owned.id]: owned },
      });
    }
    if (url.pathname === `/api/v4/posts/${root.id}`) {
      return Response.json(root);
    }
    if (url.pathname === `/api/v4/posts/${root.id}/thread`) {
      return Response.json({
        order: [root.id, other.id, owned.id],
        posts: { [root.id]: root, [other.id]: other, [owned.id]: owned },
        has_next: false,
      });
    }
    return new Response("missing", { status: 404 });
  }) as typeof fetch;
  const client = new MattermostClient(
    new URL("http://mattermost.invalid"),
    "secret",
    fakeFetch,
  );

  assert.deepEqual(
    await client.postsSince(POST.channel_id, 100, { overlapMs: 10 }),
    { posts: [owned], complete: true },
  );
  assert.equal(
    urls[0],
    `/api/v4/channels/${POST.channel_id}/posts?since=90`,
  );
  assert.deepEqual(await client.findOwnPostByIdempotencyKey({
    channelId: POST.channel_id,
    threadId: root.id,
    idempotencyKey: "outbox:answer",
  }), owned);
  assert.deepEqual(await client.ownPostsInThread(root.id), [owned]);
  assert.deepEqual(await client.findOwnPostByIdempotencyKey({
    channelId: POST.channel_id,
    idempotencyKey: "outbox:answer",
  }), owned);
  assert.deepEqual(
    (await client.ownPostsInChannelPage(POST.channel_id)).posts,
    [owned],
  );
});

test("redacts the configured token from Mattermost HTTP errors", async () => {
  const client = new MattermostClient(
    new URL("http://mattermost.invalid"),
    "bot-secret",
    (async () => new Response(
      "upstream reflected bot-secret",
      { status: 500 },
    )) as typeof fetch,
  );
  await assert.rejects(
    () => client.currentUser(),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, /bot-secret/);
      assert.match(error.message, /\[REDACTED\]/);
      return true;
    },
  );
});
