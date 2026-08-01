import {
  realpathSync,
} from "node:fs";
import path from "node:path";

import {
  canonicalJson,
  isSha256Digest,
  PROTOCOL_VERSION,
  sha256Digest,
  type ContextSnapshot,
  type JsonValue,
  type OutputEnvelope,
  type RunEnvelope,
  type Sha256Digest,
} from "@gamestudioflow/protocol";
import {
  OutputDeadlineExceededError,
  type BindExecutionInput,
  type ObserveExecutionInput,
  type ObserveExecutionReceipt,
  type PinExecutionTurnInput,
  type RecordOutputInput,
  type RunExecution,
  type RunExecutionState,
  type RunExecutionWorktree,
  type TerminalizeExecutionInput,
} from "@gamestudioflow/context-kernel";
import {
  type CreateTaskInput,
  type KandevAgentProfile,
  type KandevAgentProfileMcpConfig,
  type KandevClient,
  type KandevCumulativeDiff,
  type KandevExecutorProfile,
  type KandevMessage,
  type KandevRepository,
  type KandevRepositoryScriptPage,
  type KandevSessionSnapshot,
  type KandevTask,
  type KandevTaskSessionStatus,
  type KandevTaskRepositoryInput,
  type KandevTurn,
  type KandevWorkflowSnapshot,
  type LaunchSessionResult,
  type NegotiatedAgent,
  type NormalizedKandevEvent,
} from "@gamestudioflow/kandev-adapter";

import type {
  AgentRunExecutionPort,
  AgentRunOutcome,
  WaitForAgentRunOutcomeOptions,
} from "../../application/agent-runs/contracts.js";
import { ContentAddressedArtifactStore } from "../../application/agent-runs/artifact-store.js";
import {
  gitMetadataText,
  HostGitWorktreeInspector,
  IsolatedGitView,
  type AgentWorktreeInspector,
  type LocalWorktreeSnapshot,
} from "../../application/agent-runs/git-worktree.js";
import type { AgentWorkspaceBoundary } from "../../application/agent-runs/workspace-boundary.js";
import { buildPinnedRunPrompt } from "./prompt.js";
import { extractFinalAgentOutcome } from "./outcome.js";

const ADAPTER_ID = "kandev";
const WORKTREE_EXECUTOR_ID = "exec-worktree";
const FULL_GIT_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const LAUNCH_SETUP_TIMEOUT_MS = 30_000;
const LAUNCH_READINESS_POLL_MS = 100;
const RUNTIME_ATTESTATION_VERSION = "2";
const CANCELLATION_SETTLE_TIMEOUT_MS = 30_000;
const UNKNOWN_LAUNCH_SETTLE_MS = 2_000;
// Pinned Kandev can retain an accepted session.launch handler for up to 90s
// after the client loses its result. Keep stopping beyond that audited bound
// before declaring an unknown start fenced.
const UNKNOWN_START_FENCE_MS = 95_000;
const UNKNOWN_START_FENCE_POLL_MS = 1_000;
const KANDEV_SYSTEM_START = "<kandev-system>";
const KANDEV_SYSTEM_END = "</kandev-system>";
/**
 * SHA-256 of audited Kandev commit 5b2cd595's neutral task-mode
 * FormatKandevContextWithOptions output after prompts.Get applies TrimSpace
 * and the dynamic Task/Session IDs are replaced with `{task_id}` /
 * `{session_id}`. In particular, the audited bytes have no trailing newline.
 * This pins every hidden byte without copying Kandev's AGPL prompt template
 * into this Apache project.
 */
export const AUDITED_NEUTRAL_KANDEV_CONTEXT_DIGEST =
  "sha256:c7ccf2e3f56ff169842a06f2f65701ac28a7811242fb72d0601252af1df40485";
// The audited Kandev task MCP registers 29 built-in tools and every one uses
// this suffix. Some mutate other reachable Tasks; even nominally read-only
// tools can inject control-plane context that was not frozen into this Run.
// M1 therefore rejects the complete built-in surface instead of maintaining a
// mutation denylist that can silently miss a newly audited tool.
const KANDEV_BUILTIN_TOOL_SUFFIX = "_kandev";
const TOOL_RECORD_TYPES = new Set<KandevMessage["type"]>([
  "tool_call",
  "tool_edit",
  "tool_read",
  "tool_search",
  "tool_execute",
]);
const UNRESOLVED_MESSAGE_STATUSES = new Set([
  "",
  "pending",
  "running",
  "in_progress",
  "starting",
]);
const TERMINAL_MESSAGE_STATUSES = new Set([
  "complete",
  "completed",
  "error",
  "failed",
  "approved",
  "rejected",
  "denied",
  "expired",
  "answered",
  "cancelled",
  "exited",
]);

export interface CandidateKernelPort {
  run(runId: string): RunEnvelope;
  contextForRun(runId: string): ContextSnapshot;
  bindExecution(runId: string, input: BindExecutionInput): RunExecution;
  observeExecution(
    runId: string,
    input: ObserveExecutionInput,
  ): ObserveExecutionReceipt;
  execution(runId: string): RunExecution;
  outputForRun(runId: string): OutputEnvelope | undefined;
  terminalizeExecution(
    runId: string,
    input: TerminalizeExecutionInput,
  ): RunExecution;
  pinExecutionTurn(
    runId: string,
    input: PinExecutionTurnInput,
  ): RunExecution;
  recordOutputOnce(
    runId: string,
    input: RecordOutputInput,
  ): OutputEnvelope;
}

function assertAuthoritativeRun(
  kernel: CandidateKernelPort,
  supplied: RunEnvelope,
): RunEnvelope {
  const authoritative = kernel.run(supplied.runId);
  if (canonicalJson(authoritative) !== canonicalJson(supplied)) {
    throw new Error("Supplied Run does not match the ContextKernel receipt");
  }
  return authoritative;
}

export type KandevCoordinatorClient = Pick<
  KandevClient,
  | "cancelTurn"
  | "connect"
  | "createTask"
  | "cumulativeDiff"
  | "getSession"
  | "getSessionMessages"
  | "getTaskSessionStatus"
  | "getSessionTurns"
  | "getAgentProfileMcpConfig"
  | "getExecutorProfile"
  | "getRepository"
  | "getTask"
  | "getWorkflowSnapshot"
  | "launchSession"
  | "listTaskSessions"
  | "listRepositoryScripts"
  | "negotiateAgent"
  | "onNotification"
  | "stopSession"
  | "subscribeSession"
  | "subscribeTask"
>;

export interface LaunchKandevRunInput {
  readonly run: RunEnvelope;
  readonly workspaceId: string;
  readonly workflowId: string;
  readonly workflowStepId: string;
  readonly title: string;
  readonly instruction: string;
  readonly repositories: readonly KandevTaskRepositoryInput[];
  readonly agentProfileId?: string;
  readonly executorId: string;
  readonly executorProfileId: string;
  readonly deadlineAt?: string;
}

export interface LaunchedKandevRun {
  readonly task: KandevTask;
  readonly launch: LaunchSessionResult;
  readonly agent: NegotiatedAgent;
  readonly execution: RunExecution;
}

export interface KandevRunCoordinatorOptions {
  /**
   * Digest of the neutral Kandev hidden task-mode prompt after replacing its
   * dynamic Task/Session IDs with the literal placeholders.
   */
  readonly neutralKandevContextDigest?: Sha256Digest;
  /**
   * Host-side Git reader. Production uses the real worktree inspector; tests
   * may inject a deterministic implementation without weakening runtime checks.
   */
  readonly worktreeInspector?: AgentWorktreeInspector;
  /**
   * Host filesystem boundary shared by the source repository and every
   * Kandev worktree. Production must supply the configured Agent Host root;
   * tests may inject a deterministic boundary for synthetic paths.
   */
  readonly workspaceBoundary: AgentWorkspaceBoundary;
  /** @internal deterministic clock used by the unknown-start fence tests. */
  readonly unknownStartFenceClock?: M1UnknownStartFenceClock;
}

export interface M1UnknownStartFenceClock {
  now(): number;
  sleep(delayMs: number): Promise<void>;
}

export class KandevRunDeadlineExceededError extends Error {
  constructor(runId: string) {
    super(`Kandev run deadline exceeded: ${runId}`);
    this.name = "KandevRunDeadlineExceededError";
  }
}

export class KandevRunTerminalError extends Error {
  readonly state: RunExecutionState;

  constructor(runId: string, state: "FAILED" | "CANCELLED") {
    super(`Kandev run entered ${state}: ${runId}`);
    this.name = "KandevRunTerminalError";
    this.state = state;
  }
}

function assertTimestamp(value: string, name: string): void {
  const timestamp = new Date(value);
  if (
    !Number.isFinite(timestamp.getTime()) ||
    timestamp.toISOString() !== value
  ) {
    throw new Error(`${name} must be a canonical RFC 3339 UTC timestamp`);
  }
}

function assertSafeNegotiatedAgent(
  negotiated: NegotiatedAgent,
): void {
  if (!negotiated.ready) {
    throw new Error(
      `Kandev agent is not runnable (${negotiated.status})`,
    );
  }
  if (negotiated.profile.cliPassthrough) {
    throw new Error("M1 requires a structured, non-passthrough agent profile");
  }
  if (negotiated.profile.autoApprove) {
    throw new Error("M1 requires an agent profile with auto-approve disabled");
  }
  if (
    Object.keys(negotiated.profile.configOptions).length > 0 ||
    negotiated.profile.cliFlags.some((flag) => flag.enabled) ||
    negotiated.profile.envVars.length > 0 ||
    negotiated.profile.commandPrefix !== ""
  ) {
    throw new Error(
      "M1 requires an agent profile without config options, enabled CLI flags, environment bindings, or a command prefix",
    );
  }
  if (
    negotiated.profile.mode !== "agent" ||
    negotiated.selectedMode !== "agent"
  ) {
    throw new Error("M1 requires the exact safe Codex agent mode");
  }
}

function profileForRun(
  run: RunEnvelope,
  negotiated: NegotiatedAgent,
  requestedId?: string,
): KandevAgentProfile {
  if (requestedId !== undefined && negotiated.profile.id !== requestedId) {
    throw new Error("Kandev negotiated a different agent profile");
  }
  assertSafeNegotiatedAgent(negotiated);
  if (
    run.agent.model !== undefined &&
    negotiated.profile.model !== run.agent.model
  ) {
    throw new Error(
      "M1 cannot apply a per-run model override; the negotiated profile model must match exactly",
    );
  }
  if (
    run.agent.profile !== undefined &&
    run.agent.profile !== negotiated.profile.id &&
    run.agent.profile !== negotiated.profile.name
  ) {
    throw new Error("Run agent profile does not match Kandev negotiation");
  }
  return negotiated.profile;
}

function assertSafeAgentMcpConfig(
  config: KandevAgentProfileMcpConfig,
  profileId: string,
): void {
  if (
    config.profileId !== profileId ||
    Object.keys(config.servers).length !== 0 ||
    Object.keys(config.meta ?? {}).length !== 0
  ) {
    throw new Error(
      "M1 requires the exact agent profile with no configured MCP servers",
    );
  }
}

function agentControlPlaneDigest(
  negotiated: NegotiatedAgent,
  mcpConfig: KandevAgentProfileMcpConfig,
): string {
  return sha256Digest({
    agent_id: negotiated.agentId,
    agent_name: negotiated.agentName,
    profile: {
      id: negotiated.profile.id,
      name: negotiated.profile.name,
      model: negotiated.profile.model,
      mode: negotiated.profile.mode ?? null,
      config_options: negotiated.profile.configOptions,
      auto_approve: negotiated.profile.autoApprove,
      cli_flags: negotiated.profile.cliFlags,
      env_vars: negotiated.profile.envVars,
      cli_passthrough: negotiated.profile.cliPassthrough,
      command_prefix: negotiated.profile.commandPrefix,
    },
    mcp_servers: mcpConfig.servers,
    mcp_meta: mcpConfig.meta ?? {},
  });
}

function assertNeutralWorkflowStep(
  snapshot: KandevWorkflowSnapshot,
  input: LaunchKandevRunInput,
): void {
  if (
    snapshot.workflow.id !== input.workflowId ||
    snapshot.workflow.workspaceId !== input.workspaceId
  ) {
    throw new Error(
      "Kandev Workflow does not match the requested workspace binding",
    );
  }
  if (nonEmpty(snapshot.workflow.agentProfileId)) {
    throw new Error(
      "M1 requires a neutral Workflow without an inherited agent profile",
    );
  }
  const matches = snapshot.steps.filter(
    (step) => step.id === input.workflowStepId,
  );
  const step = matches[0];
  if (
    matches.length !== 1 ||
    step === undefined ||
    step.workflowId !== input.workflowId
  ) {
    throw new Error(
      "Kandev Workflow does not contain exactly the requested step",
    );
  }
  const hasEvents = Object.values(step.events).some(
    (actions) => actions.length > 0,
  );
  if (
    step.prompt !== "" ||
    nonEmpty(step.agentProfileId) ||
    step.autoAdvanceRequiresSignal ||
    hasEvents
  ) {
    throw new Error(
      "M1 requires a neutral Workflow step without prompt, profile, auto-advance, or events",
    );
  }
}

function assertSafeExecutorProfile(
  profile: KandevExecutorProfile,
  input: LaunchKandevRunInput,
): void {
  if (
    profile.id !== input.executorProfileId ||
    profile.executorId !== input.executorId ||
    profile.executorType !== "worktree"
  ) {
    throw new Error(
      "M1 executor profile does not match the exact worktree executor",
    );
  }
  if (
    profile.mcpPolicy.trim() !== "" ||
    Object.keys(profile.config).length > 0 ||
    profile.prepareScript !== "" ||
    profile.cleanupScript !== "" ||
    profile.envVars.length > 0
  ) {
    throw new Error(
      "M1 requires a worktree executor profile without MCP policy, scripts, or environment bindings",
    );
  }
}

function assertSafeRepository(
  repository: KandevRepository,
  scripts: KandevRepositoryScriptPage,
  input: LaunchKandevRunInput,
  repositoryId: string,
  sourcePath: string,
): void {
  if (
    repository.id !== repositoryId ||
    repository.workspaceId !== input.workspaceId ||
    repository.sourceType !== "local" ||
    comparableWorktreePath(repository.localPath) !== sourcePath
  ) {
    throw new Error(
      "M1 authoritative Repository does not match the canonical local source",
    );
  }
  if (
    repository.provider !== "" ||
    repository.providerRepoId !== "" ||
    repository.providerHost !== "" ||
    repository.providerOwner !== "" ||
    repository.providerName !== "" ||
    repository.remoteUrl !== "" ||
    repository.pullBeforeWorktree ||
    repository.setupScript !== "" ||
    repository.cleanupScript !== "" ||
    repository.devScript !== "" ||
    repository.copyFiles !== ""
  ) {
    throw new Error(
      "M1 requires a Repository without pull, setup, cleanup, dev, or copy hooks",
    );
  }
  if (
    scripts.total !== scripts.scripts.length ||
    scripts.scripts.length !== 0
  ) {
    throw new Error(
      "M1 requires an authoritative Repository with no configured scripts",
    );
  }
}

function workflowControlPlaneProjection(
  snapshot: KandevWorkflowSnapshot,
): unknown {
  return {
    workflow: {
      id: snapshot.workflow.id,
      workspace_id: snapshot.workflow.workspaceId,
      agent_profile_id: snapshot.workflow.agentProfileId ?? null,
    },
    steps: snapshot.steps
      .map((step) => ({
        id: step.id,
        workflow_id: step.workflowId,
        position: step.position,
        prompt: step.prompt,
        agent_profile_id: step.agentProfileId ?? null,
        auto_advance_requires_signal: step.autoAdvanceRequiresSignal,
        events: step.events,
      }))
      .sort((left, right) => left.id.localeCompare(right.id)),
  };
}

