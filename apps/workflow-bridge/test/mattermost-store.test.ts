import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { sha256Digest } from "@gamestudioflow/protocol";

import { SqliteMattermostRunStore } from "../src/features/mattermost/durable-run-store.ts";
import { MattermostIntegrationStore } from "../src/features/mattermost/store.ts";
import type { FrozenConversationContext } from "../src/application/agent-runs/contracts.ts";

function databaseFile(): { readonly directory: string; readonly file: string } {
  const directory = mkdtempSync(path.join(tmpdir(), "gsf-mattermost-store-"));
  return { directory, file: path.join(directory, "bridge.sqlite") };
}

function frozenConversation(label = "conversation-v1"): FrozenConversationContext {
  const digest = sha256Digest(label);
  return {
    artifact: {
      kind: "conversation/transcript+json",
      uri: `cas://sha256/${digest.slice("sha256:".length)}`,
      digest,
    },
    agentId: "coding",
    provider: "mattermost",
    channelId: "channel-1",
    threadId: "thread-1",
    triggerPostId: "post-1",
    actorUserId: "user-1",
    cutoff: "cursor:100",
    policyVersion: "conversation-policy-v1",
  };
}

test("transport store persists inbox dedupe, drafts, bindings and outbox", () => {
  const database = databaseFile();
  const store = new MattermostIntegrationStore(database.file);
  try {
    assert.equal(store.claimPost("post-1", "digest-1"), true);
    store.completePost("post-1");
    assert.equal(store.claimPost("post-1", "digest-1"), false);
    assert.equal(store.postState("post-1"), "completed");
    assert.throws(
      () => store.claimPost("post-1", "different"),
      /reused with different content/,
    );
    assert.equal(store.claimPost("post-retry", "digest-retry"), true);
    store.failPost("post-retry", "temporary transport failure");
    assert.equal(store.claimPost("post-retry", "digest-retry"), false);
    assert.equal(store.postState("post-retry"), "failed");

    const draft = store.createDraft({
      sourcePostId: "post-1",
      requesterUserId: "user-1",
      channelId: "channel-1",
      rootPostId: "post-1",
      repositoryAlias: "combat",
      instruction: "Implement parry",
      title: "Perfect parry",
    });
    assert.equal(draft.state, "pending");
    assert.equal(
      store.decideDraft(draft.draftId, "confirmed", "user-1", "channel-1").state,
      "confirmed",
    );
    assert.throws(
      () => store.decideDraft(draft.draftId, "rejected", "user-1", "channel-1"),
      /already confirmed/,
    );

    const bindingInput = {
      agentId: "coding-agent",
      runId: "run-1",
      idempotencyKey: "post:post-1",
      sourcePostId: "post-1",
      requesterUserId: "user-1",
      channelId: "channel-1",
      rootPostId: "post-1",
      repositoryAlias: "combat",
      proposalId: "proposal-1",
      conversationDigest: sha256Digest("conversation-v1"),
      conversationCutoff: "cursor:100",
      conversationPolicyVersion: "conversation-policy-v1",
      conversationConsumedThroughSequence: 7,
      state: "queued" as const,
    };
    const binding = store.bindRun(bindingInput);
    assert.equal(binding.state, "queued");
    assert.equal(binding.agentId, "coding-agent");
    assert.equal(binding.conversationDigest, sha256Digest("conversation-v1"));
    assert.equal(binding.conversationCutoff, "cursor:100");
    assert.equal(binding.conversationPolicyVersion, "conversation-policy-v1");
    assert.equal(binding.conversationConsumedThroughSequence, 7);
    assert.equal(store.bindRun(bindingInput).runId, "run-1");
    assert.throws(
      () => store.bindRun({
        ...bindingInput,
        conversationConsumedThroughSequence: 8,
      }),
      /disagrees on consumed Conversation offer/,
    );
    assert.equal(store.updateBinding("run-1", "launching").state, "launching");
    assert.equal(store.updateBinding("run-1", "running").state, "running");
    assert.equal(
      store.updateBinding("run-1", "candidate_ready", {
        outputId: "output-1",
        outputDigest: "digest-output",
      }).outputId,
      "output-1",
    );
    assert.deepEqual(
      store.listBindings(["candidate_ready"]).map((value) => value.runId),
      ["run-1"],
    );

    store.bindRun({
      runId: "run-2",
      idempotencyKey: "post:post-2",
      sourcePostId: "post-2",
      requesterUserId: "user-1",
      channelId: "channel-1",
      rootPostId: "post-2",
      repositoryAlias: "combat",
      proposalId: "proposal-2",
      state: "queued",
    });
    assert.equal(
      store.updateBinding("run-2", "candidate_ready", {
        outputId: "output-2",
        outputDigest: "digest-output-2",
      }).state,
      "candidate_ready",
    );

    const outbox = store.enqueueOutbox({
      agentId: "coding-agent",
      idempotencyKey: "reply:post-1:run",
      channelId: "channel-1",
      rootPostId: "post-1",
      message: "queued",
      props: { kind: "run" },
      cursorCommit: {
        consumerId: "coding:thread:post-1",
        provider: "mattermost",
        channelId: "channel-1",
        sequence: 7,
      },
    });
    assert.equal(outbox.agentId, "coding-agent");
    assert.deepEqual(outbox.props, {
      kind: "run",
      gamestudioflow_agent_id: "coding-agent",
      gamestudioflow_idempotency_key: "reply:post-1:run",
    });
    assert.deepEqual(outbox.cursorCommit, {
      consumerId: "coding:thread:post-1",
      provider: "mattermost",
      channelId: "channel-1",
      sequence: 7,
    });
    const replayedOutbox = store.enqueueOutbox({
      agentId: "coding-agent",
      idempotencyKey: "reply:post-1:run",
      channelId: "channel-1",
      rootPostId: "post-1",
      message: "queued",
      props: { kind: "run" },
      cursorCommit: {
        consumerId: "coding:thread:post-1",
        provider: "mattermost",
        channelId: "channel-1",
        sequence: 7,
      },
    });
    assert.equal(replayedOutbox.id, outbox.id);
    assert.deepEqual(replayedOutbox.props, outbox.props);
    assert.equal(store.pendingOutbox().length, 1);
    store.markOutboxDelivered(outbox.id, "reply-post-1");
    assert.equal(store.pendingOutbox().length, 0);
  } finally {
    store.close();
    rmSync(database.directory, { force: true, recursive: true });
  }
});

