import type {
  ContentRef,
  OutputEnvelope,
  RunEnvelope,
} from "@gamestudioflow/protocol";

export const CONVERSATION_TRIGGER_REQUEST_SOURCE =
  "conversation_trigger_v1" as const;

/** Immutable conversation artifact and provenance bound before a Run starts. */
export interface FrozenConversationContext {
  readonly artifact: ContentRef;
  readonly agentId: string;
  readonly provider: "mattermost";
  readonly channelId: string;
  readonly threadId: string;
  readonly triggerPostId: string;
  /** Ordered wake requests merged into this Run; the trigger is the last one. */
  readonly requestPostIds?: readonly string[];
  readonly actorUserId: string;
  /** Stable provider/local cutoff encoded by the Conversation subsystem. */
  readonly cutoff: string;
  readonly policyVersion: string;
}

/**
 * Runtime-neutral terminal result recorded by ContextKernel.
 *
 * A coding run yields a reviewable Candidate. A conversational request yields
 * an immutable agent response bound to the same frozen Run context.
 */
export type AgentRunOutcome =
  | Readonly<{
      kind: "candidate";
      output: OutputEnvelope;
    }>
  | Readonly<{
      kind: "agent_response";
      output: OutputEnvelope;
      text: string;
    }>;

export interface WaitForAgentRunOutcomeOptions {
  readonly timeoutMs: number;
  readonly pollIntervalMs?: number;
}

/** Runtime availability gate used before any external launch side effect. */
export interface ManagedAgentRuntimeAvailabilityPort {
  waitUntilReady(options: {
    readonly deadlineAt: string;
    readonly signal?: AbortSignal;
  }): Promise<void>;
}

/**
 * The common execution surface shared by Kandev-backed and local runtimes.
 * Backend-specific launch inputs and receipts remain explicit generic types;
 * this contract does not claim that every backend provides the stronger
 * AuditedAgentRuntimePort guarantees.
 */
export interface AgentRunExecutionPort<TLaunch, TReceipt> {
  launch(input: TLaunch): Promise<TReceipt>;
  waitForOutcome(
    run: RunEnvelope,
    options: WaitForAgentRunOutcomeOptions,
  ): Promise<AgentRunOutcome>;
}

export interface PrepareManagedAgentRunInput<TRepositoryTarget> {
  readonly proposalId: string;
  readonly repositoryAlias: string;
  /** Resolved only from the constructor allowlist, never from chat input. */
  readonly repository: TRepositoryTarget;
  readonly title: string;
  readonly instruction: string;
  readonly conversation?: FrozenConversationContext;
  /** Publish a newer desired Context without creating or launching a Run. */
  readonly supersede?: boolean;
}

export interface ManagedAgentRunLaunch<TRepositoryTarget> {
  readonly run: RunEnvelope;
  readonly repositoryAlias: string;
  /** Resolved only from the constructor allowlist, never from chat input. */
  readonly repository: TRepositoryTarget;
  readonly title: string;
  readonly instruction: string;
  readonly conversation?: FrozenConversationContext;
  readonly deadlineAt: string;
}

/**
 * Application-level lifecycle used by chat and other managed entrypoints.
 * Promotion freshness remains a mandatory backend responsibility.
 */
export interface ManagedAgentRunBackendPort<TRepositoryTarget>
  extends AgentRunExecutionPort<ManagedAgentRunLaunch<TRepositoryTarget>, void> {
  prepare(input: PrepareManagedAgentRunInput<TRepositoryTarget>): void;
  cancel(runId: string, reason: string): Promise<void>;
  verifyPromotionFreshness(runId: string): Promise<void>;
}