function infrastructureControlPlaneDigest(
  executor: KandevExecutorProfile,
  workflow: KandevWorkflowSnapshot,
  repository: KandevRepository,
  scripts: KandevRepositoryScriptPage,
): string {
  return sha256Digest({
    executor: {
      id: executor.id,
      executor_id: executor.executorId,
      executor_type: executor.executorType,
      mcp_policy: executor.mcpPolicy,
      config: executor.config,
      prepare_script: executor.prepareScript,
      cleanup_script: executor.cleanupScript,
      env_vars: executor.envVars,
    },
    workflow: workflowControlPlaneProjection(workflow),
    repository: {
      id: repository.id,
      workspace_id: repository.workspaceId,
      source_type: repository.sourceType,
      local_path: repository.localPath,
      provider: repository.provider,
      provider_repo_id: repository.providerRepoId,
      provider_host: repository.providerHost,
      provider_owner: repository.providerOwner,
      provider_name: repository.providerName,
      remote_url: repository.remoteUrl,
      pull_before_worktree: repository.pullBeforeWorktree,
      setup_script: repository.setupScript,
      cleanup_script: repository.cleanupScript,
      dev_script: repository.devScript,
      copy_files: repository.copyFiles,
    },
    scripts: scripts.scripts
      .map((script) => ({
        id: script.id,
        repository_id: script.repositoryId,
        name: script.name,
        command: script.command,
        position: script.position,
      }))
      .sort((left, right) => left.id.localeCompare(right.id)),
    script_total: scripts.total,
  });
}

function taskControlPlaneDigest(task: KandevTask): string {
  return sha256Digest({
    id: task.id,
    workspace_id: task.workspaceId,
    workflow_id: task.workflowId ?? null,
    workflow_step_id: task.workflowStepId ?? null,
    title: task.title,
    description: task.description,
    metadata: task.metadata ?? null,
    repositories: task.repositories
      .map((repository) => ({
        id: repository.id,
        task_id: repository.taskId,
        repository_id: repository.repositoryId,
        base_branch: repository.baseBranch,
        checkout_branch: repository.checkoutBranch ?? null,
        position: repository.position,
        metadata: repository.metadata ?? null,
      }))
      .sort((left, right) => left.id.localeCompare(right.id)),
  });
}

function expectedBaseCommit(context: ContextSnapshot): string {
  const sourceRevisions = Object.values(context.manifest.inputs)
    .flat()
    .filter((input) => input.kind === "source/git-tree")
    .map((input) => input.revision);
  if (sourceRevisions.length !== 1) {
    throw new Error(
      "M1 requires exactly one source/git-tree revision in the frozen Context",
    );
  }
  const revision = sourceRevisions[0];
  if (typeof revision !== "string" || !FULL_GIT_OBJECT_ID.test(revision)) {
    throw new Error(
      "M1 source/git-tree revision must be a full lowercase Git object ID",
    );
  }
  return revision;
}

function taskMetadata(
  run: RunEnvelope,
): Readonly<Record<string, JsonValue>> {
  return {
    gamestudioflow: {
      protocol_version: PROTOCOL_VERSION,
      proposal_id: run.proposalId,
      run_id: run.runId,
      context_revision: run.baseContext.revision,
      context_digest: run.baseContext.digest,
    },
  };
}

function authoritativeTaskRepositoryId(
  task: KandevTask,
  input: LaunchKandevRunInput,
  prompt: string,
): string {
  if (
    task.workspaceId !== input.workspaceId ||
    task.workflowId !== input.workflowId ||
    task.workflowStepId !== input.workflowStepId
  ) {
    throw new Error(
      "Kandev authoritative Task does not match the requested workflow binding",
    );
  }
  if (task.title !== input.title || task.description !== prompt) {
    throw new Error(
      "Kandev authoritative Task content does not match the pinned M1 request",
    );
  }
  const expectedMetadata = taskMetadata(input.run).gamestudioflow;
  if (
    canonicalJson(task.metadata?.gamestudioflow ?? null) !==
      canonicalJson(expectedMetadata)
  ) {
    throw new Error(
      "Kandev authoritative Task metadata does not match the pinned Run identity",
    );
  }
  const repository = task.repositories[0];
  if (
    task.repositories.length !== 1 ||
    repository === undefined ||
    repository.taskId !== task.id ||
    !nonEmpty(repository.repositoryId)
  ) {
    throw new Error(
      "M1 authoritative Task must contain exactly one bound repository",
    );
  }
  const requested = input.repositories[0];
  if (requested === undefined) {
    throw new Error("M1 repository request is missing");
  }
  if (
    nonEmpty(requested.repositoryId) &&
    requested.repositoryId !== repository.repositoryId
  ) {
    throw new Error(
      "Kandev authoritative Task repository ID does not match the request",
    );
  }
  if (
    requested.baseBranch !== undefined &&
    requested.baseBranch !== repository.baseBranch
  ) {
    throw new Error(
      "Kandev authoritative Task base branch does not match the request",
    );
  }
  if (
    requested.checkoutBranch !== undefined &&
    requested.checkoutBranch !== repository.checkoutBranch
  ) {
    throw new Error(
      "Kandev authoritative Task checkout branch does not match the request",
    );
  }
  return repository.repositoryId;
}

function worktreesFromSession(
  session: KandevSessionSnapshot,
): readonly RunExecutionWorktree[] {
  if (session.worktrees.length > 0) {
    return session.worktrees.map((worktree) => ({
      worktreeId: worktree.worktreeId,
      repositoryId: worktree.repositoryId,
      ...(worktree.worktreePath === undefined
        ? {}
        : { path: worktree.worktreePath }),
      ...(worktree.worktreeBranch === undefined
        ? {}
        : { branch: worktree.worktreeBranch }),
    }));
  }

  if (
    session.worktreeId === undefined &&
    session.worktreePath === undefined &&
    session.worktreeBranch === undefined
  ) {
    return [];
  }
  return [{
    ...(session.worktreeId === undefined
      ? {}
      : { worktreeId: session.worktreeId }),
    ...(session.worktreePath === undefined
      ? {}
      : { path: session.worktreePath }),
    ...(session.worktreeBranch === undefined
      ? {}
      : { branch: session.worktreeBranch }),
  }];
}

function assertSessionWorktreeConsistency(
  session: KandevSessionSnapshot,
  worktrees: readonly RunExecutionWorktree[],
): void {
  const record = session.worktrees[0];
  const worktree = worktrees[0];
  if (
    session.worktrees.length !== 1 ||
    record === undefined ||
    worktree === undefined
  ) {
    throw new Error(
      "Kandev session must have exactly one isolated worktree binding",
    );
  }
  if (record.sessionId !== session.id) {
    throw new Error("Kandev worktree does not match its Session binding");
  }
  if (
    session.worktreeId !== undefined &&
    session.worktreeId !== worktree.worktreeId
  ) {
    throw new Error("Kandev worktree IDs conflict within the Session");
  }
  if (
    session.worktreePath !== undefined &&
    worktree.path !== undefined &&
    path.resolve(session.worktreePath) !== path.resolve(worktree.path)
  ) {
    throw new Error("Kandev worktree paths conflict within the Session");
  }
  if (
    session.worktreeBranch !== undefined &&
    session.worktreeBranch !== worktree.branch
  ) {
    throw new Error("Kandev worktree branches conflict within the Session");
  }
}

function assertWorktreeExecutor(input: LaunchKandevRunInput): void {
  if (input.executorId.trim() !== WORKTREE_EXECUTOR_ID) {
    throw new Error(
      `M1 requires the ${WORKTREE_EXECUTOR_ID} executor; refusing a direct local workspace`,
    );
  }
  if (input.executorProfileId.trim().length === 0) {
    throw new Error("M1 requires a non-empty worktree executor profile ID");
  }
  if (input.repositories.length !== 1) {
    throw new Error("M1 currently requires exactly one repository");
  }
}

function canonicalSourceRepositories(
  repositories: readonly KandevTaskRepositoryInput[],
  workspaceBoundary: AgentWorkspaceBoundary,
): readonly KandevTaskRepositoryInput[] {
  const repository = repositories[0];
  if (repository === undefined || !nonEmpty(repository.localPath)) {
    throw new Error(
      "M1 requires one locally readable source repository path",
    );
  }
  const sourcePath = workspaceBoundary.source(repository.localPath);
  return [{ ...repository, localPath: sourcePath }];
}

function comparableWorktreePath(candidate: string): string {
  try {
    return realpathSync.native(candidate);
  } catch {
    // Kandev may run on another Host, in which case this process cannot
    // resolve its worktree path and can only compare normalized path text.
    return path.resolve(candidate);
  }
}

function assertIsolatedWorktrees(
  session: KandevSessionSnapshot,
  repositories: readonly KandevTaskRepositoryInput[],
  expectedRepositoryId: string,
  expectedBaseCommit: string,
  workspaceBoundary: AgentWorkspaceBoundary,
): readonly RunExecutionWorktree[] {
  const worktrees = worktreesFromSession(session);
  if (worktrees.length !== 1) {
    throw new Error(
      "Kandev session must have exactly one isolated worktree binding",
    );
  }
  assertSessionWorktreeConsistency(session, worktrees);

  const sourcePaths = new Set(
    repositories.flatMap((repository) =>
      repository.localPath === undefined ||
        repository.localPath.trim().length === 0
        ? []
        : [repository.localPath]
    ),
  );
  const verified: RunExecutionWorktree[] = [];
  for (const [index, worktree] of worktrees.entries()) {
    const worktreePath = worktree.path?.trim();
    const worktreeBranch = worktree.branch?.trim();
    const repositoryId = worktree.repositoryId?.trim();
    if (
      worktreePath === undefined ||
      worktreePath.length === 0 ||
      worktreeBranch === undefined ||
      worktreeBranch.length === 0 ||
      repositoryId === undefined ||
      repositoryId.length === 0
    ) {
      throw new Error(
        `Kandev session worktree ${index} must include non-empty path, branch, and repository ID`,
      );
    }
    const canonicalWorktreePath = workspaceBoundary.preparedWorktree(
      worktreePath,
      expectedBaseCommit,
    );
    if (sourcePaths.has(canonicalWorktreePath)) {
      throw new Error(
        "Kandev returned the source repository as the session workspace; refusing direct local execution",
      );
    }
    if (repositoryId !== expectedRepositoryId) {
      throw new Error(
        "Kandev worktree repository does not match the requested repository",
      );
    }
    verified.push({
      ...worktree,
      path: canonicalWorktreePath,
    });
  }

  return verified;
}

interface AuthoritativeSessionView {
  readonly session: KandevSessionSnapshot;
  readonly turns: readonly KandevTurn[];
  readonly messages: readonly KandevMessage[];
}

interface ExpectedSessionBinding {
  readonly taskId: string;
  readonly agentTool: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly agentProfileId: string;
  readonly agentProfileName: string;
  readonly executorId: string;
  readonly executorProfileId: string;
  readonly baseCommit: string;
  readonly model: string;
  readonly repositoryId: string;
  readonly promptDigest: string;
  readonly agentControlPlaneDigest: string;
  readonly infrastructureControlPlaneDigest: string;
  readonly workspaceId: string;
  readonly workflowId: string;
  readonly workflowStepId: string;
  readonly taskControlPlaneDigest: string;
  readonly neutralKandevContextDigest: string;
}

interface PreparedLaunchView {
  readonly view: AuthoritativeSessionView;
  readonly worktrees: readonly RunExecutionWorktree[];
}

interface StartedLaunchView extends PreparedLaunchView {
  readonly targetTurn: KandevTurn;
  readonly rawPromptDigest: Sha256Digest;
  readonly runtimeDigest: Sha256Digest;
}

function nonEmpty(value: string | undefined): value is string {
  return value !== undefined && value.trim().length > 0;
}

function jsonObject(
  value: JsonValue | undefined,
  context: string,
): Readonly<Record<string, JsonValue>> {
  if (
    value === undefined ||
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value)
  ) {
    throw new Error(`${context} must be a JSON object`);
  }
  return value as Readonly<Record<string, JsonValue>>;
}

function requireOnlyJsonKeys(
  value: Readonly<Record<string, JsonValue>>,
  allowed: readonly string[],
  context: string,
): void {
  const expected = new Set(allowed);
  const unsupported = Object.keys(value)
    .filter((key) => !expected.has(key))
    .sort();
  if (unsupported.length > 0) {
    throw new Error(
      `${context} contains unsupported field(s): ${unsupported.join(", ")}`,
    );
  }
}

interface PromptProvenance {
  readonly rawPromptDigest: Sha256Digest;
}

interface ValidatedTurnRuntimeSnapshot {
  readonly digest: Sha256Digest;
  readonly selectedOptions: Readonly<Record<string, string>>;
}

interface AuditedRuntimeOption {
  readonly category: string;
  readonly type: "select";
  readonly value: string;
}

function assertKandevRawPrompt(
  message: KandevMessage,
  taskId: string,
  sessionId: string,
  expectedTemplateDigest: string,
): PromptProvenance {
  if (message.metadata?.has_hidden_prompts !== true) {
    throw new Error(
      "Kandev initial user message must attest its hidden prompt wrapper",
    );
  }
  const raw = message.rawContent;
  if (raw === undefined || !raw.startsWith(KANDEV_SYSTEM_START)) {
    throw new Error(
      "Kandev initial user message is missing its raw hidden prompt",
    );
  }
  const end = raw.indexOf(KANDEV_SYSTEM_END);
  if (
    end < KANDEV_SYSTEM_START.length ||
    raw.indexOf(KANDEV_SYSTEM_START, KANDEV_SYSTEM_START.length) !== -1 ||
    raw.indexOf(KANDEV_SYSTEM_END, end + KANDEV_SYSTEM_END.length) !== -1
  ) {
    throw new Error(
      "Kandev raw prompt must contain exactly one leading system block",
    );
  }
  const hidden = raw.slice(KANDEV_SYSTEM_START.length, end);
  const visible = raw.slice(end + KANDEV_SYSTEM_END.length);
  if (visible !== `\n\n${message.content}`) {
    throw new Error(
      "Kandev raw prompt does not end with the exact visible pinned prompt",
    );
  }
  const taskLine = `Kandev Task ID: ${taskId}\n`;
  const sessionLine = `Kandev Session ID: ${sessionId}\n`;
  if (
    hidden.split(taskLine).length !== 2 ||
    hidden.split(sessionLine).length !== 2
  ) {
    throw new Error(
      "Kandev hidden prompt does not match the neutral M1 task/session contract",
    );
  }
  const normalizedHidden = hidden
    .replace(taskLine, "Kandev Task ID: {task_id}\n")
    .replace(sessionLine, "Kandev Session ID: {session_id}\n");
  if (
    sha256Digest(normalizedHidden) !== expectedTemplateDigest
  ) {
    throw new Error(
      "Kandev hidden prompt differs from the audited neutral M1 template",
    );
  }
  return { rawPromptDigest: sha256Digest(raw) };
}

function normalizedKandevToolName(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith("mcp__kandev__")) {
    return trimmed.slice("mcp__kandev__".length);
  }
  if (trimmed.startsWith("mcp.kandev.")) {
    return trimmed.slice("mcp.kandev.".length);
  }
  return trimmed;
}

function toolIdentityCandidates(message: KandevMessage): readonly string[] {
  const metadata = message.metadata;
  const names: string[] = [];
  if (metadata !== undefined) {
    if (typeof metadata.tool_name === "string") {
      names.push(metadata.tool_name);
    }
    // Pinned Kandev persists ACP tool-call names as metadata.title. In
    // particular, built-in MCP calls are currently mis-normalized as an empty
    // shell_exec and do not retain metadata.tool_name.
    if (typeof metadata.title === "string") {
      names.push(metadata.title);
    }
    if (metadata.normalized !== undefined) {
      const normalized = jsonObject(
        metadata.normalized,
        "Kandev message metadata.normalized",
      );
      if (normalized.kind === "generic" && normalized.generic !== undefined) {
        const generic = jsonObject(
          normalized.generic,
          "Kandev message metadata.normalized.generic",
        );
        if (typeof generic.name !== "string" || generic.name.trim() === "") {
          throw new Error(
            "Kandev generic tool message is missing its structured name",
          );
        }
        names.push(generic.name);
      }
    }
    if (
      metadata.action_type === "mcp_tool" &&
      metadata.action_details !== undefined
    ) {
      const details = jsonObject(
        metadata.action_details,
        "Kandev permission metadata.action_details",
      );
      if (
        details.server === "kandev" &&
        typeof details.tool === "string"
      ) {
        names.push(details.tool);
      }
    }
  }
  // This fallback is deliberately restricted to records Kandev typed as tool
  // activity. Ordinary agent/user prose contains the hidden tool catalogue and
  // must never be interpreted as an invocation.
  if (TOOL_RECORD_TYPES.has(message.type)) {
    names.push(message.content);
  }
  return names;
}

