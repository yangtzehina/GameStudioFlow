import {
  canonicalJson,
  isSha256Digest,
  sha256Digest,
} from "@gamestudioflow/protocol";
import type { Sha256Digest } from "@gamestudioflow/protocol";

import {
  cancelTurnRequestDigest,
  prepareExecutionRequestDigest,
  runtimeChangeFingerprint,
  runtimeMutationLedgerDigest,
  startExecutionRequestDigest,
  stopExecutionRequestDigest,
} from "./canonical.js";
import {
  AGENT_RUNTIME_CONTRACT_VERSION,
} from "./types.js";
import type {
  CancelTurnInput,
  ExecutionSnapshot,
  FindOperationInput,
  MutationReceipt,
  PrepareExecutionInput,
  PreparedExecution,
  ReadExecutionChangesInput,
  ReadExecutionInput,
  RuntimeAttestation,
  RuntimeCapability,
  RuntimeChangeSnapshot,
  RuntimeExecutionBinding,
  RuntimeFileChange,
  RuntimeHint,
  RuntimeJournalSnapshot,
  RuntimeMessageSnapshot,
  RuntimeMutationLedgerEntry,
  RuntimeMutationLedgerSnapshot,
  RuntimeOperationReceipt,
  RuntimePendingMutation,
  RuntimePreflightInput,
  RuntimeProcessSnapshot,
  RuntimePromptMessage,
  RuntimeTurnSnapshot,
  RuntimeWorktreeBinding,
  StartExecutionInput,
  StopExecutionInput,
  StopReceipt,
  SubscribeExecutionInput,
} from "./types.js";

type PlainRecord = Record<string, unknown>;

const DIGEST_MESSAGE = "expected a lowercase sha256:<64 hex characters> digest";
const CAPABILITIES = new Set<RuntimeCapability>([
  "authoritative_read",
  "change_snapshot",
  "conditional_mutations",
  "hint_subscription",
  "irreversible_stop",
  "operation_lookup",
  "process_termination",
  "single_external_turn",
]);

function fail(path: string, message: string): never {
  throw new TypeError(`Invalid agent runtime contract at ${path}: ${message}`);
}

function record(
  value: unknown,
  path: string,
  allowedKeys: readonly string[],
): PlainRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return fail(path, "expected a plain object");
  }
  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype !== Object.prototype && prototype !== null) {
    return fail(path, "expected a plain object");
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    return fail(path, "symbol properties are not allowed");
  }
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      fail(`${path}.${key}`, "additional property is not allowed");
    }
  }
  return value as PlainRecord;
}

function has(recordValue: PlainRecord, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(recordValue, key);
}

function string(value: unknown, path: string): asserts value is string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    fail(path, "expected a non-empty string without NUL bytes");
  }
}

function boolean(value: unknown, path: string): asserts value is boolean {
  if (typeof value !== "boolean") {
    fail(path, "expected a boolean");
  }
}

function integer(value: unknown, path: string, minimum = 0): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) {
    fail(path, `expected a safe integer >= ${minimum}`);
  }
}

function digest(value: unknown, path: string): asserts value is Sha256Digest {
  if (typeof value !== "string" || !isSha256Digest(value)) {
    fail(path, DIGEST_MESSAGE);
  }
}

function literal<const T extends string | number | boolean>(
  value: unknown,
  expected: T,
  path: string,
): asserts value is T {
  if (value !== expected) {
    fail(path, `expected ${JSON.stringify(expected)}`);
  }
}

function oneOf<const T extends string>(
  value: unknown,
  choices: ReadonlySet<T>,
  path: string,
): asserts value is T {
  if (typeof value !== "string" || !choices.has(value as T)) {
    fail(path, `expected one of ${[...choices].join(", ")}`);
  }
}

function timestamp(value: unknown, path: string): asserts value is string {
  string(value, path);
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    fail(path, "expected an ISO-8601 UTC timestamp");
  }
}

function contractVersion(value: unknown, path: string): void {
  literal(value, AGENT_RUNTIME_CONTRACT_VERSION, path);
}

function array(
  value: unknown,
  path: string,
  validate: (entry: unknown, entryPath: string) => void,
): asserts value is readonly unknown[] {
  if (!Array.isArray(value)) {
    fail(path, "expected an array");
  }
  for (let index = 0; index < value.length; index += 1) {
    if (!(index in value)) {
      fail(`${path}[${index}]`, "sparse arrays are not allowed");
    }
    validate(value[index], `${path}[${index}]`);
  }
}

function sortedUniqueStrings(values: readonly string[], path: string): void {
  for (let index = 1; index < values.length; index += 1) {
    if ((values[index - 1] as string) >= (values[index] as string)) {
      fail(path, "expected strictly ascending, duplicate-free values");
    }
  }
}

