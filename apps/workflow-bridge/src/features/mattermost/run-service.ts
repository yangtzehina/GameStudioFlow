import {
  canonicalJson,
  sha256Digest,
  type AgentRef,
  type Approval,
  type ApprovalActor,
  type OutputEnvelope,
  type PromotionDecision,
  type RunEnvelope,
  type Sha256Digest,
} from "@gamestudioflow/protocol";

import type {
  AgentRunOutcome,
  FrozenConversationContext,
  ManagedAgentRunBackendPort,
  ManagedAgentRuntimeAvailabilityPort,
} from "../../application/agent-runs/contracts.js";

export type MattermostRunPhase =
  | "queued"
  | "starting"
  | "running"
  | "candidate_ready"
  | "answered"
  | "cancelling"
  | "cancelled"
  | "failed";

export type MattermostRunMode = "implementation" | "agent_request";
export type MattermostRequestSource =
  | "legacy_inline_v1"
  | "conversation_trigger_v1";

export interface MattermostCandidateSummary {
  readonly outputId: string;
  readonly resultDigest: Sha256Digest;
  readonly producedAt: string;
  readonly summary?: string;
}

export interface MattermostAgentResponse {
  readonly outputId: string;
  readonly resultDigest: Sha256Digest;
  readonly producedAt: string;
  readonly text: string;
}

export interface MattermostRunStatus {
  readonly postId: string;
  readonly runId: string;
  readonly proposalId: string;
  readonly repoAlias: string;
  readonly mode: MattermostRunMode;
  readonly phase: MattermostRunPhase;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly deadlineAt: string;
  readonly candidate?: MattermostCandidateSummary;
  readonly response?: MattermostAgentResponse;
  readonly error?: string;
  readonly conversation?: Readonly<{
    readonly digest: Sha256Digest;
    readonly cutoff: string;
    readonly policyVersion: string;
  }>;
}

export interface MattermostStoredRun extends MattermostRunStatus {
  readonly requestDigest: Sha256Digest;
  readonly requestSource: MattermostRequestSource;
  /** Present only on rows written by pre-Conversation deployments. */
  readonly title?: string;
  /** Present only on rows written by pre-Conversation deployments. */
  readonly instruction?: string;
  readonly cancelRequested: boolean;
  readonly cancelReason?: string;
  readonly frozenConversation?: FrozenConversationContext;
}

/**
 * Atomic updates let a durable implementation preserve lifecycle transitions
 * without exposing database details to the Mattermost transport adapter.
 */
export interface MattermostRunStore {
  getByPostId(postId: string): MattermostStoredRun | undefined;
  getByRunId(runId: string): MattermostStoredRun | undefined;
  listActive(): readonly MattermostStoredRun[];
  insert(record: MattermostStoredRun): void;
  update(
    runId: string,
    updater: (current: MattermostStoredRun) => MattermostStoredRun,
  ): MattermostStoredRun;
}

function cloneStoredRun(record: MattermostStoredRun): MattermostStoredRun {
  return {
    ...record,
    ...(record.candidate === undefined
      ? {}
      : { candidate: { ...record.candidate } }),
    ...(record.response === undefined
      ? {}
      : { response: { ...record.response } }),
    ...(record.conversation === undefined
      ? {}
      : { conversation: { ...record.conversation } }),
    ...(record.frozenConversation === undefined
      ? {}
      : {
          frozenConversation: {
            ...record.frozenConversation,
            artifact: { ...record.frozenConversation.artifact },
            ...(record.frozenConversation.requestPostIds === undefined
              ? {}
              : {
                  requestPostIds: [
                    ...record.frozenConversation.requestPostIds,
                  ],
                }),
          },
        }),
  };
}

export class InMemoryMattermostRunStore implements MattermostRunStore {
  readonly #byPostId = new Map<string, MattermostStoredRun>();
  readonly #byRunId = new Map<string, MattermostStoredRun>();

  getByPostId(postId: string): MattermostStoredRun | undefined {
    const record = this.#byPostId.get(postId);
    return record === undefined ? undefined : cloneStoredRun(record);
  }

  getByRunId(runId: string): MattermostStoredRun | undefined {
    const record = this.#byRunId.get(runId);
    return record === undefined ? undefined : cloneStoredRun(record);
  }

