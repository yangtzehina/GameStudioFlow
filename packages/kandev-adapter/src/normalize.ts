import type {
  KandevNotification,
  KandevSessionState,
  KandevTaskState,
  NormalizedKandevEvent,
  NormalizedKandevEventKind,
  NormalizedSessionState,
  NormalizedTaskState,
} from "./types.js";
import { isRecord } from "./wire.js";

const SESSION_STATES: Readonly<
  Record<KandevSessionState, NormalizedSessionState>
> = {
  CREATED: "created",
  STARTING: "starting",
  RUNNING: "running",
  IDLE: "idle",
  WAITING_FOR_INPUT: "waiting_for_input",
  COMPLETED: "completed",
  FAILED: "failed",
  CANCELLED: "cancelled",
};

const TASK_STATES: Readonly<Record<KandevTaskState, NormalizedTaskState>> = {
  TODO: "todo",
  CREATED: "created",
  SCHEDULING: "scheduling",
  IN_PROGRESS: "in_progress",
  REVIEW: "review",
  BLOCKED: "blocked",
  WAITING_FOR_INPUT: "waiting_for_input",
  COMPLETED: "completed",
  FAILED: "failed",
  CANCELLED: "cancelled",
};

export function normalizeSessionState(
  value: unknown,
): NormalizedSessionState | null {
  if (typeof value !== "string") return null;
  return SESSION_STATES[value as KandevSessionState] ?? null;
}

export function normalizeTaskState(
  value: unknown,
): NormalizedTaskState | null {
  if (typeof value !== "string") return null;
  return TASK_STATES[value as KandevTaskState] ?? null;
}

function validTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value
    : undefined;
}

function segment(value: string): string {
  return encodeURIComponent(value);
}

function key(parts: readonly string[]): string {
  return `kandev:${parts.map(segment).join(":")}`;
}

interface EventParts {
  readonly kind: NormalizedKandevEventKind;
  readonly identity: readonly string[];
  readonly occurredAt: string;
  readonly taskId?: string;
  readonly sessionId?: string;
  readonly messageId?: string;
  readonly turnId?: string;
  readonly taskState?: NormalizedTaskState;
  readonly sessionState?: NormalizedSessionState;
  readonly hadOutput?: boolean;
}