test("outbox claims are durable, crash-recoverable, and strictly oldest-first", () => {
  const database = databaseFile();
  let clock = Date.parse("2026-07-31T00:00:00.000Z");
  let firstClaims = 0;
  let secondClaims = 0;
  const firstStore = new MattermostIntegrationStore(database.file, {
    now: () => new Date(clock),
    outboxClaimId: () => `claim-first-${++firstClaims}`,
    outboxClaimLeaseMs: 1_000,
  });
  const secondStore = new MattermostIntegrationStore(database.file, {
    now: () => new Date(clock),
    outboxClaimId: () => `claim-second-${++secondClaims}`,
    outboxClaimLeaseMs: 1_000,
  });
  try {
    const oldest = firstStore.enqueueOutbox({
      idempotencyKey: "outbox-oldest",
      channelId: "channel-1",
      rootPostId: "thread-1",
      message: "oldest",
    });
    const newer = firstStore.enqueueOutbox({
      idempotencyKey: "outbox-newer",
      channelId: "channel-1",
      rootPostId: "thread-1",
      message: "newer",
    });

    const first = firstStore.claimNextOutbox();
    assert.ok(first);
    assert.equal(first.item.id, oldest.id);
    assert.equal(first.reconcileFirst, false);
    assert.equal(first.item.attempts, 0);
    assert.equal(secondStore.claimNextOutbox(), undefined);
    assert.throws(
      () => secondStore.markOutboxDelivered(oldest.id, "unclaimed-post"),
      /not pending/,
    );
    assert.throws(
      () => secondStore.markOutboxFailed(oldest.id, "unclaimed failure"),
      /not pending/,
    );

    // The first worker disappears without releasing its claim. Only the same
    // queue head is recoverable after expiry; no worker can skip to `newer`.
    clock += 1_001;
    const recovered = secondStore.claimNextOutbox();
    assert.ok(recovered);
    assert.equal(recovered.item.id, oldest.id);
    assert.equal(recovered.reconcileFirst, true);
    assert.notEqual(recovered.claimId, first.claimId);
    assert.throws(
      () => firstStore.completeOutboxClaim(first.claimId, "stale-post"),
      /Unknown Mattermost outbox claim/,
    );

    secondStore.failOutboxClaim(recovered.claimId, "uncertain POST result");
    assert.equal(firstStore.claimNextOutbox(), undefined);
    clock += 999;
    assert.equal(firstStore.claimNextOutbox(), undefined);
    clock += 1;

    const retry = firstStore.claimNextOutbox();
    assert.ok(retry);
    assert.equal(retry.item.id, oldest.id);
    assert.equal(retry.item.attempts, 1);
    assert.equal(retry.reconcileFirst, true);
    firstStore.completeOutboxClaim(retry.claimId, "delivered-oldest");

    const next = secondStore.claimNextOutbox();
    assert.ok(next);
    assert.equal(next.item.id, newer.id);
    assert.equal(next.reconcileFirst, false);
    secondStore.completeOutboxClaim(next.claimId, "delivered-newer");
    assert.equal(firstStore.claimNextOutbox(), undefined);
    assert.deepEqual(firstStore.pendingOutbox(), []);
  } finally {
    secondStore.close();
    firstStore.close();
    rmSync(database.directory, { force: true, recursive: true });
  }
});

