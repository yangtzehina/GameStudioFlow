import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { ContextKernel } from "@gamestudioflow/context-kernel";
import {
  sha256Digest,
  type ContextManifest,
  type OutputEnvelope,
  type RunEnvelope,
} from "@gamestudioflow/protocol";

import {
  MattermostPostConflictError,
  MattermostRepositoryAliasError,
  InMemoryMattermostRunStore,
  MattermostRunService,
  type MattermostBackgroundScheduler,
  type MattermostStoredRun,
  type StartMattermostRunInput,
} from "../src/features/mattermost/run-service.ts";
import type {
  ManagedAgentRunBackendPort as MattermostRunRuntimePort,
} from "../src/application/agent-runs/contracts.ts";
import { SqliteMattermostRunStore } from "../src/features/mattermost/durable-run-store.ts";

interface RepositoryTarget {
  readonly repositoryPath: string;
}

class ManualScheduler {
  readonly tasks: Array<() => Promise<void>> = [];

  readonly schedule: MattermostBackgroundScheduler = (task) => {
    this.tasks.push(task);
  };

  take(): () => Promise<void> {
    const task = this.tasks.shift();
    assert.ok(task, "expected a scheduled background task");
    return task;
  }

  async runNext(): Promise<void> {
    await this.take()();
  }
}

function deferred<T = void>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function publishProposal(
  kernel: ContextKernel,
  proposalId: string,
  options: {
    readonly requiredEvidenceKinds?: readonly string[];
    readonly requireApproval?: boolean;
  } = {},
): void {
  const manifest: ContextManifest = {
    proposalId,
    title: `Proposal ${proposalId}`,
    inputs: {},
    promotionPolicy: {
      requiredEvidenceKinds: options.requiredEvidenceKinds ?? ["tests"],
      requireApproval: options.requireApproval ?? true,
    },
  };
  kernel.publishContext(proposalId, manifest);
}

function recordCandidate(
  kernel: ContextKernel,
  run: RunEnvelope,
  label = "candidate patch",
): OutputEnvelope {
  const digest = sha256Digest(label);
  return kernel.recordOutputOnce(run.runId, {
    basedOn: run.baseContext,
    artifact: {
      kind: "candidate/diff",
      uri: `cas://sha256/${digest.slice("sha256:".length)}`,
      digest,
    },
    artifactBytes: label,
    summary: `Candidate for ${run.runId}`,
  });
}

function recordAgentResponse(
  kernel: ContextKernel,
  run: RunEnvelope,
  response: string,
): OutputEnvelope {
  const digest = sha256Digest(response);
  return kernel.recordOutputOnce(run.runId, {
    basedOn: run.baseContext,
    artifact: {
      kind: "agent/text-response",
      uri: `cas://sha256/${digest.slice("sha256:".length)}`,
      digest,
    },
    artifactBytes: response,
    summary: response,
    metadata: {
      outcome_kind: "agent_response",
      response_digest: digest,
    },
  });
}

function startInput(
  overrides: Partial<StartMattermostRunInput> = {},
): StartMattermostRunInput {
  return {
    postId: "mattermost-post-1",
    proposalId: "PROP-MM-1",
    repoAlias: "game-client",
    title: "Mattermost requested implementation",
    instruction: "Implement the requested gameplay change and run tests.",
    ...overrides,
  };
}

function prepareManagedRun(): void {}

