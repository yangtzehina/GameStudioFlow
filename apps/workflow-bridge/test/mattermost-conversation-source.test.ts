import assert from "node:assert/strict";
import test from "node:test";

import type {
  ConversationSourcePort,
  ReadConversationSourceInputV1,
  ReadConversationSourceResultV1,
} from
  "../src/application/conversations/contracts.ts";
import type { ConversationSourceMessageV1 } from
  "../src/application/conversations/types.ts";
import type {
  MattermostConversationClient,
  MattermostPost,
  MattermostPostPage,
} from "../src/features/mattermost/client.ts";
import {
  MATTERMOST_CODING_CONTEXT_POLICY,
  MattermostCodingConversationSource,
  MattermostConversationSource,
} from
  "../src/features/mattermost/conversation-source.ts";

const CHANNEL_ID = "c".repeat(26);
const USER_ID = "u".repeat(26);

function post(
  id: string,
  createAt: number,
  overrides: Partial<MattermostPost> = {},
): MattermostPost {
  return {
    id,
    user_id: USER_ID,
    channel_id: CHANNEL_ID,
    root_id: "",
    message: `message-${id}`,
    create_at: createAt,
    update_at: createAt,
    edit_at: 0,
    delete_at: 0,
    file_ids: [],
    ...overrides,
  };
}

function input(
  mode: ReadConversationSourceInputV1["mode"],
  cutoffAt: number,
  cutoffMessageId: string,
): ReadConversationSourceInputV1 {
  return {
    scope: {
      provider: "mattermost",
      channelId: CHANNEL_ID,
      ...(mode === "thread" ? { threadId: "root" } : {}),
    },
    cutoff: {
      sourceCursor: `${cutoffAt}:${cutoffMessageId}`,
      createdAt: new Date(cutoffAt).toISOString(),
      messageId: cutoffMessageId,
    },
    mode,
    suggestedMaxMessages: 2,
    suggestedMaxContentBytes: 10_000,
  };
}

function sourceClient(overrides: {
  readonly getPost?: (postId: string) => Promise<MattermostPost>;
  readonly getThread?: (postId: string) => Promise<readonly MattermostPost[]>;
  readonly channelPostsPage?: (
    channelId: string,
    options?: { readonly page?: number; readonly perPage?: number },
  ) => Promise<MattermostPostPage>;
}): MattermostConversationClient {
  return overrides as unknown as MattermostConversationClient;
}

function sourceMessageFixture(
  messageId: string,
  createdAt: number,
  threadId: string,
  content = messageId,
): ConversationSourceMessageV1 {
  return {
    provider: "mattermost",
    channelId: CHANNEL_ID,
    threadId,
    messageId,
    authorSubjectId: USER_ID,
    createdAt: new Date(createdAt).toISOString(),
    updatedAt: new Date(createdAt).toISOString(),
    sourceRevision: createdAt,
    content,
    attachments: [],
  };
}

function codingInput(cutoffAt: number): ReadConversationSourceInputV1 {
  return {
    scope: {
      provider: "mattermost",
      channelId: CHANNEL_ID,
      threadId: "root",
    },
    cutoff: {
      sourceCursor: `${cutoffAt}:trigger`,
      createdAt: new Date(cutoffAt).toISOString(),
      messageId: "trigger",
    },
    mode: "coding_context",
    suggestedMaxMessages: 300,
    suggestedMaxContentBytes: 100 * 1_024,
  };
}

function sourceResult(
  messages: readonly ConversationSourceMessageV1[],
  cutoffAt: number,
  options: { readonly complete?: boolean; readonly capturedAt?: number } = {},
): ReadConversationSourceResultV1 {
  return {
    complete: options.complete ?? true,
    capturedAt: new Date(options.capturedAt ?? cutoffAt + 1_000).toISOString(),
    sourceCursor: `${cutoffAt}:trigger`,
    messages,
  };
}

