import assert from "node:assert/strict";
import { setImmediate as settleImmediate } from "node:timers/promises";
import test from "node:test";

import type {
  KandevConnectionStateEvent,
  KandevConnectionStateListener,
} from "@gamestudioflow/kandev-adapter";

import {
  KandevConnectivitySupervisor,
  KandevRuntimeUnavailableError,
  type KandevConnectivityScheduler,
} from "../src/integrations/kandev/connectivity-supervisor.ts";

interface TimerRecord {
  readonly id: number;
  readonly at: number;
  readonly callback: () => void;
  cancelled: boolean;
}

class ManualClock implements KandevConnectivityScheduler {
  current = Date.parse("2026-08-01T00:00:00.000Z");
  #nextId = 1;
  readonly timers: TimerRecord[] = [];

  now(): number {
    return this.current;
  }

  schedule(callback: () => void, delayMs: number): TimerRecord {
    const timer: TimerRecord = {
      id: this.#nextId++,
      at: this.current + delayMs,
      callback,
      cancelled: false,
    };
    this.timers.push(timer);
    return timer;
  }

  cancel(handle: unknown): void {
    (handle as TimerRecord).cancelled = true;
  }

  advance(milliseconds: number): void {
    const target = this.current + milliseconds;
    while (true) {
      const next = this.timers
        .filter((timer) => !timer.cancelled && timer.at <= target)
        .sort((left, right) => left.at - right.at || left.id - right.id)[0];
      if (next === undefined) break;
      next.cancelled = true;
      this.current = next.at;
      next.callback();
    }
    this.current = target;
  }
}

function deferred(): {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
} {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

class FakeConnectivityClient {
  readonly attempts: ReturnType<typeof deferred>[] = [];
  readonly #listeners = new Set<KandevConnectionStateListener>();
  connectCalls = 0;

  connect(): Promise<void> {
    this.connectCalls += 1;
    this.emit({ state: "connecting" });
    const attempt = deferred();
    this.attempts.push(attempt);
    return attempt.promise.then(
      () => {
        this.emit({ state: "connected" });
      },
      (error) => {
        this.emit({ state: "disconnected", reason: error.message });
        throw error;
      },
    );
  }

  onConnectionState(listener: KandevConnectionStateListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  emit(event: KandevConnectionStateEvent): void {
    for (const listener of this.#listeners) listener(event);
  }
}

async function settle(): Promise<void> {
  await settleImmediate();
}

test("disconnect backoff is accelerated by demand without concurrent connects", async () => {
  const clock = new ManualClock();
  const client = new FakeConnectivityClient();
  const failures: unknown[] = [];
  const supervisor = new KandevConnectivitySupervisor(client, {
    scheduler: clock,
    retryDelaysMs: [1_000, 2_000],
    minimumRetryIntervalMs: 500,
    jitterRatio: 0,
    onBackgroundError: (error) => failures.push(error),
  });
  supervisor.start();
  clock.advance(0);
  await settle();
  assert.equal(client.connectCalls, 1);

  client.attempts[0]?.reject(new Error("offline"));
  await settle();
  assert.equal(supervisor.snapshot().state, "degraded");
  assert.equal(failures.length, 1);

  const deadlineAt = new Date(clock.now() + 10_000).toISOString();
  const firstWait = supervisor.waitUntilReady({ deadlineAt });
  const secondWait = supervisor.waitUntilReady({ deadlineAt });
  clock.advance(499);
  assert.equal(client.connectCalls, 1);
  clock.advance(1);
  await settle();
  assert.equal(client.connectCalls, 2);

  supervisor.reconnectNow();
  supervisor.reconnectNow();
  assert.equal(client.connectCalls, 2, "concurrent demand must be singleflight");
  client.attempts[1]?.resolve();
  await Promise.all([firstWait, secondWait]);
  assert.deepEqual(supervisor.snapshot(), {
    state: "ready",
    failedAttempts: 0,
  });
  supervisor.close();
});

test("an established socket disconnect schedules an event-driven reconnect", async () => {
  const clock = new ManualClock();
  const client = new FakeConnectivityClient();
  const supervisor = new KandevConnectivitySupervisor(client, {
    scheduler: clock,
    retryDelaysMs: [1_000],
    minimumRetryIntervalMs: 500,
    jitterRatio: 0,
    onBackgroundError: () => undefined,
  });
  supervisor.start();
  clock.advance(0);
  await settle();
  client.attempts[0]?.resolve();
  await settle();
  assert.equal(supervisor.snapshot().state, "ready");

  client.emit({ state: "disconnected", reason: "network dropped", code: 1006 });
  assert.equal(supervisor.snapshot().state, "degraded");
  clock.advance(999);
  assert.equal(client.connectCalls, 1);
  clock.advance(1);
  await settle();
  assert.equal(client.connectCalls, 2);
  client.attempts[1]?.resolve();
  await settle();
  assert.equal(supervisor.snapshot().state, "ready");
  supervisor.close();
});

test("a cancelled queued Run stops waiting without launching", async () => {
  const clock = new ManualClock();
  const client = new FakeConnectivityClient();
  const supervisor = new KandevConnectivitySupervisor(client, {
    scheduler: clock,
    retryDelaysMs: [1_000],
    jitterRatio: 0,
    onBackgroundError: () => undefined,
  });
  supervisor.start();
  const controller = new AbortController();
  const waiting = supervisor.waitUntilReady({
    deadlineAt: new Date(clock.now() + 10_000).toISOString(),
    signal: controller.signal,
  });
  controller.abort();
  await assert.rejects(waiting, KandevRuntimeUnavailableError);
  supervisor.close();
});
