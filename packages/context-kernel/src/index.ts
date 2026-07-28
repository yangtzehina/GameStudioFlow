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
  summary?: string;
  metadata?: Readonly<Record<string, JsonValue>>;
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
          require_approval, evidence_set_digest, state, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)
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

  recordOutput(runId: string, input: RecordOutputInput): OutputEnvelope {
    assertPositiveSafeInteger(input.basedOn.revision, "output.basedOn.revision");
    assertDigest(input.basedOn.digest, "output.basedOn.digest");
    const artifact = normalizeContentRef(input.artifact, "output.artifact");
    if (input.outputId !== undefined) {
      assertNonEmpty(input.outputId, "output.outputId");
    }
    if (input.agentSessionId !== undefined) {
      assertNonEmpty(input.agentSessionId, "output.agentSessionId");
    }
    if (input.producedAt !== undefined) {
      assertNonEmpty(input.producedAt, "output.producedAt");
    }
    if (input.summary !== undefined && typeof input.summary !== "string") {
      throw new Error("output.summary must be a string.");
    }
    const metadata = normalizeMetadata(input.metadata, "output.metadata");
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
      this.#assertMutableRun(runId);
      const run = this.#db
        .prepare(`
          SELECT proposal_id, base_result_generation
          FROM runs
          WHERE run_id = ?
        `)
        .get(runId) as SqlRow | undefined;
      if (!run) {
        throw new Error(`Unknown run: ${runId}`);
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
        producedAt: input.producedAt ?? now(),
        ...(input.agentSessionId === undefined
          ? {}
          : { agentSessionId: input.agentSessionId }),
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
          a.approved, a.context_digest approval_context_digest,
          a.output_digest approval_output_digest,
          a.evidence_set_digest approval_evidence_set_digest,
          a.approval_digest, a.record_json approval_record_json
        FROM runs r
        JOIN proposal_heads h ON h.proposal_id = r.proposal_id
        LEFT JOIN outputs o ON o.run_id = r.run_id
        LEFT JOIN approvals a ON a.run_id = r.run_id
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
    if (row.based_on_revision === null || row.based_on_revision === undefined) {
      return { ready: false, reason: "missing_output", row };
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
    const presentKinds = new Set(evidence.map((item) => item.kind));
    if (
      evidence.length === 0 ||
      evidence.some((item) => !item.passed) ||
      requiredKinds.some((kind) => !presentKinds.has(kind)) ||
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
        created_at TEXT NOT NULL
      );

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
    `);
  }
}
