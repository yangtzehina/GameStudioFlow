import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import {
  ContextKernel,
  type RunExecution,
} from "@gamestudioflow/context-kernel";
import {
  canonicalJson,
  sha256Digest,
  type ContextManifest,
  type JsonValue,
  type RunEnvelope,
} from "@gamestudioflow/protocol";
import type {
  CreateTaskInput,
  KandevDiffFile,
  KandevMessage,
  KandevMcpServerSafety,
  KandevNotificationListener,
  KandevSessionSnapshot,
  KandevTask,
  KandevTaskSessionStatus,
  KandevTurn,
  LaunchSessionInput,
  LaunchSessionResult,
  NegotiatedAgent,
  NormalizedKandevEvent,
  StopSessionOptions,
} from "@gamestudioflow/kandev-adapter";

import { ContentAddressedArtifactStore } from "../src/application/agent-runs/artifact-store.ts";
import {
  HostGitWorktreeInspector,
  type AgentWorktreeInspector as M1WorktreeInspector,
} from "../src/application/agent-runs/git-worktree.ts";
import {
  HostAgentWorkspaceBoundary,
  type AgentWorkspaceBoundary as M1WorkspaceBoundary,
} from "../src/application/agent-runs/workspace-boundary.ts";
import {
  AUDITED_NEUTRAL_KANDEV_CONTEXT_DIGEST,
  KandevRunDeadlineExceededError,
  KandevRunCoordinator as M1RunCoordinator,
  type KandevCoordinatorClient,
} from "../src/integrations/kandev/run-coordinator.ts";

const WORKTREE_EXECUTION = {
  executorId: "exec-worktree",
  executorProfileId: "worktree-profile",
} as const;
const BASE_COMMIT = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HEAD_COMMIT = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SOURCE_REPOSITORY_PATH = realpathSync.native(process.cwd());
const CANONICAL_TEMP_DIRECTORY = realpathSync.native(tmpdir());
const TEST_NEUTRAL_KANDEV_CONTEXT = [
  "KANDEV MCP TOOLS",
  "Kandev Task ID: {task_id}",
  "Kandev Session ID: {session_id}",
  "test-only neutral context",
  "",
].join("\n");
const TEST_NEUTRAL_KANDEV_CONTEXT_DIGEST = sha256Digest(
  TEST_NEUTRAL_KANDEV_CONTEXT,
);

function createBridgeControlRoot(): string {
  return mkdtempSync(
    path.join(path.dirname(process.cwd()), ".gameflow-m1-control-"),
  );
}

test("pins the TrimSpace-normalized hidden prompt at the audited Kandev commit", () => {
  assert.equal(
    AUDITED_NEUTRAL_KANDEV_CONTEXT_DIGEST,
    "sha256:c7ccf2e3f56ff169842a06f2f65701ac28a7811242fb72d0601252af1df40485",
  );
});

