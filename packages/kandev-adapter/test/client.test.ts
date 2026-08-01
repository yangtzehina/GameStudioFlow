import assert from "node:assert/strict";
import { setImmediate as waitForImmediate } from "node:timers/promises";
import test from "node:test";

import {
  KANDEV_AUDITED_COMMIT,
  KandevCapabilityError,
  KandevClient,
  KandevCompatibilityError,
  KandevConnectionClosedError,
  type KandevConnectionStateEvent,
  KandevProtocolError,
  KandevTimeoutError,
  type KandevWebSocketCloseEvent,
  type KandevWebSocketLike,
  type KandevWebSocketMessageEvent,
} from "../src/index.ts";

const NOW = "2026-07-28T19:00:00Z";

class FakeWebSocket implements KandevWebSocketLike {
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: KandevWebSocketMessageEvent) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: KandevWebSocketCloseEvent) => void) | null = null;
  readonly sent: string[] = [];
  readonly closes: Array<{ readonly code: number; readonly reason: string }> = [];

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  send(data: string): void {
    if (this.readyState !== 1) {
      throw new Error("socket is not open");
    }
    this.sent.push(data);
  }

  receive(message: unknown): void {
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  close(code = 1000, reason = ""): void {
    if (code === 1011) {
      throw new DOMException("invalid code", "InvalidAccessError");
    }
    if (this.readyState === 3) return;
    this.closes.push({ code, reason });
    this.readyState = 3;
    this.onclose?.({ code, reason, wasClean: code === 1000 });
  }
}

interface SentFrame {
  readonly id: string;
  readonly type: "request";
  readonly action: string;
  readonly payload: Record<string, unknown>;
}

function sentFrame(socket: FakeWebSocket, index: number): SentFrame {
  const raw = socket.sent[index];
  assert.ok(raw);
  return JSON.parse(raw) as SentFrame;
}

function respond(
  socket: FakeWebSocket,
  request: SentFrame,
  payload: unknown,
): void {
  socket.receive({
    id: request.id,
    type: "response",
    action: request.action,
    payload,
    timestamp: NOW,
  });
}

async function settleSends(): Promise<void> {
  await waitForImmediate();
}

function makeSocketClient(
  options: {
    requestTimeoutMs?: number;
    connectTimeoutMs?: number;
  } = {},
): {
  readonly client: KandevClient;
  readonly socket: FakeWebSocket;
  readonly urls: string[];
} {
  const socket = new FakeWebSocket();
  const urls: string[] = [];
  const client = new KandevClient({
    baseUrl: "https://kandev.internal:38429",
    token: "kandev_pat_secret",
    requestTimeoutMs: options.requestTimeoutMs ?? 1_000,
    connectTimeoutMs: options.connectTimeoutMs ?? 1_000,
    fetch: async () => new Response("{}", { status: 200 }),
    webSocketFactory: (url) => {
      urls.push(url);
      return socket;
    },
  });
  return { client, socket, urls };
}

test("correlates out-of-order WS responses and uses PAT query auth", async () => {
  const { client, socket, urls } = makeSocketClient();
  const connecting = client.connect();
  socket.open();
  await connecting;

  assert.equal(urls.length, 1);
  const socketUrl = new URL(urls[0] ?? "");
  assert.equal(socketUrl.protocol, "wss:");
  assert.equal(socketUrl.pathname, "/ws");
  assert.equal(socketUrl.searchParams.get("token"), "kandev_pat_secret");

  const taskPromise = client.subscribeTask("task-1");
  const sessionPromise = client.subscribeSession("session-1");
  await settleSends();

  const taskRequest = sentFrame(socket, 0);
  const sessionRequest = sentFrame(socket, 1);
  assert.equal(taskRequest.action, "task.subscribe");
  assert.deepEqual(taskRequest.payload, { task_id: "task-1" });
  assert.equal(sessionRequest.action, "session.subscribe");
  assert.deepEqual(sessionRequest.payload, { session_id: "session-1" });
  assert.notEqual(taskRequest.id, sessionRequest.id);

  respond(socket, sessionRequest, {
    success: true,
    session_id: "session-1",
  });
  respond(socket, taskRequest, {
    success: true,
    task_id: "task-1",
  });

  assert.deepEqual(await sessionPromise, {
    success: true,
    sessionId: "session-1",
  });
  assert.deepEqual(await taskPromise, {
    success: true,
    taskId: "task-1",
  });

  client.close();
});