function jsonObject(value: unknown, path: string): void {
  record(value, path, Object.keys(value as object));
  try {
    canonicalJson(value);
  } catch (error) {
    fail(path, error instanceof Error ? error.message : "expected JSON data");
  }
}

function absolutePath(value: unknown, path: string): asserts value is string {
  string(value, path);
  const segments = value.slice(1).split("/");
  if (
    !value.startsWith("/") ||
    value !== value.normalize("NFC") ||
    value.includes("\\") ||
    value.startsWith("//") ||
    (value !== "/" &&
      (value.endsWith("/") ||
        segments.some(
          (segment) => segment === "" || segment === "." || segment === "..",
        )))
  ) {
    fail(path, "expected a normalized absolute POSIX path");
  }
}

function relativePath(value: unknown, path: string): asserts value is string {
  string(value, path);
  if (
    value.startsWith("/") ||
    value.includes("\\") ||
    value.split("/").some((part) => part === "" || part === "." || part === "..") ||
    value === ".git" ||
    value.startsWith(".git/")
  ) {
    fail(path, "expected a safe repository-relative POSIX path outside .git");
  }
}

function gitCommit(value: unknown, path: string): asserts value is string {
  if (typeof value !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(value)) {
    fail(path, "expected a lowercase 40- or 64-hex Git object id");
  }
}

function executionBinding(
  value: unknown,
  path: string,
): asserts value is RuntimeExecutionBinding {
  const item = record(value, path, [
    "runId",
    "proposalId",
    "contextRevision",
    "contextDigest",
  ]);
  string(item["runId"], `${path}.runId`);
  string(item["proposalId"], `${path}.proposalId`);
  integer(item["contextRevision"], `${path}.contextRevision`, 1);
  digest(item["contextDigest"], `${path}.contextDigest`);
}

function worktreeBinding(
  value: unknown,
  path: string,
): asserts value is RuntimeWorktreeBinding {
  const item = record(value, path, ["repositoryPath", "path", "baseCommit"]);
  absolutePath(item["repositoryPath"], `${path}.repositoryPath`);
  absolutePath(item["path"], `${path}.path`);
  gitCommit(item["baseCommit"], `${path}.baseCommit`);
}

export function assertValidRuntimeAttestation(
  value: unknown,
): asserts value is RuntimeAttestation {
  const item = record(value, "$", [
    "contractVersion",
    "adapterId",
    "runtimeId",
    "runtimeVersion",
    "runtimeArtifactDigest",
    "protocol",
    "provider",
    "sandbox",
    "capabilities",
    "tools",
    "issuedAt",
  ]);
  contractVersion(item["contractVersion"], "$.contractVersion");
  string(item["adapterId"], "$.adapterId");
  string(item["runtimeId"], "$.runtimeId");
  string(item["runtimeVersion"], "$.runtimeVersion");
  digest(item["runtimeArtifactDigest"], "$.runtimeArtifactDigest");

  const protocol = record(item["protocol"], "$.protocol", [
    "name",
    "version",
    "transport",
    "artifactDigest",
  ]);
  string(protocol["name"], "$.protocol.name");
  string(protocol["version"], "$.protocol.version");
  oneOf(protocol["transport"], new Set(["acp", "in_process", "json_rpc", "other"]), "$.protocol.transport");
  digest(protocol["artifactDigest"], "$.protocol.artifactDigest");

  const provider = record(item["provider"], "$.provider", [
    "providerId",
    "profileId",
    "modelId",
  ]);
  string(provider["providerId"], "$.provider.providerId");
  string(provider["profileId"], "$.provider.profileId");
  string(provider["modelId"], "$.provider.modelId");

  const sandbox = record(item["sandbox"], "$.sandbox", [
    "kind",
    "enforced",
    "filesystem",
    "network",
    "process",
    "credentials",
    "attestationDigest",
  ]);
  string(sandbox["kind"], "$.sandbox.kind");
  boolean(sandbox["enforced"], "$.sandbox.enforced");
  oneOf(sandbox["filesystem"], new Set(["brokered", "unrestricted", "worktree_only", "unknown"]), "$.sandbox.filesystem");
  oneOf(sandbox["network"], new Set(["brokered", "denied", "unrestricted", "unknown"]), "$.sandbox.network");
  oneOf(sandbox["process"], new Set(["brokered", "isolated", "none", "unrestricted", "unknown"]), "$.sandbox.process");
  oneOf(sandbox["credentials"], new Set(["brokered", "isolated", "none", "shared", "unknown"]), "$.sandbox.credentials");
  if (has(sandbox, "attestationDigest")) {
    digest(sandbox["attestationDigest"], "$.sandbox.attestationDigest");
  }

  array(item["capabilities"], "$.capabilities", (entry, path) => {
    oneOf(entry, CAPABILITIES, path);
  });
  sortedUniqueStrings(item["capabilities"] as string[], "$.capabilities");

  array(item["tools"], "$.tools", (entry, path) => {
    const tool = record(entry, path, ["name", "effect", "inputSchemaDigest"]);
    string(tool["name"], `${path}.name`);
    oneOf(tool["effect"], new Set(["network", "process", "read", "write"]), `${path}.effect`);
    digest(tool["inputSchemaDigest"], `${path}.inputSchemaDigest`);
  });
  const toolNames = (item["tools"] as { readonly name: string }[]).map((tool) => tool.name);
  sortedUniqueStrings(toolNames, "$.tools");
  timestamp(item["issuedAt"], "$.issuedAt");
}