function kandevBuiltInReference(value: string): string | undefined {
  const trimmed = value.trim();
  const normalized = normalizedKandevToolName(trimmed);
  if (
    trimmed.startsWith("mcp__kandev__") ||
    trimmed.startsWith("mcp.kandev.") ||
    normalized.endsWith(KANDEV_BUILTIN_TOOL_SUFFIX)
  ) {
    return normalized === "" ? trimmed : normalized;
  }
  return undefined;
}

function assertAuditableToolRecord(message: KandevMessage): void {
  if (message.type !== "tool_execute" && message.type !== "tool_call") return;
  const metadata = message.metadata;
  if (metadata === undefined) {
    throw new Error(
      `M1 cannot prove the identity of a Kandev ${message.type} record`,
    );
  }
  if (metadata.normalized === undefined) {
    throw new Error(
      `M1 cannot prove the identity of a Kandev ${message.type} record`,
    );
  }
  const normalized = jsonObject(
    metadata.normalized,
    "Kandev message metadata.normalized",
  );
  if (normalized.kind === "generic") {
    const generic = jsonObject(
      normalized.generic,
      "Kandev message metadata.normalized.generic",
    );
    if (typeof generic.name === "string" && generic.name.trim() !== "") {
      return;
    }
  }
  if (message.type === "tool_execute" && normalized.kind === "shell_exec") {
    const shell = jsonObject(
      normalized.shell_exec,
      "Kandev message metadata.normalized.shell_exec",
    );
    if (
      typeof shell.command === "string" &&
      shell.command.trim() !== ""
    ) {
      return;
    }
    throw new Error(
      "M1 cannot prove an empty Kandev shell execution is repository-local",
    );
  }
  throw new Error(
    `M1 cannot prove the identity of a Kandev ${message.type} record`,
  );
}

function assertNoKandevBuiltInToolUse(
  messages: readonly KandevMessage[],
): void {
  for (const message of messages) {
    const denied = toolIdentityCandidates(message)
      .map(kandevBuiltInReference)
      .find((name) => name !== undefined);
    if (denied !== undefined) {
      throw new Error(
        `M1 forbids Kandev built-in tool invocation: ${denied}`,
      );
    }
    assertAuditableToolRecord(message);
  }
}

async function assertCurrentAgentControlPlane(
  client: KandevCoordinatorClient,
  expected: ExpectedSessionBinding,
): Promise<void> {
  const negotiated = await client.negotiateAgent(expected.agentTool, {
    profileId: expected.agentProfileId,
    model: expected.model,
    mode: "agent",
    requireReady: true,
  });
  assertSafeNegotiatedAgent(negotiated);
  if (
    negotiated.agentId !== expected.agentId ||
    negotiated.agentName !== expected.agentName ||
    negotiated.profile.id !== expected.agentProfileId ||
    negotiated.profile.name !== expected.agentProfileName ||
    negotiated.profile.model !== expected.model
  ) {
    throw new Error(
      "Kandev current agent profile does not match the pinned execution",
    );
  }
  const mcpConfig = await client.getAgentProfileMcpConfig(
    expected.agentProfileId,
  );
  assertSafeAgentMcpConfig(mcpConfig, expected.agentProfileId);
  if (
    agentControlPlaneDigest(negotiated, mcpConfig) !==
      expected.agentControlPlaneDigest
  ) {
    throw new Error(
      "Kandev agent profile control-plane configuration changed after preflight",
    );
  }
}

async function assertCurrentInfrastructureControlPlane(
  client: KandevCoordinatorClient,
  expected: ExpectedSessionBinding,
): Promise<void> {
  const [task, executor, workflow, repository, scripts] = await Promise.all([
    client.getTask(expected.taskId),
    client.getExecutorProfile(expected.executorProfileId),
    client.getWorkflowSnapshot(expected.workflowId),
    client.getRepository(expected.repositoryId),
    client.listRepositoryScripts(expected.repositoryId),
  ]);
  if (
    task.id !== expected.taskId ||
    task.workspaceId !== expected.workspaceId ||
    task.workflowId !== expected.workflowId ||
    task.workflowStepId !== expected.workflowStepId ||
    taskControlPlaneDigest(task) !== expected.taskControlPlaneDigest
  ) {
    throw new Error(
      "Kandev Task control-plane binding changed after preflight",
    );
  }
  if (
    infrastructureControlPlaneDigest(
      executor,
      workflow,
      repository,
      scripts,
    ) !== expected.infrastructureControlPlaneDigest
  ) {
    throw new Error(
      "Kandev executor, Workflow, or Repository control plane changed after preflight",
    );
  }
}

async function assertCurrentControlPlane(
  client: KandevCoordinatorClient,
  expected: ExpectedSessionBinding,
): Promise<void> {
  await Promise.all([
    assertCurrentAgentControlPlane(client, expected),
    assertCurrentInfrastructureControlPlane(client, expected),
  ]);
}

function assertMessagesTargetTurn(
  messages: readonly KandevMessage[],
  targetTurnId: string,
): void {
  for (const message of messages) {
    if (message.turnId !== targetTurnId) {
      throw new Error(
        "Kandev message does not match the pinned target turn",
      );
    }
  }
}

function assertPinnedPromptMessage(
  messages: readonly KandevMessage[],
  targetTurnId: string,
  expectedPromptDigest: string,
  taskId: string,
  sessionId: string,
  expectedRawPromptDigest?: string,
  expectedTemplateDigest = AUDITED_NEUTRAL_KANDEV_CONTEXT_DIGEST,
): PromptProvenance {
  const userMessages = messages.filter((message) =>
    message.authorType === "user"
  );
  const message = userMessages[0];
  if (
    userMessages.length !== 1 ||
    message === undefined ||
    message.type !== "message" ||
    message.turnId !== targetTurnId
  ) {
    throw new Error(
      "M1 requires exactly one initial user message on the pinned target turn",
    );
  }
  if (sha256Digest(message.content) !== expectedPromptDigest) {
    throw new Error(
      "Kandev initial user_message does not match the pinned prompt",
    );
  }
  const provenance = assertKandevRawPrompt(
    message,
    taskId,
    sessionId,
    expectedTemplateDigest,
  );
  if (
    expectedRawPromptDigest !== undefined &&
    provenance.rawPromptDigest !== expectedRawPromptDigest
  ) {
    throw new Error(
      "Kandev raw prompt changed after the target turn was pinned",
    );
  }
  return provenance;
}

function stringMap(
  value: JsonValue | undefined,
  context: string,
): Readonly<Record<string, string>> {
  if (value === undefined) return {};
  const root = jsonObject(value, context);
  const entries = Object.entries(root).map(([key, candidate]) => {
    if (
      key.trim() === "" ||
      typeof candidate !== "string"
    ) {
      throw new Error(`${context} must contain string entries`);
    }
    return [key, candidate] as const;
  });
  return Object.fromEntries(entries);
}

function assertTurnRuntimeSnapshot(
  turn: KandevTurn,
  session: KandevSessionSnapshot,
  expected: ExpectedSessionBinding,
  expectedRuntimeDigest?: string,
): ValidatedTurnRuntimeSnapshot {
  const sessionOverrides = session.metadata?.runtime_config_overrides;
  if (
    sessionOverrides !== undefined &&
    canonicalJson(sessionOverrides) !== canonicalJson({})
  ) {
    throw new Error("M1 forbids Kandev Session runtime config overrides");
  }
  const metadata = turn.metadata;
  if (metadata === undefined) {
    throw new Error("Kandev target turn runtime snapshot is missing");
  }
  const snapshot = jsonObject(
    metadata.runtime_config_snapshot,
    "Kandev target turn runtime_config_snapshot",
  );
  requireOnlyJsonKeys(
    snapshot,
    ["model", "mode", "config_options", "config_baseline"],
    "Kandev target turn runtime_config_snapshot",
  );
  if (snapshot.model !== expected.model || snapshot.mode !== "agent") {
    throw new Error(
      "Kandev target turn model or mode differs from the frozen profile",
    );
  }
  const baseline = stringMap(
    snapshot.config_baseline,
    "Kandev target turn config_baseline",
  );
  const rawOptions = snapshot.config_options ?? [];
  if (!Array.isArray(rawOptions)) {
    throw new Error(
      "Kandev target turn config_options must be an array",
    );
  }
  const optionIds = new Set<string>();
  const selectedOptions: Record<string, string> = {};
  for (const [index, rawOption] of rawOptions.entries()) {
    const option = jsonObject(
      rawOption,
      `Kandev target turn config_options[${index}]`,
    );
    requireOnlyJsonKeys(
      option,
      ["id", "name", "value", "value_name"],
      `Kandev target turn config_options[${index}]`,
    );
    if (
      typeof option.id !== "string" ||
      option.id.trim() === "" ||
      typeof option.value !== "string" ||
      option.value.trim() === "" ||
      optionIds.has(option.id)
    ) {
      throw new Error(
        "Kandev target turn config_options contain an invalid or duplicate selection",
      );
    }
    optionIds.add(option.id);
    selectedOptions[option.id] = option.value;
  }
  const digest = sha256Digest(snapshot);
  if (
    expectedRuntimeDigest !== undefined &&
    digest !== expectedRuntimeDigest
  ) {
    throw new Error(
      "Kandev target turn runtime snapshot changed after launch",
    );
  }
  return { digest, selectedOptions };
}

function auditedRuntimeOptions(
  model: string,
): Readonly<Record<string, AuditedRuntimeOption>> {
  return {
    mode: { category: "mode", type: "select", value: "agent" },
    collaboration_mode: {
      category: "collaboration_mode",
      type: "select",
      value: "default",
    },
    model: { category: "model", type: "select", value: model },
    reasoning_effort: {
      category: "thought_level",
      type: "select",
      value: "medium",
    },
    "fast-mode": {
      category: "model_config",
      type: "select",
      value: "off",
    },
  };
}

function unresolvedRuntimeAttestation(
  strict: boolean,
  message: string,
): undefined {
  if (strict) throw new Error(message);
  return undefined;
}

function inspectRuntimeAttestation(
  session: KandevSessionSnapshot,
  turn: KandevTurn,
  expected: ExpectedSessionBinding,
  strict: boolean,
  expectedDigest?: string,
): Sha256Digest | undefined {
  const turnRuntime = assertTurnRuntimeSnapshot(turn, session, expected);
  const metadata = session.metadata;
  if (metadata === undefined) {
    return unresolvedRuntimeAttestation(
      strict,
      "Kandev provider runtime attestation is missing",
    );
  }
  const rawBaseline = metadata.acp_config_baseline;
  const rawRuntime = metadata.runtime_config;
  const rawModelState = metadata.acp_model_state;
  const rawSessionMode = metadata.session_mode;
  if (
    rawBaseline === undefined ||
    rawRuntime === undefined ||
    rawModelState === undefined ||
    rawSessionMode === undefined
  ) {
    return unresolvedRuntimeAttestation(
      strict,
      "Kandev provider runtime attestation has not settled",
    );
  }

  const audited = auditedRuntimeOptions(expected.model);
  const auditedIds = Object.keys(audited).sort();
  const baseline = stringMap(
    rawBaseline,
    "Kandev ACP config baseline",
  );
  const baselineIds = Object.keys(baseline).sort();
  if (canonicalJson(baselineIds) !== canonicalJson(auditedIds)) {
    if (baselineIds.some((id) => !Object.hasOwn(audited, id))) {
      throw new Error("Kandev ACP config baseline contains unsupported options");
    }
    return unresolvedRuntimeAttestation(
      strict,
      "Kandev ACP config baseline is incomplete",
    );
  }

  const runtime = jsonObject(rawRuntime, "Kandev runtime_config");
  requireOnlyJsonKeys(
    runtime,
    ["model", "mode", "config_options"],
    "Kandev runtime_config",
  );
  if (
    typeof runtime.model !== "string" ||
    runtime.model.trim() === "" ||
    typeof runtime.mode !== "string" ||
    runtime.mode.trim() === ""
  ) {
    throw new Error("Kandev runtime_config model and mode must be strings");
  }
  if (runtime.config_options === undefined) {
    return unresolvedRuntimeAttestation(
      strict,
      "Kandev runtime_config selections are missing",
    );
  }
  const runtimeSelections = stringMap(
    runtime.config_options,
    "Kandev runtime_config config_options",
  );
  const runtimeIds = Object.keys(runtimeSelections).sort();
  if (canonicalJson(runtimeIds) !== canonicalJson(auditedIds)) {
    if (runtimeIds.some((id) => !Object.hasOwn(audited, id))) {
      throw new Error("Kandev runtime_config contains unsupported options");
    }
    return unresolvedRuntimeAttestation(
      strict,
      "Kandev runtime_config selections are incomplete",
    );
  }

  const modelState = jsonObject(
    rawModelState,
    "Kandev acp_model_state",
  );
  requireOnlyJsonKeys(
    modelState,
    ["current_model_id", "models", "config_options"],
    "Kandev acp_model_state",
  );
  if (
    typeof modelState.current_model_id !== "string" ||
    modelState.current_model_id.trim() === ""
  ) {
    throw new Error("Kandev ACP current model must be a non-empty string");
  }
  if (!Array.isArray(modelState.models)) {
    throw new Error("Kandev ACP model catalog must be an array");
  }
  const modelIds = new Set<string>();
  for (const [index, rawModel] of modelState.models.entries()) {
    const model = jsonObject(
      rawModel,
      `Kandev ACP model catalog[${index}]`,
    );
    requireOnlyJsonKeys(
      model,
      ["model_id", "name", "description", "usage_multiplier"],
      `Kandev ACP model catalog[${index}]`,
    );
    if (
      typeof model.model_id !== "string" ||
      model.model_id.trim() === "" ||
      modelIds.has(model.model_id)
    ) {
      throw new Error("Kandev ACP model catalog contains invalid entries");
    }
    modelIds.add(model.model_id);
  }
  if (
    !modelIds.has(expected.model) ||
    !modelIds.has(baseline.model ?? "")
  ) {
    throw new Error(
      "Kandev ACP model catalog does not cover requested and baseline models",
    );
  }
  if (!Array.isArray(modelState.config_options)) {
    throw new Error("Kandev ACP config options must be an array");
  }
  const providerSelections: Record<string, string> = {};
  for (const [index, rawOption] of modelState.config_options.entries()) {
    const option = jsonObject(
      rawOption,
      `Kandev ACP config option[${index}]`,
    );
    requireOnlyJsonKeys(
      option,
      [
        "type",
        "id",
        "name",
        "description",
        "current_value",
        "category",
        "options",
      ],
      `Kandev ACP config option[${index}]`,
    );
    if (
      typeof option.id !== "string" ||
      option.id.trim() === "" ||
      typeof option.type !== "string" ||
      typeof option.category !== "string" ||
      typeof option.current_value !== "string" ||
      option.current_value.trim() === "" ||
      Object.hasOwn(providerSelections, option.id)
    ) {
      throw new Error("Kandev ACP config options contain invalid entries");
    }
    const expectedOption = audited[option.id];
    if (expectedOption === undefined) {
      throw new Error(`Kandev ACP config option is unsupported: ${option.id}`);
    }
    if (
      option.type !== expectedOption.type ||
      option.category !== expectedOption.category ||
      !Array.isArray(option.options)
    ) {
      throw new Error(`Kandev ACP config option shape is unsafe: ${option.id}`);
    }
    const values = new Set<string>();
    for (const [valueIndex, rawValue] of option.options.entries()) {
      const value = jsonObject(
        rawValue,
        `Kandev ACP config option ${option.id} value[${valueIndex}]`,
      );
      requireOnlyJsonKeys(
        value,
        ["value", "name", "description"],
        `Kandev ACP config option ${option.id} value[${valueIndex}]`,
      );
      if (
        typeof value.value !== "string" ||
        value.value.trim() === "" ||
        values.has(value.value)
      ) {
        throw new Error(
          `Kandev ACP config option ${option.id} has invalid choices`,
        );
      }
      values.add(value.value);
    }
    if (!values.has(option.current_value)) {
      throw new Error(
        `Kandev ACP config option ${option.id} selects an unknown value`,
      );
    }
    providerSelections[option.id] = option.current_value;
  }
  const providerIds = Object.keys(providerSelections).sort();
  if (canonicalJson(providerIds) !== canonicalJson(auditedIds)) {
    return unresolvedRuntimeAttestation(
      strict,
      "Kandev ACP config options are incomplete",
    );
  }

  const liveIsExpected = auditedIds.every((id) =>
    runtimeSelections[id] === audited[id]?.value &&
    providerSelections[id] === audited[id]?.value
  );
  const baselineIsAudited = auditedIds.every((id) =>
    id === "model" || baseline[id] === audited[id]?.value
  );
  const turnSelectionsMatch = Object.entries(
    turnRuntime.selectedOptions,
  ).every(([id, value]) => providerSelections[id] === value);
  if (
    !liveIsExpected ||
    !baselineIsAudited ||
    runtime.model !== expected.model ||
    runtime.mode !== "agent" ||
    modelState.current_model_id !== expected.model ||
    rawSessionMode !== "agent" ||
    !turnSelectionsMatch
  ) {
    return unresolvedRuntimeAttestation(
      strict,
      "Kandev provider runtime has not converged to the frozen profile",
    );
  }

  const digest = sha256Digest({
    version: RUNTIME_ATTESTATION_VERSION,
    agent_control_plane_digest: expected.agentControlPlaneDigest,
    turn_runtime_digest: turnRuntime.digest,
    model: expected.model,
    mode: "agent",
    provider_baseline: Object.fromEntries(
      auditedIds.map((id) => [id, baseline[id]]),
    ),
    selections: Object.fromEntries(
      auditedIds.map((id) => [id, providerSelections[id]]),
    ),
  });
  if (expectedDigest !== undefined && digest !== expectedDigest) {
    throw new Error("Kandev provider runtime attestation changed after launch");
  }
  return digest;
}