test("launch, cancel, stop, status, and cumulative diff honor the audited wire contract", async () => {
  const { client, socket } = makeSocketClient();
  const connecting = client.connect();
  socket.open();
  await connecting;

  const launchPromise = client.launchSession({
    taskId: "task-1",
    intent: "start",
    agentProfileId: "profile-codex",
    executorId: "exec-worktree",
    executorProfileId: "worktree-profile",
    prompt: "Implement the pinned slice.",
    planMode: false,
  });
  await settleSends();
  const launchRequest = sentFrame(socket, 0);
  assert.equal(launchRequest.action, "session.launch");
  assert.deepEqual(launchRequest.payload, {
    task_id: "task-1",
    intent: "start",
    agent_profile_id: "profile-codex",
    executor_id: "exec-worktree",
    executor_profile_id: "worktree-profile",
    prompt: "Implement the pinned slice.",
    plan_mode: false,
  });
  respond(socket, launchRequest, {
    success: true,
    task_id: "task-1",
    session_id: "session-1",
    agent_execution_id: "execution-1",
    state: "RUNNING",
    worktree_path: "/srv/kandev/tasks/task-1/game",
    worktree_branch: "kandev/task-1",
  });
  assert.deepEqual(await launchPromise, {
    success: true,
    taskId: "task-1",
    sessionId: "session-1",
    agentExecutionId: "execution-1",
    state: "RUNNING",
    normalizedState: "running",
    worktreePath: "/srv/kandev/tasks/task-1/game",
    worktreeBranch: "kandev/task-1",
  });

  const cancelPromise = client.cancelTurn("session-1");
  await settleSends();
  const cancelRequest = sentFrame(socket, 1);
  assert.equal(cancelRequest.action, "agent.cancel");
  respond(socket, cancelRequest, {
    success: true,
    session_id: "session-1",
  });
  assert.deepEqual(await cancelPromise, {
    success: true,
    sessionId: "session-1",
  });

  const stopPromise = client.stopSession("session-1", {
    reason: "M1 deadline exceeded",
    force: true,
  });
  await settleSends();
  const stopRequest = sentFrame(socket, 2);
  assert.equal(stopRequest.action, "session.stop");
  assert.deepEqual(stopRequest.payload, {
    session_id: "session-1",
    reason: "M1 deadline exceeded",
    force: true,
  });
  respond(socket, stopRequest, { success: true });
  assert.deepEqual(await stopPromise, { success: true });

  const statusPromise = client.getTaskSessionStatus("task-1", "session-1");
  await settleSends();
  const statusRequest = sentFrame(socket, 3);
  assert.equal(statusRequest.action, "task.session.status");
  assert.deepEqual(statusRequest.payload, {
    task_id: "task-1",
    session_id: "session-1",
  });
  respond(socket, statusRequest, {
    task_id: "task-1",
    session_id: "session-1",
    state: "CANCELLED",
    is_agent_running: false,
    updated_at: NOW,
  });
  assert.deepEqual(await statusPromise, {
    taskId: "task-1",
    sessionId: "session-1",
    state: "CANCELLED",
    normalizedState: "cancelled",
    isAgentRunning: false,
    updatedAt: NOW,
  });

  const diffPromise = client.cumulativeDiff("session-1");
  await settleSends();
  const diffRequest = sentFrame(socket, 4);
  assert.equal(diffRequest.action, "session.cumulative_diff");
  respond(socket, diffRequest, {
    cumulative_diff: {
      success: true,
      base_commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      head_commit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      total_commits: 2,
      files: {
        "src/game.ts": {
          status: "modified",
          staged: false,
          additions: 12,
          deletions: 3,
          diff: "diff --git a/src/game.ts b/src/game.ts",
          diff_skip_reason: "truncated",
        },
      },
      truncated_files_count: 4,
    },
  });
  assert.deepEqual(await diffPromise, {
    sessionId: "session-1",
    ready: true,
    cumulativeDiff: {
      success: true,
      baseCommit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      headCommit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      totalCommits: 2,
      files: {
        "src/game.ts": {
          status: "modified",
          staged: false,
          additions: 12,
          deletions: 3,
          diff: "diff --git a/src/game.ts b/src/game.ts",
          diffSkipReason: "truncated",
        },
      },
      truncatedFilesCount: 4,
    },
  });

  client.close();
});

test("task Session status rejects mismatched identifiers and malformed runtime state", async () => {
  const { client, socket } = makeSocketClient();
  const connecting = client.connect();
  socket.open();
  await connecting;

  const mismatched = client.getTaskSessionStatus("task-1", "session-1");
  await settleSends();
  respond(socket, sentFrame(socket, 0), {
    task_id: "task-1",
    session_id: "session-other",
    state: "CANCELLED",
    is_agent_running: false,
  });
  await assert.rejects(mismatched, KandevProtocolError);

  const malformed = client.getTaskSessionStatus("task-1", "session-1");
  await settleSends();
  respond(socket, sentFrame(socket, 1), {
    task_id: "task-1",
    session_id: "session-1",
    state: "CANCELLED",
    is_agent_running: "no",
  });
  await assert.rejects(malformed, KandevProtocolError);

  client.close();
});

test("cumulative diff parsing rejects unaudited fields and identities", async (t) => {
  const validDiff = (): Record<string, unknown> => ({
    success: true,
    base_commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    head_commit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    total_commits: 1,
    files: {
      "src/game.ts": {
        status: "modified",
        staged: false,
        additions: 1,
        deletions: 0,
        diff: "diff --git a/src/game.ts b/src/game.ts",
      },
    },
    truncated_files_count: 0,
  });
  const rejectDiff = async (
    cumulativeDiff: Record<string, unknown>,
    expected: RegExp,
  ): Promise<void> => {
    const { client, socket } = makeSocketClient();
    const connecting = client.connect();
    socket.open();
    await connecting;
    const pending = client.cumulativeDiff("session-1");
    await settleSends();
    respond(socket, sentFrame(socket, 0), {
      ready: true,
      cumulative_diff: cumulativeDiff,
    });
    await assert.rejects(
      pending,
      (error: unknown) => {
        assert.ok(error instanceof KandevProtocolError);
        assert.match(error.message, expected);
        return true;
      },
    );
    client.close();
  };

  await t.test("rejects an extra cumulative-diff field", async () => {
    await rejectDiff(
      { ...validDiff(), future_summary: "not audited" },
      /unsupported field\(s\): future_summary/,
    );
  });

  await t.test("rejects file.complete=false instead of treating it as complete", async () => {
    const diff = validDiff();
    const files = diff.files as Record<string, Record<string, unknown>>;
    const file = files["src/game.ts"];
    assert.ok(file);
    files["src/game.ts"] = { ...file, complete: false };
    await rejectDiff(diff, /unsupported field\(s\): complete/);
  });

  await t.test("rejects an unknown file status", async () => {
    const diff = validDiff();
    const files = diff.files as Record<string, Record<string, unknown>>;
    const file = files["src/game.ts"];
    assert.ok(file);
    files["src/game.ts"] = { ...file, status: "copied" };
    await rejectDiff(diff, /status is unsupported: copied/);
  });

  await t.test("rejects abbreviated and uppercase Git object IDs", async () => {
    await rejectDiff(
      { ...validDiff(), base_commit: "abcdef0" },
      /must be full lowercase Git object IDs/,
    );
    await rejectDiff(
      {
        ...validDiff(),
        head_commit: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
      },
      /must be full lowercase Git object IDs/,
    );
  });
});