export function assertValidRuntimePreflightInput(
  value: unknown,
): asserts value is RuntimePreflightInput {
  const item = record(value, "$", ["contractVersion", "requiredCapabilities"]);
  contractVersion(item["contractVersion"], "$.contractVersion");
  array(item["requiredCapabilities"], "$.requiredCapabilities", (entry, path) => {
    oneOf(entry, CAPABILITIES, path);
  });
  sortedUniqueStrings(item["requiredCapabilities"] as string[], "$.requiredCapabilities");
}

function validatePrepareBody(item: PlainRecord, path: string): void {
  contractVersion(item["contractVersion"], `${path}.contractVersion`);
  string(item["operationId"], `${path}.operationId`);
  literal(item["expectedRevision"], 0, `${path}.expectedRevision`);
  executionBinding(item["binding"], `${path}.binding`);
  worktreeBinding(item["worktree"], `${path}.worktree`);
  digest(item["promptDigest"], `${path}.promptDigest`);
  digest(item["runtimeAttestationDigest"], `${path}.runtimeAttestationDigest`);
  timestamp(item["deadlineAt"], `${path}.deadlineAt`);
  if (has(item, "metadata")) {
    jsonObject(item["metadata"], `${path}.metadata`);
  }
}

export function assertValidPrepareExecutionInput(
  value: unknown,
): asserts value is PrepareExecutionInput {
  const item = record(value, "$", [
    "contractVersion",
    "operationId",
    "requestDigest",
    "expectedRevision",
    "binding",
    "worktree",
    "promptDigest",
    "runtimeAttestationDigest",
    "deadlineAt",
    "metadata",
  ]);
  validatePrepareBody(item, "$");
  digest(item["requestDigest"], "$.requestDigest");
  const { requestDigest: _requestDigest, ...request } = item as unknown as PrepareExecutionInput;
  if (item["requestDigest"] !== prepareExecutionRequestDigest(request)) {
    fail("$.requestDigest", "does not match the canonical prepare request");
  }
}

export function assertValidPreparedExecution(
  value: unknown,
): asserts value is PreparedExecution {
  const item = record(value, "$", [
    "contractVersion",
    "adapterId",
    "operationId",
    "requestDigest",
    "runtimeAttestationDigest",
    "jobId",
    "sessionId",
    "executionId",
    "turnId",
    "binding",
    "worktree",
    "promptDigest",
    "revision",
    "state",
    "createdAt",
  ]);
  contractVersion(item["contractVersion"], "$.contractVersion");
  for (const key of ["adapterId", "operationId", "jobId", "sessionId", "executionId", "turnId"] as const) {
    string(item[key], `$.${key}`);
  }
  digest(item["requestDigest"], "$.requestDigest");
  digest(item["runtimeAttestationDigest"], "$.runtimeAttestationDigest");
  executionBinding(item["binding"], "$.binding");
  worktreeBinding(item["worktree"], "$.worktree");
  digest(item["promptDigest"], "$.promptDigest");
  literal(item["revision"], 1, "$.revision");
  literal(item["state"], "PREPARED", "$.state");
  timestamp(item["createdAt"], "$.createdAt");
}

function conditionalMutation(
  value: unknown,
  allowed: readonly string[],
): PlainRecord {
  const item = record(value, "$", allowed);
  contractVersion(item["contractVersion"], "$.contractVersion");
  string(item["operationId"], "$.operationId");
  digest(item["requestDigest"], "$.requestDigest");
  string(item["executionId"], "$.executionId");
  integer(item["expectedRevision"], "$.expectedRevision", 1);
  string(item["expectedTurnId"], "$.expectedTurnId");
  return item;
}