test("outbox claim migration preserves legacy pending rows", () => {
  const database = databaseFile();
  const timestamp = "2026-07-31T00:00:00.000Z";
  const raw = new DatabaseSync(database.file);
  try {
    raw.exec(`
      CREATE TABLE mattermost_outbox (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        channel_id TEXT NOT NULL,
        root_post_id TEXT NOT NULL,
        message TEXT NOT NULL,
        props_json TEXT,
        state TEXT NOT NULL CHECK (state IN ('pending', 'delivered')),
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT NOT NULL,
        delivered_post_id TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    raw.prepare(`
      INSERT INTO mattermost_outbox (
        id, idempotency_key, channel_id, root_post_id, message, state,
        attempts, next_attempt_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)
    `).run(
      "legacy-outbox",
      "legacy-idempotency",
      "channel-1",
      "thread-1",
      "legacy pending reply",
      timestamp,
      timestamp,
      timestamp,
    );
  } finally {
    raw.close();
  }

  const store = new MattermostIntegrationStore(database.file, {
    now: () => new Date(timestamp),
    outboxClaimId: () => "claim-migrated",
  });
  try {
    assert.equal(store.enqueueOutbox({
      idempotencyKey: "legacy-idempotency",
      channelId: "channel-1",
      rootPostId: "thread-1",
      message: "legacy pending reply",
    }).id, "legacy-outbox");
    const claim = store.claimNextOutbox();
    assert.ok(claim);
    assert.equal(claim.item.id, "legacy-outbox");
    assert.equal(claim.item.agentId, "coding");
    assert.deepEqual(claim.item.props, {
      gamestudioflow_agent_id: "coding",
      gamestudioflow_idempotency_key: "legacy-idempotency",
    });
    assert.equal(claim.reconcileFirst, false);
    store.completeOutboxClaim(claim.claimId, "mattermost-post");
  } finally {
    store.close();
  }

  const verified = new DatabaseSync(database.file, { readOnly: true });
  try {
    const claimTable = verified.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name = 'mattermost_outbox_claims'
    `).get() as Record<string, unknown> | undefined;
    assert.equal(claimTable?.name, "mattermost_outbox_claims");
    const delivered = verified.prepare(`
      SELECT state, delivered_post_id FROM mattermost_outbox WHERE id = ?
    `).get("legacy-outbox") as Record<string, unknown>;
    assert.equal(delivered.state, "delivered");
    assert.equal(delivered.delivered_post_id, "mattermost-post");
    const remainingClaims = verified.prepare(`
      SELECT COUNT(*) AS count FROM mattermost_outbox_claims
    `).get() as Record<string, unknown>;
    assert.equal(Number(remainingClaims.count), 0);
  } finally {
    verified.close();
    rmSync(database.directory, { force: true, recursive: true });
  }
});