test("starts immediately, resolves only allowlisted repositories, and replays a postId", async (t) => {
  const kernel = new ContextKernel();
  t.after(() => kernel.close());
  publishProposal(kernel, "PROP-MM-1");
  const scheduler = new ManualScheduler();
  const trustedRepository = {
    repositoryPath: "/srv/gamestudioflow/repositories/game-client",
  } as const;
  const launches: Array<{
    readonly repository: RepositoryTarget;
    readonly repositoryAlias: string;
  }> = [];
  let waitCalls = 0;
  const runtime: MattermostRunRuntimePort<RepositoryTarget> = {
    prepare: prepareManagedRun,
    async launch(input): Promise<void> {
      launches.push({
        repository: input.repository,
        repositoryAlias: input.repositoryAlias,
      });
    },
    async waitForOutcome(run) {
      waitCalls += 1;
      return { kind: "candidate", output: recordCandidate(kernel, run) };
    },
    async cancel(): Promise<void> {},
    async verifyPromotionFreshness(): Promise<void> {},
  };
  const service = new MattermostRunService(
    kernel,
    runtime,
    { "game-client": trustedRepository },
    {
      agent: {
        adapterId: "kandev",
        tool: "codex",
        profile: "profile-codex-safe",
      },
      now: () => new Date("2026-07-30T00:00:00.000Z"),
      schedule: scheduler.schedule,
      timeoutMs: 60_000,
    },
  );
  const input = startInput();

  const started = await service.start(input);

  assert.equal(started.duplicate, false);
  assert.equal(started.status.phase, "queued");
  assert.equal(launches.length, 0, "start must not wait for runtime launch");
  assert.equal(scheduler.tasks.length, 1);

  const replay = await service.start(input);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.runId, started.runId);
  assert.equal(scheduler.tasks.length, 1, "a replay must not schedule twice");

  await assert.rejects(
    () => service.start(startInput({ instruction: "Different request" })),
    MattermostPostConflictError,
  );
  await assert.rejects(
    () =>
      service.start(startInput({
        postId: "mattermost-post-unknown-repo",
        repoAlias: "unregistered-repo",
      })),
    MattermostRepositoryAliasError,
  );
  await assert.rejects(
    () =>
      service.start(startInput({
        postId: "mattermost-post-path",
        repoAlias: "../game-client",
      })),
    MattermostRepositoryAliasError,
  );

  await scheduler.runNext();

  assert.equal(launches.length, 1);
  assert.equal(launches[0]?.repository, trustedRepository);
  assert.equal(launches[0]?.repositoryAlias, "game-client");
  assert.equal(waitCalls, 1);
  const status = await service.status(started.runId);
  assert.equal(status.phase, "candidate_ready");
  assert.ok(status.candidate?.resultDigest.startsWith("sha256:"));
  const candidate = await service.candidate(started.runId);
  assert.equal(candidate?.outputId, status.candidate?.outputId);
});

test("agent_request lets Codex return a terminal answer that cannot be approved or promoted", async (t) => {
  const kernel = new ContextKernel();
  t.after(() => kernel.close());
  publishProposal(kernel, "PROP-MM-1");
  const scheduler = new ManualScheduler();
  let freshnessChecks = 0;
  const response = "这是架构说明，不需要修改代码。";
  const runtime: MattermostRunRuntimePort<RepositoryTarget> = {
    prepare: prepareManagedRun,
    async launch(): Promise<void> {},
    async waitForOutcome(run) {
      const output = recordAgentResponse(kernel, run, response);
      return { kind: "agent_response", output, text: response };
    },
    async cancel(): Promise<void> {},
    async verifyPromotionFreshness(): Promise<void> {
      freshnessChecks += 1;
    },
  };
  const service = new MattermostRunService(
    kernel,
    runtime,
    { "game-client": { repositoryPath: "/trusted/game-client" } },
    {
      agent: { adapterId: "kandev", tool: "codex" },
      schedule: scheduler.schedule,
    },
  );

  const started = await service.start(startInput({ mode: "agent_request" }));
  assert.equal(kernel.run(started.runId).taskKind, "agent_request");
  await scheduler.runNext();

  const answered = await service.status(started.runId);
  assert.equal(answered.mode, "agent_request");
  assert.equal(answered.phase, "answered");
  assert.equal(answered.response?.text, response);
  assert.equal(await service.candidate(started.runId), undefined);
  await assert.rejects(
    () => service.approve({
      runId: started.runId,
      actor: { provider: "mattermost", subjectId: "user-1" },
    }),
    /cannot be approved as candidates/,
  );

  const held = await service.promote({ runId: started.runId });
  assert.equal(held.status, "hold");
  assert.ok(held.reasons.includes("non_promotable_output"));
  assert.equal(freshnessChecks, 0);
});

