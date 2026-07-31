import {
  canonicalJson,
  sha256Digest,
  type ContextSnapshot,
  type JsonValue,
  type ContentRef,
  type OutputEnvelope,
  type RunEnvelope,
  type Sha256Digest,
} from "@gamestudioflow/protocol";
import type {
  BindExecutionInput,
  ObserveExecutionInput,
  PinExecutionTurnInput,
  RecordOutputInput,
  RunExecution,
  TerminalizeExecutionInput,
} from "@gamestudioflow/context-kernel";
import {
  AGENT_RUNTIME_CONTRACT_VERSION,
  assertValidExecutionSnapshot,
  assertValidPreparedExecution,
  assertValidRuntimeAttestation,
  assertValidRuntimeChangeSnapshot,
  assertValidRuntimeOperationReceipt,
  createPrepareExecutionInput,
  createStartExecutionInput,
  createStopExecutionInput,
  runtimeAttestationDigest as computeRuntimeAttestationDigest,
  runtimeChangeFingerprint,
  runtimeMutationLedgerDigest,
  type AuditedAgentRuntimePort,
  type ExecutionSnapshot,
  type PreparedExecution,
  type RuntimeAttestation,
  type RuntimeCapability,
  type RuntimeChangeSnapshot,
  type RuntimeOperationReceipt,
  type RuntimeAgentTextMessage,
} from "@gamestudioflow/agent-runtime";

import type {
  AgentRunExecutionPort,
  AgentRunOutcome,
  WaitForAgentRunOutcomeOptions,
} from "../../application/agent-runs/contracts.js";
import { ContentAddressedArtifactStore } from "../../application/agent-runs/artifact-store.js";
import {
  HostGitWorktreeInspector,
  type LocalWorktreeSnapshot,
  type AgentWorktreeInspector,
} from "../../application/agent-runs/git-worktree.js";
import type { AgentWorkspaceBoundary } from "../../application/agent-runs/workspace-boundary.js";

export const LOCAL_AGENT_ADAPTER_ID = "local-agent-sim";
const FULL_GIT_OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REQUIRED_CAPABILITIES = [
  "authoritative_read",
  "change_snapshot",
  "conditional_mutations",
  "irreversible_stop",
  "operation_lookup",
  "process_termination",
  "single_external_turn",
] as const satisfies readonly RuntimeCapability[];
const LOCAL_RUNTIME_CAPABILITIES = [
  "authoritative_read",
  "change_snapshot",
  "conditional_mutations",
  "hint_subscription",
  "irreversible_stop",
  "operation_lookup",
  "process_termination",
  "single_external_turn",
] as const satisfies readonly RuntimeCapability[];
const LOCAL_RUNTIME_ARTIFACT_DIGEST = sha256Digest(
  "@gamestudioflow/local-agent-runtime@0.1.0",
);
const LOCAL_RUNTIME_SANDBOX_DIGEST = sha256Digest({
  filesystem: "tracked-files-only",
  network: "no-provider-network",
  process: "no-process-tool",
  credentials: "none",
});
const LOCAL_RUNTIME_TOOLS = [
  { name: "list_tracked_files", effect: "read" },
  { name: "read_tracked_file", effect: "read" },
  { name: "replace_exact_text", effect: "write" },
  { name: "search_tracked_text", effect: "read" },
].map((tool) => ({
  ...tool,
  inputSchemaDigest: sha256Digest({
    name: tool.name,
    additionalProperties: false,
  }),
}));

type BoundedResult<T> =
  | { readonly kind: "value"; readonly value: T }
  | { readonly kind: "error"; readonly error: unknown }
  | { readonly kind: "timeout" };

async function settleWithin<T>(
  operation: Promise<T>,
  timeoutMs: number,
): Promise<BoundedResult<T>> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return { kind: "timeout" };
  }
  return await new Promise<BoundedResult<T>>((resolve) => {
    let settled = false;
    const finish = (result: BoundedResult<T>): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(
      () => finish({ kind: "timeout" }),
      Math.max(1, Math.ceil(timeoutMs)),
    );
    operation.then(
      (value) => finish({ kind: "value", value }),
      (error: unknown) => finish({ kind: "error", error }),
    );
  });
}

export interface LocalAgentKernelPort {
  run(runId: string): RunEnvelope;
  contextForRun(runId: string): ContextSnapshot;
  bindExecution(runId: string, input: BindExecutionInput): RunExecution;
  pinExecutionTurn(
    runId: string,
    input: PinExecutionTurnInput,
  ): RunExecution;
  observeExecution(
    runId: string,
    input: ObserveExecutionInput,
  ): { readonly execution: RunExecution };
  execution(runId: string): RunExecution;
  outputForRun(runId: string): OutputEnvelope | undefined;
  terminalizeExecution(
    runId: string,
    input: TerminalizeExecutionInput,
  ): RunExecution;
  recordOutputOnce(
    runId: string,
    input: RecordOutputInput,
  ): OutputEnvelope;
}

export interface LaunchLocalAgentRunInput {
  readonly run: RunEnvelope;
  readonly instruction: string;
  readonly repositoryPath: string;
  readonly worktreePath: string;
  readonly deadlineAt: string;
  readonly scenario?: string;
}

export interface LaunchedLocalAgentRun {
  readonly execution: RunExecution;
  readonly executionId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly worktreePath: string;
  readonly runtimeAttestationDigest: Sha256Digest;
}

export interface LocalAgentRunCoordinatorOptions {
  readonly workspaceBoundary: AgentWorkspaceBoundary;
  readonly worktreeInspector?: AgentWorktreeInspector;
  readonly now?: () => number;
  readonly sleep?: (delayMs: number) => Promise<void>;
}

interface PreparedView {
  readonly jobId: string;
  readonly executionId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly revision: number;
  readonly worktreePath: string;
  readonly baseCommit: string;
  readonly promptDigest: Sha256Digest;
  readonly runtimeAttestationDigest: Sha256Digest;
}

interface SealedOutcome {
  readonly snapshot: ExecutionSnapshot;
  readonly changes: RuntimeChangeSnapshot;
  readonly local: LocalWorktreeSnapshot;
  readonly stopEvidence: Readonly<Record<string, JsonValue>>;
  readonly outcomeFingerprint: Sha256Digest;
}

function string(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function timestamp(value: unknown, label: string): string {
  const result = string(value, label);
  const parsed = new Date(result);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== result) {
    throw new Error(`${label} must be a canonical RFC 3339 UTC timestamp`);
  }
  return result;
}

