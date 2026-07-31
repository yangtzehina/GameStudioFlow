import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import {
  assertValidContextManifest,
  canonicalJson,
  evidenceSetDigest,
  isSha256Digest,
  PROTOCOL_VERSION,
  sha256Digest,
  type AgentRef,
  type Approval,
  type ApprovalActor,
  type BaseContextRef,
  type ContentRef,
  type ContextManifest,
  type ContextSnapshot,
  type EvidenceProducer,
  type EvidenceRecord,
  type JsonValue,
  type OutputEnvelope,
  type PromotionDecision as ProtocolPromotionDecision,
  type RunEnvelope,
  type Sha256Digest,
} from "@gamestudioflow/protocol";

export type ContentArtifact = ContentRef;

export interface RecordOutputInput {
  basedOn: {
    revision: number;
    digest: string;
  };
  artifact: ContentArtifact;
  artifactBytes: string | Uint8Array;
  outputId?: string;
  producedAt?: string;
  agentSessionId?: string;
  agentTurnId?: string;
  summary?: string;
  metadata?: Readonly<Record<string, JsonValue>>;
  /**
   * Local collection deadline. This is combined with a bound execution's
   * persisted deadline, and the earlier timestamp wins.
   */
  notAfter?: string;
}

export class OutputDeadlineExceededError extends Error {
  readonly runId: string;
  readonly deadline: string;

  constructor(runId: string, deadline: string) {
    super(`Output recording deadline has expired for run ${runId}.`);
    this.name = "OutputDeadlineExceededError";
    this.runId = runId;
    this.deadline = deadline;
  }
}

export interface RecordEvidenceInput {
  kind: string;
  passed: boolean;
  uri: string;
  content: string | Uint8Array;
  digest?: string;
  subjectDigest?: string;
  producer: EvidenceProducer;
  producedAt?: string;
  metadata?: Readonly<Record<string, JsonValue>>;
}

export interface ApprovalReceipt {
  record: Approval;
  digest: Sha256Digest;
}

export interface RecordedEvidence {
  record: EvidenceRecord;
  evidenceSetDigest: Sha256Digest;
}

export interface StartRunOnceReceipt {
  readonly run: RunEnvelope;
  readonly duplicate: boolean;
}

export type RunExecutionState =
  | "CREATED"
  | "STARTING"
  | "RUNNING"
  | "CANDIDATE_READY"
  | "FAILED"
  | "CANCELLED";

export type TerminalRunExecutionState = Extract<
  RunExecutionState,
  "FAILED" | "CANCELLED"
>;

export interface RunExecutionWorktree {
  readonly worktreeId?: string;
  readonly repositoryId?: string;
  readonly path?: string;
  readonly branch?: string;
}

export interface BindExecutionInput {
  readonly adapterId: string;
  readonly externalTaskId: string;
  readonly externalSessionId: string;
  readonly externalTurnId?: string;
  readonly externalPromptDigest?: Sha256Digest;
  readonly externalRuntimeDigest?: Sha256Digest;
  readonly context: BaseContextRef;
  readonly externalExecutionId?: string;
  readonly worktrees?: readonly RunExecutionWorktree[];
  readonly deadlineAt?: string;
  readonly metadata?: Readonly<Record<string, JsonValue>>;
}

export interface ObserveExecutionInput {
  readonly adapterId: string;
  readonly eventKey: string;
  readonly eventType: string;
  readonly externalTaskId: string;
  readonly externalSessionId: string;
  readonly state: RunExecutionState;
  /**
   * Authoritative timestamp from the external session snapshot. The inbox can
   * accept observations out of order, but an older timestamp cannot roll the
   * execution projection backwards.
   */
  readonly sourceUpdatedAt: string;
  readonly payload: JsonValue;
  readonly externalExecutionId?: string;
  readonly worktrees?: readonly RunExecutionWorktree[];
}

export interface TerminalizeExecutionInput {
  readonly state: TerminalRunExecutionState;
  readonly reason: string;
}

export interface PinExecutionTurnInput {
  readonly adapterId: string;
  readonly externalTaskId: string;
  readonly externalSessionId: string;
  readonly externalTurnId: string;
  readonly externalPromptDigest: Sha256Digest;
  readonly externalRuntimeDigest: Sha256Digest;
}

export interface RunExecution {
  readonly runId: string;
  readonly adapterId: string;
  readonly externalTaskId: string;
  readonly externalSessionId: string;
  readonly externalTurnId?: string;
  readonly externalPromptDigest?: Sha256Digest;
  readonly externalRuntimeDigest?: Sha256Digest;
  readonly externalExecutionId?: string;
  readonly state: RunExecutionState;
  readonly context: BaseContextRef;
  readonly worktrees: readonly RunExecutionWorktree[];
  readonly deadlineAt?: string;
  readonly sourceUpdatedAt?: string;
  readonly terminalReason?: string;
  readonly metadata?: Readonly<Record<string, JsonValue>>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ObserveExecutionReceipt {
  readonly duplicate: boolean;
  readonly ignoredAsStale: boolean;
  readonly execution: RunExecution;
}

export type PromotionDecision = ProtocolPromotionDecision;

export interface ProposalState {
  proposalId: string;
  desiredContext: {
    revision: number;
    digest: Sha256Digest;
    manifest: ContextManifest;
  };
  currentResult: null | {
    runId: string;
    digest: Sha256Digest;
    contextRevision: number;
    contextDigest: Sha256Digest;
    isStale: boolean;
  };
  resultGeneration: number;
}

type SqlRow = Record<string, unknown>;

function text(row: SqlRow, key: string): string {
  return String(row[key]);
}

function number(row: SqlRow, key: string): number {
  return Number(row[key]);
}

function optionalText(row: SqlRow, key: string): string | null {
  return row[key] === null || row[key] === undefined
    ? null
    : String(row[key]);
}

function optionalNumber(row: SqlRow, key: string): number | null {
  return row[key] === null || row[key] === undefined
    ? null
    : Number(row[key]);
}

function digestText(row: SqlRow, key: string): Sha256Digest {
  const value = text(row, key);
  if (!isSha256Digest(value)) {
    throw new Error(`Corrupt digest in ${key}.`);
  }
  return value;
}

function optionalDigest(row: SqlRow, key: string): Sha256Digest | null {
  const value = optionalText(row, key);
  if (value === null) return null;
  if (!isSha256Digest(value)) {
    throw new Error(`Corrupt digest in ${key}.`);
  }
  return value;
}

function assertNonEmpty(value: unknown, name: string): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${name} must be a non-empty string.`);
  }
}

function assertPositiveSafeInteger(value: unknown, name: string): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) {
    throw new Error(`${name} must be a positive safe integer.`);
  }
}

function assertDigest(value: unknown, name: string): asserts value is Sha256Digest {
  if (typeof value !== "string" || !isSha256Digest(value)) {
    throw new Error(`${name} must be a lowercase SHA-256 digest.`);
  }
}

function assertRunExecutionState(
  value: unknown,
  name: string,
): asserts value is RunExecutionState {
  if (
    typeof value !== "string" ||
    ![
      "CREATED",
      "STARTING",
      "RUNNING",
      "CANDIDATE_READY",
      "FAILED",
      "CANCELLED",
    ].includes(value)
  ) {
    throw new Error(`${name} is unsupported.`);
  }
}

function timestampNanoseconds(value: unknown, name: string): bigint {
  assertNonEmpty(value, name);
  const match =
    /^((\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2}))(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/.exec(
      value,
    );
  if (!match) {
    throw new Error(`${name} must be an RFC 3339 timestamp.`);
  }
  const second = match[1] ?? "";
  const year = Number(match[2]);
  const month = Number(match[3]);
  const day = Number(match[4]);
  const hour = Number(match[5]);
  const minute = Number(match[6]);
  const secondOfMinute = Number(match[7]);
  const zone = match[9] ?? "";
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [
    31,
    leapYear ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ][month - 1];
  const offsetHour = zone === "Z" ? 0 : Number(zone.slice(1, 3));
  const offsetMinute = zone === "Z" ? 0 : Number(zone.slice(4, 6));
  if (
    daysInMonth === undefined ||
    day < 1 ||
    day > daysInMonth ||
    hour > 23 ||
    minute > 59 ||
    secondOfMinute > 59 ||
    offsetHour > 23 ||
    offsetMinute > 59
  ) {
    throw new Error(`${name} must be an RFC 3339 timestamp.`);
  }
  const epochMilliseconds = Date.parse(`${second}${zone}`);
  if (!Number.isFinite(epochMilliseconds)) {
    throw new Error(`${name} must be an RFC 3339 timestamp.`);
  }
  const fraction = (match[8] ?? "").padEnd(9, "0");
  return (
    BigInt(epochMilliseconds) * 1_000_000n +
    BigInt(fraction === "" ? "0" : fraction)
  );
}

function normalizeOptionalTimestamp(
  value: string | undefined,
  name: string,
): string | undefined {
  if (value === undefined) return undefined;
  timestampNanoseconds(value, name);
  return value;
}

function normalizeWorktrees(
  values: readonly RunExecutionWorktree[] | undefined,
  name: string,
): readonly RunExecutionWorktree[] {
  if (values === undefined) return [];
  if (!Array.isArray(values)) {
    throw new Error(`${name} must be an array.`);
  }

  const normalized = values.map((value, index) => {
    if (value === null || typeof value !== "object") {
      throw new Error(`${name}[${index}] must be an object.`);
    }
    const result: RunExecutionWorktree = {
      ...(value.worktreeId === undefined
        ? {}
        : { worktreeId: value.worktreeId }),
      ...(value.repositoryId === undefined
        ? {}
        : { repositoryId: value.repositoryId }),
      ...(value.path === undefined ? {} : { path: value.path }),
      ...(value.branch === undefined ? {} : { branch: value.branch }),
    };
    for (const [key, item] of Object.entries(result)) {
      assertNonEmpty(item, `${name}[${index}].${key}`);
    }
    if (Object.keys(result).length === 0) {
      throw new Error(`${name}[${index}] must contain a worktree reference.`);
    }
    return result;
  });

  const keys = normalized.map((value) => canonicalJson(value));
  if (new Set(keys).size !== keys.length) {
    throw new Error(`${name} must not contain duplicates.`);
  }
  return normalized;
}

function normalizeContentRef(value: ContentRef, name: string): ContentRef {
  assertNonEmpty(value.kind, `${name}.kind`);
  assertNonEmpty(value.uri, `${name}.uri`);
  assertDigest(value.digest, `${name}.digest`);
  if (value.logicalId !== undefined) {
    assertNonEmpty(value.logicalId, `${name}.logicalId`);
  }
  if (value.revision !== undefined) {
    const validRevision =
      (typeof value.revision === "string" && value.revision.length > 0) ||
      (typeof value.revision === "number" && Number.isFinite(value.revision));
    if (!validRevision) {
      throw new Error(`${name}.revision must be a finite number or non-empty string.`);
    }
  }

  return {
    kind: value.kind,
    uri: value.uri,
    digest: value.digest,
    ...(value.logicalId === undefined ? {} : { logicalId: value.logicalId }),
    ...(value.revision === undefined ? {} : { revision: value.revision }),
  };
}

function normalizeMetadata(
  value: Readonly<Record<string, JsonValue>> | undefined,
  name: string,
): Readonly<Record<string, JsonValue>> | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${name} must be a JSON object.`);
  }
  canonicalJson(value);
  return value;
}