test("respondPermission approves one opaque pending option through the audited action", async () => {
  const { client, socket } = makeSocketClient();
  const connecting = client.connect();
  socket.open();
  await connecting;

  const pending = client.respondPermission(
    "session-1",
    "pending-opaque-1",
    "option-opaque-allow-once",
  );
  await settleSends();
  const request = sentFrame(socket, 0);
  assert.equal(request.action, "permission.respond");
  assert.deepEqual(request.payload, {
    session_id: "session-1",
    pending_id: "pending-opaque-1",
    option_id: "option-opaque-allow-once",
    cancelled: false,
    rejected: false,
  });

  respond(socket, request, {
    success: true,
    session_id: "session-1",
    pending_id: "pending-opaque-1",
  });
  assert.deepEqual(await pending, {
    success: true,
    sessionId: "session-1",
    pendingId: "pending-opaque-1",
  });

  client.close();
});

test("respondPermission rejects invalid input and malformed acknowledgements", async () => {
  const { client, socket } = makeSocketClient();

  await assert.rejects(
    client.respondPermission("", "pending-1", "option-1"),
    TypeError,
  );
  await assert.rejects(
    client.respondPermission("session-1", "", "option-1"),
    TypeError,
  );
  await assert.rejects(
    client.respondPermission("session-1", "pending-1", ""),
    TypeError,
  );
  assert.equal(socket.sent.length, 0);

  const connecting = client.connect();
  socket.open();
  await connecting;

  const mismatched = client.respondPermission(
    "session-1",
    "pending-1",
    "option-1",
  );
  await settleSends();
  respond(socket, sentFrame(socket, 0), {
    success: true,
    session_id: "session-other",
    pending_id: "pending-1",
  });
  await assert.rejects(mismatched, KandevProtocolError);

  const malformed = client.respondPermission(
    "session-1",
    "pending-2",
    "option-2",
  );
  await settleSends();
  respond(socket, sentFrame(socket, 1), {
    success: "yes",
    session_id: "session-1",
    pending_id: "pending-2",
  });
  await assert.rejects(malformed, KandevProtocolError);

  client.close();
});

test("notifications are validated hints and malformed shapes are dropped", async () => {
  const { client, socket } = makeSocketClient();
  const events: unknown[] = [];
  const unsubscribe = client.onNotification((event) => {
    events.push(event);
  });
  const connecting = client.connect();
  socket.open();
  await connecting;

  socket.receive({
    type: "notification",
    action: "session.turn.completed",
    timestamp: NOW,
    payload: {
      id: "turn-1",
      session_id: "session-1",
      task_id: "task-1",
      started_at: "2026-07-28T18:59:00Z",
      completed_at: NOW,
      created_at: "2026-07-28T18:59:00Z",
      updated_at: NOW,
      had_output: true,
    },
  });
  socket.receive({
    type: "notification",
    action: "session.turn.completed",
    timestamp: NOW,
    payload: {
      id: "turn-malformed",
      session_id: "session-1",
      task_id: "task-1",
      completed_at: NOW,
      had_output: "yes",
    },
  });
  socket.receive({
    type: "notification",
    action: "future.unknown.event",
    timestamp: NOW,
    payload: { session_id: "session-1" },
  });

  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    key: "kandev:session.turn.completed:session-1:turn-1:2026-07-28T19%3A00%3A00Z",
    kind: "turn_completed",
    source: "websocket_hint",
    authoritative: false,
    rawAction: "session.turn.completed",
    occurredAt: NOW,
    taskId: "task-1",
    sessionId: "session-1",
    turnId: "turn-1",
    hadOutput: true,
  });

  unsubscribe();
  client.close();
});

test("request timeout and socket close reject pending work", async () => {
  const timed = makeSocketClient({ requestTimeoutMs: 15 });
  const timedConnect = timed.client.connect();
  timed.socket.open();
  await timedConnect;
  await assert.rejects(
    timed.client.subscribeTask("task-timeout"),
    KandevTimeoutError,
  );
  timed.client.close();

  const closed = makeSocketClient();
  const closedConnect = closed.client.connect();
  closed.socket.open();
  await closedConnect;
  const pending = closed.client.subscribeTask("task-close");
  await settleSends();
  closed.socket.close(1006, "network dropped");
  await assert.rejects(pending, KandevConnectionClosedError);
  closed.client.close();
});

test("reports connection lifecycle and permits a fresh socket after disconnect", async () => {
  const sockets: FakeWebSocket[] = [];
  const client = new KandevClient({
    baseUrl: "https://kandev.internal:38429",
    requestTimeoutMs: 1_000,
    connectTimeoutMs: 1_000,
    fetch: async () => new Response("{}", { status: 200 }),
    webSocketFactory: () => {
      const socket = new FakeWebSocket();
      sockets.push(socket);
      return socket;
    },
  });
  const events: KandevConnectionStateEvent[] = [];
  const unsubscribe = client.onConnectionState((event) => events.push(event));

  const first = client.connect();
  sockets[0]?.open();
  await first;
  sockets[0]?.close(1006, "network dropped");

  const second = client.connect();
  sockets[1]?.open();
  await second;
  client.close("test complete");

  assert.deepEqual(events, [
    { state: "connecting" },
    { state: "connected" },
    { state: "disconnected", reason: "network dropped", code: 1006 },
    { state: "connecting" },
    { state: "connected" },
    { state: "closed", reason: "test complete" },
  ]);
  unsubscribe();
});

test("an established WebSocket error closes with a legal application code", async () => {
  const { client, socket } = makeSocketClient();
  const connecting = client.connect();
  socket.open();
  await connecting;

  socket.onerror?.({});

  assert.deepEqual(socket.closes, [{ code: 4000, reason: "websocket error" }]);
  client.close();
});

test("mismatched and malformed WS responses fail closed", async () => {
  const { client, socket } = makeSocketClient();
  const connecting = client.connect();
  socket.open();
  await connecting;

  const pending = client.subscribeTask("task-1");
  await settleSends();
  const request = sentFrame(socket, 0);
  socket.receive({
    id: request.id,
    type: "response",
    action: "session.subscribe",
    payload: { success: true, task_id: "task-1" },
    timestamp: NOW,
  });
  await assert.rejects(pending, KandevProtocolError);

  const malformed = client.subscribeTask("task-2");
  await settleSends();
  respond(socket, sentFrame(socket, 1), {
    success: "yes",
    task_id: "task-2",
  });
  await assert.rejects(malformed, KandevProtocolError);
  client.close();
});

