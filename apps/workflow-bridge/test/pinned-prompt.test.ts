import assert from "node:assert/strict";
import test from "node:test";

import {
  createContextSnapshot,
  PROTOCOL_VERSION,
  sha256Digest,
  type ContextManifest,
  type RunEnvelope,
} from "@gamestudioflow/protocol";

import { buildPinnedRunPrompt } from "../src/integrations/kandev/prompt.ts";

function fixture(): {
  readonly context: ReturnType<typeof createContextSnapshot>;
  readonly run: RunEnvelope;
} {
  const manifest: ContextManifest = {
    proposalId: "PROP-M1",
    title: "Perfect Parry",
    inputs: {},
    promotionPolicy: {
      requiredEvidenceKinds: ["tests"],
      requireApproval: true,
    },
  };
  const context = createContextSnapshot(manifest, 3);
  return {
    context,
    run: {
      protocolVersion: PROTOCOL_VERSION,
      runId: "run-m1",
      proposalId: manifest.proposalId,
      baseContext: {
        revision: context.ref.revision,
        digest: context.ref.digest,
      },
      baseResultGeneration: 0,
      requiredEvidenceKinds: ["tests"],
      requireApproval: true,
      agent: {
        adapterId: "kandev",
        tool: "codex",
      },
      taskKind: "implementation",
      createdAt: "2026-07-28T00:00:00.000Z",
    },
  };
}

test("embeds the frozen identity and makes candidate-only completion explicit", () => {
  const { context, run } = fixture();
  const prompt = buildPinnedRunPrompt(run, context, "Implement the parry.");

  assert.match(prompt, /run_id: run-m1/);
  assert.match(prompt, /context_revision: 3/);
  assert.match(prompt, new RegExp(run.baseContext.digest));
  assert.match(prompt, /creates only a candidate/);
  assert.match(prompt, /Do not call any Kandev MCP tool/);
  assert.match(prompt, /inside the bound worktree/);
  assert.match(prompt, /Implement the parry/);
  assert.equal(prompt, prompt.trim());
});

test("agent requests let Codex choose text response or repository work", () => {
  const { context, run } = fixture();
  const prompt = buildPinnedRunPrompt(
    { ...run, taskKind: "agent_request" },
    context,
    "Which model are you using?",
  );

  assert.match(prompt, /Decide whether the request needs repository changes/);
  assert.match(prompt, /answer directly and leave the worktree unchanged/);
  assert.match(prompt, /Do not manufacture a file change/);
  assert.match(prompt, /either a final text response or an immutable/);
  assert.doesNotMatch(prompt, /creates only a candidate/);
  assert.match(prompt, /Which model are you using\?/);
});

test("rejects context drift before an agent is launched", () => {
  const { context, run } = fixture();
  const drifted = {
    ...run,
    baseContext: {
      ...run.baseContext,
      digest: sha256Digest("different"),
    },
  };

  assert.throws(
    () => buildPinnedRunPrompt(drifted, context, "Implement."),
    /not bound to the same revision/,
  );
});