export function assertValidStartExecutionInput(
  value: unknown,
): asserts value is StartExecutionInput {
  const item = conditionalMutation(value, [
    "contractVersion", "operationId", "requestDigest", "executionId",
    "expectedRevision", "expectedTurnId", "prompt", "promptDigest",
  ]);
  string(item["prompt"], "$.prompt");
  digest(item["promptDigest"], "$.promptDigest");
  if (item["promptDigest"] !== sha256Digest(item["prompt"] as string)) {
    fail("$.promptDigest", "does not match the exact UTF-8 prompt bytes");
  }
  const { requestDigest: _requestDigest, ...request } = item as unknown as StartExecutionInput;
  if (item["requestDigest"] !== startExecutionRequestDigest(request)) {
    fail("$.requestDigest", "does not match the canonical start request");
  }
}

export function assertValidCancelTurnInput(
  value: unknown,
): asserts value is CancelTurnInput {
  const item = conditionalMutation(value, [
    "contractVersion", "operationId", "requestDigest", "executionId",
    "expectedRevision", "expectedTurnId", "reason",
  ]);
  string(item["reason"], "$.reason");
  const { requestDigest: _requestDigest, ...request } = item as unknown as CancelTurnInput;
  if (item["requestDigest"] !== cancelTurnRequestDigest(request)) {
    fail("$.requestDigest", "does not match the canonical cancel request");
  }
}

export function assertValidStopExecutionInput(
  value: unknown,
): asserts value is StopExecutionInput {
  const item = conditionalMutation(value, [
    "contractVersion", "operationId", "requestDigest", "executionId",
    "expectedRevision", "expectedTurnId", "force", "reason",
  ]);
  literal(item["force"], true, "$.force");
  string(item["reason"], "$.reason");
  const { requestDigest: _requestDigest, ...request } = item as unknown as StopExecutionInput;
  if (item["requestDigest"] !== stopExecutionRequestDigest(request)) {
    fail("$.requestDigest", "does not match the canonical stop request");
  }
}

function validateReadInput(
  value: unknown,
  allowed: readonly string[],
): PlainRecord {
  const item = record(value, "$", allowed);
  contractVersion(item["contractVersion"], "$.contractVersion");
  string(item["executionId"], "$.executionId");
  return item;
}

export function assertValidFindOperationInput(
  value: unknown,
): asserts value is FindOperationInput {
  const item = record(value, "$", ["contractVersion", "operationId"]);
  contractVersion(item["contractVersion"], "$.contractVersion");
  string(item["operationId"], "$.operationId");
}

export function assertValidReadExecutionInput(
  value: unknown,
): asserts value is ReadExecutionInput {
  validateReadInput(value, ["contractVersion", "executionId"]);
}

export function assertValidReadExecutionChangesInput(
  value: unknown,
): asserts value is ReadExecutionChangesInput {
  validateReadInput(value, ["contractVersion", "executionId"]);
}

export function assertValidSubscribeExecutionInput(
  value: unknown,
): asserts value is SubscribeExecutionInput {
  const item = validateReadInput(value, ["contractVersion", "executionId", "afterSequence"]);
  integer(item["afterSequence"], "$.afterSequence");
}

const EXECUTION_STATES = new Set([
  "PREPARED", "RUNNING", "IDLE", "CANCELLING", "STOPPING", "STOPPED",
  "FAILED", "UNCERTAIN_SIDE_EFFECT",
]);

function validateMutationReceipt(
  value: unknown,
  path: string,
): asserts value is MutationReceipt {
  const item = record(value, path, [
    "contractVersion", "kind", "operationId", "requestDigest", "executionId",
    "sessionId", "turnId", "revision", "state", "recordedAt",
  ]);
  contractVersion(item["contractVersion"], `${path}.contractVersion`);
  oneOf(item["kind"], new Set(["cancel_turn", "start"]), `${path}.kind`);
  for (const key of ["operationId", "executionId", "sessionId", "turnId"] as const) {
    string(item[key], `${path}.${key}`);
  }
  digest(item["requestDigest"], `${path}.requestDigest`);
  integer(item["revision"], `${path}.revision`, 1);
  oneOf(item["state"], EXECUTION_STATES, `${path}.state`);
  timestamp(item["recordedAt"], `${path}.recordedAt`);
}

export function assertValidMutationReceipt(
  value: unknown,
): asserts value is MutationReceipt {
  validateMutationReceipt(value, "$");
}

