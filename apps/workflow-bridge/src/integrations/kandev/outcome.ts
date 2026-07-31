import type { KandevMessage } from "@gamestudioflow/kandev-adapter";

const AGENT_TEXT_TYPES = new Set<KandevMessage["type"]>([
  "message",
  "content",
]);

const TOOL_MESSAGE_TYPES = new Set<KandevMessage["type"]>([
  "tool_call",
  "tool_edit",
  "tool_read",
  "tool_search",
  "tool_execute",
]);

export type KandevAgentOutcome =
  | {
    readonly kind: "answer";
    readonly messageId: string;
    readonly text: string;
  }
  | { readonly kind: "empty" };

function compareMessages(left: KandevMessage, right: KandevMessage): number {
  const timeDifference = Date.parse(left.createdAt) - Date.parse(right.createdAt);
  return timeDifference === 0 ? left.id.localeCompare(right.id) : timeDifference;
}

function hasParentToolCall(message: KandevMessage): boolean {
  const parentToolCallId = message.metadata?.parent_tool_call_id;
  return typeof parentToolCallId === "string" && parentToolCallId.trim() !== "";
}

function blocksPriorText(message: KandevMessage): boolean {
  if (message.requestsInput) return true;
  if (TOOL_MESSAGE_TYPES.has(message.type)) {
    return !hasParentToolCall(message);
  }
  return message.type === "error" ||
    message.type === "permission_request" ||
    message.type === "clarification_request";
}

/**
 * Extract the last safe, user-visible agent response from one authoritative
 * Kandev turn. Binding and uniqueness checks remain the caller's responsibility.
 */
export function extractFinalAgentOutcome(
  messages: readonly KandevMessage[],
): KandevAgentOutcome {
  let answer: Extract<KandevAgentOutcome, { readonly kind: "answer" }> | undefined;
  const messageIds = new Set<string>();

  for (const message of messages) {
    if (messageIds.has(message.id)) {
      throw new Error(`Kandev message ID is duplicated: ${message.id}`);
    }
    messageIds.add(message.id);
    if (!Number.isFinite(Date.parse(message.createdAt))) {
      throw new Error(
        `Kandev message createdAt is invalid for ${message.id}`,
      );
    }
  }

  for (const message of [...messages].sort(compareMessages)) {
    const content = message.content.trim();
    if (
      message.authorType === "agent" &&
      AGENT_TEXT_TYPES.has(message.type) &&
      !message.requestsInput &&
      content !== ""
    ) {
      answer = {
        kind: "answer",
        messageId: message.id,
        text: content,
      };
      continue;
    }
    if (blocksPriorText(message)) answer = undefined;
  }

  return answer ?? { kind: "empty" };
}
