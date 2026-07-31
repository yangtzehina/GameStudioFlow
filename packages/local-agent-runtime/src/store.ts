import { DatabaseSync } from "node:sqlite";

import {
  canonicalJson as protocolCanonicalJson,
  sha256Digest,
  type Sha256Digest,
} from "@gamestudioflow/protocol";

import {
  LocalAgentConflictError,
  LocalAgentIntegrityError,
  LocalAgentValidationError,
} from "./errors.js";
import type {
  JsonObject,
  JsonValue,
  LocalExecutionSnapshot,
  LocalRuntimeChangedFile,
  LocalRuntimeChangeSnapshot,
  LocalRuntimeEvent,
  LocalRuntimeMessage,
  LocalSessionState,
  LocalWorkerState,
  ScriptedProviderStep,
  ScriptedToolName,
} from "./internal-types.js";

type SqlValue = bigint | number | string | null;
type SqlRow = Record<string, SqlValue>;

interface StoredSession {
  readonly jobId: string;
  readonly sessionId: string;
  readonly executionId: string;
  readonly turnId: string;
  readonly state: LocalSessionState;
  readonly revision: number;
  readonly acceptedPromptCount: 0 | 1;
  readonly prompt: string;
  readonly promptDigest: string;
  readonly runtimeDigest: string;
  readonly worktreePath: string;
  readonly baseCommit: string;
  readonly scenarioId: string;
  readonly deadlineAt: string;
  readonly script: readonly ScriptedProviderStep[];
  readonly workerState: LocalWorkerState;
  readonly providerActive: boolean;
  readonly toolActive: boolean;
  readonly pendingMutationCount: number;
  readonly isAgentRunning: boolean;
  readonly resultText: string;
  readonly error: string | null;
  readonly stopIrreversible: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly stoppedAt: string | null;
}

export interface StoredCommandReceipt {
  readonly operationId: string;
  readonly kind: string;
  readonly requestDigest: string;
  readonly executionId: string | null;
  readonly receipt: JsonObject;
}

export interface CreateSessionInput {
  readonly operationId: string;
  readonly requestDigest: string;
  readonly jobId: string;
  readonly sessionId: string;
  readonly executionId: string;
  readonly turnId: string;
  readonly promptDigest: string;
  readonly runtimeDigest: string;
  readonly worktreePath: string;
  readonly baseCommit: string;
  readonly scenarioId: string;
  readonly deadlineAt: string;
  readonly script: readonly ScriptedProviderStep[];
  readonly createdAt: string;
  readonly receipt: JsonObject;
}

export interface CommandInput {
  readonly operationId: string;
  readonly requestDigest: string;
  readonly kind: string;
  readonly executionId: string;
}

const GENESIS_DIGEST = `sha256:${"0".repeat(64)}`;

export function canonicalJson(value: unknown): string {
  return protocolCanonicalJson(value);
}

export function sha256(value: unknown | string | Uint8Array): Sha256Digest {
  return sha256Digest(value);
}

function text(row: SqlRow, key: string): string {
  const value = row[key];
  if (typeof value !== "string") {
    throw new LocalAgentIntegrityError(`Stored ${key} is not text.`);
  }
  return value;
}

function nullableText(row: SqlRow, key: string): string | null {
  const value = row[key];
  if (value === null) return null;
  if (typeof value !== "string") {
    throw new LocalAgentIntegrityError(`Stored ${key} is not nullable text.`);
  }
  return value;
}

function integer(row: SqlRow, key: string): number {
  const value = row[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new LocalAgentIntegrityError(`Stored ${key} is not an integer.`);
  }
  return value;
}

function bool(row: SqlRow, key: string): boolean {
  const value = integer(row, key);
  if (value !== 0 && value !== 1) {
    throw new LocalAgentIntegrityError(`Stored ${key} is not boolean.`);
  }
  return value === 1;
}

