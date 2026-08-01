import assert from "node:assert/strict";
import test from "node:test";

import { DefaultConversationAttentionPolicy } from "../src/application/conversations/attention.ts";
import type { ConversationAttentionInputV1 } from "../src/application/conversations/contracts.ts";

function attentionInput(
  overrides: Partial<ConversationAttentionInputV1> = {},
): ConversationAttentionInputV1 {
  return {
    agentId: "coding",
    provider: "mattermost",
    channelId: "channel-1",
    threadId: "thread-1",
    actorSubjectId: "user-1",
    authorized: true,
    actorIsAgent: false,
    addressedToAgent: false,
    continuesAgentThread: false,
    ...overrides,
  };
}

test("attention policy indexes ambient messages without waking a runtime", async () => {
  const policy = new DefaultConversationAttentionPolicy();

  assert.deepEqual(await policy.decide(attentionInput()), {
    action: "index_only",
    reason: "ambient_message",
  });
});

test("attention policy requires authorization before mention or participation can wake", async () => {
  const policy = new DefaultConversationAttentionPolicy();

  assert.deepEqual(await policy.decide(attentionInput({
    authorized: false,
    addressedToAgent: true,
    continuesAgentThread: true,
  })), {
    action: "ignore",
    reason: "unauthorized",
  });
});

test("attention policy never lets the agent wake itself", async () => {
  const policy = new DefaultConversationAttentionPolicy();

  assert.deepEqual(await policy.decide(attentionInput({
    actorIsAgent: true,
    addressedToAgent: true,
    continuesAgentThread: true,
  })), {
    action: "ignore",
    reason: "self_event",
  });
});

test("attention policy wakes on a direct mention anywhere in a message", async () => {
  const policy = new DefaultConversationAttentionPolicy();

  assert.deepEqual(await policy.decide(attentionInput({
    addressedToAgent: true,
  })), {
    action: "wake",
    reason: "direct_mention",
  });
});

test("attention policy wakes authorized replies in an active agent thread", async () => {
  const policy = new DefaultConversationAttentionPolicy();

  assert.deepEqual(await policy.decide(attentionInput({
    continuesAgentThread: true,
  })), {
    action: "wake",
    reason: "active_participation",
  });
});

test("direct mention is the stable reason when both wake conditions apply", async () => {
  const policy = new DefaultConversationAttentionPolicy();

  assert.deepEqual(await policy.decide(attentionInput({
    addressedToAgent: true,
    continuesAgentThread: true,
  })), {
    action: "wake",
    reason: "direct_mention",
  });
});