function normalizeEvidenceProducer(producer: EvidenceProducer): EvidenceProducer {
  if (
    producer === null ||
    typeof producer !== "object" ||
    !["ci", "agent", "human", "system"].includes(producer.kind)
  ) {
    throw new Error("evidence.producer.kind is unsupported.");
  }
  assertNonEmpty(producer.id, "evidence.producer.id");
  return { kind: producer.kind, id: producer.id };
}

function normalizeApprovalActor(actor: ApprovalActor): ApprovalActor {
  if (actor === null || typeof actor !== "object") {
    throw new Error("approval.actor must be an object.");
  }
  assertNonEmpty(actor.subjectId, "approval.actor.subjectId");
  assertNonEmpty(actor.provider, "approval.actor.provider");
  if (actor.displayName !== undefined) {
    assertNonEmpty(actor.displayName, "approval.actor.displayName");
  }
  return {
    subjectId: actor.subjectId,
    provider: actor.provider,
    ...(actor.displayName === undefined
      ? {}
      : { displayName: actor.displayName }),
  };
}

function normalizeAgentRef(agent: AgentRef | string): AgentRef {
  const value: AgentRef =
    typeof agent === "string"
      ? { adapterId: "kandev", tool: agent }
      : agent;
  if (value === null || typeof value !== "object") {
    throw new Error("agent must be a string or object.");
  }
  assertNonEmpty(value.adapterId, "agent.adapterId");
  assertNonEmpty(value.tool, "agent.tool");
  if (value.profile !== undefined) {
    assertNonEmpty(value.profile, "agent.profile");
  }
  if (value.model !== undefined) {
    assertNonEmpty(value.model, "agent.model");
  }
  return {
    adapterId: value.adapterId,
    tool: value.tool,
    ...(value.profile === undefined ? {} : { profile: value.profile }),
    ...(value.model === undefined ? {} : { model: value.model }),
  };
}

function outputMatchesInput(
  output: OutputEnvelope,
  runId: string,
  input: RecordOutputInput,
  artifact: ContentRef,
  metadata: Readonly<Record<string, JsonValue>> | undefined,
): boolean {
  const existingArtifact = output.artifacts[0];
  return (
    output.runId === runId &&
    output.basedOn.revision === input.basedOn.revision &&
    output.basedOn.digest === input.basedOn.digest &&
    output.resultDigest === artifact.digest &&
    output.artifacts.length === 1 &&
    existingArtifact !== undefined &&
    canonicalJson(existingArtifact) === canonicalJson(artifact) &&
    (input.outputId === undefined || output.outputId === input.outputId) &&
    (input.producedAt === undefined || output.producedAt === input.producedAt) &&
    output.agentSessionId === input.agentSessionId &&
    output.agentTurnId === input.agentTurnId &&
    output.summary === input.summary &&
    canonicalJson(output.metadata ?? {}) === canonicalJson(metadata ?? {})
  );
}

function canTransitionExecution(
  current: RunExecutionState,
  next: RunExecutionState,
): boolean {
  if (current === next) return true;
  switch (current) {
    case "CREATED":
      return [
        "STARTING",
        "RUNNING",
        "CANDIDATE_READY",
        "FAILED",
        "CANCELLED",
      ].includes(next);
    case "STARTING":
      return [
        "RUNNING",
        "CANDIDATE_READY",
        "FAILED",
        "CANCELLED",
      ].includes(next);
    case "RUNNING":
      return ["CANDIDATE_READY", "FAILED", "CANCELLED"].includes(next);
    case "CANDIDATE_READY":
      return ["FAILED", "CANCELLED"].includes(next);
    case "FAILED":
    case "CANCELLED":
      return false;
  }
}

function validateManifest(proposalId: string, manifest: ContextManifest): void {
  assertNonEmpty(proposalId, "proposalId");
  assertValidContextManifest(manifest);
  if (manifest.proposalId !== proposalId) {
    throw new Error("Context manifest proposalId does not match the target.");
  }
}

function now(): string {
  return new Date().toISOString();
}

export class ContextKernel {
  readonly #db: DatabaseSync;

  constructor(filename = ":memory:") {
    this.#db = new DatabaseSync(filename);
    this.#db.exec("PRAGMA foreign_keys = ON");
    this.#db.exec("PRAGMA busy_timeout = 5000");
    if (filename !== ":memory:") {
      this.#db.exec("PRAGMA journal_mode = WAL");
    }
    this.#migrate();
  }

  close(): void {
    this.#db.close();
  }

  healthCheck(): boolean {
    const row = this.#db.prepare("SELECT 1 AS ok").get() as
      | SqlRow
      | undefined;
    return number(row ?? {}, "ok") === 1;
  }