function parseJson<T>(row: SqlRow, key: string): T {
  try {
    return JSON.parse(text(row, key)) as T;
  } catch (error) {
    throw new LocalAgentIntegrityError(`Stored ${key} is invalid JSON.`, {
      cause: error,
    });
  }
}

function asSessionState(value: string): LocalSessionState {
  const states: readonly LocalSessionState[] = [
    "PREPARED",
    "RUNNING",
    "IDLE",
    "STOPPING",
    "STOPPED",
    "CANCELLED",
    "FAILED",
    "UNCERTAIN_SIDE_EFFECT",
  ];
  if (!states.includes(value as LocalSessionState)) {
    throw new LocalAgentIntegrityError(`Unknown stored session state: ${value}`);
  }
  return value as LocalSessionState;
}

function asWorkerState(value: string): LocalWorkerState {
  const states: readonly LocalWorkerState[] = [
    "NOT_STARTED",
    "STARTING",
    "RUNNING",
    "TERMINATING",
    "TERMINATED",
    "LOST",
  ];
  if (!states.includes(value as LocalWorkerState)) {
    throw new LocalAgentIntegrityError(`Unknown stored worker state: ${value}`);
  }
  return value as LocalWorkerState;
}

export class LocalRuntimeStore {
  readonly #db: DatabaseSync;

  constructor(filename: string) {
    this.#db = new DatabaseSync(filename);
    this.#db.exec("PRAGMA foreign_keys = ON");
    this.#db.exec("PRAGMA busy_timeout = 5000");
    if (filename !== ":memory:") this.#db.exec("PRAGMA journal_mode = WAL");
    this.#migrate();
    this.#verifyAllJournals();
    this.#recoverInterruptedSessions(new Date().toISOString());
  }

  close(): void {
    this.#db.close();
  }

  findCommand(operationId: string): StoredCommandReceipt | undefined {
    const row = this.#db
      .prepare(`
        SELECT operation_id, kind, request_digest, execution_id, receipt_json
        FROM commands WHERE operation_id = ?
      `)
      .get(operationId) as SqlRow | undefined;
    if (row === undefined) return undefined;
    return {
      operationId: text(row, "operation_id"),
      kind: text(row, "kind"),
      requestDigest: text(row, "request_digest"),
      executionId: nullableText(row, "execution_id"),
      receipt: parseJson<JsonObject>(row, "receipt_json"),
    };
  }

