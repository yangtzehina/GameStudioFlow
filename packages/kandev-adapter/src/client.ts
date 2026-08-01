import { randomUUID } from "node:crypto";

import {
  KandevCapabilityError,
  KandevCompatibilityError,
  KandevConnectionClosedError,
  KandevError,
  KandevHttpError,
  KandevProtocolError,
  KandevRpcError,
  KandevTimeoutError,
} from "./errors.js";
import {
  normalizeNotification,
  normalizeSessionState,
  normalizeTaskState,
} from "./normalize.js";
import type {
  CancelTurnResult,
  CreateTaskInput,
  CumulativeDiffSnapshot,
  JsonObject,
  KandevAgentProfile,
  KandevAgentProfileMcpConfig,
  KandevCapabilityStatus,
  KandevClientOptions,
  KandevConnectionState,
  KandevConnectionStateEvent,
  KandevConnectionStateListener,
  KandevCumulativeDiff,
  KandevDiffFile,
  KandevDiffFileStatus,
  KandevDiffSkipReason,
  KandevEnvironmentBinding,
  KandevExecutorProfile,
  KandevExecutorProfilePage,
  KandevExecutorType,
  KandevForegroundActivity,
  KandevMessage,
  KandevMessageAttachment,
  KandevMessageAuthorType,
  KandevMessageType,
  KandevMcpServerMode,
  KandevMcpServerSafety,
  KandevMcpServerType,
  KandevModelCapability,
  KandevModeCapability,
  KandevNotification,
  KandevNotificationListener,
  KandevProfileCliFlag,
  KandevRepository,
  KandevRepositoryScript,
  KandevRepositoryScriptPage,
  KandevRepositorySourceType,
  KandevSessionSnapshot,
  KandevSessionState,
  KandevSessionWorktree,
  KandevTask,
  KandevTaskSessionStatus,
  KandevTaskRepository,
  KandevTaskRepositoryInput,
  KandevTaskState,
  KandevTurn,
  KandevWebSocketFactory,
  KandevWebSocketLike,
  KandevWorkflow,
  KandevWorkflowSnapshot,
  KandevWorkflowStep,
  KandevWorkflowStepAction,
  KandevWorkflowStepEvents,
  LaunchSessionInput,
  LaunchSessionResult,
  MessagePage,
  MessageQuery,
  NegotiateAgentOptions,
  NegotiatedAgent,
  RespondPermissionResult,
  StopResult,
  StopSessionOptions,
  SubscriptionAck,
  TaskSessionPage,
  TurnPage,
} from "./types.js";
import {
  array,
  boolean,
  isJsonValue,
  isRecord,
  literalTrue,
  nonNegativeInteger,
  optionalArray,
  optionalBoolean,
  optionalJsonObject,
  optionalNonNegativeInteger,
  optionalString,
  optionalTimestamp,
  record,
  string,
  timestamp,
  type UnknownRecord,
} from "./wire.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
const WEBSOCKET_OPEN = 1;
const CAPABILITY_STATUSES = new Set<KandevCapabilityStatus>([
  "probing",
  "ok",
  "auth_required",
  "not_installed",
  "failed",
  "not_configured",
]);
const DIFF_SKIP_REASONS = new Set<KandevDiffSkipReason>([
  "truncated",
  "budget_exceeded",
]);
const MESSAGE_AUTHOR_TYPES = new Set<KandevMessageAuthorType>([
  "user",
  "agent",
]);
const MESSAGE_TYPES = new Set<KandevMessageType>([
  "message",
  "content",
  "tool_call",
  "tool_edit",
  "tool_read",
  "tool_search",
  "tool_execute",
  "progress",
  "log",
  "error",
  "status",
  "thinking",
  "todo",
  "permission_request",
  "clarification_request",
  "script_execution",
  "agent_plan",
]);
const PERMISSION_STATUSES = new Set([
  "",
  "pending",
  "approved",
  "rejected",
  "expired",
]);
const CLARIFICATION_STATUSES = new Set([
  "",
  "pending",
  "answered",
  "rejected",
  "expired",
  "cancelled",
]);
const DIFF_FILE_STATUSES = new Set<KandevDiffFileStatus>([
  "modified",
  "added",
  "deleted",
  "renamed",
]);
const FULL_GIT_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MCP_SERVER_TYPES = new Set<KandevMcpServerType>([
  "stdio",
  "http",
  "sse",
  "streamable_http",
]);
const MCP_SERVER_MODES = new Set<KandevMcpServerMode>([
  "auto",
  "shared",
  "per_session",
]);
const EXECUTOR_TYPES = new Set<KandevExecutorType>([
  "local",
  "worktree",
  "local_docker",
  "remote_docker",
  "sprites",
  "ssh",
  "mock_remote",
]);
const REPOSITORY_SOURCE_TYPES = new Set<KandevRepositorySourceType>([
  "local",
  "provider",
]);
const WORKFLOW_EVENT_FIELDS = [
  ["on_enter", "onEnter"],
  ["on_turn_start", "onTurnStart"],
  ["on_turn_complete", "onTurnComplete"],
  ["on_exit", "onExit"],
  ["on_comment", "onComment"],
  ["on_blocker_resolved", "onBlockerResolved"],
  ["on_children_completed", "onChildrenCompleted"],
  ["on_approval_resolved", "onApprovalResolved"],
  ["on_heartbeat", "onHeartbeat"],
  ["on_budget_alert", "onBudgetAlert"],
  ["on_agent_error", "onAgentError"],
] as const;

export const KANDEV_AGENT_ALIASES: Readonly<Record<string, string>> =
  Object.freeze({
    codex: "codex-acp",
  });

interface PendingRequest {
  readonly action: string;
  readonly parse: (payload: unknown) => unknown;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface AgentWire {
  readonly id: string;
  readonly name: string;
  readonly profiles: readonly KandevAgentProfile[];
}

interface CapabilitiesWire {
  readonly status: KandevCapabilityStatus;
  readonly models: readonly KandevModelCapability[];
  readonly modes: readonly KandevModeCapability[];
  readonly currentModelId?: string;
  readonly currentModeId?: string;
  readonly error?: string;
}

function requireProtocolKeys(
  value: UnknownRecord,
  allowed: readonly string[],
  context: string,
): void {
  const allowedSet = new Set(allowed);
  const unsupported = Object.keys(value)
    .filter((key) => !allowedSet.has(key))
    .sort();
  if (unsupported.length > 0) {
    throw new KandevProtocolError(
      `${context} contains unsupported field(s): ${unsupported.join(", ")}.`,
    );
  }
}

function positiveTimeout(value: number | undefined, name: string): number {
  const timeout = value ?? DEFAULT_REQUEST_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeout) || timeout < 1) {
    throw new TypeError(`${name} must be a positive safe integer.`);
  }
  return timeout;
}