interface CapturedHttpRequest {
  readonly url: URL;
  readonly init: RequestInit;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("HTTP uses Bearer auth, negotiates codex-acp, and parses authoritative snapshots", async () => {
  const requests: CapturedHttpRequest[] = [];
  const fakeFetch = (async (
    input: string | URL | Request,
    init: RequestInit = {},
  ): Promise<Response> => {
    const url = new URL(
      input instanceof Request ? input.url : input.toString(),
    );
    requests.push({ url, init });

    if (url.pathname === "/api/v1/agents") {
      return jsonResponse({
        agents: [{
          id: "agent-db-id",
          name: "codex-acp",
          profiles: [{
            id: "profile-codex",
            agent_id: "agent-db-id",
            name: "Codex implementation",
            model: "",
            config_options: {},
            auto_approve: false,
            cli_flags: [],
            env_vars: [],
            cli_passthrough: false,
            command_prefix: "",
          }],
        }],
        total: 1,
      });
    }
    if (url.pathname === "/api/v1/agent-models/codex-acp") {
      return jsonResponse({
        agent_name: "codex-acp",
        status: "ok",
        models: [{
          id: "gpt-5.6-codex",
          name: "GPT-5.6 Codex",
          provider: "openai",
          context_window: 400000,
          is_default: true,
        }],
        current_model_id: "gpt-5.6-codex",
        modes: [{
          id: "default",
          name: "Default",
        }],
        current_mode_id: "default",
        error: null,
      });
    }
    if (url.pathname === "/api/v1/tasks") {
      return jsonResponse({
        id: "task-1",
        workspace_id: "workspace-1",
        workflow_id: "workflow-1",
        workflow_step_id: "step-build",
        title: "Perfect parry",
        description: "Implement the approved context.",
        state: "TODO",
        priority: "high",
        position: 0,
        metadata: { external_run_id: "run-1" },
        repositories: [{
          id: "task-repository-1",
          task_id: "task-1",
          repository_id: "repository-1",
          base_branch: "main",
          checkout_branch: "kandev/task-1",
          position: 0,
          metadata: { source: "m1" },
          created_at: NOW,
          updated_at: NOW,
        }],
        session_id: "session-1",
        created_at: NOW,
        updated_at: NOW,
      });
    }
    if (url.pathname === "/api/v1/task-sessions/session-1") {
      return jsonResponse({
        session: {
          id: "session-1",
          task_id: "task-1",
          name: "",
          agent_execution_id: "execution-1",
          agent_profile_id: "profile-codex",
          executor_id: "exec-worktree",
          executor_profile_id: "worktree-profile",
          state: "WAITING_FOR_INPUT",
          metadata: { context_digest: "sha256:abc" },
          agent_profile_snapshot: {
            id: "profile-codex",
            model: "gpt-5.6-codex",
            mode: "default",
            auto_approve: false,
            dangerously_skip_permissions: false,
            cli_passthrough: false,
          },
          started_at: "2026-07-28T18:00:00Z",
          updated_at: NOW,
          is_primary: true,
          is_passthrough: false,
          foreground_activity: "background",
          active_subagent_count: 2,
          worktree_id: "worktree-1",
          worktree_path: "/srv/kandev/tasks/task-1/game",
          worktree_branch: "kandev/task-1",
          worktrees: [{
            id: "association-1",
            session_id: "session-1",
            worktree_id: "worktree-1",
            repository_id: "repository-1",
            position: 0,
            created_at: "2026-07-28T18:00:00Z",
            worktree_path: "/srv/kandev/tasks/task-1/game",
            worktree_branch: "kandev/task-1",
          }],
        },
      });
    }
    if (
      url.pathname ===
      "/api/v1/task-sessions/session-1/messages"
    ) {
      return jsonResponse({
        messages: [{
          id: "message-1",
          session_id: "session-1",
          task_id: "task-1",
          turn_id: "turn-1",
          author_type: "agent",
          type: "message",
          content: "Done.",
          requests_input: false,
          created_at: NOW,
          updated_at: NOW,
        }],
        total: 1,
        has_more: false,
        cursor: "",
      });
    }
    if (url.pathname === "/api/v1/task-sessions/session-1/turns") {
      return jsonResponse({
        turns: [{
          id: "turn-1",
          session_id: "session-1",
          task_id: "task-1",
          started_at: "2026-07-28T18:59:00Z",
          completed_at: NOW,
          created_at: "2026-07-28T18:59:00Z",
          updated_at: NOW,
        }],
        total: 1,
      });
    }
    return jsonResponse({ error: "not found" }, 404);
  }) as typeof fetch;

  const client = new KandevClient({
    baseUrl: "http://kandev.internal:38429",
    token: "kandev_pat_http",
    fetch: fakeFetch,
    webSocketFactory: () => new FakeWebSocket(),
  });

  const agent = await client.negotiateAgent("codex", {
    model: "gpt-5.6-codex",
    mode: "default",
    refresh: true,
  });
  assert.equal(agent.agentName, "codex-acp");
  assert.equal(agent.profile.id, "profile-codex");
  assert.deepEqual(agent.profile.configOptions, {});
  assert.deepEqual(agent.profile.cliFlags, []);
  assert.deepEqual(agent.profile.envVars, []);
  assert.equal(agent.profile.commandPrefix, "");
  assert.equal(agent.ready, true);
  assert.equal(agent.selectedModel, "gpt-5.6-codex");
  assert.equal(
    requests[1]?.url.searchParams.get("refresh"),
    "true",
  );

  const task = await client.createTask({
    workspaceId: "workspace-1",
    workflowId: "workflow-1",
    workflowStepId: "step-build",
    title: "Perfect parry",
    description: "Implement the approved context.",
    priority: "high",
    metadata: { external_run_id: "run-1" },
    prepareSession: true,
    agentProfileId: agent.profile.id,
    executorId: "exec-worktree",
    executorProfileId: "worktree-profile",
  });
  assert.equal(task.normalizedState, "todo");
  assert.equal(task.sessionId, "session-1");
  assert.deepEqual(task.repositories, [{
    id: "task-repository-1",
    taskId: "task-1",
    repositoryId: "repository-1",
    baseBranch: "main",
    checkoutBranch: "kandev/task-1",
    position: 0,
    metadata: { source: "m1" },
    createdAt: NOW,
    updatedAt: NOW,
  }]);

  const createRequest = requests.find(
    (request) =>
      request.url.pathname === "/api/v1/tasks" &&
      request.init.method === "POST",
  );
  assert.ok(createRequest);
  assert.deepEqual(JSON.parse(String(createRequest.init.body)), {
    workspace_id: "workspace-1",
    workflow_id: "workflow-1",
    workflow_step_id: "step-build",
    title: "Perfect parry",
    description: "Implement the approved context.",
    priority: "high",
    metadata: { external_run_id: "run-1" },
    prepare_session: true,
    agent_profile_id: "profile-codex",
    executor_id: "exec-worktree",
    executor_profile_id: "worktree-profile",
  });

  const session = await client.getSession("session-1");
  assert.equal(session.normalizedState, "waiting_for_input");
  assert.equal(session.foregroundActivity, "background");
  assert.equal(session.activeSubagentCount, 2);
  assert.equal(session.worktrees[0]?.repositoryId, "repository-1");
  assert.deepEqual(session.agentProfileSnapshot, {
    id: "profile-codex",
    model: "gpt-5.6-codex",
    mode: "default",
    auto_approve: false,
    dangerously_skip_permissions: false,
    cli_passthrough: false,
  });

  const messages = await client.getSessionMessages("session-1", {
    limit: 50,
    sort: "asc",
  });
  assert.equal(messages.messages[0]?.content, "Done.");
  const turns = await client.getSessionTurns("session-1");
  assert.equal(turns.turns[0]?.id, "turn-1");

  for (const request of requests) {
    const headers = new Headers(request.init.headers);
    assert.equal(
      headers.get("authorization"),
      "Bearer kandev_pat_http",
    );
    assert.equal(request.url.searchParams.has("token"), false);
  }
  client.close();
});

test("message parsing preserves raw input and rejects unaudited message variants", async (t) => {
  const message = (
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    id: "message-1",
    session_id: "session-1",
    task_id: "task-1",
    turn_id: "turn-1",
    author_type: "user",
    type: "message",
    content: "Implement the pinned slice.",
    raw_content:
      "<kandev-system>trusted hidden context</kandev-system>\n\nImplement the pinned slice.",
    requests_input: false,
    metadata: { has_hidden_prompts: true },
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  });
  const clientFor = (candidate: Record<string, unknown>): KandevClient =>
    new KandevClient({
      baseUrl: "http://kandev.internal",
      fetch: (async () =>
        jsonResponse({
          messages: [candidate],
          total: 1,
          has_more: false,
          cursor: "",
        })) as typeof fetch,
      webSocketFactory: () => new FakeWebSocket(),
    });
  const read = (candidate: Record<string, unknown>) => {
    const client = clientFor(candidate);
    return {
      client,
      result: client.getSessionMessages("session-1"),
    };
  };
  const rejectsMessage = async (
    candidate: Record<string, unknown>,
    expected: RegExp,
  ): Promise<void> => {
    const { client, result } = read(candidate);
    await assert.rejects(
      result,
      (error: unknown) => {
        assert.ok(error instanceof KandevProtocolError);
        assert.match(error.message, expected);
        return true;
      },
    );
    client.close();
  };

  await t.test("preserves exact raw_content independently of visible content", async () => {
    const candidate = message();
    const { client, result } = read(candidate);
    const page = await result;
    assert.equal(
      page.messages[0]?.rawContent,
      candidate.raw_content,
    );
    assert.equal(
      page.messages[0]?.content,
      "Implement the pinned slice.",
    );
    client.close();
  });

  await t.test("rejects non-string raw_content", async () => {
    await rejectsMessage(
      message({ raw_content: { text: "not wire-compatible" } }),
      /raw_content must be a string/,
    );
  });

  await t.test("rejects unknown author and message types", async () => {
    await rejectsMessage(
      message({ author_type: "system" }),
      /author_type is unsupported: system/,
    );
    await rejectsMessage(
      message({ type: "future_agent_event" }),
      /type is unsupported: future_agent_event/,
    );
  });

  await t.test("rejects unaudited lifecycle and status fields", async () => {
    await rejectsMessage(
      message({ lifecycle: "completed" }),
      /unsupported field\(s\): lifecycle/,
    );
    await rejectsMessage(
      message({ status: "completed" }),
      /unsupported field\(s\): status/,
    );
  });

  await t.test("rejects invalid request lifecycle statuses", async () => {
    await rejectsMessage(
      message({
        type: "permission_request",
        metadata: { status: "future_permission_state" },
      }),
      /status is unsupported for permission_request/,
    );
    await rejectsMessage(
      message({
        type: "clarification_request",
        metadata: { status: "future_clarification_state" },
      }),
      /status is unsupported for clarification_request/,
    );
    await rejectsMessage(
      message({ metadata: { status: 7 } }),
      /metadata\.status must be a string/,
    );
  });
});

