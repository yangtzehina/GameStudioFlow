import { DatabaseSync } from "node:sqlite";

import type {
  MattermostRunStore,
  MattermostRequestSource,
  MattermostStoredRun,
} from "./run-service.js";

type SqlRow = Record<string, unknown>;

const CREATE_RUNS_TABLE = `
  CREATE TABLE IF NOT EXISTS mattermost_service_runs (
    post_id TEXT PRIMARY KEY,
    request_digest TEXT NOT NULL,
    run_id TEXT NOT NULL UNIQUE,
    proposal_id TEXT NOT NULL,
    repo_alias TEXT NOT NULL,
    title TEXT,
    instruction TEXT,
    request_source TEXT NOT NULL DEFAULT 'legacy_inline_v1' CHECK (
      request_source IN ('legacy_inline_v1', 'conversation_trigger_v1')
    ),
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
    conversation_json TEXT,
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
  const conversationJson = row.conversation_json;
  const frozenConversation = conversationJson === null || conversationJson === undefined
    ? undefined
    : JSON.parse(String(conversationJson)) as NonNullable<MattermostStoredRun["frozenConversation"]>;
  const title = row.title === null || row.title === undefined
    ? undefined
    : String(row.title);
  const instruction = row.instruction === null || row.instruction === undefined
    ? undefined
    : String(row.instruction);
  const record: MattermostStoredRun = {
    postId: String(row.post_id),
    requestDigest: String(row.request_digest) as MattermostStoredRun["requestDigest"],
    runId: String(row.run_id),
    proposalId: String(row.proposal_id),
    repoAlias: String(row.repo_alias),
    mode: String(row.mode ?? "implementation") as MattermostStoredRun["mode"],
    requestSource: String(
      row.request_source ?? "legacy_inline_v1",
    ) as MattermostRequestSource,
    ...(title === undefined ? {} : { title }),
    ...(instruction === undefined ? {} : { instruction }),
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
    ...(frozenConversation === undefined
      ? {}
      : {
          frozenConversation,
          conversation: {
            digest: frozenConversation.artifact.digest,
            cutoff: frozenConversation.cutoff,
            policyVersion: frozenConversation.policyVersion,
          },
        }),
  };
  assertStoredRun(record);
  return record;
}

function assertStoredRun(record: MattermostStoredRun): void {
  for (const [key, value] of Object.entries({
    postId: record.postId,
    requestDigest: record.requestDigest,
    runId: record.runId,
    proposalId: record.proposalId,
    repoAlias: record.repoAlias,
    mode: record.mode,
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
  if (record.requestSource === "legacy_inline_v1") {
    if (
      record.title === undefined ||
      record.title.trim() === "" ||
      record.instruction === undefined ||
      record.instruction.trim() === ""
    ) {
      throw new Error("Legacy run lacks recoverable prompt bytes");
    }
  } else if (record.requestSource === "conversation_trigger_v1") {
    if (record.frozenConversation === undefined) {
      throw new Error("Conversation-trigger Run is missing its frozen context");
    }
    if (record.title !== undefined || record.instruction !== undefined) {
      throw new Error("Conversation-trigger Run must not persist request bodies");
    }
    const frozen = record.frozenConversation;
    for (const [name, value] of Object.entries({
      agentId: frozen.agentId,
      channelId: frozen.channelId,
      threadId: frozen.threadId,
      triggerPostId: frozen.triggerPostId,
      actorUserId: frozen.actorUserId,
      cutoff: frozen.cutoff,
      policyVersion: frozen.policyVersion,
      artifactKind: frozen.artifact.kind,
      artifactUri: frozen.artifact.uri,
      artifactDigest: frozen.artifact.digest,
    })) {
      if (typeof value !== "string" || value.trim() === "") {
        throw new Error(`Frozen conversation ${name} must not be empty`);
      }
    }
    if (
      frozen.provider !== "mattermost" ||
      frozen.artifact.kind !== "conversation/transcript+json" ||
      !/^sha256:[0-9a-f]{64}$/.test(frozen.artifact.digest) ||
      frozen.artifact.uri !==
        `cas://sha256/${frozen.artifact.digest.slice("sha256:".length)}`
    ) {
      throw new Error("Frozen conversation artifact or provider is invalid");
    }
    if (frozen.requestPostIds !== undefined) {
      if (
        frozen.requestPostIds.length === 0 ||
        new Set(frozen.requestPostIds).size !== frozen.requestPostIds.length ||
        frozen.requestPostIds.some((id) =>
          typeof id !== "string" || id.trim() === ""
        ) ||
        frozen.requestPostIds.at(-1) !== frozen.triggerPostId
      ) {
        throw new Error("Frozen conversation request set is invalid");
      }
    }
    if (
      record.conversation?.digest !== frozen.artifact.digest ||
      record.conversation.cutoff !== frozen.cutoff ||
      record.conversation.policyVersion !== frozen.policyVersion
    ) {
      throw new Error("Frozen conversation summary binding is inconsistent");
    }
  } else {
    throw new Error(
      `Unsupported Mattermost request source: ${String(record.requestSource)}`,
    );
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
    let columns = this.#db.prepare(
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
    if (!columns.some((column) => String(column.name) === "conversation_json")) {
      this.#db.exec(
        "ALTER TABLE mattermost_service_runs ADD COLUMN conversation_json TEXT",
      );
    }
    if (!columns.some((column) => String(column.name) === "request_source")) {
      this.#db.exec(`
        ALTER TABLE mattermost_service_runs
        ADD COLUMN request_source TEXT NOT NULL DEFAULT 'legacy_inline_v1'
        CHECK (request_source IN ('legacy_inline_v1', 'conversation_trigger_v1'))
      `);
    }
    columns = this.#db.prepare(
      "PRAGMA table_info(mattermost_service_runs)",
    ).all() as SqlRow[];
    const schema = this.#db.prepare(`
      SELECT sql FROM sqlite_master
      WHERE type = 'table' AND name = 'mattermost_service_runs'
    `).get() as SqlRow | undefined;
    const bodyColumnsRequireValues = columns.some((column) =>
      (String(column.name) === "title" || String(column.name) === "instruction") &&
      Number(column.notnull) === 1
    );
    if (
      !String(schema?.sql ?? "").includes("'answered'") ||
      bodyColumnsRequireValues
    ) {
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
            instruction, request_source, mode, phase, cancel_requested, cancel_reason,
            candidate_json, response_json, conversation_json, error, created_at, updated_at,
            deadline_at
          )
          SELECT
            post_id, request_digest, run_id, proposal_id, repo_alias, title,
            instruction, request_source, mode, phase, cancel_requested, cancel_reason,
            candidate_json, response_json, conversation_json, error, created_at, updated_at,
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
    this.#db.exec(`
      UPDATE mattermost_service_runs
      SET phase = 'failed',
          error = COALESCE(error, 'Legacy run lacks recoverable prompt bytes')
      WHERE request_source = 'legacy_inline_v1'
        AND (title IS NULL OR instruction IS NULL)
        AND phase IN ('queued', 'starting', 'running', 'cancelling');
    `);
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
          instruction, request_source, mode, phase, cancel_requested, cancel_reason,
          candidate_json, response_json, conversation_json, error, created_at, updated_at,
          deadline_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        record.postId,
        record.requestDigest,
        record.runId,
        record.proposalId,
        record.repoAlias,
        record.title ?? null,
        record.instruction ?? null,
        record.requestSource,
        record.mode,
        record.phase,
        record.cancelRequested ? 1 : 0,
        record.cancelReason ?? null,
        record.candidate === undefined ? null : JSON.stringify(record.candidate),
        record.response === undefined ? null : JSON.stringify(record.response),
        record.frozenConversation === undefined
          ? null
          : JSON.stringify(record.frozenConversation),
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
          instruction = ?, request_source = ?, mode = ?, phase = ?, cancel_requested = ?,
          cancel_reason = ?, candidate_json = ?, response_json = ?, conversation_json = ?, error = ?,
          created_at = ?, updated_at = ?, deadline_at = ?
        WHERE run_id = ?
      `).run(
        updated.requestDigest,
        updated.proposalId,
        updated.repoAlias,
        updated.title ?? null,
        updated.instruction ?? null,
        updated.requestSource,
        updated.mode,
        updated.phase,
        updated.cancelRequested ? 1 : 0,
        updated.cancelReason ?? null,
        updated.candidate === undefined ? null : JSON.stringify(updated.candidate),
        updated.response === undefined ? null : JSON.stringify(updated.response),
        updated.frozenConversation === undefined
          ? null
          : JSON.stringify(updated.frozenConversation),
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