test("implementation mode fails closed if a runtime reports a text answer", async (t) => {
  const kernel = new ContextKernel();
  t.after(() => kernel.close());
  publishProposal(kernel, "PROP-MM-1");
  const scheduler = new ManualScheduler();
  const response = "No code change was needed.";
  const runtime: MattermostRunRuntimePort<RepositoryTarget> = {
    prepare: prepareManagedRun,
    async launch(): Promise<void> {},
    async waitForOutcome(run) {
      const output = recordAgentResponse(kernel, run, response);
      return { kind: "agent_response", output, text: response };
    },
    async cancel(): Promise<void> {},
    async verifyPromotionFreshness(): Promise<void> {},
  };
  const service = new MattermostRunService(
    kernel,
    runtime,
    { "game-client": { repositoryPath: "/trusted/game-client" } },
    {
      agent: { adapterId: "kandev", tool: "codex" },
      schedule: scheduler.schedule,
    },
  );

  const started = await service.start(startInput());
  await scheduler.runNext();

  const failed = await service.status(started.runId);
  assert.equal(failed.mode, "implementation");
  assert.equal(failed.phase, "failed");
  assert.match(failed.error ?? "", /Implementation runs cannot complete/);
  assert.equal(failed.response, undefined);
});

test("managed runtime contract rejects the removed candidate-only fallback", (t) => {
  const kernel = new ContextKernel();
  t.after(() => kernel.close());
  assert.throws(
    () => new MattermostRunService(
      kernel,
      {
        prepare: prepareManagedRun,
        async launch(): Promise<void> {},
        async waitForCandidate(): Promise<OutputEnvelope> {
          throw new Error("legacy fallback must never run");
        },
        async cancel(): Promise<void> {},
        async verifyPromotionFreshness(): Promise<void> {},
      } as unknown as MattermostRunRuntimePort<RepositoryTarget>,
      { "game-client": { repositoryPath: "/trusted/game-client" } },
      { agent: { adapterId: "kandev", tool: "codex" } },
    ),
    /must implement waitForOutcome/,
  );
});

test("managed runtime contract rejects a missing prepare hook", (t) => {
  const kernel = new ContextKernel();
  t.after(() => kernel.close());
  assert.throws(
    () => new MattermostRunService(
      kernel,
      {
        async launch(): Promise<void> {},
        async waitForOutcome() {
          throw new Error("missing prepare backend must never run");
        },
        async cancel(): Promise<void> {},
        async verifyPromotionFreshness(): Promise<void> {},
      } as unknown as MattermostRunRuntimePort<RepositoryTarget>,
      { "game-client": { repositoryPath: "/trusted/game-client" } },
      { agent: { adapterId: "kandev", tool: "codex" } },
    ),
    /must implement prepare/,
  );
});

test("managed runtime contract rejects a foreign Run output", async (t) => {
  const kernel = new ContextKernel();
  t.after(() => kernel.close());
  publishProposal(kernel, "PROP-MM-1");
  publishProposal(kernel, "PROP-FOREIGN");
  const foreign = kernel.startRun("PROP-FOREIGN", {
    adapterId: "kandev",
    tool: "codex",
  });
  const scheduler = new ManualScheduler();
  const runtime: MattermostRunRuntimePort<RepositoryTarget> = {
    prepare: prepareManagedRun,
    async launch(): Promise<void> {},
    async waitForOutcome() {
      return {
        kind: "candidate",
        output: recordCandidate(kernel, foreign, "foreign candidate"),
      };
    },
    async cancel(): Promise<void> {},
    async verifyPromotionFreshness(): Promise<void> {},
  };
  const service = new MattermostRunService(
    kernel,
    runtime,
    { "game-client": { repositoryPath: "/trusted/game-client" } },
    {
      agent: { adapterId: "kandev", tool: "codex" },
      schedule: scheduler.schedule,
    },
  );

  const started = await service.start(startInput());
  await scheduler.runNext();

  const status = await service.status(started.runId);
  assert.equal(status.phase, "failed");
  assert.match(status.error ?? "", /does not belong to the requested run/);
  assert.equal(kernel.outputForRun(started.runId), undefined);
});

