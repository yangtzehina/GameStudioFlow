import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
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
  FrozenConversationContext,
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

function frozenConversation(
  label = "conversation-v1",
  overrides: Partial<FrozenConversationContext> = {},
): FrozenConversationContext {
  const digest = sha256Digest(label);
  return {
    artifact: {
      kind: "conversation/transcript+json",
      uri: `cas://sha256/${digest.slice("sha256:".length)}`,
      digest,
    },
    agentId: "coding",
    provider: "mattermost",
    channelId: "channel-1",
    threadId: "thread-1",
    triggerPostId: "mattermost-post-1",
    actorUserId: "user-1",
    cutoff: "cursor:100",
    policyVersion: "conversation-policy-v1",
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

test("keeps a durable Run queued until runtime connectivity is ready", async (t) => {
  const kernel = new ContextKernel();
  t.after(() => kernel.close());
  publishProposal(kernel, "PROP-MM-1");
  const scheduler = new ManualScheduler();
  const ready = deferred();
  let launches = 0;
  let readinessWaits = 0;
  const service = new MattermostRunService(
    kernel,
    {
      prepare: prepareManagedRun,
      async launch(): Promise<void> {
        launches += 1;
      },
      async waitForOutcome(run) {
        return { kind: "candidate" as const, output: recordCandidate(kernel, run) };
      },
      async cancel(): Promise<void> {},
      async verifyPromotionFreshness(): Promise<void> {},
    },
    { "game-client": { repositoryPath: "/trusted/game-client" } },
    {
      agent: { adapterId: "kandev", tool: "codex" },
      availability: {
        async waitUntilReady(): Promise<void> {
          readinessWaits += 1;
          await ready.promise;
        },
      },
      schedule: scheduler.schedule,
    },
  );

  const receipt = await service.start(startInput());
  const background = scheduler.take()();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(readinessWaits, 1);
  assert.equal(launches, 0);
  assert.equal((await service.status(receipt.runId)).phase, "queued");

  ready.resolve();
  await background;
  assert.equal(launches, 1);
  assert.equal((await service.status(receipt.runId)).phase, "candidate_ready");
});

test("cancelling while disconnected aborts the queued wait without launch", async (t) => {
  const kernel = new ContextKernel();
  t.after(() => kernel.close());
  publishProposal(kernel, "PROP-MM-1");
  const scheduler = new ManualScheduler();
  let launches = 0;
  const service = new MattermostRunService(
    kernel,
    {
      prepare: prepareManagedRun,
      async launch(): Promise<void> {
        launches += 1;
      },
      async waitForOutcome() {
        throw new Error("cancelled queued Run must not wait for an outcome");
      },
      async cancel(): Promise<void> {},
      async verifyPromotionFreshness(): Promise<void> {},
    },
    { "game-client": { repositoryPath: "/trusted/game-client" } },
    {
      agent: { adapterId: "kandev", tool: "codex" },
      availability: {
        waitUntilReady({ signal }): Promise<void> {
          return new Promise((resolve, reject) => {
            if (signal?.aborted === true) {
              reject(new Error("readiness wait cancelled"));
              return;
            }
            signal?.addEventListener(
              "abort",
              () => reject(new Error("readiness wait cancelled")),
              { once: true },
            );
            void resolve;
          });
        },
      },
      schedule: scheduler.schedule,
    },
  );

  const receipt = await service.start(startInput());
  const background = scheduler.take()();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const cancelled = await service.cancel(receipt.runId);
  await background;
  assert.equal(cancelled.phase, "cancelled");
  assert.equal(launches, 0);
  assert.equal((await service.status(receipt.runId)).phase, "cancelled");
});

test("request digest binds the complete frozen conversation context", async (t) => {
  const kernel = new ContextKernel();
  t.after(() => kernel.close());
  publishProposal(kernel, "PROP-MM-1");
  const scheduler = new ManualScheduler();
  const prepared: Array<{
    readonly conversation?: FrozenConversationContext;
    readonly supersede?: boolean;
  }> = [];
  const runtime: MattermostRunRuntimePort<RepositoryTarget> = {
    prepare(input): void {
      prepared.push({
        ...(input.conversation === undefined
          ? {}
          : { conversation: input.conversation }),
        ...(input.supersede === undefined
          ? {}
          : { supersede: input.supersede }),
      });
    },
    async launch(): Promise<void> {},
    async waitForOutcome(run) {
      return { kind: "candidate", output: recordCandidate(kernel, run) };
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
  const conversation = frozenConversation();

  const started = await service.start(startInput({ conversation }));
  assert.deepEqual(started.status.conversation, {
    digest: conversation.artifact.digest,
    cutoff: conversation.cutoff,
    policyVersion: conversation.policyVersion,
  });
  assert.deepEqual(prepared, [{ conversation }]);

  const replay = await service.start(startInput({ conversation }));
  assert.equal(replay.duplicate, true);
  assert.equal(replay.runId, started.runId);
  assert.equal(prepared.length, 1, "an exact replay must not prepare again");

  const conflictingConversations = [
    frozenConversation("conversation-v2"),
    frozenConversation("conversation-v1", { agentId: "summary" }),
    frozenConversation("conversation-v1", { channelId: "channel-2" }),
    frozenConversation("conversation-v1", { threadId: "thread-2" }),
    frozenConversation("conversation-v1", {
      triggerPostId: "mattermost-post-2",
    }),
    frozenConversation("conversation-v1", { actorUserId: "user-2" }),
    frozenConversation("conversation-v1", { cutoff: "cursor:101" }),
    frozenConversation("conversation-v1", {
      policyVersion: "conversation-policy-v2",
    }),
  ];
  for (const conflictingConversation of conflictingConversations) {
    await assert.rejects(
      () => service.start(startInput({
        conversation: conflictingConversation,
      })),
      MattermostPostConflictError,
    );
  }
});

test("supersedeConversation publishes a newer desired context without mutating the frozen Run", async (t) => {
  const kernel = new ContextKernel();
  t.after(() => kernel.close());
  publishProposal(kernel, "PROP-MM-1");
  const scheduler = new ManualScheduler();
  const prepared: Array<{
    readonly conversation?: FrozenConversationContext;
    readonly supersede?: boolean;
  }> = [];
  const runtime: MattermostRunRuntimePort<RepositoryTarget> = {
    prepare(input): void {
      prepared.push({
        ...(input.conversation === undefined
          ? {}
          : { conversation: input.conversation }),
        ...(input.supersede === undefined
          ? {}
          : { supersede: input.supersede }),
      });
    },
    async launch(): Promise<void> {},
    async waitForOutcome(run) {
      return { kind: "candidate", output: recordCandidate(kernel, run) };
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
  const original = frozenConversation();
  const started = await service.start(startInput({ conversation: original }));

  service.supersedeConversation(started.runId, original);
  assert.equal(prepared.length, 1, "the same snapshot is not a new revision");

  const desired = frozenConversation("conversation-v2", {
    cutoff: "cursor:120",
    triggerPostId: "mattermost-post-2",
  });
  service.supersedeConversation(started.runId, desired);

  assert.deepEqual(prepared[1], {
    conversation: desired,
    supersede: true,
  });
  assert.deepEqual((await service.status(started.runId)).conversation, {
    digest: original.artifact.digest,
    cutoff: original.cutoff,
    policyVersion: original.policyVersion,
  });

  service.supersedeConversationCutoff(started.runId, "cursor:130");
  assert.deepEqual(prepared[2], {
    conversation: { ...original, cutoff: "cursor:130" },
    supersede: true,
  });
  assert.deepEqual((await service.status(started.runId)).conversation, {
    digest: original.artifact.digest,
    cutoff: original.cutoff,
    policyVersion: original.policyVersion,
  });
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

test("conversation-trigger runs persist no request body and recover from metadata only", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "gsf-mm-bodyless-recovery-"));
  const filename = path.join(directory, "bridge.sqlite");
  const canary = "BODYLESS_SQL_CANARY_4d09f7";
  const conversation = frozenConversation(canary);
  const firstKernel = new ContextKernel(filename);
  const firstStore = new SqliteMattermostRunStore(filename);
  const firstScheduler = new ManualScheduler();
  let runId = "";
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
        requireFrozenConversation: true,
        schedule: firstScheduler.schedule,
        store: firstStore,
      },
    );
    const started = await firstService.start(startInput({
      title: canary,
      instruction: `Implement ${canary}`,
      conversation,
    }));
    runId = started.runId;
    assert.equal(firstScheduler.tasks.length, 1);
    firstStore.close();
    firstKernel.close();

    const raw = new DatabaseSync(filename, { readOnly: true });
    try {
      const row = raw.prepare(`
        SELECT title, instruction, request_source, conversation_json
        FROM mattermost_service_runs WHERE run_id = ?
      `).get(runId) as Record<string, unknown>;
      assert.equal(row.title, null);
      assert.equal(row.instruction, null);
      assert.equal(row.request_source, "conversation_trigger_v1");
      assert.doesNotMatch(String(row.conversation_json), new RegExp(canary));
      const serialized = raw.prepare(`
        SELECT group_concat(COALESCE(title, '') || COALESCE(instruction, ''), '') AS bodies
        FROM mattermost_service_runs
      `).get() as Record<string, unknown>;
      assert.doesNotMatch(String(serialized.bodies), new RegExp(canary));
    } finally {
      raw.close();
    }

    const recoveredKernel = new ContextKernel(filename);
    const recoveredStore = new SqliteMattermostRunStore(filename);
    const recoveredScheduler = new ManualScheduler();
    const launches: Array<{
      readonly title: string;
      readonly instruction: string;
      readonly conversation?: FrozenConversationContext;
    }> = [];
    try {
      const recoveredService = new MattermostRunService(
        recoveredKernel,
        {
          prepare: prepareManagedRun,
          async launch(input): Promise<void> {
            launches.push({
              title: input.title,
              instruction: input.instruction,
              ...(input.conversation === undefined
                ? {}
                : { conversation: input.conversation }),
            });
          },
          async waitForOutcome(run) {
            return {
              kind: "candidate",
              output: recordCandidate(
                recoveredKernel,
                run,
                "bodyless recovered candidate",
              ),
            };
          },
          async cancel(): Promise<void> {},
          async verifyPromotionFreshness(): Promise<void> {},
        },
        { "game-client": { repositoryPath: "/trusted/game-client" } },
        {
          agent: { adapterId: "kandev", tool: "codex" },
          requireFrozenConversation: true,
          schedule: recoveredScheduler.schedule,
          store: recoveredStore,
        },
      );
      assert.equal(recoveredScheduler.tasks.length, 1);
      await recoveredScheduler.runNext();
      assert.deepEqual(launches, [{
        title: "Mattermost coding request",
        instruction: "[resolved from frozen Mattermost conversation]",
        conversation,
      }]);
      assert.equal(
        (await recoveredService.status(runId)).phase,
        "candidate_ready",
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