  listActive(): readonly MattermostStoredRun[] {
    return [...this.#byRunId.values()]
      .filter((record) =>
        record.phase === "queued" ||
        record.phase === "starting" ||
        record.phase === "running" ||
        record.phase === "cancelling"
      )
      .map(cloneStoredRun);
  }

  insert(record: MattermostStoredRun): void {
    if (this.#byPostId.has(record.postId)) {
      throw new Error(`Mattermost post is already registered: ${record.postId}`);
    }
    if (this.#byRunId.has(record.runId)) {
      throw new Error(`Run is already registered: ${record.runId}`);
    }

    const stored = cloneStoredRun(record);
    this.#byPostId.set(stored.postId, stored);
    this.#byRunId.set(stored.runId, stored);
  }

  update(
    runId: string,
    updater: (current: MattermostStoredRun) => MattermostStoredRun,
  ): MattermostStoredRun {
    const current = this.#byRunId.get(runId);
    if (current === undefined) {
      throw new MattermostRunNotFoundError(runId);
    }

    const updated = cloneStoredRun(updater(cloneStoredRun(current)));
    if (updated.runId !== current.runId || updated.postId !== current.postId) {
      throw new Error("A Mattermost run update cannot change its identity.");
    }
    const conflictingPost = this.#byPostId.get(updated.postId);
    if (conflictingPost !== undefined && conflictingPost.runId !== runId) {
      throw new Error(`Mattermost post is already registered: ${updated.postId}`);
    }

    this.#byRunId.set(runId, updated);
    this.#byPostId.set(updated.postId, updated);
    return cloneStoredRun(updated);
  }
}

export interface MattermostApprovalReceipt {
  readonly record: Approval;
  readonly digest: Sha256Digest;
}

/**
 * This is intentionally the small, synchronous ContextKernel surface needed
 * by the service. In production, pass the ContextKernel instance directly.
 */
export interface MattermostRunKernelPort {
  lookupStartRunReceipt(
    idempotencyKey: string,
    requestDigest: Sha256Digest,
  ): { readonly run: RunEnvelope; readonly duplicate: boolean } | undefined;
  startRunOnce(
    proposalId: string,
    agent: AgentRef,
    taskKind: string,
    idempotencyKey: string,
    requestDigest: Sha256Digest,
  ): { readonly run: RunEnvelope; readonly duplicate: boolean };
  run(runId: string): RunEnvelope;
  outputForRun(runId: string): OutputEnvelope | undefined;
  approve(
    runId: string,
    actor: ApprovalActor,
    approved?: boolean,
    comment?: string,
  ): MattermostApprovalReceipt;
  /** Must be ContextKernel's atomic, evidence-gated promotion operation. */
  promote(runId: string, idempotencyKey?: string): PromotionDecision;
}

export type MattermostBackgroundScheduler = (
  task: () => Promise<void>,
) => void;

export interface MattermostRunServiceOptions {
  readonly agent: AgentRef;
  readonly taskKind?: MattermostRunMode;
  readonly timeoutMs?: number;
  readonly store?: MattermostRunStore;
  readonly now?: () => Date;
  readonly schedule?: MattermostBackgroundScheduler;
  /** Keep the persisted Run queued until transport readiness is established. */
  readonly availability?: ManagedAgentRuntimeAvailabilityPort;
  /** Production Mattermost must never fall back to body-bearing legacy rows. */
  readonly requireFrozenConversation?: boolean;
}

export interface StartMattermostRunInput {
  readonly postId: string;
  readonly proposalId: string;
  readonly repoAlias: string;
  readonly title: string;
  readonly instruction: string;
  readonly mode?: MattermostRunMode;
  readonly conversation?: FrozenConversationContext;
}

export interface StartMattermostRunReceipt {
  readonly runId: string;
  readonly duplicate: boolean;
  readonly status: MattermostRunStatus;
}

export interface ApproveMattermostRunInput {
  readonly runId: string;
  readonly actor: ApprovalActor;
  readonly approved?: boolean;
  readonly comment?: string;
}

export interface PromoteMattermostRunInput {
  readonly runId: string;
  readonly idempotencyKey?: string;
}

export class MattermostRunNotFoundError extends Error {
  readonly runId: string;

  constructor(runId: string) {
    super(`Unknown Mattermost run: ${runId}`);
    this.name = "MattermostRunNotFoundError";
    this.runId = runId;
  }
}

export class MattermostPostConflictError extends Error {
  readonly postId: string;

  constructor(postId: string) {
    super(`Mattermost post was already used for a different run: ${postId}`);
    this.name = "MattermostPostConflictError";
    this.postId = postId;
  }
}

export class MattermostRepositoryAliasError extends Error {
  readonly repoAlias: string;

