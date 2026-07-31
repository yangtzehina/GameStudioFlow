import type {
  JsonValue,
  Sha256Digest,
} from "@gamestudioflow/protocol";

export const AGENT_RUNTIME_CONTRACT_VERSION = "1.0" as const;
export type AgentRuntimeContractVersion =
  typeof AGENT_RUNTIME_CONTRACT_VERSION;
export type RuntimeJsonObject = Readonly<Record<string, JsonValue>>;

export type RuntimeCapability =
  | "authoritative_read"
  | "change_snapshot"
  | "conditional_mutations"
  | "hint_subscription"
  | "irreversible_stop"
  | "operation_lookup"
  | "process_termination"
  | "single_external_turn";

export interface RuntimeProtocolAttestation {
  readonly name: string;
  readonly version: string;
  readonly transport: "acp" | "in_process" | "json_rpc" | "other";
  readonly artifactDigest: Sha256Digest;
}

export interface RuntimeProviderAttestation {
  readonly providerId: string;
  readonly profileId: string;
  readonly modelId: string;
}

export interface RuntimeSandboxAttestation {
  readonly kind: string;
  readonly enforced: boolean;
  readonly filesystem: "brokered" | "unrestricted" | "worktree_only" | "unknown";
  readonly network: "brokered" | "denied" | "unrestricted" | "unknown";
  readonly process: "brokered" | "isolated" | "none" | "unrestricted" | "unknown";
  readonly credentials: "brokered" | "isolated" | "none" | "shared" | "unknown";
  readonly attestationDigest?: Sha256Digest;
}

export interface RuntimeToolAttestation {
  readonly name: string;
  readonly effect: "network" | "process" | "read" | "write";
  readonly inputSchemaDigest: Sha256Digest;
}

export interface RuntimeAttestation {
  readonly contractVersion: AgentRuntimeContractVersion;
  readonly adapterId: string;
  readonly runtimeId: string;
  readonly runtimeVersion: string;
  readonly runtimeArtifactDigest: Sha256Digest;
  readonly protocol: RuntimeProtocolAttestation;
  readonly provider: RuntimeProviderAttestation;
  readonly sandbox: RuntimeSandboxAttestation;
  /** Sorted, duplicate-free capability names. */
  readonly capabilities: readonly RuntimeCapability[];
  /** Sorted by tool name and duplicate-free. */
  readonly tools: readonly RuntimeToolAttestation[];
  readonly issuedAt: string;
}

export interface RuntimePreflightInput {
  readonly contractVersion: AgentRuntimeContractVersion;
  readonly requiredCapabilities: readonly RuntimeCapability[];
}

export interface RuntimeExecutionBinding {
  readonly runId: string;
  readonly proposalId: string;
  readonly contextRevision: number;
  readonly contextDigest: Sha256Digest;
}

export interface RuntimeWorktreeBinding {
  readonly repositoryPath: string;
  readonly path: string;
  readonly baseCommit: string;
}

export interface PrepareExecutionInput {
  readonly contractVersion: AgentRuntimeContractVersion;
  readonly operationId: string;
  readonly requestDigest: Sha256Digest;
  readonly expectedRevision: 0;
  readonly binding: RuntimeExecutionBinding;
  readonly worktree: RuntimeWorktreeBinding;
  readonly promptDigest: Sha256Digest;
  readonly runtimeAttestationDigest: Sha256Digest;
  readonly deadlineAt: string;
  readonly metadata?: RuntimeJsonObject;
}

export type PrepareExecutionRequest = Omit<
  PrepareExecutionInput,
  "requestDigest"
>;

export type RuntimeExecutionState =
  | "PREPARED"
  | "RUNNING"
  | "IDLE"
  | "CANCELLING"
  | "STOPPING"
  | "STOPPED"
  | "FAILED"
  | "UNCERTAIN_SIDE_EFFECT";

export interface PreparedExecution {
  readonly contractVersion: AgentRuntimeContractVersion;
  readonly adapterId: string;
  readonly operationId: string;
  readonly requestDigest: Sha256Digest;
  readonly runtimeAttestationDigest: Sha256Digest;
  readonly jobId: string;
  readonly sessionId: string;
  readonly executionId: string;
  /** The single external prompt turn reserved during prepare. */
  readonly turnId: string;
  readonly binding: RuntimeExecutionBinding;
  readonly worktree: RuntimeWorktreeBinding;
  readonly promptDigest: Sha256Digest;
  readonly revision: 1;
  readonly state: "PREPARED";
  readonly createdAt: string;
}

export interface StartExecutionInput {
  readonly contractVersion: AgentRuntimeContractVersion;
  readonly operationId: string;
  readonly requestDigest: Sha256Digest;
  readonly executionId: string;
  readonly expectedRevision: number;
  readonly expectedTurnId: string;
  readonly prompt: string;
  readonly promptDigest: Sha256Digest;
}

