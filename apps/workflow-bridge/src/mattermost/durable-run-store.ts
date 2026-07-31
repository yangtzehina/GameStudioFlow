import { DatabaseSync } from "node:sqlite";

import type {
  MattermostRunStore,
  MattermostStoredRun,
} from "../application/mattermost-run-service.js";

type SqlRow = Record<string, unknown>;

const CREATE_RUNS_TABLE = `
  CREATE TABLE IF NOT EXISTS mattermost_service_runs (
    post_id TEXT PRIMARY KEY,
    request_digest TEXT NOT NULL,
    run_id TEXT NOT NULL UNIQUE,
    proposal_id TEXT NOT NULL,
    repo_alias TEXT NOT NULL,
    title TEXT NOT NULL,
    instruction TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'implementation' CHECK (
      mode IN ('implementation', 'agent_request')
    ),
    phase TEXT NOT NULL CHECK (
      phase IN (
        'queued', 'starting', 'running', 'candidate_ready', 'answered',
        'cancelling', 'cancelled', 'failed'
      )
    ),
    cancel_requested INTEGER NOT NULL CHECK (cancel_requested IN (0, 1)),
    cancel_reason TEXT,
    candidate_json TEXT,
    response_json TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deadline_at TEXT NOT NULL
  );
`;

function storedRunFromRow(row: SqlRow): MattermostStoredRun {
  const candidateJson = row.candidate_json;
  const responseJson = row.response_json;
  const error = row.error;
  const cancelReason = row.cancel_reason;
  return {
    postId: String(row.post_id),
    requestDigest: String(row.request_digest) as MattermostStoredRun["requestDigest"],
    runId: String(row.run_id),
    proposalId: String(row.proposal_id),
    repoAlias: String(row.repo_alias),
    mode: String(row.mode ?? "implementation") as MattermostStoredRun["mode"],
    title: String(row.title),
    instruction: String(row.instruction),
    phase: String(row.phase) as MattermostStoredRun["phase"],
    cancelRequested: Number(row.cancel_requested) === 1,
    ...(cancelReason === null || cancelReason === undefined
      ? {}
      : { cancelReason: String(cancelReason) }),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    deadlineAt: String(row.deadline_at),
    ...(candidateJson === null || candidateJson === undefined
      ? {}
      : { candidate: JSON.parse(String(candidateJson)) as NonNullable<MattermostStoredRun["candidate"]> }),
    ...(responseJson === null || responseJson === undefined
      ? {}
      : { response: JSON.parse(String(responseJson)) as NonNullable<MattermostStoredRun["response"]> }),
    ...(error === null || error === undefined ? {} : { error: String(error) }),
  };
}

function assertStoredRun(record: MattermostStoredRun): void {
  for (const [key, value] of Object.entries({
    postId: record.postId,
    requestDigest: record.requestDigest,
    runId: record.runId,
    proposalId: record.proposalId,
    repoAlias: record.repoAlias,
    mode: record.mode,
    title: record.title,
    instruction: record.instruction,
    phase: record.phase,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    deadlineAt: record.deadlineAt,
  })) {
    if (value.trim() === "") throw new Error(`${key} must not be empty`);
  }
  if (record.cancelReason !== undefined && record.cancelReason.trim() === "") {
    throw new Error("cancelReason must not be empty");
  }
  if (record.mode !== "implementation" && record.mode !== "agent_request") {
    throw new Error(`Unsupported Mattermost run mode: ${String(record.mode)}`);
  }
  if (record.response !== undefined && record.response.text.trim() === "") {
    throw new Error("response.text must not be empty");
  }
  if (record.candidate !== undefined && record.response !== undefined) {
    throw new Error("A run cannot contain both a candidate and an agent response");
  }
}

/** SQLite implementation of the run service's atomic lifecycle store port. */
export class SqliteMattermostRunStore implements MattermostRunStore {
  readonly #db: DatabaseSync;