  constructor(repoAlias: string) {
    super(`Repository alias is not allowed: ${repoAlias}`);
    this.name = "MattermostRepositoryAliasError";
    this.repoAlias = repoAlias;
  }
}

const DEFAULT_TIMEOUT_MS = 15 * 60 * 1_000;

function defaultSchedule(task: () => Promise<void>): void {
  queueMicrotask(() => {
    void task().catch(() => {
      // Runtime failures are persisted by #execute. A scheduler must never
      // turn an already-recorded failure into an unhandled rejection.
    });
  });
}

function assertIdentifier(value: string, name: string): void {
  if (value.length === 0 || value !== value.trim()) {
    throw new Error(`${name} must be a non-empty identifier.`);
  }
}

function assertText(value: string, name: string): void {
  if (value.trim().length === 0) {
    throw new Error(`${name} must be non-empty.`);
  }
}

function isSafeRepositoryAlias(alias: string): boolean {
  return (
    alias.length <= 64 &&
    !alias.includes("..") &&
    /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9])?$/.test(alias)
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function candidateSummary(output: OutputEnvelope): MattermostCandidateSummary {
  return {
    outputId: output.outputId,
    resultDigest: output.resultDigest,
    producedAt: output.producedAt,
    ...(output.summary === undefined ? {} : { summary: output.summary }),
  };
}

function outcomeFromOutput(output: OutputEnvelope): AgentRunOutcome {
  const kind = output.metadata?.outcome_kind;
  if (kind === undefined || kind === "candidate") {
    return { kind: "candidate", output };
  }
  if (kind !== "agent_response") {
    throw new Error(`Unsupported Mattermost run outcome kind: ${String(kind)}`);
  }

  const text = output.summary;
  if (text === undefined || text.trim() === "") {
    throw new Error("Agent response output is missing its public text.");
  }
  const responseDigest = sha256Digest(text);
  if (
    output.resultDigest !== responseDigest ||
    output.metadata?.response_digest !== responseDigest
  ) {
    throw new Error("Agent response output digest does not match its text.");
  }
  return { kind: "agent_response", output, text };
}

function agentResponse(
  outcome: Extract<AgentRunOutcome, { readonly kind: "agent_response" }>,
): MattermostAgentResponse {
  return {
    outputId: outcome.output.outputId,
    resultDigest: outcome.output.resultDigest,
    producedAt: outcome.output.producedAt,
    text: outcome.text,
  };
}

function publicStatus(record: MattermostStoredRun): MattermostRunStatus {
  return {
    postId: record.postId,
    runId: record.runId,
    proposalId: record.proposalId,
    repoAlias: record.repoAlias,
    mode: record.mode,
    phase: record.phase,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    deadlineAt: record.deadlineAt,
    ...(record.candidate === undefined
      ? {}
      : { candidate: { ...record.candidate } }),
    ...(record.response === undefined
      ? {}
      : { response: { ...record.response } }),
    ...(record.error === undefined ? {} : { error: record.error }),
    ...(record.conversation === undefined
      ? {}
      : { conversation: { ...record.conversation } }),
  };
}

function assertOutputBelongsToRun(
  output: OutputEnvelope,
  run: RunEnvelope,
): void {
  if (output.runId !== run.runId || output.proposalId !== run.proposalId) {
    throw new Error("Run output does not belong to the requested run.");
  }
  if (
    output.basedOn.revision !== run.baseContext.revision ||
    output.basedOn.digest !== run.baseContext.digest
  ) {
    throw new Error("Run output is not bound to the run context.");
  }
}

export class MattermostRunService<TRepositoryTarget> {
  readonly #kernel: MattermostRunKernelPort;
  readonly #runtime: ManagedAgentRunBackendPort<TRepositoryTarget>;
  readonly #repositories: ReadonlyMap<string, TRepositoryTarget>;
  readonly #agent: AgentRef;
  readonly #defaultMode: MattermostRunMode;
  readonly #timeoutMs: number;
  readonly #store: MattermostRunStore;
  readonly #now: () => Date;
  readonly #schedule: MattermostBackgroundScheduler;
  readonly #availability: ManagedAgentRuntimeAvailabilityPort | undefined;
  readonly #requireFrozenConversation: boolean;
  readonly #cancelInFlight = new Map<
    string,
    Promise<MattermostRunStatus>
  >();
  readonly #background = new Map<string, Promise<void>>();
  readonly #availabilityWaits = new Map<string, AbortController>();
  #closing = false;