test("managed runtime contract records no Output when execution fails", async (t) => {
  const kernel = new ContextKernel();
  t.after(() => kernel.close());
  publishProposal(kernel, "PROP-MM-1");
  const scheduler = new ManualScheduler();
  const runtime: MattermostRunRuntimePort<RepositoryTarget> = {
    prepare: prepareManagedRun,
    async launch(): Promise<void> {},
    async waitForOutcome() {
      throw new Error("backend collection failed");
    },
    async cancel(): Promise<void> {},
    async verifyPromotionFreshness(): Promise<void> {},
  };
  const service = new MattermostRunService(
    kernel,
    runtime,
    { "game-client": { repositoryPath: "/trusted/game-client" } },
    {
      agent: { adapterId: "kandev", tool: "codex" },
      schedule: scheduler.schedule,
    },
  );

  const started = await service.start(startInput());
  await scheduler.runNext();

  const status = await service.status(started.runId);
  assert.equal(status.phase, "failed");
  assert.match(status.error ?? "", /backend collection failed/);
  assert.equal(kernel.outputForRun(started.runId), undefined);
});

test("a lost transport insert recovers the Kernel Run before mutable prepare", async (t) => {
  class RejectingInsertStore extends InMemoryMattermostRunStore {
    override insert(_record: MattermostStoredRun): void {
      throw new Error("simulated transport receipt loss");
    }
  }

  const kernel = new ContextKernel();
  t.after(() => kernel.close());
  publishProposal(kernel, "PROP-MM-1");
  const scheduler = new ManualScheduler();
  let prepareCalls = 0;
  let rejectPrepare = false;
  const runtime: MattermostRunRuntimePort<RepositoryTarget> = {
    prepare(): void {
      prepareCalls += 1;
      if (rejectPrepare) throw new Error("repository context drifted");
    },
    async launch(): Promise<void> {},
    async waitForOutcome(run) {
      return {
        kind: "candidate",
        output: recordCandidate(kernel, run, "recovered candidate"),
      };
    },
    async cancel(): Promise<void> {},
    async verifyPromotionFreshness(): Promise<void> {},
  };
  const repositories = {
    "game-client": {
      repositoryPath: "/srv/gamestudioflow/repositories/game-client",
    },
  } as const;
  const options = {
    agent: { adapterId: "kandev", tool: "codex" },
    schedule: scheduler.schedule,
    timeoutMs: 60_000,
  } as const;

  const interrupted = new MattermostRunService(
    kernel,
    runtime,
    repositories,
    { ...options, store: new RejectingInsertStore() },
  );
  await assert.rejects(
    () => interrupted.start(startInput()),
    /transport receipt loss/,
  );
  assert.equal(prepareCalls, 1);

  rejectPrepare = true;
  const recovered = new MattermostRunService(
    kernel,
    runtime,
    repositories,
    { ...options, store: new InMemoryMattermostRunStore() },
  );
  const receipt = await recovered.start(startInput());
  assert.equal(receipt.duplicate, true);
  assert.equal(prepareCalls, 1, "recovery must not re-evaluate mutable repository state");
  await scheduler.runNext();
  assert.equal((await recovered.status(receipt.runId)).phase, "candidate_ready");
});

