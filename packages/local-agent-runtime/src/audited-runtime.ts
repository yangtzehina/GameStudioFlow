import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  AGENT_RUNTIME_CONTRACT_VERSION,
  assertValidCancelTurnInput,
  assertValidExecutionSnapshot,
  assertValidFindOperationInput,
  assertValidMutationReceipt,
  assertValidPreparedExecution,
  assertValidPrepareExecutionInput,
  assertValidReadExecutionChangesInput,
  assertValidReadExecutionInput,
  assertValidRuntimeAttestation,
  assertValidRuntimeChangeSnapshot,
  assertValidRuntimeHint,
  assertValidRuntimePreflightInput,
  assertValidStartExecutionInput,
  assertValidStopExecutionInput,
  assertValidStopReceipt,
  assertValidSubscribeExecutionInput,
  runtimeAttestationDigest as canonicalRuntimeAttestationDigest,
  runtimeChangeFingerprint,
  runtimeMutationLedgerDigest,
  type AuditedAgentRuntimePort,
  type CancelTurnInput,
  type ExecutionSnapshot,
  type FindOperationInput,
  type MutationReceipt,
  type PrepareExecutionInput,
  type PreparedExecution,
  type ReadExecutionChangesInput,
  type ReadExecutionInput,
  type RuntimeAttestation,
  type RuntimeCapability,
  type RuntimeChangeFingerprintInput,
  type RuntimeChangeSnapshot,
  type RuntimeFileChange,
  type RuntimeHint,
  type RuntimeHintKind,
  type RuntimeHintListener,
  type RuntimeMessageSnapshot,
  type RuntimeMutationLedgerEntry,
  type RuntimeOperationReceipt,
  type RuntimePendingMutation,
  type RuntimeSubscription,
  type RuntimeTurnState,
  type StartExecutionInput,
  type StopExecutionInput,
  type StopReceipt,
  type SubscribeExecutionInput,
} from "@gamestudioflow/agent-runtime";
import {
  isSha256Digest,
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
  LocalAgentRuntimeOptions,
  LocalExecutionSnapshot,
  LocalMutationReceipt,
  LocalRuntimeEvent,
  LocalStopReceipt,
  ScriptedToolName,
} from "./internal-types.js";
import { LocalAgentRuntime as LocalAgentRuntimeCore } from "./runtime.js";
import { TrackedFileToolBroker } from "./tool-broker.js";

const CAPABILITIES = [
  "authoritative_read",
  "change_snapshot",
  "conditional_mutations",
  "hint_subscription",
  "irreversible_stop",
  "operation_lookup",
  "process_termination",
  "single_external_turn",
] as const satisfies readonly RuntimeCapability[];

const TOOL_EFFECTS: Readonly<Record<ScriptedToolName, "read" | "write">> = {
  list_tracked_files: "read",
  read_tracked_file: "read",
  replace_exact_text: "write",
  search_tracked_text: "read",
};

const TOOL_NAMES = Object.keys(TOOL_EFFECTS).sort() as ScriptedToolName[];
const GIT_READ_ENV = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  LANG: "C",
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
} as const;

function assertContract(version: string): void {
  if (version !== AGENT_RUNTIME_CONTRACT_VERSION) {
    throw new LocalAgentValidationError(
      `Unsupported Agent Runtime contract version: ${version}`,
    );
  }
}

function assertDigest(value: string, field: string): asserts value is Sha256Digest {
  if (!isSha256Digest(value)) {
    throw new LocalAgentValidationError(
      `${field} must be a lowercase sha256:<64 hex> digest.`,
    );
  }
}

function scenarioId(input: PrepareExecutionInput): string {
  const value = input.metadata?.["scenarioId"];
  if (value === undefined) return "default";
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new LocalAgentValidationError(
      "prepare.metadata.scenarioId must be a non-empty string.",
    );
  }
  return value;
}

function receiptState(snapshot: LocalExecutionSnapshot): MutationReceipt["state"] {
  return snapshot.state === "CANCELLED" ? "STOPPED" : snapshot.state;
}

