export class LocalAgentRuntimeError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class LocalAgentValidationError extends LocalAgentRuntimeError {}

export class LocalAgentConflictError extends LocalAgentRuntimeError {}

export class LocalAgentIntegrityError extends LocalAgentRuntimeError {}

export class LocalAgentToolError extends LocalAgentRuntimeError {}

export class LocalAgentClosedError extends LocalAgentRuntimeError {
  constructor() {
    super("Local agent runtime is closed.");
  }
}
