export type JsonPrimitive = boolean | number | string | null;
export type JsonValue =
  | JsonPrimitive
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };
export type JsonObject = Readonly<Record<string, JsonValue>>;

export interface KandevWebSocketMessageEvent {
  readonly data: unknown;
}

export interface KandevWebSocketCloseEvent {
  readonly code?: number;
  readonly reason?: string;
  readonly wasClean?: boolean;
}

export interface KandevWebSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: KandevWebSocketMessageEvent) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: KandevWebSocketCloseEvent) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export type KandevWebSocketFactory =
  (url: string) => KandevWebSocketLike;

export interface KandevClientOptions {
  readonly baseUrl: string | URL;
  readonly token?: string;
  readonly requestTimeoutMs?: number;
  readonly connectTimeoutMs?: number;
  readonly webSocketPath?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly webSocketFactory?: KandevWebSocketFactory;
}

export type KandevConnectionState =
  | "connecting"
  | "connected"
  | "disconnected"
  | "closed";

/**
 * Transport lifecycle hint. It never proves Kandev task/session state; callers
 * must still reconcile authoritative execution state after reconnecting.
 */
export interface KandevConnectionStateEvent {
  readonly state: KandevConnectionState;
  readonly reason?: string;
  readonly code?: number;
}

export type KandevConnectionStateListener =
  (event: KandevConnectionStateEvent) => void;

export type KandevCapabilityStatus =
  | "probing"
  | "ok"
  | "auth_required"
  | "not_installed"
  | "failed"
  | "not_configured";

export interface KandevModelCapability {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly provider?: string;
  readonly contextWindow?: number;
  readonly isDefault?: boolean;
}

