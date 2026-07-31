import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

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
  readonly runId: string;
  readonly idempotencyKey: string;
  readonly sourcePostId: string;
  readonly requesterUserId: string;
  readonly channelId: string;
  readonly rootPostId: string;
  readonly repositoryAlias: string;
  readonly proposalId: string;
  readonly mode: MattermostBindingMode;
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
  readonly idempotencyKey: string;
  readonly channelId: string;
  readonly rootPostId: string;
  readonly message: string;
  readonly props?: Readonly<Record<string, unknown>>;
  readonly attempts: number;
}

type SqlRow = Record<string, unknown>;
const INBOX_PROCESSING_LEASE_MS = 5 * 60 * 1_000;

const CREATE_BINDINGS_TABLE = `
  CREATE TABLE IF NOT EXISTS mattermost_run_bindings (
    run_id TEXT PRIMARY KEY,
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

function now(): string {
  return new Date().toISOString();
}

function assertNonEmpty(value: string, name: string): void {
  if (value.trim() === "") throw new Error(`${name} must not be empty`);
}

function bindingFromRow(row: SqlRow): MattermostRunBinding {
  const outputId = optionalString(row, "output_id");
  const outputDigest = optionalString(row, "output_digest");
  const response = optionalString(row, "response");
  const error = optionalString(row, "error");
  return {
    runId: stringValue(row, "run_id"),
    idempotencyKey: stringValue(row, "idempotency_key"),
    sourcePostId: stringValue(row, "source_post_id"),
    requesterUserId: stringValue(row, "requester_user_id"),
    channelId: stringValue(row, "channel_id"),
    rootPostId: stringValue(row, "root_post_id"),
    repositoryAlias: stringValue(row, "repository_alias"),
    proposalId: stringValue(row, "proposal_id"),
    mode: stringValue(row, "mode") as MattermostBindingMode,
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

  constructor(filename: string) {
    this.#db = new DatabaseSync(filename);
    this.#db.exec("PRAGMA foreign_keys = ON");
    this.#db.exec("PRAGMA busy_timeout = 5000");
    if (filename !== ":memory:") this.#db.exec("PRAGMA journal_mode = WAL");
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
    `).run(channelId, lastSweepAt, now());
    return this.channelCursor(channelId) ?? lastSweepAt;
  }

  claimPost(postId: string, payloadDigest: string): boolean {
    assertNonEmpty(postId, "postId");
    assertNonEmpty(payloadDigest, "payloadDigest");
    const timestamp = now();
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
      new Date(Date.now() - INBOX_PROCESSING_LEASE_MS).toISOString(),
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
    `).run(state, error ?? null, now(), postId);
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
    const timestamp = now();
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
        const timestamp = now();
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
    `).run(runId, now(), draftId);
    return this.draft(draftId);
  }

  bindRun(
    input: Omit<MattermostRunBinding, "createdAt" | "updatedAt" | "mode"> & {
      readonly mode?: MattermostBindingMode;
    },
  ): MattermostRunBinding {
    const mode = input.mode ?? "implementation";
    if (mode !== "implementation" && mode !== "agent_request") {
      throw new Error(`Unsupported Mattermost binding mode: ${String(mode)}`);
    }
    if (input.response !== undefined) {
      assertNonEmpty(input.response, "response");
    }
    const existing = this.bindingByIdempotencyKey(input.idempotencyKey);
    if (existing !== undefined) {
      if (existing.runId !== input.runId) {
        throw new Error("Mattermost idempotency key is already bound to another run");
      }
      return existing;
    }
    const timestamp = now();
    this.#db.prepare(`
      INSERT INTO mattermost_run_bindings (
        run_id, idempotency_key, source_post_id, requester_user_id,
        channel_id, root_post_id, repository_alias, proposal_id, mode, state,
        output_id, output_digest, response, error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.runId,
      input.idempotencyKey,
      input.sourcePostId,
      input.requesterUserId,
      input.channelId,
      input.rootPostId,
      input.repositoryAlias,
      input.proposalId,
      mode,
      input.state,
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
      now(),
      runId,
    );
    return this.binding(runId);
  }

  enqueueOutbox(input: {
    readonly idempotencyKey: string;
    readonly channelId: string;
    readonly rootPostId: string;
    readonly message: string;
    readonly props?: Readonly<Record<string, unknown>>;
  }): MattermostOutboxItem {
    for (const [name, value] of Object.entries({
      idempotencyKey: input.idempotencyKey,
      channelId: input.channelId,
      rootPostId: input.rootPostId,
      message: input.message,
    })) {
      assertNonEmpty(value, name);
    }
    const id = `outbox_${randomUUID()}`;
    const timestamp = now();
    this.#db.prepare(`
      INSERT INTO mattermost_outbox (
        id, idempotency_key, channel_id, root_post_id, message, props_json,
        state, attempts, next_attempt_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)
      ON CONFLICT(idempotency_key) DO NOTHING
    `).run(
      id,
      input.idempotencyKey,
      input.channelId,
      input.rootPostId,
      input.message,
      input.props === undefined ? null : JSON.stringify(input.props),
      timestamp,
      timestamp,
      timestamp,
    );
    const row = this.#db.prepare(`
      SELECT * FROM mattermost_outbox WHERE idempotency_key = ?
    `).get(input.idempotencyKey) as SqlRow | undefined;
    if (row === undefined) throw new Error("Mattermost outbox enqueue failed");
    return this.#outboxFromRow(row);
  }

  pendingOutbox(limit = 20): readonly MattermostOutboxItem[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new Error("Mattermost outbox limit must be between 1 and 100");
    }
    const rows = this.#db.prepare(`
      SELECT * FROM mattermost_outbox
      WHERE state = 'pending' AND next_attempt_at <= ?
      ORDER BY created_at, id
      LIMIT ?
    `).all(now(), limit) as SqlRow[];
    return rows.map((row) => this.#outboxFromRow(row));
  }

  markOutboxDelivered(id: string, postId: string): void {
    const result = this.#db.prepare(`
      UPDATE mattermost_outbox
      SET state = 'delivered', delivered_post_id = ?, updated_at = ?
      WHERE id = ? AND state = 'pending'
    `).run(postId, now(), id);
    if (result.changes !== 1) {
      throw new Error(`Mattermost outbox item is not pending: ${id}`);
    }
  }

  markOutboxFailed(id: string, error: string): void {
    const row = this.#db.prepare(`
      SELECT attempts FROM mattermost_outbox WHERE id = ? AND state = 'pending'
    `).get(id) as SqlRow | undefined;
    if (row === undefined) throw new Error(`Mattermost outbox item is not pending: ${id}`);
    const attempts = Number(row.attempts) + 1;
    const delay = Math.min(60_000, 1_000 * 2 ** Math.min(attempts - 1, 6));
    this.#db.prepare(`
      UPDATE mattermost_outbox
      SET attempts = ?, last_error = ?, next_attempt_at = ?, updated_at = ?
      WHERE id = ? AND state = 'pending'
    `).run(
      attempts,
      error.slice(0, 2_000),
      new Date(Date.now() + delay).toISOString(),
      now(),
      id,
    );
  }

  #outboxFromRow(row: SqlRow): MattermostOutboxItem {
    const props = optionalString(row, "props_json");
    return {
      id: stringValue(row, "id"),
      idempotencyKey: stringValue(row, "idempotency_key"),
      channelId: stringValue(row, "channel_id"),
      rootPostId: stringValue(row, "root_post_id"),
      message: stringValue(row, "message"),
      ...(props === undefined
        ? {}
        : { props: JSON.parse(props) as Readonly<Record<string, unknown>> }),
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
        idempotency_key TEXT NOT NULL UNIQUE,
        channel_id TEXT NOT NULL,
        root_post_id TEXT NOT NULL,
        message TEXT NOT NULL,
        props_json TEXT,
        state TEXT NOT NULL CHECK (state IN ('pending', 'delivered')),
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT NOT NULL,
        delivered_post_id TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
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
            run_id, idempotency_key, source_post_id, requester_user_id,
            channel_id, root_post_id, repository_alias, proposal_id, mode,
            state, output_id, output_digest, response, error, created_at,
            updated_at
          )
          SELECT
            run_id, idempotency_key, source_post_id, requester_user_id,
            channel_id, root_post_id, repository_alias, proposal_id, mode,
            state, output_id, output_digest, response, error, created_at,
            updated_at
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
      CREATE INDEX IF NOT EXISTS mattermost_run_bindings_channel_idx
      ON mattermost_run_bindings(channel_id, created_at);
    `);
  }
}
