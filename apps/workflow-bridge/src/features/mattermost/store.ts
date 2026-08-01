import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import { canonicalJson } from "@gamestudioflow/protocol";

export type MattermostBindingState =
  | "queued"
  | "launching"
  | "running"
  | "candidate_ready"
  | "answered"
  | "failed"
  | "cancelled";

export type MattermostBindingMode = "implementation" | "agent_request";

export interface MattermostRunBinding {
  readonly agentId: string;
  readonly runId: string;
  readonly idempotencyKey: string;
  readonly sourcePostId: string;
  readonly requesterUserId: string;
  readonly channelId: string;
  readonly rootPostId: string;
  readonly repositoryAlias: string;
  readonly proposalId: string;
  readonly mode: MattermostBindingMode;
  readonly conversationDigest?: string;
  readonly conversationCutoff?: string;
  readonly conversationPolicyVersion?: string;
  /**
   * Highest exact Conversation offer durably bound to this Run. This records
   * model consumption independently from the remote reply-acknowledged cursor.
   */
  readonly conversationConsumedThroughSequence?: number;
  readonly state: MattermostBindingState;
  readonly outputId?: string;
  readonly outputDigest?: string;
  readonly response?: string;
  readonly error?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface MattermostRunDraft {
  readonly draftId: string;
  readonly sourcePostId: string;
  readonly requesterUserId: string;
  readonly channelId: string;
  readonly rootPostId: string;
  readonly repositoryAlias: string;
  readonly instruction: string;
  readonly title: string;
  readonly state: "pending" | "confirmed" | "rejected";
  readonly runId?: string;
  readonly createdAt: string;
  readonly decidedAt?: string;
}

export interface MattermostOutboxItem {
  readonly id: string;
  readonly agentId: string;
  readonly idempotencyKey: string;
  readonly channelId: string;
  readonly rootPostId: string;
  readonly message: string;
  readonly props?: Readonly<Record<string, unknown>>;
  readonly cursorCommit?: Readonly<{
    readonly consumerId: string;
    readonly provider: string;
    readonly channelId: string;
    readonly sequence: number;
  }>;
  readonly attempts: number;
}

export interface MattermostOutboxClaim {
  readonly claimId: string;
  readonly claimedAt: string;
  readonly expiresAt: string;
  /**
   * True when an earlier delivery may have reached Mattermost. Callers must
   * reconcile by idempotency key before attempting another POST.
   */
  readonly reconcileFirst: boolean;
  readonly item: MattermostOutboxItem;
}

export interface MattermostIntegrationStoreOptions {
  readonly now?: () => Date;
  readonly outboxClaimId?: () => string;
  readonly outboxClaimLeaseMs?: number;
}

type SqlRow = Record<string, unknown>;
const INBOX_PROCESSING_LEASE_MS = 5 * 60 * 1_000;
export const OUTBOX_CLAIM_LEASE_MS = 5 * 60 * 1_000;

const CREATE_BINDINGS_TABLE = `
  CREATE TABLE IF NOT EXISTS mattermost_run_bindings (
    run_id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL DEFAULT 'coding',
    idempotency_key TEXT NOT NULL UNIQUE,
    source_post_id TEXT NOT NULL,
    requester_user_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    root_post_id TEXT NOT NULL,
    repository_alias TEXT NOT NULL,
    proposal_id TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'implementation' CHECK (
      mode IN ('implementation', 'agent_request')
    ),
    conversation_digest TEXT,
    conversation_cutoff TEXT,
    conversation_policy_version TEXT,
    conversation_consumed_through_sequence INTEGER CHECK (
      conversation_consumed_through_sequence >= 1
    ),
    state TEXT NOT NULL CHECK (
      state IN (
        'queued', 'launching', 'running', 'candidate_ready', 'answered',
        'failed', 'cancelled'
      )
    ),
    output_id TEXT,
    output_digest TEXT,
    response TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

export class MattermostPostDigestConflictError extends Error {
  readonly postId: string;

  constructor(postId: string) {
    super("Mattermost post ID was reused with different content");
    this.name = "MattermostPostDigestConflictError";
    this.postId = postId;
  }
}

function stringValue(row: SqlRow, key: string): string {
  return String(row[key]);
}

function optionalString(row: SqlRow, key: string): string | undefined {
  const value = row[key];
  return value === null || value === undefined ? undefined : String(value);
}

function optionalPositiveInteger(row: SqlRow, key: string): number | undefined {
  const value = row[key];
  if (value === null || value === undefined) return undefined;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new Error(`Stored ${key} must be a positive safe integer`);
  }
  return number;
}

function assertNonEmpty(value: string, name: string): void {
  if (value.trim() === "") throw new Error(`${name} must not be empty`);
}

function bindingFromRow(row: SqlRow): MattermostRunBinding {
  const outputId = optionalString(row, "output_id");
  const outputDigest = optionalString(row, "output_digest");
  const response = optionalString(row, "response");
  const error = optionalString(row, "error");
  const conversationDigest = optionalString(row, "conversation_digest");
  const conversationCutoff = optionalString(row, "conversation_cutoff");
  const conversationPolicyVersion = optionalString(
    row,
    "conversation_policy_version",
  );
  const conversationConsumedThroughSequence = optionalPositiveInteger(
    row,
    "conversation_consumed_through_sequence",
  );
  return {
    agentId: optionalString(row, "agent_id") ?? "coding",
    runId: stringValue(row, "run_id"),
    idempotencyKey: stringValue(row, "idempotency_key"),
    sourcePostId: stringValue(row, "source_post_id"),
    requesterUserId: stringValue(row, "requester_user_id"),
    channelId: stringValue(row, "channel_id"),
    rootPostId: stringValue(row, "root_post_id"),
    repositoryAlias: stringValue(row, "repository_alias"),
    proposalId: stringValue(row, "proposal_id"),
    mode: stringValue(row, "mode") as MattermostBindingMode,
    ...(conversationDigest === undefined ? {} : { conversationDigest }),
    ...(conversationCutoff === undefined ? {} : { conversationCutoff }),
    ...(conversationPolicyVersion === undefined
      ? {}
      : { conversationPolicyVersion }),
    ...(conversationConsumedThroughSequence === undefined
      ? {}
      : { conversationConsumedThroughSequence }),
    state: stringValue(row, "state") as MattermostBindingState,
    ...(outputId === undefined ? {} : { outputId }),
    ...(outputDigest === undefined ? {} : { outputDigest }),
    ...(response === undefined ? {} : { response }),
    ...(error === undefined ? {} : { error }),
    createdAt: stringValue(row, "created_at"),
    updatedAt: stringValue(row, "updated_at"),
  };
}

function draftFromRow(row: SqlRow): MattermostRunDraft {
  const runId = optionalString(row, "run_id");
  const decidedAt = optionalString(row, "decided_at");
  return {
    draftId: stringValue(row, "draft_id"),
    sourcePostId: stringValue(row, "source_post_id"),
    requesterUserId: stringValue(row, "requester_user_id"),
    channelId: stringValue(row, "channel_id"),
    rootPostId: stringValue(row, "root_post_id"),
    repositoryAlias: stringValue(row, "repository_alias"),
    instruction: stringValue(row, "instruction"),
    title: stringValue(row, "title"),
    state: stringValue(row, "state") as MattermostRunDraft["state"],
    ...(runId === undefined ? {} : { runId }),
    createdAt: stringValue(row, "created_at"),
    ...(decidedAt === undefined ? {} : { decidedAt }),
  };
}

/**
 * Durable Mattermost transport state. Domain truth remains in ContextKernel;
 * these tables only own inbox deduplication, chat bindings, drafts and outbox.
 */
export class MattermostIntegrationStore {
  readonly #db: DatabaseSync;
  readonly #now: () => Date;
  readonly #outboxClaimId: () => string;
  readonly #outboxClaimLeaseMs: number;

  constructor(
    filename: string,
    options: MattermostIntegrationStoreOptions = {},
  ) {
    const leaseMs = options.outboxClaimLeaseMs ?? OUTBOX_CLAIM_LEASE_MS;
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) {
      throw new Error("outboxClaimLeaseMs must be a positive safe integer");
    }
    this.#db = new DatabaseSync(filename);
    this.#db.exec("PRAGMA foreign_keys = ON");
    this.#db.exec("PRAGMA busy_timeout = 5000");
    if (filename !== ":memory:") this.#db.exec("PRAGMA journal_mode = WAL");
    this.#now = options.now ?? (() => new Date());
    this.#outboxClaimId = options.outboxClaimId ??
      (() => `outbox_claim_${randomUUID()}`);
    this.#outboxClaimLeaseMs = leaseMs;
    this.#migrate();
  }

  close(): void {
    this.#db.close();
  }

  channelCursor(channelId: string): number | undefined {
    assertNonEmpty(channelId, "channelId");
    const row = this.#db.prepare(`
      SELECT last_sweep_at FROM mattermost_channel_cursors
      WHERE channel_id = ?
    `).get(channelId) as SqlRow | undefined;
    return row === undefined ? undefined : Number(row.last_sweep_at);
  }

  advanceChannelCursor(channelId: string, lastSweepAt: number): number {
    assertNonEmpty(channelId, "channelId");
    if (!Number.isSafeInteger(lastSweepAt) || lastSweepAt < 0) {
      throw new Error("lastSweepAt must be a non-negative safe integer");
    }
    this.#db.prepare(`
      INSERT INTO mattermost_channel_cursors (
        channel_id, last_sweep_at, updated_at
      ) VALUES (?, ?, ?)
      ON CONFLICT(channel_id) DO UPDATE SET
        last_sweep_at = MAX(last_sweep_at, excluded.last_sweep_at),
        updated_at = excluded.updated_at
    `).run(channelId, lastSweepAt, this.#timestamp());
    return this.channelCursor(channelId) ?? lastSweepAt;
  }

  claimPost(postId: string, payloadDigest: string): boolean {
    assertNonEmpty(postId, "postId");
    assertNonEmpty(payloadDigest, "payloadDigest");
    const timestamp = this.#timestamp();
    const result = this.#db.prepare(`
      INSERT INTO mattermost_inbox (
        post_id, payload_digest, state, received_at, updated_at
      ) VALUES (?, ?, 'processing', ?, ?)
      ON CONFLICT(post_id) DO NOTHING
    `).run(postId, payloadDigest, timestamp, timestamp);
    if (result.changes === 1) return true;
    const row = this.#db.prepare(`
      SELECT payload_digest FROM mattermost_inbox WHERE post_id = ?
    `).get(postId) as SqlRow | undefined;
    if (row === undefined || stringValue(row, "payload_digest") !== payloadDigest) {
      throw new MattermostPostDigestConflictError(postId);
    }
    const reclaimed = this.#db.prepare(`
      UPDATE mattermost_inbox
      SET state = 'processing', error = NULL, updated_at = ?
      WHERE post_id = ? AND payload_digest = ?
        AND state = 'processing' AND updated_at <= ?
    `).run(
      timestamp,
      postId,
      payloadDigest,
      new Date(this.#nowMilliseconds() - INBOX_PROCESSING_LEASE_MS).toISOString(),
    );
    return reclaimed.changes === 1;
  }

  postState(
    postId: string,
  ): "processing" | "completed" | "failed" | undefined {
    assertNonEmpty(postId, "postId");
    const row = this.#db.prepare(`
      SELECT state FROM mattermost_inbox WHERE post_id = ?
    `).get(postId) as SqlRow | undefined;
    if (row === undefined) return undefined;
    const state = stringValue(row, "state");
    if (state !== "processing" && state !== "completed" && state !== "failed") {
      throw new Error(`Unsupported Mattermost inbox state: ${state}`);
    }
    return state;
  }

  completePost(postId: string): void {
    this.#finishPost(postId, "completed");
  }

  failPost(postId: string, error: string): void {
    assertNonEmpty(error, "error");
    this.#finishPost(postId, "failed", error.slice(0, 2_000));
  }

  #finishPost(
    postId: string,
    state: "completed" | "failed",
    error?: string,
  ): void {
    const result = this.#db.prepare(`
      UPDATE mattermost_inbox
      SET state = ?, error = ?, updated_at = ?
      WHERE post_id = ?
    `).run(state, error ?? null, this.#timestamp(), postId);
    if (result.changes !== 1) throw new Error(`Unknown Mattermost post: ${postId}`);
  }

  createDraft(input: {
    readonly sourcePostId: string;
    readonly requesterUserId: string;
    readonly channelId: string;
    readonly rootPostId: string;
    readonly repositoryAlias: string;
    readonly instruction: string;
    readonly title: string;
  }): MattermostRunDraft {
    for (const [name, value] of Object.entries(input)) {
      assertNonEmpty(value, name);
    }
    const existing = this.#db.prepare(`
      SELECT * FROM mattermost_run_drafts WHERE source_post_id = ?
    `).get(input.sourcePostId) as SqlRow | undefined;
    if (existing !== undefined) {
      const draft = draftFromRow(existing);
      if (
        draft.requesterUserId !== input.requesterUserId ||
        draft.channelId !== input.channelId ||
        draft.rootPostId !== input.rootPostId ||
        draft.repositoryAlias !== input.repositoryAlias ||
        draft.instruction !== input.instruction ||
        draft.title !== input.title
      ) {
        throw new Error("Mattermost source post is already bound to another draft");
      }
      return draft;
    }
    const draftId = `draft_${randomUUID()}`;
    const timestamp = this.#timestamp();
    this.#db.prepare(`
      INSERT INTO mattermost_run_drafts (
        draft_id, source_post_id, requester_user_id, channel_id,
        root_post_id, repository_alias, instruction, title, state,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
    `).run(
      draftId,
      input.sourcePostId,
      input.requesterUserId,
      input.channelId,
      input.rootPostId,
      input.repositoryAlias,
      input.instruction,
      input.title,
      timestamp,
      timestamp,
    );
    return this.draft(draftId);
  }

  draft(draftId: string): MattermostRunDraft {
    const row = this.#db.prepare(`
      SELECT * FROM mattermost_run_drafts WHERE draft_id = ?
    `).get(draftId) as SqlRow | undefined;
    if (row === undefined) throw new Error(`Unknown Mattermost draft: ${draftId}`);
    return draftFromRow(row);
  }

  decideDraft(
    draftId: string,
    decision: "confirmed" | "rejected",
    actorUserId: string,
    channelId: string,
  ): MattermostRunDraft {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.draft(draftId);
      if (
        current.requesterUserId !== actorUserId ||
        current.channelId !== channelId
      ) {
        throw new Error("Only the draft author can decide it in its source channel");
      }
      if (current.state !== "pending" && current.state !== decision) {
        throw new Error(`Mattermost draft is already ${current.state}`);
      }
      if (current.state === "pending") {
        const timestamp = this.#timestamp();
        this.#db.prepare(`
          UPDATE mattermost_run_drafts
          SET state = ?, decided_at = ?, updated_at = ?
          WHERE draft_id = ? AND state = 'pending'
        `).run(decision, timestamp, timestamp, draftId);
      }
      const decided = this.draft(draftId);
      this.#db.exec("COMMIT");
      return decided;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  attachDraftRun(draftId: string, runId: string): MattermostRunDraft {
    const draft = this.draft(draftId);
    if (draft.state !== "confirmed") {
      throw new Error("Only a confirmed Mattermost draft can bind a run");
    }
    if (draft.runId !== undefined && draft.runId !== runId) {
      throw new Error("Mattermost draft is already bound to another run");
    }
    this.#db.prepare(`
      UPDATE mattermost_run_drafts
      SET run_id = ?, updated_at = ?
      WHERE draft_id = ?
    `).run(runId, this.#timestamp(), draftId);
    return this.draft(draftId);
  }

  bindRun(
    input: Omit<
      MattermostRunBinding,
      "createdAt" | "updatedAt" | "mode" | "agentId"
    > & {
      readonly agentId?: string;
      readonly mode?: MattermostBindingMode;
    },
  ): MattermostRunBinding {
    const agentId = input.agentId ?? "coding";
    const mode = input.mode ?? "implementation";
    if (mode !== "implementation" && mode !== "agent_request") {
      throw new Error(`Unsupported Mattermost binding mode: ${String(mode)}`);
    }
    if (input.response !== undefined) {
      assertNonEmpty(input.response, "response");
    }
    if (
      input.conversationConsumedThroughSequence !== undefined &&
      (!Number.isSafeInteger(input.conversationConsumedThroughSequence) ||
        input.conversationConsumedThroughSequence < 1)
    ) {
      throw new Error(
        "conversationConsumedThroughSequence must be a positive safe integer",
      );
    }
    const existing = this.bindingByIdempotencyKey(input.idempotencyKey);
    if (existing !== undefined) {
      if (existing.runId !== input.runId) {
        throw new Error("Mattermost idempotency key is already bound to another run");
      }
      if (
        existing.conversationConsumedThroughSequence !==
          input.conversationConsumedThroughSequence
      ) {
        throw new Error(
          "Mattermost idempotent binding disagrees on consumed Conversation offer",
        );
      }
      return existing;
    }
    const timestamp = this.#timestamp();
    this.#db.prepare(`
      INSERT INTO mattermost_run_bindings (
        run_id, agent_id, idempotency_key, source_post_id, requester_user_id,
        channel_id, root_post_id, repository_alias, proposal_id, mode, state,
        conversation_digest, conversation_cutoff, conversation_policy_version,
        conversation_consumed_through_sequence, output_id, output_digest,
        response, error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.runId,
      agentId,
      input.idempotencyKey,
      input.sourcePostId,
      input.requesterUserId,
      input.channelId,
      input.rootPostId,
      input.repositoryAlias,
      input.proposalId,
      mode,
      input.state,
      input.conversationDigest ?? null,
      input.conversationCutoff ?? null,
      input.conversationPolicyVersion ?? null,
      input.conversationConsumedThroughSequence ?? null,
      input.outputId ?? null,
      input.outputDigest ?? null,
      input.response ?? null,
      input.error ?? null,
      timestamp,
      timestamp,
    );
    return this.binding(input.runId);
  }