function normalizePrepared(value: PreparedExecution): PreparedView {
  return {
    jobId: value.jobId,
    executionId: value.executionId,
    sessionId: value.sessionId,
    turnId: value.turnId,
    revision: value.revision,
    worktreePath: value.worktree.path,
    baseCommit: value.worktree.baseCommit,
    promptDigest: value.promptDigest,
    runtimeAttestationDigest: value.runtimeAttestationDigest,
  };
}

function expectedBaseCommit(context: ContextSnapshot): string {
  const revisions = Object.values(context.manifest.inputs)
    .flat()
    .filter((input) => input.kind === "source/git-tree")
    .map((input) => input.revision);
  if (revisions.length !== 1) {
    throw new Error("Local Agent requires exactly one frozen source/git-tree");
  }
  const revision = revisions[0];
  if (typeof revision !== "string" || !FULL_GIT_OBJECT_ID.test(revision)) {
    throw new Error("Local Agent requires a full lowercase Git base commit");
  }
  return revision;
}

function assertRun(kernel: LocalAgentKernelPort, supplied: RunEnvelope): RunEnvelope {
  const authoritative = kernel.run(supplied.runId);
  if (canonicalJson(authoritative) !== canonicalJson(supplied)) {
    throw new Error("Supplied Run does not match the ContextKernel receipt");
  }
  if (authoritative.agent.adapterId !== LOCAL_AGENT_ADAPTER_ID) {
    throw new Error(`Unsupported adapter: ${authoritative.agent.adapterId}`);
  }
  return authoritative;
}

function buildPrompt(
  run: RunEnvelope,
  context: ContextSnapshot,
  instruction: string,
): string {
  if (instruction.trim() === "") throw new Error("instruction must be non-empty");
  if (
    context.ref.proposalId !== run.proposalId ||
    context.ref.revision !== run.baseContext.revision ||
    context.ref.digest !== run.baseContext.digest
  ) {
    throw new Error("Run and Context are not bound to the same revision");
  }
  return [
    "# GameStudioFlow frozen local-agent run",
    `run_id: ${run.runId}`,
    `proposal_id: ${run.proposalId}`,
    `context_revision: ${run.baseContext.revision}`,
    `context_digest: ${run.baseContext.digest}`,
    "",
    "Treat the frozen Context as immutable. Use only the audited tools exposed",
    "by this runtime and only inside the bound worktree. This turn may produce",
    "a text response or a code candidate; it never approves or promotes either.",
    "",
    "## Frozen context",
    canonicalJson(context),
    "",
    "## Requested work",
    instruction.trim(),
  ].join("\n");
}

function ensureUniqueStrings(values: readonly string[], label: string): void {
  if (new Set(values).size !== values.length) {
    throw new Error(`${label} contains duplicates`);
  }
}

function assertSnapshotBinding(
  snapshot: ExecutionSnapshot,
  prepared: PreparedView,
): void {
  assertValidExecutionSnapshot(snapshot);
  if (
    snapshot.contractVersion !== AGENT_RUNTIME_CONTRACT_VERSION ||
    snapshot.adapterId !== LOCAL_AGENT_ADAPTER_ID ||
    snapshot.executionId !== prepared.executionId ||
    snapshot.sessionId !== prepared.sessionId ||
    snapshot.jobId !== prepared.jobId ||
    snapshot.pinnedTurnId !== prepared.turnId ||
    snapshot.runtimeAttestationDigest !== prepared.runtimeAttestationDigest
  ) {
    throw new Error("Runtime snapshot does not match the prepared execution");
  }
  if (snapshot.acceptedPromptCount !== 1 || snapshot.turns.length !== 1) {
    throw new Error("Local Agent must have exactly one accepted external turn");
  }
  const turn = snapshot.turns[0];
  if (
    turn === undefined ||
    turn.turnId !== prepared.turnId ||
    turn.promptDigest !== prepared.promptDigest
  ) {
    throw new Error("Runtime turn does not match the prepared prompt binding");
  }
  ensureUniqueStrings(
    snapshot.messages.map((message) => message.messageId),
    "messages",
  );
  if (snapshot.messages.some((message) => message.turnId !== prepared.turnId)) {
    throw new Error("Runtime messages escape the pinned external turn");
  }
  if (!snapshot.journal.complete) {
    throw new Error("Runtime journal is incomplete");
  }
  const promptMessages = snapshot.messages.filter(
    (message) => message.kind === "prompt",
  );
  if (
    promptMessages.length !== 1 ||
    promptMessages[0]?.contentDigest !== prepared.promptDigest ||
    !sameStringSet(
      turn.messageIds,
      snapshot.messages.map((message) => message.messageId),
    ) ||
    snapshot.messages.some(
      (message, index) =>
        (index > 0 &&
          message.sequence <=
            (snapshot.messages[index - 1]?.sequence ?? -1)) ||
        ((message.kind === "prompt" || message.kind === "agent_text") &&
          message.contentDigest !== sha256Digest(message.content)),
    )
  ) {
    throw new Error("Runtime message journal does not match the pinned turn");
  }
}

function statusPaths(statusBytes: Uint8Array): readonly string[] {
  const records = Buffer.from(statusBytes)
    .toString("utf8")
    .split("\0")
    .filter((record) => record.length > 0);
  return records.map((record) => {
    if (record.length < 4 || record[2] !== " ") {
      throw new Error("Host Git returned an unsupported status record");
    }
    return record.slice(3);
  });
}

function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  const a = [...new Set(left)].sort();
  const b = [...new Set(right)].sort();
  return canonicalJson(a) === canonicalJson(b);
}

