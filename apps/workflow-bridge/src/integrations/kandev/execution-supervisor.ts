import type {
  RunExecution,
  RunExecutionState,
} from "@gamestudioflow/context-kernel";
import type { RunEnvelope } from "@gamestudioflow/protocol";

const ADAPTER_ID = "kandev";
const MAX_TIMER_DELAY_MS = 2_147_483_647;
const DEADLINE_CANCEL_RETRY_MS = 1_000;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEADLINE_REASON = "GameStudioFlow run deadline exceeded";
const MISSING_DEADLINE_REASON =
  "GameStudioFlow recovery rejected a run without a persisted deadline";
const RECOVERY_FAILURE_STOP_REASON =
  "GameStudioFlow stopped a run after recovery failed";

export interface KandevRecoveryKernelPort {
  listOpenExecutions(adapterId: string): RunExecution[];
  run(runId: string): RunEnvelope;
}

export interface KandevRecoveryCoordinatorPort {
  reconcile(runId: string): Promise<RunExecution>;
  collectCandidate(run: RunEnvelope): Promise<{ readonly runId: string }>;
  cancel(runId: string, reason?: string): Promise<void>;
}

/**
 * Kandev currently exposes subscribe operations without matching per-topic
 * unsubscribe operations. Keeping recovery subscriptions behind this port
 * makes that lifecycle explicit: a future adapter can return a per-run
 * disposer, while the current adapter closes its WebSocket in `close`.
 */
export interface KandevRecoverySubscriptionPort {
  /**
   * Establishes the coordinator control channel without subscribing an unsafe
   * execution. This is used to stop expired/unbounded sessions.
   */
  connect(): Promise<void>;
  resume(execution: RunExecution): Promise<void | (() => void)>;
  close(): void;
}

export interface KandevSupervisorScheduler {
  now(): number;
  schedule(callback: () => void, delayMs: number): unknown;
  cancel(handle: unknown): void;
}

export interface KandevExecutionSupervisorOptions {
  readonly scheduler?: KandevSupervisorScheduler;
  readonly pollIntervalMs?: number;
  readonly onBackgroundError?: (error: unknown, runId: string) => void;
  /**
   * Returns true when another durable adapter has claimed recovery ownership
   * for this Run. Claimed executions are deliberately left untouched so two
   * collectors cannot stop and seal the same Session concurrently.
   */
  readonly isRecoveryClaimed?: (execution: RunExecution) => boolean;
}

export interface KandevRecoverySummary {
  readonly inspected: number;
  readonly resumed: number;
  readonly reconciledTerminal: number;
  readonly cancelled: number;
  readonly scheduled: number;
}

function defaultScheduler(): KandevSupervisorScheduler {
  return {
    now: Date.now,
    schedule: (callback, delayMs) => setTimeout(callback, delayMs),
    cancel: (handle) => {
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    },
  };
}

function terminal(state: RunExecutionState): boolean {
  return state === "FAILED" || state === "CANCELLED";
}

