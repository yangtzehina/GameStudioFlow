import assert from "node:assert/strict";
import test from "node:test";

import { sha256Digest } from "@gamestudioflow/protocol";

import { DefaultConversationAttentionPolicy } from "../src/application/conversations/attention.ts";
import type {
  AssembleConversationContextInputV1,
  ConversationContextAssemblerPort,
} from "../src/application/conversations/contracts.ts";
import { SqliteConversationIndex } from "../src/application/conversations/sqlite-index.ts";
import type { ConversationContextArtifactV1 } from "../src/application/conversations/types.ts";
import {
  MattermostConversationControlPlane,
  type MattermostConversationIngress,
} from "../src/features/mattermost/conversation-control.ts";
import type { MattermostPost } from "../src/features/mattermost/client.ts";

const CHANNEL = "channel-1";
const USER = "user-1";
const BOT = "bot-1";
const CREATED_AT = Date.parse("2026-07-31T00:00:00.000Z");

function post(
  id: string,
  message: string,
  overrides: Partial<MattermostPost> = {},
): MattermostPost {
  return {
    id,
    user_id: USER,
    channel_id: CHANNEL,
    root_id: "",
    message,
    create_at: CREATED_AT,
    ...overrides,
  };
}

class CapturingAssembler implements ConversationContextAssemblerPort {
  readonly inputs: AssembleConversationContextInputV1[] = [];

  async assemble(
    input: AssembleConversationContextInputV1,
  ): Promise<ConversationContextArtifactV1> {
    this.inputs.push(input);
    const digest = sha256Digest(`snapshot-${this.inputs.length}`);
    return {
      snapshot: {} as ConversationContextArtifactV1["snapshot"],
      canonicalBytes: "{}",
      digest,
      content: {
        kind: "conversation/transcript+json",
        uri: `cas://sha256/${digest.slice("sha256:".length)}`,
        digest,
      },
    };
  }
}

function fixture() {
  let currentTime = new Date("2026-07-31T00:00:05.000Z");
  const now = () => new Date(currentTime);
  const index = new SqliteConversationIndex(":memory:", {
    now,
  });
  const assembler = new CapturingAssembler();
  const control = new MattermostConversationControlPlane(
    index,
    assembler,
    new DefaultConversationAttentionPolicy(),
    {
      agentId: "coding",
      botUsername: "gamestudioflow-agent",
      botUserId: BOT,
      baseConsumerId: "mattermost:coding",
      allowedUserIds: new Set([USER]),
      allowedChannelIds: new Set([CHANNEL]),
      channelVisibility: async () => "private",
      now,
    },
  );
  return {
    index,
    assembler,
    control,
    setNow(value: string) {
      currentTime = new Date(value);
    },
  };
}

function wake(
  value: MattermostConversationIngress,
): Extract<MattermostConversationIngress, { readonly action: "wake" }> {
  assert.equal(value.action, "wake");
  return value as Extract<
    MattermostConversationIngress,
    { readonly action: "wake" }
  >;
}

test("ambient messages are indexed while mention and a leased reply wake", async (t) => {
  const { index, control, setNow } = fixture();
  t.after(() => index.close());

  const ambient = await control.ingest(
    { event: "posted", post: post("ambient", "ordinary message") },
    "live",
  );
  assert.equal(ambient.action, "indexed");
  assert.equal(index.latestSequence("mattermost", CHANNEL), 1);

  const mentioned = wake(await control.ingest(
    {
      event: "posted",
      post: post("root", "请在这里 @gamestudioflow-agent 检查实现", {
        create_at: CREATED_AT + 1,
      }),
    },
    "live",
  ));
  assert.equal(mentioned.reason, "direct_mention");
  const firstLease = index.activeParticipationLease(
    "coding",
    "mattermost",
    CHANNEL,
    "root",
  );
  assert.ok(firstLease);

  setNow("2026-07-31T01:00:05.000Z");
  const continued = wake(await control.ingest(
    {
      event: "posted",
      post: post("reply", "再补一条边界测试", {
        root_id: "root",
        create_at: CREATED_AT + 2,
      }),
    },
    "live",
  ));
  assert.equal(continued.reason, "active_participation");
  const renewedLease = index.activeParticipationLease(
    "coding",
    "mattermost",
    CHANNEL,
    "root",
  );
  assert.ok(renewedLease);
  assert.equal(renewedLease.leaseId, firstLease.leaseId);
  assert.ok(renewedLease.expiresAt > firstLease.expiresAt);

  const otherThread = await control.ingest(
    {
      event: "posted",
      post: post("other-reply", "没有租约", {
        root_id: "other-root",
        create_at: CREATED_AT + 3,
      }),
    },
    "live",
  );
  assert.equal(otherThread.action, "indexed");
});

