import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";

import { SessionActor } from "./actor.js";
import {
  LocalAgentClosedError,
  LocalAgentConflictError,
  LocalAgentIntegrityError,
  LocalAgentValidationError,
} from "./errors.js";
import type {
  JsonObject,
  LocalAgentRuntimeOptions,
  LocalExecutionSnapshot,
  LocalMutationReceipt,
  LocalPreparedExecution,
  LocalRuntimeAttestation,
  LocalRuntimeCancelInput,
  LocalRuntimeChangeSnapshot,
  LocalRuntimeEvent,
  LocalRuntimeListener,
  LocalRuntimePrepareInput,
  LocalRuntimeStartInput,
  LocalRuntimeStopInput,
  LocalStopReceipt,
  ScriptedToolName,
} from "./internal-types.js";
import {
  canonicalJson,
  LocalRuntimeStore,
  sha256,
  type StoredCommandReceipt,
} from "./store.js";
import {
  TrackedFileToolBroker,
  type MutationIntent,
} from "./tool-broker.js";
import { SCRIPTED_WORKER_SOURCE } from "./worker-source.js";

interface WorkerStartedMessage {
  readonly type: "started";
}

interface WorkerProviderCycleMessage {
  readonly type: "provider_cycle";
  readonly index: number;
  readonly kind: string;
}

interface WorkerTextMessage {
  readonly type: "text";
  readonly text: string;
}

interface WorkerToolCallMessage {
  readonly type: "tool_call";
  readonly requestId: number;
  readonly callId: string;
  readonly name: ScriptedToolName;
  readonly arguments: JsonObject;
}

interface WorkerDoneMessage {
  readonly type: "done";
}

interface WorkerFailedMessage {
  readonly type: "failed";
  readonly message: string;
}

type WorkerMessage =
  | WorkerStartedMessage
  | WorkerProviderCycleMessage
  | WorkerTextMessage
  | WorkerToolCallMessage
  | WorkerDoneMessage
  | WorkerFailedMessage;

interface SubscriptionEntry {
  sequence: number;
  readonly listener: LocalRuntimeListener;
}

function assertNonEmpty(value: string, field: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new LocalAgentValidationError(`${field} must be non-empty.`);
  }
}

function assertRevision(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new LocalAgentValidationError(
      `${field} must be a non-negative integer.`,
    );
  }
}

function isWorkerMessage(value: unknown): value is WorkerMessage {
  if (value === null || typeof value !== "object") return false;
  const type = (value as { readonly type?: unknown }).type;
  return (
    type === "started" ||
    type === "provider_cycle" ||
    type === "text" ||
    type === "tool_call" ||
    type === "done" ||
    type === "failed"
  );
}

function withDuplicate<T extends JsonObject>(
  receipt: T,
  duplicate: boolean,
): T {
  return { ...receipt, duplicate } as T;
}

const DEFAULT_ARTIFACT_DIGEST = sha256(
  "@gamestudioflow/local-agent-runtime@0.1.0:deterministic",
);

export class LocalAgentRuntime {
  readonly #store: LocalRuntimeStore;
  readonly #provider: LocalAgentRuntimeOptions["provider"];
  readonly #now: () => string;
  readonly #artifactDigest: string;
  readonly #actors = new SessionActor();
  readonly #workers = new Map<string, Worker>();
  readonly #deadlineTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  readonly #subscriptions = new Map<string, Set<SubscriptionEntry>>();
  readonly #toolHooks: LocalAgentRuntimeOptions["toolHooks"];
  #closed = false;

  constructor(options: LocalAgentRuntimeOptions) {
    this.#provider = options.provider;
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#artifactDigest = options.artifactDigest ?? DEFAULT_ARTIFACT_DIGEST;
    this.#toolHooks = options.toolHooks;
    this.#store = new LocalRuntimeStore(options.databaseFile ?? ":memory:");
  }

