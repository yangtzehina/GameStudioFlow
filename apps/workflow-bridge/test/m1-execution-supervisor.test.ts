import assert from "node:assert/strict";
import { test } from "node:test";

import type {
  RunExecution,
  RunExecutionState,
} from "@gamestudioflow/context-kernel";
import {
  PROTOCOL_VERSION,
  type RunEnvelope,
} from "@gamestudioflow/protocol";

import {
  KandevExecutionSupervisor as M1ExecutionSupervisor,
  type KandevRecoveryCoordinatorPort as M1RecoveryCoordinatorPort,
  type KandevRecoverySubscriptionPort as M1RecoverySubscriptionPort,
  type KandevSupervisorScheduler as M1SupervisorScheduler,
} from "../src/integrations/kandev/execution-supervisor.ts";

const DIGEST =
  "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function execution(
  runId: string,
  deadlineAt: string | undefined,
  state: RunExecutionState = "RUNNING",
): RunExecution {
  return {
    runId,
    adapterId: "kandev",
    externalTaskId: `task-${runId}`,
    externalSessionId: `session-${runId}`,
    state,
    context: {
      revision: 1,
      digest: DIGEST,
    },
    worktrees: [],
    ...(deadlineAt === undefined ? {} : { deadlineAt }),
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function runEnvelope(runId: string): RunEnvelope {
  return {
    protocolVersion: PROTOCOL_VERSION,
    runId,
    proposalId: `proposal-${runId}`,
    baseContext: {
      revision: 1,
      digest: DIGEST,
    },
    baseResultGeneration: 0,
    requiredEvidenceKinds: [],
    requireApproval: false,
    agent: {
      adapterId: "kandev",
      tool: "codex",
    },
    taskKind: "implementation",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function recoveryKernel(runs: readonly RunExecution[]) {
  const envelopes = new Map(
    runs.map((item) => [item.runId, runEnvelope(item.runId)]),
  );
  return {
    listOpenExecutions(adapterId: string): RunExecution[] {
      assert.equal(adapterId, "kandev");
      return [...runs];
    },
    run(runId: string): RunEnvelope {
      const run = envelopes.get(runId);
      if (run === undefined) throw new Error(`unknown run ${runId}`);
      return run;
    },
  };
}

class FakeScheduler implements M1SupervisorScheduler {
  nowMs: number;
  nextId = 1;
  readonly timers = new Map<
    number,
    { readonly callback: () => void; readonly dueAt: number }
  >();
  readonly scheduledDelays: number[] = [];
  readonly cancelledHandles: unknown[] = [];

  constructor(nowMs: number) {
    this.nowMs = nowMs;
  }

  now(): number {
    return this.nowMs;
  }

  schedule(callback: () => void, delayMs: number): unknown {
    const id = this.nextId;
    this.nextId += 1;
    this.scheduledDelays.push(delayMs);
    this.timers.set(id, {
      callback,
      dueAt: this.nowMs + delayMs,
    });
    return id;
  }

  cancel(handle: unknown): void {
    this.cancelledHandles.push(handle);
    if (typeof handle === "number") {
      this.timers.delete(handle);
    }
  }

  advanceTo(nowMs: number): void {
    assert.ok(nowMs >= this.nowMs);
    this.nowMs = nowMs;
    for (;;) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.dueAt <= this.nowMs)
        .sort((left, right) => left[1].dueAt - right[1].dueAt)[0];
      if (due === undefined) return;
      this.timers.delete(due[0]);
      due[1].callback();
    }
  }
}

class FakeCoordinator implements M1RecoveryCoordinatorPort {
  readonly events: string[];
  readonly executions: Map<string, RunExecution>;
  readonly cancellations: Array<{
    readonly runId: string;
    readonly reason: string | undefined;
  }> = [];
  readonly collected: RunEnvelope[] = [];
  cancelFailuresRemaining = 0;
  beforeReconcile?: () => Promise<void>;

  constructor(events: string[], executions: readonly RunExecution[]) {
    this.events = events;
    this.executions = new Map(
      executions.map((item) => [item.runId, item]),
    );
  }

  async reconcile(runId: string): Promise<RunExecution> {
    this.events.push(`reconcile:${runId}`);
    await this.beforeReconcile?.();
    const current = this.executions.get(runId);
    if (current === undefined) {
      throw new Error(`unknown execution ${runId}`);
    }
    return current;
  }

  async cancel(runId: string, reason?: string): Promise<void> {
    this.events.push(`cancel:${runId}`);
    this.cancellations.push({ runId, reason });
    if (this.cancelFailuresRemaining > 0) {
      this.cancelFailuresRemaining -= 1;
      throw new Error("transient stop failure");
    }
  }

  async collectCandidate(
    run: RunEnvelope,
  ): Promise<{ readonly runId: string }> {
    this.events.push(`collect:${run.runId}`);
    this.collected.push(run);
    return { runId: run.runId };
  }
}

class FakeSubscriptions implements M1RecoverySubscriptionPort {
  readonly events: string[];
  readonly disposed: string[] = [];
  connectCount = 0;
  closeCount = 0;
  onResume?: (execution: RunExecution) => void;

  constructor(events: string[]) {
    this.events = events;
  }

  async connect(): Promise<void> {
    this.connectCount += 1;
  }

  async resume(execution: RunExecution): Promise<() => void> {
    this.events.push(`resume:${execution.runId}`);
    this.onResume?.(execution);
    return () => {
      this.disposed.push(execution.runId);
    };
  }

  close(): void {
    this.closeCount += 1;
  }
}

async function flushPromises(): Promise<void> {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

test("startup cancels unsafe runs and resumes, reconciles, and schedules live runs", async () => {
  const now = Date.parse("2026-02-01T00:00:00.000Z");
  const scheduler = new FakeScheduler(now);
  const runs = [
    execution("expired", new Date(now - 1).toISOString()),
    execution("missing", undefined),
    execution("live", new Date(now + 1_000).toISOString()),
  ];
  const events: string[] = [];
  const coordinator = new FakeCoordinator(events, runs);
  const subscriptions = new FakeSubscriptions(events);
  const supervisor = new M1ExecutionSupervisor(
    recoveryKernel(runs),
    coordinator,
    subscriptions,
    { scheduler },
  );

  const summary = await supervisor.start();

  assert.deepEqual(summary, {
    inspected: 3,
    resumed: 1,
    reconciledTerminal: 0,
    cancelled: 2,
    scheduled: 1,
  });
  assert.deepEqual(events, [
    "cancel:expired",
    "cancel:missing",
    "resume:live",
    "reconcile:live",
  ]);
  assert.equal(subscriptions.connectCount, 2);
  assert.match(
    coordinator.cancellations[0]?.reason ?? "",
    /deadline exceeded/,
  );
  assert.equal(
    coordinator.cancellations[0]?.reason,
    "GameStudioFlow run deadline exceeded",
  );
  assert.match(
    coordinator.cancellations[1]?.reason ?? "",
    /without a persisted deadline/,
  );
  assert.deepEqual(scheduler.scheduledDelays, [1_000, 1_000]);

  scheduler.advanceTo(now + 1_000);
  await flushPromises();

  assert.equal(coordinator.cancellations[2]?.runId, "live");
  assert.match(
    coordinator.cancellations[2]?.reason ?? "",
    /deadline exceeded/,
  );
  assert.deepEqual(subscriptions.disposed, [
    "live",
  ]);
  supervisor.close();
  assert.equal(subscriptions.closeCount, 1);
});

test("a durable transport recovery claim prevents a second Session collector", async () => {
  const now = Date.parse("2026-02-01T00:00:00.000Z");
  const scheduler = new FakeScheduler(now);
  const claimed = execution(
    "mattermost-owned",
    new Date(now + 5_000).toISOString(),
  );
  const events: string[] = [];
  const coordinator = new FakeCoordinator(events, [claimed]);
  const subscriptions = new FakeSubscriptions(events);
  const supervisor = new M1ExecutionSupervisor(
    recoveryKernel([claimed]),
    coordinator,
    subscriptions,
    {
      scheduler,
      isRecoveryClaimed: (candidate) =>
        candidate.runId === claimed.runId,
    },
  );

  const summary = await supervisor.start();

  assert.deepEqual(summary, {
    inspected: 1,
    resumed: 0,
    reconciledTerminal: 0,
    cancelled: 0,
    scheduled: 0,
  });
  assert.deepEqual(events, []);
  assert.equal(subscriptions.connectCount, 0);
  assert.equal(scheduler.timers.size, 0);
  supervisor.close();
});

test("graceful shutdown waits for an in-flight supervisor poll", async () => {
  const now = Date.parse("2026-02-01T00:00:00.000Z");
  const scheduler = new FakeScheduler(now);
  const live = execution("live-shutdown", new Date(now + 10_000).toISOString());
  const events: string[] = [];
  const coordinator = new FakeCoordinator(events, [live]);
  const subscriptions = new FakeSubscriptions(events);
  const supervisor = new M1ExecutionSupervisor(
    recoveryKernel([live]),
    coordinator,
    subscriptions,
    { scheduler },
  );
  await supervisor.start();

  const barrier = deferred<void>();
  coordinator.beforeReconcile = () => barrier.promise;
  scheduler.advanceTo(now + 1_000);
  await flushPromises();

  let stopped = false;
  const shutdown = supervisor.shutdown().then(() => {
    stopped = true;
  });
  await flushPromises();
  assert.equal(stopped, false);
  assert.equal(subscriptions.closeCount, 0);

  barrier.resolve();
  await shutdown;
  assert.equal(subscriptions.closeCount, 1);
});

test("a resume failure is cancelled per run and does not abort later recovery", async () => {
  const now = Date.parse("2026-02-01T00:00:00.000Z");
  const scheduler = new FakeScheduler(now);
  const failed = execution(
    "resume-failed",
    new Date(now + 5_000).toISOString(),
  );
  const live = execution(
    "live-after-failure",
    new Date(now + 5_000).toISOString(),
  );
  const events: string[] = [];
  const coordinator = new FakeCoordinator(events, [failed, live]);
  coordinator.cancelFailuresRemaining = 1;
  const subscriptions = new FakeSubscriptions(events);
  subscriptions.onResume = (current) => {
    if (current.runId === failed.runId) {
      throw new Error("subscription failed");
    }
  };
  const backgroundErrors: Array<{
    readonly error: unknown;
    readonly runId: string;
  }> = [];
  const supervisor = new M1ExecutionSupervisor(
    recoveryKernel([failed, live]),
    coordinator,
    subscriptions,
    {
      scheduler,
      pollIntervalMs: 1_000,
      onBackgroundError: (error, runId) => {
        backgroundErrors.push({ error, runId });
      },
    },
  );

  const summary = await supervisor.start();

  assert.deepEqual(summary, {
    inspected: 2,
    resumed: 1,
    reconciledTerminal: 0,
    cancelled: 1,
    scheduled: 1,
  });
  assert.deepEqual(events, [
    "resume:resume-failed",
    "cancel:resume-failed",
    "resume:live-after-failure",
    "reconcile:live-after-failure",
  ]);
  assert.deepEqual(
    backgroundErrors.map((item) => item.runId),
    ["resume-failed", "resume-failed"],
  );
  assert.deepEqual(subscriptions.disposed, []);
  assert.equal(subscriptions.connectCount, 1);

  scheduler.advanceTo(now + 1_000);
  await flushPromises();

  assert.deepEqual(
    coordinator.cancellations
      .filter((item) => item.runId === failed.runId)
      .map((item) => item.reason),
    [
      "GameStudioFlow stopped a run after recovery failed",
      "GameStudioFlow stopped a run after recovery failed",
    ],
  );
  assert.equal(subscriptions.connectCount, 2);
  assert.equal(
    events.filter((event) => event === "cancel:resume-failed").length,
    2,
  );
  assert.equal(
    events.filter((event) =>
      event === "reconcile:live-after-failure"
    ).length,
    2,
  );
  assert.deepEqual(subscriptions.disposed, []);

  supervisor.close();
  assert.deepEqual(subscriptions.disposed, ["live-after-failure"]);
});

test("deadline crossing during subscription cancels without reconciling or arming a timer", async () => {
  const now = Date.parse("2026-02-01T00:00:00.000Z");
  const scheduler = new FakeScheduler(now);
  const run = execution("crossed", new Date(now + 10).toISOString());
  const events: string[] = [];
  const coordinator = new FakeCoordinator(events, [run]);
  const subscriptions = new FakeSubscriptions(events);
  subscriptions.onResume = () => {
    scheduler.nowMs = now + 10;
  };
  const supervisor = new M1ExecutionSupervisor(
    recoveryKernel([run]),
    coordinator,
    subscriptions,
    { scheduler },
  );

  const summary = await supervisor.start();

  assert.deepEqual(summary, {
    inspected: 1,
    resumed: 1,
    reconciledTerminal: 0,
    cancelled: 1,
    scheduled: 0,
  });
  assert.deepEqual(events, ["resume:crossed", "cancel:crossed"]);
  assert.deepEqual(subscriptions.disposed, ["crossed"]);
  assert.equal(scheduler.timers.size, 0);
  supervisor.close();
});

test("terminal reconciliation releases the recovered subscription and does not schedule", async () => {
  const now = Date.parse("2026-02-01T00:00:00.000Z");
  const scheduler = new FakeScheduler(now);
  const listed = execution(
    "terminal",
    new Date(now + 5_000).toISOString(),
  );
  const terminal = execution(
    "terminal",
    new Date(now + 5_000).toISOString(),
    "CANCELLED",
  );
  const events: string[] = [];
  const coordinator = new FakeCoordinator(events, [terminal]);
  const subscriptions = new FakeSubscriptions(events);
  const supervisor = new M1ExecutionSupervisor(
    recoveryKernel([listed]),
    coordinator,
    subscriptions,
    { scheduler },
  );

  const summary = await supervisor.start();

  assert.deepEqual(summary, {
    inspected: 1,
    resumed: 1,
    reconciledTerminal: 1,
    cancelled: 0,
    scheduled: 0,
  });
  assert.deepEqual(events, ["resume:terminal", "reconcile:terminal"]);
  assert.deepEqual(subscriptions.disposed, ["terminal"]);
  assert.equal(scheduler.timers.size, 0);
  supervisor.close();
});

test("a recovered RUNNING execution is polled through CANDIDATE_READY and records its output", async () => {
  const now = Date.parse("2026-02-01T00:00:00.000Z");
  const scheduler = new FakeScheduler(now);
  const running = execution(
    "recover-output",
    new Date(now + 5_000).toISOString(),
  );
  const candidate = execution(
    "recover-output",
    new Date(now + 5_000).toISOString(),
    "CANDIDATE_READY",
  );
  const events: string[] = [];
  const coordinator = new FakeCoordinator(events, [running]);
  const subscriptions = new FakeSubscriptions(events);
  const supervisor = new M1ExecutionSupervisor(
    recoveryKernel([running]),
    coordinator,
    subscriptions,
    {
      scheduler,
      pollIntervalMs: 100,
    },
  );

  const summary = await supervisor.start();
  coordinator.executions.set(running.runId, candidate);
  scheduler.advanceTo(now + 100);
  await flushPromises();

  assert.deepEqual(summary, {
    inspected: 1,
    resumed: 1,
    reconciledTerminal: 0,
    cancelled: 0,
    scheduled: 1,
  });
  assert.deepEqual(events, [
    "resume:recover-output",
    "reconcile:recover-output",
    "reconcile:recover-output",
    "collect:recover-output",
  ]);
  assert.equal(coordinator.collected[0]?.runId, "recover-output");
  assert.deepEqual(subscriptions.disposed, ["recover-output"]);
  assert.equal(scheduler.timers.size, 0);

  scheduler.advanceTo(now + 5_000);
  await flushPromises();
  assert.equal(coordinator.cancellations.length, 0);
  supervisor.close();
});

test("close clears pending timers and subscriptions and prevents later cancellation", async () => {
  const now = Date.parse("2026-02-01T00:00:00.000Z");
  const scheduler = new FakeScheduler(now);
  const run = execution("live", new Date(now + 2_000).toISOString());
  const events: string[] = [];
  const coordinator = new FakeCoordinator(events, [run]);
  const subscriptions = new FakeSubscriptions(events);
  const supervisor = new M1ExecutionSupervisor(
    recoveryKernel([run]),
    coordinator,
    subscriptions,
    { scheduler },
  );
  await supervisor.start();

  supervisor.close();
  supervisor.close();
  scheduler.advanceTo(now + 2_000);
  await flushPromises();

  assert.deepEqual(events, ["resume:live", "reconcile:live"]);
  assert.deepEqual(subscriptions.disposed, ["live"]);
  assert.equal(subscriptions.closeCount, 1);
  assert.equal(scheduler.timers.size, 0);
  assert.equal(scheduler.cancelledHandles.length, 2);
});

test("long absolute deadlines are re-armed without overflowing Node timers", async () => {
  const now = Date.parse("2026-02-01T00:00:00.000Z");
  const scheduler = new FakeScheduler(now);
  const deadline = now + 2_147_483_647 + 25;
  const run = execution("long", new Date(deadline).toISOString());
  const events: string[] = [];
  const coordinator = new FakeCoordinator(events, [run]);
  const subscriptions = new FakeSubscriptions(events);
  const supervisor = new M1ExecutionSupervisor(
    recoveryKernel([run]),
    coordinator,
    subscriptions,
    {
      scheduler,
      pollIntervalMs: 2_147_483_647 + 100,
    },
  );
  await supervisor.start();

  assert.deepEqual(scheduler.scheduledDelays, [
    2_147_483_647,
    2_147_483_647,
  ]);
  scheduler.advanceTo(now + 2_147_483_647);
  assert.deepEqual(scheduler.scheduledDelays, [
    2_147_483_647,
    2_147_483_647,
    25,
  ]);
  scheduler.advanceTo(deadline);
  await flushPromises();

  assert.equal(coordinator.cancellations[0]?.runId, "long");
  supervisor.close();
});

test("a failed deadline stop remains supervised and is retried", async () => {
  const now = Date.parse("2026-02-01T00:00:00.000Z");
  const scheduler = new FakeScheduler(now);
  const run = execution("retry", new Date(now + 10).toISOString());
  const events: string[] = [];
  const coordinator = new FakeCoordinator(events, [run]);
  coordinator.cancelFailuresRemaining = 1;
  const subscriptions = new FakeSubscriptions(events);
  const backgroundErrors: Array<{
    readonly error: unknown;
    readonly runId: string;
  }> = [];
  const supervisor = new M1ExecutionSupervisor(
    recoveryKernel([run]),
    coordinator,
    subscriptions,
    {
      scheduler,
      onBackgroundError: (error, runId) => {
        backgroundErrors.push({ error, runId });
      },
    },
  );
  await supervisor.start();

  scheduler.advanceTo(now + 10);
  await flushPromises();

  assert.equal(coordinator.cancellations.length, 1);
  assert.equal(backgroundErrors[0]?.runId, "retry");
  assert.deepEqual(subscriptions.disposed, []);
  assert.deepEqual(scheduler.scheduledDelays, [10, 1_000, 1_000]);

  scheduler.advanceTo(now + 1_010);
  await flushPromises();

  assert.equal(coordinator.cancellations.length, 2);
  assert.deepEqual(
    coordinator.cancellations.map((item) => item.reason),
    [
      "GameStudioFlow run deadline exceeded",
      "GameStudioFlow run deadline exceeded",
    ],
  );
  assert.deepEqual(subscriptions.disposed, ["retry"]);
  assert.equal(scheduler.timers.size, 0);
  supervisor.close();
});

test("an expired startup cleanup failure is retained and retried in the live supervisor", async () => {
  const now = Date.parse("2026-02-01T00:00:00.000Z");
  const scheduler = new FakeScheduler(now);
  const run = execution("startup-retry", new Date(now - 1).toISOString());
  const events: string[] = [];
  const coordinator = new FakeCoordinator(events, [run]);
  coordinator.cancelFailuresRemaining = 1;
  const subscriptions = new FakeSubscriptions(events);
  const backgroundErrors: unknown[] = [];
  const supervisor = new M1ExecutionSupervisor(
    recoveryKernel([run]),
    coordinator,
    subscriptions,
    {
      scheduler,
      onBackgroundError: (error) => {
        backgroundErrors.push(error);
      },
    },
  );

  const summary = await supervisor.start();

  assert.deepEqual(summary, {
    inspected: 1,
    resumed: 0,
    reconciledTerminal: 0,
    cancelled: 1,
    scheduled: 0,
  });
  assert.deepEqual(events, [
    "cancel:startup-retry",
  ]);
  assert.equal(subscriptions.connectCount, 1);
  assert.equal(backgroundErrors.length, 1);
  assert.deepEqual(subscriptions.disposed, []);
  assert.deepEqual(scheduler.scheduledDelays, [1_000]);

  scheduler.advanceTo(now + 1_000);
  await flushPromises();

  assert.deepEqual(events, [
    "cancel:startup-retry",
    "cancel:startup-retry",
  ]);
  assert.deepEqual(
    coordinator.cancellations.map((item) => item.reason),
    [
      "GameStudioFlow run deadline exceeded",
      "GameStudioFlow run deadline exceeded",
    ],
  );
  assert.deepEqual(subscriptions.disposed, []);
  supervisor.close();
});