test("createTask normalizes task repositories by unique position and rejects cross-task rows", async (t) => {
  const repository = (
    id: string,
    position: number,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    id,
    task_id: "task-1",
    repository_id: `repository-${id}`,
    base_branch: "main",
    position,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  });
  const clientFor = (
    repositories: readonly Record<string, unknown>[],
  ): KandevClient =>
    new KandevClient({
      baseUrl: "http://kandev.internal",
      fetch: (async () =>
        jsonResponse({
          id: "task-1",
          workspace_id: "workspace-1",
          workflow_id: "workflow-1",
          workflow_step_id: "step-build",
          title: "Repository binding",
          description: "",
          state: "TODO",
          priority: "",
          repositories,
          created_at: NOW,
          updated_at: NOW,
        })) as typeof fetch,
      webSocketFactory: () => new FakeWebSocket(),
    });
  const create = (client: KandevClient) =>
    client.createTask({
      workspaceId: "workspace-1",
      workflowId: "workflow-1",
      workflowStepId: "step-build",
      title: "Repository binding",
    });

  await t.test("returns a deterministic ascending position order", async () => {
    const client = clientFor([
      repository("late", 5),
      repository("first", 1),
    ]);
    const task = await create(client);
    assert.deepEqual(
      task.repositories.map((item) => [item.id, item.position]),
      [["first", 1], ["late", 5]],
    );
    client.close();
  });

  await t.test("rejects a repository owned by another task", async () => {
    const client = clientFor([
      repository("cross-task", 0, { task_id: "task-other" }),
    ]);
    await assert.rejects(
      create(client),
      (error: unknown) => {
        assert.ok(error instanceof KandevProtocolError);
        assert.match(error.message, /task_id does not match its parent task/);
        return true;
      },
    );
    client.close();
  });

  await t.test("rejects duplicate positions", async () => {
    const client = clientFor([
      repository("one", 0),
      repository("two", 0),
    ]);
    await assert.rejects(
      create(client),
      (error: unknown) => {
        assert.ok(error instanceof KandevProtocolError);
        assert.match(error.message, /must use unique positions/);
        return true;
      },
    );
    client.close();
  });

  await t.test("rejects an empty repository id", async () => {
    const client = clientFor([
      repository("empty", 0, { repository_id: "" }),
    ]);
    await assert.rejects(create(client), KandevProtocolError);
    client.close();
  });
});