function nonEmpty(value: string, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${name} must be a non-empty string.`);
  }
  return value;
}

function baseUrl(value: string | URL): URL {
  const result = new URL(value);
  if (result.protocol !== "http:" && result.protocol !== "https:") {
    throw new TypeError("baseUrl must use http: or https:.");
  }
  result.username = "";
  result.password = "";
  result.hash = "";
  result.search = "";
  result.pathname = "/";
  return result;
}

function defaultWebSocketFactory(url: string): KandevWebSocketLike {
  const Constructor = globalThis.WebSocket;
  if (Constructor === undefined) {
    throw new KandevError(
      "This runtime does not provide a native WebSocket implementation.",
    );
  }
  return new Constructor(url) as unknown as KandevWebSocketLike;
}

function attachmentToWire(
  attachment: KandevMessageAttachment,
): Record<string, unknown> {
  nonEmpty(attachment.type, "attachment.type");
  nonEmpty(attachment.data, "attachment.data");
  nonEmpty(attachment.mimeType, "attachment.mimeType");
  return {
    type: attachment.type,
    data: attachment.data,
    mime_type: attachment.mimeType,
    ...(attachment.name === undefined ? {} : { name: attachment.name }),
    ...(attachment.deliveryMode === undefined
      ? {}
      : { delivery_mode: attachment.deliveryMode }),
  };
}

function repositoryToWire(
  repository: KandevTaskRepositoryInput,
): Record<string, unknown> {
  if (
    repository.repositoryId === undefined &&
    repository.localPath === undefined &&
    repository.remoteUrl === undefined &&
    repository.githubUrl === undefined
  ) {
    throw new TypeError(
      "A task repository needs repositoryId, localPath, remoteUrl, or githubUrl.",
    );
  }
  return {
    ...(repository.repositoryId === undefined
      ? {}
      : { repository_id: repository.repositoryId }),
    ...(repository.baseBranch === undefined
      ? {}
      : { base_branch: repository.baseBranch }),
    ...(repository.checkoutBranch === undefined
      ? {}
      : { checkout_branch: repository.checkoutBranch }),
    ...(repository.prNumber === undefined
      ? {}
      : { pr_number: repository.prNumber }),
    ...(repository.localPath === undefined
      ? {}
      : { local_path: repository.localPath }),
    ...(repository.name === undefined ? {} : { name: repository.name }),
    ...(repository.defaultBranch === undefined
      ? {}
      : { default_branch: repository.defaultBranch }),
    ...(repository.githubUrl === undefined
      ? {}
      : { github_url: repository.githubUrl }),
    ...(repository.remoteUrl === undefined
      ? {}
      : { remote_url: repository.remoteUrl }),
    ...(repository.provider === undefined
      ? {}
      : { provider: repository.provider }),
    ...(repository.providerRepoId === undefined
      ? {}
      : { provider_repo_id: repository.providerRepoId }),
    ...(repository.providerOwner === undefined
      ? {}
      : { provider_owner: repository.providerOwner }),
    ...(repository.providerName === undefined
      ? {}
      : { provider_name: repository.providerName }),
  };
}

function stringMap(
  value: unknown,
  context: string,
  allowEmptyValues = true,
): Readonly<Record<string, string>> {
  const root = record(value, context);
  const entries = Object.entries(root).map(([key, candidate]) => {
    if (key.trim().length === 0) {
      throw new KandevProtocolError(`${context} keys must be non-empty.`);
    }
    if (
      typeof candidate !== "string" ||
      (!allowEmptyValues && candidate.trim().length === 0)
    ) {
      throw new KandevProtocolError(
        `${context}.${key} must be ${allowEmptyValues ? "a string" : "a non-empty string"}.`,
      );
    }
    return [key, candidate] as const;
  });
  return Object.fromEntries(entries);
}

function requireOnlyKeys(
  value: UnknownRecord,
  allowed: ReadonlySet<string>,
  context: string,
): void {
  const unexpected = Object.keys(value)
    .filter((key) => !allowed.has(key))
    .sort();
  if (unexpected.length > 0) {
    throw new KandevCompatibilityError(
      unexpected.join(","),
      context,
      "unexpected",
    );
  }
}

function optionalStringMap(
  value: UnknownRecord,
  key: string,
  context: string,
  allowEmptyValues = true,
): Readonly<Record<string, string>> {
  if (!Object.hasOwn(value, key)) return {};
  if (value[key] === null || value[key] === undefined) {
    throw new KandevProtocolError(
      `${context}.${key} must be a JSON object when present.`,
    );
  }
  return stringMap(value[key], `${context}.${key}`, allowEmptyValues);
}

function parseEnvironmentBindings(
  value: UnknownRecord,
  key: string,
  context: string,
): readonly KandevEnvironmentBinding[] {
  if (!Object.hasOwn(value, key)) return [];
  const candidates = array(value, key, context);
  const bindings = candidates.map((candidate, index) => {
    const itemContext = `${context}.${key}[${index}]`;
    const item = record(candidate, itemContext);
    requireOnlyKeys(
      item,
      new Set(["key", "value", "secret_id"]),
      itemContext,
    );
    const envKey = string(item, "key", itemContext);
    const literal = optionalString(item, "value", itemContext);
    const secret = optionalString(item, "secret_id", itemContext);
    if ((literal === undefined) === (secret === undefined)) {
      throw new KandevProtocolError(
        `${itemContext} must contain exactly one of value or secret_id.`,
      );
    }
    return {
      key: envKey,
      source: literal === undefined ? "secret" : "literal",
    } satisfies KandevEnvironmentBinding;
  });
  const keys = new Set(bindings.map((binding) => binding.key));
  if (keys.size !== bindings.length) {
    throw new KandevProtocolError(
      `${context}.${key} must contain unique environment keys.`,
    );
  }
  return bindings;
}

function parseProfileCliFlags(
  value: UnknownRecord,
  context: string,
): readonly KandevProfileCliFlag[] {
  return array(value, "cli_flags", context).map((candidate, index) => {
    const itemContext = `${context}.cli_flags[${index}]`;
    const item = record(candidate, itemContext);
    requireOnlyKeys(
      item,
      new Set(["description", "flag", "enabled"]),
      itemContext,
    );
    return {
      description: string(item, "description", itemContext, true),
      flag: string(item, "flag", itemContext),
      enabled: boolean(item, "enabled", itemContext),
    };
  });
}

function parseProfile(value: unknown, context: string): KandevAgentProfile {
  const item = record(value, context);
  requireOnlyKeys(
    item,
    new Set([
      "id",
      "agent_id",
      "name",
      "agent_display_name",
      "model",
      "mode",
      "config_options",
      "allow_indexing",
      "auto_approve",
      "cli_flags",
      "env_vars",
      "cli_passthrough",
      "command_prefix",
      "user_modified",
      "workspace_id",
      "billing_type",
      "created_at",
      "updated_at",
    ]),
    context,
  );
  const mode = optionalString(item, "mode", context, true);
  const commandPrefix =
    optionalString(item, "command_prefix", context, true) ?? "";
  return {
    id: string(item, "id", context),
    agentId: string(item, "agent_id", context),
    name: string(item, "name", context),
    model: string(item, "model", context, true),
    ...(mode === undefined ? {} : { mode }),
    configOptions: optionalStringMap(
      item,
      "config_options",
      context,
      false,
    ),
    autoApprove: boolean(item, "auto_approve", context),
    cliFlags: parseProfileCliFlags(item, context),
    envVars: parseEnvironmentBindings(item, "env_vars", context),
    cliPassthrough: boolean(item, "cli_passthrough", context),
    commandPrefix,
  };
}

function parseMcpServer(
  name: string,
  value: unknown,
  context: string,
): KandevMcpServerSafety {
  if (name.trim().length === 0) {
    throw new KandevProtocolError(
      "agent profile MCP server names must be non-empty.",
    );
  }
  const item = record(value, context);
  requireOnlyKeys(
    item,
    new Set([
      "type",
      "command",
      "args",
      "env",
      "url",
      "headers",
      "mode",
      "meta",
      "extra",
    ]),
    context,
  );
  const type = optionalString(item, "type", context);
  if (
    type !== undefined &&
    !MCP_SERVER_TYPES.has(type as KandevMcpServerType)
  ) {
    throw new KandevProtocolError(`${context}.type is unsupported: ${type}.`);
  }
  const mode = optionalString(item, "mode", context);
  if (
    mode !== undefined &&
    !MCP_SERVER_MODES.has(mode as KandevMcpServerMode)
  ) {
    throw new KandevProtocolError(`${context}.mode is unsupported: ${mode}.`);
  }
  const command = optionalString(item, "command", context, true);
  const url = optionalString(item, "url", context, true);
  const args = Object.hasOwn(item, "args")
    ? array(item, "args", context).map((candidate, index) => {
        if (typeof candidate !== "string") {
          throw new KandevProtocolError(
            `${context}.args[${index}] must be a string.`,
          );
        }
        return candidate;
      })
    : [];
  const env = optionalStringMap(item, "env", context);
  const headers = optionalStringMap(item, "headers", context);
  const meta = optionalJsonObject(item, "meta", context);
  const extra = optionalJsonObject(item, "extra", context);
  return {
    name,
    ...(type === undefined ? {} : { type: type as KandevMcpServerType }),
    ...(mode === undefined ? {} : { mode: mode as KandevMcpServerMode }),
    hasCommand: command !== undefined && command.length > 0,
    argumentCount: args.length,
    environmentKeys: Object.keys(env).sort(),
    hasUrl: url !== undefined && url.length > 0,
    headerNames: Object.keys(headers).sort(),
    hasMeta: meta !== undefined,
    hasExtra: extra !== undefined,
  };
}

function parseAgentProfileMcpConfig(
  value: unknown,
  expectedProfileId: string,
): KandevAgentProfileMcpConfig {
  const context = "agent profile MCP config response";
  const root = record(value, context);
  requireOnlyKeys(
    root,
    new Set(["profile_id", "enabled", "servers", "meta"]),
    context,
  );
  const profileId = string(root, "profile_id", context);
  if (profileId !== expectedProfileId) {
    throw new KandevProtocolError(
      "agent profile MCP config response.profile_id does not match the request.",
    );
  }
  const rawServers = record(root.servers, `${context}.servers`);
  const servers = Object.fromEntries(
    Object.entries(rawServers).map(([name, server]) => [
      name,
      parseMcpServer(
        name,
        server,
        `${context}.servers[${JSON.stringify(name)}]`,
      ),
    ]),
  );
  const meta = optionalJsonObject(root, "meta", context);
  return {
    profileId,
    enabled: boolean(root, "enabled", context),
    servers,
    ...(meta === undefined ? {} : { meta }),
  };
}

function parseAgents(value: unknown): readonly AgentWire[] {
  const context = "agents response";
  const root = record(value, context);
  requireOnlyKeys(root, new Set(["agents", "total"]), context);
  const candidates = array(root, "agents", context);
  const total = nonNegativeInteger(root, "total", context);
  if (total !== candidates.length) {
    throw new KandevProtocolError(
      "agents response.total must equal agents.length.",
    );
  }
  const agents = candidates.map((candidate, index) => {
    const context = `agents response.agents[${index}]`;
    const agent = record(candidate, context);
    requireOnlyKeys(
      agent,
      new Set([
        "id",
        "name",
        "workspace_id",
        "supports_mcp",
        "mcp_config_path",
        "tui_config",
        "profiles",
        "capability_status",
        "capability_error",
        "created_at",
        "updated_at",
      ]),
      context,
    );
    const id = string(agent, "id", context);
    const profiles = array(agent, "profiles", context).map(
      (profile, profileIndex) =>
        parseProfile(profile, `${context}.profiles[${profileIndex}]`),
    );
    if (profiles.some((profile) => profile.agentId !== id)) {
      throw new KandevProtocolError(
        `${context}.profiles contains a profile bound to another agent.`,
      );
    }
    if (new Set(profiles.map((profile) => profile.id)).size !== profiles.length) {
      throw new KandevProtocolError(
        `${context}.profiles must contain unique profile ids.`,
      );
    }
    return {
      id,
      name: string(agent, "name", context),
      profiles,
    };
  });
  if (new Set(agents.map((agent) => agent.id)).size !== agents.length) {
    throw new KandevProtocolError(
      "agents response must contain unique agent ids.",
    );
  }
  if (new Set(agents.map((agent) => agent.name)).size !== agents.length) {
    throw new KandevProtocolError(
      "agents response must contain unique agent names.",
    );
  }
  return agents;
}

function validateMcpPolicy(value: string, context: string): string {
  if (value.trim().length === 0) return value;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new KandevProtocolError(
      `${context} must be an empty string or a JSON object.`,
      { cause: error },
    );
  }
  if (!isRecord(parsed) || !isJsonValue(parsed)) {
    throw new KandevProtocolError(
      `${context} must be an empty string or a JSON object.`,
    );
  }
  return value;
}

function parseExecutorProfile(
  value: unknown,
  context: string,
): KandevExecutorProfile {
  const root = record(value, context);
  requireOnlyKeys(
    root,
    new Set([
      "id",
      "executor_id",
      "executor_type",
      "executor_name",
      "name",
      "mcp_policy",
      "config",
      "prepare_script",
      "cleanup_script",
      "env_vars",
      "created_at",
      "updated_at",
    ]),
    context,
  );
  const executorType = string(root, "executor_type", context);
  if (!EXECUTOR_TYPES.has(executorType as KandevExecutorType)) {
    throw new KandevProtocolError(
      `${context}.executor_type is unsupported: ${executorType}.`,
    );
  }
  return {
    id: string(root, "id", context),
    executorId: string(root, "executor_id", context),
    executorType: executorType as KandevExecutorType,
    executorName: string(root, "executor_name", context),
    name: string(root, "name", context),
    mcpPolicy: validateMcpPolicy(
      optionalString(root, "mcp_policy", context, true) ?? "",
      `${context}.mcp_policy`,
    ),
    config: optionalStringMap(root, "config", context),
    prepareScript: string(root, "prepare_script", context, true),
    cleanupScript: string(root, "cleanup_script", context, true),
    envVars: parseEnvironmentBindings(root, "env_vars", context),
    createdAt: timestamp(root, "created_at", context),
    updatedAt: timestamp(root, "updated_at", context),
  };
}

function parseExecutorProfilePage(value: unknown): KandevExecutorProfilePage {
  const context = "executor profiles response";
  const root = record(value, context);
  requireOnlyKeys(root, new Set(["profiles", "total"]), context);
  const rawProfiles = array(root, "profiles", context);
  const total = nonNegativeInteger(root, "total", context);
  if (total !== rawProfiles.length) {
    throw new KandevProtocolError(
      "executor profiles response.total must equal profiles.length.",
    );
  }
  const profiles = rawProfiles.map((profile, index) =>
    parseExecutorProfile(profile, `${context}.profiles[${index}]`),
  );
  const ids = new Set(profiles.map((profile) => profile.id));
  if (ids.size !== profiles.length) {
    throw new KandevProtocolError(
      "executor profiles response must contain unique profile ids.",
    );
  }
  return { profiles, total };
}

function parseRepository(
  value: unknown,
  expectedRepositoryId: string,
): KandevRepository {
  const context = "repository response";
  const root = record(value, context);
  requireOnlyKeys(
    root,
    new Set([
      "id",
      "workspace_id",
      "name",
      "source_type",
      "local_path",
      "provider",
      "provider_repo_id",
      "provider_host",
      "provider_owner",
      "provider_name",
      "remote_url",
      "default_branch",
      "worktree_branch_prefix",
      "worktree_branch_template",
      "pull_before_worktree",
      "setup_script",
      "cleanup_script",
      "dev_script",
      "copy_files",
      "created_at",
      "updated_at",
      "scripts",
    ]),
    context,
  );
  const id = string(root, "id", context);
  if (id !== expectedRepositoryId) {
    throw new KandevProtocolError(
      "repository response.id does not match the request.",
    );
  }
  const sourceType = string(root, "source_type", context);
  if (
    !REPOSITORY_SOURCE_TYPES.has(sourceType as KandevRepositorySourceType)
  ) {
    throw new KandevProtocolError(
      `${context}.source_type is unsupported: ${sourceType}.`,
    );
  }
  return {
    id,
    workspaceId: string(root, "workspace_id", context),
    name: string(root, "name", context),
    sourceType: sourceType as KandevRepositorySourceType,
    localPath: string(root, "local_path", context, true),
    provider: string(root, "provider", context, true),
    providerRepoId: string(root, "provider_repo_id", context, true),
    providerHost: string(root, "provider_host", context, true),
    providerOwner: string(root, "provider_owner", context, true),
    providerName: string(root, "provider_name", context, true),
    remoteUrl: string(root, "remote_url", context, true),
    defaultBranch: string(root, "default_branch", context, true),
    worktreeBranchPrefix: string(
      root,
      "worktree_branch_prefix",
      context,
      true,
    ),
    worktreeBranchTemplate: string(
      root,
      "worktree_branch_template",
      context,
      true,
    ),
    pullBeforeWorktree: boolean(root, "pull_before_worktree", context),
    setupScript: string(root, "setup_script", context, true),
    cleanupScript: string(root, "cleanup_script", context, true),
    devScript: string(root, "dev_script", context, true),
    copyFiles: string(root, "copy_files", context, true),
    createdAt: timestamp(root, "created_at", context),
    updatedAt: timestamp(root, "updated_at", context),
  };
}

function parseRepositoryScript(
  value: unknown,
  context: string,
  expectedRepositoryId: string,
): KandevRepositoryScript {
  const root = record(value, context);
  requireOnlyKeys(
    root,
    new Set([
      "id",
      "repository_id",
      "name",
      "command",
      "position",
      "created_at",
      "updated_at",
    ]),
    context,
  );
  const repositoryId = string(root, "repository_id", context);
  if (repositoryId !== expectedRepositoryId) {
    throw new KandevProtocolError(
      `${context}.repository_id does not match the request.`,
    );
  }
  return {
    id: string(root, "id", context),
    repositoryId,
    name: string(root, "name", context),
    command: string(root, "command", context, true),
    position: nonNegativeInteger(root, "position", context),
    createdAt: timestamp(root, "created_at", context),
    updatedAt: timestamp(root, "updated_at", context),
  };
}

function parseRepositoryScriptPage(
  value: unknown,
  expectedRepositoryId: string,
): KandevRepositoryScriptPage {
  const context = "repository scripts response";
  const root = record(value, context);
  requireOnlyKeys(root, new Set(["scripts", "total"]), context);
  const rawScripts = array(root, "scripts", context);
  const total = nonNegativeInteger(root, "total", context);
  if (total !== rawScripts.length) {
    throw new KandevProtocolError(
      "repository scripts response.total must equal scripts.length.",
    );
  }
  const scripts = rawScripts.map((script, index) =>
    parseRepositoryScript(
      script,
      `${context}.scripts[${index}]`,
      expectedRepositoryId,
    ),
  );
  if (new Set(scripts.map((script) => script.id)).size !== scripts.length) {
    throw new KandevProtocolError(
      "repository scripts response must contain unique script ids.",
    );
  }
  if (
    new Set(scripts.map((script) => script.position)).size !== scripts.length
  ) {
    throw new KandevProtocolError(
      "repository scripts response must contain unique positions.",
    );
  }
  scripts.sort((left, right) => left.position - right.position);
  return { scripts, total };
}

function parseWorkflowAction(
  value: unknown,
  context: string,
): KandevWorkflowStepAction {
  const root = record(value, context);
  requireOnlyKeys(root, new Set(["type", "config"]), context);
  return {
    type: string(root, "type", context),
    config: optionalJsonObject(root, "config", context) ?? {},
  };
}

function workflowEventActions(
  root: UnknownRecord,
  wireKey: string,
  context: string,
): readonly KandevWorkflowStepAction[] {
  if (!Object.hasOwn(root, wireKey)) return [];
  return array(root, wireKey, context).map((action, index) =>
    parseWorkflowAction(action, `${context}.${wireKey}[${index}]`),
  );
}

function parseWorkflowEvents(
  value: unknown,
  context: string,
): KandevWorkflowStepEvents {
  if (value === undefined) {
    return {
      onEnter: [],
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
    };
  }
  const root = record(value, context);
  const knownKeys = new Set<string>(
    WORKFLOW_EVENT_FIELDS.map(([wireKey]) => wireKey),
  );
  const unknownKeys = Object.keys(root).filter((key) => !knownKeys.has(key));
  if (unknownKeys.length > 0) {
    throw new KandevCompatibilityError(
      unknownKeys.sort().join(","),
      `${context} unsupported event fields`,
    );
  }
  return {
    onEnter: workflowEventActions(root, "on_enter", context),
    onTurnStart: workflowEventActions(root, "on_turn_start", context),
    onTurnComplete: workflowEventActions(root, "on_turn_complete", context),
    onExit: workflowEventActions(root, "on_exit", context),
    onComment: workflowEventActions(root, "on_comment", context),
    onBlockerResolved: workflowEventActions(
      root,
      "on_blocker_resolved",
      context,
    ),
    onChildrenCompleted: workflowEventActions(
      root,
      "on_children_completed",
      context,
    ),
    onApprovalResolved: workflowEventActions(
      root,
      "on_approval_resolved",
      context,
    ),
    onHeartbeat: workflowEventActions(root, "on_heartbeat", context),
    onBudgetAlert: workflowEventActions(root, "on_budget_alert", context),
    onAgentError: workflowEventActions(root, "on_agent_error", context),
  };
}

function parseWorkflow(
  value: unknown,
  expectedWorkflowId: string,
): KandevWorkflow {
  const context = "workflow snapshot response.workflow";
  const root = record(value, context);
  requireOnlyKeys(
    root,
    new Set([
      "id",
      "workspace_id",
      "name",
      "description",
      "agent_profile_id",
      "sort_order",
      "hidden",
      "style",
      "source",
      "source_path",
      "created_at",
      "updated_at",
    ]),
    context,
  );
  const id = string(root, "id", context);
  if (id !== expectedWorkflowId) {
    throw new KandevProtocolError(
      "workflow snapshot response.workflow.id does not match the request.",
    );
  }
  const description = optionalString(root, "description", context);
  const agentProfileId = optionalString(
    root,
    "agent_profile_id",
    context,
  );
  return {
    id,
    workspaceId: string(root, "workspace_id", context),
    name: string(root, "name", context),
    ...(description === undefined ? {} : { description }),
    ...(agentProfileId === undefined ? {} : { agentProfileId }),
    createdAt: timestamp(root, "created_at", context),
    updatedAt: timestamp(root, "updated_at", context),
  };
}

function parseWorkflowStep(
  value: unknown,
  context: string,
  expectedWorkflowId: string,
  requireAutoAdvanceRequiresSignal = false,
): KandevWorkflowStep {
  const root = record(value, context);
  requireOnlyKeys(
    root,
    new Set([
      "id",
      "workflow_id",
      "name",
      "position",
      "color",
      "prompt",
      "events",
      "allow_manual_move",
      "is_start_step",
      "show_in_command_panel",
      "auto_archive_after_hours",
      "agent_profile_id",
      "wip_limit",
      "pull_from_step_id",
      "stage_type",
      "auto_advance_requires_signal",
      "created_at",
      "updated_at",
    ]),
    context,
  );
  const workflowId = string(root, "workflow_id", context);
  if (workflowId !== expectedWorkflowId) {
    throw new KandevProtocolError(
      `${context}.workflow_id does not match the requested workflow.`,
    );
  }
  const agentProfileId = optionalString(
    root,
    "agent_profile_id",
    context,
  );
  const autoAdvanceRequiresSignal = optionalBoolean(
    root,
    "auto_advance_requires_signal",
    context,
  );
  if (
    requireAutoAdvanceRequiresSignal &&
    autoAdvanceRequiresSignal === undefined
  ) {
    throw new KandevCompatibilityError(
      "auto_advance_requires_signal",
      context,
    );
  }
  return {
    id: string(root, "id", context),
    workflowId,
    name: string(root, "name", context),
    position: nonNegativeInteger(root, "position", context),
    prompt: optionalString(root, "prompt", context, true) ?? "",
    ...(agentProfileId === undefined ? {} : { agentProfileId }),
    autoAdvanceRequiresSignal: autoAdvanceRequiresSignal ?? false,
    events: parseWorkflowEvents(root.events, `${context}.events`),
    createdAt: timestamp(root, "created_at", context),
    updatedAt: timestamp(root, "updated_at", context),
  };
}

function parseWorkflowSnapshot(
  value: unknown,
  expectedWorkflowId: string,
): KandevWorkflowSnapshot {
  const context = "workflow snapshot response";
  const root = record(value, context);
  requireOnlyKeys(root, new Set(["workflow", "steps", "tasks"]), context);
  const workflow = parseWorkflow(root.workflow, expectedWorkflowId);
  const steps = array(root, "steps", context).map((step, index) =>
    parseWorkflowStep(
      step,
      `${context}.steps[${index}]`,
      expectedWorkflowId,
    ),
  );
  if (new Set(steps.map((step) => step.id)).size !== steps.length) {
    throw new KandevProtocolError(
      "workflow snapshot response must contain unique step ids.",
    );
  }
  if (new Set(steps.map((step) => step.position)).size !== steps.length) {
    throw new KandevProtocolError(
      "workflow snapshot response must contain unique step positions.",
    );
  }
  steps.sort((left, right) => left.position - right.position);
  const taskIds = array(root, "tasks", context).map((task, index) => {
    const taskContext = `${context}.tasks[${index}]`;
    const candidate = record(task, taskContext);
    if (string(candidate, "workflow_id", taskContext) !== expectedWorkflowId) {
      throw new KandevProtocolError(
        `${taskContext}.workflow_id does not match the requested workflow.`,
      );
    }
    return string(candidate, "id", taskContext);
  });
  if (new Set(taskIds).size !== taskIds.length) {
    throw new KandevProtocolError(
      "workflow snapshot response must contain unique task ids.",
    );
  }
  return { workflow, steps, taskIds };
}

function parseAuthoritativeWorkflowSteps(
  value: unknown,
  expectedWorkflowId: string,
): readonly KandevWorkflowStep[] {
  const context = "workflow steps response";
  const root = record(value, context);
  requireOnlyKeys(root, new Set(["steps"]), context);
  const steps = array(root, "steps", context).map((step, index) =>
    parseWorkflowStep(
      step,
      `${context}.steps[${index}]`,
      expectedWorkflowId,
      true,
    ),
  );
  if (new Set(steps.map((step) => step.id)).size !== steps.length) {
    throw new KandevProtocolError(
      "workflow steps response must contain unique step ids.",
    );
  }
  if (new Set(steps.map((step) => step.position)).size !== steps.length) {
    throw new KandevProtocolError(
      "workflow steps response must contain unique step positions.",
    );
  }
  steps.sort((left, right) => left.position - right.position);
  return steps;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${stableJson(value[key])}`,
      )
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function assertWorkflowStepsReconciled(
  snapshotSteps: readonly KandevWorkflowStep[],
  authoritativeSteps: readonly KandevWorkflowStep[],
): void {
  if (snapshotSteps.length !== authoritativeSteps.length) {
    throw new KandevProtocolError(
      "workflow snapshot and authoritative workflow steps differ in length.",
    );
  }
  for (const snapshotStep of snapshotSteps) {
    const authoritative = authoritativeSteps.find(
      (candidate) => candidate.id === snapshotStep.id,
    );
    if (authoritative === undefined) {
      throw new KandevProtocolError(
        "workflow snapshot contains a step absent from the authoritative workflow steps response.",
      );
    }
    const snapshotPolicy = {
      id: snapshotStep.id,
      workflowId: snapshotStep.workflowId,
      name: snapshotStep.name,
      position: snapshotStep.position,
      prompt: snapshotStep.prompt,
      agentProfileId: snapshotStep.agentProfileId ?? null,
      events: snapshotStep.events,
      createdAt: snapshotStep.createdAt,
      updatedAt: snapshotStep.updatedAt,
    };
    const authoritativePolicy = {
      id: authoritative.id,
      workflowId: authoritative.workflowId,
      name: authoritative.name,
      position: authoritative.position,
      prompt: authoritative.prompt,
      agentProfileId: authoritative.agentProfileId ?? null,
      events: authoritative.events,
      createdAt: authoritative.createdAt,
      updatedAt: authoritative.updatedAt,
    };
    if (stableJson(snapshotPolicy) !== stableJson(authoritativePolicy)) {
      throw new KandevProtocolError(
        `workflow snapshot step ${snapshotStep.id} does not match the authoritative workflow steps response.`,
      );
    }
  }
}