export type StartExecutionRequest = Omit<StartExecutionInput, "requestDigest">;

export interface CancelTurnInput {
  readonly contractVersion: AgentRuntimeContractVersion;
  readonly operationId: string;
  readonly requestDigest: Sha256Digest;
  readonly executionId: string;
  readonly expectedRevision: number;
  readonly expectedTurnId: string;
  readonly reason: string;
}

export type CancelTurnRequest = Omit<CancelTurnInput, "requestDigest">;

export interface StopExecutionInput {
  readonly contractVersion: AgentRuntimeContractVersion;
  readonly operationId: string;
  readonly requestDigest: Sha256Digest;
  readonly executionId: string;
  readonly expectedRevision: number;
  readonly expectedTurnId: string;
  readonly force: true;
  readonly reason: string;
}

export type StopExecutionRequest = Omit<StopExecutionInput, "requestDigest">;

export interface FindOperationInput {
  readonly contractVersion: AgentRuntimeContractVersion;
  readonly operationId: string;
}

export interface ReadExecutionInput {
  readonly contractVersion: AgentRuntimeContractVersion;
  readonly executionId: string;
}

export interface ReadExecutionChangesInput extends ReadExecutionInput {}

export interface SubscribeExecutionInput extends ReadExecutionInput {
  readonly afterSequence: number;
}

export type RuntimeMutationKind = "cancel_turn" | "start";

export interface MutationReceipt {
  readonly contractVersion: AgentRuntimeContractVersion;
  readonly kind: RuntimeMutationKind;
  readonly operationId: string;
  readonly requestDigest: Sha256Digest;
  readonly executionId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly revision: number;
  readonly state: RuntimeExecutionState;
  readonly recordedAt: string;
}

export interface StopReceipt {
  readonly contractVersion: AgentRuntimeContractVersion;
  readonly kind: "stop";
  readonly operationId: string;
  readonly requestDigest: Sha256Digest;
  readonly executionId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly revision: number;
  readonly state: "STOPPED";
  readonly irreversible: true;
  readonly resumable: false;
  readonly workerTerminated: true;
  readonly stoppedAt: string;
}

export type RuntimeOperationReceipt = MutationReceipt | StopReceipt;

export type RuntimeTurnState =
  | "PREPARED"
  | "RUNNING"
  | "COMPLETED"
  | "CANCELLED"
  | "FAILED";

interface RuntimeMessageBase {
  readonly messageId: string;
  readonly turnId: string;
  readonly sequence: number;
  readonly createdAt: string;
}

export interface RuntimePromptMessage extends RuntimeMessageBase {
  readonly kind: "prompt";
  readonly role: "user";
  readonly content: string;
  readonly contentDigest: Sha256Digest;
}

export interface RuntimeAgentTextMessage extends RuntimeMessageBase {
  readonly kind: "agent_text";
  readonly role: "assistant";
  readonly content: string;
  readonly contentDigest: Sha256Digest;
  readonly final: boolean;
}

export interface RuntimeToolCallMessage extends RuntimeMessageBase {
  readonly kind: "tool_call";
  readonly role: "assistant";
  readonly callId: string;
  readonly toolName: string;
  readonly inputDigest: Sha256Digest;
  readonly mutating: boolean;
}

export interface RuntimeToolResultMessage extends RuntimeMessageBase {
  readonly kind: "tool_result";
  readonly role: "tool";
  readonly callId: string;
  readonly toolName: string;
  readonly outputDigest: Sha256Digest;
  readonly success: boolean;
  readonly summary: string;
}

export interface RuntimeErrorMessage extends RuntimeMessageBase {
  readonly kind: "error";
  readonly role: "system";
  readonly code: string;
  readonly message: string;
}

export type RuntimeMessageSnapshot =
  | RuntimePromptMessage
  | RuntimeAgentTextMessage
  | RuntimeToolCallMessage
  | RuntimeToolResultMessage
  | RuntimeErrorMessage;

export interface RuntimeTurnSnapshot {
  readonly turnId: string;
  readonly promptDigest: Sha256Digest;
  readonly state: RuntimeTurnState;
  readonly firstSequence: number;
  readonly lastSequence: number;
  readonly messageIds: readonly string[];
  readonly startedAt?: string;
  readonly completedAt?: string;
}

export interface RuntimeActiveCall {
  readonly callId: string;
  readonly name: string;
  readonly startedAt: string;
}

export interface RuntimePendingMutation {
  readonly mutationId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly intentDigest: Sha256Digest;
  readonly state: "INTENT_RECORDED" | "APPLYING";
}