test("overlap replay is idempotent across observation times and old backfill cannot regress the provider watermark", async (t) => {
  const { index, control, setNow } = fixture();
  t.after(() => index.close());
  const recent = post("recent", "ordinary recent", {
    create_at: CREATED_AT + 2_000,
  });

  const first = await control.ingest({ event: "posted", post: recent }, "live");
  assert.equal(first.action, "indexed");
  setNow("2026-07-31T02:00:05.000Z");
  const replay = await control.ingest({ event: "posted", post: recent }, "live");
  assert.equal(replay.action, "indexed");
  assert.equal(replay.receipt.duplicate, true);
  assert.equal(index.latestSequence("mattermost", CHANNEL), 1);

  await control.ingest({
    event: "posted",
    post: post("older", "older historical post", {
      create_at: CREATED_AT + 1_000,
    }),
  }, "backfill");
  const state = index.agentChannelState("coding", "mattermost", CHANNEL);
  assert.ok(state);
  assert.equal(state.indexedThroughSequence, 3);
  assert.equal(state.sourceCursor, `${recent.create_at}:${recent.id}`);
});

test("reply-count style edits are indexed without invalidating conversation bytes", async (t) => {
  const { index, control } = fixture();
  t.after(() => index.close());
  const root = post("metadata-root", "@gamestudioflow-agent inspect", {
    create_at: CREATED_AT + 10,
  });
  const created = wake(await control.ingest(
    { event: "posted", post: root },
    "live",
  ));
  assert.equal(created.contextChanged, true);

  const bookkeeping = await control.ingest({
    event: "post_edited",
    post: { ...root, update_at: CREATED_AT + 20 },
  }, "live");
  assert.equal(bookkeeping.action, "indexed");
  assert.equal(bookkeeping.contextChanged, false);

  const actualEdit = await control.ingest({
    event: "post_edited",
    post: {
      ...root,
      message: "@gamestudioflow-agent inspect the corrected boundary",
      update_at: CREATED_AT + 30,
      edit_at: CREATED_AT + 30,
    },
  }, "live");
  assert.equal(actualEdit.action, "indexed");
  assert.equal(actualEdit.contextChanged, true);

  const attached = post("metadata-attached", "design reference", {
    create_at: CREATED_AT + 40,
    file_ids: ["file-a"],
  });
  await control.ingest({ event: "posted", post: attached }, "live");
  const sameCountAttachmentRevision = await control.ingest({
    event: "post_edited",
    post: {
      ...attached,
      edit_at: CREATED_AT + 50,
      update_at: CREATED_AT + 50,
      file_ids: ["file-b"],
    },
  }, "live");
  assert.equal(sameCountAttachmentRevision.action, "indexed");
  assert.equal(sameCountAttachmentRevision.contextChanged, true);
});

test("durable wake offers preserve an earlier pending reply across a later invalid wake", async (t) => {
  const { index, control } = fixture();
  t.after(() => index.close());
  const root = wake(await control.ingest({
    event: "posted",
    post: post("offer-root", "@gamestudioflow-agent start", {
      create_at: CREATED_AT + 100,
    }),
  }, "live"));
  control.offer(root);
  control.commit(root);

  const first = wake(await control.ingest({
    event: "posted",
    post: post("offer-first", "first pending request", {
      root_id: root.threadId,
      create_at: CREATED_AT + 110,
    }),
  }, "live"));
  control.offer(first);
  await control.ingest({
    event: "posted",
    post: post("ambient-between", "not an authorized wake", {
      root_id: root.threadId,
      user_id: "not-allowed",
      create_at: CREATED_AT + 120,
    }),
  }, "live");
  const unsupported = wake(await control.ingest({
    event: "posted",
    post: post("offer-attachment", "later invalid request", {
      root_id: root.threadId,
      create_at: CREATED_AT + 130,
      file_ids: ["file-1"],
    }),
  }, "live"));
  control.offer(unsupported);

  const firstPending = control.pending(CHANNEL, root.threadId);
  assert.ok(firstPending);
  assert.equal(firstPending.messageId, first.post.id);
  assert.equal(firstPending.invalidatedBy, undefined);
  control.commitCursor({
    consumerId: firstPending.consumerId,
    provider: "mattermost",
    channelId: CHANNEL,
    sequence: firstPending.sequence,
  });

  const secondPending = control.pending(CHANNEL, root.threadId);
  assert.ok(secondPending);
  assert.equal(secondPending.messageId, unsupported.post.id);
  assert.equal(secondPending.invalidatedBy, "attachment");
  control.commitCursor({
    consumerId: secondPending.consumerId,
    provider: "mattermost",
    channelId: CHANNEL,
    sequence: secondPending.sequence,
  });
  assert.equal(control.pending(CHANNEL, root.threadId), undefined);
});