function parseModel(value: unknown, context: string): KandevModelCapability {
  const item = record(value, context);
  const contextWindow = optionalNonNegativeInteger(
    item,
    "context_window",
    context,
  );
  const isDefault = optionalBoolean(item, "is_default", context);
  const description = optionalString(item, "description", context, true);
  const provider = optionalString(item, "provider", context, true);
  return {
    id: string(item, "id", context),
    name: string(item, "name", context),
    ...(description === undefined ? {} : { description }),
    ...(provider === undefined ? {} : { provider }),
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(isDefault === undefined ? {} : { isDefault }),
  };
}

function parseMode(value: unknown, context: string): KandevModeCapability {
  const item = record(value, context);
  const description = optionalString(item, "description", context, true);
  return {
    id: string(item, "id", context),
    name: string(item, "name", context),
    ...(description === undefined ? {} : { description }),
  };
}

function parseCapabilities(value: unknown): CapabilitiesWire {
  const root = record(value, "agent capabilities response");
  const statusValue = string(root, "status", "agent capabilities response");
  if (!CAPABILITY_STATUSES.has(statusValue as KandevCapabilityStatus)) {
    throw new KandevProtocolError(
      `agent capabilities response.status is unsupported: ${statusValue}.`,
    );
  }
  const modelValues =
    optionalArray(root, "models", "agent capabilities response") ?? [];
  const modeValues =
    optionalArray(root, "modes", "agent capabilities response") ?? [];
  const currentModelId = optionalString(
    root,
    "current_model_id",
    "agent capabilities response",
    true,
  );
  const currentModeId = optionalString(
    root,
    "current_mode_id",
    "agent capabilities response",
    true,
  );
  const error = optionalString(
    root,
    "error",
    "agent capabilities response",
    true,
  );
  return {
    status: statusValue as KandevCapabilityStatus,
    models: modelValues.map((model, index) =>
      parseModel(model, `agent capabilities response.models[${index}]`),
    ),
    modes: modeValues.map((mode, index) =>
      parseMode(mode, `agent capabilities response.modes[${index}]`),
    ),
    ...(currentModelId === undefined ? {} : { currentModelId }),
    ...(currentModeId === undefined ? {} : { currentModeId }),
    ...(error === undefined ? {} : { error }),
  };
}

