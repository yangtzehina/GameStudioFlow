import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import {
  MattermostClient,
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
      props: { integration: "gamestudioflow" },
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