  async preflight(): Promise<LocalRuntimeAttestation> {
    this.#assertOpen();
    return this.attestation();
  }

  attestation(): LocalRuntimeAttestation {
    return {
      adapterId: "local-agent-sim",
      protocol: "gamestudioflow/local-agent-runtime@1",
      runtimeVersion: "0.1.0",
      artifactDigest: this.#artifactDigest,
      provider: "scripted",
      model: "deterministic-fixture",
      sandbox: "tracked-file-tool-broker",
      capabilities: [
        "single-turn",
        "structured-events",
        "conditional-stop",
        "change-snapshot",
        "no-resume",
      ],
      tools: [
        "list_tracked_files",
        "read_tracked_file",
        "search_tracked_text",
        "replace_exact_text",
      ],
    };
  }

  async findByOperationId(
    input: Readonly<{ operationId: string }>,
  ): Promise<StoredCommandReceipt | undefined> {
    this.#assertOpen();
    assertNonEmpty(input.operationId, "operationId");
    return this.#store.findCommand(input.operationId);
  }

  async prepare(input: LocalRuntimePrepareInput): Promise<LocalPreparedExecution> {
    this.#assertOpen();
    this.#validatePrepare(input);
    const scenario = this.#provider.scenario(input.scenarioId);
    const sessionId = `local_session_${randomUUID()}`;
    const executionId = `local_execution_${randomUUID()}`;
    const turnId = `local_turn_${randomUUID()}`;
    const receipt: LocalPreparedExecution = {
      operationId: input.operationId,
      duplicate: false,
      jobId: input.jobId,
      sessionId,
      executionId,
      turnId,
      state: "PREPARED",
      revision: 1,
      acceptedPromptCount: 0,
      promptDigest: input.promptDigest,
      runtimeDigest: input.runtimeDigest,
      worktreePath: input.worktreePath,
      baseCommit: input.baseCommit,
      createdAt: this.#now(),
      attestation: this.attestation(),
    };
    const result = this.#store.createSession({
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      jobId: input.jobId,
      sessionId,
      executionId,
      turnId,
      promptDigest: input.promptDigest,
      runtimeDigest: input.runtimeDigest,
      worktreePath: input.worktreePath,
      baseCommit: input.baseCommit,
      scenarioId: input.scenarioId,
      script: scenario.steps,
      deadlineAt:
        input.deadlineAt ?? new Date(Date.now() + 60_000).toISOString(),
      createdAt: receipt.createdAt,
      receipt: receipt as unknown as JsonObject,
    });
    if (result.event !== undefined) this.#emit(result.event);
    return withDuplicate(
      result.receipt as unknown as LocalPreparedExecution & JsonObject,
      result.duplicate,
    ) as unknown as LocalPreparedExecution;
  }

  async start(input: LocalRuntimeStartInput): Promise<LocalMutationReceipt> {
    this.#assertOpen();
    this.#validateMutation(input);
    assertNonEmpty(input.prompt, "prompt");
    return this.#actors.run(input.sessionId, async () => {
      const occurredAt = this.#now();
      let started = false;
      const result = this.#store.runCommand(
        {
          operationId: input.operationId,
          requestDigest: input.requestDigest,
          kind: "start",
          executionId: this.#store.sessionById(input.sessionId).executionId,
        },
        occurredAt,
        (session) => {
          this.#store.assertCondition(
            session,
            input.expectedRevision,
            input.expectedTurnId,
          );
          if (session.state !== "PREPARED") {
            throw new LocalAgentConflictError(
              `Only PREPARED executions can start, got ${session.state}.`,
            );
          }
          if (Date.parse(session.deadlineAt) <= Date.parse(occurredAt)) {
            throw new LocalAgentConflictError(
              "Execution deadline elapsed before the turn could start.",
            );
          }
          if (sha256(input.prompt) !== session.promptDigest) {
            throw new LocalAgentIntegrityError(
              "Start prompt does not match the pinned prompt digest.",
            );
          }
          const next = this.#store.acceptPromptAndStart(
            session.sessionId,
            input.prompt,
            occurredAt,
          );
          const event = this.#store.appendEvent(
            session.sessionId,
            "turn.started",
            { turnId: session.turnId, acceptedPromptCount: 1 },
            occurredAt,
          );
          this.#emit(event);
          started = true;
          return {
            operationId: input.operationId,
            duplicate: false,
            kind: "start",
            requestDigest: input.requestDigest,
            executionId: session.executionId,
            sessionId: session.sessionId,
            turnId: session.turnId,
            revision: next.revision,
            accepted: true,
            state: next.state,
            recordedAt: occurredAt,
          };
        },
      );
      if (started) {
        this.#launchWorker(input.sessionId);
        this.#scheduleDeadline(input.sessionId);
      }
      return withDuplicate(result.receipt, result.duplicate) as unknown as LocalMutationReceipt;
    });
  }

  async read(input: Readonly<{ executionId: string }>): Promise<LocalExecutionSnapshot> {
    this.#assertOpen();
    assertNonEmpty(input.executionId, "executionId");
    return this.#store.snapshot(input.executionId);
  }

  async readChanges(
    input: Readonly<{ executionId: string }>,
  ): Promise<LocalRuntimeChangeSnapshot> {
    this.#assertOpen();
    assertNonEmpty(input.executionId, "executionId");
    return this.#store.changes(input.executionId);
  }

  async journal(
    input: Readonly<{ executionId: string; afterSequence?: number }>,
  ): Promise<readonly LocalRuntimeEvent[]> {
    this.#assertOpen();
    const session = this.#store.sessionByExecution(input.executionId);
    return this.#store.events(session.sessionId, input.afterSequence ?? 0);
  }

  async subscribe(
    input: Readonly<{ executionId: string; afterSequence: number }>,
    listener: LocalRuntimeListener,
  ): Promise<Readonly<{ close(): Promise<void> }>> {
    this.#assertOpen();
    assertNonEmpty(input.executionId, "executionId");
    assertRevision(input.afterSequence, "afterSequence");
    const session = this.#store.sessionByExecution(input.executionId);
    const entry: SubscriptionEntry = {
      sequence: input.afterSequence,
      listener,
    };
    const entries = this.#subscriptions.get(session.sessionId) ?? new Set();
    entries.add(entry);
    this.#subscriptions.set(session.sessionId, entries);
    for (const event of this.#store.events(session.sessionId, input.afterSequence)) {
      entry.sequence = event.sequence;
      listener(event);
    }
    let closed = false;
    return {
      close: async () => {
        if (closed) return;
        closed = true;
        entries.delete(entry);
        if (entries.size === 0) this.#subscriptions.delete(session.sessionId);
      },
    };
  }

  async cancelTurn(input: LocalRuntimeCancelInput): Promise<LocalMutationReceipt> {
    this.#assertOpen();
    this.#validateMutation(input);
    return this.#terminate(input, "cancel");
  }

  async stop(input: LocalRuntimeStopInput): Promise<LocalStopReceipt> {
    this.#assertOpen();
    this.#validateMutation(input);
    if (input.force !== true) {
      throw new LocalAgentValidationError("Local runtime stop requires force:true.");
    }
    return this.#actors.run(input.sessionId, async () => {
      const occurredAt = this.#now();
      const executionId = this.#store.sessionById(input.sessionId).executionId;
      const result = this.#store.runCommand(
        {
          operationId: input.operationId,
          requestDigest: input.requestDigest,
          kind: "stop",
          executionId,
        },
        occurredAt,
        (session) => {
          this.#store.assertCondition(
            session,
            input.expectedRevision,
            input.expectedTurnId,
          );
          if (session.state === "UNCERTAIN_SIDE_EFFECT") {
            throw new LocalAgentConflictError(
              "Cannot seal an execution with an uncertain side effect.",
            );
          }
          const next = this.#store.updateSession(
            session.sessionId,
            {
              state: "STOPPING",
              workerState: session.isAgentRunning ? "TERMINATING" : "TERMINATED",
              stopIrreversible: true,
            },
            occurredAt,
          );
          const event = this.#store.appendEvent(
            session.sessionId,
            "session.stop_requested",
            { force: true, reason: input.reason },
            occurredAt,
          );
          this.#emit(event);
          return {
            operationId: input.operationId,
            duplicate: false,
            kind: "stop",
            requestDigest: input.requestDigest,
            executionId: session.executionId,
            sessionId: session.sessionId,
            turnId: session.turnId,
            revision: next.revision,
            accepted: true,
            irreversible: true,
            stopped: false,
            state: next.state,
            resumable: false,
            workerTerminated: !session.isAgentRunning,
            stoppedAt: occurredAt,
          };
        },
      );

      this.#clearDeadline(input.sessionId);
      const worker = this.#workers.get(input.sessionId);
      if (worker !== undefined) {
        await worker.terminate();
        this.#workers.delete(input.sessionId);
      }
      const current = this.#store.sessionById(input.sessionId);
      if (current.state !== "STOPPED") {
        const stoppedAt = this.#now();
        const final = this.#store.updateSession(
          input.sessionId,
          {
            state: "STOPPED",
            workerState: "TERMINATED",
            providerActive: false,
            toolActive: false,
            isAgentRunning: false,
            stoppedAt,
          },
          stoppedAt,
        );
        const event = this.#store.appendEvent(
          input.sessionId,
          "session.stopped",
          { irreversible: true },
          stoppedAt,
        );
        this.#emit(event);
        const finalReceipt: LocalStopReceipt = {
          ...(result.receipt as unknown as LocalStopReceipt),
          duplicate: result.duplicate,
          revision: final.revision,
          stopped: true,
          state: "STOPPED",
          workerTerminated: true,
          stoppedAt,
        };
        this.#store.updateCommandReceipt(
          input.operationId,
          finalReceipt as unknown as JsonObject,
        );
        return finalReceipt;
      }
      return withDuplicate(
        {
          ...(result.receipt as unknown as LocalStopReceipt),
          stopped: true,
          state: "STOPPED",
          revision: current.revision,
          workerTerminated: true,
          stoppedAt: current.stoppedAt ?? this.#now(),
        } as unknown as JsonObject,
        result.duplicate,
      ) as unknown as LocalStopReceipt;
    });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const workers = [...this.#workers.values()];
    this.#workers.clear();
    for (const timer of this.#deadlineTimers.values()) clearTimeout(timer);
    this.#deadlineTimers.clear();
    await Promise.all(workers.map(async (worker) => worker.terminate()));
    this.#subscriptions.clear();
    this.#store.close();
  }

  async #terminate(
    input: LocalRuntimeCancelInput,
    kind: "cancel",
  ): Promise<LocalMutationReceipt> {
    return this.#actors.run(input.sessionId, async () => {
      const occurredAt = this.#now();
      const executionId = this.#store.sessionById(input.sessionId).executionId;
      const result = this.#store.runCommand(
        {
          operationId: input.operationId,
          requestDigest: input.requestDigest,
          kind,
          executionId,
        },
        occurredAt,
        (session) => {
          this.#store.assertCondition(
            session,
            input.expectedRevision,
            input.expectedTurnId,
          );
          if (session.state !== "RUNNING" || !session.isAgentRunning) {
            throw new LocalAgentConflictError(
              "cancelTurn is only valid while the pinned turn is running.",
            );
          }
          const next = this.#store.updateSession(
            session.sessionId,
            {
              state: "CANCELLED",
              workerState: "TERMINATING",
              providerActive: false,
              toolActive: false,
              isAgentRunning: false,
              stopIrreversible: true,
              stoppedAt: occurredAt,
            },
            occurredAt,
          );
          const event = this.#store.appendEvent(
            session.sessionId,
            "turn.cancelled",
            { turnId: session.turnId, reason: input.reason },
            occurredAt,
          );
          this.#emit(event);
          return {
            operationId: input.operationId,
            duplicate: false,
            kind: "cancel_turn",
            requestDigest: input.requestDigest,
            executionId: session.executionId,
            sessionId: session.sessionId,
            turnId: session.turnId,
            revision: next.revision,
            accepted: true,
            state: next.state,
            recordedAt: occurredAt,
          };
        },
      );
      this.#clearDeadline(input.sessionId);
      const worker = this.#workers.get(input.sessionId);
      if (worker !== undefined) {
        await worker.terminate();
        this.#workers.delete(input.sessionId);
      }
      this.#store.updateSession(
        input.sessionId,
        { workerState: "TERMINATED" },
        this.#now(),
      );
      return withDuplicate(result.receipt, result.duplicate) as unknown as LocalMutationReceipt;
    });
  }

  #launchWorker(sessionId: string): void {
    if (this.#workers.has(sessionId)) {
      throw new LocalAgentConflictError(`Session ${sessionId} already has a worker.`);
    }
    const session = this.#store.sessionById(sessionId);
    const worker = new Worker(SCRIPTED_WORKER_SOURCE, {
      eval: true,
      workerData: { steps: session.script },
    });
    this.#workers.set(sessionId, worker);
    worker.on("message", (message: unknown) => {
      if (this.#closed) return;
      if (!isWorkerMessage(message)) {
        void this.#actors.run(sessionId, () => {
          if (this.#closed) return;
          this.#failSession(sessionId, "Worker emitted an invalid message.");
        });
        return;
      }
      void this.#actors.run(sessionId, () => {
        if (this.#closed) return;
        return this.#handleWorkerMessage(sessionId, worker, message);
      });
    });
    worker.on("error", (error) => {
      if (this.#closed) return;
      void this.#actors.run(sessionId, () => {
        if (this.#closed) return;
        this.#failSession(sessionId, error.message);
      });
    });
    worker.on("exit", (code) => {
      if (this.#closed) return;
      void this.#actors.run(sessionId, () => {
        if (this.#closed) return;
        if (this.#workers.get(sessionId) === worker) this.#workers.delete(sessionId);
        const current = this.#store.sessionById(sessionId);
        if (current.state === "RUNNING") {
          this.#failSession(
            sessionId,
            `Worker exited before completing the turn (code ${code}).`,
          );
        }
      });
    });
  }

  async #handleWorkerMessage(
    sessionId: string,
    worker: Worker,
    message: WorkerMessage,
  ): Promise<void> {
    const session = this.#store.sessionById(sessionId);
    if (session.state !== "RUNNING") {
      if (message.type === "tool_call") {
        worker.postMessage({
          type: "tool_result",
          requestId: message.requestId,
          ok: false,
          error: "Execution is no longer running.",
        });
      }
      return;
    }
    const occurredAt = this.#now();
    switch (message.type) {
      case "started": {
        this.#store.updateSession(
          sessionId,
          { workerState: "RUNNING", providerActive: true },
          occurredAt,
        );
        this.#emit(
          this.#store.appendEvent(sessionId, "worker.started", {}, occurredAt),
        );
        break;
      }
      case "provider_cycle": {
        this.#emit(
          this.#store.appendEvent(
            sessionId,
            "provider.cycle",
            { index: message.index, kind: message.kind },
            occurredAt,
          ),
        );
        break;
      }
      case "text": {
        const resultText = `${session.resultText}${message.text}`;
        this.#store.updateSession(sessionId, { resultText }, occurredAt);
        this.#emit(
          this.#store.appendEvent(
            sessionId,
            "assistant.text",
            { text: message.text },
            occurredAt,
          ),
        );
        break;
      }
      case "tool_call": {
        await this.#handleToolCall(sessionId, worker, message);
        break;
      }
      case "done": {
        this.#clearDeadline(sessionId);
        const next = this.#store.updateSession(
          sessionId,
          {
            state: "IDLE",
            workerState: "TERMINATED",
            providerActive: false,
            toolActive: false,
            isAgentRunning: false,
          },
          occurredAt,
        );
        this.#emit(
          this.#store.appendEvent(
            sessionId,
            "turn.completed",
            { turnId: next.turnId },
            occurredAt,
          ),
        );
        break;
      }
      case "failed": {
        this.#failSession(sessionId, message.message);
        break;
      }
    }
  }

  async #handleToolCall(
    sessionId: string,
    worker: Worker,
    message: WorkerToolCallMessage,
  ): Promise<void> {
    const startedAt = this.#now();
    this.#store.updateSession(
      sessionId,
      { toolActive: true, providerActive: false },
      startedAt,
    );
    this.#emit(
      this.#store.appendEvent(
        sessionId,
        "tool.called",
        {
          callId: message.callId,
          toolName: message.name,
          arguments: message.arguments,
        },
        startedAt,
      ),
    );
    const session = this.#store.sessionById(sessionId);
    const ledger = {
      recordIntent: (intent: MutationIntent): void => {
        const current = this.#store.sessionById(sessionId);
        this.#store.updateSession(
          sessionId,
          { pendingMutationCount: current.pendingMutationCount + 1 },
          this.#now(),
        );
        const intentPayload = {
          ...intent,
          toolCallId: message.callId,
          toolName: message.name,
        };
        this.#emit(
          this.#store.appendEvent(
            sessionId,
            "mutation.intent",
            {
              ...intentPayload,
              intentDigest: sha256(intentPayload),
            },
            this.#now(),
          ),
        );
      },
      recordApplied: (intent: MutationIntent): void => {
        const current = this.#store.sessionById(sessionId);
        this.#emit(
          this.#store.appendEvent(
            sessionId,
            "mutation.applied",
            { mutationId: intent.mutationId },
            this.#now(),
          ),
        );
        this.#store.updateSession(
          sessionId,
          { pendingMutationCount: Math.max(0, current.pendingMutationCount - 1) },
          this.#now(),
        );
      },
      afterIntent: async (intent: MutationIntent): Promise<void> => {
        await this.#toolHooks?.afterMutationIntent?.({
          ...intent,
          sessionId,
        });
      },
    };
    const broker = new TrackedFileToolBroker(
      session.worktreePath,
      session.baseCommit,
      ledger,
    );
    try {
      const result = await broker.execute(message.name, message.arguments);
      const completedAt = this.#now();
      this.#store.updateSession(
        sessionId,
        { toolActive: false, providerActive: true },
        completedAt,
      );
      this.#emit(
        this.#store.appendEvent(
          sessionId,
          "tool.result",
          {
            callId: message.callId,
            toolName: message.name,
            result,
          },
          completedAt,
        ),
      );
      worker.postMessage({
        type: "tool_result",
        requestId: message.requestId,
        ok: true,
        result,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const changes = this.#store.changes(session.executionId);
      if (changes.pendingMutationCount > 0) {
        this.#clearDeadline(sessionId);
        this.#store.updateSession(
          sessionId,
          {
            state: "UNCERTAIN_SIDE_EFFECT",
            workerState: "TERMINATING",
            providerActive: false,
            toolActive: false,
            isAgentRunning: false,
            pendingMutationCount: changes.pendingMutationCount,
            error: detail,
          },
          this.#now(),
        );
      } else {
        this.#store.updateSession(
          sessionId,
          { toolActive: false, providerActive: true },
          this.#now(),
        );
      }
      this.#emit(
        this.#store.appendEvent(
          sessionId,
          "tool.error",
          { callId: message.callId, toolName: message.name, message: detail },
          this.#now(),
        ),
      );
      worker.postMessage({
        type: "tool_result",
        requestId: message.requestId,
        ok: false,
        error: detail,
      });
      if (changes.pendingMutationCount > 0) {
        await worker.terminate();
        this.#workers.delete(sessionId);
        this.#store.updateSession(
          sessionId,
          { workerState: "TERMINATED" },
          this.#now(),
        );
      }
    }
  }

  #failSession(sessionId: string, message: string): void {
    const session = this.#store.sessionById(sessionId);
    if (
      session.state === "STOPPED" ||
      session.state === "CANCELLED" ||
      session.state === "UNCERTAIN_SIDE_EFFECT"
    ) {
      return;
    }
    this.#clearDeadline(sessionId);
    const occurredAt = this.#now();
    this.#store.updateSession(
      sessionId,
      {
        state: "FAILED",
        workerState: "TERMINATED",
        providerActive: false,
        toolActive: false,
        isAgentRunning: false,
        error: message,
      },
      occurredAt,
    );
    this.#emit(
      this.#store.appendEvent(
        sessionId,
        "provider.error",
        { message },
        occurredAt,
      ),
    );
  }

  #emit(event: LocalRuntimeEvent): void {
    for (const entry of this.#subscriptions.get(event.sessionId) ?? []) {
      if (event.sequence <= entry.sequence) continue;
      entry.sequence = event.sequence;
      entry.listener(event);
    }
  }

  #scheduleDeadline(sessionId: string): void {
    this.#clearDeadline(sessionId);
    const session = this.#store.sessionById(sessionId);
    const remaining = Math.max(0, Date.parse(session.deadlineAt) - Date.now());
    const timer = setTimeout(() => {
      this.#deadlineTimers.delete(sessionId);
      if (this.#closed) return;
      void this.#actors.run(sessionId, async () => {
        if (this.#closed) return;
        const current = this.#store.sessionById(sessionId);
        if (current.state !== "RUNNING") return;
        this.#failSession(sessionId, "Execution deadline exceeded.");
        const worker = this.#workers.get(sessionId);
        if (worker !== undefined) {
          await worker.terminate();
          this.#workers.delete(sessionId);
        }
      });
    }, Math.min(remaining, 2_147_483_647));
    timer.unref();
    this.#deadlineTimers.set(sessionId, timer);
  }

  #clearDeadline(sessionId: string): void {
    const timer = this.#deadlineTimers.get(sessionId);
    if (timer !== undefined) clearTimeout(timer);
    this.#deadlineTimers.delete(sessionId);
  }

  #validatePrepare(input: LocalRuntimePrepareInput): void {
    assertNonEmpty(input.operationId, "operationId");
    assertNonEmpty(input.requestDigest, "requestDigest");
    assertNonEmpty(input.jobId, "jobId");
    assertNonEmpty(input.promptDigest, "promptDigest");
    assertNonEmpty(input.runtimeDigest, "runtimeDigest");
    assertNonEmpty(input.worktreePath, "worktreePath");
    assertNonEmpty(input.baseCommit, "baseCommit");
    assertNonEmpty(input.scenarioId, "scenarioId");
    if (
      input.deadlineAt !== undefined &&
      !Number.isFinite(Date.parse(input.deadlineAt))
    ) {
      throw new LocalAgentValidationError("deadlineAt must be an RFC 3339 timestamp.");
    }
  }

  #validateMutation(input: LocalRuntimeStartInput | LocalRuntimeCancelInput | LocalRuntimeStopInput): void {
    assertNonEmpty(input.operationId, "operationId");
    assertNonEmpty(input.requestDigest, "requestDigest");
    assertNonEmpty(input.sessionId, "sessionId");
    assertRevision(input.expectedRevision, "expectedRevision");
    assertNonEmpty(input.expectedTurnId, "expectedTurnId");
  }

  #assertOpen(): void {
    if (this.#closed) throw new LocalAgentClosedError();
  }
}