test("MattermostConversationSource reads a complete thread through a stable cutoff", async () => {
  const root = post("root", 1_000);
  const deleted = post("b", 2_000, {
    root_id: root.id,
    message: "deleted secret body",
    delete_at: 2_500,
  });
  const cutoff = post("m", 3_000, {
    root_id: root.id,
    file_ids: ["file-b", "file-a"],
    files: [{
      id: "file-a",
      name: "design.png",
      extension: "png",
      mime_type: "image/png",
      size: 42,
    }, {
      id: "metadata-only",
      name: "notes.txt",
      mime_type: "text/plain",
      size: 7,
    }],
  });
  const equalButAfter = post("z", 3_000, { root_id: root.id });
  const later = post("later", 4_000, { root_id: root.id });
  const client = sourceClient({
    getPost: async (postId) => {
      assert.equal(postId, cutoff.id);
      return cutoff;
    },
    getThread: async (postId) => {
      assert.equal(postId, root.id);
      return [later, cutoff, root, equalButAfter, deleted];
    },
  });
  const source = new MattermostConversationSource(client, {
    now: () => new Date(9_000),
  });

  const result = await source.read(input("thread", 3_000, cutoff.id));
  assert.equal(result.complete, true);
  assert.equal(result.capturedAt, new Date(9_000).toISOString());
  assert.equal(result.sourceCursor, "3000:m");
  assert.deepEqual(result.messages.map((message) => message.messageId), [
    root.id,
    deleted.id,
    cutoff.id,
  ]);
  assert.equal(result.messages[0]?.threadId, root.id);
  assert.equal(result.messages[1]?.content, undefined);
  assert.equal(result.messages[1]?.deletedAt, new Date(2_500).toISOString());
  assert.deepEqual(result.messages[2]?.attachments, [{
    attachmentId: "file-a",
    fileName: "design.png",
    mediaType: "image/png",
    sizeBytes: 42,
  }, {
    attachmentId: "file-b",
  }, {
    attachmentId: "metadata-only",
    fileName: "notes.txt",
    mediaType: "text/plain",
    sizeBytes: 7,
  }]);
  assert.doesNotMatch(JSON.stringify(result), /deleted secret body|https?:\/\//);
});

test("channel tail reads pages only until the bounded tail is proven", async () => {
  const requestedPages: number[] = [];
  const pages = [
    [post("future", 5_000), post("cutoff", 4_000), post("three", 3_000)],
    [post("two", 2_000), post("one", 1_000)],
    [post("old", 500)],
  ];
  const client = sourceClient({
    getPost: async () => pages[0]?.[1] as MattermostPost,
    channelPostsPage: async (channelId, options = {}) => {
      assert.equal(channelId, CHANNEL_ID);
      assert.equal(options.perPage, 200);
      const pageNumber = options.page ?? 0;
      requestedPages.push(pageNumber);
      const posts = pages[pageNumber] ?? [];
      return {
        posts,
        page: pageNumber,
        perPage: 200,
        hasNext: pageNumber < 2,
      };
    },
  });
  const source = new MattermostConversationSource(client, {
    now: () => new Date(9_000),
  });

  const result = await source.read(input("channel_tail", 4_000, "cutoff"));
  assert.deepEqual(requestedPages, [0, 1, 0, 1]);
  assert.deepEqual(result.messages.map((message) => message.messageId), [
    "one",
    "two",
    "three",
    "cutoff",
  ]);
  assert.equal(result.complete, true);
});

test("channel tail exclusion keeps primary Thread traffic out of its budget", async () => {
  const trigger = post("trigger", 4_000, { root_id: "root" });
  const targetReply = post("target-reply", 3_000, { root_id: "root" });
  const ambient = [
    post("ambient-3", 2_000),
    post("ambient-2", 1_900),
    post("ambient-1", 1_800),
  ];
  const requestedPages: number[] = [];
  const client = sourceClient({
    getPost: async () => trigger,
    channelPostsPage: async (_channelId, options = {}) => {
      const pageNumber = options.page ?? 0;
      requestedPages.push(pageNumber);
      return {
        posts: pageNumber === 0 ? [trigger, targetReply] : ambient,
        page: pageNumber,
        perPage: 200,
        hasNext: pageNumber === 0,
      };
    },
  });
  const source = new MattermostConversationSource(client);
  const request = {
    ...input("channel_tail", 4_000, "trigger"),
    scope: {
      provider: "mattermost",
      channelId: CHANNEL_ID,
      threadId: "root",
    },
  } as const;

  const result = await source.read(request);
  assert.deepEqual(requestedPages, [0, 1, 0, 1]);
  assert.equal(
    result.messages.filter((message) => message.threadId !== "root").length,
    3,
  );
});

test("channel range exhausts all provider pages", async () => {
  const requestedPages: number[] = [];
  const pages = [[post("three", 3_000)], [post("two", 2_000)], [post("one", 1_000)]];
  const client = sourceClient({
    getPost: async () => pages[0]?.[0] as MattermostPost,
    channelPostsPage: async (_channelId, options = {}) => {
      const pageNumber = options.page ?? 0;
      requestedPages.push(pageNumber);
      return {
        posts: pages[pageNumber] ?? [],
        page: pageNumber,
        perPage: 200,
        hasNext: pageNumber < 2,
      };
    },
  });
  const source = new MattermostConversationSource(client);

  const result = await source.read(input("channel_range", 3_000, "three"));
  assert.deepEqual(requestedPages, [0, 1, 2, 0, 1, 2]);
  assert.deepEqual(result.messages.map((message) => message.messageId), [
    "one",
    "two",
    "three",
  ]);
});

test("channel pagination fails closed when pages repeat or do not advance", async () => {
  const repeated = post("same", 1_000);
  const duplicateSource = new MattermostConversationSource(sourceClient({
    getPost: async () => post("cutoff", 2_000),
    channelPostsPage: async (_channelId, options = {}) => ({
      posts: [repeated],
      page: options.page ?? 0,
      perPage: 200,
      hasNext: true,
    }),
  }));
  await assert.rejects(
    () => duplicateSource.read(input("channel_range", 2_000, "cutoff")),
    /repeated post same; completeness is unknown/,
  );

  const stalledSource = new MattermostConversationSource(sourceClient({
    getPost: async () => post("cutoff", 2_000),
    channelPostsPage: async (_channelId, options = {}) => ({
      posts: [],
      page: options.page ?? 0,
      perPage: 200,
      hasNext: true,
    }),
  }));
  await assert.rejects(
    () => stalledSource.read(input("channel_range", 2_000, "cutoff")),
    /next page without progress/,
  );
});

test("thread mode rejects missing scope and unrelated posts", async () => {
  const source = new MattermostConversationSource(sourceClient({
    getPost: async () => post("other", 2_000, {
      root_id: "different-root",
    }),
    getThread: async () => [
      post("root", 1_000),
      post("other", 2_000, { root_id: "different-root" }),
    ],
  }));
  await assert.rejects(
    () => source.read({
      ...input("thread", 2_000, "other"),
      scope: { provider: "mattermost", channelId: CHANNEL_ID },
    }),
    /requires scope.threadId/,
  );
  await assert.rejects(
    () => source.read(input("thread", 2_000, "other")),
    /contains an unrelated post/,
  );
});

test("cutoff revision drift from the indexed event fails closed", async () => {
  const root = post("root", 1_000);
  const first = post("cutoff", 2_000, {
    root_id: root.id,
    message: "first body",
  });
  const stable = post("cutoff", 2_000, {
    root_id: root.id,
    message: "stable body",
    update_at: 2_500,
    edit_at: 2_500,
  });
  const reads = [first, stable];
  let exactReads = 0;
  let threadReads = 0;
  const source = new MattermostConversationSource(sourceClient({
    getPost: async () => reads[exactReads++] as MattermostPost,
    getThread: async () => {
      threadReads += 1;
      return [root, first];
    },
  }));

  await assert.rejects(
    () => source.read(input("thread", 2_000, "cutoff")),
    /cutoff revision does not match the indexed event/,
  );
  assert.equal(exactReads, 2);
  assert.equal(threadReads, 2);
});

test("a non-trigger message that changes during both captures fails closed", async () => {
  const root = post("root", 1_000);
  const cutoff = post("cutoff", 3_000, {
    root_id: root.id,
  });
  const first = post("reply", 2_000, {
    root_id: root.id,
    message: "v1",
  });
  const second = post("reply", 2_000, {
    root_id: root.id,
    message: "v2",
    update_at: 2_100,
  });
  const third = post("reply", 2_000, {
    root_id: root.id,
    message: "v3",
    update_at: 2_200,
  });
  let threadReads = 0;
  const source = new MattermostConversationSource(sourceClient({
    getPost: async () => cutoff,
    getThread: async () => {
      threadReads += 1;
      const reply = [first, second, second, third][threadReads - 1];
      return [root, reply as MattermostPost, cutoff];
    },
  }));

  await assert.rejects(
    () => source.read(input("thread", 3_000, "cutoff")),
    /remained unstable after one retry/,
  );
  assert.equal(threadReads, 4);
});

test("stable edits and deletes after the cutoff cannot enter the snapshot", async (t) => {
  const root = post("root", 1_000);
  const cutoff = post("cutoff", 3_000, { root_id: root.id });

  for (const fixture of [{
    name: "edit",
    changed: post("reply", 2_000, {
      root_id: root.id,
      message: "edited after trigger",
      update_at: 4_000,
      edit_at: 4_000,
    }),
  }, {
    name: "delete",
    changed: post("reply", 2_000, {
      root_id: root.id,
      message: "body that must not cross the cutoff",
      delete_at: 4_000,
    }),
  }] as const) {
    await t.test(fixture.name, async () => {
      const source = new MattermostConversationSource(sourceClient({
        getPost: async () => cutoff,
        getThread: async () => [root, fixture.changed, cutoff],
      }));
      await assert.rejects(
        () => source.read(input("thread", 3_000, "cutoff")),
        /revision after the frozen cutoff/,
      );
    });
  }
});

test("coding context combines bounded Thread and non-Thread channel history", async () => {
  const thread = [
    sourceMessageFixture("root", 1_000, "root"),
    ...Array.from({ length: 203 }, (_, index) =>
      sourceMessageFixture(
        `thread-${String(index + 1).padStart(3, "0")}`,
        1_001 + index,
        "root",
      )),
    sourceMessageFixture("trigger", 1_204, "root"),
  ];
  const ambient = Array.from({ length: 55 }, (_, index) =>
    sourceMessageFixture(
      `ambient-${String(index).padStart(2, "0")}`,
      100 + index,
      `ambient-root-${index}`,
    )
  );
  const channel = [
    ...ambient,
    sourceMessageFixture("trigger", 1_204, "root"),
  ];
  const calls: ReadConversationSourceInputV1[] = [];
  const base: ConversationSourcePort = {
    read: async (request) => {
      calls.push(request);
      return request.mode === "thread"
        ? sourceResult(thread, 1_204, { capturedAt: 2_300 })
        : sourceResult(channel, 1_204, { capturedAt: 2_400 });
    },
  };
  const source = new MattermostCodingConversationSource(base);

  const result = await source.read({
    ...codingInput(1_204),
    mandatoryMessageIds: ["thread-001"],
  });
  const selectedThread = result.messages.filter((message) =>
    message.threadId === "root"
  );
  const selectedAmbient = result.messages.filter((message) =>
    message.threadId !== "root"
  );
  assert.equal(selectedThread.length, 200);
  assert.equal(selectedAmbient.length, 50);
  assert.ok(selectedThread.some((message) => message.messageId === "root"));
  assert.ok(selectedThread.some((message) => message.messageId === "trigger"));
  assert.ok(
    selectedThread.some((message) => message.messageId === "thread-001"),
  );
  assert.equal(
    selectedThread.some((message) => message.messageId === "thread-002"),
    false,
  );
  assert.ok(
    selectedThread.some((message) => message.messageId === "thread-007"),
  );
  assert.equal(
    selectedAmbient.some((message) => message.messageId === "ambient-00"),
    false,
  );
  assert.ok(
    selectedAmbient.some((message) => message.messageId === "ambient-05"),
  );
  assert.equal(result.availableMessageCount, 260);
  assert.deepEqual(result.truncationReasons, ["message_limit"]);
  assert.equal(result.capturedAt, new Date(2_400).toISOString());
  assert.deepEqual(calls.map((call) => ({
    mode: call.mode,
    maxMessages: call.suggestedMaxMessages,
    maxBytes: call.suggestedMaxContentBytes,
    threadId: call.scope.threadId,
  })), [{
    mode: "thread",
    maxMessages: MATTERMOST_CODING_CONTEXT_POLICY.threadMaxMessages,
    maxBytes: MATTERMOST_CODING_CONTEXT_POLICY.threadMaxContentBytes,
    threadId: "root",
  }, {
    mode: "channel_tail",
    maxMessages: MATTERMOST_CODING_CONTEXT_POLICY.channelMaxMessages,
    maxBytes: MATTERMOST_CODING_CONTEXT_POLICY.channelMaxContentBytes,
    threadId: "root",
  }]);
  assert.deepEqual(
    [...result.messages].sort((left, right) =>
      Date.parse(left.createdAt) - Date.parse(right.createdAt) ||
      left.messageId.localeCompare(right.messageId)
    ),
    result.messages,
  );
});

test("coding context enforces independent Thread and channel byte budgets", async () => {
  const kibibytes = (count: number): string => "x".repeat(count * 1_024);
  const root = sourceMessageFixture("root", 1_000, "root", kibibytes(1));
  const trigger = sourceMessageFixture(
    "trigger",
    2_000,
    "root",
    kibibytes(1),
  );
  const replies = Array.from({ length: 10 }, (_, index) =>
    sourceMessageFixture(
      `reply-${index}`,
      1_100 + index,
      "root",
      kibibytes(10),
    )
  );
  const ambient = Array.from({ length: 10 }, (_, index) =>
    sourceMessageFixture(
      `ambient-${index}`,
      100 + index,
      `ambient-${index}`,
      kibibytes(5),
    )
  );
  const base: ConversationSourcePort = {
    read: async (request) => request.mode === "thread"
      ? sourceResult([root, ...replies, trigger], 2_000)
      : sourceResult([...ambient, trigger], 2_000),
  };
  const source = new MattermostCodingConversationSource(base);

  const result = await source.read(codingInput(2_000));
  const selectedThread = result.messages.filter((message) =>
    message.threadId === "root"
  );
  const selectedAmbient = result.messages.filter((message) =>
    message.threadId !== "root"
  );
  const byteLength = (messages: readonly ConversationSourceMessageV1[]) =>
    messages.reduce(
      (total, message) => total + Buffer.byteLength(message.content ?? ""),
      0,
    );
  assert.equal(selectedThread.length, 7);
  assert.equal(
    byteLength(selectedThread),
    52 * 1_024,
  );
  assert.equal(selectedAmbient.length, 4);
  assert.equal(
    byteLength(selectedAmbient),
    MATTERMOST_CODING_CONTEXT_POLICY.channelMaxContentBytes,
  );
  assert.ok(selectedThread.some((message) => message.messageId === "root"));
  assert.ok(selectedThread.some((message) => message.messageId === "trigger"));
  assert.equal(result.availableMessageCount, 22);
  assert.deepEqual(result.truncationReasons, ["content_byte_limit"]);
});

test("coding context rejects incomplete component reads", async () => {
  const trigger = sourceMessageFixture("trigger", 2_000, "root");
  const root = sourceMessageFixture("root", 1_000, "root");
  const base: ConversationSourcePort = {
    read: async (request) => request.mode === "thread"
      ? sourceResult([root, trigger], 2_000)
      : sourceResult([trigger], 2_000, { complete: false }),
  };
  const source = new MattermostCodingConversationSource(base);
  await assert.rejects(
    () => source.read(codingInput(2_000)),
    /source is incomplete/,
  );
});
