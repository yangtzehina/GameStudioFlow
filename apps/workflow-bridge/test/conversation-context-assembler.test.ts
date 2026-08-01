import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  canonicalJson,
  sha256Digest,
  type ContentRef,
  type Sha256Digest,
} from "@gamestudioflow/protocol";

import { ContentAddressedArtifactStore } from "../src/application/agent-runs/artifact-store.ts";
import {
  CONVERSATION_ARTIFACT_KIND,
  ConversationContextAssembler,
} from "../src/application/conversations/context-assembler.ts";
import type {
  AssembleConversationContextInputV1,
  ConversationArtifactStorePort,
  ConversationRetentionRegistryPort,
  ConversationSourcePort,
  ReadConversationSourceInputV1,
  ReadConversationSourceResultV1,
} from "../src/application/conversations/contracts.ts";
import type {
  ConversationAttachmentMetadataV1,
  ConversationRetentionObjectV1,
  ConversationSourceMessageV1,
} from "../src/application/conversations/types.ts";

const BASE_TIME = Date.parse("2026-07-31T00:00:00.000Z");

function timestamp(second: number): string {
  return new Date(BASE_TIME + second * 1_000).toISOString();
}

function message(
  second: number,
  overrides: Partial<ConversationSourceMessageV1> = {},
): ConversationSourceMessageV1 {
  return {
    provider: "mattermost",
    channelId: "channel-1",
    threadId: "thread-1",
    messageId: `message-${second}`,
    authorSubjectId: `user-${second}`,
    createdAt: timestamp(second),
    updatedAt: timestamp(second),
    sourceRevision: second,
    content: `content-${second}`,
    attachments: [],
    ...overrides,
  };
}

function rootMessage(
  second: number,
  overrides: Partial<Omit<ConversationSourceMessageV1, "threadId">> = {},
): ConversationSourceMessageV1 {
  const { threadId: _threadId, ...root } = message(second);
  return { ...root, ...overrides };
}

function input(
  overrides: Partial<AssembleConversationContextInputV1> = {},
): AssembleConversationContextInputV1 {
  return {
    policyVersion: "conversation-policy-v1",
    agentId: "coding",
    scope: {
      provider: "mattermost",
      channelId: "channel-1",
      threadId: "thread-1",
    },
    captureIdentity: {
      provider: "mattermost",
      subjectId: "bot-coding",
    },
    accessDecision: {
      decision: "allowed",
      policyId: "private-preview-allowlist-v1",
      requesterSubjectId: "user-5",
      channelVisibility: "private",
      decidedAt: timestamp(5),
    },
    cutoff: {
      sourceCursor: "cursor-5",
      createdAt: timestamp(5),
      messageId: "message-5",
    },
    mode: "thread",
    maxMessages: 3,
    maxContentBytes: 4_096,
    requireComplete: true,
    trigger: {
      messageId: "message-5",
      authorSubjectId: "user-5",
      createdAt: timestamp(5),
    },
    ...overrides,
  };
}

class FixedConversationSource implements ConversationSourcePort {
  readonly reads: ReadConversationSourceInputV1[] = [];

  constructor(readonly result: ReadConversationSourceResultV1) {}

  async read(
    request: ReadConversationSourceInputV1,
  ): Promise<ReadConversationSourceResultV1> {
    this.reads.push(request);
    return this.result;
  }
}

class MemoryConversationArtifacts implements ConversationArtifactStorePort {
  readonly bytes = new Map<Sha256Digest, Uint8Array>();
  putCalls = 0;

  put(kind: string, content: string | Uint8Array): ContentRef {
    this.putCalls += 1;
    const value = typeof content === "string" ? Buffer.from(content) : content;
    const digest = sha256Digest(value);
    this.bytes.set(digest, value);
    return {
      kind,
      uri: `cas://sha256/${digest.slice("sha256:".length)}`,
      digest,
    };
  }