test("recovers a durable queued run after restart without creating a second Kernel Run", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gsf-mm-run-recovery-"));
  const filename = path.join(directory, "bridge.sqlite");
  const firstKernel = new ContextKernel(filename);
  const firstStore = new SqliteMattermostRunStore(filename);
  const firstScheduler = new ManualScheduler();
  try {
    publishProposal(firstKernel, "PROP-MM-1");
    const firstService = new MattermostRunService(
      firstKernel,
      {
        prepare: prepareManagedRun,
        async launch(): Promise<void> {},
        async waitForOutcome() {
          throw new Error("first process never dispatched its queued task");
        },
        async cancel(): Promise<void> {},
        async verifyPromotionFreshness(): Promise<void> {},
      },
      { "game-client": { repositoryPath: "/trusted/game-client" } },
      {
        agent: { adapterId: "kandev", tool: "codex" },
        schedule: firstScheduler.schedule,
        store: firstStore,
      },
    );
    const started = await firstService.start(startInput());
    assert.equal(firstScheduler.tasks.length, 1);
    firstStore.close();
    firstKernel.close();

    const recoveredKernel = new ContextKernel(filename);
    const recoveredStore = new SqliteMattermostRunStore(filename);
    const recoveredScheduler = new ManualScheduler();
    let launches = 0;
    try {
      const recoveredService = new MattermostRunService(
        recoveredKernel,
        {
          prepare: prepareManagedRun,
          async launch(): Promise<void> {
            launches += 1;
          },
          async waitForOutcome(run) {
            return {
              kind: "candidate",
              output: recordCandidate(
                recoveredKernel,
                run,
                "recovered candidate",
              ),
            };
          },
          async cancel(): Promise<void> {},
          async verifyPromotionFreshness(): Promise<void> {},
        },
        { "game-client": { repositoryPath: "/trusted/game-client" } },
        {
          agent: { adapterId: "kandev", tool: "codex" },
          schedule: recoveredScheduler.schedule,
          store: recoveredStore,
        },
      );
      assert.equal(recoveredScheduler.tasks.length, 1);
      await recoveredScheduler.runNext();
      assert.equal(launches, 1);
      assert.equal((await recoveredService.status(started.runId)).phase, "candidate_ready");
      assert.equal(
        (await recoveredService.start(startInput())).runId,
        started.runId,
      );
    } finally {
      recoveredStore.close();
      recoveredKernel.close();
    }
  } finally {
    try {
      firstStore.close();
    } catch {
      // Closed before simulating process restart.
    }
    try {
      firstKernel.close();
    } catch {
      // Closed before simulating process restart.
    }
    rmSync(directory, { force: true, recursive: true });
  }
});

test("cancelling a queued run prevents any runtime side effect", async (t) => {
  const kernel = new ContextKernel();
  t.after(() => kernel.close());
  publishProposal(kernel, "PROP-MM-1");
  const scheduler = new ManualScheduler();
  let launchCalls = 0;
  let waitCalls = 0;
  let cancelCalls = 0;
  const runtime: MattermostRunRuntimePort<RepositoryTarget> = {
    prepare: prepareManagedRun,
    async launch(): Promise<void> {
      launchCalls += 1;
    },
    async waitForOutcome() {
      waitCalls += 1;
      throw new Error("waitForOutcome must not be reached");
    },
    async cancel(): Promise<void> {
      cancelCalls += 1;
    },
    async verifyPromotionFreshness(): Promise<void> {},
  };
  const service = new MattermostRunService(
    kernel,
    runtime,
    { "game-client": { repositoryPath: "/trusted/game-client" } },
    {
      agent: { adapterId: "kandev", tool: "codex" },
      schedule: scheduler.schedule,
    },
  );

  const started = await service.start(startInput());
  const cancelled = await service.cancel(started.runId);
  await scheduler.runNext();

  assert.equal(cancelled.phase, "cancelled");
  assert.equal((await service.status(started.runId)).phase, "cancelled");
  assert.equal(launchCalls, 0);
  assert.equal(waitCalls, 0);
  assert.equal(cancelCalls, 0);
});