  binding(runId: string): MattermostRunBinding {
    const row = this.#db.prepare(`
      SELECT * FROM mattermost_run_bindings WHERE run_id = ?
    `).get(runId) as SqlRow | undefined;
    if (row === undefined) throw new Error(`Unknown Mattermost run: ${runId}`);
    return bindingFromRow(row);
  }

  bindingByIdempotencyKey(key: string): MattermostRunBinding | undefined {
    const row = this.#db.prepare(`
      SELECT * FROM mattermost_run_bindings WHERE idempotency_key = ?
    `).get(key) as SqlRow | undefined;
    return row === undefined ? undefined : bindingFromRow(row);
  }

  listBindings(
    states?: readonly MattermostBindingState[],
  ): readonly MattermostRunBinding[] {
    if (states === undefined) {
      return (this.#db.prepare(`
        SELECT * FROM mattermost_run_bindings ORDER BY created_at, run_id
      `).all() as SqlRow[]).map(bindingFromRow);
    }
    if (states.length === 0) return [];
    const supported = new Set<MattermostBindingState>([
      "queued",
      "launching",
      "running",
      "candidate_ready",
      "answered",
      "failed",
      "cancelled",
    ]);
    if (states.some((state) => !supported.has(state))) {
      throw new Error("Mattermost binding state filter is invalid");
    }
    const placeholders = states.map(() => "?").join(", ");
    return (this.#db.prepare(`
      SELECT * FROM mattermost_run_bindings
      WHERE state IN (${placeholders})
      ORDER BY created_at, run_id
    `).all(...states) as SqlRow[]).map(bindingFromRow);
  }

  listBindingsForThread(input: {
    readonly agentId: string;
    readonly channelId: string;
    readonly rootPostId: string;
    readonly states?: readonly MattermostBindingState[];
  }): readonly MattermostRunBinding[] {
    for (const [name, value] of Object.entries({
      agentId: input.agentId,
      channelId: input.channelId,
      rootPostId: input.rootPostId,
    })) {
      assertNonEmpty(value, name);
    }
    const allowed = new Set<MattermostBindingState>([
      "queued",
      "launching",
      "running",
      "candidate_ready",
      "answered",
      "failed",
      "cancelled",
    ]);
    const states = input.states;
    if (states !== undefined && states.some((state) => !allowed.has(state))) {
      throw new Error("Mattermost binding state filter is invalid");
    }
    if (states !== undefined && states.length === 0) return [];
    const stateClause = states === undefined
      ? ""
      : ` AND state IN (${states.map(() => "?").join(", ")})`;
    return (this.#db.prepare(`
      SELECT * FROM mattermost_run_bindings
      WHERE agent_id = ? AND channel_id = ? AND root_post_id = ?${stateClause}
      ORDER BY created_at, run_id
    `).all(input.agentId, input.channelId, input.rootPostId, ...(states ?? [])) as SqlRow[])
      .map(bindingFromRow);
  }

  updateBinding(
    runId: string,
    state: MattermostBindingState,
    values: {
      readonly outputId?: string;
      readonly outputDigest?: string;
      readonly response?: string;
      readonly error?: string;
    } = {},
  ): MattermostRunBinding {
    const current = this.binding(runId);
    if (values.response !== undefined) {
      assertNonEmpty(values.response, "response");
    }
    const allowed: Readonly<Record<MattermostBindingState, readonly MattermostBindingState[]>> = {
      // Reconciliation polls an authoritative service projection and may miss
      // short-lived intermediate phases. Forward skips are therefore valid;
      // regressions and transitions out of terminal states remain forbidden.
      queued: [
        "queued",
        "launching",
        "running",
        "candidate_ready",
        "answered",
        "failed",
        "cancelled",
      ],
      launching: [
        "launching",
        "running",
        "candidate_ready",
        "answered",
        "failed",
        "cancelled",
      ],
      running: ["running", "candidate_ready", "answered", "failed", "cancelled"],
      candidate_ready: ["candidate_ready"],
      answered: ["answered"],
      failed: ["failed"],
      cancelled: ["cancelled"],
    };
    if (!allowed[current.state].includes(state)) {
      throw new Error(`Invalid Mattermost run transition: ${current.state} -> ${state}`);
    }
    const response = values.response ?? current.response;
    if (state === "answered" && response === undefined) {
      throw new Error("An answered Mattermost binding requires response text");
    }
    this.#db.prepare(`
      UPDATE mattermost_run_bindings
      SET state = ?, output_id = ?, output_digest = ?, response = ?, error = ?,
          updated_at = ?
      WHERE run_id = ?
    `).run(
      state,
      values.outputId ?? current.outputId ?? null,
      values.outputDigest ?? current.outputDigest ?? null,
      response ?? null,
      values.error ?? current.error ?? null,
      this.#timestamp(),
      runId,
    );
    return this.binding(runId);
  }

  enqueueOutbox(input: {
    readonly agentId?: string;
    readonly idempotencyKey: string;
    readonly channelId: string;
    readonly rootPostId: string;
    readonly message: string;
    readonly props?: Readonly<Record<string, unknown>>;
    readonly cursorCommit?: Readonly<{
      readonly consumerId: string;
      readonly provider: string;
      readonly channelId: string;
      readonly sequence: number;
    }>;
  }): MattermostOutboxItem {
    const agentId = input.agentId ?? "coding";
    for (const [name, value] of Object.entries({
      idempotencyKey: input.idempotencyKey,
      channelId: input.channelId,
      rootPostId: input.rootPostId,
      message: input.message,
    })) {
      assertNonEmpty(value, name);
    }
    const id = `outbox_${randomUUID()}`;
    const timestamp = this.#timestamp();
    if (input.cursorCommit !== undefined) {
      for (const [name, value] of Object.entries({
        consumerId: input.cursorCommit.consumerId,
        provider: input.cursorCommit.provider,
        channelId: input.cursorCommit.channelId,
      })) assertNonEmpty(value, `cursorCommit.${name}`);
      if (
        input.cursorCommit.channelId !== input.channelId ||
        !Number.isSafeInteger(input.cursorCommit.sequence) ||
        input.cursorCommit.sequence < 1
      ) {
        throw new Error("Outbox cursor commit is invalid or belongs to another channel");
      }
    }
    this.#db.prepare(`
      INSERT INTO mattermost_outbox (
        id, agent_id, idempotency_key, channel_id, root_post_id, message, props_json,
        cursor_consumer_id, cursor_provider, cursor_channel_id, cursor_sequence,
        state, attempts, next_attempt_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)
      ON CONFLICT(idempotency_key) DO NOTHING
    `).run(
      id,
      agentId,
      input.idempotencyKey,
      input.channelId,
      input.rootPostId,
      input.message,
      JSON.stringify({
        ...(input.props ?? {}),
        gamestudioflow_agent_id: agentId,
        gamestudioflow_idempotency_key: input.idempotencyKey,
      }),
      input.cursorCommit?.consumerId ?? null,
      input.cursorCommit?.provider ?? null,
      input.cursorCommit?.channelId ?? null,
      input.cursorCommit?.sequence ?? null,
      timestamp,
      timestamp,
      timestamp,
    );
    const row = this.#db.prepare(`
      SELECT * FROM mattermost_outbox WHERE idempotency_key = ?
    `).get(input.idempotencyKey) as SqlRow | undefined;
    if (row === undefined) throw new Error("Mattermost outbox enqueue failed");
    const stored = this.#outboxFromRow(row);
    const expectedProps = {
      ...(input.props ?? {}),
      gamestudioflow_agent_id: agentId,
      gamestudioflow_idempotency_key: input.idempotencyKey,
    };
    if (
      stored.agentId !== agentId ||
      stored.channelId !== input.channelId ||
      stored.rootPostId !== input.rootPostId ||
      stored.message !== input.message ||
      canonicalJson(stored.props ?? {}) !== canonicalJson(expectedProps) ||
      canonicalJson(stored.cursorCommit ?? null) !==
        canonicalJson(input.cursorCommit ?? null)
    ) {
      throw new Error("Mattermost outbox idempotency key was reused with different content");
    }
    return stored;
  }

  pendingOutbox(limit = 20): readonly MattermostOutboxItem[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("Mattermost outbox limit must be between 1 and 100");
    }
    const timestamp = this.#timestamp();
    const rows = this.#db.prepare(`
      SELECT * FROM mattermost_outbox
      WHERE state = 'pending'
      ORDER BY created_at, rowid
      LIMIT ?
    `).all(limit) as SqlRow[];
    const due: SqlRow[] = [];
    for (const row of rows) {
      // Preserve one total delivery order. Skipping a backed-off predecessor
      // could advance a conversation committed cursor across an unconfirmed
      // reply and turn a recoverable failure into a permanent hole.
      if (stringValue(row, "next_attempt_at") > timestamp) break;
      due.push(row);
    }
    return due.map((row) => this.#outboxFromRow(row));
  }

  /**
   * Atomically leases the oldest pending outbox row. A backed-off or actively
   * leased predecessor blocks every newer row so cursor-bearing replies cannot
   * be delivered out of order.
   */
  claimNextOutbox(): MattermostOutboxClaim | undefined {
    const nowMs = this.#nowMilliseconds();
    const claimedAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + this.#outboxClaimLeaseMs).toISOString();

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.#db.prepare(`
        SELECT
          outbox.*,
          claims.claim_id AS active_claim_id,
          claims.claimed_at AS active_claimed_at,
          claims.expires_at AS active_claim_expires_at
        FROM mattermost_outbox AS outbox
        LEFT JOIN mattermost_outbox_claims AS claims
          ON claims.outbox_id = outbox.id
        WHERE outbox.state = 'pending'
        ORDER BY outbox.created_at, outbox.rowid
        LIMIT 1
      `).get() as SqlRow | undefined;
      if (row === undefined) {
        this.#db.exec("COMMIT");
        return undefined;
      }

      const nextAttemptAt = Date.parse(stringValue(row, "next_attempt_at"));
      if (!Number.isFinite(nextAttemptAt)) {
        throw new Error("Stored Mattermost outbox next attempt is invalid");
      }
      // The oldest row always owns the queue head, even during backoff.
      if (nextAttemptAt > nowMs) {
        this.#db.exec("COMMIT");
        return undefined;
      }

      const activeClaimId = optionalString(row, "active_claim_id");
      const activeClaimedAt = optionalString(row, "active_claimed_at");
      const activeClaimExpiresAt = optionalString(
        row,
        "active_claim_expires_at",
      );
      const activeClaimParts = [
        activeClaimId,
        activeClaimedAt,
        activeClaimExpiresAt,
      ];
      if (
        activeClaimParts.some((part) => part === undefined) &&
        activeClaimParts.some((part) => part !== undefined)
      ) {
        throw new Error("Stored Mattermost outbox claim is incomplete");
      }
      const previousClaim = activeClaimId !== undefined;
      if (previousClaim) {
        const previousExpiry = Date.parse(activeClaimExpiresAt ?? "");
        if (!Number.isFinite(previousExpiry)) {
          throw new Error("Stored Mattermost outbox claim expiry is invalid");
        }
        if (previousExpiry > nowMs) {
          this.#db.exec("COMMIT");
          return undefined;
        }
      }

      const claimId = this.#outboxClaimId();
      assertNonEmpty(claimId, "outbox claimId");
      if (claimId === activeClaimId) {
        throw new Error("Recovered Mattermost outbox claim must use a new claim ID");
      }
      if (previousClaim) {
        const result = this.#db.prepare(`
          UPDATE mattermost_outbox_claims
          SET claim_id = ?, claimed_at = ?, expires_at = ?
          WHERE outbox_id = ? AND claim_id = ? AND expires_at <= ?
        `).run(
          claimId,
          claimedAt,
          expiresAt,
          stringValue(row, "id"),
          activeClaimId,
          claimedAt,
        );
        if (result.changes !== 1) {
          throw new Error("Mattermost outbox claim recovery raced");
        }
      } else {
        this.#db.prepare(`
          INSERT INTO mattermost_outbox_claims (
            outbox_id, claim_id, claimed_at, expires_at
          ) VALUES (?, ?, ?, ?)
        `).run(stringValue(row, "id"), claimId, claimedAt, expiresAt);
      }

      const attempts = Number(row.attempts);
      if (!Number.isSafeInteger(attempts) || attempts < 0) {
        throw new Error("Stored Mattermost outbox attempts are invalid");
      }
      const claim: MattermostOutboxClaim = {
        claimId,
        claimedAt,
        expiresAt,
        reconcileFirst: previousClaim || attempts > 0,
        item: this.#outboxFromRow(row),
      };
      this.#db.exec("COMMIT");
      return claim;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Completes one still-live claim and releases its lease atomically. */
  completeOutboxClaim(claimId: string, postId: string): void {
    assertNonEmpty(claimId, "outbox claimId");
    assertNonEmpty(postId, "Mattermost delivered postId");
    const timestamp = this.#timestamp();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.#requireLiveOutboxClaim(claimId, timestamp);
      const result = this.#db.prepare(`
        UPDATE mattermost_outbox
        SET state = 'delivered', delivered_post_id = ?, updated_at = ?
        WHERE id = ? AND state = 'pending'
      `).run(postId, timestamp, stringValue(row, "outbox_id"));
      if (result.changes !== 1) {
        throw new Error(`Mattermost outbox claim is not pending: ${claimId}`);
      }
      this.#releaseOutboxClaim(claimId, stringValue(row, "outbox_id"));
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Records an uncertain/failed attempt, backs off, and releases the lease. */
  failOutboxClaim(claimId: string, error: string): void {
    assertNonEmpty(claimId, "outbox claimId");
    assertNonEmpty(error, "Mattermost outbox error");
    const nowMs = this.#nowMilliseconds();
    const timestamp = new Date(nowMs).toISOString();
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.#requireLiveOutboxClaim(claimId, timestamp);
      const attempts = Number(row.attempts) + 1;
      if (!Number.isSafeInteger(attempts) || attempts < 1) {
        throw new Error("Stored Mattermost outbox attempts are invalid");
      }
      const delay = Math.min(60_000, 1_000 * 2 ** Math.min(attempts - 1, 6));
      const result = this.#db.prepare(`
        UPDATE mattermost_outbox
        SET attempts = ?, last_error = ?, next_attempt_at = ?, updated_at = ?
        WHERE id = ? AND state = 'pending'
      `).run(
        attempts,
        error.slice(0, 2_000),
        new Date(nowMs + delay).toISOString(),
        timestamp,
        stringValue(row, "outbox_id"),
      );
      if (result.changes !== 1) {
        throw new Error(`Mattermost outbox claim is not pending: ${claimId}`);
      }
      this.#releaseOutboxClaim(claimId, stringValue(row, "outbox_id"));
      this.#db.exec("COMMIT");
    } catch (cause) {
      this.#db.exec("ROLLBACK");
      throw cause;
    }
  }

  markOutboxDelivered(id: string, postId: string): void {
    const result = this.#db.prepare(`
      UPDATE mattermost_outbox
      SET state = 'delivered', delivered_post_id = ?, updated_at = ?
      WHERE id = ? AND state = 'pending'
        AND NOT EXISTS (
          SELECT 1 FROM mattermost_outbox_claims WHERE outbox_id = ?
        )
    `).run(postId, this.#timestamp(), id, id);
    if (result.changes !== 1) {
      throw new Error(`Mattermost outbox item is not pending: ${id}`);
    }
  }

  markOutboxFailed(id: string, error: string): void {
    const row = this.#db.prepare(`
      SELECT attempts FROM mattermost_outbox WHERE id = ? AND state = 'pending'
        AND NOT EXISTS (
          SELECT 1 FROM mattermost_outbox_claims WHERE outbox_id = ?
        )
    `).get(id, id) as SqlRow | undefined;
    if (row === undefined) throw new Error(`Mattermost outbox item is not pending: ${id}`);
    const attempts = Number(row.attempts) + 1;
    const delay = Math.min(60_000, 1_000 * 2 ** Math.min(attempts - 1, 6));
    const result = this.#db.prepare(`
      UPDATE mattermost_outbox
      SET attempts = ?, last_error = ?, next_attempt_at = ?, updated_at = ?
      WHERE id = ? AND state = 'pending'
        AND NOT EXISTS (
          SELECT 1 FROM mattermost_outbox_claims WHERE outbox_id = ?
        )
    `).run(
      attempts,
      error.slice(0, 2_000),
      new Date(this.#nowMilliseconds() + delay).toISOString(),
      this.#timestamp(),
      id,
      id,
    );
    if (result.changes !== 1) {
      throw new Error(`Mattermost outbox item is not pending: ${id}`);
    }
  }

  #requireLiveOutboxClaim(claimId: string, timestamp: string): SqlRow {
    const row = this.#db.prepare(`
      SELECT
        claims.outbox_id,
        claims.expires_at,
        outbox.state,
        outbox.attempts
      FROM mattermost_outbox_claims AS claims
      JOIN mattermost_outbox AS outbox ON outbox.id = claims.outbox_id
      WHERE claims.claim_id = ?
    `).get(claimId) as SqlRow | undefined;
    if (row === undefined) {
      throw new Error(`Unknown Mattermost outbox claim: ${claimId}`);
    }
    if (stringValue(row, "state") !== "pending") {
      throw new Error(`Mattermost outbox claim is not pending: ${claimId}`);
    }
    const expiry = Date.parse(stringValue(row, "expires_at"));
    if (!Number.isFinite(expiry)) {
      throw new Error("Stored Mattermost outbox claim expiry is invalid");
    }
    if (expiry <= Date.parse(timestamp)) {
      throw new Error(`Mattermost outbox claim expired: ${claimId}`);
    }
    return row;
  }

  #releaseOutboxClaim(claimId: string, outboxId: string): void {
    const result = this.#db.prepare(`
      DELETE FROM mattermost_outbox_claims
      WHERE claim_id = ? AND outbox_id = ?
    `).run(claimId, outboxId);
    if (result.changes !== 1) {
      throw new Error(`Mattermost outbox claim release raced: ${claimId}`);
    }
  }

  #nowMilliseconds(): number {
    const value = this.#now();
    const milliseconds = value.getTime();
    if (!Number.isFinite(milliseconds)) {
      throw new Error("Mattermost store now() returned an invalid date");
    }
    return milliseconds;
  }

  #timestamp(): string {
    return new Date(this.#nowMilliseconds()).toISOString();
  }

  #outboxFromRow(row: SqlRow): MattermostOutboxItem {
    const props = optionalString(row, "props_json");
    const cursorConsumerId = optionalString(row, "cursor_consumer_id");
    const cursorProvider = optionalString(row, "cursor_provider");
    const cursorChannelId = optionalString(row, "cursor_channel_id");
    const cursorSequence = row.cursor_sequence === null ||
        row.cursor_sequence === undefined
      ? undefined
      : Number(row.cursor_sequence);
    const cursorParts = [
      cursorConsumerId,
      cursorProvider,
      cursorChannelId,
      cursorSequence,
    ];
    if (
      cursorParts.some((part) => part === undefined) &&
      cursorParts.some((part) => part !== undefined)
    ) {
      throw new Error("Stored Mattermost outbox cursor commit is incomplete");
    }
    return {
      id: stringValue(row, "id"),
      agentId: optionalString(row, "agent_id") ?? "coding",
      idempotencyKey: stringValue(row, "idempotency_key"),
      channelId: stringValue(row, "channel_id"),
      rootPostId: stringValue(row, "root_post_id"),
      message: stringValue(row, "message"),
      ...(props === undefined
        ? {}
        : { props: JSON.parse(props) as Readonly<Record<string, unknown>> }),
      ...(cursorConsumerId === undefined ||
          cursorProvider === undefined ||
          cursorChannelId === undefined ||
          cursorSequence === undefined
        ? {}
        : {
            cursorCommit: {
              consumerId: cursorConsumerId,
              provider: cursorProvider,
              channelId: cursorChannelId,
              sequence: cursorSequence,
            },
          }),
      attempts: Number(row.attempts),
    };
  }

  #migrate(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS mattermost_inbox (
        post_id TEXT PRIMARY KEY,
        payload_digest TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('processing', 'completed', 'failed')),
        error TEXT,
        received_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mattermost_channel_cursors (
        channel_id TEXT PRIMARY KEY,
        last_sweep_at INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mattermost_run_drafts (
        draft_id TEXT PRIMARY KEY,
        source_post_id TEXT NOT NULL UNIQUE,
        requester_user_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        root_post_id TEXT NOT NULL,
        repository_alias TEXT NOT NULL,
        instruction TEXT NOT NULL,
        title TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'confirmed', 'rejected')),
        run_id TEXT UNIQUE,
        decided_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mattermost_outbox (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL DEFAULT 'coding',
        idempotency_key TEXT NOT NULL UNIQUE,
        channel_id TEXT NOT NULL,
        root_post_id TEXT NOT NULL,
        message TEXT NOT NULL,
        props_json TEXT,
        cursor_consumer_id TEXT,
        cursor_provider TEXT,
        cursor_channel_id TEXT,
        cursor_sequence INTEGER,
        state TEXT NOT NULL CHECK (state IN ('pending', 'delivered')),
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT NOT NULL,
        delivered_post_id TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mattermost_outbox_claims (
        outbox_id TEXT PRIMARY KEY,
        claim_id TEXT NOT NULL UNIQUE,
        claimed_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        FOREIGN KEY (outbox_id) REFERENCES mattermost_outbox(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS mattermost_outbox_claims_expiry_idx
      ON mattermost_outbox_claims(expires_at, outbox_id);
    `);
    this.#db.exec(CREATE_BINDINGS_TABLE);
    const columns = this.#db.prepare(
      "PRAGMA table_info(mattermost_run_bindings)",
    ).all() as SqlRow[];
    if (!columns.some((column) => stringValue(column, "name") === "mode")) {
      this.#db.exec(`
        ALTER TABLE mattermost_run_bindings
        ADD COLUMN mode TEXT NOT NULL DEFAULT 'implementation'
        CHECK (mode IN ('implementation', 'agent_request'))
      `);
    }
    if (!columns.some((column) => stringValue(column, "name") === "response")) {
      this.#db.exec(
        "ALTER TABLE mattermost_run_bindings ADD COLUMN response TEXT",
      );
    }
    if (!columns.some((column) => stringValue(column, "name") === "agent_id")) {
      this.#db.exec(
        "ALTER TABLE mattermost_run_bindings ADD COLUMN agent_id TEXT NOT NULL DEFAULT 'coding'",
      );
    }
    if (!columns.some((column) => stringValue(column, "name") === "conversation_digest")) {
      this.#db.exec(
        "ALTER TABLE mattermost_run_bindings ADD COLUMN conversation_digest TEXT",
      );
    }
    if (!columns.some((column) => stringValue(column, "name") === "conversation_cutoff")) {
      this.#db.exec(
        "ALTER TABLE mattermost_run_bindings ADD COLUMN conversation_cutoff TEXT",
      );
    }
    if (!columns.some((column) => stringValue(column, "name") === "conversation_policy_version")) {
      this.#db.exec(
        "ALTER TABLE mattermost_run_bindings ADD COLUMN conversation_policy_version TEXT",
      );
    }
    if (!columns.some((column) =>
      stringValue(column, "name") === "conversation_consumed_through_sequence"
    )) {
      this.#db.exec(`
        ALTER TABLE mattermost_run_bindings
        ADD COLUMN conversation_consumed_through_sequence INTEGER
        CHECK (conversation_consumed_through_sequence >= 1)
      `);
    }
    const schema = this.#db.prepare(`
      SELECT sql FROM sqlite_master
      WHERE type = 'table' AND name = 'mattermost_run_bindings'
    `).get() as SqlRow | undefined;
    if (!String(schema?.sql ?? "").includes("'answered'")) {
      this.#db.exec("BEGIN IMMEDIATE");
      try {
        this.#db.exec(`
          DROP INDEX IF EXISTS mattermost_run_bindings_channel_idx;
          ALTER TABLE mattermost_run_bindings
          RENAME TO mattermost_run_bindings_legacy;
        `);
        this.#db.exec(CREATE_BINDINGS_TABLE);
        this.#db.exec(`
          INSERT INTO mattermost_run_bindings (
            run_id, agent_id, idempotency_key, source_post_id, requester_user_id,
            channel_id, root_post_id, repository_alias, proposal_id, mode,
            conversation_digest, conversation_cutoff, conversation_policy_version,
            conversation_consumed_through_sequence, state, output_id,
            output_digest, response, error, created_at, updated_at
          )
          SELECT
            run_id, agent_id, idempotency_key, source_post_id, requester_user_id,
            channel_id, root_post_id, repository_alias, proposal_id, mode,
            conversation_digest, conversation_cutoff, conversation_policy_version,
            conversation_consumed_through_sequence, state, output_id,
            output_digest, response, error, created_at, updated_at
          FROM mattermost_run_bindings_legacy;
          DROP TABLE mattermost_run_bindings_legacy;
        `);
        this.#db.exec("COMMIT");
      } catch (error) {
        this.#db.exec("ROLLBACK");
        throw error;
      }
    }
    this.#db.exec(`
      CREATE INDEX IF NOT EXISTS mattermost_run_bindings_thread_idx
      ON mattermost_run_bindings(agent_id, channel_id, root_post_id, created_at);
      CREATE INDEX IF NOT EXISTS mattermost_run_bindings_channel_idx
      ON mattermost_run_bindings(channel_id, created_at);
    `);
    const outboxColumns = this.#db.prepare(
      "PRAGMA table_info(mattermost_outbox)",
    ).all() as SqlRow[];
    if (!outboxColumns.some((column) => stringValue(column, "name") === "agent_id")) {
      this.#db.exec(
        "ALTER TABLE mattermost_outbox ADD COLUMN agent_id TEXT NOT NULL DEFAULT 'coding'",
      );
    }
    for (const [name, declaration] of [
      ["cursor_consumer_id", "TEXT"],
      ["cursor_provider", "TEXT"],
      ["cursor_channel_id", "TEXT"],
      ["cursor_sequence", "INTEGER"],
    ] as const) {
      if (!outboxColumns.some((column) => stringValue(column, "name") === name)) {
        this.#db.exec(
          `ALTER TABLE mattermost_outbox ADD COLUMN ${name} ${declaration}`,
        );
      }
    }
    // Older deployments wrote no stable Agent/idempotency props. Normalize
    // local rows in place so replaying a terminal status remains compatible;
    // pending legacy rows will also publish the reconciliation key.
    const legacyOutbox = this.#db.prepare(`
      SELECT id, agent_id, idempotency_key, props_json
      FROM mattermost_outbox
    `).all() as SqlRow[];
    const updateOutboxProps = this.#db.prepare(`
      UPDATE mattermost_outbox SET props_json = ? WHERE id = ?
    `);
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      for (const row of legacyOutbox) {
        const raw = optionalString(row, "props_json");
        const parsed = raw === undefined
          ? {}
          : JSON.parse(raw) as unknown;
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("Stored Mattermost outbox props are invalid");
        }
        const props = parsed as Record<string, unknown>;
        const agentId = stringValue(row, "agent_id");
        const idempotencyKey = stringValue(row, "idempotency_key");
        for (const [key, expected] of Object.entries({
          gamestudioflow_agent_id: agentId,
          gamestudioflow_idempotency_key: idempotencyKey,
        })) {
          if (props[key] !== undefined && props[key] !== expected) {
            throw new Error("Stored Mattermost outbox props conflict with identity");
          }
          props[key] = expected;
        }
        updateOutboxProps.run(canonicalJson(props), stringValue(row, "id"));
      }
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }
}