test("SQLite run store retains frozen conversation after reopen", () => {
  const database = databaseFile();
  const conversation = frozenConversation();
  const createdAt = "2026-07-30T00:00:00.000Z";
  const deadlineAt = "2026-07-30T00:15:00.000Z";
  const first = new SqliteMattermostRunStore(database.file);
  try {
    first.insert({
      postId: "post-1",
      requestDigest: sha256Digest("request-with-conversation"),
      runId: "run-1",
      proposalId: "proposal-1",
      repoAlias: "combat",
      mode: "implementation",
      requestSource: "conversation_trigger_v1",
      phase: "queued",
      cancelRequested: false,
      frozenConversation: conversation,
      conversation: {
        digest: conversation.artifact.digest,
        cutoff: conversation.cutoff,
        policyVersion: conversation.policyVersion,
      },
      createdAt,
      updatedAt: createdAt,
      deadlineAt,
    });
  } finally {
    first.close();
  }

  const reopened = new SqliteMattermostRunStore(database.file);
  try {
    const restored = reopened.getByRunId("run-1");
    assert.deepEqual(restored?.frozenConversation, conversation);
    assert.deepEqual(restored?.conversation, {
      digest: conversation.artifact.digest,
      cutoff: conversation.cutoff,
      policyVersion: conversation.policyVersion,
    });
    assert.deepEqual(reopened.getByPostId("post-1"), restored);
    assert.deepEqual(reopened.listActive(), [restored]);
  } finally {
    reopened.close();
    rmSync(database.directory, { force: true, recursive: true });
  }
});

