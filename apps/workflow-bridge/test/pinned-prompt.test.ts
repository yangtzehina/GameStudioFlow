import assert from "node:assert/strict";
import test from "node:test";

import {
  canonicalJson,
  createContextSnapshot,
  PROTOCOL_VERSION,
  sha256Digest,
  type ContextManifest,
  type RunEnvelope,
} from "@gamestudioflow/protocol";

import { buildPinnedRunPrompt } from "../src/integrations/kandev/prompt.ts";
import type { ConversationSnapshotV1 } from
  "../src/application/conversations/types.ts";

function fixture(instruction = "Implement the parry."): {
  readonly context: ReturnType<typeof createContextSnapshot>;
  readonly run: RunEnvelope;
} {
  const manifest: ContextManifest = {
    proposalId: "PROP-M1",
    title: "Perfect Parry",
    inputs: {
      planning: [{
        kind: "planning",
        uri: "inline://PROP-M1/instruction",
        digest: sha256Digest(instruction),
      }],
    },
    promotionPolicy: {
      requiredEvidenceKinds: ["tests"],
      requireApproval: true,
    },
    metadata: { entrypoint: "mattermost" },
  };
  const context = createContextSnapshot(manifest, 3);
  return {
    context,
    run: {
      protocolVersion: PROTOCOL_VERSION,
      runId: "run-m1",
      proposalId: manifest.proposalId,
      baseContext: {
        revision: context.ref.revision,
        digest: context.ref.digest,
      },
      baseResultGeneration: 0,
      requiredEvidenceKinds: ["tests"],
      requireApproval: true,
      agent: {
        adapterId: "kandev",
        tool: "codex",
      },
      taskKind: "implementation",
      createdAt: "2026-07-28T00:00:00.000Z",
    },
  };
}

function conversationFixture(options: {
  readonly instruction?: string;
  readonly triggerAuthor?: string;
} = {}) {
  const instruction = options.instruction ??
    "@gamestudioflow-agent run combat implement BODYLESS_CANARY_7f3a";
  const createdAt = "2026-07-31T01:00:00.000Z";
  const message = {
    messageId: "post-trigger",
    authorSubjectId: "user-1",
    createdAt,
    updatedAt: createdAt,
    content: instruction,
    contentDigest: sha256Digest(instruction),
    attachments: [],
  };
  const snapshot = {
    schemaVersion: "gamestudioflow.conversation-snapshot.v1" as const,
    policyVersion: "mattermost-coding-context-v1",
    agentId: "coding",
    scope: {
      provider: "mattermost",
      channelId: "channel-1",
      threadId: "post-trigger",
    },
    captureIdentity: { provider: "mattermost", subjectId: "bot-1" },
    accessDecision: {
      decision: "allowed" as const,
      policyId: "mattermost-membership-and-allowlist-v1",
      requesterSubjectId: options.triggerAuthor ?? "user-1",
      channelVisibility: "private" as const,
      decidedAt: createdAt,
    },
    cutoff: {
      sourceCursor: "100:post-trigger",
      createdAt,
      messageId: "post-trigger",
    },
    capturedAt: createdAt,
    selection: {
      mode: "coding_context" as const,
      maxMessages: 250,
      maxContentBytes: 80 * 1_024,
      sourceComplete: true,
      availableMessageCount: 1,
      selectedMessageCount: 1,
      excludedMessageCount: 0,
      selectedContentBytes: Buffer.byteLength(instruction),
      truncated: false,
      truncationReasons: [],
    },
    messages: [message],
    trigger: {
      messageId: "post-trigger",
      authorSubjectId: options.triggerAuthor ?? "user-1",
      createdAt,
    },
  };
  const bytes = canonicalJson(snapshot);
  const digest = sha256Digest(bytes);
  const reference = {
    kind: "conversation/transcript+json",
    uri: `cas://sha256/${digest.slice("sha256:".length)}`,
    digest,
  } as const;
  const manifest: ContextManifest = {
    proposalId: "PROP-MM-CAS",
    title: "Mattermost coding request",
    inputs: { planning: [reference], conversation: [reference] },
    promotionPolicy: {
      requiredEvidenceKinds: ["tests"],
      requireApproval: true,
    },
    metadata: {
      entrypoint: "mattermost",
      request_source: "conversation_trigger_v1",
      conversation_agent: "coding",
      conversation_actor: options.triggerAuthor ?? "user-1",
      conversation_channel: "channel-1",
      conversation_cutoff: "100:post-trigger",
      conversation_policy: "mattermost-coding-context-v1",
      conversation_thread: "post-trigger",
      conversation_trigger: "post-trigger",
    },
  };
  const context = createContextSnapshot(manifest, 1);
  const run: RunEnvelope = {
    protocolVersion: PROTOCOL_VERSION,
    runId: "run-mm-cas",
    proposalId: manifest.proposalId,
    baseContext: { revision: context.ref.revision, digest: context.ref.digest },
    baseResultGeneration: 0,
    requiredEvidenceKinds: ["tests"],
    requireApproval: true,
    agent: { adapterId: "kandev", tool: "codex" },
    taskKind: "implementation",
    createdAt,
  };
  return { bytes, context, instruction, reference, run };
}