test("listTaskSessions uses task-scoped HTTP auth and strictly normalizes summaries", async () => {
  const requests: CapturedHttpRequest[] = [];
  const taskId = "task 1/with slash";
  const fakeFetch = (async (
    input: string | URL | Request,
    init: RequestInit = {},
  ): Promise<Response> => {
    const url = new URL(
      input instanceof Request ? input.url : input.toString(),
    );
    requests.push({ url, init });
    return jsonResponse({
      sessions: [{
        id: "session-1",
        task_id: taskId,
        name: "",
        agent_execution_id: "execution-1",
        agent_profile_id: "profile-codex",
        executor_id: "exec-worktree",
        executor_profile_id: "worktree-profile",
        base_commit_sha: "0123456789abcdef0123456789abcdef01234567",
        state: "RUNNING",
        started_at: "2026-07-28T18:00:00Z",
        updated_at: NOW,
        is_primary: true,
        is_passthrough: false,
        foreground_activity: "generating",
        active_subagent_count: 1,
        worktrees: [{
          id: "association-1",
          session_id: "session-1",
          worktree_id: "worktree-1",
          repository_id: "repository-1",
          position: 0,
          created_at: "2026-07-28T18:00:00Z",
          worktree_path: "/srv/kandev/tasks/task-1/game",
          worktree_branch: "kandev/task-1",
        }],
      }],
      total: 1,
    });
  }) as typeof fetch;
  const client = new KandevClient({
    baseUrl: "http://kandev.internal:38429",
    token: "kandev_pat_http",
    fetch: fakeFetch,
    webSocketFactory: () => new FakeWebSocket(),
  });

  const page = await client.listTaskSessions(taskId);

  assert.equal(page.total, 1);
  assert.equal(page.sessions[0]?.taskId, taskId);
  assert.equal(page.sessions[0]?.normalizedState, "running");
  assert.equal(page.sessions[0]?.foregroundActivity, "generating");
  assert.equal(page.sessions[0]?.activeSubagentCount, 1);
  assert.equal(
    page.sessions[0]?.worktrees[0]?.repositoryId,
    "repository-1",
  );
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.init.method, "GET");
  assert.equal(
    requests[0]?.url.pathname,
    "/api/v1/tasks/task%201%2Fwith%20slash/sessions",
  );
  const headers = new Headers(requests[0]?.init.headers);
  assert.equal(headers.get("authorization"), "Bearer kandev_pat_http");
  assert.equal(requests[0]?.url.searchParams.has("token"), false);
  client.close();
});

test("listTaskSessions rejects incomplete pages and broken session bindings", async (t) => {
  const summary = {
    id: "session-1",
    task_id: "task-1",
    name: "",
    state: "RUNNING",
    started_at: "2026-07-28T18:00:00Z",
    updated_at: NOW,
    is_primary: true,
    is_passthrough: false,
    active_subagent_count: 0,
  };
  const clientFor = (body: unknown): KandevClient =>
    new KandevClient({
      baseUrl: "http://kandev.internal",
      fetch: (async () => jsonResponse(body)) as typeof fetch,
      webSocketFactory: () => new FakeWebSocket(),
    });

  await t.test("total must describe the complete unpaginated list", async () => {
    const client = clientFor({ sessions: [summary], total: 2 });
    await assert.rejects(
      client.listTaskSessions("task-1"),
      (error: unknown) => {
        assert.ok(error instanceof KandevProtocolError);
        assert.match(error.message, /total must equal sessions\.length/);
        return true;
      },
    );
    client.close();
  });

  await t.test("every summary must belong to the requested task", async () => {
    const client = clientFor({
      sessions: [{ ...summary, task_id: "task-other" }],
      total: 1,
    });
    await assert.rejects(
      client.listTaskSessions("task-1"),
      (error: unknown) => {
        assert.ok(error instanceof KandevProtocolError);
        assert.match(error.message, /task_id does not match/);
        return true;
      },
    );
    client.close();
  });

  await t.test("worktrees must belong to their parent session", async () => {
    const client = clientFor({
      sessions: [{
        ...summary,
        worktrees: [{
          id: "association-1",
          session_id: "session-other",
          worktree_id: "worktree-1",
          repository_id: "repository-1",
          position: 0,
          created_at: NOW,
        }],
      }],
      total: 1,
    });
    await assert.rejects(
      client.listTaskSessions("task-1"),
      (error: unknown) => {
        assert.ok(error instanceof KandevProtocolError);
        assert.match(error.message, /session_id does not match/);
        return true;
      },
    );
    client.close();
  });

  await t.test("M1 compatibility fields remain mandatory", async () => {
    const {
      active_subagent_count: _omitted,
      ...v082Summary
    } = summary;
    const client = clientFor({
      sessions: [v082Summary],
      total: 1,
    });
    await assert.rejects(
      client.listTaskSessions("task-1"),
      (error: unknown) => {
        assert.ok(error instanceof KandevCompatibilityError);
        assert.equal(error.missingField, "active_subagent_count");
        return true;
      },
    );
    client.close();
  });
});