  publishContext(
    proposalId: string,
    manifest: ContextManifest,
  ): ContextSnapshot {
    validateManifest(proposalId, manifest);
    const digest = sha256Digest(manifest);
    const createdAt = now();

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const head = this.#db
        .prepare(
          "SELECT desired_revision FROM proposal_heads WHERE proposal_id = ?",
        )
        .get(proposalId) as SqlRow | undefined;
      const revision = (head ? number(head, "desired_revision") : 0) + 1;

      this.#db
        .prepare(`
          INSERT INTO contexts (
            proposal_id, revision, digest, manifest_json, created_at
          ) VALUES (?, ?, ?, ?, ?)
        `)
        .run(
          proposalId,
          revision,
          digest,
          canonicalJson(manifest),
          createdAt,
        );

      this.#db
        .prepare(`
          INSERT INTO proposal_heads (
            proposal_id, desired_revision, desired_digest, result_generation
          ) VALUES (?, ?, ?, 0)
          ON CONFLICT(proposal_id) DO UPDATE SET
            desired_revision = excluded.desired_revision,
            desired_digest = excluded.desired_digest
        `)
        .run(proposalId, revision, digest);

      this.#db.exec("COMMIT");
      return {
        ref: {
          proposalId,
          revision,
          digest,
        },
        manifest,
      };
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  proposalState(proposalId: string): ProposalState {
    const row = this.#db
      .prepare(`
        SELECT
          h.proposal_id, h.desired_revision, h.desired_digest,
          h.current_result_run_id, h.current_result_digest,
          h.current_result_context_revision,
          h.current_result_context_digest,
          h.result_generation, c.manifest_json
        FROM proposal_heads h
        JOIN contexts c
          ON c.proposal_id = h.proposal_id
          AND c.revision = h.desired_revision
        WHERE h.proposal_id = ?
      `)
      .get(proposalId) as SqlRow | undefined;

    if (!row) {
      throw new Error(`Unknown proposal: ${proposalId}`);
    }

    const desiredRevision = number(row, "desired_revision");
    const desiredDigest = digestText(row, "desired_digest");
    const resultRunId = optionalText(row, "current_result_run_id");
    const resultDigest = optionalDigest(row, "current_result_digest");
    const resultContextRevision = optionalNumber(
      row,
      "current_result_context_revision",
    );
    const resultContextDigest = optionalDigest(
      row,
      "current_result_context_digest",
    );

    return {
      proposalId,
      desiredContext: {
        revision: desiredRevision,
        digest: desiredDigest,
        manifest: JSON.parse(text(row, "manifest_json")) as ContextManifest,
      },
      currentResult:
        resultRunId &&
        resultDigest &&
        resultContextRevision !== null &&
        resultContextDigest
          ? {
              runId: resultRunId,
              digest: resultDigest,
              contextRevision: resultContextRevision,
              contextDigest: resultContextDigest,
              isStale:
                resultContextRevision !== desiredRevision ||
                resultContextDigest !== desiredDigest,
            }
          : null,
      resultGeneration: number(row, "result_generation"),
    };
  }

  contextForRun(runId: string): ContextSnapshot {
    assertNonEmpty(runId, "runId");
    const row = this.#db
      .prepare(`
        SELECT
          r.proposal_id, r.base_revision, r.base_digest, c.manifest_json
        FROM runs r
        JOIN contexts c
          ON c.proposal_id = r.proposal_id
          AND c.revision = r.base_revision
        WHERE r.run_id = ?
      `)
      .get(runId) as SqlRow | undefined;
    if (!row) {
      throw new Error(`Unknown run: ${runId}`);
    }

    const manifest = JSON.parse(text(row, "manifest_json")) as ContextManifest;
    const proposalId = text(row, "proposal_id");
    validateManifest(proposalId, manifest);
    const digest = digestText(row, "base_digest");
    if (sha256Digest(manifest) !== digest) {
      throw new Error("Stored run context digest does not match its manifest.");
    }
    return {
      ref: {
        proposalId,
        revision: number(row, "base_revision"),
        digest,
      },
      manifest,
    };
  }

  run(runId: string): RunEnvelope {
    assertNonEmpty(runId, "runId");
    const row = this.#db
      .prepare(`
        SELECT
          run_id, proposal_id, base_revision, base_digest,
          base_result_generation, agent_json, required_evidence_json,
          require_approval, task_kind, created_at
        FROM runs
        WHERE run_id = ?
      `)
      .get(runId) as SqlRow | undefined;
    if (row === undefined) {
      throw new Error(`Unknown run: ${runId}`);
    }
    const requiredEvidenceKinds = JSON.parse(
      text(row, "required_evidence_json"),
    ) as unknown;
    if (
      !Array.isArray(requiredEvidenceKinds) ||
      requiredEvidenceKinds.some(
        (kind) => typeof kind !== "string" || kind.trim() === "",
      )
    ) {
      throw new Error("Stored Run evidence policy is invalid.");
    }
    return {
      protocolVersion: PROTOCOL_VERSION,
      runId: text(row, "run_id"),
      proposalId: text(row, "proposal_id"),
      baseContext: {
        revision: number(row, "base_revision"),
        digest: digestText(row, "base_digest"),
      },
      baseResultGeneration: number(row, "base_result_generation"),
      requiredEvidenceKinds,
      requireApproval: number(row, "require_approval") === 1,
      agent: normalizeAgentRef(JSON.parse(text(row, "agent_json")) as AgentRef),
      taskKind: text(row, "task_kind"),
      createdAt: text(row, "created_at"),
    };
  }

  startRun(
    proposalId: string,
    agent: AgentRef | string,
    taskKind = "implementation",
  ): RunEnvelope {
    const normalizedAgent = normalizeAgentRef(agent);
    assertNonEmpty(taskKind, "taskKind");
    const state = this.proposalState(proposalId);
    const runId = `run_${randomUUID()}`;
    const createdAt = now();
    const requiredEvidenceKinds =
      state.desiredContext.manifest.promotionPolicy.requiredEvidenceKinds;
    const requireApproval =
      state.desiredContext.manifest.promotionPolicy.requireApproval;

    this.#db
      .prepare(`
        INSERT INTO runs (
          run_id, proposal_id, base_revision, base_digest,
          base_result_generation, agent_json, required_evidence_json,
          require_approval, evidence_set_digest, state, task_kind, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)
      `)
      .run(
        runId,
        proposalId,
        state.desiredContext.revision,
        state.desiredContext.digest,
        state.resultGeneration,
        canonicalJson(normalizedAgent),
        canonicalJson(requiredEvidenceKinds),
        requireApproval ? 1 : 0,
        sha256Digest([]),
        taskKind,
        createdAt,
      );

    return {
      protocolVersion: PROTOCOL_VERSION,
      runId,
      proposalId,
      baseContext: {
        revision: state.desiredContext.revision,
        digest: state.desiredContext.digest,
      },
      baseResultGeneration: state.resultGeneration,
      requiredEvidenceKinds,
      requireApproval,
      agent: normalizedAgent,
      taskKind,
      createdAt,
    };
  }

  /**
   * Atomically binds an external operation receipt to one Run. A caller can
   * recover after losing its own transport receipt without creating a second
   * Run, provided it reuses the same key and canonical request digest.
   */
  lookupStartRunReceipt(
    idempotencyKey: string,
    requestDigest: Sha256Digest,
  ): StartRunOnceReceipt | undefined {
    assertNonEmpty(idempotencyKey, "idempotencyKey");
    assertDigest(requestDigest, "requestDigest");
    const existing = this.#db.prepare(`
      SELECT request_digest, response_json
      FROM command_receipts
      WHERE idempotency_key = ?
    `).get(idempotencyKey) as SqlRow | undefined;
    if (existing === undefined) return undefined;
    if (digestText(existing, "request_digest") !== requestDigest) {
      throw new Error(
        "Run idempotency key was reused with a different request.",
      );
    }
    const response = JSON.parse(text(existing, "response_json")) as {
      readonly operation?: unknown;
      readonly runId?: unknown;
    };
    if (
      response.operation !== "start_run" ||
      typeof response.runId !== "string"
    ) {
      throw new Error("Run idempotency receipt has an invalid response.");
    }
    return { run: this.run(response.runId), duplicate: true };
  }

  startRunOnce(
    proposalId: string,
    agent: AgentRef | string,
    taskKind: string,
    idempotencyKey: string,
    requestDigest: Sha256Digest,
  ): StartRunOnceReceipt {
    const normalizedAgent = normalizeAgentRef(agent);
    assertNonEmpty(taskKind, "taskKind");
    assertNonEmpty(idempotencyKey, "idempotencyKey");
    assertDigest(requestDigest, "requestDigest");

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.#db.prepare(`
        SELECT request_digest, response_json
        FROM command_receipts
        WHERE idempotency_key = ?
      `).get(idempotencyKey) as SqlRow | undefined;
      if (existing !== undefined) {
        if (digestText(existing, "request_digest") !== requestDigest) {
          throw new Error(
            "Run idempotency key was reused with a different request.",
          );
        }
        const response = JSON.parse(text(existing, "response_json")) as {
          readonly operation?: unknown;
          readonly runId?: unknown;
        };
        if (
          response.operation !== "start_run" ||
          typeof response.runId !== "string"
        ) {
          throw new Error("Run idempotency receipt has an invalid response.");
        }
        const run = this.run(response.runId);
        this.#db.exec("COMMIT");
        return { run, duplicate: true };
      }

      const state = this.proposalState(proposalId);
      const runId = `run_${randomUUID()}`;
      const createdAt = now();
      const requiredEvidenceKinds =
        state.desiredContext.manifest.promotionPolicy.requiredEvidenceKinds;
      const requireApproval =
        state.desiredContext.manifest.promotionPolicy.requireApproval;
      const run: RunEnvelope = {
        protocolVersion: PROTOCOL_VERSION,
        runId,
        proposalId,
        baseContext: {
          revision: state.desiredContext.revision,
          digest: state.desiredContext.digest,
        },
        baseResultGeneration: state.resultGeneration,
        requiredEvidenceKinds,
        requireApproval,
        agent: normalizedAgent,
        taskKind,
        createdAt,
      };

      this.#db.prepare(`
        INSERT INTO runs (
          run_id, proposal_id, base_revision, base_digest,
          base_result_generation, agent_json, required_evidence_json,
          require_approval, evidence_set_digest, state, task_kind, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)
      `).run(
        runId,
        proposalId,
        run.baseContext.revision,
        run.baseContext.digest,
        run.baseResultGeneration,
        canonicalJson(normalizedAgent),
        canonicalJson(requiredEvidenceKinds),
        requireApproval ? 1 : 0,
        sha256Digest([]),
        taskKind,
        createdAt,
      );
      this.#db.prepare(`
        INSERT INTO command_receipts (
          idempotency_key, request_digest, response_json, created_at
        ) VALUES (?, ?, ?, ?)
      `).run(
        idempotencyKey,
        requestDigest,
        canonicalJson({ operation: "start_run", runId }),
        createdAt,
      );
      this.#db.exec("COMMIT");
      return { run, duplicate: false };
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  bindExecution(runId: string, input: BindExecutionInput): RunExecution {
    assertNonEmpty(runId, "runId");
    assertNonEmpty(input.adapterId, "execution.adapterId");
    assertNonEmpty(input.externalTaskId, "execution.externalTaskId");
    assertNonEmpty(input.externalSessionId, "execution.externalSessionId");
    if (input.externalTurnId !== undefined) {
      assertNonEmpty(input.externalTurnId, "execution.externalTurnId");
    }
    if (input.externalPromptDigest !== undefined) {
      assertDigest(
        input.externalPromptDigest,
        "execution.externalPromptDigest",
      );
    }
    if (input.externalRuntimeDigest !== undefined) {
      assertDigest(
        input.externalRuntimeDigest,
        "execution.externalRuntimeDigest",
      );
    }
    if (
      new Set([
        input.externalTurnId === undefined,
        input.externalPromptDigest === undefined,
        input.externalRuntimeDigest === undefined,
      ]).size !== 1
    ) {
      throw new Error(
        "execution.externalTurnId, execution.externalPromptDigest, and execution.externalRuntimeDigest must be bound together.",
      );
    }
    assertPositiveSafeInteger(
      input.context.revision,
      "execution.context.revision",
    );
    assertDigest(input.context.digest, "execution.context.digest");
    if (input.externalExecutionId !== undefined) {
      assertNonEmpty(
        input.externalExecutionId,
        "execution.externalExecutionId",
      );
    }
    const worktrees = normalizeWorktrees(
      input.worktrees,
      "execution.worktrees",
    );
    const deadlineAt = normalizeOptionalTimestamp(
      input.deadlineAt,
      "execution.deadlineAt",
    );
    const metadata = normalizeMetadata(input.metadata, "execution.metadata");
    const createdAt = now();

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const run = this.#db
        .prepare(`
          SELECT base_revision, base_digest
          FROM runs
          WHERE run_id = ?
        `)
        .get(runId) as SqlRow | undefined;
      if (!run) {
        throw new Error(`Unknown run: ${runId}`);
      }
      if (
        number(run, "base_revision") !== input.context.revision ||
        text(run, "base_digest") !== input.context.digest
      ) {
        throw new Error("Execution context does not match the frozen run.");
      }

      const existing = this.#executionRow(runId);
      if (existing) {
        const execution = this.#executionFromRow(existing);
        const initialProjectionMatches =
          (
            input.externalExecutionId === undefined ||
            execution.externalExecutionId === input.externalExecutionId
          ) &&
          (
            input.worktrees === undefined ||
            canonicalJson(execution.worktrees) === canonicalJson(worktrees)
          );
        const externalTurnMatches =
          input.externalTurnId === undefined ||
          execution.externalTurnId === input.externalTurnId;
        const externalPromptMatches =
          input.externalPromptDigest === undefined ||
          execution.externalPromptDigest === input.externalPromptDigest;
        const externalRuntimeMatches =
          input.externalRuntimeDigest === undefined ||
          execution.externalRuntimeDigest === input.externalRuntimeDigest;
        const sameBinding =
          execution.adapterId === input.adapterId &&
          execution.externalTaskId === input.externalTaskId &&
          execution.externalSessionId === input.externalSessionId &&
          externalTurnMatches &&
          externalPromptMatches &&
          externalRuntimeMatches &&
          execution.context.revision === input.context.revision &&
          execution.context.digest === input.context.digest &&
          execution.deadlineAt === deadlineAt &&
          canonicalJson(execution.metadata ?? {}) ===
            canonicalJson(metadata ?? {}) &&
          initialProjectionMatches;
        if (!sameBinding) {
          throw new Error("Run is already bound to a different execution.");
        }
        this.#db.exec("COMMIT");
        return execution;
      }

      this.#assertMutableRun(runId);
      const owner = this.#db
        .prepare(`
          SELECT run_id
          FROM run_executions
          WHERE adapter_id = ? AND external_session_id = ?
        `)
        .get(input.adapterId, input.externalSessionId) as SqlRow | undefined;
      if (owner) {
        throw new Error(
          `External session is already bound to run: ${text(owner, "run_id")}`,
        );
      }

      this.#db
        .prepare(`
          INSERT INTO run_executions (
            run_id, adapter_id, external_task_id, external_session_id,
            external_turn_id, external_prompt_digest,
            external_runtime_digest,
            external_execution_id, state, context_revision, context_digest,
            worktrees_json, deadline_at, source_updated_at, metadata_json,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'CREATED', ?, ?, ?, ?, NULL, ?, ?, ?)
        `)
        .run(
          runId,
          input.adapterId,
          input.externalTaskId,
          input.externalSessionId,
          input.externalTurnId ?? null,
          input.externalPromptDigest ?? null,
          input.externalRuntimeDigest ?? null,
          input.externalExecutionId ?? null,
          input.context.revision,
          input.context.digest,
          canonicalJson(worktrees),
          deadlineAt ?? null,
          metadata === undefined ? null : canonicalJson(metadata),
          createdAt,
          createdAt,
        );

      const execution = this.#executionFromRow(
        this.#executionRow(runId) ??
          (() => {
            throw new Error("Execution binding was not persisted.");
          })(),
      );
      this.#db.exec("COMMIT");
      return execution;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  observeExecution(
    runId: string,
    input: ObserveExecutionInput,
  ): ObserveExecutionReceipt {
    assertNonEmpty(runId, "runId");
    assertNonEmpty(input.adapterId, "event.adapterId");
    assertNonEmpty(input.eventKey, "event.eventKey");
    assertNonEmpty(input.eventType, "event.eventType");
    assertNonEmpty(input.externalTaskId, "event.externalTaskId");
    assertNonEmpty(input.externalSessionId, "event.externalSessionId");
    assertRunExecutionState(input.state, "event.state");
    timestampNanoseconds(input.sourceUpdatedAt, "event.sourceUpdatedAt");
    canonicalJson(input.payload);
    if (input.externalExecutionId !== undefined) {
      assertNonEmpty(
        input.externalExecutionId,
        "event.externalExecutionId",
      );
    }
    const worktrees =
      input.worktrees === undefined
        ? undefined
        : normalizeWorktrees(input.worktrees, "event.worktrees");
    const normalizedEvent = {
      adapterId: input.adapterId,
      eventKey: input.eventKey,
      eventType: input.eventType,
      externalTaskId: input.externalTaskId,
      externalSessionId: input.externalSessionId,
      state: input.state,
      sourceUpdatedAt: input.sourceUpdatedAt,
      payload: input.payload,
      ...(input.externalExecutionId === undefined
        ? {}
        : { externalExecutionId: input.externalExecutionId }),
      ...(worktrees === undefined ? {} : { worktrees }),
    };
    const payloadJson = canonicalJson(normalizedEvent);
    const payloadDigest = sha256Digest(payloadJson);
    const observedAt = now();

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const replay = this.#db
        .prepare(`
          SELECT run_id, event_type, payload_digest, ignored_as_stale
          FROM external_event_inbox
          WHERE adapter_id = ? AND event_key = ?
        `)
        .get(input.adapterId, input.eventKey) as SqlRow | undefined;
      if (replay) {
        if (
          text(replay, "run_id") !== runId ||
          text(replay, "event_type") !== input.eventType ||
          text(replay, "payload_digest") !== payloadDigest
        ) {
          throw new Error(
            "External event key was reused with different content.",
          );
        }
        const execution = this.#executionFromRow(
          this.#executionRow(runId) ??
            (() => {
              throw new Error(`Unknown execution for run: ${runId}`);
            })(),
        );
        this.#db.exec("COMMIT");
        return {
          duplicate: true,
          ignoredAsStale: number(replay, "ignored_as_stale") === 1,
          execution,
        };
      }

      this.#assertMutableRun(runId);
      const row = this.#executionRow(runId);
      if (!row) {
        throw new Error(`Unknown execution for run: ${runId}`);
      }
      const current = this.#executionFromRow(row);
      if (
        current.adapterId !== input.adapterId ||
        current.externalTaskId !== input.externalTaskId ||
        current.externalSessionId !== input.externalSessionId
      ) {
        throw new Error("External event does not match the run execution.");
      }
      if (
        input.externalExecutionId !== undefined &&
        (
          current.externalExecutionId !== undefined ||
          current.externalTurnId !== undefined
        ) &&
        input.externalExecutionId !== current.externalExecutionId
      ) {
        throw new Error(
          "External execution identity cannot drift after it is established or the turn is pinned.",
        );
      }
      if (
        worktrees !== undefined &&
        (
          current.worktrees.length > 0 ||
          current.externalTurnId !== undefined
        ) &&
        canonicalJson(worktrees) !== canonicalJson(current.worktrees)
      ) {
        throw new Error(
          "Execution worktree identity cannot drift after it is established or the turn is pinned.",
        );
      }
      if (
        input.state === "CANDIDATE_READY" &&
        (
          current.externalTurnId === undefined ||
          current.externalPromptDigest === undefined ||
          current.externalRuntimeDigest === undefined
        )
      ) {
        throw new Error(
          "CANDIDATE_READY requires a pinned external turn, prompt digest, and runtime digest.",
        );
      }

      // Some authoritative snapshots enrich persisted session data with live
      // activity fields that can change without advancing the session's own
      // updated_at value. Equal timestamps are therefore allowed through the
      // state-transition guard; only a strictly older snapshot is stale.
      const ignoredAsStale =
        current.sourceUpdatedAt !== undefined &&
        timestampNanoseconds(
          input.sourceUpdatedAt,
          "event.sourceUpdatedAt",
        ) <
          timestampNanoseconds(
            current.sourceUpdatedAt,
            "execution.sourceUpdatedAt",
          );
      if (
        !ignoredAsStale &&
        !canTransitionExecution(current.state, input.state)
      ) {
        throw new Error(
          `Invalid execution state transition: ${current.state} -> ${input.state}`,
        );
      }

      if (!ignoredAsStale) {
        this.#db
          .prepare(`
            UPDATE run_executions SET
              external_execution_id = ?,
              state = ?,
              worktrees_json = ?,
              source_updated_at = ?,
              updated_at = ?
            WHERE run_id = ?
          `)
          .run(
            input.externalExecutionId ?? current.externalExecutionId ?? null,
            input.state,
            canonicalJson(worktrees ?? current.worktrees),
            input.sourceUpdatedAt,
            observedAt,
            runId,
          );
      }

      this.#db
        .prepare(`
          INSERT INTO external_event_inbox (
            adapter_id, event_key, run_id, event_type, payload_digest,
            payload_json, source_updated_at, ignored_as_stale,
            observed_at, processed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          input.adapterId,
          input.eventKey,
          runId,
          input.eventType,
          payloadDigest,
          payloadJson,
          input.sourceUpdatedAt,
          ignoredAsStale ? 1 : 0,
          observedAt,
          observedAt,
        );

      const execution = this.#executionFromRow(
        this.#executionRow(runId) ??
          (() => {
            throw new Error(`Unknown execution for run: ${runId}`);
          })(),
      );
      this.#db.exec("COMMIT");
      return {
        duplicate: false,
        ignoredAsStale,
        execution,
      };
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  execution(runId: string): RunExecution {
    assertNonEmpty(runId, "runId");
    const row = this.#executionRow(runId);
    if (!row) {
      throw new Error(`Unknown execution for run: ${runId}`);
    }
    return this.#executionFromRow(row);
  }

  /**
   * Returns the immutable output envelope for a run when one has already been
   * recorded. Coordinators use this to recover idempotent post-seal retries
   * without treating their own externally-cancelled Session as drift.
   */
  outputForRun(runId: string): OutputEnvelope | undefined {
    assertNonEmpty(runId, "runId");
    const row = this.#db
      .prepare("SELECT envelope_json FROM outputs WHERE run_id = ?")
      .get(runId) as SqlRow | undefined;
    if (row === undefined) return undefined;
    return JSON.parse(text(row, "envelope_json")) as OutputEnvelope;
  }

  /**
   * Atomically pins the immutable external turn, raw prompt digest, and
   * effective runtime snapshot digest discovered after the stable execution
   * binding has been stored. This intentionally is not a general metadata
   * patch operation.
   */
  pinExecutionTurn(
    runId: string,
    input: PinExecutionTurnInput,
  ): RunExecution {
    assertNonEmpty(runId, "runId");
    assertNonEmpty(input.adapterId, "execution.adapterId");
    assertNonEmpty(input.externalTaskId, "execution.externalTaskId");
    assertNonEmpty(input.externalSessionId, "execution.externalSessionId");
    assertNonEmpty(input.externalTurnId, "execution.externalTurnId");
    assertDigest(
      input.externalPromptDigest,
      "execution.externalPromptDigest",
    );
    assertDigest(
      input.externalRuntimeDigest,
      "execution.externalRuntimeDigest",
    );

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#assertMutableRun(runId);
      const row = this.#executionRow(runId);
      if (!row) {
        throw new Error(`Unknown execution for run: ${runId}`);
      }
      const current = this.#executionFromRow(row);
      if (
        current.adapterId !== input.adapterId ||
        current.externalTaskId !== input.externalTaskId ||
        current.externalSessionId !== input.externalSessionId
      ) {
        throw new Error(
          "External turn does not match the run execution binding.",
        );
      }

      if (
        current.externalTurnId !== undefined &&
        current.externalPromptDigest !== undefined &&
        current.externalRuntimeDigest !== undefined
      ) {
        if (
          current.externalTurnId !== input.externalTurnId ||
          current.externalPromptDigest !== input.externalPromptDigest ||
          current.externalRuntimeDigest !== input.externalRuntimeDigest
        ) {
          throw new Error(
            "Run execution is already pinned to a different external turn, prompt digest, or runtime digest.",
          );
        }
        this.#db.exec("COMMIT");
        return current;
      }
      if (
        current.externalTurnId !== undefined &&
        current.externalTurnId !== input.externalTurnId
      ) {
        throw new Error(
          "Run execution is already pinned to a different external turn.",
        );
      }
      if (
        current.externalPromptDigest !== undefined &&
        current.externalPromptDigest !== input.externalPromptDigest
      ) {
        throw new Error(
          "Run execution is already pinned to a different external prompt digest.",
        );
      }
      if (
        current.externalRuntimeDigest !== undefined &&
        current.externalRuntimeDigest !== input.externalRuntimeDigest
      ) {
        throw new Error(
          "Run execution is already pinned to a different external runtime digest.",
        );
      }
      if (current.state === "FAILED" || current.state === "CANCELLED") {
        throw new Error("A terminal execution cannot pin an external turn.");
      }

      const pinnedAt = now();
      const result = this.#db
        .prepare(`
          UPDATE run_executions SET
            external_turn_id = ?,
            external_prompt_digest = ?,
            external_runtime_digest = ?,
            updated_at = ?
          WHERE run_id = ?
            AND (external_turn_id IS NULL OR external_turn_id = ?)
            AND (
              external_prompt_digest IS NULL
              OR external_prompt_digest = ?
            )
            AND (
              external_runtime_digest IS NULL
              OR external_runtime_digest = ?
            )
        `)
        .run(
          input.externalTurnId,
          input.externalPromptDigest,
          input.externalRuntimeDigest,
          pinnedAt,
          runId,
          input.externalTurnId,
          input.externalPromptDigest,
          input.externalRuntimeDigest,
        );
      if (result.changes !== 1) {
        throw new Error("Execution turn was not pinned.");
      }

      const execution = this.#executionFromRow(
        this.#executionRow(runId) ??
          (() => {
            throw new Error(`Unknown execution for run: ${runId}`);
          })(),
      );
      this.#db.exec("COMMIT");
      return execution;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Terminalizes an execution from a local coordinator decision without
   * inventing an external source timestamp. The first terminal reason is
   * immutable; exact retries return the existing projection.
   */
  terminalizeExecution(
    runId: string,
    input: TerminalizeExecutionInput,
  ): RunExecution {
    assertNonEmpty(runId, "runId");
    if (!["FAILED", "CANCELLED"].includes(input.state)) {
      throw new Error("execution terminal state must be FAILED or CANCELLED.");
    }
    assertNonEmpty(input.reason, "execution.terminalReason");

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#assertMutableRun(runId);
      const row = this.#executionRow(runId);
      if (!row) {
        throw new Error(`Unknown execution for run: ${runId}`);
      }
      const current = this.#executionFromRow(row);

      if (current.state === "FAILED" || current.state === "CANCELLED") {
        if (current.state !== input.state) {
          throw new Error(
            `Execution is already terminalized as ${current.state}.`,
          );
        }
        if (
          current.terminalReason !== undefined &&
          current.terminalReason !== input.reason
        ) {
          throw new Error(
            "Execution is already terminalized with a different reason.",
          );
        }
        if (current.terminalReason === input.reason) {
          this.#db.exec("COMMIT");
          return current;
        }
      } else if (!canTransitionExecution(current.state, input.state)) {
        throw new Error(
          `Invalid execution state transition: ${current.state} -> ${input.state}`,
        );
      }

      const terminalizedAt = now();
      const result = this.#db
        .prepare(`
          UPDATE run_executions SET
            state = ?,
            terminal_reason = ?,
            updated_at = ?
          WHERE run_id = ?
        `)
        .run(input.state, input.reason, terminalizedAt, runId);
      if (result.changes !== 1) {
        throw new Error("Execution terminal state was not persisted.");
      }

      const execution = this.#executionFromRow(
        this.#executionRow(runId) ??
          (() => {
            throw new Error(`Unknown execution for run: ${runId}`);
          })(),
      );
      this.#db.exec("COMMIT");
      return execution;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  listOpenExecutions(adapterId: string): RunExecution[] {
    assertNonEmpty(adapterId, "adapterId");
    const rows = this.#db
      .prepare(`
        SELECT e.*
        FROM run_executions e
        JOIN runs r ON r.run_id = e.run_id
        LEFT JOIN outputs o ON o.run_id = e.run_id
        WHERE e.adapter_id = ?
          AND r.state = 'running'
          AND (
            e.state IN ('CREATED', 'STARTING', 'RUNNING')
            OR (e.state = 'CANDIDATE_READY' AND o.run_id IS NULL)
          )
        ORDER BY e.created_at, e.run_id
      `)
      .all(adapterId) as SqlRow[];
    return rows.map((row) => this.#executionFromRow(row));
  }

  recordOutput(runId: string, input: RecordOutputInput): OutputEnvelope {
    return this.#recordOutput(runId, input, false);
  }

  /**
   * Records the single output for a run, or returns the existing envelope when
   * an adapter retries the same write after losing the original response.
   */
  recordOutputOnce(runId: string, input: RecordOutputInput): OutputEnvelope {
    return this.#recordOutput(runId, input, true);
  }

  #recordOutput(
    runId: string,
    input: RecordOutputInput,
    idempotent: boolean,
  ): OutputEnvelope {
    assertNonEmpty(runId, "runId");
    assertPositiveSafeInteger(input.basedOn.revision, "output.basedOn.revision");
    assertDigest(input.basedOn.digest, "output.basedOn.digest");
    const artifact = normalizeContentRef(input.artifact, "output.artifact");
    if (input.outputId !== undefined) {
      assertNonEmpty(input.outputId, "output.outputId");
    }
    if (input.agentSessionId !== undefined) {
      assertNonEmpty(input.agentSessionId, "output.agentSessionId");
    }
    if (input.agentTurnId !== undefined) {
      assertNonEmpty(input.agentTurnId, "output.agentTurnId");
    }
    if (input.producedAt !== undefined) {
      assertNonEmpty(input.producedAt, "output.producedAt");
    }
    if (input.summary !== undefined && typeof input.summary !== "string") {
      throw new Error("output.summary must be a string.");
    }
    const metadata = normalizeMetadata(input.metadata, "output.metadata");
    const notAfter = normalizeOptionalTimestamp(
      input.notAfter,
      "output.notAfter",
    );
    if (
      typeof input.artifactBytes !== "string" &&
      !(input.artifactBytes instanceof Uint8Array)
    ) {
      throw new Error("output.artifactBytes must be a string or Uint8Array.");
    }

    const observedDigest = sha256Digest(input.artifactBytes);
    if (observedDigest !== artifact.digest) {
      throw new Error("Output artifact digest does not match its bytes.");
    }

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const executionBinding = this.#db
        .prepare(`
          SELECT
            external_session_id, external_turn_id,
            external_prompt_digest, external_runtime_digest, state
          FROM run_executions
          WHERE run_id = ?
        `)
        .get(runId) as SqlRow | undefined;
      if (
        executionBinding !== undefined &&
        input.agentSessionId !==
          text(executionBinding, "external_session_id")
      ) {
        throw new Error(
          "Output agentSessionId must match the bound execution session.",
        );
      }
      const executionTurnId =
        executionBinding === undefined
          ? null
          : optionalText(executionBinding, "external_turn_id");
      if (
        executionTurnId !== null &&
        input.agentTurnId !== executionTurnId
      ) {
        throw new Error(
          "Output agentTurnId must match the pinned execution turn.",
        );
      }

      if (idempotent) {
        const existing = this.#db
          .prepare("SELECT envelope_json FROM outputs WHERE run_id = ?")
          .get(runId) as SqlRow | undefined;
        if (existing) {
          const output = JSON.parse(
            text(existing, "envelope_json"),
          ) as OutputEnvelope;
          if (!outputMatchesInput(output, runId, input, artifact, metadata)) {
            throw new Error("Run already has a different output.");
          }
          this.#db.exec("COMMIT");
          return output;
        }
      }

      this.#assertMutableRun(runId);
      if (executionBinding !== undefined) {
        if (text(executionBinding, "state") !== "CANDIDATE_READY") {
          throw new Error(
            "A bound execution can record output only from CANDIDATE_READY.",
          );
        }
        if (
          executionTurnId === null ||
          optionalDigest(
            executionBinding,
            "external_prompt_digest",
          ) === null ||
          optionalDigest(
            executionBinding,
            "external_runtime_digest",
          ) === null
        ) {
          throw new Error(
            "A bound execution must pin its external turn, prompt digest, and runtime digest before recording output.",
          );
        }
        if (input.agentTurnId !== executionTurnId) {
          throw new Error(
            "Output agentTurnId must match the pinned execution turn.",
          );
        }
      }
      const run = this.#db
        .prepare(`
          SELECT
            r.proposal_id, r.base_result_generation,
            e.deadline_at execution_deadline_at
          FROM runs r
          LEFT JOIN run_executions e ON e.run_id = r.run_id
          WHERE r.run_id = ?
        `)
        .get(runId) as SqlRow | undefined;
      if (!run) {
        throw new Error(`Unknown run: ${runId}`);
      }
      const transactionNow = now();
      const transactionNowNs = timestampNanoseconds(
        transactionNow,
        "output.transactionNow",
      );
      const executionDeadline = optionalText(
        run,
        "execution_deadline_at",
      );
      const effectiveDeadline = [notAfter, executionDeadline]
        .filter(
          (value): value is string =>
            value !== undefined && value !== null,
        )
        .reduce<string | undefined>((earliest, value) => {
          if (earliest === undefined) return value;
          return timestampNanoseconds(value, "output.deadline") <
            timestampNanoseconds(earliest, "output.deadline")
            ? value
            : earliest;
        }, undefined);
      if (
        effectiveDeadline !== undefined &&
        transactionNowNs >=
          timestampNanoseconds(effectiveDeadline, "output.deadline")
      ) {
        throw new OutputDeadlineExceededError(runId, effectiveDeadline);
      }

      const output: OutputEnvelope = {
        protocolVersion: PROTOCOL_VERSION,
        outputId: input.outputId ?? `output_${randomUUID()}`,
        runId,
        proposalId: text(run, "proposal_id"),
        basedOn: {
          revision: input.basedOn.revision,
          digest: input.basedOn.digest,
        },
        basedOnResultGeneration: number(run, "base_result_generation"),
        resultDigest: artifact.digest,
        artifacts: [artifact],
        producedAt: input.producedAt ?? transactionNow,
        ...(input.agentSessionId === undefined
          ? {}
          : { agentSessionId: input.agentSessionId }),
        ...(input.agentTurnId === undefined
          ? {}
          : { agentTurnId: input.agentTurnId }),
        ...(input.summary === undefined ? {} : { summary: input.summary }),
        ...(metadata === undefined ? {} : { metadata }),
      };

      this.#db
        .prepare(`
          INSERT INTO outputs (
            output_id, run_id, proposal_id, based_on_revision,
            based_on_digest, based_on_result_generation, artifact_uri,
            artifact_digest, envelope_json, bytes_verified, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
        `)
        .run(
          output.outputId,
          runId,
          output.proposalId,
          output.basedOn.revision,
          output.basedOn.digest,
          output.basedOnResultGeneration,
          artifact.uri,
          artifact.digest,
          canonicalJson(output),
          output.producedAt,
        );

      this.#db.exec("COMMIT");
      return output;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  recordEvidence(
    runId: string,
    input: RecordEvidenceInput,
  ): RecordedEvidence {
    assertNonEmpty(input.kind, "evidence.kind");
    assertNonEmpty(input.uri, "evidence.uri");
    if (typeof input.passed !== "boolean") {
      throw new Error("evidence.passed must be a boolean.");
    }
    const producer = normalizeEvidenceProducer(input.producer);
    if (input.producedAt !== undefined) {
      assertNonEmpty(input.producedAt, "evidence.producedAt");
    }
    const metadata = normalizeMetadata(input.metadata, "evidence.metadata");
    if (
      typeof input.content !== "string" &&
      !(input.content instanceof Uint8Array)
    ) {
      throw new Error("evidence.content must be a string or Uint8Array.");
    }
    const digest = sha256Digest(input.content);
    if (input.digest !== undefined) {
      assertDigest(input.digest, "evidence.digest");
      if (input.digest !== digest) {
        throw new Error("Evidence digest does not match its bytes.");
      }
    }

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#assertMutableRun(runId);
      const output = this.#db
        .prepare(`
          SELECT output_id, artifact_digest, based_on_revision, based_on_digest
          FROM outputs
          WHERE run_id = ?
        `)
        .get(runId) as SqlRow | undefined;
      if (!output) {
        throw new Error("Output must be recorded before evidence.");
      }

      const outputDigest = text(output, "artifact_digest");
      const subjectDigest = input.subjectDigest ?? outputDigest;
      if (subjectDigest !== outputDigest) {
        throw new Error("Evidence is not bound to this run output.");
      }

      const record: EvidenceRecord = {
        protocolVersion: PROTOCOL_VERSION,
        evidenceId: `evidence_${randomUUID()}`,
        runId,
        outputId: text(output, "output_id"),
        outputDigest: digestText(output, "artifact_digest"),
        basedOn: {
          revision: number(output, "based_on_revision"),
          digest: digestText(output, "based_on_digest"),
        },
        kind: input.kind,
        passed: input.passed,
        artifact: {
          kind: `evidence/${input.kind}`,
          uri: input.uri,
          digest,
        },
        producer,
        producedAt: input.producedAt ?? now(),
        ...(metadata === undefined ? {} : { metadata }),
      };

      this.#db
        .prepare(`
          INSERT INTO evidence (
            evidence_id, run_id, output_id, kind, passed, evidence_uri,
            content_digest, subject_digest, record_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          record.evidenceId,
          runId,
          record.outputId,
          input.kind,
          input.passed ? 1 : 0,
          input.uri,
          digest,
          subjectDigest,
          canonicalJson(record),
          record.producedAt,
        );

      const evidenceSetDigest = this.#evidenceSetDigest(runId);
      this.#db
        .prepare("UPDATE runs SET evidence_set_digest = ? WHERE run_id = ?")
        .run(evidenceSetDigest, runId);

      this.#db.exec("COMMIT");
      return { record, evidenceSetDigest };
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  approve(
    runId: string,
    actor: ApprovalActor,
    approved = true,
    comment?: string,
  ): ApprovalReceipt {
    const normalizedActor = normalizeApprovalActor(actor);
    if (typeof approved !== "boolean") {
      throw new Error("approval decision must be a boolean.");
    }
    if (comment !== undefined && typeof comment !== "string") {
      throw new Error("approval.comment must be a string.");
    }

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      this.#assertMutableRun(runId);
      const row = this.#db
        .prepare(`
          SELECT
            r.proposal_id, r.base_revision, r.base_digest,
            r.evidence_set_digest, o.output_id, o.artifact_digest
          FROM runs r
          JOIN outputs o ON o.run_id = r.run_id
          WHERE r.run_id = ?
        `)
        .get(runId) as SqlRow | undefined;
      if (!row) {
        throw new Error("Output must be recorded before approval.");
      }

      const evidenceSetDigest = this.#evidenceSetDigest(runId);
      if (text(row, "evidence_set_digest") !== evidenceSetDigest) {
        throw new Error("Stored evidence set digest does not match evidence.");
      }

      const record: Approval = {
        protocolVersion: PROTOCOL_VERSION,
        approvalId: `approval_${randomUUID()}`,
        proposalId: text(row, "proposal_id"),
        runId,
        outputId: text(row, "output_id"),
        outputDigest: digestText(row, "artifact_digest"),
        basedOn: {
          revision: number(row, "base_revision"),
          digest: digestText(row, "base_digest"),
        },
        evidenceSetDigest,
        decision: approved ? "approved" : "rejected",
        actor: normalizedActor,
        decidedAt: now(),
        ...(comment === undefined ? {} : { comment }),
      };
      const digest = sha256Digest(record);

      this.#db
        .prepare(`
          INSERT INTO approvals (
            approval_id, run_id, proposal_id, output_id, approver_id,
            actor_json, approved, context_digest, output_digest,
            evidence_set_digest, approval_digest, record_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(run_id) DO UPDATE SET
            approval_id = excluded.approval_id,
            proposal_id = excluded.proposal_id,
            output_id = excluded.output_id,
            approver_id = excluded.approver_id,
            actor_json = excluded.actor_json,
            approved = excluded.approved,
            context_digest = excluded.context_digest,
            output_digest = excluded.output_digest,
            evidence_set_digest = excluded.evidence_set_digest,
            approval_digest = excluded.approval_digest,
            record_json = excluded.record_json,
            created_at = excluded.created_at
        `)
        .run(
          record.approvalId,
          runId,
          record.proposalId,
          record.outputId,
          normalizedActor.subjectId,
          canonicalJson(normalizedActor),
          approved ? 1 : 0,
          record.basedOn.digest,
          record.outputDigest,
          evidenceSetDigest,
          digest,
          canonicalJson(record),
          record.decidedAt,
        );

      this.#db.exec("COMMIT");
      return { record, digest };
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  promote(runId: string, idempotencyKey = `promote:${runId}`): PromotionDecision {
    assertNonEmpty(runId, "runId");
    assertNonEmpty(idempotencyKey, "idempotencyKey");
    const requestDigest = sha256Digest({ action: "promote", runId });
    const replay = this.#receipt(idempotencyKey, requestDigest, runId);
    if (replay) {
      return replay;
    }

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const replayInside = this.#receipt(
        idempotencyKey,
        requestDigest,
        runId,
      );
      if (replayInside) {
        this.#db.exec("COMMIT");
        return replayInside;
      }

      const gate = this.#gate(runId);
      if (!gate.ready) {
        const response = this.#makePromotionDecision(
          gate.row,
          idempotencyKey,
          "hold",
          gate.reason,
        );
        this.#db.exec("COMMIT");
        return response;
      }

      const row = gate.row;
      const result = this.#db
        .prepare(`
          UPDATE proposal_heads SET
            current_result_run_id = ?,
            current_result_digest = ?,
            current_result_context_revision = ?,
            current_result_context_digest = ?,
            result_generation = result_generation + 1
          WHERE proposal_id = ?
            AND desired_revision = ?
            AND desired_digest = ?
            AND result_generation = ?
        `)
        .run(
          runId,
          text(row, "artifact_digest"),
          number(row, "base_revision"),
          text(row, "base_digest"),
          text(row, "proposal_id"),
          number(row, "base_revision"),
          text(row, "base_digest"),
          number(row, "base_result_generation"),
        );

      if (result.changes !== 1) {
        const response = this.#makePromotionDecision(
          row,
          idempotencyKey,
          "hold",
          "promotion_cas_lost",
        );
        this.#db.exec("COMMIT");
        return response;
      }

      const response = this.#makePromotionDecision(
        row,
        idempotencyKey,
        "promoted",
        "atomic_result_head_cas",
      );
      if (response.status !== "promoted") {
        throw new Error("Promotion decision construction failed.");
      }
      this.#db
        .prepare(`
          INSERT INTO promotions (
            decision_id, run_id, output_id, idempotency_key, proposal_id,
            context_revision, context_digest, result_digest,
            evidence_set_digest, approval_digest, resulting_generation,
            decision_json, promoted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          response.decisionId,
          runId,
          response.outputId,
          idempotencyKey,
          text(row, "proposal_id"),
          number(row, "base_revision"),
          text(row, "base_digest"),
          text(row, "artifact_digest"),
          text(row, "evidence_set_digest"),
          optionalText(row, "approval_digest"),
          response.resultingResultGeneration,
          canonicalJson(response),
          response.decidedAt,
        );
      this.#db
        .prepare("UPDATE runs SET state = 'promoted' WHERE run_id = ?")
        .run(runId);
      this.#db
        .prepare(`
          INSERT INTO outbox (effect_key, event_type, payload_json, created_at)
          VALUES (?, 'promotion.completed', ?, ?)
        `)
        .run(
          `promotion:${runId}`,
          canonicalJson(response),
          response.decidedAt,
        );

      this.#db
        .prepare(`
          INSERT INTO command_receipts (
            idempotency_key, request_digest, response_json, created_at
          ) VALUES (?, ?, ?, ?)
        `)
        .run(
          idempotencyKey,
          requestDigest,
          canonicalJson(response),
          response.decidedAt,
        );

      this.#db.exec("COMMIT");
      return response;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  #executionRow(runId: string): SqlRow | undefined {
    return this.#db
      .prepare(`
        SELECT
          run_id, adapter_id, external_task_id, external_session_id,
          external_turn_id, external_prompt_digest,
          external_runtime_digest, external_execution_id, state,
          context_revision, context_digest, worktrees_json, deadline_at,
          source_updated_at, terminal_reason, metadata_json, created_at,
          updated_at
        FROM run_executions
        WHERE run_id = ?
      `)
      .get(runId) as SqlRow | undefined;
  }

  #executionFromRow(row: SqlRow): RunExecution {
    const runId = text(row, "run_id");
    const adapterId = text(row, "adapter_id");
    const externalTaskId = text(row, "external_task_id");
    const externalSessionId = text(row, "external_session_id");
    const externalTurnId = optionalText(row, "external_turn_id");
    const externalPromptDigest = optionalDigest(
      row,
      "external_prompt_digest",
    );
    const externalRuntimeDigest = optionalDigest(
      row,
      "external_runtime_digest",
    );
    const externalExecutionId = optionalText(row, "external_execution_id");
    const state = text(row, "state");
    const contextRevision = number(row, "context_revision");
    const contextDigest = digestText(row, "context_digest");
    const deadlineAt = optionalText(row, "deadline_at");
    const sourceUpdatedAt = optionalText(row, "source_updated_at");
    const terminalReason = optionalText(row, "terminal_reason");
    const metadataJson = optionalText(row, "metadata_json");
    const createdAt = text(row, "created_at");
    const updatedAt = text(row, "updated_at");

    assertNonEmpty(runId, "stored execution.runId");
    assertNonEmpty(adapterId, "stored execution.adapterId");
    assertNonEmpty(externalTaskId, "stored execution.externalTaskId");
    assertNonEmpty(externalSessionId, "stored execution.externalSessionId");
    if (externalTurnId !== null) {
      assertNonEmpty(externalTurnId, "stored execution.externalTurnId");
    }
    if (externalExecutionId !== null) {
      assertNonEmpty(
        externalExecutionId,
        "stored execution.externalExecutionId",
      );
    }
    assertRunExecutionState(state, "stored execution.state");
    assertPositiveSafeInteger(
      contextRevision,
      "stored execution.context.revision",
    );
    if (deadlineAt !== null) {
      timestampNanoseconds(deadlineAt, "stored execution.deadlineAt");
    }
    if (sourceUpdatedAt !== null) {
      timestampNanoseconds(
        sourceUpdatedAt,
        "stored execution.sourceUpdatedAt",
      );
    }
    if (terminalReason !== null) {
      assertNonEmpty(terminalReason, "stored execution.terminalReason");
      if (state !== "FAILED" && state !== "CANCELLED") {
        throw new Error(
          "Stored execution terminal reason requires a terminal state.",
        );
      }
    }
    timestampNanoseconds(createdAt, "stored execution.createdAt");
    timestampNanoseconds(updatedAt, "stored execution.updatedAt");

    let worktrees: readonly RunExecutionWorktree[];
    try {
      worktrees = normalizeWorktrees(
        JSON.parse(text(row, "worktrees_json")) as RunExecutionWorktree[],
        "stored execution.worktrees",
      );
    } catch (error) {
      throw new Error("Stored execution worktrees are corrupt.", {
        cause: error,
      });
    }

    let metadata: Readonly<Record<string, JsonValue>> | undefined;
    if (metadataJson !== null) {
      try {
        metadata = normalizeMetadata(
          JSON.parse(metadataJson) as Readonly<Record<string, JsonValue>>,
          "stored execution.metadata",
        );
      } catch (error) {
        throw new Error("Stored execution metadata is corrupt.", {
          cause: error,
        });
      }
    }

    return {
      runId,
      adapterId,
      externalTaskId,
      externalSessionId,
      state,
      context: {
        revision: contextRevision,
        digest: contextDigest,
      },
      worktrees,
      createdAt,
      updatedAt,
      ...(externalTurnId === null ? {} : { externalTurnId }),
      ...(externalPromptDigest === null ? {} : { externalPromptDigest }),
      ...(externalRuntimeDigest === null ? {} : { externalRuntimeDigest }),
      ...(externalExecutionId === null ? {} : { externalExecutionId }),
      ...(deadlineAt === null ? {} : { deadlineAt }),
      ...(sourceUpdatedAt === null ? {} : { sourceUpdatedAt }),
      ...(terminalReason === null ? {} : { terminalReason }),
      ...(metadata === undefined ? {} : { metadata }),
    };
  }

  #assertMutableRun(runId: string): void {
    const row = this.#db
      .prepare("SELECT state FROM runs WHERE run_id = ?")
      .get(runId) as SqlRow | undefined;
    if (!row) {
      throw new Error(`Unknown run: ${runId}`);
    }
    if (text(row, "state") === "promoted") {
      throw new Error("A promoted run is immutable.");
    }
  }

  #evidenceRows(runId: string): SqlRow[] {
    return this.#db
      .prepare(`
        SELECT
          kind, passed, evidence_uri, content_digest, subject_digest,
          record_json
        FROM evidence
        WHERE run_id = ?
      `)
      .all(runId) as SqlRow[];
  }

  #evidenceRecords(runId: string): EvidenceRecord[] {
    return this.#evidenceRows(runId).map(
      (row) => JSON.parse(text(row, "record_json")) as EvidenceRecord,
    );
  }

  #evidenceSetDigest(runId: string): Sha256Digest {
    return evidenceSetDigest(this.#evidenceRecords(runId));
  }

  #promotionRow(runId: string): SqlRow {
    const row = this.#db
      .prepare(`
        SELECT
          r.run_id, r.proposal_id, r.base_revision, r.base_digest,
          r.base_result_generation, r.required_evidence_json,
          r.require_approval, r.evidence_set_digest, r.state,
          h.desired_revision, h.desired_digest, h.result_generation,
          o.output_id, o.based_on_revision, o.based_on_digest,
          o.artifact_digest, o.bytes_verified,
          o.envelope_json output_envelope_json,
          a.approved, a.context_digest approval_context_digest,
          a.output_digest approval_output_digest,
          a.evidence_set_digest approval_evidence_set_digest,
          a.approval_digest, a.record_json approval_record_json,
          e.state execution_state,
          e.external_session_id execution_external_session_id,
          e.external_turn_id execution_external_turn_id,
          e.external_prompt_digest execution_external_prompt_digest,
          e.external_runtime_digest execution_external_runtime_digest
        FROM runs r
        JOIN proposal_heads h ON h.proposal_id = r.proposal_id
        LEFT JOIN outputs o ON o.run_id = r.run_id
        LEFT JOIN approvals a ON a.run_id = r.run_id
        LEFT JOIN run_executions e ON e.run_id = r.run_id
        WHERE r.run_id = ?
      `)
      .get(runId) as SqlRow | undefined;

    if (!row) {
      throw new Error(`Unknown run: ${runId}`);
    }
    return row;
  }

  #gate(
    runId: string,
  ):
    | { ready: false; reason: string; row: SqlRow }
    | { ready: true; row: SqlRow } {
    const row = this.#promotionRow(runId);

    if (text(row, "state") === "promoted") {
      return { ready: false, reason: "run_already_promoted", row };
    }
    const executionState = optionalText(row, "execution_state");
    if (executionState !== null && executionState !== "CANDIDATE_READY") {
      const reason =
        executionState === "CANCELLED"
          ? "execution_cancelled"
          : executionState === "FAILED"
            ? "execution_failed"
            : "execution_not_candidate_ready";
      return { ready: false, reason, row };
    }
    if (row.based_on_revision === null || row.based_on_revision === undefined) {
      return { ready: false, reason: "missing_output", row };
    }
    const outputEnvelopeJson = optionalText(row, "output_envelope_json");
    let outputEnvelope: OutputEnvelope | undefined;
    if (outputEnvelopeJson !== null) {
      try {
        outputEnvelope = JSON.parse(outputEnvelopeJson) as OutputEnvelope;
      } catch {
        outputEnvelope = undefined;
      }
    }
    if (outputEnvelope === undefined) {
      return { ready: false, reason: "invalid_output", row };
    }
    const outcomeKind = outputEnvelope.metadata?.outcome_kind;
    if (outcomeKind !== undefined && outcomeKind !== "candidate") {
      return { ready: false, reason: "non_promotable_output", row };
    }
    if (executionState !== null) {
      const executionSessionId = optionalText(
        row,
        "execution_external_session_id",
      );
      const executionTurnId = optionalText(
        row,
        "execution_external_turn_id",
      );
      const executionPromptDigest = optionalDigest(
        row,
        "execution_external_prompt_digest",
      );
      const executionRuntimeDigest = optionalDigest(
        row,
        "execution_external_runtime_digest",
      );
      if (
        executionSessionId === null ||
        executionTurnId === null ||
        executionPromptDigest === null ||
        executionRuntimeDigest === null ||
        outputEnvelope?.agentSessionId !== executionSessionId ||
        outputEnvelope.agentTurnId !== executionTurnId
      ) {
        return {
          ready: false,
          reason: "execution_output_binding_mismatch",
          row,
        };
      }
    }
    if (
      number(row, "based_on_revision") !== number(row, "base_revision") ||
      text(row, "based_on_digest") !== text(row, "base_digest")
    ) {
      return { ready: false, reason: "output_context_mismatch", row };
    }
    if (
      number(row, "desired_revision") !== number(row, "base_revision") ||
      text(row, "desired_digest") !== text(row, "base_digest")
    ) {
      return { ready: false, reason: "stale_context", row };
    }
    if (number(row, "bytes_verified") !== 1) {
      return { ready: false, reason: "output_bytes_unverified", row };
    }
    if (
      number(row, "result_generation") !==
      number(row, "base_result_generation")
    ) {
      return { ready: false, reason: "result_head_advanced", row };
    }

    const requiredKinds = JSON.parse(
      text(row, "required_evidence_json"),
    ) as string[];
    const evidence = this.#evidenceRecords(runId);
    const evidenceSetDigest = this.#evidenceSetDigest(runId);
    if (text(row, "evidence_set_digest") !== evidenceSetDigest) {
      return {
        ready: false,
        reason: "evidence_set_digest_mismatch",
        row,
      };
    }
    // A required verification kind is promotion-grade only when it comes from
    // the trusted CI ingress. Agent, human and system records may still be
    // retained as supplemental evidence, but they cannot satisfy a frozen
    // promotion policy by asserting that their own checks passed.
    const trustedPresentKinds = new Set(
      evidence
        .filter((item) => item.passed && item.producer.kind === "ci")
        .map((item) => item.kind),
    );
    if (
      evidence.length === 0 ||
      evidence.some((item) => !item.passed) ||
      requiredKinds.some((kind) => !trustedPresentKinds.has(kind)) ||
      evidence.some(
        (item) =>
          item.runId !== runId ||
          item.outputId !== text(row, "output_id") ||
          item.outputDigest !== text(row, "artifact_digest") ||
          item.basedOn.revision !== number(row, "based_on_revision") ||
          item.basedOn.digest !== text(row, "based_on_digest"),
      )
    ) {
      return { ready: false, reason: "evidence_failed_or_missing", row };
    }

    if (number(row, "require_approval") === 1) {
      const approvalJson = optionalText(row, "approval_record_json");
      if (approvalJson === null) {
        return { ready: false, reason: "approval_missing", row };
      }
      const approval = JSON.parse(approvalJson) as Approval;
      const approvalDigest = optionalDigest(row, "approval_digest");
      if (
        approval.decision !== "approved" ||
        approvalDigest === null ||
        sha256Digest(approval) !== approvalDigest
      ) {
        return { ready: false, reason: "approval_missing", row };
      }
      if (
        approval.runId !== runId ||
        approval.proposalId !== text(row, "proposal_id") ||
        approval.outputId !== text(row, "output_id") ||
        approval.basedOn.revision !== number(row, "base_revision") ||
        approval.basedOn.digest !== text(row, "base_digest") ||
        approval.outputDigest !== text(row, "artifact_digest") ||
        approval.evidenceSetDigest !== text(row, "evidence_set_digest")
      ) {
        return { ready: false, reason: "approval_binding_mismatch", row };
      }
    }

    return { ready: true, row };
  }

  #makePromotionDecision(
    row: SqlRow,
    idempotencyKey: string,
    status: "promoted" | "hold" | "rejected",
    reason: string,
  ): PromotionDecision {
    const approvalDigest = optionalDigest(row, "approval_digest");
    const outputId = optionalText(row, "output_id");
    const outputDigest = optionalDigest(row, "artifact_digest");
    const base = {
      protocolVersion: PROTOCOL_VERSION,
      decisionId: `decision_${randomUUID()}`,
      idempotencyKey,
      proposalId: text(row, "proposal_id"),
      runId: text(row, "run_id"),
      basedOn: {
        revision: number(row, "base_revision"),
        digest: digestText(row, "base_digest"),
      },
      observedCurrentContext: {
        revision: number(row, "desired_revision"),
        digest: digestText(row, "desired_digest"),
      },
      expectedResultGeneration: number(row, "base_result_generation"),
      evidenceSetDigest: digestText(row, "evidence_set_digest"),
      ...(approvalDigest === null ? {} : { approvalDigest }),
      reasons: [reason],
      decidedAt: now(),
    };

    if (status === "promoted") {
      if (outputId === null || outputDigest === null) {
        throw new Error("A promoted decision requires an output.");
      }
      return {
        ...base,
        status,
        outputId,
        outputDigest,
        resultingResultGeneration: number(row, "result_generation") + 1,
      };
    }

    return outputId === null || outputDigest === null
      ? { ...base, status }
      : { ...base, status, outputId, outputDigest };
  }

  #receipt(
    idempotencyKey: string,
    requestDigest: string,
    runId: string,
  ): PromotionDecision | null {
    const row = this.#db
      .prepare(`
        SELECT request_digest, response_json
        FROM command_receipts
        WHERE idempotency_key = ?
      `)
      .get(idempotencyKey) as SqlRow | undefined;
    if (!row) return null;
    if (text(row, "request_digest") !== requestDigest) {
      return this.#makePromotionDecision(
        this.#promotionRow(runId),
        idempotencyKey,
        "rejected",
        "idempotency_key_reused_with_different_request",
      );
    }
    return JSON.parse(text(row, "response_json")) as PromotionDecision;
  }

  #migrate(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS proposal_heads (
        proposal_id TEXT PRIMARY KEY,
        desired_revision INTEGER NOT NULL,
        desired_digest TEXT NOT NULL,
        current_result_run_id TEXT,
        current_result_digest TEXT,
        current_result_context_revision INTEGER,
        current_result_context_digest TEXT,
        result_generation INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS contexts (
        proposal_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        digest TEXT NOT NULL,
        manifest_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (proposal_id, revision)
      );

      CREATE TABLE IF NOT EXISTS runs (
        run_id TEXT PRIMARY KEY,
        proposal_id TEXT NOT NULL,
        base_revision INTEGER NOT NULL,
        base_digest TEXT NOT NULL,
        base_result_generation INTEGER NOT NULL,
        agent_json TEXT NOT NULL,
        required_evidence_json TEXT NOT NULL,
        require_approval INTEGER NOT NULL,
        evidence_set_digest TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('running', 'promoted')),
        task_kind TEXT NOT NULL DEFAULT 'implementation',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS run_executions (
        run_id TEXT PRIMARY KEY,
        adapter_id TEXT NOT NULL,
        external_task_id TEXT NOT NULL,
        external_session_id TEXT NOT NULL,
        external_turn_id TEXT,
        external_prompt_digest TEXT,
        external_runtime_digest TEXT,
        external_execution_id TEXT,
        state TEXT NOT NULL CHECK (
          state IN (
            'CREATED', 'STARTING', 'RUNNING',
            'CANDIDATE_READY', 'FAILED', 'CANCELLED'
          )
        ),
        terminal_reason TEXT,
        context_revision INTEGER NOT NULL,
        context_digest TEXT NOT NULL,
        worktrees_json TEXT NOT NULL,
        deadline_at TEXT,
        source_updated_at TEXT,
        metadata_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES runs(run_id),
        UNIQUE (adapter_id, external_session_id)
      );

      CREATE INDEX IF NOT EXISTS idx_run_executions_open
      ON run_executions (adapter_id, state);

      CREATE TABLE IF NOT EXISTS external_event_inbox (
        adapter_id TEXT NOT NULL,
        event_key TEXT NOT NULL,
        run_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_digest TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        source_updated_at TEXT NOT NULL,
        ignored_as_stale INTEGER NOT NULL,
        observed_at TEXT NOT NULL,
        processed_at TEXT NOT NULL,
        PRIMARY KEY (adapter_id, event_key),
        FOREIGN KEY (run_id) REFERENCES run_executions(run_id)
      );

      CREATE INDEX IF NOT EXISTS idx_external_event_inbox_run
      ON external_event_inbox (run_id);

      CREATE TABLE IF NOT EXISTS outputs (
        output_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL UNIQUE,
        proposal_id TEXT NOT NULL,
        based_on_revision INTEGER NOT NULL,
        based_on_digest TEXT NOT NULL,
        based_on_result_generation INTEGER NOT NULL,
        artifact_uri TEXT NOT NULL,
        artifact_digest TEXT NOT NULL,
        envelope_json TEXT NOT NULL,
        bytes_verified INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES runs(run_id)
      );

      CREATE TABLE IF NOT EXISTS evidence (
        evidence_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        output_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        passed INTEGER NOT NULL,
        evidence_uri TEXT NOT NULL,
        content_digest TEXT NOT NULL,
        subject_digest TEXT NOT NULL,
        record_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES runs(run_id),
        FOREIGN KEY (output_id) REFERENCES outputs(output_id),
        UNIQUE (run_id, kind, evidence_uri, content_digest)
      );

      CREATE TABLE IF NOT EXISTS approvals (
        approval_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL UNIQUE,
        proposal_id TEXT NOT NULL,
        output_id TEXT NOT NULL,
        approver_id TEXT NOT NULL,
        actor_json TEXT NOT NULL,
        approved INTEGER NOT NULL,
        context_digest TEXT NOT NULL,
        output_digest TEXT NOT NULL,
        evidence_set_digest TEXT NOT NULL,
        approval_digest TEXT NOT NULL,
        record_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES runs(run_id),
        FOREIGN KEY (output_id) REFERENCES outputs(output_id)
      );

      CREATE TABLE IF NOT EXISTS promotions (
        decision_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL UNIQUE,
        output_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        proposal_id TEXT NOT NULL,
        context_revision INTEGER NOT NULL,
        context_digest TEXT NOT NULL,
        result_digest TEXT NOT NULL,
        evidence_set_digest TEXT NOT NULL,
        approval_digest TEXT,
        resulting_generation INTEGER NOT NULL,
        decision_json TEXT NOT NULL,
        promoted_at TEXT NOT NULL,
        FOREIGN KEY (run_id) REFERENCES runs(run_id),
        FOREIGN KEY (output_id) REFERENCES outputs(output_id)
      );

      CREATE TABLE IF NOT EXISTS command_receipts (
        idempotency_key TEXT PRIMARY KEY,
        request_digest TEXT NOT NULL,
        response_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS outbox (
        effect_key TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        dispatched_at TEXT
      );

      INSERT OR IGNORE INTO schema_migrations (version, applied_at)
      VALUES (1, CURRENT_TIMESTAMP);

      INSERT OR IGNORE INTO schema_migrations (version, applied_at)
      VALUES (2, CURRENT_TIMESTAMP);
    `);

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const executionColumns = this.#db
        .prepare("PRAGMA table_info(run_executions)")
        .all() as SqlRow[];
      if (
        !executionColumns.some(
          (column) => text(column, "name") === "terminal_reason",
        )
      ) {
        this.#db.exec(
          "ALTER TABLE run_executions ADD COLUMN terminal_reason TEXT",
        );
      }
      this.#db
        .prepare(`
          INSERT OR IGNORE INTO schema_migrations (version, applied_at)
          VALUES (3, CURRENT_TIMESTAMP)
        `)
        .run();
      if (
        !executionColumns.some(
          (column) => text(column, "name") === "external_turn_id",
        )
      ) {
        this.#db.exec(
          "ALTER TABLE run_executions ADD COLUMN external_turn_id TEXT",
        );
      }
      this.#db
        .prepare(`
          INSERT OR IGNORE INTO schema_migrations (version, applied_at)
          VALUES (4, CURRENT_TIMESTAMP)
        `)
        .run();
      if (
        !executionColumns.some(
          (column) => text(column, "name") === "external_prompt_digest",
        )
      ) {
        this.#db.exec(
          "ALTER TABLE run_executions ADD COLUMN external_prompt_digest TEXT",
        );
      }
      this.#db
        .prepare(`
          INSERT OR IGNORE INTO schema_migrations (version, applied_at)
          VALUES (5, CURRENT_TIMESTAMP)
        `)
        .run();
      if (
        !executionColumns.some(
          (column) => text(column, "name") === "external_runtime_digest",
        )
      ) {
        this.#db.exec(
          "ALTER TABLE run_executions ADD COLUMN external_runtime_digest TEXT",
        );
      }
      this.#db
        .prepare(`
          INSERT OR IGNORE INTO schema_migrations (version, applied_at)
          VALUES (6, CURRENT_TIMESTAMP)
        `)
        .run();
      const runColumns = this.#db
        .prepare("PRAGMA table_info(runs)")
        .all() as SqlRow[];
      if (
        !runColumns.some(
          (column) => text(column, "name") === "task_kind",
        )
      ) {
        this.#db.exec(
          "ALTER TABLE runs ADD COLUMN task_kind TEXT NOT NULL DEFAULT 'implementation'",
        );
      }
      this.#db
        .prepare(`
          INSERT OR IGNORE INTO schema_migrations (version, applied_at)
          VALUES (7, CURRENT_TIMESTAMP)
        `)
        .run();
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }
}