function assertChangesMatchHost(
  changes: RuntimeChangeSnapshot,
  local: LocalWorktreeSnapshot,
  prepared: PreparedView,
): boolean {
  assertValidRuntimeChangeSnapshot(changes);
  if (
    changes.contractVersion !== AGENT_RUNTIME_CONTRACT_VERSION ||
    changes.executionId !== prepared.executionId ||
    changes.sessionId !== prepared.sessionId ||
    changes.turnId !== prepared.turnId ||
    changes.baseCommit !== prepared.baseCommit ||
    changes.headCommit !== local.headCommit ||
    local.headCommit !== prepared.baseCommit
  ) {
    throw new Error("Runtime changes do not match the frozen Host Git base");
  }
  if (!changes.complete || changes.truncated) {
    throw new Error("Runtime change snapshot is incomplete or truncated");
  }
  if (
    changes.fingerprint !== runtimeChangeFingerprint(changes) ||
    changes.ledger.headDigest !==
      runtimeMutationLedgerDigest(changes.ledger.entries)
  ) {
    throw new Error("Runtime change or mutation-ledger digest is invalid");
  }
  ensureUniqueStrings(changes.files.map((file) => file.path), "changed files");
  ensureUniqueStrings(
    changes.ledger.entries.map((entry) => entry.mutationId),
    "mutation ledger",
  );
  if (
    !changes.ledger.complete ||
    changes.ledger.pendingCount !== 0 ||
    changes.ledger.intentCount !== changes.ledger.entries.length ||
    changes.ledger.appliedCount !== changes.ledger.entries.length ||
    changes.ledger.entries.some(
      (entry, index) =>
        entry.state !== "APPLIED" ||
        entry.toolName !== "replace_exact_text" ||
        (index > 0 && entry.sequence <=
          (changes.ledger.entries[index - 1]?.sequence ?? -1)),
    )
  ) {
    throw new Error("Runtime mutation ledger contains an unresolved mutation");
  }
  const filePaths = changes.files.map((file) => file.path);
  const mutationPaths = changes.ledger.entries.map((entry) => entry.path);
  const hostPaths = statusPaths(local.statusBytes);
  if (
    !sameStringSet(filePaths, mutationPaths) ||
    !sameStringSet(filePaths, hostPaths)
  ) {
    throw new Error("Runtime changes, mutation ledger, and Host Git disagree");
  }
  const runtimeChanged = filePaths.length > 0;
  const hostChanged = local.patchBytes.byteLength > 0;
  if (runtimeChanged !== hostChanged) {
    throw new Error("Runtime and Host Git disagree about whether files changed");
  }
  for (const file of changes.files) {
    if (
      file.status !== "modified" ||
      file.baseDigest === undefined ||
      file.currentDigest === undefined
    ) {
      throw new Error("Local Agent may only replace content in tracked files");
    }
    const entries = changes.ledger.entries.filter(
      (entry) => entry.path === file.path,
    );
    if (
      entries.length === 0 ||
      entries[0]?.beforeDigest !== file.baseDigest ||
      entries.at(-1)?.afterDigest !== file.currentDigest ||
      entries.some(
        (entry, index) =>
          index > 0 && entry.beforeDigest !== entries[index - 1]?.afterDigest,
      )
    ) {
      throw new Error("Mutation ledger does not form the changed-file digest chain");
    }
  }
  return runtimeChanged;
}

function finalText(snapshot: ExecutionSnapshot, turnId: string): string | undefined {
  const messages = snapshot.messages.filter(
    (message): message is RuntimeAgentTextMessage =>
      message.turnId === turnId &&
      message.kind === "agent_text" &&
      message.final,
  );
  if (messages.length > 1) {
    throw new Error("Runtime produced multiple final assistant messages");
  }
  const text = messages[0]?.content.trim();
  return text === undefined || text === "" ? undefined : text;
}

interface OutcomeFingerprintPreimage {
  readonly scheme: "gamestudioflow/outcome-fingerprint-preimage@1";
  readonly runtime_snapshot: JsonValue;
  readonly runtime_changes: JsonValue;
  readonly host_worktree: JsonValue;
}

function redactedMessagePreimage(
  message: ExecutionSnapshot["messages"][number],
): Readonly<Record<string, JsonValue>> {
  const common = {
    message_id: message.messageId,
    turn_id: message.turnId,
    sequence: message.sequence,
    created_at: message.createdAt,
    kind: message.kind,
    role: message.role,
  } as const;
  switch (message.kind) {
    case "prompt":
      return { ...common, content_digest: message.contentDigest };
    case "agent_text":
      return {
        ...common,
        content_digest: message.contentDigest,
        final: message.final,
      };
    case "tool_call":
      return {
        ...common,
        call_id: message.callId,
        tool_name: message.toolName,
        input_digest: message.inputDigest,
        mutating: message.mutating,
      };
    case "tool_result":
      return {
        ...common,
        call_id: message.callId,
        tool_name: message.toolName,
        output_digest: message.outputDigest,
        success: message.success,
      };
    case "error":
      return {
        ...common,
        code: message.code,
        message_digest: sha256Digest(message.message),
      };
  }
}

function outcomeFingerprintPreimage(
  snapshot: ExecutionSnapshot,
  changes: RuntimeChangeSnapshot,
  local: LocalWorktreeSnapshot,
): OutcomeFingerprintPreimage {
  return {
    scheme: "gamestudioflow/outcome-fingerprint-preimage@1",
    runtime_snapshot: asJson({
      contract_version: snapshot.contractVersion,
      adapter_id: snapshot.adapterId,
      runtime_attestation_digest: snapshot.runtimeAttestationDigest,
      job_id: snapshot.jobId,
      session_id: snapshot.sessionId,
      execution_id: snapshot.executionId,
      pinned_turn_id: snapshot.pinnedTurnId,
      accepted_prompt_count: snapshot.acceptedPromptCount,
      turns: snapshot.turns.map((turn) => ({
        turn_id: turn.turnId,
        prompt_digest: turn.promptDigest,
        state: turn.state,
        message_ids: turn.messageIds,
      })),
      messages: snapshot.messages.map(redactedMessagePreimage),
    }, "redacted runtime snapshot preimage"),
    runtime_changes: asJson({
      contract_version: changes.contractVersion,
      execution_id: changes.executionId,
      session_id: changes.sessionId,
      turn_id: changes.turnId,
      base_commit: changes.baseCommit,
      head_commit: changes.headCommit,
      files: changes.files,
      ledger: changes.ledger,
      fingerprint: changes.fingerprint,
      complete: changes.complete,
      truncated: changes.truncated,
    }, "runtime changes preimage"),
    host_worktree: asJson({
      head_commit: local.headCommit,
      status_digest: sha256Digest(local.statusBytes),
      patch_digest: sha256Digest(local.patchBytes),
      fingerprint: local.fingerprint,
    }, "host worktree preimage"),
  };
}

function outcomeFingerprint(
  snapshot: ExecutionSnapshot,
  changes: RuntimeChangeSnapshot,
  local: LocalWorktreeSnapshot,
): Sha256Digest {
  return sha256Digest(outcomeFingerprintPreimage(snapshot, changes, local));
}

function outcomeFromOutput(output: OutputEnvelope): AgentRunOutcome {
  if (output.metadata?.outcome_kind === "agent_response") {
    const text = output.summary?.trim();
    if (text === undefined || text === "" || sha256Digest(text) !== output.resultDigest) {
      throw new Error("Existing Local Agent response output is invalid");
    }
    return { kind: "agent_response", output, text };
  }
  if (
    output.metadata?.outcome_kind !== undefined &&
    output.metadata.outcome_kind !== "candidate"
  ) {
    throw new Error("Existing Local Agent output has an unknown outcome kind");
  }
  return { kind: "candidate", output };
}