  read(digest: Sha256Digest): Uint8Array {
    const value = this.bytes.get(digest);
    if (value === undefined) throw new Error("missing memory artifact");
    return value;
  }
}

class RecordingRetentionRegistry implements ConversationRetentionRegistryPort {
  readonly registrations: Array<
    Parameters<ConversationRetentionRegistryPort["registerRetentionObject"]>[0]
  > = [];

  registerRetentionObject(
    value: Parameters<
      ConversationRetentionRegistryPort["registerRetentionObject"]
    >[0],
  ): ConversationRetentionObjectV1 {
    this.registrations.push(value);
    return {
      ...value,
      registeredAt: timestamp(6),
      expiresAt: timestamp(7),
      state: "registered",
    };
  }

  listExpiredRetentionObjects(): readonly ConversationRetentionObjectV1[] {
    return [];
  }

  markRetentionObjectDeleted(): ConversationRetentionObjectV1 {
    throw new Error("not used by assembler test");
  }
}

function completeSource(
  messages: readonly ConversationSourceMessageV1[],
  complete = true,
): ReadConversationSourceResultV1 {
  return {
    complete,
    capturedAt: timestamp(6),
    sourceCursor: "cursor-5",
    messages,
  };
}

test("assembler freezes canonical CAS while preserving root, trigger and newest messages", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gsf-conversation-cas-"));
  try {
    const root = rootMessage(0, {
      messageId: "thread-1",
      authorSubjectId: "user-root",
      attachments: [
        { attachmentId: "file-z", fileName: "z.txt", sizeBytes: 2 },
        { attachmentId: "file-a", fileName: "a.txt", sizeBytes: 1 },
      ],
    });
    const sourceMessages = [
      message(4),
      message(2),
      message(5),
      root,
      message(3),
      message(1),
    ];
    const source = new FixedConversationSource(completeSource(sourceMessages));
    const artifacts = new ContentAddressedArtifactStore(directory);
    const retention = new RecordingRetentionRegistry();
    const assembler = new ConversationContextAssembler(
      source,
      artifacts,
      retention,
    );

    const result = await assembler.assemble(input({ retentionClass: "audit_90d" }));

    assert.deepEqual(
      result.snapshot.messages.map((item) => item.messageId),
      ["thread-1", "message-4", "message-5"],
    );
    assert.deepEqual(
      result.snapshot.messages[0]?.attachments.map((item) => item.attachmentId),
      ["file-a", "file-z"],
    );
    assert.equal(result.snapshot.selection.availableMessageCount, 6);
    assert.equal(result.snapshot.selection.selectedMessageCount, 3);
    assert.equal(result.snapshot.selection.truncated, true);
    assert.deepEqual(result.snapshot.selection.truncationReasons, [
      "message_limit",
    ]);
    assert.equal(result.snapshot.policyVersion, "conversation-policy-v1");
    assert.equal(result.snapshot.captureIdentity.subjectId, "bot-coding");
    assert.equal(result.snapshot.accessDecision.decision, "allowed");
    assert.equal(result.canonicalBytes, canonicalJson(result.snapshot));
    assert.equal(result.digest, sha256Digest(result.canonicalBytes));
    assert.equal(result.content.kind, CONVERSATION_ARTIFACT_KIND);
    assert.equal(result.content.digest, result.digest);
    assert.equal(
      Buffer.from(artifacts.read(result.digest)).toString("utf8"),
      result.canonicalBytes,
    );
    assert.deepEqual(retention.registrations, [{
      objectUri: result.content.uri,
      digest: result.digest,
      kind: CONVERSATION_ARTIFACT_KIND,
      retentionClass: "audit_90d",
    }]);
    assert.deepEqual(source.reads, [{
      scope: input().scope,
      cutoff: input().cutoff,
      mode: "thread",
      suggestedMaxMessages: 3,
      suggestedMaxContentBytes: 4_096,
    }]);
    assembler.renewRetention(result.content, "audit_90d");
    assert.equal(retention.registrations.length, 2);

    const reordered = await new ConversationContextAssembler(
      new FixedConversationSource(completeSource([...sourceMessages].reverse())),
      new MemoryConversationArtifacts(),
      new RecordingRetentionRegistry(),
    ).assemble(input({ retentionClass: "audit_90d" }));
    assert.equal(reordered.canonicalBytes, result.canonicalBytes);
    assert.equal(reordered.digest, result.digest);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});

