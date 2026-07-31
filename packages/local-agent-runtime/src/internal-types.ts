export type JsonPrimitive = boolean | number | string | null;
export type JsonValue =
  | JsonPrimitive
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };
export type JsonObject = Readonly<Record<string, JsonValue>>;

export type LocalSessionState =
  | "PREPARED"
  | "RUNNING"
  | "IDLE"
  | "STOPPING"
  | "STOPPED"
  | "CANCELLED"
  | "FAILED"
  | "UNCERTAIN_SIDE_EFFECT";

export type LocalWorkerState =
  | "NOT_STARTED"
  | "STARTING"
  | "RUNNING"
  | "TERMINATING"
  | "TERMINATED"
  | "LOST";

export type ScriptedToolName =
  | "list_tracked_files"
  | "read_tracked_file"
  | "search_tracked_text"
  | "replace_exact_text";

export interface ScriptedDelayStep {
  readonly kind: "delay";
  readonly ms: number;
}

export interface ScriptedTextStep {
  readonly kind: "text";
  readonly text: string;
}

export interface ScriptedErrorStep {
  readonly kind: "error";
  readonly message: string;
}

export interface ScriptedToolStep {
  readonly kind: "tool";
  readonly name: ScriptedToolName;
  readonly arguments: JsonObject;
  readonly callId?: string;
}

export type ScriptedProviderStep =
  | ScriptedDelayStep
  | ScriptedTextStep
  | ScriptedErrorStep
  | ScriptedToolStep;

export interface ScriptedScenario {
  readonly id: string;
  readonly steps: readonly ScriptedProviderStep[];
}

export interface LocalRuntimePrepareInput {
  readonly operationId: string;
  readonly requestDigest: string;
  readonly jobId: string;
  readonly promptDigest: string;
  readonly runtimeDigest: string;
  readonly worktreePath: string;
  readonly baseCommit: string;
  readonly scenarioId: string;
  readonly deadlineAt?: string;
}

export interface LocalRuntimeMutationInput {
  readonly operationId: string;
  readonly requestDigest: string;
  readonly sessionId: string;
  readonly expectedRevision: number;
  readonly expectedTurnId: string;
}

export interface LocalRuntimeStartInput extends LocalRuntimeMutationInput {
  readonly prompt: string;
}

export interface LocalRuntimeStopInput extends LocalRuntimeMutationInput {
  readonly force: true;
  readonly reason: string;
}

export interface LocalRuntimeCancelInput extends LocalRuntimeMutationInput {
  readonly reason: string;
}

export interface LocalRuntimeEvent {
  readonly sessionId: string;
  readonly sequence: number;
  readonly type: string;
  readonly payload: JsonObject;
  readonly occurredAt: string;
  readonly previousDigest: string | null;
  readonly digest: string;
}

export interface LocalRuntimeAttestation {
  readonly adapterId: "local-agent-sim";
  readonly protocol: "gamestudioflow/local-agent-runtime@1";
  readonly runtimeVersion: "0.1.0";
  readonly artifactDigest: string;
  readonly provider: "scripted";
  readonly model: "deterministic-fixture";
  readonly sandbox: "tracked-file-tool-broker";
  readonly capabilities: readonly [
    "single-turn",
    "structured-events",
    "conditional-stop",
    "change-snapshot",
    "no-resume",
  ];
  readonly tools: readonly ScriptedToolName[];
}

export interface LocalPreparedExecution {
  readonly operationId: string;
  readonly duplicate: boolean;
  readonly jobId: string;
  readonly sessionId: string;
  readonly executionId: string;
  readonly turnId: string;
  readonly state: "PREPARED";
  readonly revision: number;
  readonly acceptedPromptCount: 0;
  readonly promptDigest: string;
  readonly runtimeDigest: string;
  readonly worktreePath: string;
  readonly baseCommit: string;
  readonly createdAt: string;
  readonly attestation: LocalRuntimeAttestation;
}

export interface LocalMutationReceipt {
  readonly operationId: string;
  readonly duplicate: boolean;
  readonly kind: "cancel_turn" | "start";
  readonly requestDigest: string;
  readonly executionId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly revision: number;
  readonly accepted: true;
  readonly state: LocalSessionState;
  readonly recordedAt: string;
}

export interface LocalStopReceipt {
  readonly operationId: string;
  readonly duplicate: boolean;
  readonly kind: "stop";
  readonly requestDigest: string;
  readonly executionId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly revision: number;
  readonly irreversible: true;
  readonly stopped: boolean;
  readonly state: LocalSessionState;
  readonly resumable: false;
  readonly workerTerminated: boolean;
  readonly stoppedAt: string;
}

export interface LocalRuntimeMessage {
  readonly role: "assistant" | "tool";
  readonly kind: "text" | "tool_call" | "tool_result" | "error";
  readonly text: string;
  readonly callId?: string;
  readonly toolName?: ScriptedToolName;
  readonly sequence: number;
  readonly createdAt: string;
}

export interface LocalExecutionSnapshot {
  readonly jobId: string;
  readonly sessionId: string;
  readonly executionId: string;
  readonly turnId: string;
  readonly state: LocalSessionState;
  readonly revision: number;
  readonly acceptedPromptCount: 0 | 1;
  readonly worktreePath: string;
  readonly baseCommit: string;
  readonly promptDigest: string;
  readonly prompt: string;
  readonly runtimeDigest: string;
  readonly providerActive: boolean;
  readonly toolActive: boolean;
  readonly pendingMutationCount: number;
  readonly isAgentRunning: boolean;
  readonly workerState: LocalWorkerState;
  readonly resumable: false;
  readonly resultText: string;
  readonly error: string | null;
  readonly journalHead: string | null;
  readonly journalLength: number;
  readonly messages: readonly LocalRuntimeMessage[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly stoppedAt: string | null;
}

export interface LocalRuntimeChangedFile {
  readonly path: string;
  readonly beforeDigest: string;
  readonly afterDigest: string;
  readonly mutationIds: readonly string[];
}

export interface LocalRuntimeChangeSnapshot {
  readonly sessionId: string;
  readonly baseCommit: string;
  readonly complete: boolean;
  readonly truncated: false;
  readonly pendingMutationCount: number;
  readonly files: readonly LocalRuntimeChangedFile[];
  readonly digest: string;
}

export interface LocalAgentRuntimeOptions {
  readonly databaseFile?: string;
  readonly provider: {
    scenario(id: string): ScriptedScenario;
  };
  readonly now?: () => string;
  readonly artifactDigest?: string;
  readonly toolHooks?: {
    readonly afterMutationIntent?: (
      mutation: Readonly<{
        mutationId: string;
        sessionId: string;
        path: string;
        beforeDigest: string;
        afterDigest: string;
      }>,
    ) => void | Promise<void>;
  };
}

export type LocalRuntimeListener = (event: LocalRuntimeEvent) => void;