test("cancelling during launch waits for binding and cancels the runtime exactly once", async (t) => {
  const kernel = new ContextKernel();
  t.after(() => kernel.close());
  publishProposal(kernel, "PROP-MM-1");
  const scheduler = new ManualScheduler();
  const launchEntered = deferred<void>();
  const releaseLaunch = deferred<void>();
  let cancelCalls = 0;
  const cancelReasons: string[] = [];
  let waitCalls = 0;
  const runtime: MattermostRunRuntimePort<RepositoryTarget> = {
    prepare: prepareManagedRun,
    async launch(): Promise<void> {
      launchEntered.resolve();
      await releaseLaunch.promise;
    },
    async waitForOutcome() {
      waitCalls += 1;
      throw new Error("waitForOutcome must not be reached");
    },
    async cancel(_runId, reason): Promise<void> {
      cancelCalls += 1;
      cancelReasons.push(reason);
    },
    async verifyPromotionFreshness(): Promise<void> {},
  };
  const service = new MattermostRunService(
    kernel,
    runtime,
    { "game-client": { repositoryPath: "/trusted/game-client" } },
    {
      agent: { adapterId: "kandev", tool: "codex" },
      schedule: scheduler.schedule,
    },
  );

  const started = await service.start(startInput());
  const background = scheduler.take()();
  await launchEntered.promise;

  const first = await service.cancel(started.runId, "cancel during launch");
  const replay = await service.cancel(started.runId, "ignored replay reason");

  assert.equal(first.phase, "cancelling");
  assert.equal(replay.phase, "cancelling");
  assert.equal(cancelCalls, 0, "the runtime is not bound until launch returns");
  releaseLaunch.resolve();
  await background;

  assert.equal(cancelCalls, 1);
  assert.deepEqual(cancelReasons, ["cancel during launch"]);
  assert.equal(waitCalls, 0);
  assert.equal((await service.status(started.runId)).phase, "cancelled");
});

test("a failed launch with a pending cancel settles cancelled without runtime cancellation", async (t) => {
  const kernel = new ContextKernel();
  t.after(() => kernel.close());
  publishProposal(kernel, "PROP-MM-1");
  const scheduler = new ManualScheduler();
  const launchEntered = deferred<void>();
  const releaseLaunch = deferred<void>();
  let cancelCalls = 0;
  const runtime: MattermostRunRuntimePort<RepositoryTarget> = {
    prepare: prepareManagedRun,
    async launch(): Promise<void> {
      launchEntered.resolve();
      await releaseLaunch.promise;
      throw new Error("launch failed before returning a binding");
    },
    async waitForOutcome() {
      throw new Error("waitForOutcome must not be reached");
    },
    async cancel(): Promise<void> {
      cancelCalls += 1;
    },
    async verifyPromotionFreshness(): Promise<void> {},
  };
  const service = new MattermostRunService(
    kernel,
    runtime,
    { "game-client": { repositoryPath: "/trusted/game-client" } },
    {
      agent: { adapterId: "kandev", tool: "codex" },
      schedule: scheduler.schedule,
    },
  );

  const started = await service.start(startInput());
  const background = scheduler.take()();
  await launchEntered.promise;
  assert.equal((await service.cancel(started.runId)).phase, "cancelling");

  releaseLaunch.resolve();
  await background;

  const status = await service.status(started.runId);
  assert.equal(status.phase, "cancelled");
  assert.equal(status.error, undefined);
  assert.equal(await service.candidate(started.runId), undefined);
  assert.equal(cancelCalls, 0);
});

test("a late cancel observes an authoritative candidate and never cancels its finished turn", async (t) => {
  const kernel = new ContextKernel();
  t.after(() => kernel.close());
  publishProposal(kernel, "PROP-MM-1");
  const scheduler = new ManualScheduler();
  const candidateRecorded = deferred<void>();
  const releaseCandidate = deferred<void>();
  let cancelCalls = 0;
  let waitCalls = 0;
  const runtime: MattermostRunRuntimePort<RepositoryTarget> = {
    prepare: prepareManagedRun,
    async launch(): Promise<void> {},
    async waitForOutcome(run) {
      waitCalls += 1;
      const output = recordCandidate(kernel, run, "already finished patch");
      candidateRecorded.resolve();
      await releaseCandidate.promise;
      return { kind: "candidate", output };
    },
    async cancel(): Promise<void> {
      cancelCalls += 1;
    },
    async verifyPromotionFreshness(): Promise<void> {},
  };
  const service = new MattermostRunService(
    kernel,
    runtime,
    { "game-client": { repositoryPath: "/trusted/game-client" } },
    {
      agent: { adapterId: "kandev", tool: "codex" },
      schedule: scheduler.schedule,
    },
  );

  const started = await service.start(startInput());
  const background = scheduler.take()();
  await candidateRecorded.promise;

  const result = await service.cancel(started.runId);

  assert.equal(result.phase, "candidate_ready");
  assert.equal(cancelCalls, 0);
  assert.equal(waitCalls, 1);
  releaseCandidate.resolve();
  await background;
  assert.equal((await service.status(started.runId)).phase, "candidate_ready");
});

