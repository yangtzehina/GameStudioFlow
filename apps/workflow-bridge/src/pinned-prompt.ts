import {
  canonicalJson,
  type ContextSnapshot,
  type RunEnvelope,
} from "@gamestudioflow/protocol";

export function buildPinnedRunPrompt(
  run: RunEnvelope,
  context: ContextSnapshot,
  instruction: string,
): string {
  if (
    run.proposalId !== context.ref.proposalId ||
    run.baseContext.revision !== context.ref.revision ||
    run.baseContext.digest !== context.ref.digest
  ) {
    throw new Error("run and context snapshot are not bound to the same revision");
  }
  if (instruction.trim() === "") {
    throw new Error("instruction must be non-empty");
  }

  return [
    "# GameStudioFlow frozen run contract",
    "",
    `run_id: ${run.runId}`,
    `proposal_id: ${run.proposalId}`,
    `context_revision: ${run.baseContext.revision}`,
    `context_digest: ${run.baseContext.digest}`,
    "",
    "The context below is immutable for this run. If repository facts conflict",
    "with it, report the conflict instead of silently changing the requirement.",
    "Finishing this agent turn creates only a candidate; it never approves or",
    "promotes the result.",
    "Do not call any Kandev MCP tool (any tool whose name ends in `_kandev`).",
    "Use only coding tools inside the bound worktree. If that is insufficient,",
    "report the blocker without changing Kandev control-plane state.",
    "",
    "## Frozen context",
    "",
    "```json",
    canonicalJson(context),
    "```",
    "",
    "## Requested work",
    "",
    instruction.trim(),
  ].join("\n");
}