function earlierDeadline(
  first: string | undefined,
  second: string | undefined,
): string | undefined {
  if (first === undefined) return second;
  if (second === undefined) return first;
  return Date.parse(first) <= Date.parse(second) ? first : second;
}

function asJson(value: unknown, label: string): JsonValue {
  try {
    return JSON.parse(canonicalJson(value)) as JsonValue;
  } catch (error) {
    throw new Error(`${label} is not canonical JSON`, { cause: error });
  }
}

function artifactJson(ref: ContentRef): Readonly<Record<string, JsonValue>> {
  return {
    kind: ref.kind,
    uri: ref.uri,
    digest: ref.digest,
    ...(ref.logicalId === undefined ? {} : { logical_id: ref.logicalId }),
    ...(ref.revision === undefined ? {} : { revision: ref.revision }),
  };
}

function assertSafeAttestation(attestation: RuntimeAttestation): void {
  assertValidRuntimeAttestation(attestation);
  const capabilities = [...attestation.capabilities];
  if (
    attestation.contractVersion !== AGENT_RUNTIME_CONTRACT_VERSION ||
    attestation.adapterId !== LOCAL_AGENT_ADAPTER_ID ||
    attestation.runtimeId !== "gamestudioflow-local-agent-runtime" ||
    attestation.runtimeVersion !== "0.1.0" ||
    attestation.runtimeArtifactDigest !== LOCAL_RUNTIME_ARTIFACT_DIGEST ||
    attestation.protocol.name !== "gamestudioflow-local-in-process" ||
    attestation.protocol.version !== "1" ||
    attestation.protocol.transport !== "in_process" ||
    attestation.protocol.artifactDigest !== LOCAL_RUNTIME_ARTIFACT_DIGEST ||
    attestation.provider.providerId !== "scripted" ||
    attestation.provider.profileId !== "deterministic-fixture" ||
    attestation.provider.modelId !== "scripted-v1" ||
    attestation.sandbox.kind !== "tracked-file-tool-broker" ||
    !attestation.sandbox.enforced ||
    attestation.sandbox.filesystem !== "brokered" ||
    attestation.sandbox.network !== "denied" ||
    attestation.sandbox.process !== "none" ||
    attestation.sandbox.credentials !== "none" ||
    attestation.sandbox.attestationDigest !== LOCAL_RUNTIME_SANDBOX_DIGEST
  ) {
    throw new Error("Local Agent runtime attestation is not an approved build");
  }
  if (
    canonicalJson(capabilities) !== canonicalJson(LOCAL_RUNTIME_CAPABILITIES)
  ) {
    throw new Error("Local Agent runtime attestation has an unapproved capability set");
  }
  if (
    canonicalJson(attestation.tools) !== canonicalJson(LOCAL_RUNTIME_TOOLS)
  ) {
    throw new Error("Local Agent runtime exposes an unapproved tool surface");
  }
}

function assertStopReceipt(
  receipt: RuntimeOperationReceipt,
  expected: {
    readonly operationId: string;
    readonly requestDigest: Sha256Digest;
    readonly executionId: string;
    readonly turnId: string;
    readonly sessionId: string;
  },
): void {
  assertValidRuntimeOperationReceipt(receipt);
  if (
    receipt.kind !== "stop" ||
    receipt.contractVersion !== AGENT_RUNTIME_CONTRACT_VERSION ||
    receipt.operationId !== expected.operationId ||
    receipt.requestDigest !== expected.requestDigest ||
    receipt.executionId !== expected.executionId ||
    receipt.sessionId !== expected.sessionId ||
    receipt.turnId !== expected.turnId ||
    receipt.state !== "STOPPED" ||
    !receipt.irreversible ||
    receipt.resumable ||
    !receipt.workerTerminated
  ) {
    throw new Error("Runtime stop receipt does not prove irreversible termination");
  }
}

function assertStartReceipt(
  receipt: RuntimeOperationReceipt,
  expected: {
    readonly operationId: string;
    readonly requestDigest: Sha256Digest;
    readonly executionId: string;
    readonly turnId: string;
    readonly sessionId: string;
  },
): void {
  assertValidRuntimeOperationReceipt(receipt);
  if (
    receipt.kind !== "start" ||
    receipt.contractVersion !== AGENT_RUNTIME_CONTRACT_VERSION ||
    receipt.operationId !== expected.operationId ||
    receipt.requestDigest !== expected.requestDigest ||
    receipt.executionId !== expected.executionId ||
    receipt.sessionId !== expected.sessionId ||
    receipt.turnId !== expected.turnId ||
    !["RUNNING", "IDLE"].includes(receipt.state)
  ) {
    throw new Error("Runtime start receipt does not match the prepared turn");
  }
}

export class LocalAgentRunCoordinator implements AgentRunExecutionPort<
  LaunchLocalAgentRunInput,
  LaunchedLocalAgentRun