function parseEvent(
  action: string,
  payload: unknown,
  envelopeTimestamp?: string,
): EventParts | null {
  if (!isRecord(payload)) return null;

  const eventTimestamp = validTimestamp(envelopeTimestamp)
    ? envelopeTimestamp
    : undefined;
  const taskId = text(payload.task_id);
  const sessionId = text(payload.session_id);

  if (
    action === "task.created" ||
    action === "task.updated" ||
    action === "task.deleted" ||
    action === "task.state_changed"
  ) {
    if (taskId === undefined) return null;
    const occurredAt = validTimestamp(payload.updated_at)
      ? payload.updated_at
      : eventTimestamp;
    if (occurredAt === undefined) return null;
    const taskState = normalizeTaskState(
      action === "task.state_changed"
        ? (payload.state ?? payload.new_state)
        : payload.state,
    );
    if (action !== "task.deleted" && taskState === null) return null;
    const kind = (
      {
        "task.created": "task_created",
        "task.updated": "task_updated",
        "task.deleted": "task_deleted",
        "task.state_changed": "task_state_changed",
      } as const
    )[action];
    return {
      kind,
      identity: [taskId, taskState ?? "deleted", occurredAt],
      occurredAt,
      taskId,
      ...(taskState === null ? {} : { taskState }),
    };
  }

  if (action === "session.state_changed") {
    if (taskId === undefined || sessionId === undefined) return null;
    const sessionState = normalizeSessionState(payload.new_state);
    const occurredAt = validTimestamp(payload.updated_at)
      ? payload.updated_at
      : eventTimestamp;
    if (sessionState === null || occurredAt === undefined) return null;
    return {
      kind: "session_state_changed",
      identity: [sessionId, sessionState, occurredAt],
      occurredAt,
      taskId,
      sessionId,
      sessionState,
    };
  }

  if (action === "session.activity_changed") {
    if (taskId === undefined || sessionId === undefined) return null;
    if (
      payload.foreground_activity !== null &&
      payload.foreground_activity !== undefined &&
      payload.foreground_activity !== "generating" &&
      payload.foreground_activity !== "background"
    ) {
      return null;
    }
    if (
      typeof payload.active_subagent_count !== "number" ||
      !Number.isSafeInteger(payload.active_subagent_count) ||
      payload.active_subagent_count < 0 ||
      eventTimestamp === undefined
    ) {
      return null;
    }
    return {
      kind: "session_activity_changed",
      identity: [
        sessionId,
        String(payload.foreground_activity ?? "idle"),
        String(payload.active_subagent_count),
        eventTimestamp,
      ],
      occurredAt: eventTimestamp,
      taskId,
      sessionId,
    };
  }

  if (
    action === "session.message.added" ||
    action === "session.message.updated" ||
    action === "session.message.deleted"
  ) {
    const messageId = text(payload.message_id);
    const occurredAt = validTimestamp(payload.updated_at)
      ? payload.updated_at
      : validTimestamp(payload.created_at)
        ? payload.created_at
        : eventTimestamp;
    if (
      taskId === undefined ||
      sessionId === undefined ||
      messageId === undefined ||
      occurredAt === undefined
    ) {
      return null;
    }
    const kind = (
      {
        "session.message.added": "message_added",
        "session.message.updated": "message_updated",
        "session.message.deleted": "message_deleted",
      } as const
    )[action];
    return {
      kind,
      identity: [sessionId, messageId, occurredAt],
      occurredAt,
      taskId,
      sessionId,
      messageId,
    };
  }

  if (
    action === "session.turn.started" ||
    action === "session.turn.completed"
  ) {
    const turnId = text(payload.id);
    const occurredAt =
      action === "session.turn.completed" &&
      validTimestamp(payload.completed_at)
        ? payload.completed_at
        : validTimestamp(payload.updated_at)
          ? payload.updated_at
          : eventTimestamp;
    if (
      taskId === undefined ||
      sessionId === undefined ||
      turnId === undefined ||
      occurredAt === undefined
    ) {
      return null;
    }
    const hadOutput = payload.had_output;
    if (
      action === "session.turn.completed" &&
      typeof hadOutput !== "boolean"
    ) {
      return null;
    }
    return {
      kind:
        action === "session.turn.started"
          ? "turn_started"
          : "turn_completed",
      identity: [sessionId, turnId, occurredAt],
      occurredAt,
      taskId,
      sessionId,
      turnId,
      ...(typeof hadOutput === "boolean" ? { hadOutput } : {}),
    };
  }

  if (action === "session.git.event") {
    const gitType = text(payload.type);
    const occurredAt = validTimestamp(payload.timestamp)
      ? payload.timestamp
      : eventTimestamp;
    if (
      sessionId === undefined ||
      gitType === undefined ||
      occurredAt === undefined
    ) {
      return null;
    }

    if (gitType === "status_update") {
      if (!isRecord(payload.status)) return null;
      const branch = text(payload.status.branch);
      if (branch === undefined) return null;
      return {
        kind: "git_status_updated",
        identity: [sessionId, gitType, branch, occurredAt],
        occurredAt,
        ...(taskId === undefined ? {} : { taskId }),
        sessionId,
      };
    }
    if (gitType === "commit_created") {
      if (!isRecord(payload.commit)) return null;
      const commitSha = text(payload.commit.commit_sha);
      if (commitSha === undefined) return null;
      return {
        kind: "git_commit_created",
        identity: [sessionId, gitType, commitSha],
        occurredAt,
        ...(taskId === undefined ? {} : { taskId }),
        sessionId,
      };
    }
    if (gitType === "commits_reset") {
      if (!isRecord(payload.reset)) return null;
      const previousHead = text(payload.reset.previous_head);
      const currentHead = text(payload.reset.current_head);
      if (previousHead === undefined || currentHead === undefined) return null;
      return {
        kind: "git_commits_reset",
        identity: [sessionId, gitType, previousHead, currentHead],
        occurredAt,
        ...(taskId === undefined ? {} : { taskId }),
        sessionId,
      };
    }
    if (gitType === "branch_switched") {
      if (!isRecord(payload.branch_switch)) return null;
      const currentBranch = text(payload.branch_switch.current_branch);
      const currentHead = text(payload.branch_switch.current_head);
      if (currentBranch === undefined || currentHead === undefined) return null;
      return {
        kind: "git_branch_switched",
        identity: [sessionId, gitType, currentBranch, currentHead],
        occurredAt,
        ...(taskId === undefined ? {} : { taskId }),
        sessionId,
      };
    }
    if (gitType === "snapshot_created") {
      if (!isRecord(payload.snapshot)) return null;
      const snapshotId = text(payload.snapshot.id);
      if (snapshotId === undefined) return null;
      return {
        kind: "git_snapshot_created",
        identity: [sessionId, gitType, snapshotId],
        occurredAt,
        ...(taskId === undefined ? {} : { taskId }),
        sessionId,
      };
    }
  }

  return null;
}

export function kandevEventKey(
  action: string,
  payload: unknown,
  envelopeTimestamp?: string,
): string | null {
  const parsed = parseEvent(action, payload, envelopeTimestamp);
  return parsed === null ? null : key([action, ...parsed.identity]);
}

export function normalizeNotification(
  notification: KandevNotification,
): NormalizedKandevEvent | null {
  if (
    notification.type !== "notification" ||
    typeof notification.action !== "string" ||
    notification.action.length === 0 ||
    !validTimestamp(notification.timestamp)
  ) {
    return null;
  }
  const parsed = parseEvent(
    notification.action,
    notification.payload,
    notification.timestamp,
  );
  if (parsed === null) return null;

  return {
    key: key([notification.action, ...parsed.identity]),
    kind: parsed.kind,
    source: "websocket_hint",
    authoritative: false,
    rawAction: notification.action,
    occurredAt: parsed.occurredAt,
    ...(parsed.taskId === undefined ? {} : { taskId: parsed.taskId }),
    ...(parsed.sessionId === undefined
      ? {}
      : { sessionId: parsed.sessionId }),
    ...(parsed.messageId === undefined
      ? {}
      : { messageId: parsed.messageId }),
    ...(parsed.turnId === undefined ? {} : { turnId: parsed.turnId }),
    ...(parsed.taskState === undefined
      ? {}
      : { taskState: parsed.taskState }),
    ...(parsed.sessionState === undefined
      ? {}
      : { sessionState: parsed.sessionState }),
    ...(parsed.hadOutput === undefined
      ? {}
      : { hadOutput: parsed.hadOutput }),
  };
}