test("pending wake coalescing binds every offer even when provider order differs", async (t) => {
  const { index, assembler, control } = fixture();
  t.after(() => index.close());
  const root = wake(await control.ingest({
    event: "posted",
    post: post("coalesce-root", "@gamestudioflow-agent start", {
      create_at: CREATED_AT + 200,
    }),
  }, "live"));
  control.offer(root);
  control.commit(root);

  // Local delivery order is z then a, while the provider's stable ordering for
  // equal timestamps is a then z. The cutoff must cover both without changing
  // their request order.
  const firstPost = post("z-request", "first requested change", {
    root_id: root.threadId,
    create_at: CREATED_AT + 210,
  });
  const first = wake(await control.ingest({
    event: "posted",
    post: firstPost,
  }, "live"));
  control.offer(first);
  const secondPost = post("a-request", "second requested change", {
    root_id: root.threadId,
    create_at: CREATED_AT + 210,
  });
  const second = wake(await control.ingest({
    event: "posted",
    post: secondPost,
  }, "live"));
  control.offer(second);

  const pending = control.pending(CHANNEL, root.threadId);
  assert.ok(pending);
  assert.equal(pending.messageId, secondPost.id);
  assert.equal(pending.sequence, second.receipt.event.sequence);
  assert.equal(pending.cutoffMessageId, firstPost.id);
  assert.deepEqual(pending.requests.map((request) => request.messageId), [
    firstPost.id,
    secondPost.id,
  ]);
  const afterFirstConsumed = control.pending(
    CHANNEL,
    root.threadId,
    first.receipt.event.sequence,
  );
  assert.ok(afterFirstConsumed);
  assert.deepEqual(
    afterFirstConsumed.requests.map((request) => request.messageId),
    [secondPost.id],
  );
  assert.equal(
    control.pending(CHANNEL, root.threadId, second.receipt.event.sequence),
    undefined,
  );
  assert.throws(
    () => control.pending(CHANNEL, root.threadId, -1),
    /non-negative safe integer/,
  );
  assert.throws(
    () => control.pending(
      CHANNEL,
      root.threadId,
      second.receipt.event.sequence + 1,
    ),
    /exceeds its offered watermark/,
  );

  const resumed = control.resumePending(pending, [firstPost, secondPost]);
  const frozen = await control.capture(resumed);
  assert.deepEqual(frozen.requestPostIds, [firstPost.id, secondPost.id]);
  assert.equal(frozen.triggerPostId, secondPost.id);
  assert.equal(frozen.cutoff, first.receipt.event.sourceCursor);
  assert.deepEqual(
    assembler.inputs.at(-1)?.requests?.map((request) => request.messageId),
    [firstPost.id, secondPost.id],
  );
  assert.equal(assembler.inputs.at(-1)?.cutoff.messageId, firstPost.id);

  control.commitCursor({
    consumerId: pending.consumerId,
    provider: "mattermost",
    channelId: CHANNEL,
    sequence: pending.sequence,
  });
  assert.equal(control.pending(CHANNEL, root.threadId), undefined);
});

test("historical mention, self event and unauthorized event never wake", async (t) => {
  const { index, control } = fixture();
  t.after(() => index.close());

  const historical = await control.ingest(
    {
      event: "posted",
      post: post("history", "@gamestudioflow-agent old request"),
    },
    "backfill",
  );
  assert.equal(historical.action, "indexed");
  assert.equal(
    index.activeParticipationLease("coding", "mattermost", CHANNEL, "history"),
    undefined,
  );

  const self = await control.ingest(
    {
      event: "posted",
      post: post("self", "@gamestudioflow-agent loop", { user_id: BOT }),
    },
    "live",
  );
  assert.equal(self.action, "indexed");

  const unauthorized = await control.ingest(
    {
      event: "posted",
      post: post("denied", "@gamestudioflow-agent run", {
        user_id: "not-allowed",
      }),
    },
    "live",
  );
  assert.equal(unauthorized.action, "indexed");
});

test("capture freezes coding policy, ACL identity and a CAS reference", async (t) => {
  const { index, assembler, control } = fixture();
  t.after(() => index.close());
  const ingress = wake(await control.ingest(
    {
      event: "posted",
      post: post("capture", "@gamestudioflow-agent inspect"),
    },
    "live",
  ));
  control.offer(ingress);
  const frozen = await control.capture(ingress);

  assert.equal(frozen.triggerPostId, "capture");
  assert.equal(frozen.actorUserId, USER);
  assert.equal(frozen.artifact.kind, "conversation/transcript+json");
  assert.equal(assembler.inputs[0]?.mode, "coding_context");
  assert.equal(assembler.inputs[0]?.captureIdentity.subjectId, BOT);
  assert.equal(assembler.inputs[0]?.accessDecision.channelVisibility, "private");
  assert.equal(assembler.inputs[0]?.maxMessages, 250);
  assert.equal(assembler.inputs[0]?.maxContentBytes, 80 * 1_024);

  control.commit(ingress);
  assert.equal(
    index.consumerCursor(ingress.consumerId, "mattermost", CHANNEL)
      .committedSequence,
    ingress.receipt.event.sequence,
  );
});

test("attachment-bearing trigger fails closed before Context assembly", async (t) => {
  const { index, assembler, control } = fixture();
  t.after(() => index.close());
  const ingress = wake(await control.ingest(
    {
      event: "posted",
      post: post("attachment", "@gamestudioflow-agent read this", {
        file_ids: ["file-1"],
      }),
    },
    "live",
  ));

  await assert.rejects(() => control.capture(ingress), /Attachment content is not supported/);
  assert.equal(assembler.inputs.length, 0);
});