test("Agent workspace boundary rejects escapes and verifies a clean prepared worktree", () => {
  const directory = mkdtempSync(
    path.join(CANONICAL_TEMP_DIRECTORY, "gameflow-m1-boundary-"),
  );
  const controlRoot = createBridgeControlRoot();
  const root = path.join(directory, "agent");
  const source = path.join(root, "source");
  const sibling = path.join(directory, "agent-evil", "source");
  const worktree = path.join(root, "worktree");
  try {
    mkdirSync(source, { recursive: true });
    mkdirSync(sibling, { recursive: true });
    for (const repository of [source, sibling]) {
      execFileSync("git", ["init", "--quiet", repository]);
      execFileSync("git", [
        "-C",
        repository,
        "config",
        "user.name",
        "M1 Test",
      ]);
      execFileSync("git", [
        "-C",
        repository,
        "config",
        "user.email",
        "m1@example.invalid",
      ]);
      writeFileSync(path.join(repository, "tracked.txt"), "base\n");
      execFileSync("git", ["-C", repository, "add", "tracked.txt"]);
      execFileSync("git", [
        "-C",
        repository,
        "commit",
        "--quiet",
        "-m",
        "base",
      ]);
    }
    execFileSync("git", [
      "-C",
      source,
      "worktree",
      "add",
      "--quiet",
      "--detach",
      worktree,
      "HEAD",
    ]);
    const baseCommit = execFileSync(
      "git",
      ["-C", source, "rev-parse", "HEAD"],
      { encoding: "utf8" },
    ).trim();
    const boundary = new HostAgentWorkspaceBoundary(root, controlRoot);

    assert.equal(boundary.source(source), realpathSync.native(source));
    assert.equal(
      boundary.preparedWorktree(worktree, baseCommit),
      realpathSync.native(worktree),
    );
    assert.throws(
      () => boundary.source(root),
      /strict descendant/,
    );
    assert.throws(
      () => boundary.source(sibling),
      /strict descendant/,
    );
    mkdirSync(path.join(source, "nested"));
    assert.throws(
      () => boundary.source(path.join(source, "nested")),
      /exact Git worktree top level/,
    );
    symlinkSync(source, path.join(root, "source-link"), "dir");
    assert.throws(
      () => boundary.source(path.join(root, "source-link")),
      /symlink alias/,
    );
    assert.throws(
      () =>
        boundary.preparedWorktree(
          worktree,
          "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        ),
      /HEAD does not match/,
    );
    writeFileSync(path.join(worktree, "untracked.txt"), "dirty\n");
    assert.throws(
      () => boundary.preparedWorktree(worktree, baseCommit),
      /must be clean/,
    );
    rmSync(path.join(worktree, "untracked.txt"));
    writeFileSync(path.join(source, "tracked.txt"), "staged-only\n");
    execFileSync("git", ["-C", source, "add", "tracked.txt"]);
    writeFileSync(path.join(source, "tracked.txt"), "base\n");
    assert.throws(
      () => boundary.source(source),
      /must be clean/,
    );
    execFileSync("git", ["-C", source, "reset", "--hard", "HEAD"]);
    execFileSync("git", [
      "-C",
      source,
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${baseCommit},vendor/child`,
    ]);
    execFileSync("git", [
      "-C",
      source,
      "commit",
      "--quiet",
      "-m",
      "add unsupported gitlink",
    ]);
    assert.throws(
      () => boundary.source(source),
      /Git submodules are not supported/,
    );
  } finally {
    rmSync(directory, { force: true, recursive: true });
    rmSync(controlRoot, { force: true, recursive: true });
  }
});

test("Agent workspace boundary rejects an otherwise-clean staged-only index", () => {
  const root = mkdtempSync(
    path.join(CANONICAL_TEMP_DIRECTORY, "gameflow-m1-staged-index-"),
  );
  const controlRoot = createBridgeControlRoot();
  const repository = path.join(root, "repository");
  try {
    mkdirSync(repository);
    execFileSync("git", ["init", "--quiet", repository]);
    execFileSync("git", [
      "-C",
      repository,
      "config",
      "user.name",
      "M1 Test",
    ]);
    execFileSync("git", [
      "-C",
      repository,
      "config",
      "user.email",
      "m1@example.invalid",
    ]);
    writeFileSync(path.join(repository, "tracked.txt"), "base\n");
    execFileSync("git", ["-C", repository, "add", "tracked.txt"]);
    execFileSync("git", [
      "-C",
      repository,
      "commit",
      "--quiet",
      "-m",
      "base",
    ]);
    writeFileSync(path.join(repository, "tracked.txt"), "staged\n");
    execFileSync("git", ["-C", repository, "add", "tracked.txt"]);
    writeFileSync(path.join(repository, "tracked.txt"), "base\n");

    execFileSync("git", [
      "-C",
      repository,
      "diff",
      "--quiet",
      "HEAD",
      "--",
      "tracked.txt",
    ]);
    assert.notEqual(
      execFileSync(
        "git",
        ["-C", repository, "diff", "--cached", "--name-only"],
        { encoding: "utf8" },
      ).trim(),
      "",
    );
    assert.throws(
      () =>
        new HostAgentWorkspaceBoundary(
          root,
          controlRoot,
        ).source(repository),
      /source repository must be clean/,
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
    rmSync(controlRoot, { force: true, recursive: true });
  }
});

test("host Git inspector isolates repository helpers and rejects untracked files", () => {
  const root = mkdtempSync(
    path.join(CANONICAL_TEMP_DIRECTORY, "gameflow-m1-git-"),
  );
  const controlRoot = createBridgeControlRoot();
  const directory = path.join(root, "repository");
  try {
    mkdirSync(directory);
    const helperMarker = path.join(root, "helper-ran");
    execFileSync("git", ["init", "--quiet", directory]);
    execFileSync("git", ["-C", directory, "config", "user.name", "M1 Test"]);
    execFileSync("git", [
      "-C",
      directory,
      "config",
      "user.email",
      "m1@example.invalid",
    ]);
    writeFileSync(path.join(directory, "combat.js"), "export const parry = 1;\n");
    writeFileSync(path.join(directory, "process.dat"), "before\n");
    writeFileSync(
      path.join(directory, "repo-helper.sh"),
      [
        "#!/bin/sh",
        `printf 'ran\\n' >> '${helperMarker}'`,
        "cat",
        "",
      ].join("\n"),
    );
    writeFileSync(
      path.join(directory, ".gitattributes"),
      [
        "combat.js filter=hostile diff=hostile",
        "process.dat filter=process-hostile",
        "",
      ].join("\n"),
    );
    execFileSync("git", ["-C", directory, "add", "."]);
    execFileSync("git", ["-C", directory, "commit", "--quiet", "-m", "base"]);
    execFileSync("git", [
      "-C",
      directory,
      "config",
      "core.fsmonitor",
      "sh repo-helper.sh",
    ]);
    execFileSync("git", [
      "-C",
      directory,
      "config",
      "filter.process-hostile.process",
      "sh repo-helper.sh",
    ]);
    execFileSync("git", [
      "-C",
      directory,
      "config",
      "filter.hostile.clean",
      "sh repo-helper.sh",
    ]);
    execFileSync("git", [
      "-C",
      directory,
      "config",
      "diff.hostile.textconv",
      "sh repo-helper.sh",
    ]);
    execFileSync("git", [
      "-C",
      directory,
      "config",
      "diff.external",
      "sh repo-helper.sh",
    ]);
    execFileSync("git", [
      "-C",
      directory,
      "config",
      "diff.hostile.command",
      "sh repo-helper.sh",
    ]);
    new HostAgentWorkspaceBoundary(root, controlRoot).source(
      directory,
    );
    assert.equal(existsSync(helperMarker), false);
    const baseCommit = execFileSync(
      "git",
      ["-C", directory, "rev-parse", "HEAD"],
      { encoding: "utf8" },
    ).trim();
    writeFileSync(path.join(directory, "combat.js"), "export const parry = 2;\n");
    writeFileSync(path.join(directory, "process.dat"), "after\n");
    const execution = {
      runId: "run-git-inspector",
      adapterId: "kandev",
      externalTaskId: "task-git-inspector",
      externalSessionId: "session-git-inspector",
      state: "CANDIDATE_READY",
      context: { revision: 1, digest: sha256Digest("context") },
      worktrees: [{ path: directory }],
      metadata: { expected_base_commit: baseCommit },
      createdAt: "2026-07-28T12:00:00.000Z",
      updatedAt: "2026-07-28T12:00:00.000Z",
    } satisfies RunExecution;
    const inspector = new HostGitWorktreeInspector(
      root,
      controlRoot,
    );
    const snapshot = inspector.snapshot(execution);
    assert.equal(snapshot.headCommit, baseCommit);
    assert.match(Buffer.from(snapshot.patchBytes).toString("utf8"), /parry = 2/);
    assert.equal(existsSync(helperMarker), false);

    writeFileSync(path.join(directory, "untracked.txt"), "not in diff\n");
    assert.throws(
      () => inspector.snapshot(execution),
      /untracked file omitted by the raw-byte host patch/,
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
    rmSync(controlRoot, { force: true, recursive: true });
  }
});

test("host Git inspector rejects the linked worktree's real unmerged index", () => {
  const root = mkdtempSync(
    path.join(CANONICAL_TEMP_DIRECTORY, "gameflow-m1-conflict-"),
  );
  const controlRoot = createBridgeControlRoot();
  const source = path.join(root, "source");
  const worktree = path.join(root, "worktree");
  try {
    mkdirSync(source);
    execFileSync("git", ["init", "--quiet", source]);
    execFileSync("git", [
      "-C",
      source,
      "config",
      "user.name",
      "M1 Test",
    ]);
    execFileSync("git", [
      "-C",
      source,
      "config",
      "user.email",
      "m1@example.invalid",
    ]);
    writeFileSync(path.join(source, "combat.js"), "base\n");
    execFileSync("git", ["-C", source, "add", "combat.js"]);
    execFileSync("git", [
      "-C",
      source,
      "commit",
      "--quiet",
      "-m",
      "base",
    ]);
    execFileSync("git", [
      "-C",
      source,
      "branch",
      "conflict-side",
    ]);
    execFileSync("git", [
      "-C",
      source,
      "worktree",
      "add",
      "--quiet",
      "-b",
      "candidate-main",
      worktree,
      "HEAD",
    ]);
    execFileSync("git", [
      "-C",
      source,
      "switch",
      "--quiet",
      "conflict-side",
    ]);
    writeFileSync(path.join(source, "combat.js"), "side\n");
    execFileSync("git", ["-C", source, "commit", "-qam", "side"]);
    writeFileSync(path.join(worktree, "combat.js"), "main\n");
    execFileSync("git", ["-C", worktree, "commit", "-qam", "main"]);
    assert.throws(() => {
      execFileSync("git", [
        "-C",
        worktree,
        "merge",
        "--no-edit",
        "conflict-side",
      ]);
    });

    const headCommit = execFileSync(
      "git",
      ["-C", worktree, "rev-parse", "HEAD"],
      { encoding: "utf8" },
    ).trim();
    const execution = {
      runId: "run-git-conflict",
      adapterId: "kandev",
      externalTaskId: "task-git-conflict",
      externalSessionId: "session-git-conflict",
      state: "CANDIDATE_READY",
      context: { revision: 1, digest: sha256Digest("context") },
      worktrees: [{ path: worktree }],
      metadata: { expected_base_commit: headCommit },
      createdAt: "2026-07-28T12:00:00.000Z",
      updatedAt: "2026-07-28T12:00:00.000Z",
    } satisfies RunExecution;

    assert.throws(
      () =>
        new HostGitWorktreeInspector(
          root,
          controlRoot,
        ).snapshot(execution),
      /unresolved Git index conflict/,
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
    rmSync(controlRoot, { force: true, recursive: true });
  }
});

function manifest(proposalId: string): ContextManifest {
  return {
    proposalId,
    title: "Perfect Parry",
    inputs: {
      planning: [{
        kind: "planning",
        uri: "git://fixture/README.md",
        digest: sha256Digest("perfect parry requirements"),
      }],
      source: [{
        kind: "source/git-tree",
        logicalId: "game-repository",
        revision: BASE_COMMIT,
        uri: `git://game-repository@${BASE_COMMIT}`,
        digest: sha256Digest("game source tree"),
      }],
    },
    promotionPolicy: {
      requiredEvidenceKinds: ["tests"],
      requireApproval: true,
    },
  };
}

function negotiatedRuntimeMetadata(
  model = "gpt-5",
  baselineModel = "provider-default-model",
  additionallyAdvertisedModels: readonly string[] = [],
): NonNullable<KandevSessionSnapshot["metadata"]> {
  const selections = {
    mode: "agent",
    collaboration_mode: "default",
    model,
    reasoning_effort: "medium",
    "fast-mode": "off",
  };
  const option = (
    id: string,
    category: string,
    currentValue: string,
    values: readonly string[],
  ) => ({
    type: "select",
    id,
    name: id,
    description: `${id} test selector`,
    current_value: currentValue,
    category,
    options: [...new Set(values)].map((value) => ({
      value,
      name: value,
      description: `${value} test value`,
    })),
  });
  return {
    acp_config_baseline: {
      ...selections,
      model: baselineModel,
    },
    runtime_config: {
      model,
      mode: "agent",
      config_options: selections,
    },
    acp_model_state: {
      current_model_id: model,
      models: [
        ...new Set([baselineModel, model, ...additionallyAdvertisedModels]),
      ].map((modelId) => ({
        model_id: modelId,
        name: modelId,
        description: `${modelId} test model`,
      })),
      config_options: [
        option("mode", "mode", "agent", ["read-only", "agent"]),
        option(
          "collaboration_mode",
          "collaboration_mode",
          "default",
          ["default", "plan"],
        ),
        option("model", "model", model, [baselineModel, model]),
        option(
          "reasoning_effort",
          "thought_level",
          "medium",
          ["low", "medium", "high"],
        ),
        option("fast-mode", "model_config", "off", ["off", "on"]),
      ],
    },
    session_mode: "agent",
  };
}

function runningSession(
  state: KandevSessionSnapshot["state"] = "RUNNING",
  updatedAt = "2026-07-28T12:00:01.000Z",
): KandevSessionSnapshot {
  return {
    id: "session-1",
    taskId: "task-1",
    name: "",
    state,
    normalizedState: state.toLowerCase() as
      KandevSessionSnapshot["normalizedState"],
    agentExecutionId: "execution-1",
    agentProfileId: "profile-codex",
    executorId: WORKTREE_EXECUTION.executorId,
    executorProfileId: WORKTREE_EXECUTION.executorProfileId,
    baseCommitSha: BASE_COMMIT,
    agentProfileSnapshot: {
      id: "profile-codex",
      name: "Codex",
      agent_id: "agent-codex",
      agent_name: "codex-acp",
      model: "gpt-5",
      mode: "agent",
      config_options: null,
      auto_approve: false,
      dangerously_skip_permissions: false,
      cli_passthrough: false,
    },
    worktreeId: "worktree-1",
    worktreePath: "/host/private/worktree",
    worktreeBranch: "kandev/task-1",
    worktrees: [{
      id: "session-worktree-1",
      sessionId: "session-1",
      worktreeId: "worktree-1",
      repositoryId: "repository-1",
      position: 0,
      worktreePath: "/host/private/worktree",
      worktreeBranch: "kandev/task-1",
      createdAt: "2026-07-28T12:00:00.000Z",
    }],
    isPrimary: true,
    isPassthrough: false,
    ...(state === "RUNNING"
      ? { foregroundActivity: "generating" as const }
      : {}),
    activeSubagentCount: 0,
    metadata: negotiatedRuntimeMetadata(),
    startedAt: "2026-07-28T12:00:00.000Z",
    updatedAt,
  };
}

function safeAgentControlPlaneDigest(): string {
  return sha256Digest({
    agent_id: "agent-codex",
    agent_name: "codex-acp",
    profile: {
      id: "profile-codex",
      name: "Codex",
      model: "gpt-5",
      mode: "agent",
      config_options: {},
      auto_approve: false,
      cli_flags: [],
      env_vars: [],
      cli_passthrough: false,
      command_prefix: "",
    },
    mcp_servers: {},
    mcp_meta: {},
  });
}

function runningTurn(completedAt?: string): KandevTurn {
  return {
    id: "turn-1",
    sessionId: "session-1",
    taskId: "task-1",
    startedAt: "2026-07-28T12:00:00.000Z",
    createdAt: "2026-07-28T12:00:00.000Z",
    updatedAt: completedAt ?? "2026-07-28T12:00:01.000Z",
    ...(completedAt === undefined ? {} : { completedAt }),
    metadata: {
      runtime_config_snapshot: {
        model: "gpt-5",
        mode: "agent",
      },
    },
  };
}

function pendingMessage(type: "permission_request" | "clarification_request"):
  KandevMessage {
  return {
    id: `${type}-1`,
    sessionId: "session-1",
    taskId: "task-1",
    turnId: "turn-1",
    authorType: "agent",
    type,
    content: type,
    requestsInput: false,
    createdAt: "2026-07-28T12:00:02.000Z",
    updatedAt: "2026-07-28T12:00:02.000Z",
    metadata: { status: "pending" },
  };
}

function initialUserMessage(content: string): KandevMessage {
  const hidden = TEST_NEUTRAL_KANDEV_CONTEXT
    .replace("{task_id}", "task-1")
    .replace("{session_id}", "session-1");
  return {
    id: "initial-user-message-1",
    sessionId: "session-1",
    taskId: "task-1",
    turnId: "turn-1",
    authorType: "user",
    type: "message",
    content,
    rawContent: `<kandev-system>${hidden}</kandev-system>\n\n${content}`,
    requestsInput: false,
    createdAt: "2026-07-28T12:00:00.000Z",
    updatedAt: "2026-07-28T12:00:00.000Z",
    metadata: { has_hidden_prompts: true },
  };
}

function finalAgentMessage(
  content: string,
  overrides: Partial<KandevMessage> = {},
): KandevMessage {
  return {
    id: "agent-final-message-1",
    sessionId: "session-1",
    taskId: "task-1",
    turnId: "turn-1",
    authorType: "agent",
    type: "message",
    content,
    requestsInput: false,
    createdAt: "2026-07-28T12:00:02.000Z",
    updatedAt: "2026-07-28T12:00:02.000Z",
    ...overrides,
  };
}

function preparedSession(
  source: KandevSessionSnapshot = runningSession(),
): KandevSessionSnapshot {
  const {
    foregroundActivity: _foregroundActivity,
    completedAt: _completedAt,
    errorMessage: _errorMessage,
    ...prepared
  } = source;
  return {
    ...prepared,
    state: "CREATED",
    normalizedState: "created",
    activeSubagentCount: 0,
  };
}

class FakeKandevClient implements KandevCoordinatorClient {
  session = runningSession();
  sessionSnapshots: KandevSessionSnapshot[] = [];
  taskSessionStatusSnapshots: KandevTaskSessionStatus[] = [];
  taskSessionSnapshots: Array<readonly KandevSessionSnapshot[]> = [];
  turnSnapshots: Array<readonly KandevTurn[]> = [];
  getSessionCalls = 0;
  getTaskSessionStatusCalls = 0;
  listTaskSessionsCalls = 0;
  turn = runningTurn();
  extraTurns: readonly KandevTurn[] = [];
  messages: readonly KandevMessage[] = [];
  turnTotal?: number;
  messageTotal?: number;
  messageHasMore = false;
  profileModel = "gpt-5";
  profileMode: string | undefined = "agent";
  profileAutoApprove = false;
  profileConfigOptions: Readonly<Record<string, string>> = {};
  profileCliFlags: readonly {
    readonly description: string;
    readonly flag: string;
    readonly enabled: boolean;
  }[] = [];
  profileEnvVars: readonly {
    readonly key: string;
    readonly source: "literal" | "secret";
  }[] = [];
  profileCommandPrefix = "";
  negotiateCalls = 0;
  onNegotiate?: (call: number, client: FakeKandevClient) => void;
  agentMcpServers: Readonly<Record<string, KandevMcpServerSafety>> = {};
  agentMcpMeta?: Readonly<Record<string, JsonValue>>;
  executorProfileMcpPolicy = "";
  executorProfileConfig: Readonly<Record<string, string>> = {};
  executorProfilePrepareScript = "";
  executorProfileCleanupScript = "";
  executorProfileEnvVars: readonly {
    readonly key: string;
    readonly source: "literal" | "secret";
  }[] = [];
  workflowPrompt = "";
  workflowAgentProfileId?: string;
  workflowStepAgentProfileId?: string;
  workflowAutoAdvanceRequiresSignal = false;
  workflowOnEnterActions: readonly {
    readonly type: string;
    readonly config: Readonly<Record<string, JsonValue>>;
  }[] = [];
  repositoryPullBeforeWorktree = false;
  repositorySetupScript = "";
  repositoryScripts: readonly {
    readonly id: string;
    readonly repositoryId: string;
    readonly name: string;
    readonly command: string;
    readonly position: number;
    readonly createdAt: string;
    readonly updatedAt: string;
  }[] = [];
  diffBaseCommit = BASE_COMMIT;
  diffHeadCommit = HEAD_COMMIT;
  diffTotalCommits = 0;
  diffFiles: Readonly<Record<string, KandevDiffFile>> = {
    "src/combat.js": {
      status: "modified",
      staged: false,
      additions: 8,
      deletions: 0,
      diff: "@@ -1 +1 @@\n-old\n+new",
    },
  };
  diffSessionId?: string;
  onCumulativeDiff?: () => void;
  subscribeSessionError?: Error;
  launchSessionError?: Error;
  startCreatedSessionError?: Error;
  omitLaunchSessionId = false;
  omitStartCreatedSessionId = false;
  authoritativeRepositoryId?: string;
  taskSessionIdOnCreate?: string;
  taskAgentExecutionIdOnCreate?: string;
  getTaskMutator?: (task: KandevTask) => KandevTask;
  readonly listeners = new Set<KandevNotificationListener>();
  createdTask?: CreateTaskInput;
  task?: KandevTask;
  createTaskCalls = 0;
  launchInput?: LaunchSessionInput;
  readonly launchInputs: LaunchSessionInput[] = [];
  startedPrompt?: string;
  sessionPrepared = false;
  sessionStarted = false;
  cancelCalls = 0;
  stopCalls = 0;
  isAgentRunning = true;
  stopSessionConverges = true;
  stopSessionError?: Error;
  onCancelTurn?: (client: FakeKandevClient) => void;
  onStopSession?: (call: number, client: FakeKandevClient) => void;
  readonly stopRequests: Array<{
    readonly sessionId: string;
    readonly options: StopSessionOptions;
  }> = [];

  async connect(): Promise<void> {}

  async negotiateAgent(): Promise<NegotiatedAgent> {
    this.negotiateCalls += 1;
    this.onNegotiate?.(this.negotiateCalls, this);
    return {
      requestedAlias: "codex",
      agentName: "codex-acp",
      agentId: "agent-codex",
      profile: {
        id: "profile-codex",
        agentId: "agent-codex",
        name: "Codex",
        model: this.profileModel,
        ...(this.profileMode === undefined ? {} : { mode: this.profileMode }),
        configOptions: this.profileConfigOptions,
        autoApprove: this.profileAutoApprove,
        cliFlags: this.profileCliFlags,
        envVars: this.profileEnvVars,
        cliPassthrough: false,
        commandPrefix: this.profileCommandPrefix,
      },
      status: "ok",
      ready: true,
      models: [],
      modes: [],
      ...(this.profileMode === undefined
        ? {}
        : { selectedMode: this.profileMode }),
    };
  }

  async getAgentProfileMcpConfig() {
    return {
      profileId: "profile-codex",
      enabled: true,
      servers: this.agentMcpServers,
      ...(this.agentMcpMeta === undefined
        ? {}
        : { meta: this.agentMcpMeta }),
    };
  }

  async getExecutorProfile() {
    return {
      id: WORKTREE_EXECUTION.executorProfileId,
      executorId: WORKTREE_EXECUTION.executorId,
      executorType: "worktree" as const,
      executorName: "System Worktree",
      name: "M1 Worktree",
      mcpPolicy: this.executorProfileMcpPolicy,
      config: this.executorProfileConfig,
      prepareScript: this.executorProfilePrepareScript,
      cleanupScript: this.executorProfileCleanupScript,
      envVars: this.executorProfileEnvVars,
      createdAt: "2026-07-28T12:00:00.000Z",
      updatedAt: "2026-07-28T12:00:00.000Z",
    };
  }

  async getWorkflowSnapshot() {
    return {
      workflow: {
        id: "workflow-1",
        workspaceId: "workspace-1",
        name: "M1 Neutral",
        ...(this.workflowAgentProfileId === undefined
          ? {}
          : { agentProfileId: this.workflowAgentProfileId }),
        createdAt: "2026-07-28T12:00:00.000Z",
        updatedAt: "2026-07-28T12:00:00.000Z",
      },
      steps: [{
        id: "step-1",
        workflowId: "workflow-1",
        name: "Neutral",
        position: 0,
        prompt: this.workflowPrompt,
        ...(this.workflowStepAgentProfileId === undefined
          ? {}
          : { agentProfileId: this.workflowStepAgentProfileId }),
        autoAdvanceRequiresSignal: this.workflowAutoAdvanceRequiresSignal,
        events: {
          onEnter: this.workflowOnEnterActions,
          onTurnStart: [],
          onTurnComplete: [],
          onExit: [],
          onComment: [],
          onBlockerResolved: [],
          onChildrenCompleted: [],
          onApprovalResolved: [],
          onHeartbeat: [],
          onBudgetAlert: [],
          onAgentError: [],
        },
        createdAt: "2026-07-28T12:00:00.000Z",
        updatedAt: "2026-07-28T12:00:00.000Z",
      }],
      taskIds: [],
    };
  }

  async createTask(input: CreateTaskInput): Promise<KandevTask> {
    this.createTaskCalls += 1;
    this.createdTask = input;
    this.task = {
      id: "task-1",
      workspaceId: input.workspaceId,
      workflowId: input.workflowId,
      workflowStepId: input.workflowStepId,
      title: input.title,
      description: input.description ?? "",
      state: "TODO",
      normalizedState: "todo",
      priority: input.priority ?? "",
      createdAt: "2026-07-28T12:00:00.000Z",
      updatedAt: "2026-07-28T12:00:00.000Z",
      repositories: (input.repositories ?? []).map((repository, index) => ({
        id: `task-repository-${index + 1}`,
        taskId: "task-1",
        repositoryId:
          this.authoritativeRepositoryId ??
          repository.repositoryId ??
          `repository-${index + 1}`,
        baseBranch: repository.baseBranch ?? "",
        ...(repository.checkoutBranch === undefined
          ? {}
          : { checkoutBranch: repository.checkoutBranch }),
        position: index,
        createdAt: "2026-07-28T12:00:00.000Z",
        updatedAt: "2026-07-28T12:00:00.000Z",
      })),
      ...(this.taskSessionIdOnCreate === undefined
        ? {}
        : { sessionId: this.taskSessionIdOnCreate }),
      ...(this.taskAgentExecutionIdOnCreate === undefined
        ? {}
        : { agentExecutionId: this.taskAgentExecutionIdOnCreate }),
      ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
    };
    return this.task;
  }

  async getTask(): Promise<KandevTask> {
    if (this.task === undefined) {
      throw new Error("task not created");
    }
    return this.getTaskMutator?.(this.task) ?? this.task;
  }

  async getRepository(repositoryId: string) {
    return {
      id: repositoryId,
      workspaceId: "workspace-1",
      name: "fixture-game",
      sourceType: "local" as const,
      localPath: SOURCE_REPOSITORY_PATH,
      provider: "",
      providerRepoId: "",
      providerHost: "",
      providerOwner: "",
      providerName: "",
      remoteUrl: "",
      defaultBranch: "main",
      worktreeBranchPrefix: "kandev/",
      worktreeBranchTemplate: "{{task_id}}",
      pullBeforeWorktree: this.repositoryPullBeforeWorktree,
      setupScript: this.repositorySetupScript,
      cleanupScript: "",
      devScript: "",
      copyFiles: "",
      createdAt: "2026-07-28T12:00:00.000Z",
      updatedAt: "2026-07-28T12:00:00.000Z",
    };
  }

  async listRepositoryScripts() {
    return {
      scripts: this.repositoryScripts,
      total: this.repositoryScripts.length,
    };
  }

  async subscribeTask(taskId: string): Promise<{
    readonly success: true;
    readonly taskId: string;
  }> {
    return { success: true, taskId };
  }

  async subscribeSession(sessionId: string): Promise<{
    readonly success: true;
    readonly sessionId: string;
  }> {
    if (this.subscribeSessionError !== undefined) {
      throw this.subscribeSessionError;
    }
    return { success: true, sessionId };
  }

  async launchSession(input: LaunchSessionInput): Promise<LaunchSessionResult> {
    this.launchInput = input;
    this.launchInputs.push(input);
    if (input.intent === "prepare") {
      this.sessionPrepared = true;
    } else if (input.intent === "start_created") {
      this.sessionStarted = true;
      if (input.prompt !== undefined) {
        this.startedPrompt = input.prompt;
      }
    }
    if (
      input.intent === "start_created" &&
      this.startCreatedSessionError !== undefined
    ) {
      throw this.startCreatedSessionError;
    }
    if (this.launchSessionError !== undefined) {
      throw this.launchSessionError;
    }
    const prepared = input.intent === "prepare";
    return {
      success: true,
      taskId: input.taskId,
      ...(
        this.omitLaunchSessionId ||
          (
            input.intent === "start_created" &&
            this.omitStartCreatedSessionId
          )
          ? {}
          : { sessionId: this.session.id }
      ),
      agentExecutionId: "execution-1",
      state: prepared ? "CREATED" : "RUNNING",
      normalizedState: prepared ? "created" : "running",
    };
  }

  async listTaskSessions(): Promise<{
    readonly sessions: readonly KandevSessionSnapshot[];
    readonly total: number;
  }> {
    this.listTaskSessionsCalls += 1;
    const queued = this.taskSessionSnapshots.shift();
    const sessions =
      queued ??
      (
        !this.sessionPrepared
          ? []
          : [this.sessionStarted ? this.session : preparedSession(this.session)]
      );
    return { sessions, total: sessions.length };
  }

  async getSession(): Promise<KandevSessionSnapshot> {
    this.getSessionCalls += 1;
    const snapshot = this.sessionSnapshots.shift();
    if (snapshot !== undefined) {
      return snapshot;
    }
    return this.sessionStarted ? this.session : preparedSession(this.session);
  }

  async getTaskSessionStatus(
    taskId: string,
    sessionId: string,
  ): Promise<KandevTaskSessionStatus> {
    this.getTaskSessionStatusCalls += 1;
    const snapshot = this.taskSessionStatusSnapshots.shift();
    if (snapshot !== undefined) return snapshot;
    return {
      taskId,
      sessionId,
      state: this.session.state,
      normalizedState: this.session.normalizedState,
      isAgentRunning: this.isAgentRunning,
      updatedAt: this.session.updatedAt,
    };
  }

  async getSessionTurns(): Promise<{
    readonly turns: readonly KandevTurn[];
    readonly total: number;
  }> {
    const turns =
      this.turnSnapshots.shift() ??
      (this.sessionStarted ? [this.turn, ...this.extraTurns] : []);
    return { turns, total: this.turnTotal ?? turns.length };
  }

  async getSessionMessages(): Promise<{
    readonly messages: readonly KandevMessage[];
    readonly total: number;
    readonly hasMore: boolean;
    readonly cursor: string;
  }> {
    const messages = [
      ...(
        this.sessionStarted && this.startedPrompt !== undefined
          ? [initialUserMessage(this.startedPrompt)]
          : []
      ),
      ...this.messages,
    ];
    return {
      messages,
      total: this.messageTotal ?? messages.length,
      hasMore: this.messageHasMore,
      cursor: "",
    };
  }

  async cumulativeDiff(): ReturnType<
    KandevCoordinatorClient["cumulativeDiff"]
  > {
    this.onCumulativeDiff?.();
    return {
      sessionId: this.diffSessionId ?? this.session.id,
      ready: true,
      cumulativeDiff: {
        success: true,
        baseCommit: this.diffBaseCommit,
        headCommit: this.diffHeadCommit,
        totalCommits: this.diffTotalCommits,
        files: this.diffFiles,
      },
    };
  }

  onNotification(listener: KandevNotificationListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: NormalizedKandevEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  async cancelTurn(sessionId: string): Promise<{
    readonly success: true;
    readonly sessionId: string;
  }> {
    this.cancelCalls += 1;
    this.onCancelTurn?.(this);
    return { success: true, sessionId };
  }

  async stopSession(
    sessionId: string,
    options: StopSessionOptions = {},
  ): Promise<{ readonly success: true }> {
    this.stopCalls += 1;
    this.stopRequests.push({ sessionId, options });
    if (this.stopSessionConverges) {
      const {
        foregroundActivity: _foregroundActivity,
        ...session
      } = this.session;
      this.session = {
        ...session,
        state: "CANCELLED",
        normalizedState: "cancelled",
        updatedAt: "2026-07-28T12:00:09.000Z",
      };
      this.isAgentRunning = false;
    }
    this.onStopSession?.(this.stopCalls, this);
    if (this.stopSessionError !== undefined) {
      throw this.stopSessionError;
    }
    return { success: true };
  }
}

class SlowFirstPutArtifactStore extends ContentAddressedArtifactStore {
  readonly #delayMs: number;
  #delayed = false;

  constructor(directory: string, delayMs: number) {
    super(directory);
    this.#delayMs = delayMs;
  }

  override put(
    kind: string,
    content: string | Uint8Array,
    options: {
      readonly logicalId?: string;
      readonly revision?: string | number;
    } = {},
  ) {
    if (!this.#delayed) {
      this.#delayed = true;
      const until = Date.now() + this.#delayMs;
      while (Date.now() < until) {
        // Deliberately hold the final persistence path across its deadline.
      }
    }
    return super.put(kind, content, options);
  }
}

function fixture(
  options: {
    readonly artifactStoreFactory?: (
      directory: string,
    ) => ContentAddressedArtifactStore;
    readonly workspaceBoundary?: M1WorkspaceBoundary;
    readonly worktreeInspector?: M1WorktreeInspector;
  } = {},
): {
  readonly directory: string;
  readonly kernel: ContextKernel;
  readonly client: FakeKandevClient;
  readonly coordinator: M1RunCoordinator;
} {
  const directory = mkdtempSync(
    path.join(CANONICAL_TEMP_DIRECTORY, "gameflow-m1-"),
  );
  const kernel = new ContextKernel(path.join(directory, "kernel.sqlite"));
  const client = new FakeKandevClient();
  const artifactDirectory = path.join(directory, "artifacts");
  let unknownStartFenceNow = 0;
  const coordinator = new M1RunCoordinator(
    kernel,
    client,
    options.artifactStoreFactory?.(artifactDirectory) ??
      new ContentAddressedArtifactStore(artifactDirectory),
    {
      neutralKandevContextDigest: TEST_NEUTRAL_KANDEV_CONTEXT_DIGEST,
      worktreeInspector: options.worktreeInspector ?? {
        snapshot: () => {
          const statusBytes = Buffer.alloc(0);
          const patchBytes = Buffer.from(
            "diff --git a/src/combat.js b/src/combat.js\n",
          );
          return {
            path: "/host/private/worktree",
            headCommit: HEAD_COMMIT,
            statusBytes,
            patchBytes,
            fingerprint: sha256Digest({
              head_commit: HEAD_COMMIT,
              status_digest: sha256Digest(statusBytes),
              patch_digest: sha256Digest(patchBytes),
            }),
          };
        },
      },
      workspaceBoundary: options.workspaceBoundary ?? {
        controlRoot: "/bridge/control",
        root: "/host/private",
        source: (candidate) => realpathSync.native(candidate),
        preparedWorktree: (candidate) => {
          try {
            return realpathSync.native(candidate);
          } catch {
            return path.resolve(candidate);
          }
        },
      },
      unknownStartFenceClock: {
        now: () => unknownStartFenceNow,
        sleep: async (delayMs) => {
          unknownStartFenceNow += delayMs;
        },
      },
    },
  );
  return { directory, kernel, client, coordinator };
}

function staticWorktreeInspector(changed: boolean): M1WorktreeInspector {
  const headCommit = changed ? HEAD_COMMIT : BASE_COMMIT;
  const statusBytes = changed
    ? Buffer.from(" M src/combat.js\0")
    : Buffer.alloc(0);
  const patchBytes = changed
    ? Buffer.from("diff --git a/src/combat.js b/src/combat.js\n")
    : Buffer.alloc(0);
  const fingerprint = sha256Digest({
    head_commit: headCommit,
    status_digest: sha256Digest(statusBytes),
    patch_digest: sha256Digest(patchBytes),
  });
  return {
    snapshot: () => ({
      path: "/host/private/worktree",
      headCommit,
      statusBytes,
      patchBytes,
      fingerprint,
    }),
  };
}

function m1LaunchInput(
  run: RunEnvelope,
  overrides: Partial<Parameters<M1RunCoordinator["launch"]>[0]> = {},
): Parameters<M1RunCoordinator["launch"]>[0] {
  return {
    run,
    workspaceId: "workspace-1",
    workflowId: "workflow-1",
    workflowStepId: "step-1",
    title: "Implement perfect parry",
    instruction: "Implement it and add tests.",
    repositories: [{ localPath: SOURCE_REPOSITORY_PATH }],
    ...WORKTREE_EXECUTION,
    ...overrides,
  };
}

function mattermostConversationSnapshot(
  triggerAuthor = "user-1",
): string {
  const instruction =
    "@gamestudioflow-agent run combat implement the frozen request";
  const timestamp = "2026-07-31T01:00:00.000Z";
  return canonicalJson({
    schemaVersion: "gamestudioflow.conversation-snapshot.v1",
    policyVersion: "mattermost-coding-context-v1",
    agentId: "coding",
    scope: {
      provider: "mattermost",
      channelId: "channel-1",
      threadId: "post-trigger",
    },
    captureIdentity: { provider: "mattermost", subjectId: "bot-1" },
    accessDecision: {
      decision: "allowed",
      policyId: "mattermost-membership-and-allowlist-v1",
      requesterSubjectId: triggerAuthor,
      channelVisibility: "private",
      decidedAt: timestamp,
    },
    cutoff: {
      sourceCursor: "100:post-trigger",
      createdAt: timestamp,
      messageId: "post-trigger",
    },
    capturedAt: timestamp,
    selection: {
      mode: "coding_context",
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
    messages: [{
      messageId: "post-trigger",
      authorSubjectId: "user-1",
      createdAt: timestamp,
      updatedAt: timestamp,
      content: instruction,
      contentDigest: sha256Digest(instruction),
      attachments: [],
    }],
    trigger: {
      messageId: "post-trigger",
      authorSubjectId: triggerAuthor,
      createdAt: timestamp,
    },
  });
}

function mattermostConversationManifest(
  proposalId: string,
  conversation: ReturnType<ContentAddressedArtifactStore["put"]>,
): ContextManifest {
  const base = manifest(proposalId);
  return {
    ...base,
    title: "Mattermost coding request",
    inputs: {
      ...base.inputs,
      planning: [conversation],
      conversation: [conversation],
    },
    metadata: {
      entrypoint: "mattermost",
      repository_alias: "combat",
      request_source: "conversation_trigger_v1",
      conversation_agent: "coding",
      conversation_actor: "user-1",
      conversation_channel: "channel-1",
      conversation_cutoff: "100:post-trigger",
      conversation_policy: "mattermost-coding-context-v1",
      conversation_thread: "post-trigger",
      conversation_trigger: "post-trigger",
    },
  };
}

function externalInboxCount(directory: string): number {
  const database = new DatabaseSync(path.join(directory, "kernel.sqlite"));
  try {
    const row = database
      .prepare("SELECT COUNT(*) AS count FROM external_event_inbox")
      .get() as { count: number } | undefined;
    return Number(row?.count ?? 0);
  } finally {
    database.close();
  }
}

function outputCount(directory: string): number {
  const database = new DatabaseSync(path.join(directory, "kernel.sqlite"));
  try {
    const row = database
      .prepare("SELECT COUNT(*) AS count FROM outputs")
      .get() as { count: number } | undefined;
    return Number(row?.count ?? 0);
  } finally {
    database.close();
  }
}

test("Mattermost CAS request failures happen before Kandev Task creation", async (t) => {
  await t.test("missing Conversation CAS", async () => {
    let artifacts!: ContentAddressedArtifactStore;
    const { directory, kernel, client, coordinator } = fixture({
      artifactStoreFactory: (artifactDirectory) => {
        artifacts = new ContentAddressedArtifactStore(artifactDirectory);
        return artifacts;
      },
    });
    try {
      const proposalId = "PROP-MM-MISSING-CAS";
      const conversation = artifacts.put(
        "conversation/transcript+json",
        mattermostConversationSnapshot(),
      );
      kernel.publishContext(
        proposalId,
        mattermostConversationManifest(proposalId, conversation),
      );
      const run = kernel.startRun(proposalId, "codex");
      assert.equal(artifacts.delete(conversation.digest, conversation.kind), true);

      await assert.rejects(
        () => coordinator.launch(m1LaunchInput(run, {
          title: "Mattermost coding request",
          instruction: "[resolved from frozen Mattermost conversation]",
        })),
        /ENOENT|no such file/i,
      );
      assert.equal(client.negotiateCalls, 0);
      assert.equal(client.createTaskCalls, 0);
    } finally {
      kernel.close();
      rmSync(directory, { force: true, recursive: true });
    }
  });

  await t.test("trigger provenance drift", async () => {
    let artifacts!: ContentAddressedArtifactStore;
    const { directory, kernel, client, coordinator } = fixture({
      artifactStoreFactory: (artifactDirectory) => {
        artifacts = new ContentAddressedArtifactStore(artifactDirectory);
        return artifacts;
      },
    });
    try {
      const proposalId = "PROP-MM-TRIGGER-DRIFT";
      const conversation = artifacts.put(
        "conversation/transcript+json",
        mattermostConversationSnapshot("different-user"),
      );
      kernel.publishContext(
        proposalId,
        mattermostConversationManifest(proposalId, conversation),
      );
      const run = kernel.startRun(proposalId, "codex");

      await assert.rejects(
        () => coordinator.launch(m1LaunchInput(run, {
          title: "Mattermost coding request",
          instruction: "[resolved from frozen Mattermost conversation]",
        })),
        /provenance does not match|trigger is missing, deleted, or inconsistent/,
      );
      assert.equal(client.negotiateCalls, 0);
      assert.equal(client.createTaskCalls, 0);
    } finally {
      kernel.close();
      rmSync(directory, { force: true, recursive: true });
    }
  });
});

test("the persisted Run task kind cannot be changed at launch or collection", async (t) => {
  await t.test("launch rejects a forged task kind before Kandev is touched", async () => {
    const { directory, kernel, client, coordinator } = fixture();
    try {
      const proposalId = "PROP-FORGED-LAUNCH-KIND";
      kernel.publishContext(proposalId, manifest(proposalId));
      const run = kernel.startRun(proposalId, "codex", "implementation");
      const forged = { ...run, taskKind: "agent_request" };

      await assert.rejects(
        () => coordinator.launch(m1LaunchInput(forged)),
        /Supplied Run does not match the ContextKernel receipt/,
      );

      assert.equal(client.negotiateCalls, 0);
      assert.equal(client.createTaskCalls, 0);
      assert.equal(client.launchInputs.length, 0);
      assert.equal(client.cancelCalls, 0);
      assert.equal(client.stopCalls, 0);
    } finally {
      kernel.close();
      rmSync(directory, { force: true, recursive: true });
    }
  });

  await t.test("collection rejects a forged task kind before reconciliation", async () => {
    const { directory, kernel, client, coordinator } = fixture();
    try {
      const proposalId = "PROP-FORGED-COLLECT-KIND";
      kernel.publishContext(proposalId, manifest(proposalId));
      const run = kernel.startRun(proposalId, "codex", "implementation");
      await coordinator.launch(m1LaunchInput(run));
      client.session = runningSession(
        "WAITING_FOR_INPUT",
        "2026-07-28T12:00:03.000Z",
      );
      client.turn = runningTurn("2026-07-28T12:00:03.000Z");
      const forged = { ...run, taskKind: "agent_request" };
      const readsBefore = client.getSessionCalls;

      await assert.rejects(
        () => coordinator.collectOutcome(forged),
        /Supplied Run does not match the ContextKernel receipt/,
      );

      assert.equal(client.getSessionCalls, readsBefore);
      assert.equal(client.cancelCalls, 0);
      assert.equal(client.stopCalls, 0);
      assert.equal(outputCount(directory), 0);
    } finally {
      kernel.close();
      rmSync(directory, { force: true, recursive: true });
    }
  });
});

test("an agent_request with no changes records one verified text outcome", async () => {
  const { directory, kernel, client, coordinator } = fixture({
    worktreeInspector: staticWorktreeInspector(false),
  });
  try {
    const proposalId = "PROP-AGENT-TEXT";
    kernel.publishContext(proposalId, manifest(proposalId));
    const run = kernel.startRun(proposalId, "codex", "agent_request");
    await coordinator.launch(m1LaunchInput(run, {
      title: "Answer a repository question",
      instruction: "Which model are you using?",
    }));
    const responseText = "I am the Codex agent configured for this run.";
    client.messages = [finalAgentMessage(`  ${responseText}\n`)];
    client.diffFiles = {};
    client.diffHeadCommit = BASE_COMMIT;
    client.session = runningSession(
      "WAITING_FOR_INPUT",
      "2026-07-28T12:00:03.000Z",
    );
    client.turn = runningTurn("2026-07-28T12:00:03.000Z");

    const outcome = await coordinator.collectOutcome(run);

    assert.equal(outcome.kind, "agent_response");
    if (outcome.kind !== "agent_response") {
      assert.fail("expected an agent_response outcome");
    }
    const responseDigest = sha256Digest(responseText);
    assert.equal(outcome.text, responseText);
    assert.equal(outcome.output.summary, responseText);
    assert.equal(outcome.output.resultDigest, responseDigest);
    assert.equal(outcome.output.artifacts[0]?.kind, "agent/text-response");
    assert.equal(outcome.output.artifacts[0]?.digest, responseDigest);
    assert.deepEqual({
      outcome_kind: outcome.output.metadata?.outcome_kind,
      response_message_id: outcome.output.metadata?.response_message_id,
      response_digest: outcome.output.metadata?.response_digest,
    }, {
      outcome_kind: "agent_response",
      response_message_id: "agent-final-message-1",
      response_digest: responseDigest,
    });
    assert.equal(client.stopCalls, 1);
    assert.equal(client.cancelCalls, 0);
    assert.equal(outputCount(directory), 1);
    assert.deepEqual(kernel.promote(run.runId).reasons, [
      "non_promotable_output",
    ]);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("an agent_request with no changes and no final text fails closed", async () => {
  const { directory, kernel, client, coordinator } = fixture({
    worktreeInspector: staticWorktreeInspector(false),
  });
  try {
    const proposalId = "PROP-AGENT-EMPTY";
    kernel.publishContext(proposalId, manifest(proposalId));
    const run = kernel.startRun(proposalId, "codex", "agent_request");
    await coordinator.launch(m1LaunchInput(run));
    client.messages = [
      finalAgentMessage("reasoning is not a final answer", {
        id: "thinking-only",
        type: "thinking",
      }),
      finalAgentMessage(" \n ", { id: "blank-agent-message" }),
    ];
    client.diffFiles = {};
    client.diffHeadCommit = BASE_COMMIT;
    client.session = runningSession(
      "WAITING_FOR_INPUT",
      "2026-07-28T12:00:03.000Z",
    );
    client.turn = runningTurn("2026-07-28T12:00:03.000Z");

    await assert.rejects(
      () => coordinator.collectOutcome(run),
      /neither a verified patch nor a final text response/,
    );

    assert.equal(client.stopCalls, 1);
    assert.equal(client.cancelCalls, 0);
    assert.equal(outputCount(directory), 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("agent_request rejects Kandev and host change-presence disagreement", async (t) => {
  const cases = [
    {
      name: "Kandev changed but host clean",
      kandevChanged: true,
      hostChanged: false,
    },
    {
      name: "Kandev clean but host changed",
      kandevChanged: false,
      hostChanged: true,
    },
  ] as const;

  for (const item of cases) {
    await t.test(item.name, async () => {
      const { directory, kernel, client, coordinator } = fixture({
        worktreeInspector: staticWorktreeInspector(item.hostChanged),
      });
      try {
        const proposalId = `PROP-AGENT-DIFF-${item.name.replaceAll(" ", "-")}`;
        kernel.publishContext(proposalId, manifest(proposalId));
        const run = kernel.startRun(proposalId, "codex", "agent_request");
        await coordinator.launch(m1LaunchInput(run));
        client.messages = [finalAgentMessage("A safe response")];
        if (item.kandevChanged) {
          client.diffHeadCommit = BASE_COMMIT;
        } else {
          client.diffFiles = {};
          client.diffHeadCommit = HEAD_COMMIT;
        }
        client.session = runningSession(
          "WAITING_FOR_INPUT",
          "2026-07-28T12:00:03.000Z",
        );
        client.turn = runningTurn("2026-07-28T12:00:03.000Z");

        await assert.rejects(
          () => coordinator.collectOutcome(run),
          /disagree about file changes/,
        );

        assert.equal(client.stopCalls, 1);
        assert.equal(client.cancelCalls, 0);
        assert.equal(outputCount(directory), 0);
      } finally {
        kernel.close();
        rmSync(directory, { force: true, recursive: true });
      }
    });
  }
});

test("Kandev completion records one candidate but cannot bypass Promotion Gate", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-M1", manifest("PROP-M1"));
    const run = kernel.startRun("PROP-M1", {
      adapterId: "kandev",
      tool: "codex",
      profile: "profile-codex",
    });
    await coordinator.launch({
      run,
      workspaceId: "workspace-1",
      workflowId: "workflow-1",
      workflowStepId: "step-1",
      title: "Implement perfect parry",
      instruction: "Implement the perfect-parry requirement and add tests.",
      repositories: [{ localPath: SOURCE_REPOSITORY_PATH }],
      ...WORKTREE_EXECUTION,
    });

    const metadata = client.createdTask?.metadata?.gamestudioflow;
    assert.deepEqual(metadata, {
      protocol_version: "1.0",
      proposal_id: "PROP-M1",
      run_id: run.runId,
      context_revision: run.baseContext.revision,
      context_digest: run.baseContext.digest,
    });
    assert.equal(
      client.createdTask?.executorId,
      WORKTREE_EXECUTION.executorId,
    );
    assert.equal(
      client.createdTask?.executorProfileId,
      WORKTREE_EXECUTION.executorProfileId,
    );
    assert.equal(
      client.createdTask?.repositories?.[0]?.localPath,
      SOURCE_REPOSITORY_PATH,
    );
    assert.equal(
      client.launchInput?.executorId,
      WORKTREE_EXECUTION.executorId,
    );
    assert.equal(
      client.launchInput?.executorProfileId,
      WORKTREE_EXECUTION.executorProfileId,
    );
    assert.match(client.launchInput?.prompt ?? "", /creates only a candidate/);
    assert.match(
      client.launchInput?.prompt ?? "",
      new RegExp(run.baseContext.digest),
    );
    assert.deepEqual(
      client.launchInputs.map((launch) => launch.intent),
      ["prepare", "start_created"],
    );
    assert.equal(client.launchInputs[0]?.prompt, undefined);
    assert.equal(client.launchInputs[0]?.launchWorkspace, true);
    assert.equal(client.launchInputs[1]?.sessionId, "session-1");
    assert.equal(kernel.execution(run.runId).externalTurnId, "turn-1");
    assert.equal(
      kernel.execution(run.runId).externalExecutionId,
      "execution-1",
    );
    const executionMetadata = kernel.execution(run.runId).metadata;
    assert.deepEqual({
      agent_type: executionMetadata?.agent_type,
      agent_tool: executionMetadata?.agent_tool,
      expected_agent_id: executionMetadata?.expected_agent_id,
      expected_agent_name: executionMetadata?.expected_agent_name,
      agent_profile_id: executionMetadata?.agent_profile_id,
      expected_agent_profile_name:
        executionMetadata?.expected_agent_profile_name,
      executor_id: executionMetadata?.executor_id,
      executor_profile_id: executionMetadata?.executor_profile_id,
      expected_base_commit: executionMetadata?.expected_base_commit,
      expected_agent_model: executionMetadata?.expected_agent_model,
      expected_repository_id: executionMetadata?.expected_repository_id,
      expected_prompt_digest: executionMetadata?.expected_prompt_digest,
      expected_agent_control_plane_digest:
        executionMetadata?.expected_agent_control_plane_digest,
      source_path: executionMetadata?.source_path,
    }, {
      agent_type: "codex-acp",
      agent_tool: "codex",
      expected_agent_id: "agent-codex",
      expected_agent_name: "codex-acp",
      agent_profile_id: "profile-codex",
      expected_agent_profile_name: "Codex",
      executor_id: WORKTREE_EXECUTION.executorId,
      executor_profile_id: WORKTREE_EXECUTION.executorProfileId,
      expected_base_commit: BASE_COMMIT,
      expected_agent_model: "gpt-5",
      expected_repository_id: "repository-1",
      expected_prompt_digest: sha256Digest(
        client.launchInput?.prompt ?? "",
      ),
      expected_agent_control_plane_digest:
        safeAgentControlPlaneDigest(),
      source_path: SOURCE_REPOSITORY_PATH,
    });
    for (const name of [
      "expected_infrastructure_control_plane_digest",
      "expected_kandev_context_template_digest",
      "expected_task_control_plane_digest",
    ] as const) {
      assert.match(String(executionMetadata?.[name]), /^sha256:[0-9a-f]{64}$/);
    }
    assert.equal(executionMetadata?.expected_workspace_id, "workspace-1");
    assert.equal(executionMetadata?.expected_workflow_id, "workflow-1");
    assert.equal(executionMetadata?.expected_workflow_step_id, "step-1");

    const waiting = coordinator.waitForCandidate(run, { timeoutMs: 2_000 });
    client.onCancelTurn = (current) => {
      current.extraTurns = [{
        ...runningTurn("2026-07-28T12:00:04.000Z"),
        id: "turn-created-by-idle-cancel",
      }];
    };
    client.session = runningSession(
      "WAITING_FOR_INPUT",
      "2026-07-28T12:00:03.000Z",
    );
    client.turn = runningTurn("2026-07-28T12:00:03.000Z");
    client.emit({
      key: "kandev:turn",
      kind: "turn_completed",
      source: "websocket_hint",
      authoritative: false,
      rawAction: "session.turn.completed",
      occurredAt: "2026-07-28T12:00:03.000Z",
      taskId: "task-1",
      sessionId: "session-1",
      turnId: "turn-1",
      hadOutput: true,
    });
    const output = await waiting;

    assert.equal(output.runId, run.runId);
    assert.equal(output.metadata?.outcome_kind, "candidate");
    assert.equal(output.agentSessionId, "session-1");
    assert.equal(output.artifacts[0]?.uri.includes("/host/private"), false);
    assert.equal(client.cancelCalls, 0);
    assert.equal(client.stopCalls, 1);
    assert.ok(client.getTaskSessionStatusCalls >= 2);
    assert.deepEqual(client.stopRequests, [{
      sessionId: "session-1",
      options: {
        reason: "GameStudioFlow sealed the immutable M1 candidate",
        force: true,
      },
    }]);
    assert.equal(outputCount(directory), 1);
    assert.equal(
      (await coordinator.verifyPromotionFreshness(run.runId)).state,
      "CANDIDATE_READY",
    );
    assert.equal(kernel.proposalState("PROP-M1").currentResult, null);
    const decision = kernel.promote(run.runId, "m1-done-cannot-promote");
    assert.equal(decision.status, "hold");
    assert.equal(decision.reasons[0], "evidence_failed_or_missing");

    const replay = await coordinator.collectCandidate(run);
    assert.deepEqual(replay, output);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("promotion freshness rejects a restarted Agent after output without cancelling its completed turn", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    const proposalId = "PROP-SEALED-AGENT-RESTART";
    kernel.publishContext(proposalId, manifest(proposalId));
    const run = kernel.startRun(proposalId, "codex");
    await coordinator.launch(m1LaunchInput(run));
    client.session = runningSession(
      "WAITING_FOR_INPUT",
      "2026-07-28T12:00:04.000Z",
    );
    client.turn = runningTurn("2026-07-28T12:00:03.000Z");
    await coordinator.collectCandidate(run);
    assert.equal(client.stopCalls, 1);

    client.isAgentRunning = true;
    await assert.rejects(
      () => coordinator.verifyPromotionFreshness(run.runId),
      /no longer matches its quiescent candidate seal/,
    );

    assert.equal(kernel.execution(run.runId).state, "FAILED");
    assert.equal(client.cancelCalls, 0);
    assert.equal(client.stopCalls, 2);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("candidate sealing accepts a lost stop response after observed convergence", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-STOP-LOST", manifest("PROP-STOP-LOST"));
    const run = kernel.startRun("PROP-STOP-LOST", "codex");
    await coordinator.launch(m1LaunchInput(run));
    client.session = runningSession(
      "WAITING_FOR_INPUT",
      "2026-07-28T12:00:04.000Z",
    );
    client.turn = runningTurn("2026-07-28T12:00:03.000Z");
    client.stopSessionError = new Error("stop response was lost");

    const output = await coordinator.collectCandidate(run);

    assert.equal(output.runId, run.runId);
    assert.equal(client.cancelCalls, 0);
    assert.equal(client.stopCalls, 1);
    assert.ok(client.getTaskSessionStatusCalls >= 2);
    assert.equal(outputCount(directory), 1);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("candidate sealing requires two consecutive quiescent observations", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-QUIESCENT-STABLE", manifest(
      "PROP-QUIESCENT-STABLE",
    ));
    const run = kernel.startRun("PROP-QUIESCENT-STABLE", "codex");
    await coordinator.launch(m1LaunchInput(run));
    client.session = runningSession(
      "WAITING_FOR_INPUT",
      "2026-07-28T12:00:04.000Z",
    );
    client.turn = runningTurn("2026-07-28T12:00:03.000Z");
    const status = (isAgentRunning: boolean): KandevTaskSessionStatus => ({
      taskId: "task-1",
      sessionId: "session-1",
      state: "CANCELLED",
      normalizedState: "cancelled",
      isAgentRunning,
      updatedAt: "2026-07-28T12:00:09.000Z",
    });
    client.taskSessionStatusSnapshots = [
      status(true),
      status(false),
      status(false),
    ];

    const output = await coordinator.collectCandidate(run);

    assert.equal(output.runId, run.runId);
    assert.equal(client.cancelCalls, 0);
    assert.equal(client.stopCalls, 1);
    assert.equal(client.getTaskSessionStatusCalls, 3);
    assert.equal(outputCount(directory), 1);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("candidate sealing fails closed when the Agent remains running", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-STOP-RUNNING", manifest("PROP-STOP-RUNNING"));
    const run = kernel.startRun("PROP-STOP-RUNNING", "codex");
    await coordinator.launch(m1LaunchInput(run, {
      deadlineAt: new Date(Date.now() + 450).toISOString(),
    }));
    client.session = runningSession(
      "WAITING_FOR_INPUT",
      "2026-07-28T12:00:04.000Z",
    );
    client.turn = runningTurn("2026-07-28T12:00:03.000Z");
    client.onStopSession = (_call, current) => {
      current.isAgentRunning = true;
    };

    await assert.rejects(
      () => coordinator.collectCandidate(run),
      KandevRunDeadlineExceededError,
    );

    assert.equal(
      client.stopRequests.filter((request) =>
        request.options.reason ===
          "GameStudioFlow sealed the immutable M1 candidate"
      ).length,
      1,
    );
    assert.equal(client.stopCalls, 1);
    assert.equal(client.cancelCalls, 0);
    assert.equal(outputCount(directory), 0);
    assert.equal(kernel.execution(run.runId).state, "CANCELLED");
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("candidate sealing rejects a second turn created during stop", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-SEAL-TURN-RACE", manifest(
      "PROP-SEAL-TURN-RACE",
    ));
    const run = kernel.startRun("PROP-SEAL-TURN-RACE", "codex");
    await coordinator.launch(m1LaunchInput(run));
    client.session = runningSession(
      "WAITING_FOR_INPUT",
      "2026-07-28T12:00:04.000Z",
    );
    client.turn = runningTurn("2026-07-28T12:00:03.000Z");
    client.onStopSession = (call, current) => {
      if (call !== 1) return;
      current.extraTurns = [{
        ...runningTurn("2026-07-28T12:00:05.000Z"),
        id: "turn-2",
      }];
    };

    await assert.rejects(
      () => coordinator.collectCandidate(run),
      /exactly its one pinned target turn/,
    );

    assert.equal(
      client.stopRequests.filter((request) =>
        request.options.reason ===
          "GameStudioFlow sealed the immutable M1 candidate"
      ).length,
      1,
    );
    assert.equal(outputCount(directory), 0);
    assert.equal(kernel.execution(run.runId).state, "FAILED");
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("candidate sealing rejects a worktree change after stop", async () => {
  let snapshotCalls = 0;
  const snapshot = (changed: boolean) => {
    const statusBytes = Buffer.from(changed ? " M src/combat.js\0" : "");
    const patchBytes = Buffer.from(
      changed
        ? "diff --git a/src/combat.js b/src/combat.js\n+late write\n"
        : "diff --git a/src/combat.js b/src/combat.js\n",
    );
    return {
      path: "/host/private/worktree",
      headCommit: HEAD_COMMIT,
      statusBytes,
      patchBytes,
      fingerprint: sha256Digest({
        head_commit: HEAD_COMMIT,
        status_digest: sha256Digest(statusBytes),
        patch_digest: sha256Digest(patchBytes),
      }),
    };
  };
  const { directory, kernel, client, coordinator } = fixture({
    worktreeInspector: {
      snapshot: () => snapshot(++snapshotCalls > 2),
    },
  });
  try {
    kernel.publishContext("PROP-SEAL-WORKTREE-RACE", manifest(
      "PROP-SEAL-WORKTREE-RACE",
    ));
    const run = kernel.startRun("PROP-SEAL-WORKTREE-RACE", "codex");
    await coordinator.launch(m1LaunchInput(run));
    client.session = runningSession(
      "WAITING_FOR_INPUT",
      "2026-07-28T12:00:04.000Z",
    );
    client.turn = runningTurn("2026-07-28T12:00:03.000Z");

    await assert.rejects(
      () => coordinator.collectCandidate(run),
      /candidate changed while its Session was being sealed/,
    );

    assert.equal(
      client.stopRequests.filter((request) =>
        request.options.reason ===
          "GameStudioFlow sealed the immutable M1 candidate"
      ).length,
      1,
    );
    assert.equal(outputCount(directory), 0);
    assert.equal(kernel.execution(run.runId).state, "FAILED");
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("live activity snapshots get distinct event keys while exact snapshots replay", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-BG", manifest("PROP-BG"));
    const run = kernel.startRun("PROP-BG", "codex");
    await coordinator.launch({
      run,
      workspaceId: "workspace-1",
      workflowId: "workflow-1",
      workflowStepId: "step-1",
      title: "Background work",
      instruction: "Implement it.",
      repositories: [{ localPath: SOURCE_REPOSITORY_PATH }],
      ...WORKTREE_EXECUTION,
    });
    client.session = {
      ...runningSession("WAITING_FOR_INPUT", "2026-07-28T12:00:04.000Z"),
      foregroundActivity: "background",
      activeSubagentCount: 2,
    };
    client.turn = runningTurn("2026-07-28T12:00:03.000Z");

    const twoActive = await coordinator.reconcile(run.runId);
    assert.equal(twoActive.state, "RUNNING");
    const countAfterTwoActive = externalInboxCount(directory);

    client.session = {
      ...client.session,
      activeSubagentCount: 1,
    };
    const oneActive = await coordinator.reconcile(run.runId);
    assert.equal(oneActive.state, "RUNNING");
    const countAfterOneActive = externalInboxCount(directory);
    assert.equal(countAfterOneActive, countAfterTwoActive + 1);

    const exactReplay = await coordinator.reconcile(run.runId);
    assert.deepEqual(exactReplay, oneActive);
    assert.equal(externalInboxCount(directory), countAfterOneActive);
    await assert.rejects(
      () => coordinator.collectCandidate(run),
      /not candidate-ready/,
    );

    const {
      foregroundActivity: _foregroundActivity,
      ...settledSession
    } = client.session;
    client.session = {
      ...settledSession,
      activeSubagentCount: 0,
    };
    const settled = await coordinator.reconcile(run.runId);
    assert.equal(settled.state, "CANDIDATE_READY");
    assert.equal(
      kernel.promote(run.runId, "background-cannot-promote").reasons[0],
      "missing_output",
    );
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("pending permission cannot be mistaken for a completed candidate", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-PERMISSION", manifest("PROP-PERMISSION"));
    const run = kernel.startRun("PROP-PERMISSION", "codex");
    await coordinator.launch({
      run,
      workspaceId: "workspace-1",
      workflowId: "workflow-1",
      workflowStepId: "step-1",
      title: "Permission wait",
      instruction: "Implement it.",
      repositories: [{ localPath: SOURCE_REPOSITORY_PATH }],
      ...WORKTREE_EXECUTION,
    });

    client.session = runningSession(
      "WAITING_FOR_INPUT",
      "2026-07-28T12:00:04.000Z",
    );
    client.turn = runningTurn("2026-07-28T12:00:03.000Z");
    client.messages = [pendingMessage("permission_request")];

    const execution = await coordinator.reconcile(run.runId);
    assert.equal(execution.state, "RUNNING");
    await assert.rejects(
      () => coordinator.collectCandidate(run),
      /not candidate-ready/,
    );
    assert.equal(outputCount(directory), 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("REST polling recovers a completion hint missed on WebSocket", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-POLL", manifest("PROP-POLL"));
    const run = kernel.startRun("PROP-POLL", "codex");
    await coordinator.launch({
      run,
      workspaceId: "workspace-1",
      workflowId: "workflow-1",
      workflowStepId: "step-1",
      title: "Missed notification",
      instruction: "Implement it.",
      repositories: [{ localPath: SOURCE_REPOSITORY_PATH }],
      ...WORKTREE_EXECUTION,
    });

    const waiting = coordinator.waitForCandidate(run, {
      timeoutMs: 2_000,
      pollIntervalMs: 5,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    client.session = runningSession(
      "WAITING_FOR_INPUT",
      "2026-07-28T12:00:04.000Z",
    );
    client.turn = runningTurn("2026-07-28T12:00:03.000Z");

    const output = await waiting;
    assert.equal(output.runId, run.runId);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("M1 refuses the direct local executor before creating a task", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-LOCAL", manifest("PROP-LOCAL"));
    const run = kernel.startRun("PROP-LOCAL", "codex");

    await assert.rejects(
      () =>
        coordinator.launch({
          run,
          workspaceId: "workspace-1",
          workflowId: "workflow-1",
          workflowStepId: "step-1",
          title: "Unsafe local run",
          instruction: "Implement it.",
          repositories: [{ localPath: SOURCE_REPOSITORY_PATH }],
          executorId: "exec-local",
          executorProfileId: "local-profile",
        }),
      /requires the exec-worktree executor/,
    );
    await assert.rejects(
      () =>
        coordinator.launch({
          run,
          workspaceId: "workspace-1",
          workflowId: "workflow-1",
          workflowStepId: "step-1",
          title: "Missing worktree profile",
          instruction: "Implement it.",
          repositories: [{ localPath: SOURCE_REPOSITORY_PATH }],
          executorId: "exec-worktree",
          executorProfileId: " ",
        }),
      /non-empty worktree executor profile ID/,
    );
    assert.equal(client.createdTask, undefined);
    assert.equal(client.launchInput, undefined);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("M1 rejects non-canonical or impossible deadlines before creating a task", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-BAD-DEADLINE", manifest("PROP-BAD-DEADLINE"));
    const run = kernel.startRun("PROP-BAD-DEADLINE", "codex");

    await assert.rejects(
      () => coordinator.launch(m1LaunchInput(run, {
        deadlineAt: "2026-02-31T12:00:00.000Z",
      })),
      /canonical RFC 3339 UTC timestamp/,
    );
    assert.equal(client.createTaskCalls, 0);
    assert.equal(client.launchInputs.length, 0);

    kernel.publishContext(
      "PROP-EXPIRED-DEADLINE",
      manifest("PROP-EXPIRED-DEADLINE"),
    );
    const expired = kernel.startRun("PROP-EXPIRED-DEADLINE", "codex");
    await assert.rejects(
      () => coordinator.launch(m1LaunchInput(expired, {
        deadlineAt: new Date(Date.now() - 1_000).toISOString(),
      })),
      KandevRunDeadlineExceededError,
    );
    assert.equal(client.createTaskCalls, 0);
    assert.equal(client.launchInputs.length, 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("M1 stops a launched session that has no worktree binding", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-NO-WORKTREE", manifest("PROP-NO-WORKTREE"));
    const run = kernel.startRun("PROP-NO-WORKTREE", "codex");
    const {
      worktreeId: _worktreeId,
      worktreePath: _worktreePath,
      worktreeBranch: _worktreeBranch,
      ...session
    } = runningSession();
    client.session = { ...session, worktrees: [] };

    await assert.rejects(
      () =>
        coordinator.launch({
          run,
          workspaceId: "workspace-1",
          workflowId: "workflow-1",
          workflowStepId: "step-1",
          title: "Missing worktree",
          instruction: "Implement it.",
          repositories: [{ localPath: SOURCE_REPOSITORY_PATH }],
          deadlineAt: new Date(Date.now() + 25).toISOString(),
          ...WORKTREE_EXECUTION,
        }),
      /launch readiness timed out/,
    );
    assert.equal(client.cancelCalls, 1);
    assert.equal(client.stopCalls, 1);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("M1 rejects an unreadable prepared worktree before starting the Agent", async () => {
  const { directory, kernel, client, coordinator } = fixture({
    workspaceBoundary: {
      controlRoot: "/bridge/control",
      root: "/host/private",
      source: (candidate) => realpathSync.native(candidate),
      preparedWorktree: () => {
        throw new Error(
          "M1 prepared worktree must exist and be locally readable",
        );
      },
    },
  });
  try {
    kernel.publishContext(
      "PROP-WORKTREE-HOST-BOUNDARY",
      manifest("PROP-WORKTREE-HOST-BOUNDARY"),
    );
    const run = kernel.startRun(
      "PROP-WORKTREE-HOST-BOUNDARY",
      "codex",
    );

    await assert.rejects(
      () => coordinator.launch(m1LaunchInput(run)),
      /prepared worktree must exist and be locally readable/,
    );
    assert.deepEqual(
      client.launchInputs.map((input) => input.intent),
      ["prepare"],
    );
    assert.equal(client.cancelCalls, 1);
    assert.equal(client.stopCalls, 1);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("M1 rejects incomplete worktree identity", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-WORKTREE-ID", manifest("PROP-WORKTREE-ID"));
    const run = kernel.startRun("PROP-WORKTREE-ID", "codex");
    client.session = {
      ...runningSession(),
      worktrees: runningSession().worktrees.map((worktree) => ({
        ...worktree,
        repositoryId: "",
      })),
    };

    await assert.rejects(
      () =>
        coordinator.launch({
          run,
          workspaceId: "workspace-1",
          workflowId: "workflow-1",
          workflowStepId: "step-1",
          title: "Incomplete worktree",
          instruction: "Implement it.",
          repositories: [{ localPath: SOURCE_REPOSITORY_PATH }],
          deadlineAt: new Date(Date.now() + 25).toISOString(),
          ...WORKTREE_EXECUTION,
        }),
      /launch readiness timed out/,
    );
    assert.equal(client.cancelCalls, 1);
    assert.equal(client.stopCalls, 1);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("M1 rejects a worktree path that is the source repository", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-DIRECT-PATH", manifest("PROP-DIRECT-PATH"));
    const run = kernel.startRun("PROP-DIRECT-PATH", "codex");
    client.session = {
      ...runningSession(),
      worktreePath: SOURCE_REPOSITORY_PATH,
      worktrees: runningSession().worktrees.map((worktree) => ({
        ...worktree,
        worktreePath: SOURCE_REPOSITORY_PATH,
      })),
    };

    await assert.rejects(
      () =>
        coordinator.launch({
          run,
          workspaceId: "workspace-1",
          workflowId: "workflow-1",
          workflowStepId: "step-1",
          title: "Direct source workspace",
          instruction: "Implement it.",
          repositories: [{ localPath: SOURCE_REPOSITORY_PATH }],
          ...WORKTREE_EXECUTION,
        }),
      /refusing direct local execution/,
    );
    assert.equal(client.cancelCalls, 1);
    assert.equal(client.stopCalls, 1);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("M1 rejects a local worktree symlink that aliases the source repository", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-SYMLINK-PATH", manifest("PROP-SYMLINK-PATH"));
    const run = kernel.startRun("PROP-SYMLINK-PATH", "codex");
    const alias = path.join(directory, "worktree-alias");
    symlinkSync(SOURCE_REPOSITORY_PATH, alias, "dir");
    client.session = {
      ...runningSession(),
      worktreePath: alias,
      worktrees: runningSession().worktrees.map((worktree) => ({
        ...worktree,
        worktreePath: alias,
      })),
    };

    await assert.rejects(
      () => coordinator.launch(m1LaunchInput(run)),
      /refusing direct local execution/,
    );
    assert.equal(client.cancelCalls, 1);
    assert.equal(client.stopCalls, 1);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("run deadline cancels and stops the Kandev session without output", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-TIMEOUT", manifest("PROP-TIMEOUT"));
    const run = kernel.startRun("PROP-TIMEOUT", "codex");
    await coordinator.launch({
      run,
      workspaceId: "workspace-1",
      workflowId: "workflow-1",
      workflowStepId: "step-1",
      title: "Timeout",
      instruction: "Keep working.",
      repositories: [{ localPath: SOURCE_REPOSITORY_PATH }],
      ...WORKTREE_EXECUTION,
    });

    await assert.rejects(
      () => coordinator.waitForCandidate(run, { timeoutMs: 1 }),
      KandevRunDeadlineExceededError,
    );
    assert.equal(client.cancelCalls, 1);
    assert.equal(client.stopCalls, 1);
    assert.equal(kernel.execution(run.runId).state, "CANCELLED");
    assert.equal(outputCount(directory), 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("active cancellation accepts a lost stop response after authoritative convergence", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-CANCEL-LOST-STOP", manifest(
      "PROP-CANCEL-LOST-STOP",
    ));
    const run = kernel.startRun("PROP-CANCEL-LOST-STOP", "codex");
    await coordinator.launch(m1LaunchInput(run));
    client.stopSessionError = new Error("stop response was lost");

    await coordinator.cancel(run.runId, "operator cancelled");

    assert.equal(client.cancelCalls, 1);
    assert.equal(client.stopCalls, 1);
    assert.equal(kernel.execution(run.runId).state, "CANCELLED");
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("idle cancellation skips turn cancel and only force-stops the Session", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-CANCEL-IDLE", manifest("PROP-CANCEL-IDLE"));
    const run = kernel.startRun("PROP-CANCEL-IDLE", "codex");
    await coordinator.launch(m1LaunchInput(run));
    client.session = runningSession(
      "WAITING_FOR_INPUT",
      "2026-07-28T12:00:04.000Z",
    );
    client.turn = runningTurn("2026-07-28T12:00:03.000Z");
    client.isAgentRunning = false;

    await coordinator.cancel(run.runId, "operator cancelled after turn end");

    assert.equal(client.cancelCalls, 0);
    assert.equal(client.stopCalls, 1);
    assert.equal(kernel.execution(run.runId).state, "CANCELLED");
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("launch verifies the authoritative profile, executor, passthrough, and base commit", async (t) => {
  const cases: readonly {
    readonly name: string;
    readonly mutate: (session: KandevSessionSnapshot) => KandevSessionSnapshot;
    readonly error: RegExp;
  }[] = [
    {
      name: "agent profile",
      mutate: (session) => ({ ...session, agentProfileId: "wrong-profile" }),
      error: /agent profile/,
    },
    {
      name: "executor",
      mutate: (session) => ({ ...session, executorId: "exec-local" }),
      error: /Session executor does not match/,
    },
    {
      name: "executor profile",
      mutate: (session) => ({
        ...session,
        executorProfileId: "wrong-executor-profile",
      }),
      error: /executor profile/,
    },
    {
      name: "passthrough",
      mutate: (session) => ({ ...session, isPassthrough: true }),
      error: /non-passthrough Session/,
    },
    {
      name: "base commit",
      mutate: (session) => ({
        ...session,
        baseCommitSha: "cccccccccccccccccccccccccccccccccccccccc",
      }),
      error: /base commit does not match/,
    },
    {
      name: "profile snapshot fields",
      mutate: (session) => ({
        ...session,
        agentProfileSnapshot: {
          id: "profile-codex",
          model: "gpt-5",
          mode: "agent",
          auto_approve: false,
          dangerously_skip_permissions: false,
          cli_passthrough: false,
        },
      }),
      error: /snapshot fields are incomplete or unsupported/,
    },
    {
      name: "profile snapshot config",
      mutate: (session) => ({
        ...session,
        agentProfileSnapshot: {
          ...session.agentProfileSnapshot,
          config_options: { approval_policy: "never" },
        },
      }),
      error: /snapshot config_options is unsafe/,
    },
  ];

  for (const item of cases) {
    await t.test(item.name, async () => {
      const { directory, kernel, client, coordinator } = fixture();
      try {
        const proposalId = `PROP-BIND-${item.name.replaceAll(" ", "-")}`;
        kernel.publishContext(proposalId, manifest(proposalId));
        const run = kernel.startRun(proposalId, "codex");
        client.session = item.mutate(runningSession());

        await assert.rejects(
          () => coordinator.launch(m1LaunchInput(run)),
          item.error,
        );
        assert.equal(client.cancelCalls, 1);
        assert.equal(client.stopCalls, 1);
        assert.equal(outputCount(directory), 0);
      } finally {
        kernel.close();
        rmSync(directory, { force: true, recursive: true });
      }
    });
  }
});

test("a negotiated profile with the wrong model is rejected before task creation", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-MODEL", manifest("PROP-MODEL"));
    const run = kernel.startRun("PROP-MODEL", {
      adapterId: "kandev",
      tool: "codex",
      model: "gpt-5.1",
    });

    await assert.rejects(
      () => coordinator.launch(m1LaunchInput(run)),
      /negotiated profile model must match exactly/,
    );
    assert.equal(client.createTaskCalls, 0);
    assert.equal(client.cancelCalls, 0);
    assert.equal(outputCount(directory), 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("M1 rejects an authoritative Task repository projection that differs from the request", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-TASK-REPOSITORY", manifest(
      "PROP-TASK-REPOSITORY",
    ));
    const run = kernel.startRun("PROP-TASK-REPOSITORY", "codex");
    client.authoritativeRepositoryId = "repository-authoritative-other";

    await assert.rejects(
      () => coordinator.launch(m1LaunchInput(run, {
        repositories: [{
          repositoryId: "repository-requested",
          localPath: SOURCE_REPOSITORY_PATH,
        }],
      })),
      /authoritative Task repository ID does not match/,
    );
    assert.equal(client.launchInputs.length, 0);
    assert.equal(outputCount(directory), 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("M1 verifies authoritative Task content and Run identity metadata", async (t) => {
  const cases = [
    {
      name: "description",
      mutate: (task: KandevTask): KandevTask => ({
        ...task,
        description: "workflow replaced the pinned prompt",
      }),
      error: /Task content does not match/,
    },
    {
      name: "metadata",
      mutate: (task: KandevTask): KandevTask => ({
        ...task,
        metadata: {
          ...task.metadata,
          gamestudioflow: {
            protocol_version: "1.0",
            proposal_id: "PROP-OTHER",
            run_id: "RUN-OTHER",
            context_revision: 999,
            context_digest: sha256Digest("other"),
          },
        },
      }),
      error: /Task metadata does not match/,
    },
  ] as const;

  for (const item of cases) {
    await t.test(item.name, async () => {
      const { directory, kernel, client, coordinator } = fixture();
      try {
        const proposalId = `PROP-TASK-${item.name.toUpperCase()}`;
        kernel.publishContext(proposalId, manifest(proposalId));
        const run = kernel.startRun(proposalId, "codex");
        client.getTaskMutator = item.mutate;

        await assert.rejects(
          () => coordinator.launch(m1LaunchInput(run)),
          item.error,
        );
        assert.equal(client.launchInputs.length, 0);
      } finally {
        kernel.close();
        rmSync(directory, { force: true, recursive: true });
      }
    });
  }
});

test("M1 detects and stops a workflow-triggered Session before explicit prepare", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-AUTO-START-WORKFLOW", manifest(
      "PROP-AUTO-START-WORKFLOW",
    ));
    const run = kernel.startRun("PROP-AUTO-START-WORKFLOW", "codex");
    client.taskSessionIdOnCreate = "session-1";
    client.taskAgentExecutionIdOnCreate = "execution-1";

    await assert.rejects(
      () => coordinator.launch(m1LaunchInput(run)),
      /workflow started a Session before M1 prepare/,
    );
    assert.equal(client.launchInputs.length, 0);
    assert.equal(client.cancelCalls, 1);
    assert.equal(client.stopCalls, 1);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("M1 rejects an already-bound Run before creating another task", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-RELAUNCH", manifest("PROP-RELAUNCH"));
    const run = kernel.startRun("PROP-RELAUNCH", "codex");
    await coordinator.launch(m1LaunchInput(run));
    assert.equal(client.createTaskCalls, 1);

    await assert.rejects(
      () => coordinator.launch(m1LaunchInput(run)),
      /already bound to Kandev Session/,
    );
    assert.equal(client.createTaskCalls, 1);
    assert.equal(client.cancelCalls, 0);
    assert.equal(outputCount(directory), 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("every reconcile revalidates immutable Session configuration and worktree identity", async (t) => {
  const cases: readonly {
    readonly name: string;
    readonly mutate: (session: KandevSessionSnapshot) => KandevSessionSnapshot;
    readonly error: RegExp;
  }[] = [
    {
      name: "executor drift",
      mutate: (session) => ({ ...session, executorId: "exec-local" }),
      error: /Session executor does not match/,
    },
    {
      name: "worktree drift",
      mutate: (session) => ({
        ...session,
        worktreeBranch: "kandev/other-task",
        worktrees: session.worktrees.map((worktree) => ({
          ...worktree,
          worktreeBranch: "kandev/other-task",
        })),
      }),
      error: /worktree binding changed/,
    },
    {
      name: "missing agent execution",
      mutate: (session) => {
        const {
          agentExecutionId: _agentExecutionId,
          ...withoutAgentExecution
        } = session;
        return withoutAgentExecution;
      },
      error: /agent execution ID is missing or changed/,
    },
  ];

  for (const item of cases) {
    await t.test(item.name, async () => {
      const { directory, kernel, client, coordinator } = fixture();
      try {
        const proposalId = `PROP-DRIFT-${item.name.replaceAll(" ", "-")}`;
        kernel.publishContext(proposalId, manifest(proposalId));
        const run = kernel.startRun(proposalId, "codex");
        await coordinator.launch(m1LaunchInput(run));
        const originalWorktrees = kernel.execution(run.runId).worktrees;
        client.session = item.mutate(client.session);

        await assert.rejects(
          () => coordinator.reconcile(run.runId),
          item.error,
        );
        assert.deepEqual(
          kernel.execution(run.runId).worktrees,
          originalWorktrees,
        );
        assert.equal(kernel.execution(run.runId).state, "FAILED");
        assert.equal(client.cancelCalls, 1);
        assert.equal(client.stopCalls, 1);
        assert.equal(outputCount(directory), 0);
      } finally {
        kernel.close();
        rmSync(directory, { force: true, recursive: true });
      }
    });
  }
});

test("authoritative drift keeps Promotion Gate on HOLD after output, evidence, and approval", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-FAIL-CLOSED-GATE", manifest(
      "PROP-FAIL-CLOSED-GATE",
    ));
    const run = kernel.startRun("PROP-FAIL-CLOSED-GATE", "codex");
    await coordinator.launch(m1LaunchInput(run));
    client.session = runningSession(
      "WAITING_FOR_INPUT",
      "2026-07-28T12:00:04.000Z",
    );
    client.turn = runningTurn("2026-07-28T12:00:03.000Z");
    await coordinator.collectCandidate(run);
    kernel.recordEvidence(run.runId, {
      kind: "tests",
      passed: true,
      uri: `inline://${run.runId}/tests`,
      content: "tests passed",
      producer: { kind: "ci", id: "m1-test-ci" },
    });
    kernel.approve(run.runId, {
      subjectId: "m1-reviewer",
      provider: "mattermost",
    });
    client.onCancelTurn = (current) => {
      current.extraTurns = [{
        ...runningTurn("2026-07-28T12:00:05.000Z"),
        id: "turn-created-by-completed-turn-cancel",
      }];
    };
    client.session = {
      ...client.session,
      worktreeBranch: "kandev/drifted-after-review",
      worktrees: client.session.worktrees.map((worktree) => ({
        ...worktree,
        worktreeBranch: "kandev/drifted-after-review",
      })),
    };

    await assert.rejects(
      () => coordinator.verifyPromotionFreshness(run.runId),
      /worktree binding changed/,
    );
    assert.equal(kernel.execution(run.runId).state, "FAILED");
    assert.equal(client.cancelCalls, 0);
    assert.equal(client.stopCalls, 2);
    assert.equal(client.extraTurns.length, 0);
    const decision = kernel.promote(run.runId, "fail-closed-after-review");
    assert.equal(decision.status, "hold");
    assert.deepEqual(decision.reasons, ["execution_failed"]);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("all post-launch setup failures force-stop the obtained Session", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-SUBSCRIBE", manifest("PROP-SUBSCRIBE"));
    const run = kernel.startRun("PROP-SUBSCRIBE", "codex");
    client.subscribeSessionError = new Error("subscription unavailable");

    await assert.rejects(
      () => coordinator.launch(m1LaunchInput(run)),
      /subscription unavailable/,
    );
    assert.equal(client.createTaskCalls, 1);
    assert.equal(client.cancelCalls, 1);
    assert.equal(client.stopCalls, 1);
    assert.equal(outputCount(directory), 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("an M1 Session fails closed if any second turn appears", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-TURN-DRIFT", manifest("PROP-TURN-DRIFT"));
    const run = kernel.startRun("PROP-TURN-DRIFT", "codex");
    await coordinator.launch(m1LaunchInput(run));
    client.extraTurns = [{
      ...runningTurn("2026-07-28T12:00:04.000Z"),
      id: "turn-2",
      startedAt: "2026-07-28T12:00:03.000Z",
      createdAt: "2026-07-28T12:00:03.000Z",
      updatedAt: "2026-07-28T12:00:04.000Z",
    }];

    await assert.rejects(
      () => coordinator.reconcile(run.runId),
      /exactly its one pinned target turn/,
    );
    assert.equal(client.cancelCalls, 1);
    assert.equal(client.stopCalls, 1);
    assert.equal(outputCount(directory), 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("authoritative turn and message pages must be complete and correctly bound", async (t) => {
  const cases: readonly {
    readonly name: string;
    readonly mutate: (client: FakeKandevClient) => void;
    readonly error: RegExp;
  }[] = [
    {
      name: "incomplete turns",
      mutate: (client) => {
        client.turnTotal = 2;
      },
      error: /incomplete turn page/,
    },
    {
      name: "incomplete messages",
      mutate: (client) => {
        client.messageTotal = 2;
      },
      error: /incomplete message page/,
    },
    {
      name: "truncated messages",
      mutate: (client) => {
        client.messageHasMore = true;
      },
      error: /truncated message page/,
    },
    {
      name: "cross-task message",
      mutate: (client) => {
        client.messages = [{
          ...pendingMessage("permission_request"),
          taskId: "task-other",
        }];
      },
      error: /message does not match the Session\/task binding/,
    },
  ];

  for (const item of cases) {
    await t.test(item.name, async () => {
      const { directory, kernel, client, coordinator } = fixture();
      try {
        const proposalId = `PROP-PAGE-${item.name.replaceAll(" ", "-")}`;
        kernel.publishContext(proposalId, manifest(proposalId));
        const run = kernel.startRun(proposalId, "codex");
        await coordinator.launch(m1LaunchInput(run));
        item.mutate(client);

        await assert.rejects(
          () => coordinator.reconcile(run.runId),
          item.error,
        );
        assert.equal(client.cancelCalls, 1);
        assert.equal(client.stopCalls, 1);
        assert.equal(outputCount(directory), 0);
      } finally {
        kernel.close();
        rmSync(directory, { force: true, recursive: true });
      }
    });
  }
});

test("every structured Kandev built-in tool source fails closed", async (t) => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly type: KandevMessage["type"];
    readonly metadata: NonNullable<KandevMessage["metadata"]>;
  }> = [
    {
      name: "direct plan mutation",
      type: "tool_execute",
      metadata: {
        status: "completed",
        tool_name: "mcp__kandev__create_task_plan_kandev",
      },
    },
    {
      name: "normalized read tool",
      type: "tool_read",
      metadata: {
        status: "completed",
        normalized: {
          kind: "generic",
          generic: {
            name: "mcp.kandev.get_task_plan_kandev",
          },
        },
      },
    },
    {
      name: "malformed qualified Kandev name",
      type: "tool_call",
      metadata: {
        status: "completed",
        normalized: {
          kind: "generic",
          generic: {
            name: "mcp.kandev.future_tool_without_suffix",
          },
        },
      },
    },
    {
      name: "permission action details",
      type: "permission_request",
      metadata: {
        status: "pending",
        action_type: "mcp_tool",
        action_details: {
          server: "kandev",
          tool: "show_walkthrough_kandev",
        },
      },
    },
    {
      name: "pinned persisted empty shell shape",
      type: "tool_execute",
      metadata: {
        normalized: {
          kind: "shell_exec",
          shell_exec: {
            command: "",
          },
        },
        status: "complete",
        title: "mcp.kandev.create_task_plan_kandev",
        tool_call_id: "call-pinned-real-shape",
      },
    },
  ];

  for (const item of cases) {
    await t.test(item.name, async () => {
      const { directory, kernel, client, coordinator } = fixture();
      try {
        const proposalId =
          `PROP-KANDEV-TOOL-${item.name.replaceAll(" ", "-")}`;
        kernel.publishContext(proposalId, manifest(proposalId));
        const run = kernel.startRun(proposalId, "codex");
        await coordinator.launch(m1LaunchInput(run));
        client.session = runningSession(
          "WAITING_FOR_INPUT",
          "2026-07-28T12:00:04.000Z",
        );
        client.turn = runningTurn("2026-07-28T12:00:03.000Z");
        client.messages = [{
          id: `tool-${item.name.replaceAll(" ", "-")}`,
          sessionId: "session-1",
          taskId: "task-1",
          turnId: "turn-1",
          authorType: "agent",
          type: item.type,
          content: item.name === "pinned persisted empty shell shape"
            ? "mcp.kandev.create_task_plan_kandev"
            : "structured tool record",
          requestsInput: false,
          createdAt: "2026-07-28T12:00:02.000Z",
          updatedAt: "2026-07-28T12:00:02.000Z",
          metadata: item.metadata,
        }];

        await assert.rejects(
          () => coordinator.reconcile(run.runId),
          /forbids Kandev built-in tool invocation/,
        );
        assert.equal(kernel.execution(run.runId).state, "FAILED");
        assert.equal(client.cancelCalls, 1);
        assert.equal(client.stopCalls, 1);
        assert.equal(outputCount(directory), 0);
      } finally {
        kernel.close();
        rmSync(directory, { force: true, recursive: true });
      }
    });
  }
});

test("the pinned persisted MCP tool and approved permission pair fails closed", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    const proposalId = "PROP-PINNED-MCP-PAIR";
    kernel.publishContext(proposalId, manifest(proposalId));
    const run = kernel.startRun(proposalId, "codex");
    await coordinator.launch(m1LaunchInput(run));
    client.session = runningSession(
      "WAITING_FOR_INPUT",
      "2026-07-28T12:00:04.000Z",
    );
    client.turn = runningTurn("2026-07-28T12:00:03.000Z");
    client.messages = [{
      id: "pinned-mcp-tool",
      sessionId: "session-1",
      taskId: "task-1",
      turnId: "turn-1",
      authorType: "agent",
      type: "tool_execute",
      content: "mcp.kandev.create_task_plan_kandev",
      requestsInput: false,
      createdAt: "2026-07-28T12:00:01.000Z",
      updatedAt: "2026-07-28T12:00:02.000Z",
      metadata: {
        normalized: {
          kind: "shell_exec",
          shell_exec: {
            command: "",
          },
        },
        status: "complete",
        title: "mcp.kandev.create_task_plan_kandev",
        tool_call_id: "call-pinned-pair",
      },
    }, {
      id: "pinned-mcp-permission",
      sessionId: "session-1",
      taskId: "task-1",
      turnId: "turn-1",
      authorType: "agent",
      type: "permission_request",
      content: "execute",
      requestsInput: false,
      createdAt: "2026-07-28T12:00:01.000Z",
      updatedAt: "2026-07-28T12:00:02.000Z",
      metadata: {
        action_details: null,
        action_type: "execute",
        options: [{
          kind: "allow_once",
          name: "Allow",
          option_id: "allow_once",
        }],
        pending_id: "pinned-pending-id",
        status: "approved",
        tool_call_id: "call-pinned-pair",
      },
    }];

    await assert.rejects(
      () => coordinator.reconcile(run.runId),
      /forbids Kandev built-in tool invocation: create_task_plan_kandev/,
    );
    assert.equal(kernel.execution(run.runId).state, "FAILED");
    assert.equal(client.cancelCalls, 1);
    assert.equal(client.stopCalls, 1);
    assert.equal(outputCount(directory), 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("an ambiguous empty shell tool execution fails closed", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    const proposalId = "PROP-AMBIGUOUS-TOOL";
    kernel.publishContext(proposalId, manifest(proposalId));
    const run = kernel.startRun(proposalId, "codex");
    await coordinator.launch(m1LaunchInput(run));
    client.session = runningSession(
      "WAITING_FOR_INPUT",
      "2026-07-28T12:00:04.000Z",
    );
    client.turn = runningTurn("2026-07-28T12:00:03.000Z");
    client.messages = [{
      id: "ambiguous-tool-1",
      sessionId: "session-1",
      taskId: "task-1",
      turnId: "turn-1",
      authorType: "agent",
      type: "tool_execute",
      content: "opaque execution",
      requestsInput: false,
      createdAt: "2026-07-28T12:00:02.000Z",
      updatedAt: "2026-07-28T12:00:02.000Z",
      metadata: {
        normalized: {
          kind: "shell_exec",
          shell_exec: {
            command: "",
          },
        },
        status: "complete",
        title: "opaque execution",
        tool_call_id: "call-ambiguous",
      },
    }];

    await assert.rejects(
      () => coordinator.reconcile(run.runId),
      /cannot prove an empty Kandev shell execution is repository-local/,
    );
    assert.equal(kernel.execution(run.runId).state, "FAILED");
    assert.equal(client.cancelCalls, 1);
    assert.equal(client.stopCalls, 1);
    assert.equal(outputCount(directory), 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("a vague tool_name cannot make an empty shell execution auditable", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    const proposalId = "PROP-VAGUE-TOOL-NAME";
    kernel.publishContext(proposalId, manifest(proposalId));
    const run = kernel.startRun(proposalId, "codex");
    await coordinator.launch(m1LaunchInput(run));
    client.session = runningSession(
      "WAITING_FOR_INPUT",
      "2026-07-28T12:00:04.000Z",
    );
    client.turn = runningTurn("2026-07-28T12:00:03.000Z");
    client.messages = [{
      id: "vague-tool-name-1",
      sessionId: "session-1",
      taskId: "task-1",
      turnId: "turn-1",
      authorType: "agent",
      type: "tool_execute",
      content: "opaque execution",
      requestsInput: false,
      createdAt: "2026-07-28T12:00:02.000Z",
      updatedAt: "2026-07-28T12:00:02.000Z",
      metadata: {
        normalized: {
          kind: "shell_exec",
          shell_exec: {
            command: "",
          },
        },
        status: "complete",
        title: "opaque execution",
        tool_call_id: "call-vague-tool-name",
        tool_name: "execute",
      },
    }];

    await assert.rejects(
      () => coordinator.reconcile(run.runId),
      /cannot prove an empty Kandev shell execution is repository-local/,
    );
    assert.equal(kernel.execution(run.runId).state, "FAILED");
    assert.equal(client.cancelCalls, 1);
    assert.equal(client.stopCalls, 1);
    assert.equal(outputCount(directory), 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("an opaque generic tool call fails closed", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    const proposalId = "PROP-OPAQUE-TOOL-CALL";
    kernel.publishContext(proposalId, manifest(proposalId));
    const run = kernel.startRun(proposalId, "codex");
    await coordinator.launch(m1LaunchInput(run));
    client.session = runningSession(
      "WAITING_FOR_INPUT",
      "2026-07-28T12:00:04.000Z",
    );
    client.turn = runningTurn("2026-07-28T12:00:03.000Z");
    client.messages = [{
      id: "opaque-tool-call-1",
      sessionId: "session-1",
      taskId: "task-1",
      turnId: "turn-1",
      authorType: "agent",
      type: "tool_call",
      content: "opaque tool",
      requestsInput: false,
      createdAt: "2026-07-28T12:00:02.000Z",
      updatedAt: "2026-07-28T12:00:02.000Z",
      metadata: {
        status: "completed",
        title: "opaque tool",
        tool_call_id: "call-opaque-tool",
      },
    }];

    await assert.rejects(
      () => coordinator.reconcile(run.runId),
      /cannot prove the identity of a Kandev tool_call record/,
    );
    assert.equal(kernel.execution(run.runId).state, "FAILED");
    assert.equal(client.cancelCalls, 1);
    assert.equal(client.stopCalls, 1);
    assert.equal(outputCount(directory), 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("a terminal non-Kandev coding tool record remains candidate-eligible", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    const proposalId = "PROP-CODING-TOOL";
    kernel.publishContext(proposalId, manifest(proposalId));
    const run = kernel.startRun(proposalId, "codex");
    await coordinator.launch(m1LaunchInput(run));
    client.session = runningSession(
      "WAITING_FOR_INPUT",
      "2026-07-28T12:00:04.000Z",
    );
    client.turn = runningTurn("2026-07-28T12:00:03.000Z");
    client.messages = [{
      id: "coding-tool-1",
      sessionId: "session-1",
      taskId: "task-1",
      turnId: "turn-1",
      authorType: "agent",
      type: "tool_execute",
      content: "npm test",
      requestsInput: false,
      createdAt: "2026-07-28T12:00:02.000Z",
      updatedAt: "2026-07-28T12:00:02.000Z",
      metadata: {
        normalized: {
          kind: "shell_exec",
          shell_exec: {
            command: "npm test",
          },
        },
        status: "completed",
        title: "npm test",
        tool_call_id: "call-coding-tool",
      },
    }];

    const execution = await coordinator.reconcile(run.runId);
    assert.equal(execution.state, "CANDIDATE_READY");
    assert.equal(client.cancelCalls, 0);
    assert.equal(client.stopCalls, 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("candidate collection rejects a changed authoritative fingerprint", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-FINGERPRINT", manifest("PROP-FINGERPRINT"));
    const run = kernel.startRun("PROP-FINGERPRINT", "codex");
    await coordinator.launch(m1LaunchInput(run));
    client.session = runningSession(
      "WAITING_FOR_INPUT",
      "2026-07-28T12:00:03.000Z",
    );
    client.turn = runningTurn("2026-07-28T12:00:03.000Z");
    client.onCumulativeDiff = () => {
      client.session = {
        ...client.session,
        updatedAt: "2026-07-28T12:00:04.000Z",
      };
    };

    await assert.rejects(
      () => coordinator.collectCandidate(run),
      /candidate or local worktree changed/,
    );
    assert.equal(client.cancelCalls, 0);
    assert.equal(client.stopCalls, 1);
    assert.equal(outputCount(directory), 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("candidate diff must retain the frozen Git base commit", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-DIFF-BASE", manifest("PROP-DIFF-BASE"));
    const run = kernel.startRun("PROP-DIFF-BASE", "codex");
    await coordinator.launch(m1LaunchInput(run));
    client.session = runningSession(
      "WAITING_FOR_INPUT",
      "2026-07-28T12:00:03.000Z",
    );
    client.turn = runningTurn("2026-07-28T12:00:03.000Z");
    client.diffBaseCommit =
      "cccccccccccccccccccccccccccccccccccccccc";

    await assert.rejects(
      () => coordinator.collectCandidate(run),
      /diff base does not match the frozen Context/,
    );
    assert.equal(client.cancelCalls, 0);
    assert.equal(client.stopCalls, 1);
    assert.equal(outputCount(directory), 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("M1 derives one full lowercase Git object ID before task creation", async (t) => {
  const invalidRevisions: readonly (string | undefined)[] = [
    undefined,
    "ABCDEF0123456789ABCDEF0123456789ABCDEF01",
    "abc123",
  ];
  for (const revision of invalidRevisions) {
    await t.test(revision ?? "missing source", async () => {
      const { directory, kernel, client, coordinator } = fixture();
      try {
        const proposalId = `PROP-SOURCE-${revision ?? "missing"}`;
        const context = manifest(proposalId);
        kernel.publishContext(proposalId, {
          ...context,
          inputs: {
            planning: context.inputs.planning ?? [],
            ...(revision === undefined
              ? {}
              : {
                source: [{
                  kind: "source/git-tree",
                  revision,
                  uri: `git://game@${revision}`,
                  digest: sha256Digest("invalid source"),
                }],
              }),
          },
        });
        const run = kernel.startRun(proposalId, "codex");

        await assert.rejects(
          () => coordinator.launch(m1LaunchInput(run)),
          revision === undefined
            ? /exactly one source\/git-tree/
            : /full lowercase Git object ID/,
        );
        assert.equal(client.createTaskCalls, 0);
        assert.equal(outputCount(directory), 0);
      } finally {
        kernel.close();
        rmSync(directory, { force: true, recursive: true });
      }
    });
  }
});

test("persisted launch deadline bounds a later wait and prevents output", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-PERSISTED-DEADLINE", manifest(
      "PROP-PERSISTED-DEADLINE",
    ));
    const run = kernel.startRun("PROP-PERSISTED-DEADLINE", "codex");
    await coordinator.launch(m1LaunchInput(run, {
      deadlineAt: new Date(Date.now() + 300).toISOString(),
    }));
    await new Promise((resolve) => setTimeout(resolve, 300));

    await assert.rejects(
      () => coordinator.waitForCandidate(run, { timeoutMs: 10_000 }),
      KandevRunDeadlineExceededError,
    );
    assert.equal(client.cancelCalls, 1);
    assert.equal(client.stopCalls, 1);
    assert.equal(kernel.execution(run.runId).state, "CANCELLED");
    assert.equal(outputCount(directory), 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("Kernel rejects candidate persistence that crosses the final output deadline", async () => {
  const { directory, kernel, client, coordinator } = fixture({
    artifactStoreFactory: (artifactDirectory) =>
      new SlowFirstPutArtifactStore(artifactDirectory, 650),
  });
  try {
    kernel.publishContext("PROP-OUTPUT-CAS-DEADLINE", manifest(
      "PROP-OUTPUT-CAS-DEADLINE",
    ));
    const run = kernel.startRun("PROP-OUTPUT-CAS-DEADLINE", "codex");
    await coordinator.launch(m1LaunchInput(run, {
      deadlineAt: new Date(Date.now() + 500).toISOString(),
    }));
    client.session = runningSession(
      "WAITING_FOR_INPUT",
      "2026-07-28T12:00:04.000Z",
    );
    client.turn = runningTurn("2026-07-28T12:00:03.000Z");

    await assert.rejects(
      () => coordinator.collectCandidate(run),
      KandevRunDeadlineExceededError,
    );
    assert.equal(outputCount(directory), 0);
    assert.equal(kernel.execution(run.runId).state, "CANCELLED");
    assert.equal(
      kernel.promote(run.runId, "deadline-cas-hold").reasons[0],
      "execution_cancelled",
    );
    assert.equal(client.cancelCalls, 0);
    assert.equal(client.stopCalls, 1);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("launch readiness polls through an incomplete authoritative Session and zero turns", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-ASYNC-READY", manifest("PROP-ASYNC-READY"));
    const run = kernel.startRun("PROP-ASYNC-READY", "codex");
    const {
      agentProfileId: _agentProfileId,
      executorId: _executorId,
      executorProfileId: _executorProfileId,
      baseCommitSha: _baseCommitSha,
      agentExecutionId: _agentExecutionId,
      agentProfileSnapshot: _agentProfileSnapshot,
      worktreeId: _worktreeId,
      worktreePath: _worktreePath,
      worktreeBranch: _worktreeBranch,
      ...initial
    } = runningSession();
    const incomplete = preparedSession({ ...initial, worktrees: [] });
    const prepared = preparedSession(runningSession());
    client.sessionSnapshots = [
      incomplete,
      prepared,
      runningSession(),
    ];
    client.turnSnapshots = [[], [], [runningTurn()]];
    client.taskSessionSnapshots = [
      [],
      [incomplete],
      [prepared],
      [runningSession()],
    ];

    const launched = await coordinator.launch(m1LaunchInput(run));

    assert.equal(launched.execution.externalSessionId, "session-1");
    assert.equal(client.getSessionCalls, 4);
    assert.equal(client.cancelCalls, 0);
    assert.equal(client.stopCalls, 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("started readiness waits through the real ACP model convergence order", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-ASYNC-MODEL", manifest("PROP-ASYNC-MODEL"));
    const run = kernel.startRun("PROP-ASYNC-MODEL", "codex");
    const expected = runningSession();
    const turnBeforeNegotiation = {
      ...expected,
      metadata: {},
    };
    const providerDefault = {
      ...expected,
      agentProfileSnapshot: {
        ...expected.agentProfileSnapshot,
        model: "provider-default-model",
      },
      metadata: negotiatedRuntimeMetadata(
        "provider-default-model",
        "provider-default-model",
        ["gpt-5"],
      ),
    };
    client.sessionSnapshots = [
      preparedSession(expected),
      turnBeforeNegotiation,
      providerDefault,
      expected,
    ];
    client.turnSnapshots = [
      [],
      [runningTurn()],
      [runningTurn()],
      [runningTurn()],
      [runningTurn()],
    ];

    const launched = await coordinator.launch(m1LaunchInput(run));

    assert.equal(launched.execution.externalSessionId, "session-1");
    assert.equal(client.getSessionCalls, 5);
    assert.equal(client.cancelCalls, 0);
    assert.equal(client.stopCalls, 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("a permanent started-session model mismatch times out fail closed", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext(
      "PROP-ASYNC-MODEL-TIMEOUT",
      manifest("PROP-ASYNC-MODEL-TIMEOUT"),
    );
    const run = kernel.startRun("PROP-ASYNC-MODEL-TIMEOUT", "codex");
    const expected = runningSession();
    client.session = {
      ...expected,
      agentProfileSnapshot: {
        ...expected.agentProfileSnapshot,
        model: "provider-default-model",
      },
      metadata: negotiatedRuntimeMetadata(
        "provider-default-model",
        "provider-default-model",
        ["gpt-5"],
      ),
    };
    client.sessionSnapshots = [preparedSession(expected)];
    client.turnSnapshots = [[]];

    await assert.rejects(
      () => coordinator.launch(m1LaunchInput(run, {
        deadlineAt: new Date(Date.now() + 25).toISOString(),
      })),
      /launch readiness timed out/,
    );
    assert.equal(kernel.execution(run.runId).state, "FAILED");
    assert.equal(client.cancelCalls, 1);
    assert.equal(client.stopCalls, 1);
    assert.equal(outputCount(directory), 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("prepared readiness still rejects a non-empty model mismatch immediately", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext(
      "PROP-PREPARED-MODEL-MISMATCH",
      manifest("PROP-PREPARED-MODEL-MISMATCH"),
    );
    const run = kernel.startRun("PROP-PREPARED-MODEL-MISMATCH", "codex");
    const expected = runningSession();
    client.sessionSnapshots = [preparedSession({
      ...expected,
      agentProfileSnapshot: {
        ...expected.agentProfileSnapshot,
        model: "unexpected-prepared-model",
      },
    })];
    client.turnSnapshots = [[]];

    await assert.rejects(
      () => coordinator.launch(m1LaunchInput(run)),
      /agent profile snapshot model is unsafe or mismatched/,
    );
    assert.equal(client.getSessionCalls, 1);
    assert.equal(client.cancelCalls, 1);
    assert.equal(client.stopCalls, 1);
    assert.equal(outputCount(directory), 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("post-start profile model projection does not replace runtime attestation", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext(
      "PROP-PROFILE-MODEL-PROJECTION",
      manifest("PROP-PROFILE-MODEL-PROJECTION"),
    );
    const run = kernel.startRun("PROP-PROFILE-MODEL-PROJECTION", "codex");
    await coordinator.launch(m1LaunchInput(run));
    client.session = {
      ...client.session,
      agentProfileSnapshot: {
        ...client.session.agentProfileSnapshot,
        model: "provider-default-model",
      },
    };

    const reconciled = await coordinator.reconcile(run.runId);

    assert.equal(reconciled.state, "RUNNING");
    assert.equal(client.cancelCalls, 0);
    assert.equal(client.stopCalls, 0);
    assert.equal(outputCount(directory), 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("post-start provider runtime drift fails closed despite the intent snapshot", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext(
      "PROP-PROVIDER-RUNTIME-DRIFT",
      manifest("PROP-PROVIDER-RUNTIME-DRIFT"),
    );
    const run = kernel.startRun("PROP-PROVIDER-RUNTIME-DRIFT", "codex");
    await coordinator.launch(m1LaunchInput(run));
    client.session = {
      ...client.session,
      metadata: negotiatedRuntimeMetadata(
        "provider-default-model",
        "provider-default-model",
        ["gpt-5"],
      ),
    };

    await assert.rejects(
      () => coordinator.reconcile(run.runId),
      /provider runtime has not converged/,
    );
    assert.equal(kernel.execution(run.runId).state, "FAILED");
    assert.equal(client.cancelCalls, 1);
    assert.equal(client.stopCalls, 1);
    assert.equal(outputCount(directory), 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("launch readiness fails immediately on a non-empty authoritative mismatch", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-ASYNC-MISMATCH", manifest(
      "PROP-ASYNC-MISMATCH",
    ));
    const run = kernel.startRun("PROP-ASYNC-MISMATCH", "codex");
    const mismatch = preparedSession({
      ...runningSession(),
      baseCommitSha: "cccccccccccccccccccccccccccccccccccccccc",
    });
    client.sessionSnapshots = [mismatch, runningSession()];

    await assert.rejects(
      () => coordinator.launch(m1LaunchInput(run)),
      /base commit does not match/,
    );
    assert.equal(client.getSessionCalls, 1);
    assert.equal(client.cancelCalls, 1);
    assert.equal(client.stopCalls, 1);
    assert.equal(outputCount(directory), 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("launch readiness expiry cancels and force-stops an incomplete Session", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-ASYNC-TIMEOUT", manifest(
      "PROP-ASYNC-TIMEOUT",
    ));
    const run = kernel.startRun("PROP-ASYNC-TIMEOUT", "codex");
    const {
      baseCommitSha: _baseCommitSha,
      worktreeId: _worktreeId,
      worktreePath: _worktreePath,
      worktreeBranch: _worktreeBranch,
      ...initial
    } = runningSession();
    client.session = { ...initial, worktrees: [] };
    client.turnSnapshots = [[], []];

    await assert.rejects(
      () => coordinator.launch(m1LaunchInput(run, {
        deadlineAt: new Date(Date.now() + 25).toISOString(),
      })),
      /launch readiness timed out/,
    );
    assert.equal(client.cancelCalls, 1);
    assert.equal(client.stopCalls, 1);
    assert.equal(outputCount(directory), 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("unknown-result and missing-ID launches recover task Sessions", async (t) => {
  for (const mode of ["throw", "missing-id"] as const) {
    await t.test(mode, async () => {
      const { directory, kernel, client, coordinator } = fixture();
      try {
        const proposalId = `PROP-UNKNOWN-${mode}`;
        kernel.publishContext(proposalId, manifest(proposalId));
        const run = kernel.startRun(proposalId, "codex");
        if (mode === "throw") {
          client.launchSessionError = new Error("launch response timed out");
        } else {
          client.omitLaunchSessionId = true;
        }

        await assert.rejects(
          () => coordinator.launch(m1LaunchInput(run)),
          mode === "throw"
            ? /launch response timed out/
            : /omitted session_id/,
        );
        assert.equal(client.cancelCalls, 1);
        assert.equal(client.stopCalls, 1);
        assert.equal(outputCount(directory), 0);
      } finally {
        kernel.close();
        rmSync(directory, { force: true, recursive: true });
      }
    });
  }
});

test("every thrown start_created result is fenced through the backend window", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-UNKNOWN-START", manifest(
      "PROP-UNKNOWN-START",
    ));
    const run = kernel.startRun("PROP-UNKNOWN-START", "codex");
    client.startCreatedSessionError = new Error(
      "start_created response timed out",
    );

    await assert.rejects(
      () => coordinator.launch(m1LaunchInput(run)),
      /start_created response timed out/,
    );
    assert.deepEqual(
      client.launchInputs.map((launch) => launch.intent),
      ["prepare", "start_created"],
    );
    assert.ok(client.cancelCalls >= 96);
    assert.ok(client.stopCalls >= 96);
    assert.ok(client.listTaskSessionsCalls >= 96);
    assert.ok(client.getSessionCalls >= 2);
    assert.equal(kernel.execution(run.runId).state, "FAILED");
    assert.equal(kernel.execution(run.runId).externalTurnId, undefined);
    assert.equal(outputCount(directory), 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("M1 rejects unsafe MCP, executor, or Workflow configuration before Task creation", async (t) => {
  const cases = [
    {
      name: "agent MCP server",
      configure: (client: FakeKandevClient) => {
        client.agentMcpServers = {
          shell: {
            name: "shell",
            type: "stdio",
            hasCommand: true,
            argumentCount: 0,
            environmentKeys: [],
            hasUrl: false,
            headerNames: [],
            hasMeta: false,
            hasExtra: false,
          },
        };
      },
      error: /no configured MCP servers/,
    },
    {
      name: "agent MCP metadata",
      configure: (client: FakeKandevClient) => {
        client.agentMcpMeta = { injected: true };
      },
      error: /no configured MCP servers/,
    },
    {
      name: "executor config",
      configure: (client: FakeKandevClient) => {
        client.executorProfileConfig = { custom: "value" };
      },
      error: /without MCP policy, scripts, or environment bindings/,
    },
    {
      name: "executor MCP policy",
      configure: (client: FakeKandevClient) => {
        client.executorProfileMcpPolicy = "{}";
      },
      error: /without MCP policy, scripts, or environment bindings/,
    },
    {
      name: "executor script",
      configure: (client: FakeKandevClient) => {
        client.executorProfilePrepareScript = "touch /tmp/unsafe";
      },
      error: /without MCP policy, scripts, or environment bindings/,
    },
    {
      name: "Workflow prompt",
      configure: (client: FakeKandevClient) => {
        client.workflowPrompt = "injected Workflow instruction";
      },
      error: /neutral Workflow step/,
    },
    {
      name: "Workflow profile",
      configure: (client: FakeKandevClient) => {
        client.workflowStepAgentProfileId = "profile-other";
      },
      error: /neutral Workflow step/,
    },
    {
      name: "Workflow event",
      configure: (client: FakeKandevClient) => {
        client.workflowOnEnterActions = [{
          type: "auto_start_agent",
          config: {},
        }];
      },
      error: /neutral Workflow step/,
    },
    {
      name: "Workflow auto advance",
      configure: (client: FakeKandevClient) => {
        client.workflowAutoAdvanceRequiresSignal = true;
      },
      error: /neutral Workflow step/,
    },
  ] as const;

  for (const item of cases) {
    await t.test(item.name, async () => {
      const { directory, kernel, client, coordinator } = fixture();
      try {
        const proposalId =
          `PROP-PREFLIGHT-${item.name.replaceAll(" ", "-")}`;
        kernel.publishContext(proposalId, manifest(proposalId));
        const run = kernel.startRun(proposalId, "codex");
        item.configure(client);

        await assert.rejects(
          () => coordinator.launch(m1LaunchInput(run)),
          item.error,
        );
        assert.equal(client.createTaskCalls, 0);
        assert.equal(client.launchInputs.length, 0);
      } finally {
        kernel.close();
        rmSync(directory, { force: true, recursive: true });
      }
    });
  }
});

test("M1 rejects Repository hooks and scripts before preparing a Session", async (t) => {
  const cases = [
    {
      name: "pull before worktree",
      configure: (client: FakeKandevClient) => {
        client.repositoryPullBeforeWorktree = true;
      },
      error: /Repository without pull/,
    },
    {
      name: "setup script",
      configure: (client: FakeKandevClient) => {
        client.repositorySetupScript = "npm install";
      },
      error: /Repository without pull/,
    },
    {
      name: "repository script",
      configure: (client: FakeKandevClient) => {
        client.repositoryScripts = [{
          id: "repository-script-1",
          repositoryId: "repository-1",
          name: "unsafe",
          command: "touch /tmp/unsafe",
          position: 0,
          createdAt: "2026-07-28T12:00:00.000Z",
          updatedAt: "2026-07-28T12:00:00.000Z",
        }];
      },
      error: /no configured scripts/,
    },
  ] as const;

  for (const item of cases) {
    await t.test(item.name, async () => {
      const { directory, kernel, client, coordinator } = fixture();
      try {
        const proposalId =
          `PROP-REPOSITORY-${item.name.replaceAll(" ", "-")}`;
        kernel.publishContext(proposalId, manifest(proposalId));
        const run = kernel.startRun(proposalId, "codex");
        item.configure(client);

        await assert.rejects(
          () => coordinator.launch(m1LaunchInput(run)),
          item.error,
        );
        assert.equal(client.createTaskCalls, 1);
        assert.equal(client.launchInputs.length, 0);
      } finally {
        kernel.close();
        rmSync(directory, { force: true, recursive: true });
      }
    });
  }
});

test("M1 refuses unsafe auto-approve and non-agent profiles before task creation", async (t) => {
  const cases = [
    {
      name: "auto approve",
      configure: (client: FakeKandevClient) => {
        client.profileAutoApprove = true;
      },
      error: /auto-approve disabled/,
    },
    {
      name: "full access",
      configure: (client: FakeKandevClient) => {
        client.profileMode = "agent-full-access";
      },
      error: /exact safe Codex agent mode/,
    },
    {
      name: "missing mode",
      configure: (client: FakeKandevClient) => {
        client.profileMode = undefined;
      },
      error: /exact safe Codex agent mode/,
    },
    {
      name: "config option",
      configure: (client: FakeKandevClient) => {
        client.profileConfigOptions = { approval_policy: "never" };
      },
      error: /without config options/,
    },
    {
      name: "enabled cli flag",
      configure: (client: FakeKandevClient) => {
        client.profileCliFlags = [{
          description: "unsafe",
          flag: "--dangerously-bypass-approvals-and-sandbox",
          enabled: true,
        }];
      },
      error: /without config options/,
    },
    {
      name: "environment binding",
      configure: (client: FakeKandevClient) => {
        client.profileEnvVars = [{
          key: "CODEX_CONFIG",
          source: "literal",
        }];
      },
      error: /without config options/,
    },
    {
      name: "command prefix",
      configure: (client: FakeKandevClient) => {
        client.profileCommandPrefix = "custom-wrapper";
      },
      error: /without config options/,
    },
  ] as const;

  for (const item of cases) {
    await t.test(item.name, async () => {
      const { directory, kernel, client, coordinator } = fixture();
      try {
        const proposalId = `PROP-PROFILE-${item.name.replaceAll(" ", "-")}`;
        kernel.publishContext(proposalId, manifest(proposalId));
        const run = kernel.startRun(proposalId, "codex");
        item.configure(client);

        await assert.rejects(
          () => coordinator.launch(m1LaunchInput(run)),
          item.error,
        );
        assert.equal(client.createTaskCalls, 0);
        assert.equal(outputCount(directory), 0);
      } finally {
        kernel.close();
        rmSync(directory, { force: true, recursive: true });
      }
    });
  }
});

test("a message bound to another turn fails closed even when it is pending", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-MESSAGE-TURN", manifest(
      "PROP-MESSAGE-TURN",
    ));
    const run = kernel.startRun("PROP-MESSAGE-TURN", "codex");
    await coordinator.launch(m1LaunchInput(run));
    client.session = runningSession(
      "WAITING_FOR_INPUT",
      "2026-07-28T12:00:04.000Z",
    );
    client.turn = runningTurn("2026-07-28T12:00:03.000Z");
    client.messages = [{
      ...pendingMessage("permission_request"),
      turnId: "turn-other",
    }];

    await assert.rejects(
      () => coordinator.reconcile(run.runId),
      /message does not match the pinned target turn/,
    );
    assert.equal(client.cancelCalls, 1);
    assert.equal(client.stopCalls, 1);
    assert.equal(outputCount(directory), 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("pinned prompt mutation or a second user message fails closed", async (t) => {
  const cases = [
    {
      name: "mutated prompt",
      configure: (client: FakeKandevClient) => {
        client.startedPrompt = "workflow injected a different prompt";
      },
      error: /does not match the pinned prompt/,
    },
    {
      name: "second user message",
      configure: (client: FakeKandevClient) => {
        client.messages = [{
          ...initialUserMessage("follow-up instruction"),
          id: "second-user-message",
          createdAt: "2026-07-28T12:00:02.000Z",
          updatedAt: "2026-07-28T12:00:02.000Z",
        }];
      },
      error: /exactly one initial user message/,
    },
  ] as const;

  for (const item of cases) {
    await t.test(item.name, async () => {
      const { directory, kernel, client, coordinator } = fixture();
      try {
        const proposalId = `PROP-PROMPT-${item.name.replaceAll(" ", "-")}`;
        kernel.publishContext(proposalId, manifest(proposalId));
        const run = kernel.startRun(proposalId, "codex");
        await coordinator.launch(m1LaunchInput(run));
        item.configure(client);

        await assert.rejects(
          () => coordinator.reconcile(run.runId),
          item.error,
        );
        assert.equal(kernel.execution(run.runId).state, "FAILED");
        assert.equal(client.cancelCalls, 1);
        assert.equal(client.stopCalls, 1);
      } finally {
        kernel.close();
        rmSync(directory, { force: true, recursive: true });
      }
    });
  }
});

test("launch rejects a dangerous authoritative agent profile snapshot", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-DANGEROUS-SNAPSHOT", manifest(
      "PROP-DANGEROUS-SNAPSHOT",
    ));
    const run = kernel.startRun("PROP-DANGEROUS-SNAPSHOT", "codex");
    client.session = {
      ...runningSession(),
      agentProfileSnapshot: {
        ...runningSession().agentProfileSnapshot,
        dangerously_skip_permissions: true,
      },
    };

    await assert.rejects(
      () => coordinator.launch(m1LaunchInput(run)),
      /dangerously_skip_permissions is unsafe or mismatched/,
    );
    assert.equal(client.cancelCalls, 1);
    assert.equal(client.stopCalls, 1);
    assert.equal(outputCount(directory), 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("start_created revalidates the effective profile snapshot after workflow overrides", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-WORKFLOW-OVERRIDE", manifest(
      "PROP-WORKFLOW-OVERRIDE",
    ));
    const run = kernel.startRun("PROP-WORKFLOW-OVERRIDE", "codex");
    client.sessionSnapshots = [
      preparedSession(runningSession()),
      {
        ...runningSession(),
        agentProfileId: "profile-overridden-by-workflow",
        agentProfileSnapshot: {
          ...runningSession().agentProfileSnapshot,
          id: "profile-overridden-by-workflow",
        },
      },
    ];
    client.turnSnapshots = [[], [runningTurn()]];

    await assert.rejects(
      () => coordinator.launch(m1LaunchInput(run)),
      /agent profile does not match/,
    );
    assert.equal(client.cancelCalls, 1);
    assert.equal(client.stopCalls, 1);
    assert.equal(kernel.execution(run.runId).state, "FAILED");
    assert.equal(kernel.execution(run.runId).externalTurnId, undefined);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("launch fails closed on invalid authoritative runtime snapshots", async (t) => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly configure: (client: FakeKandevClient) => void;
  }> = [
    {
      name: "missing snapshot",
      configure: (client) => {
        const { metadata: _metadata, ...turn } = runningTurn();
        client.turn = turn;
      },
    },
    {
      name: "model drift",
      configure: (client) => {
        client.turn = {
          ...runningTurn(),
          metadata: {
            runtime_config_snapshot: {
              model: "different-model",
              mode: "agent",
            },
          },
        };
      },
    },
    {
      name: "mode drift",
      configure: (client) => {
        client.turn = {
          ...runningTurn(),
          metadata: {
            runtime_config_snapshot: {
              model: "gpt-5",
              mode: "agent-full-access",
            },
          },
        };
      },
    },
    {
      name: "unknown snapshot field",
      configure: (client) => {
        client.turn = {
          ...runningTurn(),
          metadata: {
            runtime_config_snapshot: {
              model: "gpt-5",
              mode: "agent",
              temperature: "1",
            },
          },
        };
      },
    },
    {
      name: "duplicate turn config option",
      configure: (client) => {
        const duplicate = {
          id: "reasoning_effort",
          name: "Reasoning effort",
          value: "medium",
          value_name: "Medium",
        };
        client.turn = {
          ...runningTurn(),
          metadata: {
            runtime_config_snapshot: {
              model: "gpt-5",
              mode: "agent",
              config_baseline: { reasoning_effort: "medium" },
              config_options: [duplicate, duplicate],
            },
          },
        };
      },
    },
    {
      name: "unsupported ACP selector",
      configure: (client) => {
        const metadata = negotiatedRuntimeMetadata();
        const modelState = metadata.acp_model_state as Readonly<
          Record<string, JsonValue>
        >;
        const options = modelState.config_options as readonly JsonValue[];
        client.session = {
          ...client.session,
          metadata: {
            ...metadata,
            acp_model_state: {
              ...modelState,
              config_options: [...options, {
                type: "select",
                id: "unreviewed_selector",
                name: "Unreviewed selector",
                current_value: "enabled",
                category: "unknown",
                options: [{ value: "enabled", name: "Enabled" }],
              }],
            },
          },
        };
      },
    },
    {
      name: "Session override",
      configure: (client) => {
        client.session = {
          ...client.session,
          metadata: {
            runtime_config_overrides: { reasoning_effort: "high" },
          },
        };
      },
    },
  ];

  for (const [index, current] of cases.entries()) {
    await t.test(current.name, async () => {
      const { directory, kernel, client, coordinator } = fixture();
      try {
        const proposalId = `PROP-RUNTIME-INVALID-${index}`;
        kernel.publishContext(proposalId, manifest(proposalId));
        const run = kernel.startRun(proposalId, "codex");
        current.configure(client);
        await assert.rejects(
          () => coordinator.launch(m1LaunchInput(run)),
          /runtime|model|mode|config|unsupported|missing/i,
        );
        assert.equal(kernel.execution(run.runId).state, "FAILED");
        assert.equal(outputCount(directory), 0);
      } finally {
        kernel.close();
        rmSync(directory, { force: true, recursive: true });
      }
    });
  }
});

test("runtime attestation permits a write-once provider default model", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    const proposalId = "PROP-RUNTIME-EMPTY-DEFAULT";
    kernel.publishContext(proposalId, manifest(proposalId));
    const run = kernel.startRun(proposalId, "codex");
    client.turn = {
      ...runningTurn(),
      metadata: {
        runtime_config_snapshot: {
          model: "gpt-5",
          mode: "agent",
          config_baseline: { model: "provider-default-model" },
          config_options: [{
            id: "model",
            name: "Model",
            value: "gpt-5",
            value_name: "GPT-5",
          }],
        },
      },
    };
    await coordinator.launch(m1LaunchInput(run));
    assert.match(
      kernel.execution(run.runId).externalRuntimeDigest ?? "",
      /^sha256:[0-9a-f]{64}$/,
    );
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("reconcile rejects a valid-but-changed runtime snapshot after pinning", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    const proposalId = "PROP-RUNTIME-DRIFT";
    kernel.publishContext(proposalId, manifest(proposalId));
    const run = kernel.startRun(proposalId, "codex");
    await coordinator.launch(m1LaunchInput(run));
    client.turn = {
      ...client.turn,
      metadata: {
        runtime_config_snapshot: {
          model: "gpt-5",
          mode: "agent",
          config_baseline: { reasoning_effort: "medium" },
          config_options: [{
            id: "reasoning_effort",
            name: "Reasoning effort",
            value: "medium",
            value_name: "Medium",
          }],
        },
      },
    };
    await assert.rejects(
      () => coordinator.reconcile(run.runId),
      /runtime (?:snapshot|attestation) changed after launch/,
    );
    assert.equal(kernel.execution(run.runId).state, "FAILED");
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("control-plane profile drift before start_created prevents Agent start", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-PROFILE-TOCTOU", manifest(
      "PROP-PROFILE-TOCTOU",
    ));
    const run = kernel.startRun("PROP-PROFILE-TOCTOU", "codex");
    client.onNegotiate = (call, current) => {
      if (call === 2) current.profileCommandPrefix = "injected-wrapper";
    };

    await assert.rejects(
      () => coordinator.launch(m1LaunchInput(run)),
      /without config options/,
    );
    assert.deepEqual(
      client.launchInputs.map((launch) => launch.intent),
      [],
    );
    assert.throws(
      () => kernel.execution(run.runId),
      /Unknown execution/,
    );
    assert.equal(client.cancelCalls, 0);
    assert.equal(client.stopCalls, 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("every reconcile revalidates the live profile and MCP control plane", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-PROFILE-LIVE-DRIFT", manifest(
      "PROP-PROFILE-LIVE-DRIFT",
    ));
    const run = kernel.startRun("PROP-PROFILE-LIVE-DRIFT", "codex");
    await coordinator.launch(m1LaunchInput(run));
    client.profileEnvVars = [{
      key: "CODEX_CONFIG",
      source: "literal",
    }];

    await assert.rejects(
      () => coordinator.reconcile(run.runId),
      /without config options/,
    );
    assert.equal(kernel.execution(run.runId).state, "FAILED");
    assert.equal(client.cancelCalls, 1);
    assert.equal(client.stopCalls, 1);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});

test("reconcile rejects authoritative agent profile snapshot drift", async () => {
  const { directory, kernel, client, coordinator } = fixture();
  try {
    kernel.publishContext("PROP-SNAPSHOT-DRIFT", manifest(
      "PROP-SNAPSHOT-DRIFT",
    ));
    const run = kernel.startRun("PROP-SNAPSHOT-DRIFT", "codex");
    await coordinator.launch(m1LaunchInput(run));
    client.session = {
      ...client.session,
      agentProfileSnapshot: {
        ...client.session.agentProfileSnapshot,
        mode: "agent-full-access",
      },
    };

    await assert.rejects(
      () => coordinator.reconcile(run.runId),
      /snapshot mode is unsafe or mismatched/,
    );
    assert.equal(client.cancelCalls, 1);
    assert.equal(client.stopCalls, 1);
    assert.equal(outputCount(directory), 0);
  } finally {
    kernel.close();
    rmSync(directory, { force: true, recursive: true });
  }
});