test("promotion is kernel-gated: missing trusted evidence holds without a Git mutation", async (t) => {
  const kernel = new ContextKernel();
  t.after(() => kernel.close());
  publishProposal(kernel, "PROP-MM-1", {
    requiredEvidenceKinds: ["tests"],
    requireApproval: true,
  });
  const scheduler = new ManualScheduler();
  let launchCalls = 0;
  let waitCalls = 0;
  let cancelCalls = 0;
  let freshnessChecks = 0;
  const runtime: MattermostRunRuntimePort<RepositoryTarget> = {
    prepare: prepareManagedRun,
    async launch(): Promise<void> {
      launchCalls += 1;
    },
    async waitForOutcome(run) {
      waitCalls += 1;
      return {
        kind: "candidate",
        output: recordCandidate(kernel, run, "promotion candidate patch"),
      };
    },
    async cancel(): Promise<void> {
      cancelCalls += 1;
    },
    async verifyPromotionFreshness(): Promise<void> {
      freshnessChecks += 1;
    },
  };
  const service = new MattermostRunService(
    kernel,
    runtime,
    { "game-client": { repositoryPath: "/trusted/game-client" } },
    {
      agent: { adapterId: "kandev", tool: "codex" },
      schedule: scheduler.schedule,
    },
  );

  const started = await service.start(startInput());
  await scheduler.runNext();
  await assert.rejects(
    () => service.approve({
      runId: started.runId,
      actor: { provider: "untrusted", subjectId: "user-1" },
    }),
    /authenticated by Mattermost/,
  );
  await service.approve({
    runId: started.runId,
    actor: {
      provider: "mattermost",
      subjectId: "mattermost:user-1",
      displayName: "Reviewer One",
    },
  });

  const held = await service.promote({ runId: started.runId });

  assert.equal(held.status, "hold");
  assert.ok(held.reasons.includes("evidence_failed_or_missing"));
  assert.equal(kernel.proposalState("PROP-MM-1").currentResult, null);
  assert.equal(launchCalls, 1);
  assert.equal(waitCalls, 1);
  assert.equal(cancelCalls, 0);
  assert.equal(freshnessChecks, 1);

  kernel.recordEvidence(started.runId, {
    kind: "tests",
    passed: true,
    uri: "ci://trusted/build-123/tests",
    content: "all tests passed",
    producer: { kind: "ci", id: "trusted-ci" },
  });
  await service.approve({
    runId: started.runId,
    actor: {
      provider: "mattermost",
      subjectId: "mattermost:user-1",
      displayName: "Reviewer One",
    },
    comment: "Trusted CI is green.",
  });
  const promoted = await service.promote({
    runId: started.runId,
    idempotencyKey: `mattermost:promote-after-ci:${started.runId}`,
  });

  assert.equal(promoted.status, "promoted");
  assert.equal(
    kernel.proposalState("PROP-MM-1").currentResult?.runId,
    started.runId,
  );
  assert.equal(launchCalls, 1, "promotion must not relaunch the agent");
  assert.equal(waitCalls, 1, "promotion must not recollect the candidate");
  assert.equal(cancelCalls, 0, "promotion must not cancel an agent turn");
  assert.equal(freshnessChecks, 2);
});
