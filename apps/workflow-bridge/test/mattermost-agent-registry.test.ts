import assert from "node:assert/strict";
import test from "node:test";

import {
  AgentRegistry,
  type MattermostAgentDescriptor,
} from "../src/features/mattermost/agent-registry.ts";

test("AgentRegistry keeps independent, immutable, credential-free Bot descriptors", () => {
  const channels = ["channel-b", "channel-a", "channel-a"];
  const registry = new AgentRegistry([
    {
      agentId: "summary",
      username: "@summary-agent",
      allowedChannelIds: ["summary-channel"],
      enabled: false,
    },
    {
      agentId: "coding",
      username: "Coding-Agent",
      allowedChannelIds: channels,
    },
  ]);
  channels.push("later-mutation");

  assert.deepEqual(registry.list(), [
    {
      agentId: "coding",
      username: "coding-agent",
      allowedChannelIds: ["channel-a", "channel-b"],
      consumerId: "mattermost:coding",
      enabled: true,
    },
    {
      agentId: "summary",
      username: "summary-agent",
      allowedChannelIds: ["summary-channel"],
      consumerId: "mattermost:summary",
      enabled: false,
    },
  ]);
  assert.equal(registry.byUsername("@CODING-AGENT")?.agentId, "coding");
  assert.equal(registry.isAllowedChannel("coding", "channel-a"), true);
  assert.equal(registry.isAllowedChannel("coding", "later-mutation"), false);
  assert.equal(registry.isAllowedChannel("summary", "summary-channel"), false);
  assert.equal(JSON.stringify(registry.list()).includes("token"), false);
  assert.equal(Object.isFrozen(registry.require("coding")), true);
  assert.equal(
    Object.isFrozen(registry.require("coding").allowedChannelIds),
    true,
  );
});

test("AgentRegistry binds authenticated identities and rejects identity collisions", () => {
  const registry = new AgentRegistry([
    { agentId: "coding", username: "coding-agent" },
    { agentId: "summary", username: "summary-agent" },
  ]);
  const coding = registry.bindBotUser("coding", {
    id: "b".repeat(26),
    username: "CODING-AGENT",
  });
  assert.equal(coding.botUserId, "b".repeat(26));
  assert.equal(registry.byBotUserId("b".repeat(26))?.agentId, "coding");
  assert.throws(
    () => registry.bindBotUser("summary", {
      id: "s".repeat(26),
      username: "someone-else",
    }),
    /does not match registered Bot/,
  );
  assert.throws(
    () => registry.register({ agentId: "other", username: "coding-agent" }),
    /username .* already registered/,
  );
  assert.throws(
    () => registry.register({
      agentId: "other",
      username: "other-agent",
      botUserId: "b".repeat(26),
    }),
    /Bot user .* already registered/,
  );
});

test("AgentRegistry rejects token-bearing inputs instead of persisting secrets", () => {
  const unsafe = {
    agentId: "coding",
    username: "coding-agent",
    token: "must-not-persist",
  } as unknown as MattermostAgentDescriptor;
  assert.throws(
    () => new AgentRegistry([unsafe]),
    /must not receive or retain a token/,
  );
});