function validateStopReceipt(
  value: unknown,
  path: string,
): asserts value is StopReceipt {
  const item = record(value, path, [
    "contractVersion", "kind", "operationId", "requestDigest", "executionId",
    "sessionId", "turnId", "revision", "state", "irreversible", "resumable",
    "workerTerminated", "stoppedAt",
  ]);
  contractVersion(item["contractVersion"], `${path}.contractVersion`);
  literal(item["kind"], "stop", `${path}.kind`);
  for (const key of ["operationId", "executionId", "sessionId", "turnId"] as const) {
    string(item[key], `${path}.${key}`);
  }
  digest(item["requestDigest"], `${path}.requestDigest`);
  integer(item["revision"], `${path}.revision`, 1);
  literal(item["state"], "STOPPED", `${path}.state`);
  literal(item["irreversible"], true, `${path}.irreversible`);
  literal(item["resumable"], false, `${path}.resumable`);
  literal(item["workerTerminated"], true, `${path}.workerTerminated`);
  timestamp(item["stoppedAt"], `${path}.stoppedAt`);
}

export function assertValidStopReceipt(value: unknown): asserts value is StopReceipt {
  validateStopReceipt(value, "$");
}

export function assertValidRuntimeOperationReceipt(
  value: unknown,
): asserts value is RuntimeOperationReceipt {
  const discriminant = value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)["kind"]
    : undefined;
  if (discriminant === "stop") {
    validateStopReceipt(value, "$");
    return;
  }
  validateMutationReceipt(value, "$");
}

function validateTurn(value: unknown, path: string): asserts value is RuntimeTurnSnapshot {
  const item = record(value, path, [
    "turnId", "promptDigest", "state", "firstSequence", "lastSequence",
    "messageIds", "startedAt", "completedAt",
  ]);
  string(item["turnId"], `${path}.turnId`);
  digest(item["promptDigest"], `${path}.promptDigest`);
  oneOf(item["state"], new Set(["PREPARED", "RUNNING", "COMPLETED", "CANCELLED", "FAILED"]), `${path}.state`);
  integer(item["firstSequence"], `${path}.firstSequence`);
  integer(item["lastSequence"], `${path}.lastSequence`);
  if ((item["lastSequence"] as number) < (item["firstSequence"] as number)) {
    fail(`${path}.lastSequence`, "must be >= firstSequence");
  }
  array(item["messageIds"], `${path}.messageIds`, (entry, entryPath) => string(entry, entryPath));
  const ids = item["messageIds"] as string[];
  if (new Set(ids).size !== ids.length) {
    fail(`${path}.messageIds`, "duplicate message ids are not allowed");
  }
  if (has(item, "startedAt")) timestamp(item["startedAt"], `${path}.startedAt`);
  if (has(item, "completedAt")) timestamp(item["completedAt"], `${path}.completedAt`);
}

function messageBase(item: PlainRecord, path: string): void {
  string(item["messageId"], `${path}.messageId`);
  string(item["turnId"], `${path}.turnId`);
  integer(item["sequence"], `${path}.sequence`, 1);
  timestamp(item["createdAt"], `${path}.createdAt`);
}

function validateMessage(value: unknown, path: string): asserts value is RuntimeMessageSnapshot {
  if (value === null || typeof value !== "object") fail(path, "expected a message object");
  const kind = (value as Record<string, unknown>)["kind"];
  if (kind === "prompt" || kind === "agent_text") {
    const extra = kind === "agent_text" ? ["final"] : [];
    const item = record(value, path, [
      "messageId", "turnId", "sequence", "createdAt", "kind", "role",
      "content", "contentDigest", ...extra,
    ]);
    messageBase(item, path);
    literal(item["kind"], kind, `${path}.kind`);
    literal(item["role"], kind === "prompt" ? "user" : "assistant", `${path}.role`);
    string(item["content"], `${path}.content`);
    digest(item["contentDigest"], `${path}.contentDigest`);
    if (item["contentDigest"] !== sha256Digest(item["content"] as string)) {
      fail(`${path}.contentDigest`, "does not match content bytes");
    }
    if (kind === "agent_text") boolean(item["final"], `${path}.final`);
    return;
  }
  if (kind === "tool_call") {
    const item = record(value, path, [
      "messageId", "turnId", "sequence", "createdAt", "kind", "role",
      "callId", "toolName", "inputDigest", "mutating",
    ]);
    messageBase(item, path);
    literal(item["kind"], "tool_call", `${path}.kind`);
    literal(item["role"], "assistant", `${path}.role`);
    string(item["callId"], `${path}.callId`);
    string(item["toolName"], `${path}.toolName`);
    digest(item["inputDigest"], `${path}.inputDigest`);
    boolean(item["mutating"], `${path}.mutating`);
    return;
  }
  if (kind === "tool_result") {
    const item = record(value, path, [
      "messageId", "turnId", "sequence", "createdAt", "kind", "role",
      "callId", "toolName", "outputDigest", "success", "summary",
    ]);
    messageBase(item, path);
    literal(item["kind"], "tool_result", `${path}.kind`);
    literal(item["role"], "tool", `${path}.role`);
    string(item["callId"], `${path}.callId`);
    string(item["toolName"], `${path}.toolName`);
    digest(item["outputDigest"], `${path}.outputDigest`);
    boolean(item["success"], `${path}.success`);
    string(item["summary"], `${path}.summary`);
    return;
  }
  if (kind === "error") {
    const item = record(value, path, [
      "messageId", "turnId", "sequence", "createdAt", "kind", "role", "code", "message",
    ]);
    messageBase(item, path);
    literal(item["kind"], "error", `${path}.kind`);
    literal(item["role"], "system", `${path}.role`);
    string(item["code"], `${path}.code`);
    string(item["message"], `${path}.message`);
    return;
  }
  fail(`${path}.kind`, "unknown message kind");
}