test("promotion verification re-reads and rejects a changed frozen message", async () => {
  let current = completeSource([
    rootMessage(0, {
      messageId: "thread-1",
      authorSubjectId: "user-root",
    }),
    message(5),
  ]);
  const source: ConversationSourcePort = {
    async read() {
      return current;
    },
  };
  const artifacts = new MemoryConversationArtifacts();
  const assembler = new ConversationContextAssembler(source, artifacts);
  const result = await assembler.assemble(input({ maxMessages: 2 }));

  const verified = await assembler.verifyCurrent(result.content);
  assert.equal(verified.cutoff.sourceCursor, "cursor-5");

  current = completeSource([
    rootMessage(0, {
      messageId: "thread-1",
      authorSubjectId: "user-root",
      updatedAt: timestamp(7),
      sourceRevision: 7,
      content: "edited root",
    }),
    message(5),
  ]);
  await assert.rejects(
    () => assembler.verifyCurrent(result.content),
    /message thread-1 changed after capture/,
  );
});

test("assembler fails closed before CAS writes when completeness or scope is uncertain", async (t) => {
  const root = rootMessage(0, { messageId: "thread-1" });
  const trigger = message(5);

  await t.test("required source completeness", async () => {
    const artifacts = new MemoryConversationArtifacts();
    const assembler = new ConversationContextAssembler(
      new FixedConversationSource(completeSource([root, trigger], false)),
      artifacts,
    );
    await assert.rejects(() => assembler.assemble(input()), /source is incomplete/);
    assert.equal(artifacts.putCalls, 0);
  });

  await t.test("cross-channel message", async () => {
    const artifacts = new MemoryConversationArtifacts();
    const assembler = new ConversationContextAssembler(
      new FixedConversationSource(completeSource([
        root,
        trigger,
        message(4, { channelId: "private-channel" }),
      ])),
      artifacts,
    );
    await assert.rejects(
      () => assembler.assemble(input()),
      /outside the requested scope/,
    );
    assert.equal(artifacts.putCalls, 0);
  });

  await t.test("message after cutoff", async () => {
    const artifacts = new MemoryConversationArtifacts();
    const assembler = new ConversationContextAssembler(
      new FixedConversationSource(completeSource([
        root,
        trigger,
        message(6),
      ])),
      artifacts,
    );
    await assert.rejects(
      () => assembler.assemble(input()),
      /beyond the frozen cutoff/,
    );
    assert.equal(artifacts.putCalls, 0);
  });

  await t.test("root and trigger cannot fit", async () => {
    const artifacts = new MemoryConversationArtifacts();
    const assembler = new ConversationContextAssembler(
      new FixedConversationSource(completeSource([root, trigger])),
      artifacts,
    );
    await assert.rejects(
      () => assembler.assemble(input({ maxMessages: 1 })),
      /cannot retain root and trigger/,
    );
    assert.equal(artifacts.putCalls, 0);
  });

  await t.test("retained snapshot without a registry", async () => {
    const artifacts = new MemoryConversationArtifacts();
    const source = new FixedConversationSource(completeSource([root, trigger]));
    const assembler = new ConversationContextAssembler(source, artifacts);
    await assert.rejects(
      () => assembler.assemble(input({ retentionClass: "audit_90d" })),
      /retention registry is required/,
    );
    assert.equal(source.reads.length, 0);
    assert.equal(artifacts.putCalls, 0);
  });

  await t.test("attachment body or URL field", async () => {
    const artifacts = new MemoryConversationArtifacts();
    const unsafeAttachment = {
      attachmentId: "file-1",
      downloadUrl: "https://provider.invalid/private",
    } as unknown as ConversationAttachmentMetadataV1;
    const assembler = new ConversationContextAssembler(
      new FixedConversationSource(completeSource([
        rootMessage(0, {
          messageId: "thread-1",
          attachments: [unsafeAttachment],
        }),
        trigger,
      ])),
      artifacts,
    );
    await assert.rejects(
      () => assembler.assemble(input()),
      /attachment contains forbidden field downloadUrl/,
    );
    assert.equal(artifacts.putCalls, 0);
  });
});