function parseTaskRepository(
  value: unknown,
  context: string,
  expectedTaskId: string,
): KandevTaskRepository {
  const root = record(value, context);
  const taskId = string(root, "task_id", context);
  if (taskId !== expectedTaskId) {
    throw new KandevProtocolError(
      `${context}.task_id does not match its parent task.`,
    );
  }
  const checkoutBranch = optionalString(
    root,
    "checkout_branch",
    context,
    true,
  );
  const metadata = optionalJsonObject(root, "metadata", context);
  return {
    id: string(root, "id", context),
    taskId,
    repositoryId: string(root, "repository_id", context),
    baseBranch: string(root, "base_branch", context, true),
    position: nonNegativeInteger(root, "position", context),
    createdAt: timestamp(root, "created_at", context),
    updatedAt: timestamp(root, "updated_at", context),
    ...(checkoutBranch === undefined ? {} : { checkoutBranch }),
    ...(metadata === undefined ? {} : { metadata }),
  };
}

function parseTask(
  value: unknown,
  expectedTaskId?: string,
): KandevTask {
  const root = record(value, "task response");
  const taskId = string(root, "id", "task response");
  if (expectedTaskId !== undefined && taskId !== expectedTaskId) {
    throw new KandevProtocolError(
      "task response.id does not match the requested task.",
    );
  }
  const rawState = string(root, "state", "task response");
  const normalizedState = normalizeTaskState(rawState);
  if (normalizedState === null) {
    throw new KandevProtocolError(
      `task response.state is unsupported: ${rawState}.`,
    );
  }
  const metadata = optionalJsonObject(root, "metadata", "task response");
  const sessionId = optionalString(root, "session_id", "task response");
  const agentExecutionId = optionalString(
    root,
    "agent_execution_id",
    "task response",
  );
  const repositories = (
    optionalArray(root, "repositories", "task response") ?? []
  ).map((repository, index) =>
    parseTaskRepository(
      repository,
      `task response.repositories[${index}]`,
      taskId,
    ),
  );
  const positions = new Set(
    repositories.map((repository) => repository.position),
  );
  if (positions.size !== repositories.length) {
    throw new KandevProtocolError(
      "task response.repositories must use unique positions.",
    );
  }
  repositories.sort((left, right) => left.position - right.position);
  return {
    id: taskId,
    workspaceId: string(root, "workspace_id", "task response"),
    workflowId: string(root, "workflow_id", "task response", true),
    workflowStepId: string(
      root,
      "workflow_step_id",
      "task response",
      true,
    ),
    title: string(root, "title", "task response"),
    description: string(root, "description", "task response", true),
    state: rawState as KandevTaskState,
    normalizedState,
    priority: string(root, "priority", "task response", true),
    createdAt: timestamp(root, "created_at", "task response"),
    updatedAt: timestamp(root, "updated_at", "task response"),
    repositories,
    ...(metadata === undefined ? {} : { metadata }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(agentExecutionId === undefined ? {} : { agentExecutionId }),
  };
}

function parseSubscriptionAck(
  value: unknown,
  expectedKey: "task_id" | "session_id",
  expectedId: string,
): SubscriptionAck {
  const root = record(value, `${expectedKey} subscription response`);
  literalTrue(root, "success", `${expectedKey} subscription response`);
  const returnedId = string(
    root,
    expectedKey,
    `${expectedKey} subscription response`,
  );
  if (returnedId !== expectedId) {
    throw new KandevProtocolError(
      `${expectedKey} subscription response returned a different id.`,
    );
  }
  return expectedKey === "task_id"
    ? { success: true, taskId: returnedId }
    : { success: true, sessionId: returnedId };
}

function parseSessionWorktree(
  value: unknown,
  context: string,
  expectedSessionId: string,
): KandevSessionWorktree {
  const root = record(value, context);
  const sessionId = string(root, "session_id", context);
  if (sessionId !== expectedSessionId) {
    throw new KandevProtocolError(
      `${context}.session_id does not match its parent session.`,
    );
  }
  const branchSlug = optionalString(root, "branch_slug", context, true);
  const worktreePath = optionalString(root, "worktree_path", context, true);
  const worktreeBranch = optionalString(
    root,
    "worktree_branch",
    context,
    true,
  );
  return {
    id: string(root, "id", context),
    sessionId,
    worktreeId: string(root, "worktree_id", context),
    repositoryId: string(root, "repository_id", context),
    position: nonNegativeInteger(root, "position", context),
    createdAt: timestamp(root, "created_at", context),
    ...(branchSlug === undefined ? {} : { branchSlug }),
    ...(worktreePath === undefined ? {} : { worktreePath }),
    ...(worktreeBranch === undefined ? {} : { worktreeBranch }),
  };
}

function parseSessionRecord(
  value: unknown,
  context: string,
  expectedTaskId?: string,
  expectedSessionId?: string,
): KandevSessionSnapshot {
  const root = record(value, context);
  const sessionId = string(root, "id", context);
  const taskId = string(root, "task_id", context);
  if (expectedSessionId !== undefined && sessionId !== expectedSessionId) {
    throw new KandevProtocolError(
      `${context}.id does not match the requested session.`,
    );
  }
  if (expectedTaskId !== undefined && taskId !== expectedTaskId) {
    throw new KandevProtocolError(
      `${context}.task_id does not match the requested task.`,
    );
  }
  const rawState = string(root, "state", context);
  const normalizedState = normalizeSessionState(rawState);
  if (normalizedState === null) {
    throw new KandevProtocolError(
      `${context}.state is unsupported: ${rawState}.`,
    );
  }
  const worktreeValues = optionalArray(root, "worktrees", context) ?? [];
  const metadata = optionalJsonObject(root, "metadata", context);
  const agentProfileSnapshot = optionalJsonObject(
    root,
    "agent_profile_snapshot",
    context,
  );
  const foregroundActivity = optionalString(
    root,
    "foreground_activity",
    context,
  );
  if (
    foregroundActivity !== undefined &&
    foregroundActivity !== "generating" &&
    foregroundActivity !== "background"
  ) {
    throw new KandevProtocolError(
      `${context}.foreground_activity is unsupported: ${foregroundActivity}.`,
    );
  }
  const optionalFields = {
    errorMessage: optionalString(root, "error_message", context, true),
    agentExecutionId: optionalString(root, "agent_execution_id", context),
    agentProfileId: optionalString(root, "agent_profile_id", context),
    executorId: optionalString(root, "executor_id", context),
    executorProfileId: optionalString(root, "executor_profile_id", context),
    environmentId: optionalString(root, "environment_id", context),
    taskEnvironmentId: optionalString(
      root,
      "task_environment_id",
      context,
    ),
    baseBranch: optionalString(root, "base_branch", context, true),
    baseCommitSha: optionalString(root, "base_commit_sha", context, true),
    worktreeId: optionalString(root, "worktree_id", context, true),
    worktreePath: optionalString(root, "worktree_path", context, true),
    worktreeBranch: optionalString(root, "worktree_branch", context, true),
    completedAt: optionalTimestamp(root, "completed_at", context),
  };
  if (!Object.hasOwn(root, "active_subagent_count")) {
    throw new KandevCompatibilityError(
      "active_subagent_count",
      context,
    );
  }
  return {
    id: sessionId,
    taskId,
    name: string(root, "name", context, true),
    state: rawState as KandevSessionState,
    normalizedState,
    worktrees: worktreeValues.map((worktree, index) =>
      parseSessionWorktree(
        worktree,
        `${context}.worktrees[${index}]`,
        sessionId,
      ),
    ),
    isPrimary: boolean(root, "is_primary", context),
    isPassthrough: boolean(root, "is_passthrough", context),
    activeSubagentCount: nonNegativeInteger(
      root,
      "active_subagent_count",
      context,
    ),
    startedAt: timestamp(root, "started_at", context),
    updatedAt: timestamp(root, "updated_at", context),
    ...(foregroundActivity === undefined
      ? {}
      : {
          foregroundActivity:
            foregroundActivity as KandevForegroundActivity,
        }),
    ...(metadata === undefined ? {} : { metadata }),
    ...(agentProfileSnapshot === undefined
      ? {}
      : { agentProfileSnapshot }),
    ...Object.fromEntries(
      Object.entries(optionalFields).filter(([, item]) => item !== undefined),
    ),
  } as KandevSessionSnapshot;
}

function parseSession(
  value: unknown,
  expectedSessionId: string,
): KandevSessionSnapshot {
  const response = record(value, "session response");
  return parseSessionRecord(
    response.session,
    "session response.session",
    undefined,
    expectedSessionId,
  );
}

function parseTaskSessionPage(
  value: unknown,
  expectedTaskId: string,
): TaskSessionPage {
  const root = record(value, "task sessions response");
  const candidates = array(root, "sessions", "task sessions response");
  const total = nonNegativeInteger(
    root,
    "total",
    "task sessions response",
  );
  if (total !== candidates.length) {
    throw new KandevProtocolError(
      "task sessions response.total must equal sessions.length.",
    );
  }
  const sessions = candidates.map((candidate, index) =>
    parseSessionRecord(
      candidate,
      `task sessions response.sessions[${index}]`,
      expectedTaskId,
    ),
  );
  const sessionIds = new Set(sessions.map((session) => session.id));
  if (sessionIds.size !== sessions.length) {
    throw new KandevProtocolError(
      "task sessions response.sessions must contain unique session ids.",
    );
  }
  return { sessions, total };
}

function parseMessage(value: unknown, context: string): KandevMessage {
  const root = record(value, context);
  requireProtocolKeys(root, [
    "id",
    "session_id",
    "task_id",
    "turn_id",
    "author_type",
    "author_id",
    "type",
    "content",
    "raw_content",
    "requests_input",
    "metadata",
    "created_at",
    "updated_at",
  ], context);
  const metadata = optionalJsonObject(root, "metadata", context);
  const taskId = optionalString(root, "task_id", context);
  const turnId = optionalString(root, "turn_id", context);
  const authorId = optionalString(root, "author_id", context);
  const rawContent = optionalString(root, "raw_content", context, true);
  const authorType = string(root, "author_type", context);
  if (!MESSAGE_AUTHOR_TYPES.has(authorType as KandevMessageAuthorType)) {
    throw new KandevProtocolError(
      `${context}.author_type is unsupported: ${authorType}.`,
    );
  }
  const type = string(root, "type", context, true);
  if (!MESSAGE_TYPES.has(type as KandevMessageType)) {
    throw new KandevProtocolError(
      `${context}.type is unsupported: ${type}.`,
    );
  }
  const status = metadata?.status;
  if (
    status !== undefined &&
    status !== null &&
    typeof status !== "string"
  ) {
    throw new KandevProtocolError(
      `${context}.metadata.status must be a string when present.`,
    );
  }
  if (
    type === "permission_request" &&
    typeof status === "string" &&
    !PERMISSION_STATUSES.has(status)
  ) {
    throw new KandevProtocolError(
      `${context}.metadata.status is unsupported for permission_request: ${status}.`,
    );
  }
  if (
    type === "clarification_request" &&
    typeof status === "string" &&
    !CLARIFICATION_STATUSES.has(status)
  ) {
    throw new KandevProtocolError(
      `${context}.metadata.status is unsupported for clarification_request: ${status}.`,
    );
  }
  return {
    id: string(root, "id", context),
    sessionId: string(root, "session_id", context),
    authorType: authorType as KandevMessageAuthorType,
    type: type as KandevMessageType,
    content: string(root, "content", context, true),
    requestsInput: boolean(root, "requests_input", context),
    createdAt: timestamp(root, "created_at", context),
    updatedAt: timestamp(root, "updated_at", context),
    ...(taskId === undefined ? {} : { taskId }),
    ...(turnId === undefined ? {} : { turnId }),
    ...(authorId === undefined ? {} : { authorId }),
    ...(rawContent === undefined ? {} : { rawContent }),
    ...(metadata === undefined ? {} : { metadata }),
  };
}

function parseMessagePage(value: unknown): MessagePage {
  const root = record(value, "messages response");
  return {
    messages: array(root, "messages", "messages response").map(
      (message, index) =>
        parseMessage(message, `messages response.messages[${index}]`),
    ),
    total: nonNegativeInteger(root, "total", "messages response"),
    hasMore: boolean(root, "has_more", "messages response"),
    cursor: string(root, "cursor", "messages response", true),
  };
}

function parseTurn(value: unknown, context: string): KandevTurn {
  const root = record(value, context);
  const completedAt = optionalTimestamp(root, "completed_at", context);
  const metadata = optionalJsonObject(root, "metadata", context);
  return {
    id: string(root, "id", context),
    sessionId: string(root, "session_id", context),
    taskId: string(root, "task_id", context),
    startedAt: timestamp(root, "started_at", context),
    createdAt: timestamp(root, "created_at", context),
    updatedAt: timestamp(root, "updated_at", context),
    ...(completedAt === undefined ? {} : { completedAt }),
    ...(metadata === undefined ? {} : { metadata }),
  };
}

function parseTurnPage(value: unknown): TurnPage {
  const root = record(value, "turns response");
  return {
    turns: array(root, "turns", "turns response").map((turn, index) =>
      parseTurn(turn, `turns response.turns[${index}]`),
    ),
    total: nonNegativeInteger(root, "total", "turns response"),
  };
}

function parseDiffFile(value: unknown, context: string): KandevDiffFile {
  const root = record(value, context);
  requireProtocolKeys(root, [
    "status",
    "staged",
    "additions",
    "deletions",
    "diff",
    "diff_skip_reason",
  ], context);
  const skipReason = optionalString(root, "diff_skip_reason", context);
  if (
    skipReason !== undefined &&
    !DIFF_SKIP_REASONS.has(skipReason as KandevDiffSkipReason)
  ) {
    throw new KandevProtocolError(
      `${context}.diff_skip_reason is unsupported: ${skipReason}.`,
    );
  }
  const status = string(root, "status", context);
  if (!DIFF_FILE_STATUSES.has(status as KandevDiffFileStatus)) {
    throw new KandevProtocolError(
      `${context}.status is unsupported: ${status}.`,
    );
  }
  return {
    status: status as KandevDiffFileStatus,
    staged: boolean(root, "staged", context),
    additions: nonNegativeInteger(root, "additions", context),
    deletions: nonNegativeInteger(root, "deletions", context),
    diff: string(root, "diff", context, true),
    ...(skipReason === undefined
      ? {}
      : { diffSkipReason: skipReason as KandevDiffSkipReason }),
  };
}

function parseCumulativeDiff(value: unknown): KandevCumulativeDiff {
  const root = record(value, "cumulative diff");
  requireProtocolKeys(root, [
    "success",
    "base_commit",
    "head_commit",
    "total_commits",
    "files",
    "truncated_files_count",
    "error",
  ], "cumulative diff");
  const filesValue = record(root.files, "cumulative diff.files");
  const files = Object.fromEntries(
    Object.entries(filesValue).map(([path, file]) => [
      path,
      parseDiffFile(file, `cumulative diff.files[${JSON.stringify(path)}]`),
    ]),
  );
  const truncatedFilesCount = optionalNonNegativeInteger(
    root,
    "truncated_files_count",
    "cumulative diff",
  );
  const error = optionalString(root, "error", "cumulative diff", true);
  const success = boolean(root, "success", "cumulative diff");
  const baseCommit = string(root, "base_commit", "cumulative diff", true);
  const headCommit = string(root, "head_commit", "cumulative diff", true);
  if (
    success &&
    (
      !FULL_GIT_OBJECT_ID.test(baseCommit) ||
      !FULL_GIT_OBJECT_ID.test(headCommit)
    )
  ) {
    throw new KandevProtocolError(
      "cumulative diff successful commit IDs must be full lowercase Git object IDs.",
    );
  }
  return {
    success,
    baseCommit,
    headCommit,
    totalCommits: nonNegativeInteger(
      root,
      "total_commits",
      "cumulative diff",
    ),
    files,
    ...(truncatedFilesCount === undefined
      ? {}
      : { truncatedFilesCount }),
    ...(error === undefined ? {} : { error }),
  };
}

function parseCumulativeDiffSnapshot(
  sessionId: string,
  value: unknown,
): CumulativeDiffSnapshot {
  const root = record(value, "cumulative diff response");
  requireProtocolKeys(
    root,
    ["ready", "cumulative_diff"],
    "cumulative diff response",
  );
  const ready = optionalBoolean(root, "ready", "cumulative diff response");
  if (!Object.hasOwn(root, "cumulative_diff")) {
    throw new KandevProtocolError(
      "cumulative diff response.cumulative_diff is required.",
    );
  }
  const rawDiff = root.cumulative_diff;
  return {
    sessionId,
    ready: ready ?? true,
    cumulativeDiff:
      rawDiff === null ? null : parseCumulativeDiff(rawDiff),
  };
}

function parseLaunchResult(value: unknown): LaunchSessionResult {
  const root = record(value, "session.launch response");
  const rawState = string(root, "state", "session.launch response");
  const normalizedState = normalizeSessionState(rawState);
  if (normalizedState === null) {
    throw new KandevProtocolError(
      `session.launch response.state is unsupported: ${rawState}.`,
    );
  }
  const sessionId = optionalString(
    root,
    "session_id",
    "session.launch response",
  );
  const agentExecutionId = optionalString(
    root,
    "agent_execution_id",
    "session.launch response",
  );
  const worktreePath = optionalString(
    root,
    "worktree_path",
    "session.launch response",
    true,
  );
  const worktreeBranch = optionalString(
    root,
    "worktree_branch",
    "session.launch response",
    true,
  );
  return {
    success: literalTrue(root, "success", "session.launch response"),
    taskId: string(root, "task_id", "session.launch response"),
    state: rawState as KandevSessionState,
    normalizedState,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(agentExecutionId === undefined ? {} : { agentExecutionId }),
    ...(worktreePath === undefined ? {} : { worktreePath }),
    ...(worktreeBranch === undefined ? {} : { worktreeBranch }),
  };
}

function parseTaskSessionStatus(
  value: unknown,
  expectedTaskId: string,
  expectedSessionId: string,
): KandevTaskSessionStatus {
  const context = "task.session.status response";
  const root = record(value, context);
  const taskId = string(root, "task_id", context);
  const sessionId = string(root, "session_id", context);
  if (taskId !== expectedTaskId || sessionId !== expectedSessionId) {
    throw new KandevProtocolError(
      `${context} returned different task or session identifiers.`,
    );
  }
  const error = optionalString(root, "error", context, true);
  if (error !== undefined && error.length > 0) {
    throw new KandevProtocolError(`${context} failed: ${error}.`);
  }
  const rawState = string(root, "state", context);
  const normalizedState = normalizeSessionState(rawState);
  if (normalizedState === null) {
    throw new KandevProtocolError(
      `${context}.state is unsupported: ${rawState}.`,
    );
  }
  const updatedAt = optionalTimestamp(root, "updated_at", context);
  return {
    taskId,
    sessionId,
    state: rawState as KandevSessionState,
    normalizedState,
    isAgentRunning: boolean(root, "is_agent_running", context),
    ...(updatedAt === undefined ? {} : { updatedAt }),
  };
}

function rpcError(action: string, payload: unknown): KandevRpcError {
  if (!isRecord(payload)) {
    return new KandevRpcError(
      action,
      "malformed_error",
      "Kandev returned a malformed error payload.",
    );
  }
  const code =
    typeof payload.code === "string" && payload.code.length > 0
      ? payload.code
      : "unknown";
  const message =
    typeof payload.message === "string" && payload.message.length > 0
      ? payload.message
      : "Unknown Kandev error.";
  return new KandevRpcError(action, code, message, payload.details);
}

function decodeMessageData(data: unknown): string | null {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
  }
  return null;
}

