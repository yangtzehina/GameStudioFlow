import type { ContextKernel } from "@gamestudioflow/context-kernel";
import {
  canonicalJson,
  sha256Digest,
  type RunEnvelope,
} from "@gamestudioflow/protocol";

import type {
  MattermostRunOutcome,
  MattermostRunRuntimePort,
} from "./mattermost-run-service.js";
import { createM1ContextManifest } from "./m1-context.js";
import {
  HostAgentWorkspaceBoundary,
  type M1RunCoordinator,
} from "./m1-run-coordinator.js";
import { gitMetadataText } from "../isolated-git-view.js";

export interface M1MattermostRuntimeOptions {
  readonly agentWorkspaceRoot: string;
  readonly bridgeControlRoot: string;
  readonly workspaceId: string;
  readonly workflowId: string;
  readonly workflowStepId: string;
  readonly agentProfileId: string;
  readonly executorId: string;
  readonly executorProfileId: string;
}

export class M1MattermostRuntime implements MattermostRunRuntimePort<string> {
  readonly #kernel: ContextKernel;
  readonly #coordinator: M1RunCoordinator;
  readonly #options: M1MattermostRuntimeOptions;
  readonly #boundary: HostAgentWorkspaceBoundary;

  constructor(
    kernel: ContextKernel,
    coordinator: M1RunCoordinator,
    options: M1MattermostRuntimeOptions,
  ) {
    this.#kernel = kernel;
    this.#coordinator = coordinator;
    this.#options = options;
    this.#boundary = new HostAgentWorkspaceBoundary(
      options.agentWorkspaceRoot,
      options.bridgeControlRoot,
    );
  }

  prepare(input: {
    readonly proposalId: string;
    readonly repositoryAlias: string;
    readonly repository: string;
    readonly title: string;
    readonly instruction: string;
  }): void {
    const repository = this.#boundary.source(input.repository);
    const manifest = createM1ContextManifest(
      {
        proposalId: input.proposalId,
        title: input.title,
        instruction: input.instruction,
        repositoryPath: repository,
        repositoryLogicalId: input.repositoryAlias,
        metadata: {
          entrypoint: "mattermost",
          repository_alias: input.repositoryAlias,
        },
      },
      this.#options.agentWorkspaceRoot,
      this.#options.bridgeControlRoot,
    );

    try {
      const current = this.#kernel.proposalState(input.proposalId);
      if (
        current.desiredContext.digest !== sha256Digest(manifest) ||
        canonicalJson(current.desiredContext.manifest) !== canonicalJson(manifest)
      ) {
        throw new Error(
          `Mattermost proposal already exists with different context: ${input.proposalId}`,
        );
      }
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === `Unknown proposal: ${input.proposalId}`
      ) {
        this.#kernel.publishContext(input.proposalId, manifest);
        return;
      }
      throw error;
    }
  }

  async launch(input: {
    readonly run: RunEnvelope;
    readonly repositoryAlias: string;
    readonly repository: string;
    readonly title: string;
    readonly instruction: string;
    readonly deadlineAt: string;
  }): Promise<void> {
    try {
      const existing = this.#kernel.execution(input.run.runId);
      if (
        existing.context.revision !== input.run.baseContext.revision ||
        existing.context.digest !== input.run.baseContext.digest
      ) {
        throw new Error(
          "Recovered Mattermost execution is not bound to the frozen Run context",
        );
      }
      // M1RunCoordinator and the recovery supervisor own authoritative
      // reconciliation for an already-bound Kandev Session. Do not create a
      // second Task/Session after a Bridge restart.
      return;
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.message !== `Unknown execution for run: ${input.run.runId}`
      ) {
        throw error;
      }
    }
    const repository = this.#boundary.source(input.repository);
    await this.#coordinator.launch({
      run: input.run,
      workspaceId: this.#options.workspaceId,
      workflowId: this.#options.workflowId,
      workflowStepId: this.#options.workflowStepId,
      title: input.title,
      instruction: input.instruction,
      repositories: [{
        localPath: repository,
        baseBranch: gitMetadataText(repository, ["branch", "--show-current"]),
      }],
      agentProfileId: this.#options.agentProfileId,
      executorId: this.#options.executorId,
      executorProfileId: this.#options.executorProfileId,
      deadlineAt: input.deadlineAt,
    });
  }

  async waitForCandidate(
    run: RunEnvelope,
    options: { readonly timeoutMs: number },
  ) {
    return this.#coordinator.waitForCandidate(run, options);
  }

  async waitForOutcome(
    run: RunEnvelope,
    options: { readonly timeoutMs: number },
  ): Promise<MattermostRunOutcome> {
    const waitForOutcome = (
      this.#coordinator as M1RunCoordinator & {
        readonly waitForOutcome?: (
          run: RunEnvelope,
          options: { readonly timeoutMs: number },
        ) => Promise<MattermostRunOutcome>;
      }
    ).waitForOutcome;
    if (waitForOutcome !== undefined) {
      return waitForOutcome.call(this.#coordinator, run, options);
    }
    return {
      kind: "candidate",
      output: await this.#coordinator.waitForCandidate(run, options),
    };
  }

  async cancel(runId: string, reason: string): Promise<void> {
    await this.#coordinator.cancel(runId, reason);
  }

  async verifyPromotionFreshness(runId: string): Promise<void> {
    await this.#coordinator.verifyPromotionFreshness(runId);
  }
}

export function createBoundedMattermostScheduler(
  maximumConcurrency: number,
): (task: () => Promise<void>) => void {
  if (!Number.isSafeInteger(maximumConcurrency) || maximumConcurrency < 1) {
    throw new Error("maximumConcurrency must be a positive integer");
  }
  const queue: Array<() => Promise<void>> = [];
  let running = 0;

  const drain = (): void => {
    while (running < maximumConcurrency) {
      const task = queue.shift();
      if (task === undefined) return;
      running += 1;
      queueMicrotask(() => {
        void task()
          .catch(() => {
            // MattermostRunService persists execution failures. The scheduler
            // must not surface a second unhandled rejection.
          })
          .finally(() => {
            running -= 1;
            drain();
          });
      });
    }
  };

  return (task) => {
    queue.push(task);
    drain();
  };
}