  constructor(
    kernel: MattermostRunKernelPort,
    runtime: ManagedAgentRunBackendPort<TRepositoryTarget>,
    repositories: Readonly<Record<string, TRepositoryTarget>>,
    options: MattermostRunServiceOptions,
  ) {
    assertIdentifier(options.agent.adapterId, "agent.adapterId");
    assertIdentifier(options.agent.tool, "agent.tool");
    if (options.agent.profile !== undefined) {
      assertIdentifier(options.agent.profile, "agent.profile");
    }
    if (options.agent.model !== undefined) {
      assertIdentifier(options.agent.model, "agent.model");
    }

    const defaultMode = options.taskKind ?? "implementation";
    if (defaultMode !== "implementation" && defaultMode !== "agent_request") {
      throw new Error(`Unsupported Mattermost run mode: ${String(defaultMode)}`);
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
      throw new Error("timeoutMs must be a positive safe integer.");
    }

    const registry = new Map<string, TRepositoryTarget>();
    for (const [alias, target] of Object.entries(repositories)) {
      if (!isSafeRepositoryAlias(alias)) {
        throw new MattermostRepositoryAliasError(alias);
      }
      registry.set(alias, target);
    }
    if (registry.size === 0) {
      throw new Error("At least one repository alias must be configured.");
    }

    this.#kernel = kernel;
    this.#runtime = runtime;
    if (typeof this.#runtime.prepare !== "function") {
      throw new Error("Managed Agent runtime must implement prepare.");
    }
    if (typeof this.#runtime.waitForOutcome !== "function") {
      throw new Error("Managed Agent runtime must implement waitForOutcome.");
    }
    this.#repositories = registry;
    this.#agent = { ...options.agent };
    this.#defaultMode = defaultMode;
    this.#timeoutMs = timeoutMs;
    this.#store = options.store ?? new InMemoryMattermostRunStore();
    this.#now = options.now ?? (() => new Date());
    this.#schedule = options.schedule ?? defaultSchedule;
    this.#availability = options.availability;
    this.#requireFrozenConversation = options.requireFrozenConversation ?? false;
    this.#recoverStoredRuns();
  }