function httpErrorMessage(body: unknown, fallback: string): string {
  if (isRecord(body) && typeof body.error === "string") {
    return body.error;
  }
  return fallback;
}

export function resolveKandevAgentAlias(alias: string): string {
  const normalized = nonEmpty(alias, "agent alias").trim().toLowerCase();
  return KANDEV_AGENT_ALIASES[normalized] ?? normalized;
}

export class KandevClient {
  readonly #baseUrl: URL;
  readonly #token?: string;
  readonly #requestTimeoutMs: number;
  readonly #connectTimeoutMs: number;
  readonly #webSocketPath: string;
  readonly #fetch: typeof globalThis.fetch;
  readonly #webSocketFactory: KandevWebSocketFactory;
  readonly #pending = new Map<string, PendingRequest>();
  readonly #listeners = new Set<KandevNotificationListener>();
  readonly #connectionListeners = new Set<KandevConnectionStateListener>();

  #socket: KandevWebSocketLike | undefined;
  #connectPromise: Promise<void> | undefined;
  #connectionState: KandevConnectionState = "disconnected";
  #closed = false;

  constructor(options: KandevClientOptions) {
    this.#baseUrl = baseUrl(options.baseUrl);
    if (options.token !== undefined) {
      this.#token = nonEmpty(options.token, "token");
    }
    this.#requestTimeoutMs = positiveTimeout(
      options.requestTimeoutMs,
      "requestTimeoutMs",
    );
    this.#connectTimeoutMs = positiveTimeout(
      options.connectTimeoutMs,
      "connectTimeoutMs",
    );
    this.#webSocketPath = options.webSocketPath ?? "/ws";
    if (!this.#webSocketPath.startsWith("/")) {
      throw new TypeError("webSocketPath must start with '/'.");
    }
    this.#fetch = options.fetch ?? globalThis.fetch;
    if (typeof this.#fetch !== "function") {
      throw new TypeError("A fetch implementation is required.");
    }
    this.#webSocketFactory =
      options.webSocketFactory ?? defaultWebSocketFactory;
  }

  async connect(): Promise<void> {
    if (this.#closed) {
      throw new KandevConnectionClosedError(
        "This KandevClient has been closed.",
      );
    }
    if (this.#socket?.readyState === WEBSOCKET_OPEN) return;
    if (this.#connectPromise !== undefined) {
      return this.#connectPromise;
    }

    this.#emitConnectionState({ state: "connecting" });

    const url = new URL(this.#baseUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.pathname = this.#webSocketPath;
    if (this.#token !== undefined) {
      url.searchParams.set("token", this.#token);
    }

    let socket: KandevWebSocketLike;
    try {
      socket = this.#webSocketFactory(url.toString());
    } catch (error) {
      this.#emitConnectionState({
        state: "disconnected",
        reason: "Failed to create the Kandev WebSocket.",
      });
      throw new KandevConnectionClosedError(
        "Failed to create the Kandev WebSocket.",
        undefined,
      );
    }
    this.#socket = socket;

    const promise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.#socket = undefined;
        socket.close(1000, "connect timeout");
        this.#emitConnectionState({
          state: "disconnected",
          reason: "WebSocket connect timed out.",
        });
        reject(
          new KandevTimeoutError(
            "WebSocket connect",
            this.#connectTimeoutMs,
          ),
        );
      }, this.#connectTimeoutMs);

      const rejectConnect = (error: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#socket = undefined;
        reject(error);
      };

      socket.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#emitConnectionState({ state: "connected" });
        resolve();
      };
      socket.onmessage = (event) => {
        this.#handleIncoming(event.data);
      };
      socket.onerror = () => {
        if (!settled) {
          this.#emitConnectionState({
            state: "disconnected",
            reason: "Kandev WebSocket failed before opening.",
          });
          rejectConnect(
            new KandevConnectionClosedError(
              "Kandev WebSocket failed before opening.",
            ),
          );
          return;
        }
        const error = new KandevConnectionClosedError(
          "Kandev WebSocket reported an error.",
        );
        if (this.#socket === socket) {
          this.#socket = undefined;
        }
        this.#emitConnectionState({
          state: "disconnected",
          reason: error.message,
        });
        this.#rejectPending(error);
        // WHATWG WebSocket clients may send only 1000 or application-defined
        // 3000-4999 codes. 1011 is a peer-reported protocol status and Node's
        // native implementation throws InvalidAccessError when sending it.
        socket.close(4000, "websocket error");
      };
      socket.onclose = (event) => {
        const error = new KandevConnectionClosedError(
          event.reason === undefined || event.reason.length === 0
            ? "Kandev WebSocket connection closed."
            : `Kandev WebSocket connection closed: ${event.reason}`,
          event.code,
        );
        if (!settled) rejectConnect(error);
        if (this.#socket === socket) {
          this.#socket = undefined;
        }
        this.#emitConnectionState({
          state: this.#closed ? "closed" : "disconnected",
          ...(event.reason === undefined || event.reason.length === 0
            ? {}
            : { reason: event.reason }),
          ...(event.code === undefined ? {} : { code: event.code }),
        });
        this.#rejectPending(error);
      };
    });

    this.#connectPromise = promise;
    try {
      await promise;
    } finally {
      if (this.#connectPromise === promise) {
        this.#connectPromise = undefined;
      }
    }
  }

  close(reason = "client closed"): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#emitConnectionState({ state: "closed", reason });
    const socket = this.#socket;
    this.#socket = undefined;
    const error = new KandevConnectionClosedError(
      `Kandev WebSocket closed by client: ${reason}`,
    );
    this.#rejectPending(error);
    if (socket !== undefined) {
      socket.close(1000, reason.slice(0, 123));
    }
  }

  onNotification(listener: KandevNotificationListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  onConnectionState(listener: KandevConnectionStateListener): () => void {
    this.#connectionListeners.add(listener);
    return () => {
      this.#connectionListeners.delete(listener);
    };
  }

  #emitConnectionState(event: KandevConnectionStateEvent): void {
    if (event.state === this.#connectionState) return;
    this.#connectionState = event.state;
    for (const listener of this.#connectionListeners) {
      try {
        listener(event);
      } catch {
        // Transport observers cannot break WebSocket lifecycle handling.
      }
    }
  }

  async negotiateAgent(
    alias: string,
    options: NegotiateAgentOptions = {},
  ): Promise<NegotiatedAgent> {
    const requestedAlias = nonEmpty(alias, "agent alias");
    const agentName = resolveKandevAgentAlias(alias);
    const agents = parseAgents(
      await this.#httpJson("GET", "/api/v1/agents"),
    );
    const agent = agents.find((candidate) => candidate.name === agentName);
    if (agent === undefined) {
      throw new KandevCapabilityError(
        agentName,
        "not_installed",
        "agent is absent from /api/v1/agents",
      );
    }

    let profiles = agent.profiles;
    if (options.profileId !== undefined) {
      profiles = profiles.filter(
        (profile) => profile.id === options.profileId,
      );
    }
    if (options.profileName !== undefined) {
      profiles = profiles.filter(
        (profile) => profile.name === options.profileName,
      );
    }
    if (profiles.length !== 1) {
      throw new KandevCapabilityError(
        agentName,
        profiles.length === 0 ? "profile_not_found" : "profile_ambiguous",
        profiles.length === 0
          ? "no profile matched the requested selector"
          : "select profileId or profileName explicitly",
      );
    }
    const profile = profiles[0];
    if (profile === undefined) {
      throw new KandevProtocolError(
        "Kandev returned an impossible empty profile selection.",
      );
    }

    const capabilityUrl =
      `/api/v1/agent-models/${encodeURIComponent(agentName)}` +
      (options.refresh === true ? "?refresh=true" : "");
    const capabilities = parseCapabilities(
      await this.#httpJson("GET", capabilityUrl),
    );
    if (
      options.requireReady !== false &&
      capabilities.status !== "ok"
    ) {
      throw new KandevCapabilityError(
        agentName,
        capabilities.status,
        capabilities.error,
      );
    }
    if (
      options.model !== undefined &&
      !capabilities.models.some((model) => model.id === options.model)
    ) {
      throw new KandevCapabilityError(
        agentName,
        "model_not_advertised",
        options.model,
      );
    }
    if (
      options.mode !== undefined &&
      !capabilities.modes.some((mode) => mode.id === options.mode)
    ) {
      throw new KandevCapabilityError(
        agentName,
        "mode_not_advertised",
        options.mode,
      );
    }

    const selectedModel =
      options.model ??
      (profile.model.length > 0 ? profile.model : capabilities.currentModelId);
    const selectedMode =
      options.mode ?? profile.mode ?? capabilities.currentModeId;
    return {
      requestedAlias,
      agentName,
      agentId: agent.id,
      profile,
      status: capabilities.status,
      ready: capabilities.status === "ok",
      models: capabilities.models,
      modes: capabilities.modes,
      ...(selectedModel === undefined ? {} : { selectedModel }),
      ...(selectedMode === undefined ? {} : { selectedMode }),
      ...(capabilities.currentModelId === undefined
        ? {}
        : { currentModelId: capabilities.currentModelId }),
      ...(capabilities.currentModeId === undefined
        ? {}
        : { currentModeId: capabilities.currentModeId }),
      ...(capabilities.error === undefined
        ? {}
        : { error: capabilities.error }),
    };
  }

  async getAgentProfileMcpConfig(
    profileId: string,
  ): Promise<KandevAgentProfileMcpConfig> {
    nonEmpty(profileId, "profileId");
    return parseAgentProfileMcpConfig(
      await this.#httpJson(
        "GET",
        `/api/v1/agent-profiles/${encodeURIComponent(profileId)}/mcp-config`,
      ),
      profileId,
    );
  }

  async listExecutorProfiles(): Promise<KandevExecutorProfilePage> {
    return parseExecutorProfilePage(
      await this.#httpJson("GET", "/api/v1/executor-profiles"),
    );
  }

  async getExecutorProfile(
    profileId: string,
  ): Promise<KandevExecutorProfile> {
    nonEmpty(profileId, "profileId");
    const page = await this.listExecutorProfiles();
    const matches = page.profiles.filter(
      (profile) => profile.id === profileId,
    );
    if (matches.length !== 1) {
      throw new KandevProtocolError(
        matches.length === 0
          ? "executor profiles response does not contain the requested profile."
          : "executor profiles response contains duplicate requested profile ids.",
      );
    }
    const profile = matches[0];
    if (profile === undefined) {
      throw new KandevProtocolError(
        "Kandev returned an impossible empty executor profile selection.",
      );
    }
    return profile;
  }

  async getRepository(repositoryId: string): Promise<KandevRepository> {
    nonEmpty(repositoryId, "repositoryId");
    return parseRepository(
      await this.#httpJson(
        "GET",
        `/api/v1/repositories/${encodeURIComponent(repositoryId)}`,
      ),
      repositoryId,
    );
  }

  async listRepositoryScripts(
    repositoryId: string,
  ): Promise<KandevRepositoryScriptPage> {
    nonEmpty(repositoryId, "repositoryId");
    return parseRepositoryScriptPage(
      await this.#httpJson(
        "GET",
        `/api/v1/repositories/${encodeURIComponent(repositoryId)}/scripts`,
      ),
      repositoryId,
    );
  }

  async getWorkflowSnapshot(
    workflowId: string,
  ): Promise<KandevWorkflowSnapshot> {
    nonEmpty(workflowId, "workflowId");
    const [snapshotResponse, stepsResponse] = await Promise.all([
      this.#httpJson(
        "GET",
        `/api/v1/workflows/${encodeURIComponent(workflowId)}/snapshot`,
      ),
      this.#httpJson(
        "GET",
        `/api/v1/workflows/${encodeURIComponent(workflowId)}/workflow/steps`,
      ),
    ]);
    const snapshot = parseWorkflowSnapshot(snapshotResponse, workflowId);
    const authoritativeSteps = parseAuthoritativeWorkflowSteps(
      stepsResponse,
      workflowId,
    );
    assertWorkflowStepsReconciled(snapshot.steps, authoritativeSteps);
    return {
      ...snapshot,
      steps: authoritativeSteps,
    };
  }

  async createTask(input: CreateTaskInput): Promise<KandevTask> {
    nonEmpty(input.workspaceId, "createTask.workspaceId");
    nonEmpty(input.workflowId, "createTask.workflowId");
    nonEmpty(input.title, "createTask.title");
    if (
      (input.startAgent === true || input.prepareSession === true) &&
      input.agentProfileId === undefined
    ) {
      throw new TypeError(
        "createTask.agentProfileId is required when starting or preparing a session.",
      );
    }
    const payload = {
      workspace_id: input.workspaceId,
      workflow_id: input.workflowId,
      workflow_step_id: input.workflowStepId,
      title: input.title,
      ...(input.description === undefined
        ? {}
        : { description: input.description }),
      ...(input.priority === undefined ? {} : { priority: input.priority }),
      ...(input.state === undefined ? {} : { state: input.state }),
      ...(input.repositories === undefined
        ? {}
        : { repositories: input.repositories.map(repositoryToWire) }),
      ...(input.position === undefined ? {} : { position: input.position }),
      ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
      ...(input.startAgent === undefined
        ? {}
        : { start_agent: input.startAgent }),
      ...(input.prepareSession === undefined
        ? {}
        : { prepare_session: input.prepareSession }),
      ...(input.agentProfileId === undefined
        ? {}
        : { agent_profile_id: input.agentProfileId }),
      ...(input.executorId === undefined
        ? {}
        : { executor_id: input.executorId }),
      ...(input.executorProfileId === undefined
        ? {}
        : { executor_profile_id: input.executorProfileId }),
      ...(input.planMode === undefined ? {} : { plan_mode: input.planMode }),
      ...(input.attachments === undefined
        ? {}
        : { attachments: input.attachments.map(attachmentToWire) }),
      ...(input.parentId === undefined ? {} : { parent_id: input.parentId }),
      ...(input.workspacePath === undefined
        ? {}
        : { workspace_path: input.workspacePath }),
    };
    return parseTask(await this.#httpJson("POST", "/api/v1/tasks", payload));
  }

  async getTask(taskId: string): Promise<KandevTask> {
    nonEmpty(taskId, "taskId");
    return parseTask(
      await this.#httpJson(
        "GET",
        `/api/v1/tasks/${encodeURIComponent(taskId)}`,
      ),
      taskId,
    );
  }

  async subscribeTask(taskId: string): Promise<SubscriptionAck> {
    nonEmpty(taskId, "taskId");
    return this.#request(
      "task.subscribe",
      { task_id: taskId },
      (payload) => parseSubscriptionAck(payload, "task_id", taskId),
    );
  }

  async subscribeSession(sessionId: string): Promise<SubscriptionAck> {
    nonEmpty(sessionId, "sessionId");
    return this.#request(
      "session.subscribe",
      { session_id: sessionId },
      (payload) =>
        parseSubscriptionAck(payload, "session_id", sessionId),
    );
  }

  async launchSession(
    input: LaunchSessionInput,
  ): Promise<LaunchSessionResult> {
    nonEmpty(input.taskId, "launchSession.taskId");
    nonEmpty(input.intent, "launchSession.intent");
    const payload = {
      task_id: input.taskId,
      intent: input.intent,
      ...(input.sessionId === undefined
        ? {}
        : { session_id: input.sessionId }),
      ...(input.agentProfileId === undefined
        ? {}
        : { agent_profile_id: input.agentProfileId }),
      ...(input.executorId === undefined
        ? {}
        : { executor_id: input.executorId }),
      ...(input.executorProfileId === undefined
        ? {}
        : { executor_profile_id: input.executorProfileId }),
      ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
      ...(input.planMode === undefined ? {} : { plan_mode: input.planMode }),
      ...(input.workflowStepId === undefined
        ? {}
        : { workflow_step_id: input.workflowStepId }),
      ...(input.priority === undefined ? {} : { priority: input.priority }),
      ...(input.launchWorkspace === undefined
        ? {}
        : { launch_workspace: input.launchWorkspace }),
      ...(input.skipMessageRecord === undefined
        ? {}
        : { skip_message_record: input.skipMessageRecord }),
      ...(input.autoStart === undefined
        ? {}
        : { auto_start: input.autoStart }),
      ...(input.attachments === undefined
        ? {}
        : { attachments: input.attachments.map(attachmentToWire) }),
    };
    return this.#request("session.launch", payload, parseLaunchResult);
  }

  async cancelTurn(sessionId: string): Promise<CancelTurnResult> {
    nonEmpty(sessionId, "sessionId");
    return this.#request(
      "agent.cancel",
      { session_id: sessionId },
      (payload) => {
        const root = record(payload, "agent.cancel response");
        const returnedId = string(
          root,
          "session_id",
          "agent.cancel response",
        );
        if (returnedId !== sessionId) {
          throw new KandevProtocolError(
            "agent.cancel response returned a different session_id.",
          );
        }
        return {
          success: literalTrue(
            root,
            "success",
            "agent.cancel response",
          ),
          sessionId: returnedId,
        };
      },
    );
  }

  async respondPermission(
    sessionId: string,
    pendingId: string,
    optionId: string,
  ): Promise<RespondPermissionResult> {
    nonEmpty(sessionId, "sessionId");
    nonEmpty(pendingId, "pendingId");
    nonEmpty(optionId, "optionId");
    return this.#request(
      "permission.respond",
      {
        session_id: sessionId,
        pending_id: pendingId,
        option_id: optionId,
        cancelled: false,
        rejected: false,
      },
      (payload) => {
        const root = record(payload, "permission.respond response");
        const returnedSessionId = string(
          root,
          "session_id",
          "permission.respond response",
        );
        const returnedPendingId = string(
          root,
          "pending_id",
          "permission.respond response",
        );
        if (
          returnedSessionId !== sessionId ||
          returnedPendingId !== pendingId
        ) {
          throw new KandevProtocolError(
            "permission.respond response returned different request identifiers.",
          );
        }
        return {
          success: literalTrue(
            root,
            "success",
            "permission.respond response",
          ),
          sessionId: returnedSessionId,
          pendingId: returnedPendingId,
        };
      },
    );
  }

  async stopSession(
    sessionId: string,
    options: StopSessionOptions = {},
  ): Promise<StopResult> {
    nonEmpty(sessionId, "sessionId");
    return this.#request(
      "session.stop",
      {
        session_id: sessionId,
        ...(options.reason === undefined ? {} : { reason: options.reason }),
        ...(options.force === undefined ? {} : { force: options.force }),
      },
      (payload) => {
        const root = record(payload, "session.stop response");
        return {
          success: literalTrue(
            root,
            "success",
            "session.stop response",
          ),
        };
      },
    );
  }

  async getTaskSessionStatus(
    taskId: string,
    sessionId: string,
  ): Promise<KandevTaskSessionStatus> {
    nonEmpty(taskId, "taskId");
    nonEmpty(sessionId, "sessionId");
    return this.#request(
      "task.session.status",
      { task_id: taskId, session_id: sessionId },
      (payload) =>
        parseTaskSessionStatus(payload, taskId, sessionId),
    );
  }

  async getSession(sessionId: string): Promise<KandevSessionSnapshot> {
    nonEmpty(sessionId, "sessionId");
    return parseSession(
      await this.#httpJson(
        "GET",
        `/api/v1/task-sessions/${encodeURIComponent(sessionId)}`,
      ),
      sessionId,
    );
  }

  async listTaskSessions(taskId: string): Promise<TaskSessionPage> {
    nonEmpty(taskId, "taskId");
    return parseTaskSessionPage(
      await this.#httpJson(
        "GET",
        `/api/v1/tasks/${encodeURIComponent(taskId)}/sessions`,
      ),
      taskId,
    );
  }

  async getSessionMessages(
    sessionId: string,
    query: MessageQuery = {},
  ): Promise<MessagePage> {
    nonEmpty(sessionId, "sessionId");
    const url = new URL(
      `/api/v1/task-sessions/${encodeURIComponent(sessionId)}/messages`,
      this.#baseUrl,
    );
    if (query.limit !== undefined) {
      if (!Number.isSafeInteger(query.limit) || query.limit < 1) {
        throw new TypeError("message query limit must be a positive integer.");
      }
      url.searchParams.set("limit", String(query.limit));
    }
    if (query.before !== undefined) {
      url.searchParams.set("before", query.before);
    }
    if (query.after !== undefined) {
      url.searchParams.set("after", query.after);
    }
    if (query.sort !== undefined) {
      url.searchParams.set("sort", query.sort);
    }
    return parseMessagePage(await this.#httpJson("GET", url));
  }

  async getSessionTurns(sessionId: string): Promise<TurnPage> {
    nonEmpty(sessionId, "sessionId");
    return parseTurnPage(
      await this.#httpJson(
        "GET",
        `/api/v1/task-sessions/${encodeURIComponent(sessionId)}/turns`,
      ),
    );
  }

  async cumulativeDiff(
    sessionId: string,
  ): Promise<CumulativeDiffSnapshot> {
    nonEmpty(sessionId, "sessionId");
    return this.#request(
      "session.cumulative_diff",
      { session_id: sessionId },
      (payload) => parseCumulativeDiffSnapshot(sessionId, payload),
    );
  }

  async #request<T>(
    action: string,
    payload: Record<string, unknown>,
    parse: (payload: unknown) => T,
  ): Promise<T> {
    await this.connect();
    const socket = this.#socket;
    if (socket === undefined || socket.readyState !== WEBSOCKET_OPEN) {
      throw new KandevConnectionClosedError(
        "Kandev WebSocket is not open.",
      );
    }

    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(
          new KandevTimeoutError(
            `WebSocket request ${action}`,
            this.#requestTimeoutMs,
          ),
        );
      }, this.#requestTimeoutMs);
      this.#pending.set(id, {
        action,
        parse,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      try {
        socket.send(
          JSON.stringify({
            id,
            type: "request",
            action,
            payload,
            timestamp: new Date().toISOString(),
          }),
        );
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(
          new KandevConnectionClosedError(
            `Failed to send Kandev WebSocket request ${action}.`,
          ),
        );
      }
    });
  }

  #handleIncoming(data: unknown): void {
    const text = decodeMessageData(data);
    if (text === null) return;

    let decoded: unknown;
    try {
      decoded = JSON.parse(text);
    } catch {
      return;
    }
    if (!isRecord(decoded)) return;

    if (decoded.type === "notification") {
      const action =
        typeof decoded.action === "string" ? decoded.action : "";
      const notification: KandevNotification = {
        type: "notification",
        action,
        payload: decoded.payload,
        timestamp:
          typeof decoded.timestamp === "string" ? decoded.timestamp : "",
      };
      const normalized = normalizeNotification(notification);
      if (normalized === null) return;
      for (const listener of this.#listeners) {
        try {
          listener(normalized);
        } catch {
          // A consumer callback cannot corrupt socket correlation or parsing.
        }
      }
      return;
    }

    if (decoded.type !== "response" && decoded.type !== "error") return;
    if (typeof decoded.id !== "string" || decoded.id.length === 0) return;
    const pending = this.#pending.get(decoded.id);
    if (pending === undefined) return;
    this.#pending.delete(decoded.id);
    clearTimeout(pending.timer);

    if (
      typeof decoded.action !== "string" ||
      decoded.action !== pending.action
    ) {
      pending.reject(
        new KandevProtocolError(
          `Kandev response action did not match request ${pending.action}.`,
        ),
      );
      return;
    }
    if (decoded.type === "error") {
      pending.reject(rpcError(pending.action, decoded.payload));
      return;
    }
    try {
      pending.resolve(pending.parse(decoded.payload));
    } catch (error) {
      pending.reject(
        error instanceof KandevProtocolError
          ? error
          : new KandevProtocolError(
              `Kandev response for ${pending.action} failed validation.`,
              { cause: error },
            ),
      );
    }
  }

  #rejectPending(error: unknown): void {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
  }

  async #httpJson(
    method: "GET" | "POST",
    path: string | URL,
    body?: unknown,
  ): Promise<unknown> {
    const url =
      path instanceof URL ? new URL(path) : new URL(path, this.#baseUrl);
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      this.#requestTimeoutMs,
    );
    try {
      const response = await this.#fetch(url, {
        method,
        headers: {
          accept: "application/json",
          ...(body === undefined
            ? {}
            : { "content-type": "application/json" }),
          ...(this.#token === undefined
            ? {}
            : { authorization: `Bearer ${this.#token}` }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });

      const responseText = await response.text();
      let responseBody: unknown;
      if (responseText.length > 0) {
        try {
          responseBody = JSON.parse(responseText);
        } catch (error) {
          if (!response.ok) {
            throw new KandevHttpError(
              method,
              url.toString(),
              response.status,
              response.statusText || "non-JSON error response",
              responseText,
            );
          }
          throw new KandevProtocolError(
            `Kandev HTTP ${method} ${url.pathname} returned invalid JSON.`,
            { cause: error },
          );
        }
      }
      if (!response.ok) {
        throw new KandevHttpError(
          method,
          url.toString(),
          response.status,
          httpErrorMessage(
            responseBody,
            response.statusText || "request failed",
          ),
          responseBody,
        );
      }
      if (responseBody === undefined) {
        throw new KandevProtocolError(
          `Kandev HTTP ${method} ${url.pathname} returned an empty body.`,
        );
      }
      return responseBody;
    } catch (error) {
      if (controller.signal.aborted) {
        throw new KandevTimeoutError(
          `HTTP ${method} ${url.pathname}`,
          this.#requestTimeoutMs,
        );
      }
      if (
        error instanceof KandevHttpError ||
        error instanceof KandevProtocolError
      ) {
        throw error;
      }
      throw new KandevError(
        `Kandev HTTP ${method} ${url.pathname} could not be completed.`,
        { cause: error },
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
