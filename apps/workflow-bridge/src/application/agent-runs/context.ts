import {
  sha256Digest,
  type ContentRef,
  type ContextManifest,
} from "@gamestudioflow/protocol";

import { IsolatedGitView } from "./git-worktree.js";

export interface AgentRunContextManifestInput {
  readonly proposalId: string;
  readonly title: string;
  readonly instruction: string;
  readonly repositoryPath: string;
  readonly repositoryLogicalId?: string;
  readonly metadata?: Readonly<Record<string, string>>;
  /**
   * Optional content-addressed planning authority. Mattermost uses its frozen
   * Conversation Snapshot here so no trigger bytes are copied into SQLite.
   */
  readonly planning?: ContentRef;
  readonly conversation?: ContentRef;
}

/** Build the frozen single-repository M1 Context used by every entrypoint. */
export function createAgentRunContextManifest(
  input: AgentRunContextManifestInput,
  workspaceRoot: string,
  controlRoot: string,
): ContextManifest {
  const view = new IsolatedGitView(
    input.repositoryPath,
    workspaceRoot,
    controlRoot,
  );
  try {
    const commit = view.headCommit;
    const archive = view.bytes(["archive", "--format=tar", "HEAD"]);
    const logicalId = input.repositoryLogicalId ?? "m1-game-repository";
    return {
      proposalId: input.proposalId,
      title: input.title,
      inputs: {
        planning: [input.planning ?? {
          kind: "planning",
          uri: `inline://${input.proposalId}/instruction`,
          digest: sha256Digest(input.instruction),
        }],
        source: [{
          kind: "source/git-tree",
          logicalId,
          revision: commit,
          uri: `git://${logicalId}@${commit}`,
          digest: sha256Digest(archive),
        }],
        ...(input.conversation === undefined
          ? {}
          : { conversation: [input.conversation] }),
      },
      promotionPolicy: {
        requiredEvidenceKinds: ["tests"],
        requireApproval: true,
      },
      metadata: {
        slice: "m1-codex",
        ...(input.metadata ?? {}),
      },
    };
  } finally {
    view.close();
  }
}
