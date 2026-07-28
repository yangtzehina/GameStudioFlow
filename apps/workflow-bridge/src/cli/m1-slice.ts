import path from "node:path";

import { ContextKernel } from "@gamestudioflow/context-kernel";
import { KandevClient } from "@gamestudioflow/kandev-adapter";
import {
  sha256Digest,
  type ContextManifest,
} from "@gamestudioflow/protocol";

import {
  HostAgentWorkspaceBoundary,
  M1RunCoordinator,
} from "../application/m1-run-coordinator.js";
import { ContentAddressedArtifactStore } from "../artifact-store.js";
import { loadM1SliceConfig } from "../config.js";
import {
  gitMetadataText,
  IsolatedGitView,
} from "../isolated-git-view.js";

interface SliceArguments {
  readonly repositoryPath: string;
  readonly workspaceId: string;
  readonly workflowId: string;
  readonly workflowStepId: string;
  readonly proposalId: string;
  readonly title: string;
  readonly instruction: string;
  readonly timeoutMs: number;
  readonly executorId: string;
  readonly executorProfileId: string;
  readonly agentProfileId?: string;
}

const DEFAULT_INSTRUCTION = [
  "Add a `parry` action to `resolveIncomingAttack`.",
  "A parry is perfect when `timingMs <= 100`: it deals no damage, restores",
  "10 stamina (capped at 100), and returns `outcome: \"perfect_parry\"`.",
  "A late parry behaves like taking the hit. Preserve existing behavior, add",
  "tests, and run the test suite.",
].join(" ");

function usage(): never {
  throw new Error(
    [
      "Usage: npm run m1:slice -- --repo PATH --workspace-id ID",
      "  --workflow-id ID --workflow-step-id ID --executor-id ID",
      "  --executor-profile-id ID [--profile-id ID]",
      "  [--proposal-id ID] [--title TEXT] [--instruction TEXT]",
      "  [--timeout-ms N]",
    ].join("\n"),
  );
}

function parsePositiveInteger(value: string | undefined, name: string): number {
  if (value === undefined) usage();
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function parseArguments(argv: readonly string[]): SliceArguments {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === undefined || !flag.startsWith("--") || value === undefined) {
      usage();
    }
    values.set(flag, value);
  }

  const repositoryPath = values.get("--repo");
  const workspaceId = values.get("--workspace-id");
  const workflowId = values.get("--workflow-id");
  const workflowStepId = values.get("--workflow-step-id");
  const executorId = values.get("--executor-id");
  const executorProfileId = values.get("--executor-profile-id");
  if (
    repositoryPath === undefined ||
    workspaceId === undefined ||
    workflowId === undefined ||
    workflowStepId === undefined ||
    executorId === undefined ||
    executorId.trim().length === 0 ||
    executorProfileId === undefined ||
    executorProfileId.trim().length === 0
  ) {
    usage();
  }

  const agentProfileId = values.get("--profile-id");
  return {
    repositoryPath: path.resolve(repositoryPath),
    workspaceId,
    workflowId,
    workflowStepId,
    executorId: executorId.trim(),
    executorProfileId: executorProfileId.trim(),
    proposalId:
      values.get("--proposal-id") ??
      `PROP-M1-${new Date().toISOString().replaceAll(/[-:.TZ]/g, "")}`,
    title: values.get("--title") ?? "Implement perfect parry",
    instruction: values.get("--instruction") ?? DEFAULT_INSTRUCTION,
    timeoutMs: parsePositiveInteger(
      values.get("--timeout-ms") ?? "900000",
      "--timeout-ms",
    ),
    ...(agentProfileId === undefined ? {} : { agentProfileId }),
  };
}