export interface KandevModeCapability {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

export interface KandevProfileCliFlag {
  readonly description: string;
  readonly flag: string;
  readonly enabled: boolean;
}

/**
 * Security-safe projection of an environment entry. Values and secret-store
 * identifiers intentionally never cross the adapter boundary.
 */
export interface KandevEnvironmentBinding {
  readonly key: string;
  readonly source: "literal" | "secret";
}

export interface KandevAgentProfile {
  readonly id: string;
  readonly agentId: string;
  readonly name: string;
  readonly model: string;
  readonly mode?: string;
  readonly configOptions: Readonly<Record<string, string>>;
  readonly autoApprove: boolean;
  readonly cliFlags: readonly KandevProfileCliFlag[];
  readonly envVars: readonly KandevEnvironmentBinding[];
  readonly cliPassthrough: boolean;
  readonly commandPrefix: string;
}

export type KandevMcpServerType =
  | "stdio"
  | "http"
  | "sse"
  | "streamable_http";

export type KandevMcpServerMode = "auto" | "shared" | "per_session";

/**
 * Security-safe projection of an MCP server definition. Secret-bearing
 * headers, environment values, URLs, commands, and argv are validated but not
 * returned; M1 only needs to prove that the server map is empty.
 */
export interface KandevMcpServerSafety {
  readonly name: string;
  readonly type?: KandevMcpServerType;
  readonly mode?: KandevMcpServerMode;
  readonly hasCommand: boolean;
  readonly argumentCount: number;
  readonly environmentKeys: readonly string[];
  readonly hasUrl: boolean;
  readonly headerNames: readonly string[];
  readonly hasMeta: boolean;
  readonly hasExtra: boolean;
}

export interface KandevAgentProfileMcpConfig {
  readonly profileId: string;
  readonly enabled: boolean;
  readonly servers: Readonly<Record<string, KandevMcpServerSafety>>;
  readonly meta?: JsonObject;
}

export type KandevExecutorType =
  | "local"
  | "worktree"
  | "local_docker"
  | "remote_docker"
  | "sprites"
  | "ssh"
  | "mock_remote";

export interface KandevExecutorProfile {
  readonly id: string;
  readonly executorId: string;
  readonly executorType: KandevExecutorType;
  readonly executorName: string;
  readonly name: string;
  readonly mcpPolicy: string;
  readonly config: Readonly<Record<string, string>>;
  readonly prepareScript: string;
  readonly cleanupScript: string;
  readonly envVars: readonly KandevEnvironmentBinding[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface KandevExecutorProfilePage {
  readonly profiles: readonly KandevExecutorProfile[];
  readonly total: number;
}

export type KandevRepositorySourceType = "local" | "provider";

export interface KandevRepository {
  readonly id: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly sourceType: KandevRepositorySourceType;
  readonly localPath: string;
  readonly provider: string;
  readonly providerRepoId: string;
  readonly providerHost: string;
  readonly providerOwner: string;
  readonly providerName: string;
  readonly remoteUrl: string;
  readonly defaultBranch: string;
  readonly worktreeBranchPrefix: string;
  readonly worktreeBranchTemplate: string;
  readonly pullBeforeWorktree: boolean;
  readonly setupScript: string;
  readonly cleanupScript: string;
  readonly devScript: string;
  readonly copyFiles: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface KandevRepositoryScript {
  readonly id: string;
  readonly repositoryId: string;
  readonly name: string;
  readonly command: string;
  readonly position: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface KandevRepositoryScriptPage {
  readonly scripts: readonly KandevRepositoryScript[];
  readonly total: number;
}

export interface KandevWorkflowStepAction {
  readonly type: string;
  readonly config: JsonObject;
}

export interface KandevWorkflowStepEvents {
  readonly onEnter: readonly KandevWorkflowStepAction[];
  readonly onTurnStart: readonly KandevWorkflowStepAction[];
  readonly onTurnComplete: readonly KandevWorkflowStepAction[];
  readonly onExit: readonly KandevWorkflowStepAction[];
  readonly onComment: readonly KandevWorkflowStepAction[];
  readonly onBlockerResolved: readonly KandevWorkflowStepAction[];
  readonly onChildrenCompleted: readonly KandevWorkflowStepAction[];
  readonly onApprovalResolved: readonly KandevWorkflowStepAction[];
  readonly onHeartbeat: readonly KandevWorkflowStepAction[];
  readonly onBudgetAlert: readonly KandevWorkflowStepAction[];
  readonly onAgentError: readonly KandevWorkflowStepAction[];
}

export interface KandevWorkflow {
  readonly id: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly description?: string;
  readonly agentProfileId?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface KandevWorkflowStep {
  readonly id: string;
  readonly workflowId: string;
  readonly name: string;
  readonly position: number;
  readonly prompt: string;
  readonly agentProfileId?: string;
  readonly autoAdvanceRequiresSignal: boolean;
  readonly events: KandevWorkflowStepEvents;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface KandevWorkflowSnapshot {
  readonly workflow: KandevWorkflow;
  readonly steps: readonly KandevWorkflowStep[];
  readonly taskIds: readonly string[];
}

export interface NegotiateAgentOptions {
  readonly profileId?: string;
  readonly profileName?: string;
  readonly model?: string;
  readonly mode?: string;
  readonly refresh?: boolean;
  readonly requireReady?: boolean;
}

export interface NegotiatedAgent {
  readonly requestedAlias: string;
  readonly agentName: string;
  readonly agentId: string;
  readonly profile: KandevAgentProfile;
  readonly status: KandevCapabilityStatus;
  readonly ready: boolean;
  readonly models: readonly KandevModelCapability[];
  readonly modes: readonly KandevModeCapability[];
  readonly selectedModel?: string;
  readonly selectedMode?: string;
  readonly currentModelId?: string;
  readonly currentModeId?: string;
  readonly error?: string;
}

export type KandevTaskState =
  | "TODO"
  | "CREATED"
  | "SCHEDULING"
  | "IN_PROGRESS"
  | "REVIEW"
  | "BLOCKED"
  | "WAITING_FOR_INPUT"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED";

export type NormalizedTaskState =
  | "todo"
  | "created"
  | "scheduling"
  | "in_progress"
  | "review"
  | "blocked"
  | "waiting_for_input"
  | "completed"
  | "failed"
  | "cancelled";

export type KandevSessionState =
  | "CREATED"
  | "STARTING"
  | "RUNNING"
  | "IDLE"
  | "WAITING_FOR_INPUT"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED";

export type NormalizedSessionState =
  | "created"
  | "starting"
  | "running"
  | "idle"
  | "waiting_for_input"
  | "completed"
  | "failed"
  | "cancelled";

export type KandevForegroundActivity = "generating" | "background";

export interface KandevMessageAttachment {
  readonly type: "image" | "audio" | "resource";
  readonly data: string;
  readonly mimeType: string;
  readonly name?: string;
  readonly deliveryMode?: "prompt" | "path";
}

export interface KandevTaskRepositoryInput {
  readonly repositoryId?: string;
  readonly baseBranch?: string;
  readonly checkoutBranch?: string;
  readonly prNumber?: number;
  readonly localPath?: string;
  readonly name?: string;
  readonly defaultBranch?: string;
  readonly githubUrl?: string;
  readonly remoteUrl?: string;
  readonly provider?: string;
  readonly providerRepoId?: string;
  readonly providerOwner?: string;
  readonly providerName?: string;
}

export interface CreateTaskInput {
  readonly workspaceId: string;
  readonly workflowId: string;
  readonly workflowStepId: string;
  readonly title: string;
  readonly description?: string;
  readonly priority?: string;
  readonly state?: KandevTaskState;
  readonly repositories?: readonly KandevTaskRepositoryInput[];
  readonly position?: number;
  readonly metadata?: JsonObject;
  readonly startAgent?: boolean;
  readonly prepareSession?: boolean;
  readonly agentProfileId?: string;
  readonly executorId?: string;
  readonly executorProfileId?: string;
  readonly planMode?: boolean;
  readonly attachments?: readonly KandevMessageAttachment[];
  readonly parentId?: string;
  readonly workspacePath?: string;
}

export interface KandevTask {
  readonly id: string;
  readonly workspaceId: string;
  readonly workflowId: string;
  readonly workflowStepId: string;
  readonly title: string;
  readonly description: string;
  readonly state: KandevTaskState;
  readonly normalizedState: NormalizedTaskState;
  readonly priority: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly repositories: readonly KandevTaskRepository[];
  readonly metadata?: JsonObject;
  readonly sessionId?: string;
  readonly agentExecutionId?: string;
}

export interface KandevTaskRepository {
  readonly id: string;
  readonly taskId: string;
  readonly repositoryId: string;
  readonly baseBranch: string;
  readonly checkoutBranch?: string;
  readonly position: number;
  readonly metadata?: JsonObject;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SubscriptionAck {
  readonly success: true;
  readonly taskId?: string;
  readonly sessionId?: string;
}

export type KandevSessionIntent =
  | "prepare"
  | "start"
  | "start_created"
  | "resume"
  | "workflow_step"
  | "restore_workspace";

export interface LaunchSessionInput {
  readonly taskId: string;
  readonly intent: KandevSessionIntent;
  readonly sessionId?: string;
  readonly agentProfileId?: string;
  readonly executorId?: string;
  readonly executorProfileId?: string;
  readonly prompt?: string;
  readonly planMode?: boolean;
  readonly workflowStepId?: string;
  readonly priority?: string;
  readonly launchWorkspace?: boolean;
  readonly skipMessageRecord?: boolean;
  readonly autoStart?: boolean;
  readonly attachments?: readonly KandevMessageAttachment[];
}

export interface LaunchSessionResult {
  readonly success: true;
  readonly taskId: string;
  readonly sessionId?: string;
  readonly agentExecutionId?: string;
  readonly state: KandevSessionState;
  readonly normalizedState: NormalizedSessionState;
  readonly worktreePath?: string;
  readonly worktreeBranch?: string;
}

export interface CancelTurnResult {
  readonly success: true;
  readonly sessionId: string;
}

export interface RespondPermissionResult {
  readonly success: true;
  readonly sessionId: string;
  readonly pendingId: string;
}

export interface StopSessionOptions {
  readonly reason?: string;
  readonly force?: boolean;
}

export interface StopResult {
  readonly success: true;
}

/**
 * Runtime status returned by Kandev's task.session.status observation action.
 * This is Kandev's current liveness probe, not an attestation that asynchronous
 * runtime teardown has completed or that the Session cannot be resumed.
 */
export interface KandevTaskSessionStatus {
  readonly sessionId: string;
  readonly taskId: string;
  readonly state: KandevSessionState;
  readonly normalizedState: NormalizedSessionState;
  readonly isAgentRunning: boolean;
  readonly updatedAt?: string;
}

export interface KandevSessionWorktree {
  readonly id: string;
  readonly sessionId: string;
  readonly worktreeId: string;
  readonly repositoryId: string;
  readonly branchSlug?: string;
  readonly position: number;
  readonly worktreePath?: string;
  readonly worktreeBranch?: string;
  readonly createdAt: string;
}

export interface KandevSessionSnapshot {
  readonly id: string;
  readonly taskId: string;
  readonly name: string;
  readonly state: KandevSessionState;
  readonly normalizedState: NormalizedSessionState;
  readonly errorMessage?: string;
  readonly agentExecutionId?: string;
  readonly agentProfileId?: string;
  readonly executorId?: string;
  readonly executorProfileId?: string;
  readonly environmentId?: string;
  readonly taskEnvironmentId?: string;
  readonly baseBranch?: string;
  readonly baseCommitSha?: string;
  readonly worktreeId?: string;
  readonly worktreePath?: string;
  readonly worktreeBranch?: string;
  readonly worktrees: readonly KandevSessionWorktree[];
  readonly isPrimary: boolean;
  readonly isPassthrough: boolean;
  readonly foregroundActivity?: KandevForegroundActivity;
  readonly activeSubagentCount: number;
  readonly startedAt: string;
  readonly completedAt?: string;
  readonly updatedAt: string;
  readonly metadata?: JsonObject;
  readonly agentProfileSnapshot?: JsonObject;
}

export interface TaskSessionPage {
  readonly sessions: readonly KandevSessionSnapshot[];
  readonly total: number;
}

export type KandevMessageAuthorType = "user" | "agent";

export type KandevMessageType =
  | "message"
  | "content"
  | "tool_call"
  | "tool_edit"
  | "tool_read"
  | "tool_search"
  | "tool_execute"
  | "progress"
  | "log"
  | "error"
  | "status"
  | "thinking"
  | "todo"
  | "permission_request"
  | "clarification_request"
  | "script_execution"
  | "agent_plan";

export interface KandevMessage {
  readonly id: string;
  readonly sessionId: string;
  readonly taskId?: string;
  readonly turnId?: string;
  readonly authorType: KandevMessageAuthorType;
  readonly authorId?: string;
  readonly type: KandevMessageType;
  readonly content: string;
  /**
   * Exact structured-agent input when Kandev injected a hidden
   * `<kandev-system>` block. The public `content` intentionally omits it.
   */
  readonly rawContent?: string;
  readonly requestsInput: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly metadata?: JsonObject;
}

export interface MessageQuery {
  readonly limit?: number;
  readonly before?: string;
  readonly after?: string;
  readonly sort?: "asc" | "desc";
}

export interface MessagePage {
  readonly messages: readonly KandevMessage[];
  readonly total: number;
  readonly hasMore: boolean;
  readonly cursor: string;
}

export interface KandevTurn {
  readonly id: string;
  readonly sessionId: string;
  readonly taskId: string;
  readonly startedAt: string;
  readonly completedAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly metadata?: JsonObject;
}

export interface TurnPage {
  readonly turns: readonly KandevTurn[];
  readonly total: number;
}

export type KandevDiffSkipReason = "truncated" | "budget_exceeded";

export type KandevDiffFileStatus =
  | "modified"
  | "added"
  | "deleted"
  | "renamed";

export interface KandevDiffFile {
  readonly status: KandevDiffFileStatus;
  readonly staged: boolean;
  readonly additions: number;
  readonly deletions: number;
  readonly diff: string;
  readonly diffSkipReason?: KandevDiffSkipReason;
}

export interface KandevCumulativeDiff {
  readonly success: boolean;
  readonly baseCommit: string;
  readonly headCommit: string;
  readonly totalCommits: number;
  readonly files: Readonly<Record<string, KandevDiffFile>>;
  readonly truncatedFilesCount?: number;
  readonly error?: string;
}

export interface CumulativeDiffSnapshot {
  readonly sessionId: string;
  readonly ready: boolean;
  readonly cumulativeDiff: KandevCumulativeDiff | null;
}

export interface KandevNotification {
  readonly type: "notification";
  readonly action: string;
  readonly payload: unknown;
  readonly timestamp: string;
}

export type NormalizedKandevEventKind =
  | "task_created"
  | "task_updated"
  | "task_deleted"
  | "task_state_changed"
  | "session_state_changed"
  | "session_activity_changed"
  | "message_added"
  | "message_updated"
  | "message_deleted"
  | "turn_started"
  | "turn_completed"
  | "git_status_updated"
  | "git_commit_created"
  | "git_commits_reset"
  | "git_branch_switched"
  | "git_snapshot_created";

export interface NormalizedKandevEvent {
  readonly key: string;
  readonly kind: NormalizedKandevEventKind;
  readonly source: "websocket_hint";
  readonly authoritative: false;
  readonly rawAction: string;
  readonly occurredAt: string;
  readonly taskId?: string;
  readonly sessionId?: string;
  readonly messageId?: string;
  readonly turnId?: string;
  readonly taskState?: NormalizedTaskState;
  readonly sessionState?: NormalizedSessionState;
  readonly hadOutput?: boolean;
}

export type KandevNotificationListener =
  (event: NormalizedKandevEvent) => void;
