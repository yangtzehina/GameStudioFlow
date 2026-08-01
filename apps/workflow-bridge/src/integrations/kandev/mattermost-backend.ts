import type { ContextKernel } from "@gamestudioflow/context-kernel";
import {
  canonicalJson,
  sha256Digest,
  type RunEnvelope,
} from "@gamestudioflow/protocol";

import type {
  AgentRunOutcome,
  FrozenConversationContext,
  ManagedAgentRunBackendPort,
} from "../../application/agent-runs/contracts.js";
import { CONVERSATION_TRIGGER_REQUEST_SOURCE } from "../../application/agent-runs/contracts.js";
import { createAgentRunContextManifest } from "../../application/agent-runs/context.js";
import { gitMetadataText } from "../../application/agent-runs/git-worktree.js";
import { HostAgentWorkspaceBoundary } from "../../application/agent-runs/workspace-boundary.js";
import type { KandevRunCoordinator } from "./run-coordinator.js";

export interface KandevMattermostBackendOptions {
  readonly agentWorkspaceRoot: string;
  readonly bridgeControlRoot: string;
  readonly workspaceId: string;
  readonly workflowId: string;
  readonly workflowStepId: string;
  readonly agentProfileId: string;
  readonly executorId: string;
  readonly executorProfileId: string;
}

export const MATTERMOST_CONTEXT_TITLE = "Mattermost coding request";
const FROZEN_CONVERSATION_REQUEST_PLACEHOLDER =
  "[resolved from frozen Mattermost conversation]";

export class KandevMattermostBackend
  implements ManagedAgentRunBackendPort<string> {
  readonly #kernel: ContextKernel;
  readonly #coordinator: KandevRunCoordinator;
  readonly #options: KandevMattermostBackendOptions;
  readonly #boundary: HostAgentWorkspaceBoundary;

  constructor(
    kernel: ContextKernel,
    coordinator: KandevRunCoordinator,
    options: KandevMattermostBackendOptions,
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
    readonly conversation?: FrozenConversationContext;
    readonly supersede?: boolean;
  }): void {
    const repository = this.#boundary.source(input.repository);
    const conversationRequest = input.conversation !== undefined;
    const conversationRequestIds = input.conversation === undefined
      ? []
      : input.conversation.requestPostIds ?? [input.conversation.triggerPostId];
    const manifest = createAgentRunContextManifest(
      {
        proposalId: input.proposalId,
        title: conversationRequest ? MATTERMOST_CONTEXT_TITLE : input.title,
        instruction: conversationRequest
          ? FROZEN_CONVERSATION_REQUEST_PLACEHOLDER
          : input.instruction,
        repositoryPath: repository,
        repositoryLogicalId: input.repositoryAlias,
        metadata: {
          entrypoint: "mattermost",
          repository_alias: input.repositoryAlias,
          ...(input.conversation === undefined
            ? {}
            : {
                conversation_agent: input.conversation.agentId,
                conversation_actor: input.conversation.actorUserId,
                conversation_channel: input.conversation.channelId,
                conversation_cutoff: input.conversation.cutoff,
                conversation_policy: input.conversation.policyVersion,
                conversation_thread: input.conversation.threadId,
                conversation_trigger: input.conversation.triggerPostId,
                conversation_request_count: String(conversationRequestIds.length),
                conversation_requests_digest: sha256Digest(
                  canonicalJson(conversationRequestIds),
                ),
                request_source: CONVERSATION_TRIGGER_REQUEST_SOURCE,
              }),
        },
        ...(input.conversation === undefined
          ? {}
          : { planning: input.conversation.artifact }),
        ...(input.conversation === undefined
          ? {}
          : { conversation: input.conversation.artifact }),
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
        if (input.supersede === true) {
          this.#kernel.publishContext(input.proposalId, manifest);
          return;
        }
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
    readonly conversation?: FrozenConversationContext;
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
      // KandevRunCoordinator and the recovery supervisor own authoritative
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
      title: input.conversation === undefined
        ? input.title
        : MATTERMOST_CONTEXT_TITLE,
      instruction: input.conversation === undefined
        ? input.instruction
        : FROZEN_CONVERSATION_REQUEST_PLACEHOLDER,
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

  async waitForOutcome(
    run: RunEnvelope,
    options: { readonly timeoutMs: number },
  ): Promise<AgentRunOutcome> {
    return this.#coordinator.waitForOutcome(run, options);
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
