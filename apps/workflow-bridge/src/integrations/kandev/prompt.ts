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

  const outcomeContract = run.taskKind === "agent_request"
    ? [
        "Decide whether the request needs repository changes. For a question or",
        "other text-only request, answer directly and leave the worktree unchanged.",
        "Do not manufacture a file change merely to create a candidate. If the",
        "request needs implementation, edit and test only inside the bound worktree.",
        "Finishing this turn yields either a final text response or an immutable",
        "candidate. It never approves or promotes either result.",
      ]
    : [
        "This is an implementation run. Make and verify the requested repository",
        "change, or report a blocker. A successful result must contain a real diff.",
        "Finishing this agent turn creates only a candidate; it never approves or",
        "promotes the result.",
      ];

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
    ...outcomeContract,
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