function hintKind(event: LocalRuntimeEvent): RuntimeHintKind {
  if (event.type.startsWith("mutation.")) return "changes_available";
  if (
    event.type === "assistant.text" ||
    event.type.startsWith("tool.") ||
    event.type === "provider.error"
  ) {
    return "message_available";
  }
  if (event.type.endsWith("requested")) return "operation_recorded";
  return "state_changed";
}

function messageId(event: LocalRuntimeEvent): string {
  return `local_message_${event.digest.slice("sha256:".length, 30)}`;
}

function currentFileDigest(root: string, relativePath: string): Sha256Digest | undefined {
  const filename = path.resolve(root, relativePath);
  if (!filename.startsWith(`${path.resolve(root)}${path.sep}`)) return undefined;
  try {
    const stat = lstatSync(filename);
    if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
    return sha256Digest(readFileSync(filename));
  } catch {
    return undefined;
  }
}

function baseFileDigest(
  root: string,
  baseCommit: string,
  relativePath: string,
): Sha256Digest | undefined {
  try {
    return sha256Digest(
      execFileSync(
        "git",
        ["-C", root, "show", `${baseCommit}:${relativePath}`],
        {
          encoding: "buffer",
          maxBuffer: 8 * 1024 * 1024,
          env: GIT_READ_ENV,
        },
      ),
    );
  } catch {
    return undefined;
  }
}

function gitChanges(
  root: string,
  baseCommit: string,
): readonly { readonly code: string; readonly path: string }[] {
  const raw = execFileSync(
    "git",
    ["-C", root, "diff", "--name-status", "-z", "--no-renames", baseCommit, "--"],
    {
      encoding: "buffer",
      maxBuffer: 16 * 1024 * 1024,
      env: GIT_READ_ENV,
    },
  ).toString("utf8");
  const tokens = raw.split("\0").filter((token) => token.length > 0);
  const result: { code: string; path: string }[] = [];
  for (let index = 0; index < tokens.length; index += 2) {
    const code = tokens[index];
    const changedPath = tokens[index + 1];
    if (code === undefined || changedPath === undefined) {
      throw new LocalAgentIntegrityError("Git returned an incomplete name-status record.");
    }
    result.push({ code: code[0] ?? "?", path: changedPath });
  }
  const untracked = execFileSync(
    "git",
    ["-C", root, "ls-files", "--others", "--exclude-standard", "-z"],
    {
      encoding: "buffer",
      maxBuffer: 16 * 1024 * 1024,
      env: GIT_READ_ENV,
    },
  )
    .toString("utf8")
    .split("\0")
    .filter((entry) => entry.length > 0);
  result.push(...untracked.map((entry) => ({ code: "?", path: entry })));
  return result.sort((left, right) => left.path.localeCompare(right.path));
}

export class LocalAgentRuntime implements AuditedAgentRuntimePort {
  readonly #core: LocalAgentRuntimeCore;
  readonly #attestation: RuntimeAttestation;
  readonly #attestationDigest: Sha256Digest;
  readonly #now: () => string;

  constructor(options: LocalAgentRuntimeOptions) {
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#core = new LocalAgentRuntimeCore(options);
    const issuedAt = this.#now();
    const artifactDigest = options.artifactDigest === undefined
      ? sha256Digest("@gamestudioflow/local-agent-runtime@0.1.0")
      : options.artifactDigest;
    assertDigest(artifactDigest, "artifactDigest");
    this.#attestation = {
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      adapterId: "local-agent-sim",
      runtimeId: "gamestudioflow-local-agent-runtime",
      runtimeVersion: "0.1.0",
      runtimeArtifactDigest: artifactDigest,
      protocol: {
        name: "gamestudioflow-local-in-process",
        version: "1",
        transport: "in_process",
        artifactDigest,
      },
      provider: {
        providerId: "scripted",
        profileId: "deterministic-fixture",
        modelId: "scripted-v1",
      },
      sandbox: {
        kind: "tracked-file-tool-broker",
        enforced: true,
        filesystem: "brokered",
        network: "denied",
        process: "none",
        credentials: "none",
        attestationDigest: sha256Digest({
          filesystem: "tracked-files-only",
          network: "no-provider-network",
          process: "no-process-tool",
          credentials: "none",
        }),
      },
      capabilities: CAPABILITIES,
      tools: TOOL_NAMES.map((name) => ({
        name,
        effect: TOOL_EFFECTS[name],
        inputSchemaDigest: sha256Digest({
          name,
          additionalProperties: false,
        }),
      })),
      issuedAt,
    };
    assertValidRuntimeAttestation(this.#attestation);
    this.#attestationDigest = canonicalRuntimeAttestationDigest(this.#attestation);
  }