test("capability negotiation fails closed on unavailable agents and malformed session state", async () => {
  const responses = new Map<string, unknown>([
    ["/api/v1/agents", {
      agents: [{
        id: "agent-db-id",
        name: "codex-acp",
        profiles: [{
          id: "profile-codex",
          agent_id: "agent-db-id",
          name: "Codex",
          model: "",
          auto_approve: false,
          cli_flags: [],
          cli_passthrough: false,
        }],
      }],
      total: 1,
    }],
    ["/api/v1/agent-models/codex-acp", {
      agent_name: "codex-acp",
      status: "auth_required",
      models: [],
      modes: [],
      error: "run codex login",
    }],
    ["/api/v1/task-sessions/session-unknown", {
      session: {
        id: "session-unknown",
        task_id: "task-1",
        name: "",
        state: "NEW_UPSTREAM_STATE",
        started_at: NOW,
        updated_at: NOW,
        is_primary: true,
        is_passthrough: false,
        active_subagent_count: 0,
      },
    }],
    ["/api/v1/task-sessions/session-v082", {
      session: {
        id: "session-v082",
        task_id: "task-1",
        name: "",
        state: "RUNNING",
        started_at: NOW,
        updated_at: NOW,
        is_primary: true,
        is_passthrough: false,
      },
    }],
    ["/api/v1/task-sessions/session-malformed-profile", {
      session: {
        id: "session-malformed-profile",
        task_id: "task-1",
        name: "",
        state: "RUNNING",
        agent_profile_snapshot: "not-an-object",
        started_at: NOW,
        updated_at: NOW,
        is_primary: true,
        is_passthrough: false,
        active_subagent_count: 0,
      },
    }],
  ]);
  const fakeFetch = (async (
    input: string | URL | Request,
  ): Promise<Response> => {
    const url = new URL(
      input instanceof Request ? input.url : input.toString(),
    );
    return jsonResponse(responses.get(url.pathname));
  }) as typeof fetch;
  const client = new KandevClient({
    baseUrl: "http://kandev.internal",
    fetch: fakeFetch,
    webSocketFactory: () => new FakeWebSocket(),
  });

  await assert.rejects(
    client.negotiateAgent("codex"),
    KandevCapabilityError,
  );
  const diagnostic = await client.negotiateAgent("codex", {
    requireReady: false,
  });
  assert.equal(diagnostic.ready, false);
  assert.equal(diagnostic.status, "auth_required");
  await assert.rejects(
    client.getSession("session-unknown"),
    KandevProtocolError,
  );
  await assert.rejects(
    client.getSession("session-v082"),
    (error: unknown) => {
      assert.ok(error instanceof KandevCompatibilityError);
      assert.equal(error.missingField, "active_subagent_count");
      assert.equal(error.auditedCommit, KANDEV_AUDITED_COMMIT);
      assert.match(error.message, /v0\.82\.0 is incompatible/);
      return true;
    },
  );
  await assert.rejects(
    client.getSession("session-malformed-profile"),
    (error: unknown) => {
      assert.ok(error instanceof KandevProtocolError);
      assert.match(
        error.message,
        /agent_profile_snapshot must be a JSON object/,
      );
      return true;
    },
  );
  client.close();
});