function activeCall(value: unknown, path: string): void {
  const item = record(value, path, ["callId", "name", "startedAt"]);
  string(item["callId"], `${path}.callId`);
  string(item["name"], `${path}.name`);
  timestamp(item["startedAt"], `${path}.startedAt`);
}

function pendingMutation(value: unknown, path: string): asserts value is RuntimePendingMutation {
  const item = record(value, path, [
    "mutationId", "toolCallId", "toolName", "intentDigest", "state",
  ]);
  string(item["mutationId"], `${path}.mutationId`);
  string(item["toolCallId"], `${path}.toolCallId`);
  string(item["toolName"], `${path}.toolName`);
  digest(item["intentDigest"], `${path}.intentDigest`);
  oneOf(item["state"], new Set(["INTENT_RECORDED", "APPLYING"]), `${path}.state`);
}

function processSnapshot(value: unknown, path: string): asserts value is RuntimeProcessSnapshot {
  const item = record(value, path, ["state", "workerId", "startedAt", "terminatedAt"]);
  oneOf(item["state"], new Set(["NOT_STARTED", "RUNNING", "TERMINATED", "UNKNOWN"]), `${path}.state`);
  if (has(item, "workerId")) string(item["workerId"], `${path}.workerId`);
  if (has(item, "startedAt")) timestamp(item["startedAt"], `${path}.startedAt`);
  if (has(item, "terminatedAt")) timestamp(item["terminatedAt"], `${path}.terminatedAt`);
  if (item["state"] === "TERMINATED" && !has(item, "terminatedAt")) {
    fail(`${path}.terminatedAt`, "required for a terminated process");
  }
}

function journalSnapshot(value: unknown, path: string): asserts value is RuntimeJournalSnapshot {
  const item = record(value, path, ["firstSequence", "lastSequence", "headDigest", "complete"]);
  integer(item["firstSequence"], `${path}.firstSequence`);
  integer(item["lastSequence"], `${path}.lastSequence`);
  if ((item["lastSequence"] as number) < (item["firstSequence"] as number)) {
    fail(`${path}.lastSequence`, "must be >= firstSequence");
  }
  digest(item["headDigest"], `${path}.headDigest`);
  boolean(item["complete"], `${path}.complete`);
}