  constructor(filename: string) {
    this.#db = new DatabaseSync(filename);
    this.#db.exec("PRAGMA busy_timeout = 5000");
    if (filename !== ":memory:") this.#db.exec("PRAGMA journal_mode = WAL");
    this.#db.exec(CREATE_RUNS_TABLE);
    const columns = this.#db.prepare(
      "PRAGMA table_info(mattermost_service_runs)",
    ).all() as SqlRow[];
    if (!columns.some((column) => String(column.name) === "cancel_reason")) {
      this.#db.exec(
        "ALTER TABLE mattermost_service_runs ADD COLUMN cancel_reason TEXT",
      );
    }
    if (!columns.some((column) => String(column.name) === "title")) {
      this.#db.exec("ALTER TABLE mattermost_service_runs ADD COLUMN title TEXT");
    }
    if (!columns.some((column) => String(column.name) === "instruction")) {
      this.#db.exec(
        "ALTER TABLE mattermost_service_runs ADD COLUMN instruction TEXT",
      );
    }
    if (!columns.some((column) => String(column.name) === "mode")) {
      this.#db.exec(`
        ALTER TABLE mattermost_service_runs
        ADD COLUMN mode TEXT NOT NULL DEFAULT 'implementation'
        CHECK (mode IN ('implementation', 'agent_request'))
      `);
    }
    if (!columns.some((column) => String(column.name) === "response_json")) {
      this.#db.exec(
        "ALTER TABLE mattermost_service_runs ADD COLUMN response_json TEXT",
      );
    }
    this.#db.exec(`
      UPDATE mattermost_service_runs
      SET phase = 'failed',
          error = COALESCE(error, 'Legacy run lacks recoverable prompt bytes')
      WHERE (title IS NULL OR instruction IS NULL)
        AND phase IN ('queued', 'starting', 'running', 'cancelling');
      UPDATE mattermost_service_runs
      SET title = COALESCE(title, '[legacy title unavailable]'),
          instruction = COALESCE(instruction, '[legacy instruction unavailable]')
      WHERE title IS NULL OR instruction IS NULL;
    `);
    const schema = this.#db.prepare(`
      SELECT sql FROM sqlite_master
      WHERE type = 'table' AND name = 'mattermost_service_runs'
    `).get() as SqlRow | undefined;
    if (!String(schema?.sql ?? "").includes("'answered'")) {
      this.#db.exec("BEGIN IMMEDIATE");
      try {
        this.#db.exec(`
          ALTER TABLE mattermost_service_runs
          RENAME TO mattermost_service_runs_legacy;
        `);
        this.#db.exec(CREATE_RUNS_TABLE);
        this.#db.exec(`
          INSERT INTO mattermost_service_runs (
            post_id, request_digest, run_id, proposal_id, repo_alias, title,
            instruction, mode, phase, cancel_requested, cancel_reason,
            candidate_json, response_json, error, created_at, updated_at,
            deadline_at
          )
          SELECT
            post_id, request_digest, run_id, proposal_id, repo_alias, title,
            instruction, mode, phase, cancel_requested, cancel_reason,
            candidate_json, response_json, error, created_at, updated_at,
            deadline_at
          FROM mattermost_service_runs_legacy;
          DROP TABLE mattermost_service_runs_legacy;
        `);
        this.#db.exec("COMMIT");
      } catch (error) {
        this.#db.exec("ROLLBACK");
        throw error;
      }
    }
  }

  close(): void {
    this.#db.close();
  }

  getByPostId(postId: string): MattermostStoredRun | undefined {
    const row = this.#db.prepare(`
      SELECT * FROM mattermost_service_runs WHERE post_id = ?
    `).get(postId) as SqlRow | undefined;
    return row === undefined ? undefined : storedRunFromRow(row);
  }

  getByRunId(runId: string): MattermostStoredRun | undefined {
    const row = this.#db.prepare(`
      SELECT * FROM mattermost_service_runs WHERE run_id = ?
    `).get(runId) as SqlRow | undefined;
    return row === undefined ? undefined : storedRunFromRow(row);
  }

  listActive(): readonly MattermostStoredRun[] {
    return (this.#db.prepare(`
      SELECT * FROM mattermost_service_runs
      WHERE phase IN ('queued', 'starting', 'running', 'cancelling')
      ORDER BY created_at, run_id
    `).all() as SqlRow[]).map(storedRunFromRow);
  }

  insert(record: MattermostStoredRun): void {
    assertStoredRun(record);
    try {
      this.#db.prepare(`
        INSERT INTO mattermost_service_runs (
          post_id, request_digest, run_id, proposal_id, repo_alias, title,
          instruction, mode, phase, cancel_requested, cancel_reason,
          candidate_json, response_json, error, created_at, updated_at,
          deadline_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        record.postId,
        record.requestDigest,
        record.runId,
        record.proposalId,
        record.repoAlias,
        record.title,
        record.instruction,
        record.mode,
        record.phase,
        record.cancelRequested ? 1 : 0,
        record.cancelReason ?? null,
        record.candidate === undefined ? null : JSON.stringify(record.candidate),
        record.response === undefined ? null : JSON.stringify(record.response),
        record.error ?? null,
        record.createdAt,
        record.updatedAt,
        record.deadlineAt,
      );
    } catch (error) {
      const existing = this.getByPostId(record.postId);
      if (existing !== undefined) {
        throw new Error(`Mattermost post is already registered: ${record.postId}`, {
          cause: error,
        });
      }
      throw error;
    }
  }

  update(
    runId: string,
    updater: (current: MattermostStoredRun) => MattermostStoredRun,
  ): MattermostStoredRun {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.getByRunId(runId);
      if (current === undefined) {
        throw new Error(`Unknown Mattermost run: ${runId}`);
      }
      const updated = updater(current);
      assertStoredRun(updated);
      if (updated.runId !== current.runId || updated.postId !== current.postId) {
        throw new Error("A Mattermost run update cannot change its identity");
      }
      const result = this.#db.prepare(`
        UPDATE mattermost_service_runs SET
          request_digest = ?, proposal_id = ?, repo_alias = ?, title = ?,
          instruction = ?, mode = ?, phase = ?, cancel_requested = ?,
          cancel_reason = ?, candidate_json = ?, response_json = ?, error = ?,
          created_at = ?, updated_at = ?, deadline_at = ?
        WHERE run_id = ?
      `).run(
        updated.requestDigest,
        updated.proposalId,
        updated.repoAlias,
        updated.title,
        updated.instruction,
        updated.mode,
        updated.phase,
        updated.cancelRequested ? 1 : 0,
        updated.cancelReason ?? null,
        updated.candidate === undefined ? null : JSON.stringify(updated.candidate),
        updated.response === undefined ? null : JSON.stringify(updated.response),
        updated.error ?? null,
        updated.createdAt,
        updated.updatedAt,
        updated.deadlineAt,
        runId,
      );
      if (result.changes !== 1) throw new Error(`Unknown Mattermost run: ${runId}`);
      const stored = this.getByRunId(runId);
      if (stored === undefined) throw new Error(`Unknown Mattermost run: ${runId}`);
      this.#db.exec("COMMIT");
      return stored;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }
}