test("embeds the frozen identity and makes candidate-only completion explicit", () => {
  const { context, run } = fixture();
  const prompt = buildPinnedRunPrompt(run, context, "Implement the parry.");

  assert.match(prompt, /run_id: run-m1/);
  assert.match(prompt, /context_revision: 3/);
  assert.match(prompt, new RegExp(run.baseContext.digest));
  assert.match(prompt, /creates only a candidate/);
  assert.match(prompt, /Do not call any Kandev MCP tool/);
  assert.match(prompt, /inside the bound worktree/);
  assert.match(prompt, /Implement the parry/);
  assert.equal(prompt, prompt.trim());
});

test("agent requests let Codex choose text response or repository work", () => {
  const { context, run } = fixture("Which model are you using?");
  const prompt = buildPinnedRunPrompt(
    { ...run, taskKind: "agent_request" },
    context,
    "Which model are you using?",
  );

  assert.match(prompt, /Decide whether the request needs repository changes/);
  assert.match(prompt, /answer directly and leave the worktree unchanged/);
  assert.match(prompt, /Do not manufacture a file change/);
  assert.match(prompt, /either a final text response or an immutable/);
  assert.doesNotMatch(prompt, /creates only a candidate/);
  assert.match(prompt, /Which model are you using\?/);
});

test("rejects instruction bytes that differ from the frozen planning input", () => {
  const { context, run } = fixture();

  assert.throws(
    () => buildPinnedRunPrompt(run, context, "Implement something else."),
    /not bound to the frozen planning input/,
  );
});

test("Mattermost requested work comes only from the frozen CAS trigger", () => {
  const fixture = conversationFixture();
  const prompt = buildPinnedRunPrompt(
    fixture.run,
    fixture.context,
    "DECOY_TRANSIENT_INSTRUCTION",
    (reference) => {
      assert.deepEqual(reference, fixture.reference);
      return Buffer.from(fixture.bytes);
    },
  );

  assert.match(prompt, /BODYLESS_CANARY_7f3a/);
  assert.doesNotMatch(prompt, /DECOY_TRANSIENT_INSTRUCTION/);
  assert.doesNotMatch(canonicalJson(fixture.context.manifest), /BODYLESS_CANARY_7f3a/);
});

test("Mattermost requested work merges every durably offered wake in delivery order", () => {
  const base = conversationFixture();
  const snapshot = JSON.parse(base.bytes) as ConversationSnapshotV1;
  const firstContent = "Add the inclusive 100ms boundary test.";
  const firstCreatedAt = "2026-07-31T00:59:59.000Z";
  const first = {
    messageId: "post-first-request",
    authorSubjectId: "user-1",
    createdAt: firstCreatedAt,
    updatedAt: firstCreatedAt,
    content: firstContent,
    contentDigest: sha256Digest(firstContent),
    attachments: [],
  };
  const mergedSnapshot: ConversationSnapshotV1 = {
    ...snapshot,
    selection: {
      ...snapshot.selection,
      availableMessageCount: 2,
      selectedMessageCount: 2,
      selectedContentBytes:
        Buffer.byteLength(firstContent) + Buffer.byteLength(base.instruction),
    },
    messages: [first, ...snapshot.messages],
    requests: [
      {
        messageId: first.messageId,
        authorSubjectId: first.authorSubjectId,
        createdAt: first.createdAt,
      },
      snapshot.trigger!,
    ],
  };
  const bytes = canonicalJson(mergedSnapshot);
  const digest = sha256Digest(bytes);
  const reference = {
    kind: "conversation/transcript+json",
    uri: `cas://sha256/${digest.slice("sha256:".length)}`,
    digest,
  } as const;
  const requestIds = mergedSnapshot.requests!.map((request) => request.messageId);
  const manifest: ContextManifest = {
    ...base.context.manifest,
    inputs: { planning: [reference], conversation: [reference] },
    metadata: {
      ...base.context.manifest.metadata,
      conversation_request_count: String(requestIds.length),
      conversation_requests_digest: sha256Digest(canonicalJson(requestIds)),
    },
  };
  const context = createContextSnapshot(manifest, 1);
  const run = {
    ...base.run,
    baseContext: { revision: context.ref.revision, digest: context.ref.digest },
  };
  const prompt = buildPinnedRunPrompt(
    run,
    context,
    "ignored transient bytes",
    () => Buffer.from(bytes),
  );

  assert.match(prompt, /### Request 1[\s\S]*inclusive 100ms/);
  assert.match(prompt, /### Request 2[\s\S]*BODYLESS_CANARY_7f3a/);
  assert.ok(prompt.indexOf("inclusive 100ms") < prompt.indexOf("BODYLESS_CANARY_7f3a"));
});

test("Mattermost trigger resolution fails closed for missing CAS or provenance drift", () => {
  const valid = conversationFixture();
  assert.throws(
    () => buildPinnedRunPrompt(
      valid.run,
      valid.context,
      "ignored",
      () => {
        throw new Error("CAS object missing");
      },
    ),
    /CAS object missing/,
  );

  const drifted = conversationFixture({ triggerAuthor: "different-user" });
  assert.throws(
    () => buildPinnedRunPrompt(
      drifted.run,
      drifted.context,
      "ignored",
      () => Buffer.from(drifted.bytes),
    ),
    /trigger is missing, deleted, or inconsistent/,
  );
});

test("rejects context drift before an agent is launched", () => {
  const { context, run } = fixture();
  const drifted = {
    ...run,
    baseContext: {
      ...run.baseContext,
      digest: sha256Digest("different"),
    },
  };

  assert.throws(
    () => buildPinnedRunPrompt(drifted, context, "Implement."),
    /not bound to the same revision/,
  );
});