test("SQLite run service store applies atomic lifecycle updates", () => {
  const database = databaseFile();
  const store = new SqliteMattermostRunStore(database.file);
  try {
    const createdAt = new Date().toISOString();
    store.insert({
      postId: "post-1",
      requestDigest: sha256Digest("request"),
      runId: "run-1",
      proposalId: "proposal-1",
      repoAlias: "combat",
      mode: "implementation",
      requestSource: "legacy_inline_v1",
      title: "Recoverable test run",
      instruction: "Implement the test change",
      phase: "queued",
      cancelRequested: false,
      createdAt,
      updatedAt: createdAt,
      deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const running = store.update("run-1", (current) => ({
      ...current,
      phase: "running",
      updatedAt: new Date().toISOString(),
    }));
    assert.equal(running.phase, "running");
    const cancelling = store.update("run-1", (current) => ({
      ...current,
      phase: "cancelling",
      cancelRequested: true,
      cancelReason: "operator requested cancellation",
      updatedAt: new Date().toISOString(),
    }));
    assert.equal(cancelling.cancelReason, "operator requested cancellation");
    assert.equal(store.getByPostId("post-1")?.runId, "run-1");
    assert.throws(
      () => store.insert(running),
      /post is already registered/,
    );
  } finally {
    store.close();
    rmSync(database.directory, { force: true, recursive: true });
  }
});

test("SQLite migrations preserve legacy Mattermost rows and add answered outcomes", () => {
  const database = databaseFile();
  const createdAt = "2026-07-30T00:00:00.000Z";
  const deadlineAt = "2026-07-30T00:15:00.000Z";
  const raw = new DatabaseSync(database.file);
  try {
    raw.exec(`
      CREATE TABLE mattermost_service_runs (
        post_id TEXT PRIMARY KEY,
        request_digest TEXT NOT NULL,
        run_id TEXT NOT NULL UNIQUE,
        proposal_id TEXT NOT NULL,
        repo_alias TEXT NOT NULL,
        title TEXT NOT NULL,
        instruction TEXT NOT NULL,
        phase TEXT NOT NULL CHECK (
          phase IN (
            'queued', 'starting', 'running', 'candidate_ready',
            'cancelling', 'cancelled', 'failed'
          )
        ),
        cancel_requested INTEGER NOT NULL CHECK (cancel_requested IN (0, 1)),
        cancel_reason TEXT,
        candidate_json TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deadline_at TEXT NOT NULL
      );

      CREATE TABLE mattermost_run_bindings (
        run_id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        source_post_id TEXT NOT NULL,
        requester_user_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        root_post_id TEXT NOT NULL,
        repository_alias TEXT NOT NULL,
        proposal_id TEXT NOT NULL,
        state TEXT NOT NULL CHECK (
          state IN (
            'queued', 'launching', 'running', 'candidate_ready',
            'failed', 'cancelled'
          )
        ),
        output_id TEXT,
        output_digest TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX mattermost_run_bindings_channel_idx
        ON mattermost_run_bindings(channel_id, created_at);
    `);
    raw.prepare(`
      INSERT INTO mattermost_service_runs (
        post_id, request_digest, run_id, proposal_id, repo_alias, title,
        instruction, phase, cancel_requested, created_at, updated_at,
        deadline_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "legacy-post",
      sha256Digest("legacy request"),
      "legacy-run",
      "legacy-proposal",
      "combat",
      "Legacy run",
      "Continue the legacy run",
      "running",
      0,
      createdAt,
      createdAt,
      deadlineAt,
    );
    raw.prepare(`
      INSERT INTO mattermost_run_bindings (
        run_id, idempotency_key, source_post_id, requester_user_id,
        channel_id, root_post_id, repository_alias, proposal_id, state,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      "legacy-run",
      "post:legacy-post",
      "legacy-post",
      "user-1",
      "channel-1",
      "legacy-post",
      "combat",
      "legacy-proposal",
      "running",
      createdAt,
      createdAt,
    );
  } finally {
    raw.close();
  }

  const runStore = new SqliteMattermostRunStore(database.file);
  try {
    const legacy = runStore.getByRunId("legacy-run");
    assert.equal(legacy?.phase, "running");
    assert.equal(legacy?.requestSource, "legacy_inline_v1");
    assert.equal(legacy?.title, "Legacy run");
    assert.equal(legacy?.instruction, "Continue the legacy run");
    assert.equal(legacy?.mode, "implementation");

    const response = "No repository change is required.";
    const responseDigest = sha256Digest(response);
    runStore.insert({
      postId: "answer-post",
      requestDigest: sha256Digest("answer request"),
      runId: "answer-run",
      proposalId: "answer-proposal",
      repoAlias: "combat",
      mode: "agent_request",
      requestSource: "legacy_inline_v1",
      title: "Answer a question",
      instruction: "Explain the current behavior",
      phase: "answered",
      cancelRequested: false,
      response: {
        outputId: "answer-output",
        resultDigest: responseDigest,
        producedAt: createdAt,
        text: response,
      },
      createdAt,
      updatedAt: createdAt,
      deadlineAt,
    });
    assert.equal(runStore.getByRunId("answer-run")?.response?.text, response);
  } finally {
    runStore.close();
  }

  const integrationStore = new MattermostIntegrationStore(database.file);
  try {
    const legacy = integrationStore.binding("legacy-run");
    assert.equal(legacy.state, "running");
    assert.equal(legacy.mode, "implementation");
    assert.equal(legacy.conversationConsumedThroughSequence, undefined);

    integrationStore.bindRun({
      runId: "answer-run",
      idempotencyKey: "post:answer-post",
      sourcePostId: "answer-post",
      requesterUserId: "user-1",
      channelId: "channel-1",
      rootPostId: "answer-post",
      repositoryAlias: "combat",
      proposalId: "answer-proposal",
      mode: "agent_request",
      state: "running",
    });
    const answered = integrationStore.updateBinding("answer-run", "answered", {
      outputId: "answer-output",
      outputDigest: sha256Digest("No repository change is required."),
      response: "No repository change is required.",
    });
    assert.equal(answered.state, "answered");
    assert.equal(answered.mode, "agent_request");
    assert.equal(answered.response, "No repository change is required.");
  } finally {
    integrationStore.close();
    rmSync(database.directory, { force: true, recursive: true });
  }
});