export interface RuntimeProcessSnapshot {
  readonly state: "NOT_STARTED" | "RUNNING" | "TERMINATED" | "UNKNOWN";
  readonly workerId?: string;
  readonly startedAt?: string;
  readonly terminatedAt?: string;
}

export interface RuntimeJournalSnapshot {
  readonly firstSequence: number;
  readonly lastSequence: number;
  readonly headDigest: Sha256Digest;
  readonly complete: boolean;
}

export interface RuntimeFailureSnapshot {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
}

export interface ExecutionSnapshot {
  readonly contractVersion: AgentRuntimeContractVersion;
  readonly adapterId: string;
  readonly runtimeAttestationDigest: Sha256Digest;
  readonly jobId: string;
  readonly sessionId: string;
  readonly executionId: string;
  readonly pinnedTurnId: string;
  readonly revision: number;
  readonly state: RuntimeExecutionState;
  readonly acceptedPromptCount: number;
  readonly turns: readonly RuntimeTurnSnapshot[];
  readonly messages: readonly RuntimeMessageSnapshot[];
  readonly activeProviderCall?: RuntimeActiveCall;
  readonly activeToolCall?: RuntimeActiveCall;
  readonly pendingMutations: readonly RuntimePendingMutation[];
  readonly process: RuntimeProcessSnapshot;
  readonly journal: RuntimeJournalSnapshot;
  readonly resumable: boolean;
  readonly failure?: RuntimeFailureSnapshot;
  readonly observedAt: string;
}

export type RuntimeFileStatus =
  | "added"
  | "deleted"
  | "modified"
  | "renamed"
  | "type_changed"
  | "untracked";

export interface RuntimeFileChange {
  readonly path: string;
  readonly status: RuntimeFileStatus;
  readonly previousPath?: string;
  readonly baseDigest?: Sha256Digest;
  readonly currentDigest?: Sha256Digest;
}

export interface RuntimeMutationLedgerSnapshot {
  readonly intentCount: number;
  readonly appliedCount: number;
  readonly pendingCount: number;
  /** Ordered by sequence; each mutation id occurs exactly once. */
  readonly entries: readonly RuntimeMutationLedgerEntry[];
  readonly headDigest: Sha256Digest;
  readonly complete: boolean;
}

export interface RuntimeMutationLedgerEntry {
  readonly mutationId: string;
  readonly sequence: number;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly path: string;
  readonly state: "APPLIED" | "INTENT_RECORDED";
  readonly intentDigest: Sha256Digest;
  readonly beforeDigest: Sha256Digest;
  readonly afterDigest: Sha256Digest;
}

export interface RuntimeChangeSnapshot {
  readonly contractVersion: AgentRuntimeContractVersion;
  readonly executionId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly revision: number;
  readonly baseCommit: string;
  readonly headCommit: string;
  /** Sorted by path and duplicate-free. */
  readonly files: readonly RuntimeFileChange[];
  readonly ledger: RuntimeMutationLedgerSnapshot;
  readonly complete: boolean;
  readonly truncated: boolean;
  readonly fingerprint: Sha256Digest;
  readonly observedAt: string;
}

export type RuntimeChangeFingerprintInput = Pick<
  RuntimeChangeSnapshot,
  | "executionId"
  | "sessionId"
  | "turnId"
  | "baseCommit"
  | "headCommit"
  | "files"
  | "ledger"
  | "complete"
  | "truncated"
>;

export type RuntimeHintKind =
  | "changes_available"
  | "message_available"
  | "operation_recorded"
  | "state_changed";

/** Hints are wakeups only; callers must use read/readChanges for authority. */
export interface RuntimeHint {
  readonly contractVersion: AgentRuntimeContractVersion;
  readonly executionId: string;
  readonly sequence: number;
  readonly kind: RuntimeHintKind;
  readonly emittedAt: string;
}

export interface RuntimeSubscription {
  close(): Promise<void>;
}

export type RuntimeHintListener = (hint: RuntimeHint) => void;

export interface AuditedAgentRuntimePort {
  preflight(input: RuntimePreflightInput): Promise<RuntimeAttestation>;
  findByOperationId(
    input: FindOperationInput,
  ): Promise<RuntimeOperationReceipt | undefined>;
  prepare(input: PrepareExecutionInput): Promise<PreparedExecution>;
  start(input: StartExecutionInput): Promise<MutationReceipt>;
  read(input: ReadExecutionInput): Promise<ExecutionSnapshot>;
  readChanges(input: ReadExecutionChangesInput): Promise<RuntimeChangeSnapshot>;
  subscribe(
    input: SubscribeExecutionInput,
    listener: RuntimeHintListener,
  ): Promise<RuntimeSubscription>;
  cancelTurn(input: CancelTurnInput): Promise<MutationReceipt>;
  stop(input: StopExecutionInput): Promise<StopReceipt>;
  close(): Promise<void>;
}