function contextManifest(
  args: SliceArguments,
  workspaceRoot: string,
  controlRoot: string,
): ContextManifest {
  const view = new IsolatedGitView(
    args.repositoryPath,
    workspaceRoot,
    controlRoot,
  );
  try {
    const commit = view.headCommit;
    const archive = view.bytes(["archive", "--format=tar", "HEAD"]);
    return {
      proposalId: args.proposalId,
      title: args.title,
      inputs: {
        planning: [{
          kind: "planning",
          uri: `inline://${args.proposalId}/instruction`,
          digest: sha256Digest(args.instruction),
        }],
        source: [{
          kind: "source/git-tree",
          logicalId: "m1-game-repository",
          revision: commit,
          uri: `git://m1-game-repository@${commit}`,
          digest: sha256Digest(archive),
        }],
      },
      promotionPolicy: {
        requiredEvidenceKinds: ["tests"],
        requireApproval: true,
      },
      metadata: {
        slice: "m1-codex",
      },
    };
  } finally {
    view.close();
  }
}

async function main(): Promise<void> {
  const config = loadM1SliceConfig();
  const parsedArgs = parseArguments(process.argv.slice(2));
  if (
    parsedArgs.agentProfileId !== undefined &&
    parsedArgs.agentProfileId !== config.kandevAgentProfileId
  ) {
    throw new Error(
      "--profile-id must match KANDEV_AGENT_PROFILE_ID so readiness and execution verify the same Codex profile",
    );
  }
  const workspaceBoundary = new HostAgentWorkspaceBoundary(
    config.agentWorkspaceRoot,
    config.bridgeControlRoot,
  );
  const repositoryPath = workspaceBoundary.source(
    parsedArgs.repositoryPath,
  );
  const args = {
    ...parsedArgs,
    repositoryPath,
    agentProfileId: config.kandevAgentProfileId,
  };
  const kernel = new ContextKernel(config.databasePath);
  const client = new KandevClient({
    baseUrl: config.kandevUrl,
    requestTimeoutMs: config.kandevRequestTimeoutMs,
    ...(config.kandevToken === undefined
      ? {}
      : { token: config.kandevToken }),
  });
  const coordinator = new M1RunCoordinator(
    kernel,
    client,
    new ContentAddressedArtifactStore(config.artifactDirectory),
    {
      workspaceBoundary,
    },
  );

  try {
    const context = kernel.publishContext(
      args.proposalId,
      contextManifest(
        args,
        config.agentWorkspaceRoot,
        config.bridgeControlRoot,
      ),
    );
    const run = kernel.startRun(args.proposalId, {
      adapterId: "kandev",
      tool: "codex",
      profile: args.agentProfileId,
    });
    const deadlineAt = new Date(Date.now() + args.timeoutMs).toISOString();
    const launched = await coordinator.launch({
      run,
      workspaceId: args.workspaceId,
      workflowId: args.workflowId,
      workflowStepId: args.workflowStepId,
      title: args.title,
      instruction: args.instruction,
      repositories: [{
        localPath: args.repositoryPath,
        baseBranch: gitMetadataText(
          args.repositoryPath,
          ["branch", "--show-current"],
        ),
      }],
      agentProfileId: args.agentProfileId,
      executorId: args.executorId,
      executorProfileId: args.executorProfileId,
      deadlineAt,
    });
    console.info(JSON.stringify({
      event: "m1_run_launched",
      proposal_id: args.proposalId,
      context_revision: context.ref.revision,
      context_digest: context.ref.digest,
      run_id: run.runId,
      kandev_task_id: launched.task.id,
      kandev_session_id: launched.execution.externalSessionId,
      worktree_branch: launched.execution.worktrees[0]?.branch ?? null,
    }));

    const output = await coordinator.waitForCandidate(run, {
      timeoutMs: args.timeoutMs,
    });
    await coordinator.verifyPromotionFreshness(run.runId);
    const gate = kernel.promote(run.runId, `m1-slice-proof:${run.runId}`);
    if (gate.status !== "hold") {
      throw new Error(
        "M1 safety invariant failed: an unevidenced candidate did not HOLD",
      );
    }
    console.info(JSON.stringify({
      event: "m1_candidate_recorded",
      run_id: run.runId,
      output_id: output.outputId,
      output_digest: output.resultDigest,
      promotion_status: gate.status,
      promotion_reasons: gate.reasons,
    }));
  } finally {
    client.close("M1 slice complete");
    kernel.close();
  }
}

await main();
