export class KandevError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class KandevProtocolError extends KandevError {}

export const KANDEV_AUDITED_COMMIT =
  "5b2cd5954566fddf3ae1136f9a8ec2d12bc81324";

export class KandevCompatibilityError extends KandevProtocolError {
  readonly missingField: string;
  readonly issue: "missing" | "unexpected";
  readonly auditedCommit = KANDEV_AUDITED_COMMIT;

  constructor(
    missingField: string,
    context: string,
    issue: "missing" | "unexpected" = "missing",
  ) {
    super(
      `${context}.${missingField} is ${issue}. This Kandev build does not ` +
        "satisfy GameStudioFlow's background-agent settle contract; " +
        `pin Kandev to audited commit ${KANDEV_AUDITED_COMMIT} or a later ` +
        "compatible release. Kandev v0.82.0 is incompatible.",
    );
    this.missingField = missingField;
    this.issue = issue;
  }
}

export class KandevTimeoutError extends KandevError {
  readonly operation: string;
  readonly timeoutMs: number;

  constructor(operation: string, timeoutMs: number) {
    super(`Kandev ${operation} timed out after ${timeoutMs}ms.`);
    this.operation = operation;
    this.timeoutMs = timeoutMs;
  }
}

export class KandevConnectionClosedError extends KandevError {
  readonly code?: number;

  constructor(message = "Kandev WebSocket connection closed.", code?: number) {
    super(message);
    if (code !== undefined) {
      this.code = code;
    }
  }
}

export class KandevHttpError extends KandevError {
  readonly status: number;
  readonly method: string;
  readonly url: string;
  readonly responseBody?: unknown;

  constructor(
    method: string,
    url: string,
    status: number,
    message: string,
    responseBody?: unknown,
  ) {
    super(`Kandev HTTP ${method} ${url} failed (${status}): ${message}`);
    this.method = method;
    this.url = url;
    this.status = status;
    if (responseBody !== undefined) {
      this.responseBody = responseBody;
    }
  }
}

export class KandevCapabilityError extends KandevError {
  readonly agentName: string;
  readonly status: string;

  constructor(agentName: string, status: string, detail?: string) {
    super(
      `Kandev agent ${agentName} is not ready (${status})` +
        (detail === undefined ? "." : `: ${detail}`),
    );
    this.agentName = agentName;
    this.status = status;
  }
}

export class KandevRpcError extends KandevError {
  readonly action: string;
  readonly code: string;
  readonly details?: unknown;

  constructor(
    action: string,
    code: string,
    message: string,
    details?: unknown,
  ) {
    super(`Kandev WebSocket ${action} failed (${code}): ${message}`);
    this.action = action;
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}