  async start(input: StartMattermostRunInput): Promise<StartMattermostRunReceipt> {
    if (this.#closing) {
      throw new Error("Mattermost run service is shutting down.");
    }
    assertIdentifier(input.postId, "postId");
    assertIdentifier(input.proposalId, "proposalId");
    assertText(input.title, "title");
    assertText(input.instruction, "instruction");
    if (this.#requireFrozenConversation && input.conversation === undefined) {
      throw new Error(
        "Mattermost runs require a frozen Conversation Snapshot",
      );
    }
    const mode = input.mode ?? this.#defaultMode;
    if (mode !== "implementation" && mode !== "agent_request") {
      throw new Error(`Unsupported Mattermost run mode: ${String(mode)}`);
    }
    if (!isSafeRepositoryAlias(input.repoAlias)) {
      throw new MattermostRepositoryAliasError(input.repoAlias);
    }

    const repository = this.#repositories.get(input.repoAlias);
    if (repository === undefined) {
      throw new MattermostRepositoryAliasError(input.repoAlias);
    }

    const requestDigest = sha256Digest(
      canonicalJson({
        agent: this.#agent,
        instruction: input.instruction,
        proposalId: input.proposalId,
        repoAlias: input.repoAlias,
        taskKind: mode,
        timeoutMs: this.#timeoutMs,
        title: input.title,
        conversation: input.conversation ?? null,
      }),
    );
    const replay = this.#store.getByPostId(input.postId);
    if (replay !== undefined) {
      if (replay.requestDigest !== requestDigest) {
        throw new MattermostPostConflictError(input.postId);
      }
      return {
        runId: replay.runId,
        duplicate: true,
        status: publicStatus(this.#syncOutcome(replay.runId)),
      };
    }

    const receivedAt = this.#now();
    if (!Number.isFinite(receivedAt.getTime())) {
      throw new Error("now() returned an invalid date.");
    }
    const idempotencyKey = `mattermost:start-run:${input.postId}`;
    let started = this.#kernel.lookupStartRunReceipt(
      idempotencyKey,
      requestDigest,
    );
    if (started === undefined) {
      this.#runtime.prepare({
        proposalId: input.proposalId,
        repositoryAlias: input.repoAlias,
        repository,
        title: input.title,
        instruction: input.instruction,
        ...(input.conversation === undefined
          ? {}
          : { conversation: input.conversation }),
      });
      started = this.#kernel.startRunOnce(
        input.proposalId,
        this.#agent,
        mode,
        idempotencyKey,
        requestDigest,
      );
    }
    if (started === undefined) {
      throw new Error("ContextKernel did not return a Run start receipt.");
    }
    const run = started.run;
    const runStartedAt = Date.parse(run.createdAt);
    if (!Number.isFinite(runStartedAt)) {
      throw new Error("ContextKernel returned a Run with an invalid createdAt.");
    }
    const deadlineAt = new Date(runStartedAt + this.#timeoutMs).toISOString();
    const record: MattermostStoredRun = {
      postId: input.postId,
      requestDigest,
      runId: run.runId,
      proposalId: run.proposalId,
      repoAlias: input.repoAlias,
      mode,
      requestSource: input.conversation === undefined
        ? "legacy_inline_v1"
        : "conversation_trigger_v1",
      ...(input.conversation === undefined
        ? { title: input.title, instruction: input.instruction }
        : {}),
      ...(input.conversation === undefined
        ? {}
        : {
            frozenConversation: input.conversation,
            conversation: {
              digest: input.conversation.artifact.digest,
              cutoff: input.conversation.cutoff,
              policyVersion: input.conversation.policyVersion,
            },
          }),
      phase: "queued",
      cancelRequested: false,
      createdAt: run.createdAt,
      updatedAt: receivedAt.toISOString(),
      deadlineAt,
    };
    this.#store.insert(record);

    try {
      this.#scheduleExecution(run, repository, { ...input, mode }, deadlineAt);
    } catch (error) {
      this.#fail(run.runId, error);
      throw error;
    }

    return {
      runId: run.runId,
      duplicate: started.duplicate,
      status: publicStatus(record),
    };
  }

  async status(runId: string): Promise<MattermostRunStatus> {
    assertIdentifier(runId, "runId");
    return publicStatus(this.#syncOutcome(runId));
  }

  /** Publish a newer desired conversation Context without mutating the Run. */
  supersedeConversation(
    runId: string,
    conversation: FrozenConversationContext,
  ): void {
    const record = this.#requireRun(runId);
    if (record.frozenConversation === undefined) return;
    if (record.frozenConversation.artifact.digest === conversation.artifact.digest) {
      return;
    }
    const repository = this.#repositories.get(record.repoAlias);
    if (repository === undefined) {
      throw new MattermostRepositoryAliasError(record.repoAlias);
    }
    this.#runtime.prepare({
      proposalId: record.proposalId,
      repositoryAlias: record.repoAlias,
      repository,
      ...this.#storedRequest(record),
      conversation,
      supersede: true,
    });
  }

  /**
   * Fail-closed freshness fence used before a newer transcript can be safely
   * recaptured (for example, immediately after a delete event).
   */
  supersedeConversationCutoff(runId: string, cutoff: string): void {
    if (cutoff.trim() === "") throw new Error("conversation cutoff must not be empty");
    const record = this.#requireRun(runId);
    const current = record.frozenConversation;
    if (current === undefined || current.cutoff === cutoff) return;
    const repository = this.#repositories.get(record.repoAlias);
    if (repository === undefined) {
      throw new MattermostRepositoryAliasError(record.repoAlias);
    }
    this.#runtime.prepare({
      proposalId: record.proposalId,
      repositoryAlias: record.repoAlias,
      repository,
      ...this.#storedRequest(record),
      conversation: { ...current, artifact: { ...current.artifact }, cutoff },
      supersede: true,
    });
  }

  async shutdown(reason = "workflow_bridge_shutdown"): Promise<void> {
    assertText(reason, "reason");
    this.#closing = true;
    const active = [...this.#background.entries()];
    const cancellations = await Promise.allSettled(
      active.map(([runId]) => this.cancel(runId, reason)),
    );
    await Promise.allSettled(active.map(([, completion]) => completion));
    const failures = cancellations.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failures.length > 0) {
      throw new AggregateError(
        failures.map((failure) => failure.reason),
        "One or more Mattermost runs could not be cancelled during shutdown",
      );
    }
  }

  async candidate(runId: string): Promise<OutputEnvelope | undefined> {
    assertIdentifier(runId, "runId");
    const record = this.#requireRun(runId);
    const output = this.#kernel.outputForRun(runId);
    if (output === undefined) {
      return undefined;
    }

    const run = this.#kernel.run(runId);
    assertOutputBelongsToRun(output, run);
    const outcome = outcomeFromOutput(output);
    this.#markOutcome(record, outcome);
    return outcome.kind === "candidate" ? outcome.output : undefined;
  }

  cancel(runId: string, reason = "mattermost_user_cancelled"):
    Promise<MattermostRunStatus> {
    assertIdentifier(runId, "runId");
    assertText(reason, "reason");
    const inFlight = this.#cancelInFlight.get(runId);
    if (inFlight !== undefined) {
      return inFlight;
    }

    const current = this.#syncOutcome(runId);
    if (
      current.phase === "candidate_ready" ||
      current.phase === "answered" ||
      current.phase === "cancelled" ||
      current.phase === "failed"
    ) {
      return Promise.resolve(publicStatus(current));
    }
    if (current.phase === "queued") {
      this.#availabilityWaits.get(runId)?.abort();
      const cancelled = this.#store.update(runId, (record) => ({
        ...record,
        phase: "cancelled",
        cancelRequested: true,
        cancelReason: reason,
        updatedAt: this.#timestamp(),
      }));
      return Promise.resolve(publicStatus(cancelled));
    }
    if (current.phase === "starting") {
      const pending = this.#store.update(runId, (record) => ({
        ...record,
        phase: "cancelling",
        cancelRequested: true,
        cancelReason: reason,
        updatedAt: this.#timestamp(),
      }));
      return Promise.resolve(publicStatus(pending));
    }
    if (current.phase === "cancelling") {
      if (current.error === undefined) {
        return Promise.resolve(publicStatus(current));
      }
      return this.#cancelBoundRun(
        runId,
        current.cancelReason ?? reason,
      );
    }

    return this.#cancelBoundRun(runId, reason);
  }

  async approve(
    input: ApproveMattermostRunInput,
  ): Promise<MattermostApprovalReceipt> {
    assertIdentifier(input.runId, "runId");
    this.#requireRun(input.runId);
    if (input.actor.provider !== "mattermost") {
      throw new Error("Approval actor must be authenticated by Mattermost.");
    }
    assertIdentifier(input.actor.subjectId, "approval.actor.subjectId");
    const output = this.#kernel.outputForRun(input.runId);
    if (output === undefined) {
      throw new Error("A candidate must exist before approval.");
    }
    assertOutputBelongsToRun(output, this.#kernel.run(input.runId));
    if (outcomeFromOutput(output).kind === "agent_response") {
      throw new Error("Agent responses cannot be approved as candidates.");
    }

    return this.#kernel.approve(
      input.runId,
      input.actor,
      input.approved ?? true,
      input.comment,
    );
  }

  async promote(
    input: PromoteMattermostRunInput,
  ): Promise<PromotionDecision> {
    assertIdentifier(input.runId, "runId");
    this.#requireRun(input.runId);
    if (input.idempotencyKey !== undefined) {
      assertIdentifier(input.idempotencyKey, "idempotencyKey");
    }

    const output = this.#kernel.outputForRun(input.runId);
    if (output !== undefined) {
      assertOutputBelongsToRun(output, this.#kernel.run(input.runId));
      if (outcomeFromOutput(output).kind === "candidate") {
        await this.#runtime.verifyPromotionFreshness(input.runId);
      }
    }

    // ContextKernel owns the evidence/approval/CAS gate. This service neither
    // fabricates evidence nor invokes any Git mutation during promotion.
    return this.#kernel.promote(
      input.runId,
      input.idempotencyKey ?? `mattermost:promote:${input.runId}`,
    );
  }

  async #execute(
    run: RunEnvelope,
    repository: TRepositoryTarget,
    input: StartMattermostRunInput,
    deadlineAt: string,
  ): Promise<void> {
    const queued = this.#requireRun(run.runId);
    if (queued.phase === "queued" && this.#availability !== undefined) {
      const controller = new AbortController();
      this.#availabilityWaits.set(run.runId, controller);
      try {
        await this.#availability.waitUntilReady({
          deadlineAt,
          signal: controller.signal,
        });
      } catch (error) {
        const current = this.#requireRun(run.runId);
        if (current.cancelRequested || current.phase === "cancelled") return;
        this.#fail(run.runId, error);
        return;
      } finally {
        if (this.#availabilityWaits.get(run.runId) === controller) {
          this.#availabilityWaits.delete(run.runId);
        }
      }
    }
    const beforeStart = this.#requireRun(run.runId);
    const starting = beforeStart.phase === "queued"
      ? this.#store.update(run.runId, (record) => {
        if (record.cancelRequested || record.phase !== "queued") {
          return record;
        }
        return {
          ...record,
          phase: "starting",
          updatedAt: this.#timestamp(),
        };
      })
      : beforeStart;
    if (
      starting.phase !== "starting" &&
      starting.phase !== "running" &&
      starting.phase !== "cancelling"
    ) {
      return;
    }

    let launchReturned = false;
    try {
      await this.#runtime.launch({
        run,
        repositoryAlias: input.repoAlias,
        repository,
        title: input.title,
        instruction: input.instruction,
        ...(input.conversation === undefined
          ? {}
          : { conversation: input.conversation }),
        deadlineAt,
      });
      launchReturned = true;

      const afterLaunch = this.#requireRun(run.runId);
      if (afterLaunch.cancelRequested) {
        await this.#cancelBoundRun(
          run.runId,
          afterLaunch.cancelReason ?? "mattermost_user_cancelled",
        );
        return;
      }

      const running = this.#store.update(run.runId, (record) => {
        if (
          record.cancelRequested ||
          (record.phase !== "starting" && record.phase !== "running")
        ) {
          return record;
        }
        return {
          ...record,
          phase: "running",
          updatedAt: this.#timestamp(),
        };
      });
      if (running.phase !== "running") {
        return;
      }

      const reportedOutcome = await this.#waitForOutcome(run);
      const afterWait = this.#requireRun(run.runId);
      if (afterWait.cancelRequested) {
        return;
      }
      assertOutputBelongsToRun(reportedOutcome.output, run);

      const authoritative = this.#kernel.outputForRun(run.runId);
      if (
        authoritative === undefined ||
        authoritative.outputId !== reportedOutcome.output.outputId ||
        authoritative.resultDigest !== reportedOutcome.output.resultDigest
      ) {
        throw new Error(
          "Runtime outcome does not match the ContextKernel output.",
        );
      }
      assertOutputBelongsToRun(authoritative, run);
      const authoritativeOutcome = outcomeFromOutput(authoritative);
      if (authoritativeOutcome.kind !== reportedOutcome.kind) {
        throw new Error(
          "Runtime outcome kind does not match the ContextKernel output.",
        );
      }
      if (
        authoritativeOutcome.kind === "agent_response" &&
        (
          reportedOutcome.kind !== "agent_response" ||
          authoritativeOutcome.text !== reportedOutcome.text
        )
      ) {
        throw new Error(
          "Runtime agent response does not match the ContextKernel output.",
        );
      }
      this.#markOutcome(afterWait, authoritativeOutcome);
    } catch (error) {
      const current = this.#requireRun(run.runId);
      if (!launchReturned && current.cancelRequested) {
        const output = this.#kernel.outputForRun(run.runId);
        if (output !== undefined) {
          assertOutputBelongsToRun(output, run);
          const outcome = outcomeFromOutput(output);
          if (
            outcome.kind === "agent_response" &&
            current.mode !== "agent_request"
          ) {
            this.#fail(
              run.runId,
              new Error(
                "Implementation runs cannot complete with an agent response.",
              ),
            );
            return;
          }
          this.#store.update(run.runId, (record) => {
            const {
              candidate: _candidate,
              response: _response,
              error: _error,
              ...base
            } = record;
            return outcome.kind === "candidate"
              ? {
                ...base,
                phase: "candidate_ready",
                cancelRequested: false,
                candidate: candidateSummary(outcome.output),
                updatedAt: this.#timestamp(),
              }
              : {
                ...base,
                phase: "answered",
                cancelRequested: false,
                response: agentResponse(outcome),
                updatedAt: this.#timestamp(),
              };
          });
        } else {
          this.#store.update(run.runId, (record) => ({
            ...record,
            phase: "cancelled",
            updatedAt: this.#timestamp(),
          }));
        }
        return;
      }
      if (
        current.cancelRequested ||
        current.phase === "cancelled" ||
        current.phase === "cancelling"
      ) {
        return;
      }
      this.#fail(run.runId, error);
    }
  }

  #cancelBoundRun(
    runId: string,
    reason: string,
  ): Promise<MattermostRunStatus> {
    const inFlight = this.#cancelInFlight.get(runId);
    if (inFlight !== undefined) {
      return inFlight;
    }
    this.#store.update(runId, (record) => {
      const { error: _error, ...withoutError } = record;
      return {
        ...withoutError,
        phase: "cancelling",
        cancelRequested: true,
        cancelReason: reason,
        updatedAt: this.#timestamp(),
      };
    });

    const operation = Promise.resolve().then(() =>
      this.#finishBoundCancellation(runId, reason),
    );
    this.#cancelInFlight.set(runId, operation);
    void operation.then(
      () => this.#cancelInFlight.delete(runId),
      () => this.#cancelInFlight.delete(runId),
    );
    return operation;
  }

  async #finishBoundCancellation(
    runId: string,
    reason: string,
  ): Promise<MattermostRunStatus> {
    try {
      await this.#runtime.cancel(runId, reason);
      const cancelled = this.#store.update(runId, (record) => ({
        ...record,
        phase: "cancelled",
        updatedAt: this.#timestamp(),
      }));
      return publicStatus(cancelled);
    } catch (error) {
      const failed = this.#store.update(runId, (record) => ({
        ...record,
        phase: "cancelling",
        updatedAt: this.#timestamp(),
        error: errorMessage(error),
      }));
      throw Object.assign(
        new Error(`Could not cancel run ${runId}: ${failed.error}`),
        { cause: error },
      );
    }
  }

  async #waitForOutcome(run: RunEnvelope): Promise<AgentRunOutcome> {
    return this.#runtime.waitForOutcome(run, {
      timeoutMs: this.#timeoutMs,
    });
  }

  #syncOutcome(runId: string): MattermostStoredRun {
    const record = this.#requireRun(runId);
    if (
      record.phase === "candidate_ready" ||
      record.phase === "answered" ||
      record.phase === "cancelled" ||
      record.phase === "cancelling" ||
      record.phase === "failed"
    ) {
      return record;
    }

    const output = this.#kernel.outputForRun(runId);
    if (output === undefined) {
      return record;
    }
    assertOutputBelongsToRun(output, this.#kernel.run(runId));
    return this.#markOutcome(record, outcomeFromOutput(output));
  }

  #markOutcome(
    record: MattermostStoredRun,
    outcome: AgentRunOutcome,
  ): MattermostStoredRun {
    if (
      record.phase === "cancelled" ||
      record.phase === "cancelling" ||
      record.phase === "failed"
    ) {
      return record;
    }
    if (
      outcome.kind === "agent_response" &&
      record.mode !== "agent_request"
    ) {
      return this.#fail(
        record.runId,
        new Error("Implementation runs cannot complete with an agent response."),
      );
    }
    if (
      outcome.kind === "candidate" &&
      record.phase === "candidate_ready" &&
      record.candidate?.outputId === outcome.output.outputId
    ) {
      return record;
    }
    if (
      outcome.kind === "agent_response" &&
      record.phase === "answered" &&
      record.response?.outputId === outcome.output.outputId
    ) {
      return record;
    }

    return this.#store.update(record.runId, (current) => {
      if (
        current.phase === "cancelled" ||
        current.phase === "cancelling" ||
        current.phase === "failed"
      ) {
        return current;
      }
      const {
        candidate: _candidate,
        response: _response,
        error: _error,
        ...base
      } = current;
      return outcome.kind === "candidate"
        ? {
          ...base,
          phase: "candidate_ready",
          candidate: candidateSummary(outcome.output),
          updatedAt: this.#timestamp(),
        }
        : {
          ...base,
          phase: "answered",
          response: agentResponse(outcome),
          updatedAt: this.#timestamp(),
        };
    });
  }

  #fail(runId: string, error: unknown): MattermostStoredRun {
    return this.#store.update(runId, (record) => ({
      ...record,
      phase: "failed",
      updatedAt: this.#timestamp(),
      error: errorMessage(error),
    }));
  }

  #requireRun(runId: string): MattermostStoredRun {
    const record = this.#store.getByRunId(runId);
    if (record === undefined) {
      throw new MattermostRunNotFoundError(runId);
    }
    return record;
  }

  #timestamp(): string {
    const value = this.#now();
    if (!Number.isFinite(value.getTime())) {
      throw new Error("now() returned an invalid date.");
    }
    return value.toISOString();
  }

  #scheduleExecution(
    run: RunEnvelope,
    repository: TRepositoryTarget,
    input: StartMattermostRunInput,
    deadlineAt: string,
  ): void {
    if (this.#background.has(run.runId)) return;
    let finishBackground!: () => void;
    const completion = new Promise<void>((resolve) => {
      finishBackground = resolve;
    });
    this.#background.set(run.runId, completion);
    try {
      this.#schedule(async () => {
        try {
          await this.#execute(run, repository, input, deadlineAt);
        } finally {
          this.#background.delete(run.runId);
          finishBackground();
        }
      });
    } catch (error) {
      this.#background.delete(run.runId);
      finishBackground();
      throw error;
    }
  }

  #recoverStoredRuns(): void {
    for (const record of this.#store.listActive()) {
      const repository = this.#repositories.get(record.repoAlias);
      if (repository === undefined) {
        this.#fail(
          record.runId,
          new MattermostRepositoryAliasError(record.repoAlias),
        );
        continue;
      }
      try {
        this.#scheduleExecution(
          this.#kernel.run(record.runId),
          repository,
          {
            postId: record.postId,
            proposalId: record.proposalId,
            repoAlias: record.repoAlias,
            ...this.#storedRequest(record),
            mode: record.mode,
            ...(record.frozenConversation === undefined
              ? {}
              : { conversation: record.frozenConversation }),
          },
          record.deadlineAt,
        );
      } catch (error) {
        this.#fail(record.runId, error);
      }
    }
  }

  #storedRequest(record: MattermostStoredRun): {
    readonly title: string;
    readonly instruction: string;
  } {
    if (record.requestSource === "conversation_trigger_v1") {
      if (
        record.frozenConversation === undefined ||
        record.title !== undefined ||
        record.instruction !== undefined
      ) {
        throw new Error(
          "Conversation-trigger Run has an invalid bodyless recovery record",
        );
      }
      return {
        title: "Mattermost coding request",
        instruction: "[resolved from frozen Mattermost conversation]",
      };
    }
    if (record.requestSource !== "legacy_inline_v1") {
      throw new Error(
        `Unsupported Mattermost request source: ${String(record.requestSource)}`,
      );
    }
    if (
      record.title === undefined ||
      record.title.trim() === "" ||
      record.instruction === undefined ||
      record.instruction.trim() === ""
    ) {
      throw new Error("Legacy run lacks recoverable prompt bytes");
    }
    return { title: record.title, instruction: record.instruction };
  }
}