function inspectLaunchWorktrees(
  session: KandevSessionSnapshot,
  repositories: readonly KandevTaskRepositoryInput[],
  expectedRepositoryId: string,
  expectedBaseCommit: string,
  workspaceBoundary: AgentWorkspaceBoundary,
): readonly RunExecutionWorktree[] | undefined {
  if (session.worktrees.length === 0) {
    return undefined;
  }
  if (session.worktrees.length > 1) {
    throw new Error(
      "Kandev session must have exactly one isolated worktree binding",
    );
  }
  const record = session.worktrees[0];
  if (record === undefined) {
    return undefined;
  }
  if (nonEmpty(record.sessionId) && record.sessionId !== session.id) {
    throw new Error("Kandev worktree does not match its Session binding");
  }
  if (
    nonEmpty(record.repositoryId) &&
    record.repositoryId !== expectedRepositoryId
  ) {
    throw new Error(
      "Kandev worktree repository does not match the requested repository",
    );
  }
  const candidatePaths = [record.worktreePath, session.worktreePath]
    .filter(nonEmpty)
    .map(comparableWorktreePath);
  const sourcePaths = new Set(
    repositories
      .map((repository) => repository.localPath)
      .filter(nonEmpty)
      .map((source) => source),
  );
  if (candidatePaths.some((candidate) => sourcePaths.has(candidate))) {
    throw new Error(
      "Kandev returned the source repository as the session workspace; refusing direct local execution",
    );
  }
  if (
    nonEmpty(session.worktreeId) &&
    nonEmpty(record.worktreeId) &&
    session.worktreeId !== record.worktreeId
  ) {
    throw new Error("Kandev worktree IDs conflict within the Session");
  }
  if (
    nonEmpty(session.worktreePath) &&
    nonEmpty(record.worktreePath) &&
    path.resolve(session.worktreePath) !== path.resolve(record.worktreePath)
  ) {
    throw new Error("Kandev worktree paths conflict within the Session");
  }
  if (
    nonEmpty(session.worktreeBranch) &&
    nonEmpty(record.worktreeBranch) &&
    session.worktreeBranch !== record.worktreeBranch
  ) {
    throw new Error("Kandev worktree branches conflict within the Session");
  }
  if (
    !nonEmpty(record.sessionId) ||
    !nonEmpty(record.worktreeId) ||
    !nonEmpty(record.repositoryId) ||
    !nonEmpty(record.worktreePath) ||
    !nonEmpty(record.worktreeBranch)
  ) {
    return undefined;
  }
  return assertIsolatedWorktrees(
    session,
    repositories,
    expectedRepositoryId,
    expectedBaseCommit,
    workspaceBoundary,
  );
}

function inspectPreparedReadiness(
  view: AuthoritativeSessionView,
  sessionId: string,
  expected: ExpectedSessionBinding,
  repositories: readonly KandevTaskRepositoryInput[],
  workspaceBoundary: AgentWorkspaceBoundary,
): PreparedLaunchView | undefined {
  const { session } = view;
  if (session.id !== sessionId) {
    throw new Error("Kandev returned an unexpected Session identity");
  }
  if (session.taskId !== expected.taskId) {
    throw new Error("Kandev session is bound to an unexpected task");
  }
  if (session.isPassthrough) {
    throw new Error("M1 requires an authoritative non-passthrough Session");
  }
  if (
    session.normalizedState === "failed" ||
    session.normalizedState === "cancelled"
  ) {
    throw new Error(
      `Kandev Session entered ${session.normalizedState} during launch readiness`,
    );
  }
  if (
    session.normalizedState !== "created" &&
    session.normalizedState !== "starting"
  ) {
    throw new Error(
      "Kandev prepare unexpectedly started an agent before the Run was bound",
    );
  }
  if (view.turns.length !== 0 || view.messages.length !== 0) {
    throw new Error(
      "Kandev prepared Session must not contain turns or messages",
    );
  }

  let pending = !nonEmpty(session.agentExecutionId);
  const inspectExpected = (
    actual: string | undefined,
    wanted: string,
    name: string,
  ): void => {
    if (!nonEmpty(actual)) {
      pending = true;
      return;
    }
    if (actual !== wanted) {
      throw new Error(`Kandev Session ${name} does not match the request`);
    }
  };
  inspectExpected(
    session.agentProfileId,
    expected.agentProfileId,
    "agent profile",
  );
  inspectExpected(session.executorId, expected.executorId, "executor");
  inspectExpected(
    session.executorProfileId,
    expected.executorProfileId,
    "executor profile",
  );
  inspectExpected(
    session.baseCommitSha,
    expected.baseCommit,
    "base commit",
  );
  if (session.agentProfileSnapshot === undefined) {
    pending = true;
  } else {
    assertAgentProfileSnapshot(session, expected);
  }
  const worktrees = inspectLaunchWorktrees(
    session,
    repositories,
    expected.repositoryId,
    expected.baseCommit,
    workspaceBoundary,
  );
  if (worktrees === undefined) {
    pending = true;
  }
  if (
    session.normalizedState !== "created" ||
    pending ||
    worktrees === undefined
  ) {
    return undefined;
  }
  assertSessionConfiguration(session, expected);
  return { view, worktrees };
}

function assertTaskSessionPage(
  page: Awaited<ReturnType<KandevCoordinatorClient["listTaskSessions"]>>,
  sessionId: string,
): boolean {
  if (page.total !== page.sessions.length) {
    throw new Error(
      "M1 cannot prove Task Session state from an incomplete Session page",
    );
  }
  if (
    page.sessions.length > 1 ||
    (
      page.sessions.length === 1 &&
      page.sessions[0]?.id !== sessionId
    )
  ) {
    throw new Error(
      "Kandev task Session list does not match the launched Session",
    );
  }
  return page.sessions.length === 1;
}

async function waitForPreparedReadiness(
  client: KandevCoordinatorClient,
  sessionId: string,
  expected: ExpectedSessionBinding,
  repositories: readonly KandevTaskRepositoryInput[],
  workspaceBoundary: AgentWorkspaceBoundary,
  deadline: number,
): Promise<PreparedLaunchView> {
  for (;;) {
    const [page, view] = await Promise.all([
      client.listTaskSessions(expected.taskId),
      readAuthoritativeSession(client, sessionId),
    ]);
    const listed = assertTaskSessionPage(page, sessionId);
    const ready = inspectPreparedReadiness(
      view,
      sessionId,
      expected,
      repositories,
      workspaceBoundary,
    );
    if (
      listed &&
      ready !== undefined &&
      Date.now() < deadline
    ) {
      return ready;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(
        `Kandev launch readiness timed out for Session ${sessionId}`,
      );
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, Math.min(LAUNCH_READINESS_POLL_MS, remaining));
    });
  }
}

