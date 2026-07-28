export const PROTOCOL_VERSION = "1.0" as const;

export type ProtocolVersion = typeof PROTOCOL_VERSION;
export type Sha256Digest = `sha256:${string}`;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue =
  | JsonPrimitive
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export interface ContentRef {
  readonly kind: string;
  readonly uri: string;
  readonly digest: Sha256Digest;
  readonly logicalId?: string;
  readonly revision?: string | number;
}

export interface PromotionPolicy {
  readonly requiredEvidenceKinds: readonly string[];
  readonly requireApproval: boolean;
}

export interface ContextManifest {
  readonly proposalId: string;
  readonly title: string;
  readonly inputs: Readonly<Record<string, readonly ContentRef[]>>;
  readonly promotionPolicy: PromotionPolicy;
  readonly metadata?: Readonly<Record<string, JsonValue>>;
}

export interface ContextRef {
  readonly proposalId: string;
  readonly revision: number;
  readonly digest: Sha256Digest;
}

export interface BaseContextRef {
  readonly revision: number;
  readonly digest: Sha256Digest;
}

export interface ContextSnapshot {
  readonly ref: ContextRef;
  readonly manifest: ContextManifest;
}

export interface AgentRef {
  /**
   * Stable adapter identifier, for example "kandev".
   */
  readonly adapterId: string;
  /**
   * User-facing tool identifier, for example "codex" or "claude-code".
   */
  readonly tool: string;
  readonly profile?: string;
  readonly model?: string;
}

export interface RunEnvelope {
  readonly protocolVersion: ProtocolVersion;
  readonly runId: string;
  readonly proposalId: string;
  /**
   * Context is deliberately embedded as revision + digest so a run cannot
   * silently follow a mutable "current" pointer.
   */
  readonly baseContext: BaseContextRef;
  /**
   * Generation of the promoted result observed when the run was created.
   * Promotion uses this as its compare-and-swap expectation.
   */
  readonly baseResultGeneration: number;
  /**
   * Frozen copy of the promotion policy for this run.
   */
  readonly requiredEvidenceKinds: readonly string[];
  readonly requireApproval: boolean;
  readonly agent: AgentRef;
  readonly taskKind: string;
  readonly createdAt: string;
  readonly metadata?: Readonly<Record<string, JsonValue>>;
}

export interface OutputEnvelope {
  readonly protocolVersion: ProtocolVersion;
  readonly outputId: string;
  readonly runId: string;
  readonly proposalId: string;
  readonly basedOn: BaseContextRef;
  readonly basedOnResultGeneration: number;
  /**
   * Digest of the candidate result bytes or canonical result manifest.
   */
  readonly resultDigest: Sha256Digest;
  readonly artifacts: readonly ContentRef[];
  readonly producedAt: string;
  readonly agentSessionId?: string;
  readonly agentTurnId?: string;
  readonly summary?: string;
  readonly metadata?: Readonly<Record<string, JsonValue>>;
}

export interface EvidenceProducer {
  readonly kind: "ci" | "agent" | "human" | "system";
  readonly id: string;
}

export interface EvidenceRecord {
  readonly protocolVersion: ProtocolVersion;
  readonly evidenceId: string;
  readonly runId: string;
  readonly outputId: string;
  readonly outputDigest: Sha256Digest;
  readonly basedOn: BaseContextRef;
  readonly kind: string;
  readonly passed: boolean;
  readonly artifact: ContentRef;
  readonly producer: EvidenceProducer;
  readonly producedAt: string;
  readonly metadata?: Readonly<Record<string, JsonValue>>;
}

export interface ApprovalActor {
  /**
   * Stable, provider-qualified subject identifier. Authentication and
   * authorization are responsibilities of the adapter that creates the record.
   */
  readonly subjectId: string;
  readonly provider: string;
  readonly displayName?: string;
}

export interface Approval {
  readonly protocolVersion: ProtocolVersion;
  readonly approvalId: string;
  readonly proposalId: string;
  readonly runId: string;
  readonly outputId: string;
  readonly outputDigest: Sha256Digest;
  readonly basedOn: BaseContextRef;
  readonly evidenceSetDigest: Sha256Digest;
  readonly decision: "approved" | "rejected";
  readonly actor: ApprovalActor;
  readonly decidedAt: string;
  readonly comment?: string;
}

export type PromotionStatus = "promoted" | "hold" | "rejected";

interface PromotionDecisionBase {
  readonly protocolVersion: ProtocolVersion;
  readonly decisionId: string;
  readonly idempotencyKey: string;
  readonly proposalId: string;
  readonly runId: string;
  readonly basedOn: BaseContextRef;
  readonly observedCurrentContext: BaseContextRef;
  readonly expectedResultGeneration: number;
  readonly evidenceSetDigest: Sha256Digest;
  readonly approvalDigest?: Sha256Digest;
  readonly reasons: readonly string[];
  readonly decidedAt: string;
}

export interface PromotedDecision extends PromotionDecisionBase {
  readonly status: "promoted";
  readonly outputId: string;
  readonly outputDigest: Sha256Digest;
  readonly resultingResultGeneration: number;
}

interface NonPromotedDecisionBase extends PromotionDecisionBase {
  readonly status: "hold" | "rejected";
  readonly resultingResultGeneration?: never;
}

export type NonPromotedDecision =
  | (NonPromotedDecisionBase & {
      readonly outputId: string;
      readonly outputDigest: Sha256Digest;
    })
  | (NonPromotedDecisionBase & {
      readonly outputId?: never;
      readonly outputDigest?: never;
    });

/**
 * A promoted decision always identifies the candidate and resulting generation.
 * A hold/rejection may be emitted before an output exists, but cannot carry only
 * half of an output reference or claim a resulting generation.
 */
export type PromotionDecision = PromotedDecision | NonPromotedDecision;