  runtimeAttestationDigest(): Sha256Digest {
    return this.#attestationDigest;
  }

  async preflight(input: Parameters<AuditedAgentRuntimePort["preflight"]>[0]): Promise<RuntimeAttestation> {
    assertValidRuntimePreflightInput(input);
    assertContract(input.contractVersion);
    const missing = input.requiredCapabilities.filter(
      (capability) => !CAPABILITIES.includes(capability),
    );
    if (missing.length > 0) {
      throw new LocalAgentValidationError(
        `Local runtime lacks required capabilities: ${missing.join(", ")}.`,
      );
    }
    return structuredClone(this.#attestation);
  }

  async findByOperationId(
    input: FindOperationInput,
  ): Promise<RuntimeOperationReceipt | undefined> {
    assertValidFindOperationInput(input);
    assertContract(input.contractVersion);
    const stored = await this.#core.findByOperationId(input);
    if (stored === undefined || stored.kind === "prepare") return undefined;
    const receipt = stored.receipt as unknown as LocalMutationReceipt | LocalStopReceipt;
    if (stored.kind === "stop") {
      const snapshot = await this.#core.read({ executionId: stored.executionId ?? "" });
      if (snapshot.state !== "STOPPED") return undefined;
      const result = this.#stopReceipt(receipt as LocalStopReceipt, snapshot);
      assertValidStopReceipt(result);
      return result;
    }
    const result = this.#mutationReceipt(receipt as LocalMutationReceipt);
    assertValidMutationReceipt(result);
    return result;
  }

  async prepare(input: PrepareExecutionInput): Promise<PreparedExecution> {
    assertValidPrepareExecutionInput(input);
    assertContract(input.contractVersion);
    if (input.expectedRevision !== 0) {
      throw new LocalAgentConflictError("prepare expectedRevision must be zero.");
    }
    assertDigest(input.requestDigest, "requestDigest");
    assertDigest(input.promptDigest, "promptDigest");
    assertDigest(input.runtimeAttestationDigest, "runtimeAttestationDigest");
    if (input.runtimeAttestationDigest !== this.#attestationDigest) {
      throw new LocalAgentIntegrityError(
        "prepare runtimeAttestationDigest does not match preflight.",
      );
    }
    // Construction performs all Git/worktree/symlink validation without mutating.
    new TrackedFileToolBroker(input.worktree.path, input.worktree.baseCommit, {
      recordIntent: () => undefined,
      recordApplied: () => undefined,
    });
    const prepared = await this.#core.prepare({
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      jobId: input.binding.runId,
      promptDigest: input.promptDigest,
      runtimeDigest: input.runtimeAttestationDigest,
      worktreePath: input.worktree.path,
      baseCommit: input.worktree.baseCommit,
      scenarioId: scenarioId(input),
      deadlineAt: input.deadlineAt,
    });
    const result: PreparedExecution = {
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      adapterId: "local-agent-sim",
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      runtimeAttestationDigest: input.runtimeAttestationDigest,
      jobId: prepared.jobId,
      sessionId: prepared.sessionId,
      executionId: prepared.executionId,
      turnId: prepared.turnId,
      binding: input.binding,
      worktree: input.worktree,
      promptDigest: input.promptDigest,
      revision: 1,
      state: "PREPARED",
      createdAt: prepared.createdAt,
    };
    assertValidPreparedExecution(result);
    return result;
  }

  async start(input: StartExecutionInput): Promise<MutationReceipt> {
    assertValidStartExecutionInput(input);
    assertContract(input.contractVersion);
    assertDigest(input.requestDigest, "requestDigest");
    assertDigest(input.promptDigest, "promptDigest");
    const snapshot = await this.#core.read({ executionId: input.executionId });
    if (input.promptDigest !== snapshot.promptDigest) {
      throw new LocalAgentIntegrityError("start promptDigest differs from prepare.");
    }
    const receipt = await this.#core.start({
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      sessionId: snapshot.sessionId,
      expectedRevision: input.expectedRevision,
      expectedTurnId: input.expectedTurnId,
      prompt: input.prompt,
    });
    const result = this.#mutationReceipt(receipt);
    assertValidMutationReceipt(result);
    return result;
  }

  async read(input: ReadExecutionInput): Promise<ExecutionSnapshot> {
    assertValidReadExecutionInput(input);
    assertContract(input.contractVersion);
    const snapshot = await this.#core.read(input);
    const events = await this.#core.journal(input);
    const result = this.#executionSnapshot(snapshot, events);
    assertValidExecutionSnapshot(result);
    return result;
  }

  async readChanges(input: ReadExecutionChangesInput): Promise<RuntimeChangeSnapshot> {
    assertValidReadExecutionChangesInput(input);
    assertContract(input.contractVersion);
    const snapshot = await this.#core.read(input);
    const events = await this.#core.journal(input);
    const internal = await this.#core.readChanges(input);
    const appliedIds = new Set(
      events
        .filter((event) => event.type === "mutation.applied")
        .map((event) => event.payload.mutationId)
        .filter((value): value is string => typeof value === "string"),
    );
    const ledgerEntries: RuntimeMutationLedgerEntry[] = [];
    for (const event of events) {
      if (event.type !== "mutation.intent") continue;
      const payload = event.payload;
      const mutationId = payload.mutationId;
      const toolCallId = payload.toolCallId;
      const toolName = payload.toolName;
      const changedPath = payload.path;
      const intentDigest = payload.intentDigest;
      const beforeDigest = payload.beforeDigest;
      const afterDigest = payload.afterDigest;
      if (
        typeof mutationId !== "string" ||
        typeof toolCallId !== "string" ||
        typeof toolName !== "string" ||
        typeof changedPath !== "string" ||
        typeof intentDigest !== "string" ||
        typeof beforeDigest !== "string" ||
        typeof afterDigest !== "string" ||
        !isSha256Digest(intentDigest) ||
        !isSha256Digest(beforeDigest) ||
        !isSha256Digest(afterDigest)
      ) {
        throw new LocalAgentIntegrityError("Mutation ledger event is malformed.");
      }
      ledgerEntries.push({
        mutationId,
        sequence: event.sequence,
        toolCallId,
        toolName,
        path: changedPath,
        state: appliedIds.has(mutationId) ? "APPLIED" : "INTENT_RECORDED",
        intentDigest,
        beforeDigest,
        afterDigest,
      });
    }
    const pendingCount = ledgerEntries.filter(
      (entry) => entry.state === "INTENT_RECORDED",
    ).length;
    const ledger = {
      intentCount: ledgerEntries.length,
      appliedCount: ledgerEntries.length - pendingCount,
      pendingCount,
      entries: ledgerEntries,
      headDigest: runtimeMutationLedgerDigest(ledgerEntries),
      complete: pendingCount === 0,
    };
    const changes = gitChanges(snapshot.worktreePath, snapshot.baseCommit);
    const files: RuntimeFileChange[] = changes.map((change) => {
      const baseDigest = baseFileDigest(
        snapshot.worktreePath,
        snapshot.baseCommit,
        change.path,
      );
      const currentDigest = currentFileDigest(snapshot.worktreePath, change.path);
      const status = change.code === "M"
        ? "modified"
        : change.code === "A"
          ? "added"
          : change.code === "D"
            ? "deleted"
            : change.code === "T"
              ? "type_changed"
              : change.code === "?"
                ? "untracked"
                : "modified";
      return {
        path: change.path,
        status,
        ...(baseDigest === undefined ? {} : { baseDigest }),
        ...(currentDigest === undefined ? {} : { currentDigest }),
      };
    });
    const appliedByPath = new Map<string, RuntimeMutationLedgerEntry>();
    for (const entry of ledgerEntries) {
      if (entry.state === "APPLIED") appliedByPath.set(entry.path, entry);
    }
    const diffCovered = files.every((file) => {
      const ledgerEntry = appliedByPath.get(file.path);
      return ledgerEntry !== undefined && file.currentDigest === ledgerEntry.afterDigest;
    });
    const ledgerCurrent = [...appliedByPath.values()].every(
      (entry) => currentFileDigest(snapshot.worktreePath, entry.path) === entry.afterDigest,
    );
    const headCommit = execFileSync(
      "git",
      ["-C", snapshot.worktreePath, "rev-parse", "HEAD"],
      { encoding: "utf8", env: GIT_READ_ENV },
    ).trim();
    const complete =
      internal.complete && ledger.complete && diffCovered && ledgerCurrent;
    const fingerprintInput: RuntimeChangeFingerprintInput = {
      executionId: snapshot.executionId,
      sessionId: snapshot.sessionId,
      turnId: snapshot.turnId,
      baseCommit: snapshot.baseCommit,
      headCommit,
      files,
      ledger,
      complete,
      truncated: !complete,
    };
    const result: RuntimeChangeSnapshot = {
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      ...fingerprintInput,
      revision: snapshot.revision,
      fingerprint: runtimeChangeFingerprint(fingerprintInput),
      observedAt: this.#now(),
    };
    assertValidRuntimeChangeSnapshot(result);
    return result;
  }

  async subscribe(
    input: SubscribeExecutionInput,
    listener: RuntimeHintListener,
  ): Promise<RuntimeSubscription> {
    assertValidSubscribeExecutionInput(input);
    assertContract(input.contractVersion);
    return this.#core.subscribe(input, (event) => {
      const hint: RuntimeHint = {
        contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
        executionId: input.executionId,
        sequence: event.sequence,
        kind: hintKind(event),
        emittedAt: event.occurredAt,
      };
      assertValidRuntimeHint(hint);
      listener(hint);
    });
  }

  async cancelTurn(input: CancelTurnInput): Promise<MutationReceipt> {
    assertValidCancelTurnInput(input);
    assertContract(input.contractVersion);
    const snapshot = await this.#core.read({ executionId: input.executionId });
    const receipt = await this.#core.cancelTurn({
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      sessionId: snapshot.sessionId,
      expectedRevision: input.expectedRevision,
      expectedTurnId: input.expectedTurnId,
      reason: input.reason,
    });
    const result = this.#mutationReceipt(receipt);
    assertValidMutationReceipt(result);
    return result;
  }

  async stop(input: StopExecutionInput): Promise<StopReceipt> {
    assertValidStopExecutionInput(input);
    assertContract(input.contractVersion);
    const snapshot = await this.#core.read({ executionId: input.executionId });
    const receipt = await this.#core.stop({
      operationId: input.operationId,
      requestDigest: input.requestDigest,
      sessionId: snapshot.sessionId,
      expectedRevision: input.expectedRevision,
      expectedTurnId: input.expectedTurnId,
      force: true,
      reason: input.reason,
    });
    const after = await this.#core.read({ executionId: input.executionId });
    const result = this.#stopReceipt(receipt, after);
    assertValidStopReceipt(result);
    return result;
  }

  async close(): Promise<void> {
    await this.#core.close();
  }

  #mutationReceipt(receipt: LocalMutationReceipt): MutationReceipt {
    return {
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      kind: receipt.kind,
      operationId: receipt.operationId,
      requestDigest: receipt.requestDigest as Sha256Digest,
      executionId: receipt.executionId,
      sessionId: receipt.sessionId,
      turnId: receipt.turnId,
      revision: receipt.revision,
      state: receipt.state === "CANCELLED" ? "STOPPED" : receipt.state,
      recordedAt: receipt.recordedAt,
    };
  }

  #stopReceipt(
    receipt: LocalStopReceipt,
    snapshot: LocalExecutionSnapshot,
  ): StopReceipt {
    if (snapshot.state !== "STOPPED" || snapshot.workerState !== "TERMINATED") {
      throw new LocalAgentIntegrityError(
        "stop returned before the worker reached irreversible termination.",
      );
    }
    return {
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      kind: "stop",
      operationId: receipt.operationId,
      requestDigest: receipt.requestDigest as Sha256Digest,
      executionId: receipt.executionId,
      sessionId: receipt.sessionId,
      turnId: receipt.turnId,
      revision: snapshot.revision,
      state: "STOPPED",
      irreversible: true,
      resumable: false,
      workerTerminated: true,
      stoppedAt: snapshot.stoppedAt ?? receipt.stoppedAt,
    };
  }

  #executionSnapshot(
    snapshot: LocalExecutionSnapshot,
    events: readonly LocalRuntimeEvent[],
  ): ExecutionSnapshot {
    const messages: RuntimeMessageSnapshot[] = [];
    const started = events.find((event) => event.type === "turn.started");
    if (snapshot.acceptedPromptCount === 1 && started !== undefined) {
      messages.push({
        messageId: messageId(started),
        turnId: snapshot.turnId,
        sequence: started.sequence,
        createdAt: started.occurredAt,
        kind: "prompt",
        role: "user",
        content: snapshot.prompt,
        contentDigest: snapshot.promptDigest as Sha256Digest,
      });
    }
    const lastTextSequence = Math.max(
      ...snapshot.messages
        .filter((message) => message.kind === "text")
        .map((message) => message.sequence),
      -1,
    );
    for (const message of snapshot.messages) {
      const event = events.find((candidate) => candidate.sequence === message.sequence);
      if (event === undefined) continue;
      if (message.kind === "text") {
        messages.push({
          messageId: messageId(event),
          turnId: snapshot.turnId,
          sequence: message.sequence,
          createdAt: message.createdAt,
          kind: "agent_text",
          role: "assistant",
          content: message.text,
          contentDigest: sha256Digest(message.text),
          final:
            message.sequence === lastTextSequence &&
            (snapshot.state === "IDLE" || snapshot.state === "STOPPED"),
        });
      } else if (message.kind === "tool_call") {
        messages.push({
          messageId: messageId(event),
          turnId: snapshot.turnId,
          sequence: message.sequence,
          createdAt: message.createdAt,
          kind: "tool_call",
          role: "assistant",
          callId: message.callId ?? "",
          toolName: message.toolName ?? "",
          inputDigest: sha256Digest(message.text),
          mutating: message.toolName === "replace_exact_text",
        });
      } else if (message.kind === "tool_result") {
        messages.push({
          messageId: messageId(event),
          turnId: snapshot.turnId,
          sequence: message.sequence,
          createdAt: message.createdAt,
          kind: "tool_result",
          role: "tool",
          callId: message.callId ?? "",
          toolName: message.toolName ?? "",
          outputDigest: sha256Digest(message.text),
          success: true,
          summary: message.text.slice(0, 512),
        });
      } else if (message.kind === "error") {
        messages.push({
          messageId: messageId(event),
          turnId: snapshot.turnId,
          sequence: message.sequence,
          createdAt: message.createdAt,
          kind: "error",
          role: "system",
          code: "PROVIDER_ERROR",
          message: message.text,
        });
      }
    }
    messages.sort((left, right) => left.sequence - right.sequence);
    const completed = events.findLast(
      (event) =>
        event.type === "turn.completed" || event.type === "turn.cancelled",
    );
    const turnState: RuntimeTurnState = snapshot.state === "PREPARED"
      ? "PREPARED"
      : snapshot.state === "RUNNING"
        ? "RUNNING"
        : events.some((event) => event.type === "turn.cancelled")
          ? "CANCELLED"
          : snapshot.state === "FAILED" || snapshot.state === "UNCERTAIN_SIDE_EFFECT"
            ? "FAILED"
            : "COMPLETED";
    const pendingMutations: RuntimePendingMutation[] = [];
    const appliedIds = new Set(
      events
        .filter((event) => event.type === "mutation.applied")
        .map((event) => event.payload.mutationId),
    );
    for (const event of events) {
      if (event.type !== "mutation.intent") continue;
      const mutationId = event.payload.mutationId;
      const toolCallId = event.payload.toolCallId;
      const toolName = event.payload.toolName;
      const intentDigest = event.payload.intentDigest;
      if (
        typeof mutationId === "string" &&
        typeof toolCallId === "string" &&
        typeof toolName === "string" &&
        typeof intentDigest === "string" &&
        isSha256Digest(intentDigest) &&
        !appliedIds.has(mutationId)
      ) {
        pendingMutations.push({
          mutationId,
          toolCallId,
          toolName,
          intentDigest,
          state: "INTENT_RECORDED",
        });
      }
    }
    const lastProvider = events.findLast((event) => event.type === "provider.cycle");
    const lastTool = events.findLast((event) => event.type === "tool.called");
    const lastToolCallId = lastTool?.payload.callId;
    const toolFinished =
      typeof lastToolCallId === "string" &&
      events.some(
        (event) =>
          (event.type === "tool.result" || event.type === "tool.error") &&
          event.payload.callId === lastToolCallId,
      );
    return {
      contractVersion: AGENT_RUNTIME_CONTRACT_VERSION,
      adapterId: "local-agent-sim",
      runtimeAttestationDigest: snapshot.runtimeDigest as Sha256Digest,
      jobId: snapshot.jobId,
      sessionId: snapshot.sessionId,
      executionId: snapshot.executionId,
      pinnedTurnId: snapshot.turnId,
      revision: snapshot.revision,
      state: receiptState(snapshot),
      acceptedPromptCount: snapshot.acceptedPromptCount,
      turns: [
        {
          turnId: snapshot.turnId,
          promptDigest: snapshot.promptDigest as Sha256Digest,
          state: turnState,
          firstSequence: events[0]?.sequence ?? 0,
          lastSequence: events.at(-1)?.sequence ?? 0,
          messageIds: messages.map((message) => message.messageId),
          ...(started === undefined ? {} : { startedAt: started.occurredAt }),
          ...(completed === undefined ? {} : { completedAt: completed.occurredAt }),
        },
      ],
      messages,
      ...(snapshot.providerActive && lastProvider !== undefined
        ? {
            activeProviderCall: {
              callId: `provider_${lastProvider.sequence}`,
              name: "scripted-provider",
              startedAt: lastProvider.occurredAt,
            },
          }
        : {}),
      ...(snapshot.toolActive && lastTool !== undefined && !toolFinished
        ? {
            activeToolCall: {
              callId: typeof lastToolCallId === "string" ? lastToolCallId : `tool_${lastTool.sequence}`,
              name:
                typeof lastTool.payload.toolName === "string"
                  ? lastTool.payload.toolName
                  : "unknown",
              startedAt: lastTool.occurredAt,
            },
          }
        : {}),
      pendingMutations,
      process: snapshot.workerState === "NOT_STARTED"
        ? { state: "NOT_STARTED" }
        : snapshot.isAgentRunning
          ? {
              state: "RUNNING",
              workerId: snapshot.executionId,
              ...(started === undefined ? {} : { startedAt: started.occurredAt }),
            }
          : snapshot.workerState === "LOST"
            ? { state: "UNKNOWN" }
            : {
                state: "TERMINATED",
                workerId: snapshot.executionId,
                ...(completed === undefined
                  ? { terminatedAt: snapshot.updatedAt }
                  : { terminatedAt: completed.occurredAt }),
              },
      journal: {
        // Journal bounds and its head must describe the same authoritative
        // event sequence. Messages are only a projection of that sequence and
        // deliberately omit lifecycle/provider/mutation events.
        firstSequence: events[0]?.sequence ?? 0,
        lastSequence: events.at(-1)?.sequence ?? 0,
        headDigest: (events.at(-1)?.digest ?? sha256Digest([])) as Sha256Digest,
        complete: true,
      },
      resumable: false,
      ...(snapshot.error === null
        ? {}
        : {
            failure: {
              code:
                snapshot.state === "UNCERTAIN_SIDE_EFFECT"
                  ? "UNCERTAIN_SIDE_EFFECT"
                  : "RUNTIME_FAILURE",
              message: snapshot.error,
              retryable: false,
            },
          }),
      observedAt: this.#now(),
    };
  }
}