function requiredExecutionMetadata(
  execution: RunExecution,
  name:
    | "agent_tool"
    | "expected_agent_id"
    | "expected_agent_name"
    | "expected_agent_profile_name"
    | "agent_profile_id"
    | "executor_id"
    | "executor_profile_id"
    | "expected_base_commit"
    | "expected_agent_model"
    | "expected_repository_id"
    | "expected_prompt_digest"
    | "expected_agent_control_plane_digest"
    | "expected_infrastructure_control_plane_digest"
    | "expected_task_control_plane_digest"
    | "expected_kandev_context_template_digest"
    | "expected_workspace_id"
    | "expected_workflow_id"
    | "expected_workflow_step_id"
    | "source_path",
): string {
  const value = execution.metadata?.[name];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Run execution is missing immutable ${name} metadata`);
  }
  return value;
}

function runtimeAttestationVersion(execution: RunExecution): 1 | 2 {
  const version = execution.metadata?.runtime_attestation_version;
  if (version === undefined) return 1;
  if (version === RUNTIME_ATTESTATION_VERSION) return 2;
  throw new Error("Run execution has an unsupported runtime attestation version");
}

type AgentProfileModelPolicy = "exact" | "runtime-attested";

function assertAgentProfileSnapshot(
  session: KandevSessionSnapshot,
  expected: ExpectedSessionBinding,
  modelPolicy: AgentProfileModelPolicy = "exact",
): void {
  const snapshot = session.agentProfileSnapshot;
  if (snapshot === undefined) {
    throw new Error("Kandev Session agent profile snapshot is missing");
  }
  const allowedKeys = [
    "agent_id",
    "agent_name",
    "auto_approve",
    "cli_passthrough",
    "config_options",
    "dangerously_skip_permissions",
    "id",
    "mode",
    "model",
    "name",
  ];
  if (
    canonicalJson(Object.keys(snapshot).sort()) !==
      canonicalJson(allowedKeys)
  ) {
    throw new Error(
      "Kandev Session agent profile snapshot fields are incomplete or unsupported",
    );
  }
  const required = {
    id: expected.agentProfileId,
    name: expected.agentProfileName,
    agent_id: expected.agentId,
    agent_name: expected.agentName,
    mode: "agent",
    auto_approve: false,
    dangerously_skip_permissions: false,
    cli_passthrough: false,
  } as const;
  for (const [name, wanted] of Object.entries(required)) {
    if (snapshot[name] !== wanted) {
      throw new Error(
        `Kandev Session agent profile snapshot ${name} is unsafe or mismatched`,
      );
    }
  }
  if (
    snapshot.config_options !== null &&
    canonicalJson(snapshot.config_options) !== canonicalJson({})
  ) {
    throw new Error(
      "Kandev Session agent profile snapshot config_options is unsafe",
    );
  }
  if (
    typeof snapshot.model !== "string" ||
    snapshot.model.trim() === "" ||
    (modelPolicy === "exact" && snapshot.model !== expected.model)
  ) {
    throw new Error(
      "Kandev Session agent profile snapshot model is unsafe or mismatched",
    );
  }
}

function inspectStartedReadiness(
  view: AuthoritativeSessionView,
  execution: RunExecution,
  expected: ExpectedSessionBinding,
): StartedLaunchView | undefined {
  const { session } = view;
  const attestationVersion = runtimeAttestationVersion(execution);
  assertPersistedSessionBinding(
    execution,
    session,
    attestationVersion === 2 ? "runtime-attested" : "exact",
  );
  if (view.turns.length === 0) {
    if (
      session.normalizedState === "failed" ||
      session.normalizedState === "cancelled"
    ) {
      throw new Error(
        `Kandev Session entered ${session.normalizedState} before creating its target turn`,
      );
    }
    return undefined;
  }
  const targetTurn = launchTargetTurn(session, view.turns);
  assertMessagesTargetTurn(view.messages, targetTurn.id);
  const prompt = assertPinnedPromptMessage(
    view.messages,
    targetTurn.id,
    expected.promptDigest,
    expected.taskId,
    session.id,
    undefined,
    expected.neutralKandevContextDigest,
  );
  const runtimeDigest = attestationVersion === 2
    ? inspectRuntimeAttestation(
      session,
      targetTurn,
      expected,
      false,
    )
    : assertTurnRuntimeSnapshot(targetTurn, session, expected).digest;
  if (!nonEmpty(session.agentExecutionId)) {
    throw new Error(
      "Kandev started Session is missing its agent execution ID",
    );
  }
  if (runtimeDigest === undefined) {
    // session/new first reports provider defaults. The fixed Kandev version
    // later persists SetModel/SetConfigOption convergence in session metadata.
    // Do not pin the turn until that provider-reported state is complete.
    return undefined;
  }
  return {
    view,
    worktrees: execution.worktrees,
    targetTurn,
    rawPromptDigest: prompt.rawPromptDigest,
    runtimeDigest,
  };
}

async function waitForStartedReadiness(
  client: KandevCoordinatorClient,
  execution: RunExecution,
  expected: ExpectedSessionBinding,
  deadline: number,
): Promise<StartedLaunchView> {
  let previousRuntimeDigest: string | undefined;
  for (;;) {
    const [page, view] = await Promise.all([
      client.listTaskSessions(expected.taskId),
      readAuthoritativeSession(client, execution.externalSessionId),
    ]);
    const listed = assertTaskSessionPage(
      page,
      execution.externalSessionId,
    );
    const ready = inspectStartedReadiness(view, execution, expected);
    if (listed && ready !== undefined && Date.now() < deadline) {
      if (ready.runtimeDigest === previousRuntimeDigest) {
        return ready;
      }
      previousRuntimeDigest = ready.runtimeDigest;
    } else {
      previousRuntimeDigest = undefined;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(
        `Kandev launch readiness timed out for Session ${execution.externalSessionId}`,
      );
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, Math.min(LAUNCH_READINESS_POLL_MS, remaining));
    });
  }
}

function assertSessionConfiguration(
  session: KandevSessionSnapshot,
  expected: ExpectedSessionBinding,
  modelPolicy: AgentProfileModelPolicy = "exact",
): void {
  if (session.taskId !== expected.taskId) {
    throw new Error("Kandev session is bound to an unexpected task");
  }
  if (session.agentProfileId !== expected.agentProfileId) {
    throw new Error("Kandev Session agent profile does not match the request");
  }
  if (session.executorId !== expected.executorId) {
    throw new Error("Kandev Session executor does not match the request");
  }
  if (session.executorProfileId !== expected.executorProfileId) {
    throw new Error(
      "Kandev Session executor profile does not match the request",
    );
  }
  if (session.isPassthrough) {
    throw new Error("M1 requires an authoritative non-passthrough Session");
  }
  if (session.baseCommitSha !== expected.baseCommit) {
    throw new Error(
      "Kandev Session base commit does not match the frozen Context",
    );
  }
  assertAgentProfileSnapshot(session, expected, modelPolicy);
}

function expectedSessionBindingFromExecution(
  execution: RunExecution,
): ExpectedSessionBinding {
  return {
    taskId: execution.externalTaskId,
    agentTool: requiredExecutionMetadata(execution, "agent_tool"),
    agentId: requiredExecutionMetadata(execution, "expected_agent_id"),
    agentName: requiredExecutionMetadata(execution, "expected_agent_name"),
    agentProfileId: requiredExecutionMetadata(execution, "agent_profile_id"),
    agentProfileName: requiredExecutionMetadata(
      execution,
      "expected_agent_profile_name",
    ),
    executorId: requiredExecutionMetadata(execution, "executor_id"),
    executorProfileId: requiredExecutionMetadata(
      execution,
      "executor_profile_id",
    ),
    baseCommit: requiredExecutionMetadata(execution, "expected_base_commit"),
    model: requiredExecutionMetadata(execution, "expected_agent_model"),
    repositoryId: requiredExecutionMetadata(
      execution,
      "expected_repository_id",
    ),
    promptDigest: requiredExecutionMetadata(
      execution,
      "expected_prompt_digest",
    ),
    agentControlPlaneDigest: requiredExecutionMetadata(
      execution,
      "expected_agent_control_plane_digest",
    ),
    infrastructureControlPlaneDigest: requiredExecutionMetadata(
      execution,
      "expected_infrastructure_control_plane_digest",
    ),
    taskControlPlaneDigest: requiredExecutionMetadata(
      execution,
      "expected_task_control_plane_digest",
    ),
    workspaceId: requiredExecutionMetadata(
      execution,
      "expected_workspace_id",
    ),
    workflowId: requiredExecutionMetadata(
      execution,
      "expected_workflow_id",
    ),
    workflowStepId: requiredExecutionMetadata(
      execution,
      "expected_workflow_step_id",
    ),
    neutralKandevContextDigest: requiredExecutionMetadata(
      execution,
      "expected_kandev_context_template_digest",
    ),
  };
}

function assertPersistedSessionBinding(
  execution: RunExecution,
  session: KandevSessionSnapshot,
  modelPolicy: AgentProfileModelPolicy = "exact",
): void {
  if (
    session.id !== execution.externalSessionId ||
    session.taskId !== execution.externalTaskId
  ) {
    throw new Error("Kandev session snapshot does not match the Run binding");
  }
  assertSessionConfiguration(
    session,
    expectedSessionBindingFromExecution(execution),
    modelPolicy,
  );
  const authoritativeWorktrees = worktreesFromSession(session);
  assertSessionWorktreeConsistency(session, authoritativeWorktrees);
  if (
    authoritativeWorktrees[0]?.repositoryId !==
      requiredExecutionMetadata(execution, "expected_repository_id")
  ) {
    throw new Error(
      "Kandev Session repository binding changed after the Run was bound",
    );
  }
  if (
    canonicalJson(authoritativeWorktrees) !==
      canonicalJson(execution.worktrees)
  ) {
    throw new Error(
      "Kandev Session worktree binding changed after the Run was bound",
    );
  }
  const sourcePath = requiredExecutionMetadata(execution, "source_path");
  if (
    authoritativeWorktrees.some((worktree) =>
      worktree.path !== undefined &&
      comparableWorktreePath(worktree.path) === sourcePath
    )
  ) {
    throw new Error(
      "Kandev Session worktree resolves to the source repository",
    );
  }
  if (
    (
      execution.externalTurnId !== undefined &&
      (
        !nonEmpty(execution.externalExecutionId) ||
        session.agentExecutionId !== execution.externalExecutionId
      )
    ) ||
    (
      execution.externalTurnId === undefined &&
      execution.externalExecutionId !== undefined &&
      session.agentExecutionId !== undefined &&
      session.agentExecutionId !== execution.externalExecutionId
    )
  ) {
    throw new Error(
      "Kandev agent execution ID is missing or changed after the Run was bound",
    );
  }
}

function completedTurnIsUsable(turn: KandevTurn): boolean {
  return (
    turn.completedAt !== undefined &&
    Date.parse(turn.completedAt) > Date.parse(turn.startedAt)
  );
}

function messageStatus(message: KandevMessage): string | undefined {
  const status = message.metadata?.status;
  if (status === undefined || status === null) return undefined;
  if (typeof status !== "string") {
    throw new Error("Kandev message lifecycle status must be a string");
  }
  if (
    !UNRESOLVED_MESSAGE_STATUSES.has(status) &&
    !TERMINAL_MESSAGE_STATUSES.has(status)
  ) {
    throw new Error(`Unsupported Kandev message lifecycle status: ${status}`);
  }
  return status;
}

function hasPendingAction(
  messages: readonly KandevMessage[],
  targetTurnId: string,
): boolean {
  return messages.some((message) => {
    const ordinaryMessage =
      message.type !== "permission_request" &&
      message.type !== "clarification_request" &&
      message.type !== "tool_call" &&
      message.type !== "tool_edit" &&
      message.type !== "tool_read" &&
      message.type !== "tool_search" &&
      message.type !== "tool_execute" &&
      message.type !== "script_execution";
    if (ordinaryMessage) return message.requestsInput;
    if (message.turnId !== targetTurnId) {
      throw new Error(
        "Kandev actionable message is not bound to the pinned target turn",
      );
    }
    const status = messageStatus(message);
    if (status !== undefined && TERMINAL_MESSAGE_STATUSES.has(status)) {
      return false;
    }
    return status === undefined || UNRESOLVED_MESSAGE_STATUSES.has(status);
  });
}

function executionState(
  session: KandevSessionSnapshot,
  turns: readonly KandevTurn[],
  messages: readonly KandevMessage[],
  targetTurnId: string,
): RunExecutionState {
  assertPinnedTurnSet(turns, targetTurnId);
  assertMessagesTargetTurn(messages, targetTurnId);
  assertNoKandevBuiltInToolUse(messages);
  switch (session.normalizedState) {
    case "created":
      return "CREATED";
    case "starting":
      return "STARTING";
    case "running":
    case "idle":
      return "RUNNING";
    case "failed":
      return "FAILED";
    case "cancelled":
      return "CANCELLED";
    case "completed":
      throw new Error(
        "M1 cannot seal a completed Kandev Session; candidate collection requires waiting_for_input",
      );
    case "waiting_for_input": {
      const targetTurn = turns.find((turn) => turn.id === targetTurnId);
      const busy =
        session.activeSubagentCount > 0 ||
        session.foregroundActivity === "generating" ||
        session.foregroundActivity === "background";
      const hasOpenTurn = turns.some((turn) => turn.completedAt === undefined);
      const targetCompleted =
        targetTurn !== undefined && completedTurnIsUsable(targetTurn);
      return (
          busy ||
          hasOpenTurn ||
          !targetCompleted ||
          hasPendingAction(messages, targetTurnId)
        )
        ? "RUNNING"
        : "CANDIDATE_READY";
    }
  }
}

function snapshotPayload(
  session: KandevSessionSnapshot,
  turns: readonly KandevTurn[],
  messages: readonly KandevMessage[],
  targetTurnId: string,
): Readonly<Record<string, JsonValue>> {
  const turnSnapshots = turns
    .map((turn) => ({
      id: turn.id,
      session_id: turn.sessionId,
      task_id: turn.taskId,
      started_at: turn.startedAt,
      updated_at: turn.updatedAt,
      ...(turn.completedAt === undefined
        ? {}
        : { completed_at: turn.completedAt }),
    }))
    .sort((left, right) => left.id.localeCompare(right.id));
  return {
    task_id: session.taskId,
    session_id: session.id,
    state: session.state,
    updated_at: session.updatedAt,
    foreground_activity: session.foregroundActivity ?? null,
    active_subagent_count: session.activeSubagentCount,
    target_turn_id: targetTurnId,
    turns: turnSnapshots,
    pending_actions: messages
      .filter((message) =>
        (
          message.type === "permission_request" ||
          message.type === "clarification_request"
        ) &&
        (message.turnId === undefined || message.turnId === targetTurnId)
      )
      .map((message) => ({
        id: message.id,
        type: message.type,
        turn_id: message.turnId ?? null,
        status: messageStatus(message) ?? null,
      }))
      .sort((left, right) => left.id.localeCompare(right.id)),
    ...(session.agentExecutionId === undefined
      ? {}
      : { agent_execution_id: session.agentExecutionId }),
    ...(session.errorMessage === undefined
      ? {}
      : { error_message: session.errorMessage }),
  };
}

function observation(
  execution: RunExecution,
  session: KandevSessionSnapshot,
  turns: readonly KandevTurn[],
  messages: readonly KandevMessage[],
  targetTurnId: string,
): ObserveExecutionInput {
  for (const turn of turns) {
    if (turn.sessionId !== session.id || turn.taskId !== session.taskId) {
      throw new Error("Kandev turn does not match the Session binding");
    }
  }
  assertPinnedTurnSet(turns, targetTurnId);
  const state = executionState(
    session,
    turns,
    messages,
    targetTurnId,
  );
  const payload = {
    ...snapshotPayload(session, turns, messages, targetTurnId),
    execution_state: state,
    worktrees: execution.worktrees.map((worktree) => ({
      ...(worktree.worktreeId === undefined
        ? {}
        : { worktree_id: worktree.worktreeId }),
      ...(worktree.repositoryId === undefined
        ? {}
        : { repository_id: worktree.repositoryId }),
      ...(worktree.path === undefined ? {} : { path: worktree.path }),
      ...(worktree.branch === undefined ? {} : { branch: worktree.branch }),
    })),
  };
  const sourceUpdatedAt = [
    session.updatedAt,
    ...turns.flatMap((turn) =>
      turn.completedAt === undefined
        ? [turn.updatedAt]
        : [turn.updatedAt, turn.completedAt]
    ),
  ].reduce((latest, timestamp) =>
    Date.parse(timestamp) > Date.parse(latest) ? timestamp : latest
  );
  return {
    adapterId: ADAPTER_ID,
    eventKey: [
      "session",
      encodeURIComponent(session.id),
      sha256Digest(payload),
    ].join(":"),
    eventType: "session.snapshot",
    externalTaskId: session.taskId,
    externalSessionId: session.id,
    state,
    sourceUpdatedAt,
    payload,
    ...(session.agentExecutionId === undefined
      ? {}
      : { externalExecutionId: session.agentExecutionId }),
    worktrees: execution.worktrees,
  };
}

function launchTargetTurn(
  session: KandevSessionSnapshot,
  turns: readonly KandevTurn[],
): KandevTurn {
  const target = turns[0];
  if (
    turns.length !== 1 ||
    target === undefined ||
    target.sessionId !== session.id ||
    target.taskId !== session.taskId
  ) {
    throw new Error(
      "M1 requires exactly one target turn in a newly launched Kandev Session",
    );
  }
  return target;
}

function assertPinnedTurnSet(
  turns: readonly KandevTurn[],
  targetTurnId: string,
): void {
  if (turns.length !== 1 || turns[0]?.id !== targetTurnId) {
    throw new Error(
      "M1 Session must retain exactly its one pinned target turn",
    );
  }
}

function executionTargetTurnId(execution: RunExecution): string {
  const targetTurnId = execution.externalTurnId;
  if (targetTurnId === undefined || targetTurnId.length === 0) {
    throw new Error("Run execution is missing its pinned Kandev target turn");
  }
  return targetTurnId;
}

function executionPromptDigest(execution: RunExecution): string {
  if (!nonEmpty(execution.externalPromptDigest)) {
    throw new Error("Run execution is missing its pinned raw prompt digest");
  }
  return execution.externalPromptDigest;
}

function executionRuntimeDigest(execution: RunExecution): string {
  if (!nonEmpty(execution.externalRuntimeDigest)) {
    throw new Error(
      "Run execution is missing its pinned runtime snapshot digest",
    );
  }
  return execution.externalRuntimeDigest;
}

async function readAuthoritativeSession(
  client: KandevCoordinatorClient,
  sessionId: string,
): Promise<AuthoritativeSessionView> {
  const [session, turnPage, messagePage] = await Promise.all([
    client.getSession(sessionId),
    client.getSessionTurns(sessionId),
    client.getSessionMessages(sessionId, {
      limit: 100,
      sort: "desc",
    }),
  ]);
  if (messagePage.hasMore) {
    throw new Error(
      "M1 cannot prove pending-action state from a truncated message page",
    );
  }
  if (turnPage.total !== turnPage.turns.length) {
    throw new Error(
      "M1 cannot prove turn state from an incomplete turn page",
    );
  }
  if (messagePage.total !== messagePage.messages.length) {
    throw new Error(
      "M1 cannot prove pending-action state from an incomplete message page",
    );
  }
  for (const message of messagePage.messages) {
    if (
      message.sessionId !== session.id ||
      message.taskId !== session.taskId
    ) {
      throw new Error(
        "Kandev message does not match the Session/task binding",
      );
    }
  }
  return {
    session,
    turns: turnPage.turns,
    messages: messagePage.messages,
  };
}

async function readBoundAuthoritativeSession(
  client: KandevCoordinatorClient,
  execution: RunExecution,
): Promise<AuthoritativeSessionView> {
  const expected = expectedSessionBindingFromExecution(execution);
  const [page, view] = await Promise.all([
    client.listTaskSessions(execution.externalTaskId),
    readAuthoritativeSession(client, execution.externalSessionId),
    assertCurrentControlPlane(client, expected),
  ]);
  assertTaskSessionPage(page, execution.externalSessionId);
  return view;
}

function assertCompleteDiff(
  snapshot: Awaited<ReturnType<KandevClient["cumulativeDiff"]>>,
  sessionId: string,
  expectedBaseCommit: string,
): KandevCumulativeDiff {
  if (snapshot.sessionId !== sessionId) {
    throw new Error("Kandev cumulative diff does not match the Session");
  }
  const diff = snapshot.cumulativeDiff;
  if (!snapshot.ready || diff === null) {
    throw new Error("Kandev cumulative diff is not ready");
  }
  if (!diff.success || diff.error !== undefined) {
    throw new Error("Kandev cumulative diff reported failure");
  }
  if (diff.baseCommit !== expectedBaseCommit) {
    throw new Error(
      "Kandev cumulative diff base does not match the frozen Context",
    );
  }
  if ((diff.truncatedFilesCount ?? 0) > 0) {
    throw new Error("Kandev cumulative diff is truncated");
  }
  const files = Object.entries(diff.files);
  for (const [filename, file] of files) {
    if (file.diffSkipReason !== undefined || file.diff.length === 0) {
      throw new Error(`Kandev diff is incomplete for ${filename}`);
    }
  }
  return diff;
}

function candidateFingerprint(
  execution: RunExecution,
  view: AuthoritativeSessionView,
): string {
  const provenance = candidateProvenanceFingerprint(execution, view);
  const targetTurnId = executionTargetTurnId(execution);
  const state = executionState(
    view.session,
    view.turns,
    view.messages,
    targetTurnId,
  );
  if (state !== "CANDIDATE_READY") {
    throw new Error(`Kandev execution is no longer candidate-ready (${state})`);
  }
  return sha256Digest({
    provenance,
    live_snapshot: snapshotPayload(
      view.session,
      view.turns,
      view.messages,
      targetTurnId,
    ),
  });
}

function candidateProvenanceFingerprint(
  execution: RunExecution,
  view: AuthoritativeSessionView,
): string {
  const targetTurnId = executionTargetTurnId(execution);
  const attestationVersion = runtimeAttestationVersion(execution);
  assertPersistedSessionBinding(
    execution,
    view.session,
    attestationVersion === 2 ? "runtime-attested" : "exact",
  );
  assertPinnedTurnSet(view.turns, targetTurnId);
  assertPinnedPromptMessage(
    view.messages,
    targetTurnId,
    requiredExecutionMetadata(execution, "expected_prompt_digest"),
    execution.externalTaskId,
    execution.externalSessionId,
    execution.externalPromptDigest,
    expectedSessionBindingFromExecution(execution)
      .neutralKandevContextDigest,
  );
  const targetTurn = view.turns[0];
  if (targetTurn === undefined) {
    throw new Error("Kandev target turn is missing");
  }
  const expected = expectedSessionBindingFromExecution(execution);
  if (attestationVersion === 2) {
    inspectRuntimeAttestation(
      view.session,
      targetTurn,
      expected,
      true,
      execution.externalRuntimeDigest,
    );
  } else {
    assertTurnRuntimeSnapshot(
      targetTurn,
      view.session,
      expected,
      execution.externalRuntimeDigest,
    );
  }
  assertMessagesTargetTurn(view.messages, targetTurnId);
  assertNoKandevBuiltInToolUse(view.messages);
  return sha256Digest({
    session: {
      id: view.session.id,
      task_id: view.session.taskId,
      agent_execution_id: view.session.agentExecutionId ?? null,
      agent_profile_id: view.session.agentProfileId ?? null,
      executor_id: view.session.executorId ?? null,
      executor_profile_id: view.session.executorProfileId ?? null,
      base_commit_sha: view.session.baseCommitSha ?? null,
      is_primary: view.session.isPrimary,
      is_passthrough: view.session.isPassthrough,
      agent_profile_snapshot:
        view.session.agentProfileSnapshot ?? null,
      started_at: view.session.startedAt,
      worktrees: view.session.worktrees
        .map((worktree) => ({
          id: worktree.id,
          session_id: worktree.sessionId,
          worktree_id: worktree.worktreeId,
          repository_id: worktree.repositoryId,
          branch_slug: worktree.branchSlug ?? null,
          position: worktree.position,
          worktree_path: worktree.worktreePath ?? null,
          worktree_branch: worktree.worktreeBranch ?? null,
          created_at: worktree.createdAt,
        }))
        .sort((left, right) => left.id.localeCompare(right.id)),
    },
    turns: view.turns
      .map((turn) => ({
        id: turn.id,
        session_id: turn.sessionId,
        task_id: turn.taskId,
        started_at: turn.startedAt,
        completed_at: turn.completedAt ?? null,
        created_at: turn.createdAt,
        updated_at: turn.updatedAt,
        metadata: turn.metadata ?? null,
      }))
      .sort((left, right) => left.id.localeCompare(right.id)),
    messages: view.messages
      .map((message) => ({
        id: message.id,
        session_id: message.sessionId,
        task_id: message.taskId ?? null,
        turn_id: message.turnId ?? null,
        author_type: message.authorType,
        author_id: message.authorId ?? null,
        type: message.type,
        content: message.content,
        raw_content_digest:
          message.rawContent === undefined
            ? null
            : sha256Digest(message.rawContent),
        requests_input: message.requestsInput,
        created_at: message.createdAt,
        updated_at: message.updatedAt,
        metadata: message.metadata ?? null,
      }))
      .sort((left, right) => left.id.localeCompare(right.id)),
  });
}

function assertExistingOutputBinding(
  output: OutputEnvelope,
  execution: RunExecution,
  run?: RunEnvelope,
): void {
  if (
    output.runId !== execution.runId ||
    output.agentSessionId !== execution.externalSessionId ||
    output.agentTurnId !== executionTargetTurnId(execution)
  ) {
    throw new Error("Existing M1 output does not match its execution binding");
  }
  if (
    run !== undefined &&
    (
      output.proposalId !== run.proposalId ||
      output.basedOn.revision !== run.baseContext.revision ||
      output.basedOn.digest !== run.baseContext.digest
    )
  ) {
    throw new Error("Existing M1 output does not match the frozen Run context");
  }
}

function outcomeFromOutput(output: OutputEnvelope): AgentRunOutcome {
  const kind = output.metadata?.outcome_kind;
  if (kind === undefined || kind === "candidate") {
    return { kind: "candidate", output };
  }
  if (kind !== "agent_response") {
    throw new Error(`Unsupported M1 output outcome kind: ${String(kind)}`);
  }
  const response = output.summary;
  if (response === undefined || response.trim() === "") {
    throw new Error("M1 agent response output is missing its public text");
  }
  const digest = sha256Digest(response);
  if (
    output.metadata?.response_digest !== digest ||
    output.resultDigest !== digest
  ) {
    throw new Error("M1 agent response output digest does not match its text");
  }
  return { kind: "agent_response", output, text: response };
}

function assertSealedOutputReceipt(
  output: OutputEnvelope,
  execution: RunExecution,
  view: AuthoritativeSessionView,
  local: LocalWorktreeSnapshot,
  status: KandevTaskSessionStatus,
): void {
  assertExistingOutputBinding(output, execution);
  if (
    status.sessionId !== execution.externalSessionId ||
    status.taskId !== execution.externalTaskId ||
    status.normalizedState !== "cancelled" ||
    status.isAgentRunning ||
    view.session.normalizedState !== "cancelled" ||
    view.session.activeSubagentCount !== 0 ||
    view.session.foregroundActivity === "generating" ||
    view.session.foregroundActivity === "background"
  ) {
    throw new Error(
      "Kandev Session no longer matches its quiescent candidate seal",
    );
  }
  const metadata = output.metadata;
  if (
    metadata?.seal_provenance_digest !==
      candidateProvenanceFingerprint(execution, view) ||
    metadata.sealed_worktree_fingerprint !== local.fingerprint
  ) {
    throw new Error(
      "Kandev candidate seal receipt does not match current provenance",
    );
  }
}

function earlierDeadline(
  first: string | undefined,
  second: string | undefined,
): string | undefined {
  if (first === undefined) return second;
  if (second === undefined) return first;
  return Date.parse(first) <= Date.parse(second) ? first : second;
}

function collectionDeadlineExpired(
  execution: RunExecution,
  notAfter: string | undefined,
): boolean {
  const deadline = earlierDeadline(execution.deadlineAt, notAfter);
  return deadline !== undefined && Date.now() >= Date.parse(deadline);
}

function assertRunIsUnbound(
  kernel: CandidateKernelPort,
  runId: string,
): void {
  let existing: RunExecution | undefined;
  try {
    existing = kernel.execution(runId);
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === `Unknown execution for run: ${runId}`
    ) {
      return;
    }
    throw error;
  }
  throw new Error(
    `Run is already bound to Kandev Session ${existing.externalSessionId}`,
  );
}

function candidateManifest(
  run: RunEnvelope,
  execution: RunExecution,
  session: KandevSessionSnapshot,
  diff: KandevCumulativeDiff,
  patchRef: ReturnType<ContentAddressedArtifactStore["put"]>,
  kandevDiffRef: ReturnType<ContentAddressedArtifactStore["put"]>,
  localSnapshot: LocalWorktreeSnapshot,
): Readonly<Record<string, JsonValue>> {
  return {
    version: 1,
    kind: "gamestudioflow/kandev-candidate",
    run: {
      run_id: run.runId,
      proposal_id: run.proposalId,
      context_revision: run.baseContext.revision,
      context_digest: run.baseContext.digest,
    },
    kandev: {
      task_id: execution.externalTaskId,
      session_id: execution.externalSessionId,
      turn_id: executionTargetTurnId(execution),
      raw_prompt_digest: executionPromptDigest(execution),
      runtime_config_digest: executionRuntimeDigest(execution),
      ...(session.agentExecutionId === undefined
        ? {}
        : { agent_execution_id: session.agentExecutionId }),
      worktrees: execution.worktrees.map((worktree) => ({
        ...(worktree.worktreeId === undefined
          ? {}
          : { worktree_id: worktree.worktreeId }),
        ...(worktree.repositoryId === undefined
          ? {}
          : { repository_id: worktree.repositoryId }),
        ...(worktree.branch === undefined ? {} : { branch: worktree.branch }),
      })),
    },
    diff: {
      artifact: {
        kind: patchRef.kind,
        uri: patchRef.uri,
        digest: patchRef.digest,
        ...(patchRef.logicalId === undefined
          ? {}
          : { logical_id: patchRef.logicalId }),
        ...(patchRef.revision === undefined
          ? {}
          : { revision: patchRef.revision }),
      },
      kandev_snapshot: {
        kind: kandevDiffRef.kind,
        uri: kandevDiffRef.uri,
        digest: kandevDiffRef.digest,
      },
      base_commit: diff.baseCommit,
      head_commit: diff.headCommit,
      local_head_commit: localSnapshot.headCommit,
      worktree_status_digest: sha256Digest(localSnapshot.statusBytes),
      total_commits: diff.totalCommits,
      file_count: Object.keys(diff.files).length,
    },
  };
}

export class KandevRunCoordinator implements AgentRunExecutionPort<
  LaunchKandevRunInput,
  LaunchedKandevRun
> {
  readonly #kernel: CandidateKernelPort;
  readonly #client: KandevCoordinatorClient;
  readonly #artifacts: ContentAddressedArtifactStore;
  readonly #neutralKandevContextDigest: Sha256Digest;
  readonly #worktreeInspector: AgentWorktreeInspector;
  readonly #workspaceBoundary: AgentWorkspaceBoundary;
  readonly #unknownStartFenceClock: M1UnknownStartFenceClock;

  constructor(
    kernel: CandidateKernelPort,
    client: KandevCoordinatorClient,
    artifacts: ContentAddressedArtifactStore,
    options: KandevRunCoordinatorOptions,
  ) {
    this.#kernel = kernel;
    this.#client = client;
    this.#artifacts = artifacts;
    this.#neutralKandevContextDigest =
      options.neutralKandevContextDigest ??
      AUDITED_NEUTRAL_KANDEV_CONTEXT_DIGEST;
    this.#worktreeInspector =
      options.worktreeInspector ??
      new HostGitWorktreeInspector(
        options.workspaceBoundary.root,
        options.workspaceBoundary.controlRoot,
      );
    this.#workspaceBoundary = options.workspaceBoundary;
    this.#unknownStartFenceClock =
      options.unknownStartFenceClock ?? {
        now: Date.now,
        sleep: async (delayMs) => {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, delayMs);
          });
        },
      };
    if (!isSha256Digest(this.#neutralKandevContextDigest)) {
      throw new Error(
        "neutralKandevContextDigest must be a SHA-256 digest",
      );
    }
  }

  async launch(input: LaunchKandevRunInput): Promise<LaunchedKandevRun> {
    const run = assertAuthoritativeRun(this.#kernel, input.run);
    if (run.agent.adapterId !== ADAPTER_ID) {
      throw new Error(`Unsupported adapter: ${run.agent.adapterId}`);
    }
    assertWorktreeExecutor(input);
    const repositories = canonicalSourceRepositories(
      input.repositories,
      this.#workspaceBoundary,
    );
    const sourcePath = repositories[0]?.localPath;
    if (sourcePath === undefined) {
      throw new Error("M1 canonical source repository path is missing");
    }
    if (input.deadlineAt !== undefined) {
      assertTimestamp(input.deadlineAt, "deadlineAt");
      if (Date.parse(input.deadlineAt) <= Date.now()) {
        throw new KandevRunDeadlineExceededError(run.runId);
      }
    }
    assertRunIsUnbound(this.#kernel, run.runId);

    const context = this.#kernel.contextForRun(run.runId);
    const baseCommit = expectedBaseCommit(context);
    const prompt = buildPinnedRunPrompt(
      run,
      context,
      input.instruction,
      (reference) => this.#artifacts.read(reference.digest, reference.kind),
    );
    await this.#client.connect();
    const agent = await this.#client.negotiateAgent(run.agent.tool, {
      ...(input.agentProfileId === undefined
        ? {}
        : { profileId: input.agentProfileId }),
      ...(run.agent.model === undefined ? {} : { model: run.agent.model }),
      requireReady: true,
    });
    const profile = profileForRun(run, agent, input.agentProfileId);
    const [agentMcpConfig, executorProfile, workflow] = await Promise.all([
      this.#client.getAgentProfileMcpConfig(profile.id),
      this.#client.getExecutorProfile(input.executorProfileId),
      this.#client.getWorkflowSnapshot(input.workflowId),
    ]);
    assertSafeAgentMcpConfig(agentMcpConfig, profile.id);
    assertSafeExecutorProfile(executorProfile, input);
    assertNeutralWorkflowStep(workflow, input);
    const agentConfigDigest = agentControlPlaneDigest(agent, agentMcpConfig);

    const createdTask = await this.#client.createTask({
      workspaceId: input.workspaceId,
      workflowId: input.workflowId,
      workflowStepId: input.workflowStepId,
      title: input.title,
      description: prompt,
      repositories,
      metadata: taskMetadata(run),
      startAgent: false,
      agentProfileId: profile.id,
      executorId: input.executorId,
      executorProfileId: input.executorProfileId,
    });
    let task: KandevTask;
    let repositoryId: string;
    let repository: KandevRepository;
    let repositoryScripts: KandevRepositoryScriptPage;
    try {
      task = await this.#client.getTask(createdTask.id);
      if (task.id !== createdTask.id) {
        throw new Error("Kandev returned an unexpected authoritative Task");
      }
      repositoryId = authoritativeTaskRepositoryId(task, input, prompt);
      [repository, repositoryScripts] = await Promise.all([
        this.#client.getRepository(repositoryId),
        this.#client.listRepositoryScripts(repositoryId),
      ]);
      assertSafeRepository(
        repository,
        repositoryScripts,
        input,
        repositoryId,
        sourcePath,
      );
    } catch (error) {
      await this.#stopTaskSessionsBestEffort(
        createdTask.id,
        nonEmpty(createdTask.sessionId) ? [createdTask.sessionId] : [],
        "GameStudioFlow rejected an invalid authoritative Task",
      );
      throw error;
    }
    const infrastructureDigest = infrastructureControlPlaneDigest(
      executorProfile,
      workflow,
      repository,
      repositoryScripts,
    );
    const taskDigest = taskControlPlaneDigest(task);
    const expected: ExpectedSessionBinding = {
      taskId: task.id,
      agentTool: run.agent.tool,
      agentId: agent.agentId,
      agentName: agent.agentName,
      agentProfileId: profile.id,
      agentProfileName: profile.name,
      executorId: input.executorId,
      executorProfileId: input.executorProfileId,
      baseCommit,
      model: profile.model,
      repositoryId,
      promptDigest: sha256Digest(prompt),
      agentControlPlaneDigest: agentConfigDigest,
      infrastructureControlPlaneDigest: infrastructureDigest,
      taskControlPlaneDigest: taskDigest,
      workspaceId: input.workspaceId,
      workflowId: input.workflowId,
      workflowStepId: input.workflowStepId,
      neutralKandevContextDigest: this.#neutralKandevContextDigest,
    };

    const existingSessions = await this.#client.listTaskSessions(task.id);
    if (existingSessions.total !== existingSessions.sessions.length) {
      throw new Error(
        "M1 cannot prove Task Session state from an incomplete Session page",
      );
    }
    const preexistingSessionIds = new Set(
      existingSessions.sessions.map((session) => session.id),
    );
    if (nonEmpty(task.sessionId)) {
      preexistingSessionIds.add(task.sessionId);
    }
    if (
      preexistingSessionIds.size > 0 ||
      nonEmpty(task.agentExecutionId)
    ) {
      await this.#stopSessionIdsBestEffort(
        [...preexistingSessionIds],
        "GameStudioFlow refused a task whose workflow already started a Session",
      );
      throw new Error(
        "Kandev task workflow started a Session before M1 prepare; refusing an uncontrolled launch",
      );
    }
    await this.#client.subscribeTask(task.id);
    const setupDeadline = Math.min(
      Date.now() + LAUNCH_SETUP_TIMEOUT_MS,
      input.deadlineAt === undefined
        ? Number.POSITIVE_INFINITY
        : Date.parse(input.deadlineAt),
    );
    if (setupDeadline <= Date.now()) {
      throw new Error("Kandev launch deadline expired before session.launch");
    }
    await assertCurrentControlPlane(this.#client, expected);
    let prepare: LaunchSessionResult;
    try {
      prepare = await this.#client.launchSession({
        taskId: task.id,
        intent: "prepare",
        agentProfileId: profile.id,
        executorId: input.executorId,
        executorProfileId: input.executorProfileId,
        launchWorkspace: true,
      });
    } catch (error) {
      await this.#recoverUnknownLaunch(task.id, setupDeadline);
      throw error;
    }
    if (prepare.sessionId === undefined) {
      await this.#recoverUnknownLaunch(task.id, setupDeadline);
      throw new Error("Kandev prepare omitted session_id");
    }
    try {
      if (prepare.taskId !== task.id) {
        throw new Error("Kandev prepare result is bound to an unexpected task");
      }
      await this.#client.subscribeSession(prepare.sessionId);

      const prepared = await waitForPreparedReadiness(
        this.#client,
        prepare.sessionId,
        expected,
        repositories,
        this.#workspaceBoundary,
        setupDeadline,
      );
      const preparedSession = prepared.view.session;
      const preparedAgentExecutionId = preparedSession.agentExecutionId;
      if (!nonEmpty(preparedAgentExecutionId)) {
        throw new Error(
          "Kandev prepared Session is missing its runtime agent execution ID",
        );
      }
      if (
        prepare.agentExecutionId !== undefined &&
        prepare.agentExecutionId !== preparedAgentExecutionId
      ) {
        throw new Error(
          "Kandev prepare and Session disagree on the runtime agent execution ID",
        );
      }
      let execution = this.#kernel.bindExecution(run.runId, {
        adapterId: ADAPTER_ID,
        externalTaskId: task.id,
        externalSessionId: preparedSession.id,
        externalExecutionId: preparedAgentExecutionId,
        context: run.baseContext,
        worktrees: prepared.worktrees,
        ...(input.deadlineAt === undefined
          ? {}
          : { deadlineAt: input.deadlineAt }),
        metadata: {
          agent_type: agent.agentName,
          agent_tool: run.agent.tool,
          expected_agent_id: agent.agentId,
          expected_agent_name: agent.agentName,
          agent_profile_id: profile.id,
          expected_agent_profile_name: profile.name,
          executor_id: input.executorId,
          executor_profile_id: input.executorProfileId,
          expected_base_commit: baseCommit,
          expected_agent_model: profile.model,
          expected_repository_id: repositoryId,
          expected_prompt_digest: sha256Digest(prompt),
          expected_agent_control_plane_digest: agentConfigDigest,
          expected_infrastructure_control_plane_digest:
            infrastructureDigest,
          expected_task_control_plane_digest: taskDigest,
          expected_workspace_id: input.workspaceId,
          expected_workflow_id: input.workflowId,
          expected_workflow_step_id: input.workflowStepId,
          expected_kandev_context_template_digest:
            this.#neutralKandevContextDigest,
          runtime_attestation_version: RUNTIME_ATTESTATION_VERSION,
          source_path: sourcePath,
        },
      });
      assertPersistedSessionBinding(execution, preparedSession);
      await assertCurrentControlPlane(this.#client, expected);

      let launch: LaunchSessionResult;
      try {
        launch = await this.#client.launchSession({
          taskId: task.id,
          intent: "start_created",
          sessionId: preparedSession.id,
          agentProfileId: profile.id,
          prompt,
          executorId: input.executorId,
          executorProfileId: input.executorProfileId,
        });
      } catch (error) {
        await this.#fenceUnknownStart(
          task.id,
          preparedSession.id,
        );
        throw error;
      }
      if (
        launch.taskId !== task.id ||
        launch.sessionId !== preparedSession.id
      ) {
        await this.#fenceUnknownStart(
          task.id,
          preparedSession.id,
        );
        throw new Error(
          "Kandev start_created result does not match the bound Session",
        );
      }

      const started = await waitForStartedReadiness(
        this.#client,
        execution,
        expected,
        setupDeadline,
      );
      await assertCurrentControlPlane(this.#client, expected);
      const {
        view,
        targetTurn,
        rawPromptDigest,
        runtimeDigest,
      } = started;
      const { session } = view;
      if (
        launch.agentExecutionId !== undefined &&
        session.agentExecutionId !== undefined &&
        launch.agentExecutionId !== session.agentExecutionId
      ) {
        throw new Error(
          "Kandev launch and Session disagree on the agent execution ID",
        );
      }
      execution = this.#kernel.pinExecutionTurn(run.runId, {
        adapterId: ADAPTER_ID,
        externalTaskId: task.id,
        externalSessionId: session.id,
        externalTurnId: targetTurn.id,
        externalPromptDigest: rawPromptDigest,
        externalRuntimeDigest: runtimeDigest,
      });
      const observed = this.#kernel.observeExecution(
        run.runId,
        observation(
          execution,
          session,
          view.turns,
          view.messages,
          targetTurn.id,
        ),
      ).execution;
      if (observed.externalExecutionId !== session.agentExecutionId) {
        throw new Error(
          "Kandev agent execution ID was not persisted with the Run",
        );
      }
      return {
        task,
        launch,
        agent,
        execution: observed,
      };
    } catch (error) {
      try {
        this.#terminalizeIfBound(
          run.runId,
          "FAILED",
          "M1 launch validation failed",
        );
      } finally {
        await this.#stopTaskSessionsBestEffort(
          task.id,
          [prepare.sessionId],
          "GameStudioFlow rejected an invalid M1 launch",
        );
      }
      throw error;
    }
  }

  async reconcile(runId: string): Promise<RunExecution> {
    const execution = this.#kernel.execution(runId);
    const existingOutput = this.#kernel.outputForRun(runId);
    try {
      const expected = expectedSessionBindingFromExecution(execution);
      const [page, view] = await Promise.all([
        this.#client.listTaskSessions(execution.externalTaskId),
        readAuthoritativeSession(
          this.#client,
          execution.externalSessionId,
        ),
        assertCurrentControlPlane(this.#client, expected),
      ]);
      assertTaskSessionPage(page, execution.externalSessionId);
      const { session } = view;
      const attestationVersion = runtimeAttestationVersion(execution);
      assertPersistedSessionBinding(
        execution,
        session,
        attestationVersion === 2 ? "runtime-attested" : "exact",
      );
      assertPinnedTurnSet(
        view.turns,
        executionTargetTurnId(execution),
      );
      assertPinnedPromptMessage(
        view.messages,
        executionTargetTurnId(execution),
        requiredExecutionMetadata(execution, "expected_prompt_digest"),
        execution.externalTaskId,
        execution.externalSessionId,
        execution.externalPromptDigest,
        expected.neutralKandevContextDigest,
      );
      const targetTurn = view.turns[0];
      if (targetTurn === undefined) {
        throw new Error("Kandev target turn is missing");
      }
      if (attestationVersion === 2) {
        inspectRuntimeAttestation(
          session,
          targetTurn,
          expected,
          true,
          execution.externalRuntimeDigest,
        );
      } else {
        assertTurnRuntimeSnapshot(
          targetTurn,
          session,
          expected,
          execution.externalRuntimeDigest,
        );
      }
      if (existingOutput !== undefined) {
        const [local, status] = await Promise.all([
          Promise.resolve(this.#worktreeInspector.snapshot(execution)),
          this.#client.getTaskSessionStatus(
            execution.externalTaskId,
            execution.externalSessionId,
          ),
        ]);
        assertSealedOutputReceipt(
          existingOutput,
          execution,
          view,
          local,
          status,
        );
        return execution;
      }
      return this.#kernel.observeExecution(
        runId,
        observation(
          execution,
          session,
          view.turns,
          view.messages,
          executionTargetTurnId(execution),
        ),
      ).execution;
    } catch (error) {
      try {
        this.#terminalizeIfBound(
          runId,
          "FAILED",
          "M1 authoritative snapshot validation failed",
        );
      } finally {
        await this.#stopTaskSessionsBestEffort(
          execution.externalTaskId,
          [execution.externalSessionId],
          "GameStudioFlow rejected an invalid authoritative M1 snapshot",
          existingOutput === undefined ? [] : [execution.externalSessionId],
        );
      }
      throw error;
    }
  }

  async collectOutcome(run: RunEnvelope): Promise<AgentRunOutcome> {
    return this.#collectOutcome(run, () => false);
  }

  async collectCandidate(run: RunEnvelope): Promise<OutputEnvelope> {
    const outcome = await this.collectOutcome(run);
    if (outcome.kind !== "candidate") {
      throw new Error("M1 Agent Turn produced a text response, not a candidate");
    }
    return outcome.output;
  }

  /**
   * Revalidates the authoritative Kandev control plane, immutable turn,
   * prompt/runtime provenance, local worktree, and persisted seal receipt.
   * Promotion entrypoints must call this immediately before the Kernel gate.
   */
  async verifyPromotionFreshness(runId: string): Promise<RunExecution> {
    return this.reconcile(runId);
  }

  async #sealOutcomeSession(
    execution: RunExecution,
    notAfter: string | undefined,
  ): Promise<{
    readonly view: AuthoritativeSessionView;
    readonly local: LocalWorktreeSnapshot;
  }> {
    const sealDeadline = Date.now() + 30_000;
    const runDeadline = notAfter === undefined
      ? Number.POSITIVE_INFINITY
      : Date.parse(notAfter);
    const deadline = Math.min(sealDeadline, runDeadline);
    let previousLocalFingerprint: string | undefined;
    let stopError: unknown;
    let observationError: unknown;
    try {
      await this.#client.stopSession(execution.externalSessionId, {
        reason: "GameStudioFlow sealed the immutable M1 candidate",
        force: true,
      });
    } catch (error) {
      // The response may be lost after Kandev accepted the stop. Prove the
      // outcome through status observations instead of mutating twice.
      stopError = error;
    }
    for (;;) {
      let observation: {
        readonly view: AuthoritativeSessionView;
        readonly status: Awaited<ReturnType<KandevClient["getTaskSessionStatus"]>>;
        readonly local: LocalWorktreeSnapshot;
      };
      try {
        const [view, status] = await Promise.all([
          readBoundAuthoritativeSession(this.#client, execution),
          this.#client.getTaskSessionStatus(
            execution.externalTaskId,
            execution.externalSessionId,
          ),
        ]);
        observation = {
          view,
          status,
          local: this.#worktreeInspector.snapshot(execution),
        };
        observationError = undefined;
      } catch (error) {
        // A transient authoritative read failure after the one allowed stop
        // request is an unknown result, not permission to mutate again.
        observationError = error;
        if (Date.now() >= deadline) {
          if (runDeadline <= sealDeadline) {
            throw new KandevRunDeadlineExceededError(execution.runId);
          }
          throw new Error(
            "M1 could not read the stopped Kandev Session before the seal deadline",
            { cause: stopError ?? observationError },
          );
        }
        await new Promise<void>((resolve) => {
          setTimeout(resolve, LAUNCH_READINESS_POLL_MS);
        });
        continue;
      }
      const { view, status, local } = observation;
      const quiescent =
        view.session.normalizedState === "cancelled" &&
        // Pinned Kandev may report false while asynchronous runtime teardown
        // is still finishing. Treat this as one quiescence signal; the strict
        // turn/provenance checks and consecutive Git fingerprints remain
        // necessary, and the resulting seal is not an irreversible close.
        status.normalizedState === "cancelled" &&
        !status.isAgentRunning &&
        view.session.activeSubagentCount === 0 &&
        view.session.foregroundActivity !== "generating" &&
        view.session.foregroundActivity !== "background";
      if (quiescent && previousLocalFingerprint === local.fingerprint) {
        candidateProvenanceFingerprint(execution, view);
        return { view, local };
      }
      if (
        view.session.normalizedState === "failed" ||
        view.session.normalizedState === "completed" ||
        status.normalizedState === "failed" ||
        status.normalizedState === "completed"
      ) {
        throw new Error(
          `Kandev Session cannot be sealed from ${view.session.normalizedState}/${status.normalizedState}`,
        );
      }
      if (Date.now() >= deadline) {
        if (runDeadline <= sealDeadline) {
          throw new KandevRunDeadlineExceededError(execution.runId);
        }
        const message =
          "M1 could not prove the Kandev Session was cancelled and quiescent";
        throw stopError === undefined
          ? new Error(message)
          : new Error(message, { cause: stopError });
      }
      previousLocalFingerprint = quiescent ? local.fingerprint : undefined;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, LAUNCH_READINESS_POLL_MS);
      });
    }
  }

  async #collectOutcome(
    suppliedRun: RunEnvelope,
    shouldAbort: () => boolean,
    notAfter?: string,
  ): Promise<AgentRunOutcome> {
    const run = assertAuthoritativeRun(this.#kernel, suppliedRun);
    const execution = await this.reconcile(run.runId);
    if (execution.state !== "CANDIDATE_READY") {
      throw new Error(
        `Kandev execution is not candidate-ready (${execution.state})`,
      );
    }
    const existingOutput = this.#kernel.outputForRun(run.runId);
    if (existingOutput !== undefined) {
      assertExistingOutputBinding(existingOutput, execution, run);
      return outcomeFromOutput(existingOutput);
    }
    const effectiveNotAfter = earlierDeadline(
      execution.deadlineAt,
      notAfter,
    );
    let sealStarted = false;
    try {
      const view = await readBoundAuthoritativeSession(
        this.#client,
        execution,
      );
      const beforeFingerprint = candidateFingerprint(execution, view);
      const beforeLocal = this.#worktreeInspector.snapshot(execution);
      if (
        shouldAbort() ||
        collectionDeadlineExpired(execution, effectiveNotAfter)
      ) {
        throw new KandevRunDeadlineExceededError(run.runId);
      }
      const diff = assertCompleteDiff(
        await this.#client.cumulativeDiff(execution.externalSessionId),
        execution.externalSessionId,
        requiredExecutionMetadata(execution, "expected_base_commit"),
      );
      if (diff.headCommit !== beforeLocal.headCommit) {
        throw new Error(
          "Kandev cumulative diff HEAD differs from the local worktree",
        );
      }
      const afterView = await readBoundAuthoritativeSession(
        this.#client,
        execution,
      );
      const afterFingerprint = candidateFingerprint(execution, afterView);
      const afterLocal = this.#worktreeInspector.snapshot(execution);
      if (
        afterFingerprint !== beforeFingerprint ||
        afterLocal.fingerprint !== beforeLocal.fingerprint
      ) {
        throw new Error(
          "Kandev candidate or local worktree changed while the diff was collected",
        );
      }
      const kandevChanged = Object.keys(diff.files).length > 0;
      const localChanged = afterLocal.patchBytes.byteLength > 0;
      if (kandevChanged !== localChanged) {
        throw new Error(
          "Kandev cumulative diff and the local worktree disagree about file changes",
        );
      }
      const expectedBaseCommit = requiredExecutionMetadata(
        execution,
        "expected_base_commit",
      );
      if (!kandevChanged) {
        if (run.taskKind !== "agent_request") {
          throw new Error("Kandev implementation turn produced no file changes");
        }
        if (
          afterLocal.statusBytes.byteLength !== 0 ||
          afterLocal.headCommit !== expectedBaseCommit ||
          diff.baseCommit !== expectedBaseCommit ||
          diff.headCommit !== expectedBaseCommit ||
          diff.totalCommits !== 0
        ) {
          throw new Error(
            "Text-only Agent Turn did not leave the repository at its frozen clean base",
          );
        }
      }
      if (
        shouldAbort() ||
        collectionDeadlineExpired(execution, effectiveNotAfter)
      ) {
        throw new KandevRunDeadlineExceededError(run.runId);
      }
      const provenanceFingerprint = candidateProvenanceFingerprint(
        execution,
        afterView,
      );
      sealStarted = true;
      const sealed = await this.#sealOutcomeSession(
        execution,
        effectiveNotAfter,
      );
      if (
        candidateProvenanceFingerprint(execution, sealed.view) !==
          provenanceFingerprint ||
        sealed.local.fingerprint !== afterLocal.fingerprint
      ) {
        throw new Error(
          "Kandev candidate changed while its Session was being sealed",
        );
      }
      const sharedMetadata = {
        adapter_id: ADAPTER_ID,
        external_task_id: execution.externalTaskId,
        external_session_id: execution.externalSessionId,
        raw_prompt_digest: executionPromptDigest(execution),
        runtime_config_digest: executionRuntimeDigest(execution),
        seal_provenance_digest: candidateProvenanceFingerprint(
          execution,
          sealed.view,
        ),
        sealed_worktree_fingerprint: sealed.local.fingerprint,
      } as const;

      if (!kandevChanged) {
        const response = extractFinalAgentOutcome(sealed.view.messages);
        if (response.kind !== "answer") {
          throw new Error(
            "Kandev Agent Turn produced neither a verified patch nor a final text response",
          );
        }
        const responseRef = this.#artifacts.put(
          "agent/text-response",
          response.text,
          {
            logicalId: `${run.runId}:agent-response`,
            revision: run.baseContext.revision,
          },
        );
        const output = this.#kernel.recordOutputOnce(run.runId, {
          basedOn: run.baseContext,
          artifact: responseRef,
          artifactBytes: response.text,
          agentSessionId: execution.externalSessionId,
          agentTurnId: executionTargetTurnId(execution),
          summary: response.text,
          metadata: {
            ...sharedMetadata,
            outcome_kind: "agent_response",
            response_message_id: response.messageId,
            response_digest: responseRef.digest,
          },
          ...(effectiveNotAfter === undefined
            ? {}
            : { notAfter: effectiveNotAfter }),
        });
        return outcomeFromOutput(output);
      }

      const diffBytes = canonicalJson(diff);
      const kandevDiffRef = this.#artifacts.put(
        "candidate/kandev-diff",
        diffBytes,
        {
          logicalId: `${run.runId}:kandev-diff`,
          revision: run.baseContext.revision,
        },
      );
      const patchRef = this.#artifacts.put("candidate/git-patch", sealed.local.patchBytes, {
        logicalId: `${run.runId}:patch`,
        revision: run.baseContext.revision,
      });
      const manifest = candidateManifest(
        run,
        execution,
        sealed.view.session,
        diff,
        patchRef,
        kandevDiffRef,
        sealed.local,
      );
      const manifestBytes = canonicalJson(manifest);
      const manifestRef = this.#artifacts.put(
        "candidate/kandev-manifest",
        manifestBytes,
        {
          logicalId: `${run.runId}:candidate`,
          revision: run.baseContext.revision,
        },
      );

      const output = this.#kernel.recordOutputOnce(run.runId, {
        basedOn: run.baseContext,
        artifact: manifestRef,
        artifactBytes: manifestBytes,
        agentSessionId: execution.externalSessionId,
        agentTurnId: executionTargetTurnId(execution),
        summary: `Kandev candidate with ${Object.keys(diff.files).length} changed file(s).`,
        metadata: {
          ...sharedMetadata,
          outcome_kind: "candidate",
          diff_digest: patchRef.digest,
          kandev_diff_digest: kandevDiffRef.digest,
        },
        ...(effectiveNotAfter === undefined
          ? {}
          : { notAfter: effectiveNotAfter }),
      });
      return { kind: "candidate", output };
    } catch (error) {
      const deadlineExceeded =
        error instanceof OutputDeadlineExceededError ||
        error instanceof KandevRunDeadlineExceededError;
      try {
        this.#terminalizeIfBound(
          run.runId,
          deadlineExceeded ? "CANCELLED" : "FAILED",
          deadlineExceeded
            ? "M1 outcome collection deadline exceeded"
            : "M1 outcome collection failed",
        );
      } finally {
        if (!sealStarted) {
          await this.#stopTaskSessionsBestEffort(
            execution.externalTaskId,
            [execution.externalSessionId],
            "GameStudioFlow rejected an unstable or incomplete M1 outcome",
            [execution.externalSessionId],
          );
        }
      }
      if (error instanceof OutputDeadlineExceededError) {
        throw new KandevRunDeadlineExceededError(run.runId);
      }
      throw error;
    }
  }

  async waitForOutcome(
    run: RunEnvelope,
    options: WaitForAgentRunOutcomeOptions,
  ): Promise<AgentRunOutcome> {
    if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1) {
      throw new Error("timeoutMs must be a positive integer");
    }
    const pollIntervalMs = options.pollIntervalMs ?? 1_000;
    if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 1) {
      throw new Error("pollIntervalMs must be a positive integer");
    }
    const execution = this.#kernel.execution(run.runId);
    const relativeDeadline = Date.now() + options.timeoutMs;
    const persistedDeadline =
      execution.deadlineAt === undefined
        ? Number.POSITIVE_INFINITY
        : Date.parse(execution.deadlineAt);
    const effectiveDeadline = Math.min(relativeDeadline, persistedDeadline);
    if (effectiveDeadline <= Date.now()) {
      await this.#cancelForDeadline(run.runId);
      throw new KandevRunDeadlineExceededError(run.runId);
    }
    try {
      await this.#client.connect();
      await this.#client.subscribeTask(execution.externalTaskId);
      await this.#client.subscribeSession(execution.externalSessionId);
    } catch (error) {
      try {
        this.#terminalizeIfBound(
          run.runId,
          "FAILED",
          "M1 Session subscription failed",
        );
      } finally {
        await this.#stopTaskSessionsBestEffort(
          execution.externalTaskId,
          [execution.externalSessionId],
          "GameStudioFlow could not subscribe to the bound M1 Session",
        );
      }
      throw error;
    }
    const timeoutMs = effectiveDeadline - Date.now();
    if (timeoutMs <= 0) {
      await this.#cancelForDeadline(run.runId);
      throw new KandevRunDeadlineExceededError(run.runId);
    }

    return new Promise<AgentRunOutcome>((resolve, reject) => {
      let settled = false;
      let reconciling = false;
      let deadlineTriggered = false;
      let unsubscribe: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let poller: ReturnType<typeof setInterval> | undefined;

      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        if (poller !== undefined) clearInterval(poller);
        unsubscribe?.();
      };

      const finish = (
        callback: (value: AgentRunOutcome) => void,
        value: AgentRunOutcome,
      ): void => {
        if (settled) return;
        settled = true;
        cleanup();
        callback(value);
      };
      const fail = (error: unknown): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const reconcile = async (): Promise<void> => {
        if (settled || reconciling) return;
        reconciling = true;
        try {
          const current = await this.reconcile(run.runId);
          if (settled) return;
          if (current.state === "CANDIDATE_READY") {
            const outcome = await this.#collectOutcome(
              run,
              () => deadlineTriggered,
              new Date(effectiveDeadline).toISOString(),
            );
            finish(resolve, outcome);
          } else if (
            current.state === "FAILED" ||
            current.state === "CANCELLED"
          ) {
            fail(new KandevRunTerminalError(run.runId, current.state));
          }
        } catch (error) {
          fail(error);
        } finally {
          reconciling = false;
        }
      };
      const onNotification = (event: NormalizedKandevEvent): void => {
        if (
          event.sessionId === execution.externalSessionId &&
          (
            event.kind === "turn_completed" ||
            event.kind === "session_state_changed" ||
            event.kind === "session_activity_changed"
          )
        ) {
          void reconcile();
        }
      };
      unsubscribe = this.#client.onNotification(onNotification);
      poller = setInterval(() => {
        void reconcile();
      }, pollIntervalMs);
      timer = setTimeout(() => {
        if (settled) return;
        deadlineTriggered = true;
        settled = true;
        cleanup();
        void this.#cancelForDeadline(run.runId).then(
          () => reject(new KandevRunDeadlineExceededError(run.runId)),
          reject,
        );
      }, timeoutMs);

      void reconcile();
    });
  }

  async waitForCandidate(
    run: RunEnvelope,
    options: WaitForAgentRunOutcomeOptions,
  ): Promise<OutputEnvelope> {
    const outcome = await this.waitForOutcome(run, options);
    if (outcome.kind !== "candidate") {
      throw new Error("M1 Agent Turn produced a text response, not a candidate");
    }
    return outcome.output;
  }

  async cancel(runId: string, reason = "cancelled by GameStudioFlow"): Promise<void> {
    const execution = this.#kernel.execution(runId);
    const deadline = Date.now() + CANCELLATION_SETTLE_TIMEOUT_MS;
    let initialError: unknown;
    let cancelError: unknown;
    let stopError: unknown;
    let shouldCancelTurn = false;

    try {
      const [view, status] = await Promise.all([
        readBoundAuthoritativeSession(this.#client, execution),
        this.#client.getTaskSessionStatus(
          execution.externalTaskId,
          execution.externalSessionId,
        ),
      ]);
      shouldCancelTurn =
        status.isAgentRunning ||
        view.session.foregroundActivity === "generating" ||
        view.session.foregroundActivity === "background";
      if (
        view.session.normalizedState === "cancelled" &&
        status.normalizedState === "cancelled" &&
        !status.isAgentRunning &&
        view.session.activeSubagentCount === 0 &&
        view.session.foregroundActivity !== "generating" &&
        view.session.foregroundActivity !== "background"
      ) {
        this.#terminalizeIfBound(runId, "CANCELLED", reason);
        return;
      }
    } catch (error) {
      // A failed preflight is not proof that an active turn exists. The
      // force-stop below can still terminate an active agent without risking
      // Kandev's idle-cancel path creating a new empty turn.
      initialError = error;
    }

    if (shouldCancelTurn) {
      try {
        await this.#client.cancelTurn(execution.externalSessionId);
      } catch (error) {
        cancelError = error;
      }
    }
    try {
      await this.#client.stopSession(execution.externalSessionId, {
        reason,
        force: true,
      });
    } catch (error) {
      // The stop response may be lost after the server accepted it. Resolve
      // the result only from authoritative observations below.
      stopError = error;
    }

    let previousQuiescent = false;
    let observationError: unknown;
    for (;;) {
      try {
        const [view, status] = await Promise.all([
          readBoundAuthoritativeSession(this.#client, execution),
          this.#client.getTaskSessionStatus(
            execution.externalTaskId,
            execution.externalSessionId,
          ),
        ]);
        const quiescent =
          view.session.normalizedState === "cancelled" &&
          status.normalizedState === "cancelled" &&
          !status.isAgentRunning &&
          view.session.activeSubagentCount === 0 &&
          view.session.foregroundActivity !== "generating" &&
          view.session.foregroundActivity !== "background";
        if (quiescent && previousQuiescent) {
          this.#terminalizeIfBound(runId, "CANCELLED", reason);
          return;
        }
        previousQuiescent = quiescent;
        observationError = undefined;
      } catch (error) {
        observationError = error;
        previousQuiescent = false;
      }

      if (Date.now() >= deadline) {
        throw new Error(
          `M1 could not prove Kandev Session cancellation for run ${runId}`,
          {
            cause:
              observationError ?? stopError ?? cancelError ?? initialError,
          },
        );
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, LAUNCH_READINESS_POLL_MS);
      });
    }
  }

  async #cancelForDeadline(runId: string): Promise<void> {
    await this.cancel(runId, "GameStudioFlow run deadline exceeded");
  }

  #terminalizeIfBound(
    runId: string,
    state: "FAILED" | "CANCELLED",
    reason: string,
  ): RunExecution | undefined {
    let execution: RunExecution;
    try {
      execution = this.#kernel.execution(runId);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === `Unknown execution for run: ${runId}`
      ) {
        return undefined;
      }
      throw error;
    }
    if (
      execution.state === "FAILED" ||
      execution.state === "CANCELLED"
    ) {
      return execution;
    }
    return this.#kernel.terminalizeExecution(runId, { state, reason });
  }

  async #recoverUnknownLaunch(
    taskId: string,
    setupDeadline: number,
  ): Promise<void> {
    const recoveryDeadline = Math.min(
      setupDeadline,
      Date.now() + UNKNOWN_LAUNCH_SETTLE_MS,
    );
    for (;;) {
      try {
        const page = await this.#client.listTaskSessions(taskId);
        if (page.sessions.length > 0) {
          await this.#stopSessionIdsBestEffort(
            page.sessions.map((session) => session.id),
            "GameStudioFlow recovered an unknown-result M1 launch",
          );
          return;
        }
      } catch {
        // Keep polling within the bounded recovery window. The original
        // launch error remains the caller-visible failure.
      }
      const remaining = recoveryDeadline - Date.now();
      if (remaining <= 0) return;
      await new Promise<void>((resolve) => {
        setTimeout(
          resolve,
          Math.min(LAUNCH_READINESS_POLL_MS, remaining),
        );
      });
    }
  }

  async #fenceUnknownStart(
    taskId: string,
    sessionId: string,
  ): Promise<void> {
    const deadline =
      this.#unknownStartFenceClock.now() + UNKNOWN_START_FENCE_MS;
    for (;;) {
      try {
        await this.#client.connect();
      } catch {
        // A later iteration still has the full audited launch window to
          // reconnect and stop a handler whose response was lost.
      }
      try {
        const page = await this.#client.listTaskSessions(taskId);
        for (const session of page.sessions) {
          if (session.id !== sessionId) {
            await this.#stopSessionBestEffort(
              session.id,
              "GameStudioFlow fenced an unexpected sibling Session",
            );
          }
        }
      } catch {
        // The known bound Session is still stopped directly below.
      }
      try {
        await this.#client.cancelTurn(sessionId);
      } catch {
        // Pre-registration cancellation can race the accepted launch.
      }
      try {
        await this.#client.stopSession(sessionId, {
          reason:
            "GameStudioFlow fenced an unknown-result M1 agent start",
          force: true,
        });
      } catch {
        // Retry through the full backend operation window.
      }

      const remaining = deadline - this.#unknownStartFenceClock.now();
      if (remaining <= 0) break;
      await this.#unknownStartFenceClock.sleep(
        Math.min(UNKNOWN_START_FENCE_POLL_MS, remaining),
      );
    }

    const [page, session] = await Promise.all([
      this.#client.listTaskSessions(taskId),
      this.#client.getSession(sessionId),
    ]);
    assertTaskSessionPage(page, sessionId);
    if (
      session.id !== sessionId ||
      session.taskId !== taskId ||
      session.normalizedState !== "cancelled" ||
      session.activeSubagentCount !== 0 ||
      session.foregroundActivity === "generating" ||
      session.foregroundActivity === "background"
    ) {
      throw new Error(
        "M1 could not fence the unknown-result Kandev agent start",
      );
    }
  }

  async #stopTaskSessionsBestEffort(
    taskId: string,
    knownSessionIds: readonly string[],
    reason: string,
    sessionsWithCompletedTurns: readonly string[] = [],
  ): Promise<void> {
    const sessionIds = new Set(knownSessionIds);
    try {
      const page = await this.#client.listTaskSessions(taskId);
      for (const session of page.sessions) sessionIds.add(session.id);
    } catch {
      // The known Session ID remains sufficient for a direct cleanup attempt.
    }
    await this.#stopSessionIdsBestEffort(
      [...sessionIds],
      reason,
      new Set(sessionsWithCompletedTurns),
    );
  }

  async #stopSessionIdsBestEffort(
    sessionIds: readonly string[],
    reason: string,
    sessionsWithCompletedTurns: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    for (const sessionId of new Set(sessionIds)) {
      await this.#stopSessionBestEffort(
        sessionId,
        reason,
        !sessionsWithCompletedTurns.has(sessionId),
      );
    }
  }

  async #stopSessionBestEffort(
    sessionId: string,
    reason: string,
    cancelTurn = true,
  ): Promise<void> {
    if (cancelTurn) {
      try {
        await this.#client.cancelTurn(sessionId);
      } catch {
        // Best effort: session.stop remains the final safety action.
      }
    }
    try {
      await this.#client.stopSession(sessionId, {
        reason,
        force: true,
      });
    } catch {
      // Preserve the validation/setup error that triggered this shutdown.
    }
  }
}