function deadlineMillis(execution: RunExecution): number | undefined {
  if (execution.deadlineAt === undefined) {
    return undefined;
  }
  const parsed = Date.parse(execution.deadlineAt);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Recovers Kernel-owned M1 executions before the bridge starts accepting
 * traffic. The persisted absolute deadline remains authoritative across
 * process restarts; timers are only an in-process wake-up mechanism.
 */
export class KandevExecutionSupervisor {
  readonly #kernel: KandevRecoveryKernelPort;
  readonly #coordinator: KandevRecoveryCoordinatorPort;
  readonly #subscriptions: KandevRecoverySubscriptionPort;
  readonly #scheduler: KandevSupervisorScheduler;
  readonly #pollIntervalMs: number;
  readonly #onBackgroundError: (error: unknown, runId: string) => void;
  readonly #isRecoveryClaimed: (execution: RunExecution) => boolean;
  readonly #deadlineTimers = new Map<string, unknown>();
  readonly #deadlines = new Map<string, number>();
  readonly #pollTimers = new Map<string, unknown>();
  readonly #disposers = new Map<string, () => void>();
  readonly #monitored = new Set<string>();
  readonly #deadlineCancelling = new Set<string>();
  readonly #inFlight = new Set<string>();
  readonly #background = new Set<Promise<void>>();
  #subscriptionsClosed = false;
  #started = false;
  #closed = false;

  constructor(
    kernel: KandevRecoveryKernelPort,
    coordinator: KandevRecoveryCoordinatorPort,
    subscriptions: KandevRecoverySubscriptionPort,
    options: KandevExecutionSupervisorOptions = {},
  ) {
    this.#kernel = kernel;
    this.#coordinator = coordinator;
    this.#subscriptions = subscriptions;
    this.#scheduler = options.scheduler ?? defaultScheduler();
    const requestedPollInterval =
      options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    if (
      !Number.isSafeInteger(requestedPollInterval) ||
      requestedPollInterval < 1
    ) {
      throw new Error("pollIntervalMs must be a positive integer");
    }
    this.#pollIntervalMs = Math.min(
      requestedPollInterval,
      MAX_TIMER_DELAY_MS,
    );
    this.#onBackgroundError =
      options.onBackgroundError ??
      ((error, runId) => {
        console.error(
          JSON.stringify({
            event: "m1_recovery_background_failure",
            run_id: runId,
            message:
              error instanceof Error ? error.message : "unknown error",
          }),
        );
      });
    this.#isRecoveryClaimed = options.isRecoveryClaimed ?? (() => false);
  }

  async start(): Promise<KandevRecoverySummary> {
    if (this.#started) {
      throw new Error("M1 execution supervisor has already started");
    }
    if (this.#closed) {
      throw new Error("M1 execution supervisor is closed");
    }
    this.#started = true;

    const executions = this.#kernel.listOpenExecutions(ADAPTER_ID);
    let resumed = 0;
    let reconciledTerminal = 0;
    let cancelled = 0;
    let scheduled = 0;

    try {
      for (const execution of executions) {
        if (this.#isRecoveryClaimed(execution)) {
          continue;
        }
        const initialDeadline = deadlineMillis(execution);
        if (initialDeadline === undefined) {
          await this.#cancelOrRetry(
            execution.runId,
            MISSING_DEADLINE_REASON,
          );
          cancelled += 1;
          continue;
        }
        if (initialDeadline <= this.#scheduler.now()) {
          await this.#cancelOrRetry(execution.runId, DEADLINE_REASON);
          cancelled += 1;
          continue;
        }

        try {
          const dispose = await this.#subscriptions.resume(execution);
          if (dispose !== undefined) {
            this.#disposers.set(execution.runId, dispose);
          }
          resumed += 1;
        } catch (error) {
          this.#onBackgroundError(error, execution.runId);
          await this.#cancelOrRetry(
            execution.runId,
            RECOVERY_FAILURE_STOP_REASON,
          );
          cancelled += 1;
          continue;
        }

        if (initialDeadline <= this.#scheduler.now()) {
          await this.#cancelOrRetry(execution.runId, DEADLINE_REASON);
          cancelled += 1;
          continue;
        }

        this.#monitored.add(execution.runId);
        this.#scheduleDeadline(execution.runId, initialDeadline);
        let result:
          | "continue"
          | "terminal"
          | "collected"
          | "cancelled";
        try {
          result = await this.#reconcileAndCollect(execution.runId);
        } catch (error) {
          this.#onBackgroundError(error, execution.runId);
          await this.#cancelOrRetry(
            execution.runId,
            RECOVERY_FAILURE_STOP_REASON,
          );
          cancelled += 1;
          continue;
        }
        if (result === "terminal") {
          this.#finishRun(execution.runId);
          reconciledTerminal += 1;
        } else if (result === "collected") {
          this.#finishRun(execution.runId);
        } else if (result === "cancelled") {
          cancelled += 1;
        } else {
          this.#schedulePoll(execution.runId);
          scheduled += 1;
        }
      }
    } catch (error) {
      this.close();
      throw error;
    }

    return {
      inspected: executions.length,
      resumed,
      reconciledTerminal,
      cancelled,
      scheduled,
    };
  }

  close(): void {
    this.#beginClose();
    this.#closeSubscriptions();
  }

  async shutdown(): Promise<void> {
    this.#beginClose();
    while (this.#background.size > 0) {
      await Promise.allSettled([...this.#background]);
    }
    this.#closeSubscriptions();
  }

  #beginClose(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const handle of this.#deadlineTimers.values()) {
      this.#scheduler.cancel(handle);
    }
    this.#deadlineTimers.clear();
    this.#deadlines.clear();
    for (const handle of this.#pollTimers.values()) {
      this.#scheduler.cancel(handle);
    }
    this.#pollTimers.clear();
    this.#monitored.clear();
    this.#deadlineCancelling.clear();
  }

  #closeSubscriptions(): void {
    if (this.#subscriptionsClosed) return;
    this.#subscriptionsClosed = true;
    for (const [runId, dispose] of this.#disposers) {
      try {
        dispose();
      } catch (error) {
        this.#onBackgroundError(error, runId);
      }
    }
    this.#disposers.clear();
    try {
      this.#subscriptions.close();
    } catch (error) {
      this.#onBackgroundError(error, "subscription-port");
    }
  }

  #scheduleDeadline(runId: string, deadline: number): void {
    if (
      this.#deadlines.get(runId) === deadline &&
      this.#deadlineTimers.has(runId)
    ) {
      return;
    }
    this.#clearDeadlineTimer(runId);
    this.#deadlines.set(runId, deadline);
    const arm = (): void => {
      if (
        this.#closed ||
        !this.#monitored.has(runId) ||
        this.#deadlineCancelling.has(runId)
      ) {
        return;
      }
      const remaining = deadline - this.#scheduler.now();
      if (remaining <= 0) {
        this.#deadlineTimers.delete(runId);
        this.#trackBackground(this.#cancelOrRetry(runId, DEADLINE_REASON));
        return;
      }
      const handle = this.#scheduler.schedule(
        arm,
        Math.min(remaining, MAX_TIMER_DELAY_MS),
      );
      this.#deadlineTimers.set(runId, handle);
    };
    arm();
  }

  #schedulePoll(runId: string): void {
    if (
      this.#closed ||
      !this.#monitored.has(runId) ||
      this.#deadlineCancelling.has(runId)
    ) {
      return;
    }
    this.#clearPollTimer(runId);
    const handle = this.#scheduler.schedule(() => {
      this.#pollTimers.delete(runId);
      this.#trackBackground(this.#poll(runId));
    }, this.#pollIntervalMs);
    this.#pollTimers.set(runId, handle);
  }

  async #poll(runId: string): Promise<void> {
    if (
      this.#closed ||
      !this.#monitored.has(runId) ||
      this.#deadlineCancelling.has(runId) ||
      this.#inFlight.has(runId)
    ) {
      return;
    }
    this.#inFlight.add(runId);
    try {
      const result = await this.#reconcileAndCollect(runId);
      if (result === "continue") {
        this.#schedulePoll(runId);
      } else if (result === "terminal" || result === "collected") {
        this.#finishRun(runId);
      }
    } catch (error) {
      this.#onBackgroundError(error, runId);
      await this.#cancelOrRetry(runId, RECOVERY_FAILURE_STOP_REASON);
    } finally {
      this.#inFlight.delete(runId);
    }
  }

  async #reconcileAndCollect(
    runId: string,
  ): Promise<"continue" | "terminal" | "collected" | "cancelled"> {
    const reconciled = await this.#coordinator.reconcile(runId);
    if (this.#deadlineCancelling.has(runId)) {
      return "cancelled";
    }
    if (terminal(reconciled.state)) {
      return "terminal";
    }
    const currentDeadline = deadlineMillis(reconciled);
    if (currentDeadline === undefined) {
      await this.#cancelOrRetry(runId, MISSING_DEADLINE_REASON);
      return "cancelled";
    }
    if (currentDeadline <= this.#scheduler.now()) {
      await this.#cancelOrRetry(runId, DEADLINE_REASON);
      return "cancelled";
    }
    this.#scheduleDeadline(runId, currentDeadline);

    if (reconciled.state !== "CANDIDATE_READY") {
      return "continue";
    }
    const run = this.#kernel.run(runId);
    if (run.runId !== runId) {
      throw new Error(
        `Kernel returned a different RunEnvelope for ${runId}`,
      );
    }
    const output = await this.#coordinator.collectCandidate(run);
    if (output.runId !== runId) {
      throw new Error(`Coordinator returned output for a different Run`);
    }
    return "collected";
  }

  async #cancelOrRetry(
    runId: string,
    reason: string,
  ): Promise<void> {
    this.#deadlineCancelling.add(runId);
    this.#clearPollTimer(runId);
    this.#clearDeadlineTimer(runId);
    try {
      // The same Kandev client backs the subscription and coordinator ports.
      // A failed resume can mean the shared socket never connected, and a
      // later cleanup retry must also recover from a dropped connection.
      await this.#subscriptions.connect();
      await this.#coordinator.cancel(runId, reason);
      this.#finishRun(runId);
    } catch (error) {
      this.#onBackgroundError(error, runId);
      if (this.#closed) return;
      const handle = this.#scheduler.schedule(() => {
        this.#deadlineTimers.delete(runId);
        this.#trackBackground(this.#cancelOrRetry(runId, reason));
      }, DEADLINE_CANCEL_RETRY_MS);
      this.#deadlineTimers.set(runId, handle);
    }
  }

  #finishRun(runId: string): void {
    this.#monitored.delete(runId);
    this.#deadlineCancelling.delete(runId);
    this.#clearDeadlineTimer(runId);
    this.#deadlines.delete(runId);
    this.#clearPollTimer(runId);
    this.#releaseSubscription(runId);
  }

  #clearDeadlineTimer(runId: string): void {
    const handle = this.#deadlineTimers.get(runId);
    if (handle === undefined) return;
    this.#deadlineTimers.delete(runId);
    this.#scheduler.cancel(handle);
  }

  #clearPollTimer(runId: string): void {
    const handle = this.#pollTimers.get(runId);
    if (handle === undefined) return;
    this.#pollTimers.delete(runId);
    this.#scheduler.cancel(handle);
  }

  #releaseSubscription(runId: string): void {
    const dispose = this.#disposers.get(runId);
    if (dispose === undefined) return;
    this.#disposers.delete(runId);
    try {
      dispose();
    } catch (error) {
      this.#onBackgroundError(error, runId);
    }
  }

  #trackBackground(operation: Promise<void>): void {
    this.#background.add(operation);
    void operation.then(
      () => this.#background.delete(operation),
      () => this.#background.delete(operation),
    );
  }
}
