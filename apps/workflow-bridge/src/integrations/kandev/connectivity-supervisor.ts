import type {
  KandevConnectionStateEvent,
  KandevConnectionStateListener,
} from "@gamestudioflow/kandev-adapter";

const DEFAULT_RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const;
const DEFAULT_MINIMUM_RETRY_INTERVAL_MS = 500;

export type KandevConnectivityState =
  | "idle"
  | "reconnecting"
  | "ready"
  | "degraded"
  | "closed";

export interface KandevConnectivityClientPort {
  connect(): Promise<void>;
  onConnectionState(listener: KandevConnectionStateListener): () => void;
}

export interface KandevConnectivityScheduler {
  now(): number;
  schedule(callback: () => void, delayMs: number): unknown;
  cancel(handle: unknown): void;
}

export interface KandevReadinessWaitOptions {
  readonly deadlineAt: string;
  readonly signal?: AbortSignal;
}

export interface KandevConnectivitySnapshot {
  readonly state: KandevConnectivityState;
  readonly failedAttempts: number;
  readonly nextAttemptAt?: string;
  readonly lastError?: string;
}

export interface KandevConnectivitySupervisorOptions {
  readonly scheduler?: KandevConnectivityScheduler;
  readonly retryDelaysMs?: readonly number[];
  readonly minimumRetryIntervalMs?: number;
  readonly random?: () => number;
  readonly jitterRatio?: number;
  readonly onBackgroundError?: (error: unknown) => void;
}

interface ReadinessWaiter {
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
  readonly deadlineTimer: unknown;
  readonly signal?: AbortSignal;
  readonly onAbort?: () => void;
}