export function assertValidExecutionSnapshot(
  value: unknown,
): asserts value is ExecutionSnapshot {
  const item = record(value, "$", [
    "contractVersion", "adapterId", "runtimeAttestationDigest", "jobId", "sessionId",
    "executionId", "pinnedTurnId", "revision", "state", "acceptedPromptCount",
    "turns", "messages", "activeProviderCall", "activeToolCall", "pendingMutations",
    "process", "journal", "resumable", "failure", "observedAt",
  ]);
  contractVersion(item["contractVersion"], "$.contractVersion");
  for (const key of ["adapterId", "jobId", "sessionId", "executionId", "pinnedTurnId"] as const) {
    string(item[key], `$.${key}`);
  }
  digest(item["runtimeAttestationDigest"], "$.runtimeAttestationDigest");
  integer(item["revision"], "$.revision", 1);
  oneOf(item["state"], EXECUTION_STATES, "$.state");
  integer(item["acceptedPromptCount"], "$.acceptedPromptCount");
  array(item["turns"], "$.turns", validateTurn);
  array(item["messages"], "$.messages", validateMessage);
  if (has(item, "activeProviderCall")) activeCall(item["activeProviderCall"], "$.activeProviderCall");
  if (has(item, "activeToolCall")) activeCall(item["activeToolCall"], "$.activeToolCall");
  array(item["pendingMutations"], "$.pendingMutations", pendingMutation);
  processSnapshot(item["process"], "$.process");
  journalSnapshot(item["journal"], "$.journal");
  boolean(item["resumable"], "$.resumable");
  if (has(item, "failure")) {
    const failure = record(item["failure"], "$.failure", ["code", "message", "retryable"]);
    string(failure["code"], "$.failure.code");
    string(failure["message"], "$.failure.message");
    boolean(failure["retryable"], "$.failure.retryable");
  }
  timestamp(item["observedAt"], "$.observedAt");

  const turns = item["turns"] as RuntimeTurnSnapshot[];
  const messages = item["messages"] as RuntimeMessageSnapshot[];
  const journal = item["journal"] as RuntimeJournalSnapshot;
  const turnIds = turns.map((turn) => turn.turnId);
  if (new Set(turnIds).size !== turnIds.length) fail("$.turns", "duplicate turn ids are not allowed");
  if (!turnIds.includes(item["pinnedTurnId"] as string)) fail("$.pinnedTurnId", "must identify an observed turn");
  const messageIds = messages.map((message) => message.messageId);
  if (new Set(messageIds).size !== messageIds.length) fail("$.messages", "duplicate message ids are not allowed");
  for (let index = 1; index < messages.length; index += 1) {
    if ((messages[index - 1] as RuntimeMessageSnapshot).sequence >= (messages[index] as RuntimeMessageSnapshot).sequence) {
      fail("$.messages", "message sequence must be strictly ascending");
    }
  }
  if (journal.complete) {
    for (const message of messages) {
      if (
        message.sequence < journal.firstSequence ||
        message.sequence > journal.lastSequence
      ) {
        fail(
          "$.journal",
          "complete journal bounds must contain every projected message sequence",
        );
      }
    }
  }
  const knownTurns = new Set(turnIds);
  for (const message of messages) {
    if (!knownTurns.has(message.turnId)) fail("$.messages", "message references an unknown turn");
  }
  for (const turn of turns) {
    const actual = messages.filter((message) => message.turnId === turn.turnId).map((message) => message.messageId);
    if (canonicalJson(actual) !== canonicalJson(turn.messageIds)) {
      fail("$.turns", `messageIds do not match messages for turn ${turn.turnId}`);
    }
    const prompt = messages.find(
      (message): message is RuntimePromptMessage =>
        message.turnId === turn.turnId && message.kind === "prompt",
    );
    if (prompt !== undefined && prompt.contentDigest !== turn.promptDigest) {
      fail("$.turns", `promptDigest does not match prompt for turn ${turn.turnId}`);
    }
  }
  const promptCount = messages.filter((message) => message.kind === "prompt").length;
  if (promptCount !== item["acceptedPromptCount"]) {
    fail("$.acceptedPromptCount", "must equal the observed prompt message count");
  }
  if (item["state"] === "STOPPED") {
    if (item["resumable"] !== false) fail("$.resumable", "stopped execution must not be resumable");
    if ((item["process"] as RuntimeProcessSnapshot).state !== "TERMINATED") fail("$.process.state", "stopped execution must have a terminated process");
    if ((item["pendingMutations"] as unknown[]).length !== 0) fail("$.pendingMutations", "stopped execution cannot have pending mutations");
    if (has(item, "activeProviderCall") || has(item, "activeToolCall")) fail("$", "stopped execution cannot have active calls");
  }
}

function ledgerEntry(value: unknown, path: string): asserts value is RuntimeMutationLedgerEntry {
  const item = record(value, path, [
    "mutationId", "sequence", "toolCallId", "toolName", "path", "state",
    "intentDigest", "beforeDigest", "afterDigest",
  ]);
  string(item["mutationId"], `${path}.mutationId`);
  integer(item["sequence"], `${path}.sequence`, 1);
  string(item["toolCallId"], `${path}.toolCallId`);
  string(item["toolName"], `${path}.toolName`);
  relativePath(item["path"], `${path}.path`);
  oneOf(item["state"], new Set(["APPLIED", "INTENT_RECORDED"]), `${path}.state`);
  digest(item["intentDigest"], `${path}.intentDigest`);
  digest(item["beforeDigest"], `${path}.beforeDigest`);
  digest(item["afterDigest"], `${path}.afterDigest`);
}

