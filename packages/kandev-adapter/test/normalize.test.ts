import assert from "node:assert/strict";
import test from "node:test";

import {
  kandevEventKey,
  normalizeNotification,
  normalizeSessionState,
  normalizeTaskState,
} from "../src/index.ts";

const NOW = "2026-07-28T19:00:00Z";

test("normalizes every audited task and session state without guessing", () => {
  assert.equal(normalizeSessionState("CREATED"), "created");
  assert.equal(normalizeSessionState("IDLE"), "idle");
  assert.equal(
    normalizeSessionState("WAITING_FOR_INPUT"),
    "waiting_for_input",
  );
  assert.equal(normalizeSessionState("FUTURE"), null);

  assert.equal(normalizeTaskState("TODO"), "todo");
  assert.equal(normalizeTaskState("IN_PROGRESS"), "in_progress");
  assert.equal(normalizeTaskState("FUTURE"), null);
});

test("builds deterministic keys for lifecycle and git events", () => {
  const statePayload = {
    task_id: "task-1",
    session_id: "session-1",
    old_state: "RUNNING",
    new_state: "WAITING_FOR_INPUT",
    updated_at: NOW,
  };
  assert.equal(
    kandevEventKey("session.state_changed", statePayload, NOW),
    "kandev:session.state_changed:session-1:waiting_for_input:2026-07-28T19%3A00%3A00Z",
  );

  const git = normalizeNotification({
    type: "notification",
    action: "session.git.event",
    timestamp: NOW,
    payload: {
      type: "commit_created",
      session_id: "session-1",
      task_id: "task-1",
      timestamp: NOW,
      commit: {
        commit_sha: "abc123",
      },
    },
  });
  assert.deepEqual(git, {
    key: "kandev:session.git.event:session-1:commit_created:abc123",
    kind: "git_commit_created",
    source: "websocket_hint",
    authoritative: false,
    rawAction: "session.git.event",
    occurredAt: NOW,
    taskId: "task-1",
    sessionId: "session-1",
  });
});

test("unknown actions, unknown states, and incomplete payloads are ignored", () => {
  assert.equal(
    normalizeNotification({
      type: "notification",
      action: "session.state_changed",
      timestamp: NOW,
      payload: {
        task_id: "task-1",
        session_id: "session-1",
        new_state: "FUTURE",
        updated_at: NOW,
      },
    }),
    null,
  );
  assert.equal(
    normalizeNotification({
      type: "notification",
      action: "session.turn.completed",
      timestamp: NOW,
      payload: {
        id: "turn-1",
        session_id: "session-1",
        task_id: "task-1",
        completed_at: NOW,
      },
    }),
    null,
  );
  assert.equal(
    kandevEventKey("new.upstream.event", { task_id: "task-1" }, NOW),
    null,
  );
  assert.equal(
    normalizeNotification({
      type: "notification",
      action: "session.activity_changed",
      timestamp: NOW,
      payload: {
        task_id: "task-1",
        session_id: "session-1",
        foreground_activity: "future_activity",
        active_subagent_count: 0,
      },
    }),
    null,
  );
});