function defaultScheduler(): KandevConnectivityScheduler {
  return {
    now: Date.now,
    schedule: (callback, delayMs) => setTimeout(callback, delayMs),
    cancel: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
}

function positiveSafeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive safe integer`);
  }
  return value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class KandevRuntimeUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KandevRuntimeUnavailableError";
  }
}

/**
 * Owns only the shared WebSocket connectivity lifecycle. It never restarts the
 * host process and never retries a Kandev launch, whose side effects may be
 * ambiguous. launchd/watchdog remain responsible for process-level recovery.
 */
export class KandevConnectivitySupervisor {
  readonly #client: KandevConnectivityClientPort;
  readonly #scheduler: KandevConnectivityScheduler;
  readonly #retryDelaysMs: readonly number[];
  readonly #minimumRetryIntervalMs: number;
  readonly #random: () => number;
  readonly #jitterRatio: number;
  readonly #onBackgroundError: (error: unknown) => void;
  readonly #waiters = new Set<ReadinessWaiter>();

  #state: KandevConnectivityState = "idle";
  #failedAttempts = 0;
  #disconnectSequence = 0;
  #lastAttemptAt: number | undefined;
  #lastError: string | undefined;
  #connectInFlight: Promise<void> | undefined;
  #retryTimer: unknown | undefined;
  #retryDueAt: number | undefined;
  #unsubscribe: (() => void) | undefined;

  constructor(
    client: KandevConnectivityClientPort,
    options: KandevConnectivitySupervisorOptions = {},
  ) {
    this.#client = client;
    this.#scheduler = options.scheduler ?? defaultScheduler();
    const delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    if (delays.length === 0) {
      throw new Error("retryDelaysMs must contain at least one delay");
    }
    this.#retryDelaysMs = delays.map((delay, index) =>
      positiveSafeInteger(delay, `retryDelaysMs[${index}]`)
    );
    this.#minimumRetryIntervalMs = positiveSafeInteger(
      options.minimumRetryIntervalMs ?? DEFAULT_MINIMUM_RETRY_INTERVAL_MS,
      "minimumRetryIntervalMs",
    );
    this.#random = options.random ?? Math.random;
    this.#jitterRatio = options.jitterRatio ?? 0.2;
    if (
      !Number.isFinite(this.#jitterRatio) ||
      this.#jitterRatio < 0 ||
      this.#jitterRatio > 1
    ) {
      throw new Error("jitterRatio must be between 0 and 1");
    }
    this.#onBackgroundError = options.onBackgroundError ?? ((error) => {
      console.warn(JSON.stringify({
        event: "kandev_connectivity_retry_failed",
        message: errorMessage(error),
      }));
    });
  }

  start(): void {
    if (this.#state === "closed") {
      throw new Error("Kandev connectivity supervisor is closed");
    }
    if (this.#unsubscribe !== undefined) return;
    this.#unsubscribe = this.#client.onConnectionState((event) => {
      this.#handleConnectionEvent(event);
    });
    this.reconnectNow();
  }

  reconnectNow(): void {
    if (this.#state === "closed" || this.#state === "ready") return;
    const now = this.#scheduler.now();
    const earliest = this.#lastAttemptAt === undefined
      ? now
      : this.#lastAttemptAt + this.#minimumRetryIntervalMs;
    this.#scheduleAttempt(Math.max(0, earliest - now));
  }

  async waitUntilReady(options: KandevReadinessWaitOptions): Promise<void> {
    if (this.#state === "ready") return;
    if (this.#state === "closed") {
      throw new KandevRuntimeUnavailableError(
        "Kandev connectivity supervisor is closed",
      );
    }
    if (options.signal?.aborted === true) {
      throw new KandevRuntimeUnavailableError(
        "Kandev readiness wait was cancelled",
      );
    }
    const deadline = Date.parse(options.deadlineAt);
    if (!Number.isFinite(deadline)) {
      throw new Error("deadlineAt must be a valid timestamp");
    }
    const remaining = deadline - this.#scheduler.now();
    if (remaining <= 0) {
      throw new KandevRuntimeUnavailableError(
        "Kandev did not become ready before the Run deadline",
      );
    }

    this.reconnectNow();
    await new Promise<void>((resolve, reject) => {
      const waiter: ReadinessWaiter = {
        resolve,
        reject,
        deadlineTimer: this.#scheduler.schedule(() => {
          this.#rejectWaiter(
            waiter,
            new KandevRuntimeUnavailableError(
              "Kandev did not become ready before the Run deadline",
            ),
          );
        }, remaining),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.signal === undefined
          ? {}
          : {
              onAbort: () => {
                this.#rejectWaiter(
                  waiter,
                  new KandevRuntimeUnavailableError(
                    "Kandev readiness wait was cancelled",
                  ),
                );
              },
            }),
      };
      this.#waiters.add(waiter);
      if (waiter.signal !== undefined && waiter.onAbort !== undefined) {
        waiter.signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      if (this.#state === "ready") {
        this.#resolveWaiter(waiter);
      }
    });
  }

  snapshot(): KandevConnectivitySnapshot {
    return {
      state: this.#state,
      failedAttempts: this.#failedAttempts,
      ...(this.#retryDueAt === undefined
        ? {}
        : { nextAttemptAt: new Date(this.#retryDueAt).toISOString() }),
      ...(this.#lastError === undefined ? {} : { lastError: this.#lastError }),
    };
  }

  close(): void {
    if (this.#state === "closed") return;
    this.#state = "closed";
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#clearRetryTimer();
    const error = new KandevRuntimeUnavailableError(
      "Kandev connectivity supervisor is closed",
    );
    for (const waiter of [...this.#waiters]) {
      this.#rejectWaiter(waiter, error);
    }
  }

  #handleConnectionEvent(event: KandevConnectionStateEvent): void {
    if (this.#state === "closed") return;
    if (event.state === "connected") {
      this.#markReady();
      return;
    }
    if (event.state === "connecting") {
      this.#state = "reconnecting";
      return;
    }
    if (event.state === "closed") {
      this.#disconnectSequence += 1;
      this.#state = "degraded";
      this.#lastError = event.reason ?? "Kandev client closed";
      return;
    }
    this.#disconnectSequence += 1;
    this.#state = "degraded";
    this.#lastError = event.reason ?? "Kandev WebSocket disconnected";
    if (this.#connectInFlight === undefined) {
      this.#scheduleBackoff();
    }
  }

  #scheduleAttempt(delayMs: number): void {
    if (this.#state === "closed" || this.#connectInFlight !== undefined) return;
    const dueAt = this.#scheduler.now() + delayMs;
    if (this.#retryTimer !== undefined) {
      if (this.#retryDueAt !== undefined && this.#retryDueAt <= dueAt) return;
      this.#clearRetryTimer();
    }
    this.#retryDueAt = dueAt;
    this.#retryTimer = this.#scheduler.schedule(() => {
      this.#retryTimer = undefined;
      this.#retryDueAt = undefined;
      void this.#attemptConnect();
    }, delayMs);
  }

  #scheduleBackoff(): void {
    const index = Math.min(
      Math.max(0, this.#failedAttempts - 1),
      this.#retryDelaysMs.length - 1,
    );
    const base = this.#retryDelaysMs[index] ?? this.#retryDelaysMs[0]!;
    const jitter = (this.#random() * 2 - 1) * this.#jitterRatio;
    this.#scheduleAttempt(Math.max(1, Math.round(base * (1 + jitter))));
  }

  async #attemptConnect(): Promise<void> {
    if (
      this.#state === "closed" ||
      this.#state === "ready" ||
      this.#connectInFlight !== undefined
    ) return;
    this.#lastAttemptAt = this.#scheduler.now();
    this.#state = "reconnecting";
    const disconnectSequence = this.#disconnectSequence;
    const operation = Promise.resolve().then(() => this.#client.connect());
    this.#connectInFlight = operation;
    let failed = false;
    try {
      await operation;
      if (this.#disconnectSequence !== disconnectSequence) {
        this.#state = "degraded";
        this.#lastError = "Kandev disconnected while the connection was opening";
        failed = true;
        return;
      }
      this.#markReady();
    } catch (error) {
      if (this.#isClosed()) return;
      this.#failedAttempts += 1;
      this.#state = "degraded";
      this.#lastError = errorMessage(error);
      this.#onBackgroundError(error);
      failed = true;
    } finally {
      if (this.#connectInFlight === operation) {
        this.#connectInFlight = undefined;
      }
      if (failed && !this.#isClosed()) {
        this.#scheduleBackoff();
      }
    }
  }

  #markReady(): void {
    if (this.#state === "closed") return;
    this.#state = "ready";
    this.#failedAttempts = 0;
    this.#lastError = undefined;
    this.#clearRetryTimer();
    for (const waiter of [...this.#waiters]) {
      this.#resolveWaiter(waiter);
    }
  }

  #clearRetryTimer(): void {
    if (this.#retryTimer !== undefined) {
      this.#scheduler.cancel(this.#retryTimer);
    }
    this.#retryTimer = undefined;
    this.#retryDueAt = undefined;
  }

  #resolveWaiter(waiter: ReadinessWaiter): void {
    if (!this.#waiters.delete(waiter)) return;
    this.#cleanupWaiter(waiter);
    waiter.resolve();
  }

  #rejectWaiter(waiter: ReadinessWaiter, error: Error): void {
    if (!this.#waiters.delete(waiter)) return;
    this.#cleanupWaiter(waiter);
    waiter.reject(error);
  }

  #cleanupWaiter(waiter: ReadinessWaiter): void {
    this.#scheduler.cancel(waiter.deadlineTimer);
    if (waiter.signal !== undefined && waiter.onAbort !== undefined) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
    }
  }

  #isClosed(): boolean {
    return this.#state === "closed";
  }
}