  createSession(input: CreateSessionInput): {
    readonly receipt: JsonObject;
    readonly duplicate: boolean;
    readonly event?: LocalRuntimeEvent;
  } {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.findCommand(input.operationId);
      if (existing !== undefined) {
        this.#assertMatchingCommand(existing, "prepare", input.requestDigest);
        this.#db.exec("COMMIT");
        return { receipt: existing.receipt, duplicate: true };
      }
      this.#db
        .prepare(`
          INSERT INTO sessions (
            job_id, session_id, execution_id, turn_id, state, revision,
            accepted_prompt_count, prompt, prompt_digest, runtime_digest,
            worktree_path, base_commit, scenario_id, script_json, deadline_at,
            worker_state, provider_active, tool_active,
            pending_mutation_count, is_agent_running, result_text, error,
            stop_irreversible, created_at, updated_at, stopped_at
          ) VALUES (?, ?, ?, ?, 'PREPARED', 1, 0, '', ?, ?, ?, ?, ?, ?, ?,
            'NOT_STARTED', 0, 0, 0, 0, '', NULL, 0, ?, ?, NULL)
        `)
        .run(
          input.jobId,
          input.sessionId,
          input.executionId,
          input.turnId,
          input.promptDigest,
          input.runtimeDigest,
          input.worktreePath,
          input.baseCommit,
          input.scenarioId,
          canonicalJson(input.script),
          input.deadlineAt,
          input.createdAt,
          input.createdAt,
        );
      const event = this.#appendEventInternal(
        input.sessionId,
        "session.prepared",
        {
          executionId: input.executionId,
          turnId: input.turnId,
          acceptedPromptCount: 0,
        },
        input.createdAt,
      );
      this.#insertCommand(
        input.operationId,
        "prepare",
        input.requestDigest,
        input.executionId,
        input.receipt,
        input.createdAt,
      );
      this.#db.exec("COMMIT");
      return { receipt: input.receipt, duplicate: false, event };
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  runCommand<T extends JsonObject>(
    input: CommandInput,
    occurredAt: string,
    mutate: (session: StoredSession) => T,
  ): { readonly receipt: T; readonly duplicate: boolean } {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.findCommand(input.operationId);
      if (existing !== undefined) {
        this.#assertMatchingCommand(
          existing,
          input.kind,
          input.requestDigest,
          input.executionId,
        );
        this.#db.exec("COMMIT");
        return { receipt: existing.receipt as T, duplicate: true };
      }
      const session = this.sessionByExecution(input.executionId);
      const receipt = mutate(session);
      this.#insertCommand(
        input.operationId,
        input.kind,
        input.requestDigest,
        input.executionId,
        receipt,
        occurredAt,
      );
      this.#db.exec("COMMIT");
      return { receipt, duplicate: false };
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  updateCommandReceipt(operationId: string, receipt: JsonObject): void {
    const result = this.#db
      .prepare("UPDATE commands SET receipt_json = ? WHERE operation_id = ?")
      .run(canonicalJson(receipt), operationId);
    if (Number(result.changes) !== 1) {
      throw new LocalAgentIntegrityError(
        `Cannot update missing command receipt: ${operationId}`,
      );
    }
  }

  sessionByExecution(executionId: string): StoredSession {
    const row = this.#db
      .prepare("SELECT * FROM sessions WHERE execution_id = ?")
      .get(executionId) as SqlRow | undefined;
    if (row === undefined) {
      throw new LocalAgentValidationError(`Unknown execution: ${executionId}`);
    }
    return this.#session(row);
  }

  sessionById(sessionId: string): StoredSession {
    const row = this.#db
      .prepare("SELECT * FROM sessions WHERE session_id = ?")
      .get(sessionId) as SqlRow | undefined;
    if (row === undefined) {
      throw new LocalAgentValidationError(`Unknown session: ${sessionId}`);
    }
    return this.#session(row);
  }

  updateSession(
    sessionId: string,
    patch: Readonly<Partial<{
      state: LocalSessionState;
      workerState: LocalWorkerState;
      providerActive: boolean;
      toolActive: boolean;
      pendingMutationCount: number;
      isAgentRunning: boolean;
      resultText: string;
      error: string | null;
      stopIrreversible: boolean;
      stoppedAt: string | null;
    }>>,
    updatedAt: string,
  ): StoredSession {
    const assignments: string[] = ["revision = revision + 1", "updated_at = ?"];
    const values: SqlValue[] = [updatedAt];
    const columns: Readonly<Record<keyof typeof patch, string>> = {
      state: "state",
      workerState: "worker_state",
      providerActive: "provider_active",
      toolActive: "tool_active",
      pendingMutationCount: "pending_mutation_count",
      isAgentRunning: "is_agent_running",
      resultText: "result_text",
      error: "error",
      stopIrreversible: "stop_irreversible",
      stoppedAt: "stopped_at",
    };
    for (const [key, raw] of Object.entries(patch) as [keyof typeof patch, unknown][]) {
      assignments.push(`${columns[key]} = ?`);
      values.push(typeof raw === "boolean" ? (raw ? 1 : 0) : (raw as SqlValue));
    }
    values.push(sessionId);
    const result = this.#db
      .prepare(`UPDATE sessions SET ${assignments.join(", ")} WHERE session_id = ?`)
      .run(...values);
    if (Number(result.changes) !== 1) {
      throw new LocalAgentValidationError(`Unknown session: ${sessionId}`);
    }
    return this.sessionById(sessionId);
  }

  acceptPromptAndStart(
    sessionId: string,
    prompt: string,
    updatedAt: string,
  ): StoredSession {
    const result = this.#db
      .prepare(`
        UPDATE sessions SET
          prompt = ?, accepted_prompt_count = 1, state = 'RUNNING',
          worker_state = 'STARTING', provider_active = 1,
          is_agent_running = 1, revision = revision + 1, updated_at = ?
        WHERE session_id = ? AND state = 'PREPARED'
          AND accepted_prompt_count = 0
      `)
      .run(prompt, updatedAt, sessionId);
    if (Number(result.changes) !== 1) {
      throw new LocalAgentConflictError(
        "Execution cannot accept another prompt or is not PREPARED.",
      );
    }
    return this.sessionById(sessionId);
  }

  appendEvent(
    sessionId: string,
    type: string,
    payload: JsonObject,
    occurredAt: string,
  ): LocalRuntimeEvent {
    return this.#appendEventInternal(sessionId, type, payload, occurredAt);
  }

  events(sessionId: string, afterSequence = 0): readonly LocalRuntimeEvent[] {
    const rows = this.#db
      .prepare(`
        SELECT session_id, sequence, type, payload_json, occurred_at,
               previous_digest, digest
        FROM events
        WHERE session_id = ? AND sequence > ?
        ORDER BY sequence
      `)
      .all(sessionId, afterSequence) as SqlRow[];
    return rows.map((row) => this.#event(row));
  }

  snapshot(executionId: string): LocalExecutionSnapshot {
    const session = this.sessionByExecution(executionId);
    const events = this.events(session.sessionId);
    const messages: LocalRuntimeMessage[] = [];
    for (const event of events) {
      if (event.type === "assistant.text") {
        const textValue = event.payload.text;
        if (typeof textValue === "string") {
          messages.push({
            role: "assistant",
            kind: "text",
            text: textValue,
            sequence: event.sequence,
            createdAt: event.occurredAt,
          });
        }
      } else if (event.type === "tool.called") {
        const callId = event.payload.callId;
        const toolName = event.payload.toolName;
        if (typeof callId === "string" && typeof toolName === "string") {
          messages.push({
            role: "assistant",
            kind: "tool_call",
            text: canonicalJson(event.payload.arguments ?? {}),
            callId,
            toolName: toolName as ScriptedToolName,
            sequence: event.sequence,
            createdAt: event.occurredAt,
          });
        }
      } else if (event.type === "tool.result") {
        const result = event.payload.result;
        const callId = event.payload.callId;
        const toolName = event.payload.toolName;
        if (
          typeof result === "string" &&
          typeof callId === "string" &&
          typeof toolName === "string"
        ) {
          messages.push({
            role: "tool",
            kind: "tool_result",
            text: result,
            callId,
            toolName: toolName as ScriptedToolName,
            sequence: event.sequence,
            createdAt: event.occurredAt,
          });
        }
      } else if (event.type === "provider.error") {
        const message = event.payload.message;
        if (typeof message === "string") {
          messages.push({
            role: "assistant",
            kind: "error",
            text: message,
            sequence: event.sequence,
            createdAt: event.occurredAt,
          });
        }
      }
    }
    const last = events.at(-1);
    return {
      jobId: session.jobId,
      sessionId: session.sessionId,
      executionId: session.executionId,
      turnId: session.turnId,
      state: session.state,
      revision: session.revision,
      acceptedPromptCount: session.acceptedPromptCount,
      worktreePath: session.worktreePath,
      baseCommit: session.baseCommit,
      promptDigest: session.promptDigest,
      prompt: session.prompt,
      runtimeDigest: session.runtimeDigest,
      providerActive: session.providerActive,
      toolActive: session.toolActive,
      pendingMutationCount: session.pendingMutationCount,
      isAgentRunning: session.isAgentRunning,
      workerState: session.workerState,
      resumable: false,
      resultText: session.resultText,
      error: session.error,
      journalHead: last?.digest ?? null,
      journalLength: events.length,
      messages,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      stoppedAt: session.stoppedAt,
    };
  }

  changes(executionId: string): LocalRuntimeChangeSnapshot {
    const session = this.sessionByExecution(executionId);
    const events = this.events(session.sessionId);
    const pending = new Map<string, JsonObject>();
    const files = new Map<
      string,
      { beforeDigest: string; afterDigest: string; mutationIds: string[] }
    >();
    for (const event of events) {
      const mutationId = event.payload.mutationId;
      if (typeof mutationId !== "string") continue;
      if (event.type === "mutation.intent") {
        pending.set(mutationId, event.payload);
      } else if (event.type === "mutation.applied") {
        const intent = pending.get(mutationId);
        if (intent === undefined) {
          throw new LocalAgentIntegrityError(
            `Mutation ${mutationId} was applied without an intent.`,
          );
        }
        const path = intent.path;
        const beforeDigest = intent.beforeDigest;
        const afterDigest = intent.afterDigest;
        if (
          typeof path !== "string" ||
          typeof beforeDigest !== "string" ||
          typeof afterDigest !== "string"
        ) {
          throw new LocalAgentIntegrityError(
            `Mutation ${mutationId} has an invalid ledger payload.`,
          );
        }
        const previous = files.get(path);
        files.set(path, {
          beforeDigest: previous?.beforeDigest ?? beforeDigest,
          afterDigest,
          mutationIds: [...(previous?.mutationIds ?? []), mutationId],
        });
        pending.delete(mutationId);
      }
    }
    const changedFiles: LocalRuntimeChangedFile[] = [...files]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([path, value]) => ({ path, ...value }));
    const digest = sha256(changedFiles);
    return {
      sessionId: session.sessionId,
      baseCommit: session.baseCommit,
      complete:
        pending.size === 0 &&
        session.state !== "UNCERTAIN_SIDE_EFFECT",
      truncated: false,
      pendingMutationCount: pending.size,
      files: changedFiles,
      digest,
    };
  }

  assertCondition(
    session: StoredSession,
    expectedRevision: number,
    expectedTurnId: string,
  ): void {
    if (session.revision !== expectedRevision) {
      throw new LocalAgentConflictError(
        `Execution revision conflict: expected ${expectedRevision}, got ${session.revision}.`,
      );
    }
    if (session.turnId !== expectedTurnId) {
      throw new LocalAgentConflictError(
        `Execution turn conflict: expected ${expectedTurnId}, got ${session.turnId}.`,
      );
    }
  }

  #appendEventInternal(
    sessionId: string,
    type: string,
    payload: JsonObject,
    occurredAt: string,
  ): LocalRuntimeEvent {
    const previous = this.#db
      .prepare(`
        SELECT sequence, digest FROM events
        WHERE session_id = ? ORDER BY sequence DESC LIMIT 1
      `)
      .get(sessionId) as SqlRow | undefined;
    const sequence = (previous === undefined ? 0 : integer(previous, "sequence")) + 1;
    const previousDigest = previous === undefined ? null : text(previous, "digest");
    const digest = this.#eventDigest(
      sessionId,
      sequence,
      type,
      payload,
      occurredAt,
      previousDigest,
    );
    this.#db
      .prepare(`
        INSERT INTO events (
          session_id, sequence, type, payload_json, occurred_at,
          previous_digest, digest
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        sessionId,
        sequence,
        type,
        canonicalJson(payload),
        occurredAt,
        previousDigest,
        digest,
      );
    return {
      sessionId,
      sequence,
      type,
      payload,
      occurredAt,
      previousDigest,
      digest,
    };
  }

  #event(row: SqlRow): LocalRuntimeEvent {
    return {
      sessionId: text(row, "session_id"),
      sequence: integer(row, "sequence"),
      type: text(row, "type"),
      payload: parseJson<JsonObject>(row, "payload_json"),
      occurredAt: text(row, "occurred_at"),
      previousDigest: nullableText(row, "previous_digest"),
      digest: text(row, "digest"),
    };
  }

  #eventDigest(
    sessionId: string,
    sequence: number,
    type: string,
    payload: JsonObject,
    occurredAt: string,
    previousDigest: string | null,
  ): string {
    return sha256(
      canonicalJson({
        sessionId,
        sequence,
        type,
        payload,
        occurredAt,
        previousDigest: previousDigest ?? GENESIS_DIGEST,
      }),
    );
  }

  #session(row: SqlRow): StoredSession {
    const acceptedPromptCount = integer(row, "accepted_prompt_count");
    if (acceptedPromptCount !== 0 && acceptedPromptCount !== 1) {
      throw new LocalAgentIntegrityError(
        `Session prompt count must be zero or one, got ${acceptedPromptCount}.`,
      );
    }
    return {
      jobId: text(row, "job_id"),
      sessionId: text(row, "session_id"),
      executionId: text(row, "execution_id"),
      turnId: text(row, "turn_id"),
      state: asSessionState(text(row, "state")),
      revision: integer(row, "revision"),
      acceptedPromptCount,
      prompt: text(row, "prompt"),
      promptDigest: text(row, "prompt_digest"),
      runtimeDigest: text(row, "runtime_digest"),
      worktreePath: text(row, "worktree_path"),
      baseCommit: text(row, "base_commit"),
      scenarioId: text(row, "scenario_id"),
      deadlineAt: text(row, "deadline_at"),
      script: parseJson<readonly ScriptedProviderStep[]>(row, "script_json"),
      workerState: asWorkerState(text(row, "worker_state")),
      providerActive: bool(row, "provider_active"),
      toolActive: bool(row, "tool_active"),
      pendingMutationCount: integer(row, "pending_mutation_count"),
      isAgentRunning: bool(row, "is_agent_running"),
      resultText: text(row, "result_text"),
      error: nullableText(row, "error"),
      stopIrreversible: bool(row, "stop_irreversible"),
      createdAt: text(row, "created_at"),
      updatedAt: text(row, "updated_at"),
      stoppedAt: nullableText(row, "stopped_at"),
    };
  }

  #insertCommand(
    operationId: string,
    kind: string,
    requestDigest: string,
    executionId: string | null,
    receipt: JsonObject,
    createdAt: string,
  ): void {
    this.#db
      .prepare(`
        INSERT INTO commands (
          operation_id, kind, request_digest, execution_id, receipt_json,
          created_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(
        operationId,
        kind,
        requestDigest,
        executionId,
        canonicalJson(receipt),
        createdAt,
      );
  }

  #assertMatchingCommand(
    existing: StoredCommandReceipt,
    kind: string,
    requestDigest: string,
    executionId?: string,
  ): void {
    if (
      existing.kind !== kind ||
      existing.requestDigest !== requestDigest ||
      (executionId !== undefined && existing.executionId !== executionId)
    ) {
      throw new LocalAgentConflictError(
        `Operation id ${existing.operationId} was reused for a different request.`,
      );
    }
  }

  #verifyAllJournals(): void {
    const sessions = this.#db
      .prepare("SELECT session_id FROM sessions ORDER BY session_id")
      .all() as SqlRow[];
    for (const row of sessions) {
      const sessionId = text(row, "session_id");
      let expectedSequence = 1;
      let previousDigest: string | null = null;
      for (const event of this.events(sessionId)) {
        if (
          event.sequence !== expectedSequence ||
          event.previousDigest !== previousDigest ||
          event.digest !==
            this.#eventDigest(
              event.sessionId,
              event.sequence,
              event.type,
              event.payload,
              event.occurredAt,
              event.previousDigest,
            )
        ) {
          throw new LocalAgentIntegrityError(
            `Journal digest chain is invalid for session ${sessionId}.`,
          );
        }
        expectedSequence += 1;
        previousDigest = event.digest;
      }
    }
  }

  #recoverInterruptedSessions(recoveredAt: string): void {
    const rows = this.#db.prepare("SELECT * FROM sessions").all() as SqlRow[];
    for (const row of rows) {
      const session = this.#session(row);
      const changes = this.changes(session.executionId);
      if (changes.pendingMutationCount > 0) {
        this.updateSession(
          session.sessionId,
          {
            state: "UNCERTAIN_SIDE_EFFECT",
            workerState: "LOST",
            providerActive: false,
            toolActive: false,
            isAgentRunning: false,
            pendingMutationCount: changes.pendingMutationCount,
            error: "Runtime restarted with an unapplied mutation intent.",
          },
          recoveredAt,
        );
        this.appendEvent(
          session.sessionId,
          "session.recovered_uncertain",
          { pendingMutationCount: changes.pendingMutationCount },
          recoveredAt,
        );
      } else if (session.stopIrreversible && session.state !== "STOPPED") {
        this.updateSession(
          session.sessionId,
          {
            state: "STOPPED",
            workerState: "TERMINATED",
            providerActive: false,
            toolActive: false,
            isAgentRunning: false,
            stoppedAt: recoveredAt,
          },
          recoveredAt,
        );
        this.appendEvent(
          session.sessionId,
          "session.stop_recovered",
          {},
          recoveredAt,
        );
      } else if (
        session.state === "RUNNING" ||
        session.state === "STOPPING"
      ) {
        this.updateSession(
          session.sessionId,
          {
            state: "FAILED",
            workerState: "LOST",
            providerActive: false,
            toolActive: false,
            isAgentRunning: false,
            error: "Runtime restarted while the worker was active; resume is disabled.",
          },
          recoveredAt,
        );
        this.appendEvent(
          session.sessionId,
          "worker.lost",
          { resumable: false },
          recoveredAt,
        );
      }
    }
  }

  #migrate(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        job_id TEXT NOT NULL,
        session_id TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL UNIQUE,
        turn_id TEXT NOT NULL UNIQUE,
        state TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        accepted_prompt_count INTEGER NOT NULL CHECK (accepted_prompt_count IN (0, 1)),
        prompt TEXT NOT NULL,
        prompt_digest TEXT NOT NULL,
        runtime_digest TEXT NOT NULL,
        worktree_path TEXT NOT NULL,
        base_commit TEXT NOT NULL,
        scenario_id TEXT NOT NULL,
        script_json TEXT NOT NULL,
        deadline_at TEXT NOT NULL,
        worker_state TEXT NOT NULL,
        provider_active INTEGER NOT NULL CHECK (provider_active IN (0, 1)),
        tool_active INTEGER NOT NULL CHECK (tool_active IN (0, 1)),
        pending_mutation_count INTEGER NOT NULL CHECK (pending_mutation_count >= 0),
        is_agent_running INTEGER NOT NULL CHECK (is_agent_running IN (0, 1)),
        result_text TEXT NOT NULL,
        error TEXT,
        stop_irreversible INTEGER NOT NULL CHECK (stop_irreversible IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        stopped_at TEXT
      );

      CREATE TABLE IF NOT EXISTS commands (
        operation_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        request_digest TEXT NOT NULL,
        execution_id TEXT,
        receipt_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (execution_id) REFERENCES sessions(execution_id)
      );

      CREATE TABLE IF NOT EXISTS events (
        session_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        previous_digest TEXT,
        digest TEXT NOT NULL UNIQUE,
        PRIMARY KEY (session_id, sequence),
        FOREIGN KEY (session_id) REFERENCES sessions(session_id) ON DELETE RESTRICT
      );
    `);
  }
}