test("optional incomplete capture is explicitly marked truncated", async () => {
  const root = rootMessage(0, { messageId: "thread-1" });
  const trigger = message(5);
  const assembler = new ConversationContextAssembler(
    new FixedConversationSource(completeSource([root, trigger], false)),
    new MemoryConversationArtifacts(),
  );

  const result = await assembler.assemble(input({ requireComplete: false }));

  assert.equal(result.snapshot.selection.sourceComplete, false);
  assert.equal(result.snapshot.selection.truncated, true);
  assert.deepEqual(result.snapshot.selection.truncationReasons, [
    "source_incomplete",
  ]);
});

test("source window exclusions remain explicit in the frozen snapshot", async () => {
  const root = rootMessage(0, { messageId: "thread-1" });
  const trigger = message(5);
  const assembler = new ConversationContextAssembler(
    new FixedConversationSource({
      ...completeSource([root, trigger]),
      availableMessageCount: 5,
      truncationReasons: ["message_limit"],
    }),
    new MemoryConversationArtifacts(),
  );

  const result = await assembler.assemble(input());

  assert.equal(result.snapshot.selection.availableMessageCount, 5);
  assert.equal(result.snapshot.selection.selectedMessageCount, 2);
  assert.equal(result.snapshot.selection.excludedMessageCount, 3);
  assert.equal(result.snapshot.selection.truncated, true);
  assert.deepEqual(result.snapshot.selection.truncationReasons, [
    "message_limit",
  ]);
});

test("content byte truncation still retains root, trigger and newest fitting reply", async () => {
  const assembler = new ConversationContextAssembler(
    new FixedConversationSource(completeSource([
      rootMessage(0, { messageId: "thread-1", content: "r" }),
      message(3, { content: "xxx" }),
      message(4, { content: "zz" }),
      message(5, { content: "t" }),
    ])),
    new MemoryConversationArtifacts(),
  );

  const result = await assembler.assemble(input({
    maxMessages: 4,
    maxContentBytes: 4,
  }));

  assert.deepEqual(
    result.snapshot.messages.map((item) => item.messageId),
    ["thread-1", "message-4", "message-5"],
  );
  assert.equal(result.snapshot.selection.selectedContentBytes, 4);
  assert.deepEqual(result.snapshot.selection.truncationReasons, [
    "content_byte_limit",
  ]);
});

test("deleted messages freeze only a tombstone, never stale body or attachments", async () => {
  const deleted = message(4, {
    content: "body returned with a late delete event",
    deletedAt: timestamp(5),
    attachments: [{ attachmentId: "deleted-file", fileName: "secret.txt" }],
  });
  const assembler = new ConversationContextAssembler(
    new FixedConversationSource(completeSource([
      rootMessage(0, { messageId: "thread-1" }),
      deleted,
      message(5),
    ])),
    new MemoryConversationArtifacts(),
  );

  const result = await assembler.assemble(input());
  const tombstone = result.snapshot.messages.find(
    (item) => item.messageId === deleted.messageId,
  );
  assert.ok(tombstone);
  assert.equal(tombstone.content, undefined);
  assert.equal(tombstone.contentDigest, sha256Digest(""));
  assert.deepEqual(tombstone.attachments, []);
  assert.equal(tombstone.deletedAt, timestamp(5));
});