function ledgerSnapshot(value: unknown, path: string): asserts value is RuntimeMutationLedgerSnapshot {
  const item = record(value, path, [
    "intentCount", "appliedCount", "pendingCount", "entries", "headDigest", "complete",
  ]);
  integer(item["intentCount"], `${path}.intentCount`);
  integer(item["appliedCount"], `${path}.appliedCount`);
  integer(item["pendingCount"], `${path}.pendingCount`);
  array(item["entries"], `${path}.entries`, ledgerEntry);
  digest(item["headDigest"], `${path}.headDigest`);
  boolean(item["complete"], `${path}.complete`);
  const entries = item["entries"] as RuntimeMutationLedgerEntry[];
  const ids = new Set<string>();
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index] as RuntimeMutationLedgerEntry;
    if (ids.has(entry.mutationId)) fail(`${path}.entries`, "duplicate mutation ids are not allowed");
    ids.add(entry.mutationId);
    if (index > 0 && (entries[index - 1] as RuntimeMutationLedgerEntry).sequence >= entry.sequence) {
      fail(`${path}.entries`, "sequence must be strictly ascending");
    }
  }
  const applied = entries.filter((entry) => entry.state === "APPLIED").length;
  if (item["intentCount"] !== entries.length || item["appliedCount"] !== applied || item["pendingCount"] !== entries.length - applied) {
    fail(path, "ledger aggregate counts do not match entries");
  }
  if (item["headDigest"] !== runtimeMutationLedgerDigest(entries)) {
    fail(`${path}.headDigest`, "does not match canonical ledger entries");
  }
}

function fileChange(value: unknown, path: string): asserts value is RuntimeFileChange {
  const item = record(value, path, [
    "path", "status", "previousPath", "baseDigest", "currentDigest",
  ]);
  relativePath(item["path"], `${path}.path`);
  oneOf(item["status"], new Set(["added", "deleted", "modified", "renamed", "type_changed", "untracked"]), `${path}.status`);
  if (has(item, "previousPath")) relativePath(item["previousPath"], `${path}.previousPath`);
  if (has(item, "baseDigest")) digest(item["baseDigest"], `${path}.baseDigest`);
  if (has(item, "currentDigest")) digest(item["currentDigest"], `${path}.currentDigest`);
  if (item["status"] === "renamed" && !has(item, "previousPath")) fail(`${path}.previousPath`, "required for renamed files");
  if (item["status"] !== "renamed" && has(item, "previousPath")) fail(`${path}.previousPath`, "only allowed for renamed files");
  if (item["status"] === "added" || item["status"] === "untracked") {
    if (has(item, "baseDigest") || !has(item, "currentDigest")) fail(path, "added/untracked files require only currentDigest");
  } else if (item["status"] === "deleted") {
    if (!has(item, "baseDigest") || has(item, "currentDigest")) fail(path, "deleted files require only baseDigest");
  } else if (!has(item, "baseDigest") || !has(item, "currentDigest")) {
    fail(path, "modified/renamed/type_changed files require baseDigest and currentDigest");
  }
}

export function assertValidRuntimeChangeSnapshot(
  value: unknown,
): asserts value is RuntimeChangeSnapshot {
  const item = record(value, "$", [
    "contractVersion", "executionId", "sessionId", "turnId", "revision",
    "baseCommit", "headCommit", "files", "ledger", "complete", "truncated",
    "fingerprint", "observedAt",
  ]);
  contractVersion(item["contractVersion"], "$.contractVersion");
  for (const key of ["executionId", "sessionId", "turnId"] as const) string(item[key], `$.${key}`);
  integer(item["revision"], "$.revision", 1);
  gitCommit(item["baseCommit"], "$.baseCommit");
  gitCommit(item["headCommit"], "$.headCommit");
  array(item["files"], "$.files", fileChange);
  const files = item["files"] as RuntimeFileChange[];
  const paths = files.map((entry) => entry.path);
  sortedUniqueStrings(paths, "$.files");
  ledgerSnapshot(item["ledger"], "$.ledger");
  boolean(item["complete"], "$.complete");
  boolean(item["truncated"], "$.truncated");
  if (item["complete"] === item["truncated"]) fail("$", "complete must be the inverse of truncated");
  digest(item["fingerprint"], "$.fingerprint");
  timestamp(item["observedAt"], "$.observedAt");
  if (item["fingerprint"] !== runtimeChangeFingerprint(item as unknown as RuntimeChangeSnapshot)) {
    fail("$.fingerprint", "does not match the canonical change snapshot");
  }
}

export function assertValidRuntimeHint(value: unknown): asserts value is RuntimeHint {
  const item = record(value, "$", ["contractVersion", "executionId", "sequence", "kind", "emittedAt"]);
  contractVersion(item["contractVersion"], "$.contractVersion");
  string(item["executionId"], "$.executionId");
  integer(item["sequence"], "$.sequence", 1);
  oneOf(item["kind"], new Set(["changes_available", "message_available", "operation_recorded", "state_changed"]), "$.kind");
  timestamp(item["emittedAt"], "$.emittedAt");
}

export function isValidAgentRuntimeContract(
  value: unknown,
  assertion: (candidate: unknown) => void,
): boolean {
  try {
    assertion(value);
    return true;
  } catch {
    return false;
  }
}