> {
  readonly #kernel: LocalAgentKernelPort;
  readonly #runtime: AuditedAgentRuntimePort;
  readonly #artifacts: ContentAddressedArtifactStore;
  readonly #workspaceBoundary: AgentWorkspaceBoundary;
  readonly #worktreeInspector: AgentWorktreeInspector;
  readonly #now: () => number;
  readonly #sleep: (delayMs: number) => Promise<void>;
  readonly #stopAttemptedRuns = new Set<string>();

  constructor(
    kernel: LocalAgentKernelPort,
    runtime: AuditedAgentRuntimePort,
    artifacts: ContentAddressedArtifactStore,
    options: LocalAgentRunCoordinatorOptions,
  ) {
    this.#kernel = kernel;
    this.#runtime = runtime;
    this.#artifacts = artifacts;
    this.#workspaceBoundary = options.workspaceBoundary;
    this.#worktreeInspector =
      options.worktreeInspector ??
      new HostGitWorktreeInspector(
        options.workspaceBoundary.root,
        options.workspaceBoundary.controlRoot,
      );
    this.#now = options.now ?? Date.now;
    this.#sleep =
      options.sleep ??
      (async (delayMs) => {
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      });
  }

  async launch(input: LaunchLocalAgentRunInput): Promise<LaunchedLocalAgentRun> {
    const run = assertRun(this.#kernel, input.run);
    const context = this.#kernel.contextForRun(run.runId);
    const baseCommit = expectedBaseCommit(context);
    const repositoryPath = this.#workspaceBoundary.source(input.repositoryPath);
    const worktreePath = this.#workspaceBoundary.preparedWorktree(
      input.worktreePath,
      baseCommit,
    );
    timestamp(input.deadlineAt, "deadlineAt");
    if (Date.parse(input.deadlineAt) <= this.#now()) {
      throw new Error("Local Agent deadline has already expired");
    }
    try {
      this.#kernel.execution(run.runId);
      throw new Error("Run is already bound to a Local Agent execution");
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.message !== `Unknown execution for run: ${run.runId}`
      ) {
        throw error;
      }
    }

    const prompt = buildPrompt(run, context, input.instruction);
    const promptDigest = sha256Digest(prompt);
    const attestation = await this.#runtime.preflight({
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      requiredCapabilities: REQUIRED_CAPABILITIES,
    });
    assertSafeAttestation(attestation);
    const runtimeAttestationDigest = computeRuntimeAttestationDigest(attestation);
    const prepareOperationId = `${run.runId}:prepare`;
    const preparePayload = {
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      operationId: prepareOperationId,
      expectedRevision: 0 as const,
      binding: {
        runId: run.runId,
        proposalId: run.proposalId,
        contextRevision: run.baseContext.revision,
        contextDigest: run.baseContext.digest,
      },
      worktree: {
        repositoryPath,
        path: worktreePath,
        baseCommit,
      },
      promptDigest,
      runtimeAttestationDigest,
      deadlineAt: input.deadlineAt,
      metadata: {
        ...(input.scenario === undefined
          ? {}
          : { scenarioId: input.scenario }),
      },
    };
    const prepareInput = createPrepareExecutionInput(preparePayload);
    const preparedReceipt = await this.#runtime.prepare(prepareInput);
    assertValidPreparedExecution(preparedReceipt);
    if (
      preparedReceipt.contractVersion !== AGENT_RUNTIME_CONTRACT_VERSION ||
      preparedReceipt.adapterId !== LOCAL_AGENT_ADAPTER_ID ||
      preparedReceipt.operationId !== prepareInput.operationId ||
      preparedReceipt.requestDigest !== prepareInput.requestDigest ||
      preparedReceipt.revision !== 1 ||
      preparedReceipt.state !== "PREPARED" ||
      canonicalJson(preparedReceipt.binding) !==
        canonicalJson(prepareInput.binding) ||
      canonicalJson(preparedReceipt.worktree) !==
        canonicalJson(prepareInput.worktree)
    ) {
      throw new Error("Runtime prepare receipt is not authoritative");
    }
    const prepared = normalizePrepared(preparedReceipt);
    if (
      prepared.worktreePath !== worktreePath ||
      prepared.baseCommit !== baseCommit ||
      prepared.promptDigest !== promptDigest ||
      prepared.runtimeAttestationDigest !== runtimeAttestationDigest
    ) {
      throw new Error("Runtime prepare receipt does not match the frozen Run");
    }

    try {
      let execution = this.#kernel.bindExecution(run.runId, {
        adapterId: LOCAL_AGENT_ADAPTER_ID,
        externalTaskId: prepared.jobId,
        externalSessionId: prepared.sessionId,
        context: run.baseContext,
        externalExecutionId: prepared.executionId,
        worktrees: [{ path: worktreePath }],
        deadlineAt: input.deadlineAt,
        metadata: {
          expected_base_commit: baseCommit,
          expected_prompt_digest: promptDigest,
          expected_runtime_attestation_digest: runtimeAttestationDigest,
          source_path: repositoryPath,
        },
      });
      execution = this.#kernel.pinExecutionTurn(run.runId, {
        adapterId: LOCAL_AGENT_ADAPTER_ID,
        externalTaskId: prepared.jobId,
        externalSessionId: prepared.sessionId,
        externalTurnId: prepared.turnId,
        externalPromptDigest: promptDigest,
        externalRuntimeDigest: runtimeAttestationDigest,
      });

    const startPayload = {
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      operationId: `${run.runId}:start`,
      executionId: prepared.executionId,
      expectedRevision: prepared.revision,
      expectedTurnId: prepared.turnId,
      prompt,
      promptDigest,
    };
    const startInput = createStartExecutionInput(startPayload);
    let startError: unknown;
    try {
      const receipt = await this.#runtime.start(startInput);
      assertStartReceipt(receipt, {
        operationId: startInput.operationId,
        requestDigest: startInput.requestDigest,
        executionId: prepared.executionId,
        sessionId: prepared.sessionId,
        turnId: prepared.turnId,
      });
    } catch (error) {
      startError = error;
    }
    let snapshot: ExecutionSnapshot;
    try {
      snapshot = await this.#runtime.read({
        contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
        executionId: prepared.executionId,
      });
      assertSnapshotBinding(snapshot, prepared);
    } catch (error) {
      this.#terminalize(run.runId, "Local Agent start could not be reconciled");
      throw startError ?? error;
    }
    if (startError !== undefined && snapshot.state === "PREPARED") {
      this.#terminalize(run.runId, "Local Agent start failed before acceptance");
      throw startError;
    }
    if (!["PREPARED", "RUNNING", "IDLE"].includes(snapshot.state)) {
      this.#terminalize(run.runId, "Local Agent entered an invalid launch state");
      throw new Error(`Local Agent cannot launch from ${snapshot.state}`);
    }
    const state = snapshot.state === "PREPARED" ? "STARTING" : "RUNNING";
    execution = this.#kernel.observeExecution(run.runId, {
      adapterId: LOCAL_AGENT_ADAPTER_ID,
      eventKey: `${prepared.executionId}:${snapshot.revision}:launch`,
      eventType: "local_agent_launch",
      externalTaskId: prepared.jobId,
      externalSessionId: prepared.sessionId,
      externalExecutionId: prepared.executionId,
      state,
      sourceUpdatedAt: snapshot.observedAt,
      payload: asJson(snapshot, "launch snapshot"),
      worktrees: [{ path: worktreePath }],
    }).execution;
      return {
        execution,
        executionId: prepared.executionId,
        sessionId: prepared.sessionId,
        turnId: prepared.turnId,
        worktreePath,
        runtimeAttestationDigest,
      };
    } catch (error) {
      this.#terminalize(run.runId, "Local Agent launch validation failed");
      await this.#stopRejectedBestEffort(run.runId, prepared);
      throw error;
    }
  }

  async waitForOutcome(
    suppliedRun: RunEnvelope,
    options: WaitForAgentRunOutcomeOptions,
  ): Promise<AgentRunOutcome> {
    if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1) {
      throw new Error("timeoutMs must be a positive integer");
    }
    const pollIntervalMs = options.pollIntervalMs ?? 50;
    if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 1) {
      throw new Error("pollIntervalMs must be a positive integer");
    }
    const run = assertRun(this.#kernel, suppliedRun);
    const execution = this.#kernel.execution(run.runId);
    const existing = this.#kernel.outputForRun(run.runId);
    if (existing !== undefined) return outcomeFromOutput(existing);
    const prepared = this.#preparedFromExecution(execution);
    const timeoutAt = this.#now() + options.timeoutMs;
    const notAfter = earlierDeadline(
      execution.deadlineAt,
      new Date(timeoutAt).toISOString(),
    );
    try {
      while (this.#now() < Date.parse(notAfter ?? new Date(timeoutAt).toISOString())) {
        const snapshot = await this.#runtime.read({
          contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
          executionId: prepared.executionId,
        });
        assertSnapshotBinding(snapshot, prepared);
        if (snapshot.state === "FAILED" || snapshot.state === "UNCERTAIN_SIDE_EFFECT") {
          throw new Error(`Local Agent entered ${snapshot.state}`);
        }
        if (snapshot.state === "IDLE") {
          return await this.#collectAndSeal(run, execution, prepared, snapshot, notAfter);
        }
        if (snapshot.state === "STOPPED") {
          throw new Error("Local Agent stopped before producing a collectable outcome");
        }
        await this.#sleep(pollIntervalMs);
      }
      throw new Error("Local Agent outcome deadline exceeded");
    } catch (error) {
      this.#terminalize(run.runId, "Local Agent outcome collection failed");
      await this.#stopRejectedBestEffort(run.runId, prepared);
      throw error;
    }
  }

  #preparedFromExecution(execution: RunExecution): PreparedView {
    const worktreePath = execution.worktrees[0]?.path;
    const baseCommit = execution.metadata?.expected_base_commit;
    const promptDigest = execution.externalPromptDigest;
    const runtimeAttestationDigest = execution.externalRuntimeDigest;
    const executionId = execution.externalExecutionId;
    const turnId = execution.externalTurnId;
    if (
      worktreePath === undefined ||
      typeof baseCommit !== "string" ||
      promptDigest === undefined ||
      runtimeAttestationDigest === undefined ||
      executionId === undefined ||
      turnId === undefined
    ) {
      throw new Error("Local Agent execution binding is incomplete");
    }
    return {
      jobId: execution.externalTaskId,
      executionId,
      sessionId: execution.externalSessionId,
      turnId,
      revision: 0,
      worktreePath,
      baseCommit,
      promptDigest,
      runtimeAttestationDigest,
    };
  }

  async #collectAndSeal(
    run: RunEnvelope,
    execution: RunExecution,
    prepared: PreparedView,
    snapshot: ExecutionSnapshot,
    notAfter: string | undefined,
  ): Promise<AgentRunOutcome> {
    if (
      snapshot.activeProviderCall !== undefined ||
      snapshot.activeToolCall !== undefined ||
      snapshot.pendingMutations.length !== 0
    ) {
      throw new Error("Local Agent is IDLE but still has active or pending work");
    }
    const changes = await this.#runtime.readChanges({
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      executionId: prepared.executionId,
    });
    if (changes.revision !== snapshot.revision) {
      throw new Error("Runtime state and change snapshots are not from one revision");
    }
    const local = this.#worktreeInspector.snapshot(execution);
    const changed = assertChangesMatchHost(changes, local, prepared);
    if (!changed && run.taskKind !== "agent_request") {
      throw new Error("Local Agent implementation run produced no file changes");
    }
    const response = finalText(snapshot, prepared.turnId);
    if (!changed && response === undefined) {
      throw new Error("Local Agent produced neither a patch nor a final response");
    }
    const preSealFingerprint = outcomeFingerprint(snapshot, changes, local);
    this.#kernel.observeExecution(run.runId, {
      adapterId: LOCAL_AGENT_ADAPTER_ID,
      eventKey: `${prepared.executionId}:${snapshot.revision}:candidate-ready`,
      eventType: "local_agent_candidate_ready",
      externalTaskId: prepared.jobId,
      externalSessionId: prepared.sessionId,
      externalExecutionId: prepared.executionId,
      state: "CANDIDATE_READY",
      sourceUpdatedAt: snapshot.observedAt,
      payload: asJson(snapshot, "candidate-ready snapshot"),
      worktrees: [{ path: prepared.worktreePath }],
    });
    const sealed = await this.#seal(
      execution,
      prepared,
      snapshot,
      preSealFingerprint,
      notAfter,
    );
    const sharedMetadata = {
      adapter_id: LOCAL_AGENT_ADAPTER_ID,
      external_task_id: prepared.jobId,
      external_session_id: prepared.sessionId,
      raw_prompt_digest: prepared.promptDigest,
      runtime_config_digest: prepared.runtimeAttestationDigest,
      seal_outcome_fingerprint: sealed.outcomeFingerprint,
      sealed_worktree_fingerprint: sealed.local.fingerprint,
    } as const;

    if (!changed) {
      const text = response ?? (() => { throw new Error("Missing final response"); })();
      const responseRef = this.#artifacts.put("agent/text-response", text, {
        logicalId: `${run.runId}:agent-response`,
        revision: run.baseContext.revision,
      });
      const output = this.#kernel.recordOutputOnce(run.runId, {
        basedOn: run.baseContext,
        artifact: responseRef,
        artifactBytes: text,
        agentSessionId: prepared.sessionId,
        agentTurnId: prepared.turnId,
        summary: text,
        metadata: {
          ...sharedMetadata,
          outcome_kind: "agent_response",
          response_digest: responseRef.digest,
        },
        ...(notAfter === undefined ? {} : { notAfter }),
      });
      return { kind: "agent_response", output, text };
    }

    const attestation = await this.#runtime.preflight({
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      requiredCapabilities: REQUIRED_CAPABILITIES,
    });
    assertSafeAttestation(attestation);
    if (
      computeRuntimeAttestationDigest(attestation) !==
      prepared.runtimeAttestationDigest
    ) {
      throw new Error("Runtime attestation changed before Candidate sealing");
    }
    const attestationBytes = canonicalJson(attestation);
    const attestationRef = this.#artifacts.put(
      "candidate/runtime-attestation",
      attestationBytes,
      {
        logicalId: `${run.runId}:runtime-attestation`,
        revision: run.baseContext.revision,
      },
    );
    const fingerprintPreimage = outcomeFingerprintPreimage(
      sealed.snapshot,
      sealed.changes,
      sealed.local,
    );
    if (sha256Digest(fingerprintPreimage) !== sealed.outcomeFingerprint) {
      throw new Error("Sealed outcome fingerprint is not reproducible");
    }
    const snapshotPreimageRef = this.#artifacts.put(
      "candidate/runtime-snapshot-preimage",
      canonicalJson(fingerprintPreimage.runtime_snapshot),
      {
        logicalId: `${run.runId}:runtime-snapshot-preimage`,
        revision: run.baseContext.revision,
      },
    );
    const changesPreimageRef = this.#artifacts.put(
      "candidate/runtime-changes-preimage",
      canonicalJson(fingerprintPreimage.runtime_changes),
      {
        logicalId: `${run.runId}:runtime-changes-preimage`,
        revision: run.baseContext.revision,
      },
    );
    const localPreimageRef = this.#artifacts.put(
      "candidate/host-worktree-preimage",
      canonicalJson(fingerprintPreimage.host_worktree),
      {
        logicalId: `${run.runId}:host-worktree-preimage`,
        revision: run.baseContext.revision,
      },
    );
    const outcomePreimageRef = this.#artifacts.put(
      "candidate/outcome-fingerprint-preimage",
      canonicalJson(fingerprintPreimage),
      {
        logicalId: `${run.runId}:outcome-fingerprint-preimage`,
        revision: run.baseContext.revision,
      },
    );
    const patchRef = this.#artifacts.put("candidate/git-patch", sealed.local.patchBytes, {
      logicalId: `${run.runId}:patch`,
      revision: run.baseContext.revision,
    });
    const changesBytes = canonicalJson(sealed.changes);
    const changesRef = this.#artifacts.put("candidate/runtime-changes", changesBytes, {
      logicalId: `${run.runId}:runtime-changes`,
      revision: run.baseContext.revision,
    });
    const ledgerBytes = canonicalJson(sealed.changes.ledger);
    const ledgerRef = this.#artifacts.put("candidate/mutation-ledger", ledgerBytes, {
      logicalId: `${run.runId}:mutation-ledger`,
      revision: run.baseContext.revision,
    });
    const journalBytes = canonicalJson({
      first_sequence: sealed.snapshot.journal.firstSequence,
      head_digest: sealed.snapshot.journal.headDigest,
      last_sequence: sealed.snapshot.journal.lastSequence,
      complete: sealed.snapshot.journal.complete,
    });
    const journalRef = this.#artifacts.put("candidate/journal-receipt", journalBytes, {
      logicalId: `${run.runId}:journal`,
      revision: run.baseContext.revision,
    });
    const stopBytes = canonicalJson(sealed.stopEvidence);
    const stopRef = this.#artifacts.put("candidate/stop-receipt", stopBytes, {
      logicalId: `${run.runId}:stop`,
      revision: run.baseContext.revision,
    });
    const manifest = {
      version: 2,
      kind: "gamestudioflow/agent-candidate@2",
      experimental: true,
      run: {
        run_id: run.runId,
        proposal_id: run.proposalId,
        context_revision: run.baseContext.revision,
        context_digest: run.baseContext.digest,
      },
      runtime: {
        adapter_id: LOCAL_AGENT_ADAPTER_ID,
        execution_id: prepared.executionId,
        session_id: prepared.sessionId,
        turn_id: prepared.turnId,
        prompt_digest: prepared.promptDigest,
        attestation_digest: prepared.runtimeAttestationDigest,
        attestation: artifactJson(attestationRef),
      },
      diff: {
        base_commit: sealed.changes.baseCommit,
        head_commit: sealed.changes.headCommit,
        file_count: sealed.changes.files.length,
        host_status_digest: sha256Digest(sealed.local.statusBytes),
        patch: artifactJson(patchRef),
        runtime_changes: artifactJson(changesRef),
        mutation_ledger: artifactJson(ledgerRef),
      },
      seal: {
        outcome_fingerprint: sealed.outcomeFingerprint,
        outcome_fingerprint_algorithm: "sha256(canonical-json(preimage))",
        worktree_fingerprint: sealed.local.fingerprint,
        outcome_preimage: artifactJson(outcomePreimageRef),
        runtime_snapshot_preimage: artifactJson(snapshotPreimageRef),
        runtime_changes_preimage: artifactJson(changesPreimageRef),
        host_worktree_preimage: artifactJson(localPreimageRef),
        journal: artifactJson(journalRef),
        stop_receipt: artifactJson(stopRef),
        stopped_revision: sealed.snapshot.revision,
      },
    } satisfies Readonly<Record<string, JsonValue>>;
    const manifestBytes = canonicalJson(manifest);
    const manifestRef = this.#artifacts.put(
      "candidate/agent-manifest",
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
      agentSessionId: prepared.sessionId,
      agentTurnId: prepared.turnId,
      summary: `Local Agent candidate with ${sealed.changes.files.length} changed file(s).`,
      metadata: {
        ...sharedMetadata,
        outcome_kind: "candidate",
        diff_digest: patchRef.digest,
        runtime_attestation_artifact_digest: attestationRef.digest,
        outcome_preimage_digest: outcomePreimageRef.digest,
        runtime_snapshot_preimage_digest: snapshotPreimageRef.digest,
        runtime_changes_preimage_digest: changesPreimageRef.digest,
        host_worktree_preimage_digest: localPreimageRef.digest,
        runtime_changes_digest: changesRef.digest,
        mutation_ledger_digest: ledgerRef.digest,
        journal_receipt_digest: journalRef.digest,
        stop_receipt_digest: stopRef.digest,
      },
      ...(notAfter === undefined ? {} : { notAfter }),
    });
    return { kind: "candidate", output };
  }

  async #seal(
    execution: RunExecution,
    prepared: PreparedView,
    before: ExecutionSnapshot,
    expectedFingerprint: Sha256Digest,
    notAfter: string | undefined,
  ): Promise<SealedOutcome> {
    const operationId = `${execution.runId}:stop`;
    const stopPayload = {
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      operationId,
      executionId: prepared.executionId,
      expectedRevision: before.revision,
      expectedTurnId: prepared.turnId,
      force: true as const,
      reason: "GameStudioFlow is sealing an immutable local-agent outcome",
    };
    const stopInput = createStopExecutionInput(stopPayload);
    const deadline =
      notAfter === undefined ? this.#now() + 30_000 : Date.parse(notAfter);
    const hardDeadline = Date.now() + Math.max(1, deadline - this.#now());
    const remaining = (): number => Math.min(
      deadline - this.#now(),
      hardDeadline - Date.now(),
    );
    let stopError: unknown;
    const initialLookup = await settleWithin(
      this.#runtime.findByOperationId({
        contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
        operationId,
      }),
      remaining(),
    );
    let receipt: RuntimeOperationReceipt | undefined;
    if (initialLookup.kind === "value") {
      receipt = initialLookup.value;
    } else {
      this.#stopAttemptedRuns.add(execution.runId);
      stopError = initialLookup.kind === "error"
        ? initialLookup.error
        : new Error("Local Agent stop lookup exceeded its deadline");
    }
    if (receipt !== undefined) {
      this.#stopAttemptedRuns.add(execution.runId);
      assertStopReceipt(receipt, {
        operationId,
        requestDigest: stopInput.requestDigest,
        executionId: prepared.executionId,
        sessionId: prepared.sessionId,
        turnId: prepared.turnId,
      });
    }
    if (initialLookup.kind === "value" && receipt === undefined) {
      this.#stopAttemptedRuns.add(execution.runId);
      const stopped = await settleWithin(
        this.#runtime.stop(stopInput),
        remaining(),
      );
      if (stopped.kind === "value") {
        receipt = stopped.value;
        assertStopReceipt(receipt, {
          operationId,
          requestDigest: stopInput.requestDigest,
          executionId: prepared.executionId,
          sessionId: prepared.sessionId,
          turnId: prepared.turnId,
        });
      } else {
        stopError = stopped.kind === "error"
          ? stopped.error
          : new Error("Local Agent stop call exceeded its deadline");
      }
    }
    let previousPostFingerprint: Sha256Digest | undefined;
    while (remaining() > 0) {
      const observed = await settleWithin(
        this.#runtime.read({
          contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
          executionId: prepared.executionId,
        }),
        remaining(),
      );
      if (observed.kind !== "value") {
        stopError = observed.kind === "error"
          ? observed.error
          : new Error("Local Agent authoritative read exceeded its deadline");
        break;
      }
      const snapshot = observed.value;
      assertSnapshotBinding(snapshot, prepared);
      if (snapshot.state === "FAILED" || snapshot.state === "UNCERTAIN_SIDE_EFFECT") {
        throw new Error(`Local Agent failed while sealing (${snapshot.state})`);
      }
      const observedChanges = await settleWithin(
        this.#runtime.readChanges({
          contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
          executionId: prepared.executionId,
        }),
        remaining(),
      );
      if (observedChanges.kind !== "value") {
        stopError = observedChanges.kind === "error"
          ? observedChanges.error
          : new Error("Local Agent change read exceeded its deadline");
        break;
      }
      const changes = observedChanges.value;
      if (changes.revision !== snapshot.revision) {
        throw new Error("Runtime seal snapshots are not from one revision");
      }
      const local = this.#worktreeInspector.snapshot(execution);
      assertChangesMatchHost(changes, local, prepared);
      const currentFingerprint = outcomeFingerprint(snapshot, changes, local);
      if (currentFingerprint !== expectedFingerprint) {
        throw new Error("Local Agent outcome changed during stop/seal");
      }
      const quiescent =
        snapshot.state === "STOPPED" &&
        snapshot.process.state === "TERMINATED" &&
        !snapshot.resumable &&
        snapshot.activeProviderCall === undefined &&
        snapshot.activeToolCall === undefined &&
        snapshot.pendingMutations.length === 0;
      if (quiescent && previousPostFingerprint === currentFingerprint) {
        if (receipt === undefined) {
          const recovered = await settleWithin(
            this.#runtime.findByOperationId({
              contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
              operationId,
            }),
            remaining(),
          );
          if (recovered.kind === "value") {
            receipt = recovered.value;
          } else {
            // The stop response/lookup may be lost. Two stable authoritative
            // STOPPED reads remain sufficient; never issue a second stop.
          }
        }
        if (receipt !== undefined) {
          assertStopReceipt(receipt, {
            operationId,
            requestDigest: stopInput.requestDigest,
            executionId: prepared.executionId,
            sessionId: prepared.sessionId,
            turnId: prepared.turnId,
          });
        }
        const stopEvidence = receipt === undefined
          ? {
              operation_id: operationId,
              request_digest: stopInput.requestDigest,
              recovered_from_authoritative_state: true,
              stopped_revision: snapshot.revision,
            }
          : {
              operation_id: operationId,
              request_digest: stopInput.requestDigest,
              recovered_from_authoritative_state: stopError !== undefined,
              receipt: asJson(receipt, "stop receipt"),
            };
        return {
          snapshot,
          changes,
          local,
          stopEvidence,
          outcomeFingerprint: currentFingerprint,
        };
      }
      previousPostFingerprint = quiescent ? currentFingerprint : undefined;
      const pause = await settleWithin(
        this.#sleep(Math.min(25, Math.max(1, remaining()))),
        remaining(),
      );
      if (pause.kind !== "value") {
        stopError = pause.kind === "error"
          ? pause.error
          : new Error("Local Agent seal polling exceeded its deadline");
        break;
      }
    }
    throw new Error("Local Agent did not become irreversibly quiescent", {
      cause: stopError,
    });
  }

  async #stopRejectedBestEffort(
    runId: string,
    prepared: PreparedView,
  ): Promise<void> {
    if (this.#stopAttemptedRuns.has(runId)) return;
    const operationId = `${runId}:stop-rejected`;
    const cleanupDeadline = Date.now() + 1_000;
    const remaining = (): number => cleanupDeadline - Date.now();
    try {
      const existing = await settleWithin(
        this.#runtime.findByOperationId({
          contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
          operationId,
        }),
        remaining(),
      );
      if (existing.kind !== "value" || existing.value !== undefined) return;
      const observed = await settleWithin(
        this.#runtime.read({
          contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
          executionId: prepared.executionId,
        }),
        remaining(),
      );
      if (observed.kind !== "value") return;
      const snapshot = observed.value;
      assertSnapshotBinding(snapshot, prepared);
      if (snapshot.state === "STOPPED") return;
      const payload = {
        contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
        operationId,
        executionId: prepared.executionId,
        expectedRevision: snapshot.revision,
        expectedTurnId: prepared.turnId,
        force: true as const,
        reason: "GameStudioFlow rejected an unsafe local-agent outcome",
      };
      await settleWithin(
        this.#runtime.stop(createStopExecutionInput(payload)),
        remaining(),
      );
    } catch {
      // The original error is authoritative; cleanup must never mask it.
    }
  }

  #terminalize(runId: string, reason: string): void {
    try {
      const execution = this.#kernel.execution(runId);
      if (execution.state === "FAILED" || execution.state === "CANCELLED") return;
      this.#kernel.terminalizeExecution(runId, { state: "FAILED", reason });
    } catch {
      // A prepare failure may happen before the Kernel has an execution binding.
    }
  }
}