test("security preflight endpoints expose policy without leaking environment or MCP secrets", async () => {
  const requestedPaths: string[] = [];
  const responses = new Map<string, unknown>([
    ["/api/v1/agents", {
      agents: [{
        id: "agent-db-id",
        name: "codex-acp",
        profiles: [{
          id: "profile-codex",
          agent_id: "agent-db-id",
          name: "Codex implementation",
          model: "gpt-5.6-codex",
          config_options: { reasoning_effort: "high" },
          auto_approve: false,
          cli_flags: [{
            description: "Search parent directories",
            flag: "--search",
            enabled: true,
          }],
          env_vars: [
            { key: "CODEX_PATH", value: "/host/secret/codex" },
            { key: "API_TOKEN", secret_id: "secret-store-id" },
          ],
          cli_passthrough: false,
          command_prefix: "greywall --",
        }],
      }],
      total: 1,
    }],
    ["/api/v1/agent-models/codex-acp", {
      agent_name: "codex-acp",
      status: "ok",
      models: [{
        id: "gpt-5.6-codex",
        name: "GPT-5.6 Codex",
      }],
      current_model_id: "gpt-5.6-codex",
      modes: [],
      error: null,
    }],
    ["/api/v1/agent-profiles/profile-codex/mcp-config", {
      profile_id: "profile-codex",
      enabled: true,
      servers: {
        source_control: {
          type: "stdio",
          command: "/host/private/mcp-server",
          args: ["--token", "mcp-argv-secret"],
          env: { MCP_TOKEN: "mcp-env-secret" },
          headers: { Authorization: "Bearer mcp-header-secret" },
          mode: "per_session",
        },
      },
    }],
    ["/api/v1/executor-profiles", {
      profiles: [{
        id: "executor-profile-worktree",
        executor_id: "executor-worktree",
        executor_type: "worktree",
        executor_name: "Local worktree",
        name: "M1 worktree",
        mcp_policy: "",
        config: { worktree_root: "/srv/kandev/worktrees" },
        prepare_script: "",
        cleanup_script: "",
        env_vars: [
          { key: "BUILD_TOKEN", value: "executor-env-secret" },
        ],
        created_at: NOW,
        updated_at: NOW,
      }],
      total: 1,
    }],
    ["/api/v1/repositories/repository-1", {
      id: "repository-1",
      workspace_id: "workspace-1",
      name: "Game",
      source_type: "local",
      local_path: "/srv/kandev/repositories/game",
      provider: "",
      provider_repo_id: "",
      provider_host: "",
      provider_owner: "",
      provider_name: "",
      remote_url: "",
      default_branch: "main",
      worktree_branch_prefix: "kandev/",
      worktree_branch_template: "kandev/{task_id}",
      pull_before_worktree: false,
      setup_script: "",
      cleanup_script: "",
      dev_script: "",
      copy_files: "",
      created_at: NOW,
      updated_at: NOW,
    }],
    ["/api/v1/repositories/repository-1/scripts", {
      scripts: [{
        id: "script-2",
        repository_id: "repository-1",
        name: "Second",
        command: "npm test",
        position: 1,
        created_at: NOW,
        updated_at: NOW,
      }, {
        id: "script-1",
        repository_id: "repository-1",
        name: "First",
        command: "npm ci",
        position: 0,
        created_at: NOW,
        updated_at: NOW,
      }],
      total: 2,
    }],
    ["/api/v1/workflows/workflow-1/snapshot", {
      workflow: {
        id: "workflow-1",
        workspace_id: "workspace-1",
        name: "Development",
        agent_profile_id: "profile-codex",
        sort_order: 0,
        created_at: NOW,
        updated_at: NOW,
      },
      steps: [{
        id: "step-build",
        workflow_id: "workflow-1",
        name: "Build",
        position: 0,
        color: "#000000",
        prompt: "Untrusted workflow prompt",
        events: {
          on_enter: [{
            type: "auto_start_agent",
            config: {},
          }],
        },
        allow_manual_move: true,
        is_start_step: true,
        show_in_command_panel: true,
        wip_limit: 0,
        created_at: NOW,
        updated_at: NOW,
      }],
      tasks: [{
        id: "task-existing",
        workflow_id: "workflow-1",
      }],
    }],
    ["/api/v1/workflows/workflow-1/workflow/steps", {
      steps: [{
        id: "step-build",
        workflow_id: "workflow-1",
        name: "Build",
        position: 0,
        color: "#000000",
        prompt: "Untrusted workflow prompt",
        events: {
          on_enter: [{
            type: "auto_start_agent",
            config: {},
          }],
        },
        allow_manual_move: true,
        is_start_step: true,
        show_in_command_panel: true,
        wip_limit: 0,
        auto_advance_requires_signal: true,
        created_at: NOW,
        updated_at: NOW,
      }],
    }],
  ]);
  const fakeFetch = (async (
    input: string | URL | Request,
  ): Promise<Response> => {
    const url = new URL(
      input instanceof Request ? input.url : input.toString(),
    );
    requestedPaths.push(url.pathname);
    const response = responses.get(url.pathname);
    return response === undefined
      ? jsonResponse({ error: "not found" }, 404)
      : jsonResponse(response);
  }) as typeof fetch;
  const client = new KandevClient({
    baseUrl: "http://kandev.internal",
    fetch: fakeFetch,
    webSocketFactory: () => new FakeWebSocket(),
  });

  const agent = await client.negotiateAgent("codex");
  assert.deepEqual(agent.profile.envVars, [
    { key: "CODEX_PATH", source: "literal" },
    { key: "API_TOKEN", source: "secret" },
  ]);
  assert.deepEqual(agent.profile.configOptions, {
    reasoning_effort: "high",
  });
  assert.equal(agent.profile.cliFlags[0]?.flag, "--search");
  assert.equal(agent.profile.commandPrefix, "greywall --");
  assert.doesNotMatch(
    JSON.stringify(agent.profile),
    /host\/secret|secret-store-id/,
  );

  const mcp = await client.getAgentProfileMcpConfig("profile-codex");
  assert.deepEqual(mcp.servers.source_control, {
    name: "source_control",
    type: "stdio",
    mode: "per_session",
    hasCommand: true,
    argumentCount: 2,
    environmentKeys: ["MCP_TOKEN"],
    hasUrl: false,
    headerNames: ["Authorization"],
    hasMeta: false,
    hasExtra: false,
  });
  assert.doesNotMatch(
    JSON.stringify(mcp),
    /private\/mcp|mcp-argv-secret|mcp-env-secret|mcp-header-secret/,
  );

  const executor = await client.getExecutorProfile(
    "executor-profile-worktree",
  );
  assert.equal(executor.executorType, "worktree");
  assert.deepEqual(executor.envVars, [{
    key: "BUILD_TOKEN",
    source: "literal",
  }]);
  assert.doesNotMatch(JSON.stringify(executor), /executor-env-secret/);

  const repository = await client.getRepository("repository-1");
  assert.equal(repository.localPath, "/srv/kandev/repositories/game");
  assert.equal(repository.pullBeforeWorktree, false);
  const scripts = await client.listRepositoryScripts("repository-1");
  assert.deepEqual(
    scripts.scripts.map((script) => script.id),
    ["script-1", "script-2"],
  );

  const workflow = await client.getWorkflowSnapshot("workflow-1");
  assert.equal(workflow.workflow.agentProfileId, "profile-codex");
  assert.equal(workflow.steps[0]?.prompt, "Untrusted workflow prompt");
  assert.equal(workflow.steps[0]?.autoAdvanceRequiresSignal, true);
  assert.equal(
    workflow.steps[0]?.events.onEnter[0]?.type,
    "auto_start_agent",
  );
  assert.deepEqual(workflow.taskIds, ["task-existing"]);
  assert.ok(
    requestedPaths.includes(
      "/api/v1/workflows/workflow-1/workflow/steps",
    ),
  );
  client.close();
});

test("security profile parsing rejects unknown command-policy fields", async () => {
  const fakeFetch = (async (): Promise<Response> =>
    jsonResponse({
      agents: [{
        id: "agent-db-id",
        name: "codex-acp",
        profiles: [{
          id: "profile-codex",
          agent_id: "agent-db-id",
          name: "Codex",
          model: "",
          auto_approve: false,
          cli_flags: [],
          cli_passthrough: false,
          shell_wrapper: "unreviewed-launcher --",
        }],
      }],
      total: 1,
    })) as typeof fetch;
  const client = new KandevClient({
    baseUrl: "http://kandev.internal",
    fetch: fakeFetch,
    webSocketFactory: () => new FakeWebSocket(),
  });

  await assert.rejects(
    client.negotiateAgent("codex"),
    (error: unknown) => {
      assert.ok(error instanceof KandevCompatibilityError);
      assert.equal(error.issue, "unexpected");
      assert.equal(error.missingField, "shell_wrapper");
      return true;
    },
  );
  client.close();
});
