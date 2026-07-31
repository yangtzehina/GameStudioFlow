import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { sha256Digest } from "@gamestudioflow/protocol";

import { SqliteMattermostRunStore } from "../src/features/mattermost/durable-run-store.ts";
import { MattermostIntegrationStore } from "../src/features/mattermost/store.ts";

function databaseFile(): { readonly directory: string; readonly file: string } {
  const directory = mkdtempSync(path.join(tmpdir(), "gsf-mattermost-store-"));
  return { directory, file: path.join(directory, "bridge.sqlite") };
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

    const binding = store.bindRun({
      runId: "run-1",
      idempotencyKey: "post:post-1",
      sourcePostId: "post-1",
      requesterUserId: "user-1",
      channelId: "channel-1",
      rootPostId: "post-1",
      repositoryAlias: "combat",
      proposalId: "proposal-1",
      state: "queued",
    });
    assert.equal(binding.state, "queued");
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
      idempotencyKey: "reply:post-1:run",
      channelId: "channel-1",
      rootPostId: "post-1",
      message: "queued",
      props: { kind: "run" },
    });
    assert.equal(store.pendingOutbox().length, 1);
    store.markOutboxDelivered(outbox.id, "reply-post-1");
    assert.equal(store.pendingOutbox().length, 0);
  } finally {
    store.close();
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
