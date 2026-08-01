import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { ContextKernel } from "@gamestudioflow/context-kernel";
import { canonicalJson, sha256Digest } from "@gamestudioflow/protocol";

import type { FrozenConversationContext } from "../src/application/agent-runs/contracts.ts";
import {
  KandevMattermostBackend,
  MATTERMOST_CONTEXT_TITLE,
} from "../src/integrations/kandev/mattermost-backend.ts";
import type { KandevRunCoordinator } from "../src/integrations/kandev/run-coordinator.ts";

function git(repository: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", repository, ...args], {
    encoding: "utf8",
  }).trim();
}

test("Mattermost backend publishes a neutral bodyless Context manifest", () => {
  const directory = realpathSync.native(
    mkdtempSync(path.join(tmpdir(), "gsf-mm-backend-")),
  );
  const workspace = path.join(directory, "workspace");
  const control = realpathSync.native(mkdtempSync(
    path.join(path.dirname(process.cwd()), ".gsf-mm-backend-control-"),
  ));
  const repository = path.join(workspace, "combat");
  const database = path.join(directory, "bridge.sqlite");
  mkdirSync(repository, { recursive: true });
  git(repository, ["init", "--quiet"]);
  git(repository, ["config", "user.name", "GameStudioFlow Test"]);
  git(repository, ["config", "user.email", "test@example.invalid"]);
  writeFileSync(path.join(repository, "README.md"), "fixture\n");
  git(repository, ["add", "README.md"]);
  git(repository, ["commit", "--quiet", "-m", "fixture"]);

  const kernel = new ContextKernel(database);
  try {
    const coordinator = {} as KandevRunCoordinator;
    const backend = new KandevMattermostBackend(kernel, coordinator, {
      agentWorkspaceRoot: workspace,
      bridgeControlRoot: control,
      workspaceId: "workspace-1",
      workflowId: "workflow-1",
      workflowStepId: "step-1",
      agentProfileId: "profile-1",
      executorId: "exec-worktree",
      executorProfileId: "profile-worktree",
    });
    const canary = "CONTEXT_BODY_CANARY_6bc81e";
    const digest = sha256Digest("frozen conversation bytes");
    const conversation: FrozenConversationContext = {
      artifact: {
        kind: "conversation/transcript+json",
        uri: `cas://sha256/${digest.slice("sha256:".length)}`,
        digest,
      },
      agentId: "coding",
      provider: "mattermost",
      channelId: "channel-1",
      threadId: "thread-1",
      triggerPostId: "post-1",
      actorUserId: "user-1",
      cutoff: "100:post-1",
      policyVersion: "mattermost-coding-context-v1",
    };

    backend.prepare({
      proposalId: "PROP-MM-BODYLESS",
      repositoryAlias: "combat",
      repository,
      title: canary,
      instruction: `Implement ${canary}`,
      conversation,
    });

    const manifest = kernel.proposalState("PROP-MM-BODYLESS").desiredContext
      .manifest;
    assert.equal(manifest.title, MATTERMOST_CONTEXT_TITLE);
    assert.deepEqual(manifest.inputs.planning, [conversation.artifact]);
    assert.deepEqual(manifest.inputs.conversation, [conversation.artifact]);
    assert.equal(manifest.metadata?.request_source, "conversation_trigger_v1");
    assert.doesNotMatch(canonicalJson(manifest), new RegExp(canary));

    const raw = new DatabaseSync(database, { readOnly: true });
    try {
      const row = raw.prepare(`
        SELECT manifest_json FROM contexts WHERE proposal_id = ?
      `).get("PROP-MM-BODYLESS") as Record<string, unknown>;
      assert.doesNotMatch(String(row.manifest_json), new RegExp(canary));
    } finally {
      raw.close();
    }
  } finally {
    kernel.close();
    rmSync(control, { force: true, recursive: true });
    rmSync(directory, { force: true, recursive: true });
  }
});
